import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { createRemoteMcpApp } from "../../src/composition/remote-mcp";
import { MCP_GRANT_CLAIM } from "../../src/platform/mcp/authorization";
import { merchantFixture } from "./fixture";
import {
	browserFor,
	callTool,
	createOwner,
	type RemoteTokens,
	redeem,
	remoteClientId,
	remoteOrigin,
	rpc,
	token,
	toolJson,
	toolNames,
} from "./remote-mcp-helpers";

const f = merchantFixture({
	mcp: { origin: remoteOrigin, writesEnabled: true, sandboxExecutionEnabled: true },
});
const remote = createRemoteMcpApp({ auth: f.auth, store: f.store, port: f.billingPort });

beforeEach(async () => {
	await f.reset();
	const mcp = f.store.config.mcp;
	if (!mcp) throw new Error("Missing MCP config");
	mcp.writesEnabled = true;
	mcp.sandboxExecutionEnabled = true;
});
afterAll(() => f.sql.close());

const requestedScopes = [
	"quotum.read",
	"offline_access",
	"quotum.billing.write",
	"quotum.sandbox.execute",
] as const;
const sandboxTarget = { projectKey: "example", environment: "sandbox" as const };

interface StoredGrant {
	id: string;
	organization_id: string;
	client_id: string;
	scopes: string[];
	permissions: string[];
	sandbox_execution: boolean;
	approved_at: Date | null;
	revoked_at: Date | null;
}

interface ActionDetail {
	action: string;
	policy: { sandboxExecution: boolean };
	directExecution: { available: boolean; tool: string | null };
}

function claimsOf(accessToken: string): Record<string, unknown> {
	const payload = accessToken.split(".")[1];
	if (!payload) throw new Error("Missing access token payload");
	return JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<string, unknown>;
}

async function storedGrant(tokens: RemoteTokens): Promise<StoredGrant> {
	const grantId = claimsOf(tokens.access_token)[MCP_GRANT_CLAIM];
	if (typeof grantId !== "string") throw new Error("Missing MCP grant claim");
	const [grant] = await f.sql<StoredGrant[]>`
		SELECT id, organization_id, client_id, scopes, permissions,
			sandbox_execution, approved_at, revoked_at
		FROM platform_mcp_authorizations WHERE id = ${grantId}`;
	if (!grant) throw new Error("Missing MCP authorization");
	return grant;
}

async function oauthBrowser() {
	const browser = browserFor(f);
	await browser.json("/api/platform/config");
	return browser;
}

describe("remote MCP concurrent consent isolation", () => {
	it("keeps simultaneous consent subsets on their own grants and tokens", async () => {
		await createOwner(f);
		// Better Auth keeps one consent row per client, user and organization. These grants
		// deliberately keep different scope subsets, so disable its already-consented shortcut
		// and exercise the platform's explicit request-local consent and per-grant storage.
		await f.sql`UPDATE platform_auth_oauth_clients SET skip_consent=true WHERE client_id=${remoteClientId}`;
		const reached = [
			Promise.withResolvers<void>(),
			Promise.withResolvers<void>(),
			Promise.withResolvers<void>(),
		];
		const release = Promise.withResolvers<void>();
		let arrivals = 0;
		const beforeConsent = async () => {
			const index = arrivals++;
			if (index >= reached.length) throw new Error("Unexpected consent arrival");
			reached[index]?.resolve();
			await release.promise;
		};

		const catalog = redeem(f, remote, await oauthBrowser(), {
			scopes: [...requestedScopes],
			permissions: ["catalog.publish.sandbox"],
			sandboxExecution: true,
			beforeConsent,
		});
		await reached[0]?.promise;
		const operations = redeem(f, remote, await oauthBrowser(), {
			scopes: [...requestedScopes],
			consentScope: "quotum.read offline_access quotum.billing.write",
			permissions: ["operations.write"],
			sandboxExecution: false,
			beforeConsent,
		});
		await reached[1]?.promise;
		const readOnly = redeem(f, remote, await oauthBrowser(), {
			scopes: [...requestedScopes],
			omitNewFields: true,
			beforeConsent,
		});
		await reached[2]?.promise;
		const pending = await f.sql<{ proof_session_id: string | null }[]>`
			SELECT proof_session_id FROM platform_mcp_authorizations
			WHERE approved_at IS NULL AND code_hash IS NULL`;
		expect(pending.length).toBe(3);
		expect(new Set(pending.map((row) => row.proof_session_id)).size).toBe(3);
		release.resolve();
		const [catalogTokens, operationsTokens, readOnlyTokens] = await Promise.all([
			catalog,
			operations,
			readOnly,
		]);

		expect(catalogTokens.scope?.split(" ")).toEqual([...requestedScopes]);
		expect(operationsTokens.scope?.split(" ")).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
		]);
		expect(readOnlyTokens.scope?.split(" ")).toEqual(["quotum.read", "offline_access"]);

		const [catalogGrant, operationsGrant, readOnlyGrant] = await Promise.all([
			storedGrant(catalogTokens),
			storedGrant(operationsTokens),
			storedGrant(readOnlyTokens),
		]);
		const grants = [catalogGrant, operationsGrant, readOnlyGrant];
		expect(new Set(grants.map((grant) => grant.id)).size).toBe(3);
		expect(grants.map((grant) => grant.client_id)).toEqual([
			remoteClientId,
			remoteClientId,
			remoteClientId,
		]);
		expect(new Set(grants.map((grant) => grant.organization_id)).size).toBe(1);
		for (const grant of grants) {
			expect(grant.approved_at).toBeInstanceOf(Date);
			expect(grant.revoked_at).toBeNull();
		}
		expect(catalogGrant).toMatchObject({
			scopes: [...requestedScopes],
			permissions: ["catalog.publish.sandbox"],
			sandbox_execution: true,
		});
		expect(operationsGrant).toMatchObject({
			scopes: ["quotum.read", "offline_access", "quotum.billing.write"],
			permissions: ["operations.write"],
			sandbox_execution: false,
		});
		expect(readOnlyGrant).toMatchObject({
			scopes: ["quotum.read", "offline_access"],
			permissions: [],
			sandbox_execution: false,
		});

		const [catalogTools, operationsTools, readOnlyTools] = await Promise.all([
			toolNames(remote, catalogTokens.access_token),
			toolNames(remote, operationsTokens.access_token),
			toolNames(remote, readOnlyTokens.access_token),
		]);
		expect(catalogTools).toContain("execute_quotum_change");
		expect(catalogTools).not.toContain("get_billing_configuration");
		expect(operationsTools).toContain("prepare_quotum_change");
		expect(operationsTools).toContain("get_billing_configuration");
		expect(operationsTools).not.toContain("execute_quotum_change");
		for (const tool of [
			"prepare_quotum_change",
			"execute_quotum_change",
			"prepare_billing_change",
			"get_billing_configuration",
		])
			expect(readOnlyTools).not.toContain(tool);

		const catalogAction = await callTool(remote, catalogTokens.access_token, "get_quotum_action", {
			action: "catalog.publish",
			...sandboxTarget,
		});
		expect(catalogAction.isError).not.toBe(true);
		expect(toolJson<ActionDetail>(catalogAction)).toMatchObject({
			action: "catalog.publish",
			policy: { sandboxExecution: true },
			directExecution: { available: true, tool: "execute_quotum_change" },
		});
		const operationsAction = await callTool(
			remote,
			operationsTokens.access_token,
			"get_quotum_action",
			{ action: "entities.write", ...sandboxTarget },
		);
		expect(operationsAction.isError).not.toBe(true);
		expect(toolJson<ActionDetail>(operationsAction)).toMatchObject({
			action: "entities.write",
			policy: { sandboxExecution: false },
			directExecution: { available: false, tool: null },
		});
		const deniedExecute = await callTool(
			remote,
			operationsTokens.access_token,
			"execute_quotum_change",
			{
				id: "11111111-1111-4111-8111-111111111111",
				requestHash: "a".repeat(64),
			},
		);
		expect(deniedExecute.isError).toBe(true);
		const deniedPrepare = await callTool(
			remote,
			readOnlyTokens.access_token,
			"prepare_quotum_change",
			{
				...sandboxTarget,
				requestKey: "read-only-denied",
				reason: "Read-only must not prepare",
				change: {
					action: "entities.write",
					parameters: ["customer-a"],
					body: { externalId: "team-a", kind: "team" },
				},
			},
		);
		expect(deniedPrepare.isError).toBe(true);

		const refreshed = await token(remote, {
			grant_type: "refresh_token",
			refresh_token: operationsTokens.refresh_token,
		});
		expect(refreshed.status).toBe(200);
		const refreshedOperations = (await refreshed.json()) as RemoteTokens;
		expect(refreshedOperations.scope?.split(" ")).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
		]);
		const refreshedTools = await toolNames(remote, refreshedOperations.access_token);
		expect(refreshedTools).toContain("prepare_quotum_change");
		expect(refreshedTools).not.toContain("execute_quotum_change");
		expect(await toolNames(remote, catalogTokens.access_token)).toContain("execute_quotum_change");
		expect(await toolNames(remote, readOnlyTokens.access_token)).not.toContain(
			"prepare_quotum_change",
		);

		const revoked = await remote.handle(
			new Request(`${remoteOrigin}/oauth/revoke`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					client_id: remoteClientId,
					token: catalogTokens.access_token,
				}),
			}),
		);
		expect(revoked.status).toBe(200);
		expect((await rpc(remote, catalogTokens.access_token)).status).toBe(401);
		expect((await rpc(remote, refreshedOperations.access_token)).status).toBe(200);
		expect((await rpc(remote, readOnlyTokens.access_token)).status).toBe(200);
		const siblingTools = await toolNames(remote, refreshedOperations.access_token);
		expect(siblingTools).toContain("get_billing_configuration");
		expect(siblingTools).not.toContain("execute_quotum_change");
		expect(await toolNames(remote, readOnlyTokens.access_token)).not.toContain(
			"prepare_billing_change",
		);

		// A rejected consent leaves nothing behind for a later, sequential consent.
		await expect(
			redeem(f, remote, await oauthBrowser(), {
				scopes: [...requestedScopes],
				consentScope: "quotum.read offline_access",
				permissions: ["operations.write"],
				sandboxExecution: true,
			}),
		).rejects.toThrow("invalid_grant");
		const later = await redeem(f, remote, await oauthBrowser(), {
			scopes: [...requestedScopes],
			omitNewFields: true,
		});
		expect(await storedGrant(later)).toMatchObject({
			scopes: ["quotum.read", "offline_access"],
			permissions: [],
			sandbox_execution: false,
		});
	});
});
