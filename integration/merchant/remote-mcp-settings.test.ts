import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createRemoteMcpApp } from "../../src/composition/remote-mcp";
import type { MerchantRole } from "../../src/platform/contracts";
import {
	MCP_MANAGEMENT_SCOPE,
	MCP_READ_SCOPE,
	MCP_WRITE_SCOPE,
} from "../../src/platform/mcp/permissions";
import { MerchantTeam } from "../../src/platform/team";
import { createDeferred } from "../../tests/helpers/deferred";
import {
	type MerchantBrowser,
	merchantFixture,
	stubConnectionValidation,
	stubEnvironmentBilling,
} from "./fixture";
import {
	browserFor,
	callTool,
	createOwner,
	type RemoteTokens,
	type RemoteToolResult,
	redeem,
	remoteOrigin,
	toolJson,
	toolNames,
	toolText,
} from "./remote-mcp-helpers";

const start = new Date();
const minute = 60_000;
const f = merchantFixture({
	now: () => start,
	mcp: { origin: remoteOrigin, writesEnabled: true, sandboxExecutionEnabled: false },
	connectionValidation: stubConnectionValidation(),
	environmentBilling: stubEnvironmentBilling(() => f.sql),
});
if (!f.management) throw new Error("Expected the management port in the settings fixture");
const management = f.management;
const remote = createRemoteMcpApp({
	auth: f.auth,
	store: f.store,
	port: f.billingPort,
	management,
});

const action = "organizations.session-timeout.update";
const organizationSlug = "acme";
const sandboxTarget = { projectKey: "example", environment: "sandbox" as const };
const managementScopes = [MCP_READ_SCOPE, "offline_access", MCP_MANAGEMENT_SCOPE] as const;
const presets = [15, 30, 60, 240, 480, 720, 1440, 4320, 10080] as const;

beforeEach(async () => {
	await f.reset();
	const mcp = f.store.config.mcp;
	if (!mcp) throw new Error("Missing MCP config");
	mcp.writesEnabled = true;
	mcp.sandboxExecutionEnabled = false;
});
afterAll(() => f.sql.close());

function cookieHeader(browser: MerchantBrowser): string {
	return [...browser.cookies].map(([key, value]) => `${key}=${value}`).join("; ");
}
async function identityOf(browser: MerchantBrowser) {
	return f.store.authenticate(
		new Request("https://merchant.example.test/api/platform/session", {
			headers: { cookie: cookieHeader(browser) },
		}),
	);
}
async function organizationContext(browser: MerchantBrowser) {
	const identity = await identityOf(browser);
	return {
		identity,
		context: {
			target: "organization" as const,
			principalId: identity.principalId,
			organizationSlug,
		},
	};
}
async function joinMember(
	owner: MerchantBrowser,
	email: string,
	role: Exclude<MerchantRole, "Owner">,
) {
	const browser = browserFor(f);
	await browser.signup(email);
	await owner.json("/api/platform/team/invitations", { organizationSlug, email, role });
	await browser.json("/api/platform/invitations/accept", {
		token: f.mailer.link("invitation", email),
	});
	const [row] = await f.sql<{ id: string }[]>`
		SELECT m.id
		FROM platform_memberships m
		JOIN platform_organizations o ON o.id=m.organization_id
		JOIN platform_principals p ON p.id=m.principal_id
		JOIN platform_auth_users u ON u.id=p.auth_user_id
		WHERE o.slug=${organizationSlug} AND u.email=${email}`;
	if (!row) throw new Error("Membership missing");
	return { browser, email, membershipId: row.id };
}
let approvalCounter = 0;
function newApproval() {
	approvalCounter += 1;
	const byte = (((approvalCounter % 15) + 1) * 16).toString(16);
	return {
		changeId: crypto.randomUUID(),
		requestHash: byte.repeat(32),
		token: null,
	};
}
async function callJson<T>(
	tokens: RemoteTokens,
	name: string,
	args: Record<string, unknown> = {},
): Promise<T> {
	const result = await callTool(remote, tokens.access_token, name, args);
	expect(result.isError, toolText(result)).not.toBe(true);
	return toolJson<T>(result);
}
function toolError(result: RemoteToolResult): string {
	expect(result.isError, toolText(result)).toBe(true);
	return toolText(result);
}
async function prepareTimeout(
	tokens: RemoteTokens,
	requestKey: string,
	idleTimeoutMinutes: number,
) {
	return callTool(remote, tokens.access_token, "prepare_quotum_change", {
		requestKey,
		reason: "Change the organization console idle timeout",
		change: { action, parameters: [], body: { idleTimeoutMinutes } },
	});
}
async function approve(
	browser: MerchantBrowser,
	prepared: { readonly id: string; readonly requestHash: string },
) {
	return browser.json<{
		status: string;
		result: unknown;
		before?: unknown;
		after?: unknown;
	}>(`/api/platform/mcp/changes/${prepared.id}/approve`, { requestHash: prepared.requestHash });
}
async function currentTimeout(): Promise<number> {
	const [row] = await f.sql<{ session_idle_timeout_minutes: number }[]>`
		SELECT session_idle_timeout_minutes FROM platform_organizations WHERE slug=${organizationSlug}`;
	if (!row) throw new Error("Organization missing");
	return row.session_idle_timeout_minutes;
}

describe("remote MCP organization session timeout settings", () => {
	it("applies a least-privilege team setting through preview, browser approval, reads and recovery", async () => {
		const browser = await createOwner(f);
		const identity = await identityOf(browser);
		const tokens = await redeem(f, remote, browser, {
			scopes: [...managementScopes],
			permissions: ["team.manage"],
		});
		const [grantBefore] = await f.sql<
			{ id: string; scopes: string[]; permissions: string[]; revoked_at: Date | null }[]
		>`SELECT id,scopes,permissions,revoked_at FROM platform_mcp_authorizations WHERE approved_at IS NOT NULL`;
		if (!grantBefore) throw new Error("Missing approved grant");

		const tools = await toolNames(remote, tokens.access_token);
		expect(tools).toContain("prepare_quotum_change");
		expect(tools).not.toContain("execute_quotum_change");
		const listed = await callJson<{
			actions: Array<Record<string, unknown>>;
			counts: { mutation: number; read: number; browser: number };
			total: number;
		}>(tokens, "list_quotum_actions");
		const entry = listed.actions.find((item) => item.action === action);
		expect(entry).toMatchObject({
			action,
			kind: "mutation",
			callingTool: "prepare_quotum_change",
			scope: "organization",
			parameters: [],
			scopeGroup: MCP_MANAGEMENT_SCOPE,
			permission: "team.manage",
			capability: "team.manage",
			approvalRequired: true,
			approvalMode: "browser",
			browserApprovalRequired: true,
			permissions: { organization: "team.manage" },
			permittedEnvironments: [],
			organization: {
				permission: "team.manage",
				capability: "team.manage",
				scope: MCP_MANAGEMENT_SCOPE,
			},
		});
		expect(JSON.stringify(entry)).not.toContain(";");

		const detail = await callJson<{
			title: string;
			summary: string;
			impact: string;
			scope: string;
			target: { kind: string };
			permission: string;
			capability: string;
			stepUp: { required: boolean; action: string | null; requiredIn: string[] };
			directExecution: { eligible: boolean; available: boolean };
			guidance: { readiness: string[]; recovery: string[]; nextSteps: string[] };
			inputSchema: Record<string, unknown>;
		}>(tokens, "get_quotum_action", { action });
		expect(detail).toMatchObject({
			scope: "organization",
			target: { kind: "organization" },
			permission: "team.manage",
			capability: "team.manage",
			stepUp: { required: false, action: null, requiredIn: [] },
			directExecution: { eligible: false, available: false },
		});
		expect(detail.title.length).toBeGreaterThan(5);
		expect(detail.summary.length).toBeGreaterThan(10);
		const detailSchema = JSON.stringify(detail.inputSchema);
		expect(detailSchema).toContain("idleTimeoutMinutes");
		for (const minutes of presets) expect(detailSchema).toContain(String(minutes));
		expect(detailSchema).toContain('"additionalProperties":false');
		expect(detailSchema).not.toContain("projectKey");
		const guidance = [
			detail.impact,
			...detail.guidance.readiness,
			...detail.guidance.recovery,
			...detail.guidance.nextSteps,
		]
			.join(" ")
			.toLowerCase();
		expect(guidance).toContain("console");
		expect(guidance).toContain("shortest timeout across active organizations wins");
		expect(guidance).toContain("expire");
		expect(guidance).toContain("mcp oauth grants");

		const teamResult = await callTool(remote, tokens.access_token, "list_team", {});
		expect(teamResult.isError).not.toBe(true);
		const team = toolJson<{ organizationSlug: string; idleTimeoutMinutes: number }>(teamResult);
		expect(team.organizationSlug).toBe(organizationSlug);
		expect(team.idleTimeoutMinutes).toBe(1440);
		const teamText = toolText(teamResult);
		expect(teamText).toContain("organizations.session-timeout.update");
		expect(teamText).toContain("idleTimeoutMinutes");
		for (const forbidden of [
			"sessionId",
			"session_id",
			"idleExpiresAt",
			"absoluteExpiresAt",
			"token",
		])
			expect(teamText).not.toContain(forbidden);

		const prepared = await callJson<{
			id: string;
			requestHash: string;
			action: string;
			parameters: string[];
			status: string;
			scope: Record<string, unknown>;
			before: unknown;
			after: unknown;
			directEligible: boolean;
			stepUp: unknown;
			approvalUrl: string;
		}>(tokens, "prepare_quotum_change", {
			requestKey: "settings-60",
			reason: "Set the console idle timeout to one hour",
			change: { action, parameters: [], body: { idleTimeoutMinutes: 60 } },
		});
		expect(prepared).toMatchObject({
			action,
			parameters: [],
			status: "pending",
			scope: { kind: "organization", organizationSlug },
			before: { organizationSlug, idleTimeoutMinutes: 1440 },
			after: { idleTimeoutMinutes: 60 },
			directEligible: false,
			stepUp: null,
		});
		expect(prepared.approvalUrl).toContain(`/mcp/changes/${prepared.id}`);
		expect(JSON.stringify(prepared)).not.toContain("sessionId");

		const replay = await callJson<{ id: string }>(tokens, "prepare_quotum_change", {
			requestKey: "settings-60",
			reason: "Set the console idle timeout to one hour",
			change: { action, parameters: [], body: { idleTimeoutMinutes: 60 } },
		});
		expect(replay.id).toBe(prepared.id);
		const conflict = toolError(
			await callTool(remote, tokens.access_token, "prepare_quotum_change", {
				requestKey: "settings-60",
				reason: "Set a changed timeout with the same key",
				change: { action, parameters: [], body: { idleTimeoutMinutes: 30 } },
			}),
		);
		expect(conflict).toContain("IDEMPOTENCY_CONFLICT");

		expect(await currentTimeout()).toBe(1440);
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE action='organization.session_timeout_updated'`,
		).toHaveLength(0);
		const [pendingRow] = await f.sql<{ status: string; result: unknown }[]>`
			SELECT status,result FROM platform_mcp_changes WHERE id=${prepared.id}`;
		expect(pendingRow).toEqual({ status: "pending", result: null });

		const admin = await joinMember(browser, "admin@example.com", "Admin");
		expect((await admin.browser.request(`/api/platform/mcp/changes/${prepared.id}`)).status).toBe(
			404,
		);
		expect(
			(
				await admin.browser.request(`/api/platform/mcp/changes/${prepared.id}/approve`, {
					requestHash: prepared.requestHash,
				})
			).status,
		).toBe(404);
		const pendingView = await browser.json<{
			status: string;
			before: unknown;
			after: unknown;
		}>(`/api/platform/mcp/changes/${prepared.id}`);
		expect(pendingView).toMatchObject({
			status: "pending",
			before: { organizationSlug, idleTimeoutMinutes: 1440 },
			after: { idleTimeoutMinutes: 60 },
		});
		expect(JSON.stringify(pendingView)).not.toContain("sessionId");

		const approved = await approve(browser, prepared);
		expect(approved.status).toBe("completed");
		expect(approved.result).toEqual({
			status: 200,
			body: {
				success: true,
				data: { organizationSlug, idleTimeoutMinutes: 60 },
			},
		});
		expect(await currentTimeout()).toBe(60);
		expect(
			await f.sql<{ metadata: unknown }[]>`
				SELECT metadata FROM platform_audit_events WHERE action='organization.session_timeout_updated'`,
		).toEqual([
			{
				metadata: { previousIdleTimeoutMinutes: 1440, idleTimeoutMinutes: 60 },
			},
		]);
		const [nativeResult] = await f.sql<{ result: unknown }[]>`
			SELECT result FROM platform_idempotency
			WHERE principal_id=${identity.principalId} AND key=${`mcp:${prepared.id}`}`;
		expect(nativeResult?.result).toEqual({
			organizationSlug,
			idleTimeoutMinutes: 60,
		});
		expect(JSON.stringify(nativeResult)).not.toContain("sessionId");

		const mcpViewResult = await callTool(remote, tokens.access_token, "get_quotum_change", {
			id: prepared.id,
		});
		expect(mcpViewResult.isError).not.toBe(true);
		const mcpView = toolJson<{ status: string; result: unknown }>(mcpViewResult);
		expect(mcpView.status).toBe("completed");
		expect(mcpView.result).toEqual(approved.result);
		expect(toolText(mcpViewResult)).not.toContain("sessionId");

		expect(
			(await browser.json<{ idleTimeoutMinutes: number }>("/api/platform/session"))
				.idleTimeoutMinutes,
		).toBe(60);
		const teamAfter = await callJson<{ idleTimeoutMinutes: number }>(tokens, "list_team");
		expect(teamAfter.idleTimeoutMinutes).toBe(60);

		const [grantAfter] = await f.sql<
			{ id: string; scopes: string[]; permissions: string[]; revoked_at: Date | null }[]
		>`SELECT id,scopes,permissions,revoked_at FROM platform_mcp_authorizations WHERE id=${grantBefore.id}`;
		expect(grantAfter).toEqual(grantBefore);
		expect((await callTool(remote, tokens.access_token, "list_team", {})).isError).not.toBe(true);

		const [stored] = await f.sql<{ preview: Parameters<typeof management.recover>[1] }[]>`
			SELECT preview FROM platform_mcp_changes WHERE id=${prepared.id}`;
		if (!stored) throw new Error("Missing prepared change");
		const context = {
			target: "organization" as const,
			principalId: identity.principalId,
			organizationSlug,
		};
		expect(await management.recover(context, stored.preview, `mcp:${prepared.id}`)).toEqual({
			status: 200,
			body: {
				success: true,
				data: { organizationSlug, idleTimeoutMinutes: 60 },
			},
		});
		await f.sql`
			UPDATE platform_idempotency
			SET result=${JSON.stringify({
				organizationSlug,
				idleTimeoutMinutes: 60,
				sessionId: "synthetic-session-id",
			})}::text::jsonb
			WHERE principal_id=${identity.principalId} AND key=${`mcp:${prepared.id}`}`;
		const sanitized = await management.recover(context, stored.preview, `mcp:${prepared.id}`);
		expect(sanitized).toEqual({
			status: 200,
			body: {
				success: true,
				data: { organizationSlug, idleTimeoutMinutes: 60 },
			},
		});
		expect(JSON.stringify(sanitized)).not.toContain("synthetic-session-id");
		await f.sql`
			UPDATE platform_idempotency
			SET result=${JSON.stringify({
				organizationSlug,
				idleTimeoutMinutes: 30,
			})}::text::jsonb
			WHERE principal_id=${identity.principalId} AND key=${`mcp:${prepared.id}`}`;
		expect(await management.recover(context, stored.preview, `mcp:${prepared.id}`)).toBeNull();
	});

	it("rejects wrong targets, invalid values, stale no-ops and native guard mismatches", async () => {
		const browser = await createOwner(f);
		const tokens = await redeem(f, remote, browser, {
			scopes: [...managementScopes],
			permissions: ["team.manage"],
		});
		const { identity, context } = await organizationContext(browser);
		const envContext = {
			target: "environment" as const,
			principalId: identity.principalId,
			organizationSlug,
			scope: {
				kind: "merchant" as const,
				organizationSlug,
				projectKey: "example",
				environment: "sandbox" as const,
			},
			projectInstanceId: crypto.randomUUID(),
		};
		const wrongTarget = toolError(
			await callTool(remote, tokens.access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey: "wrong-target",
				reason: "Organization settings take no project target",
				change: { action, parameters: [], body: { idleTimeoutMinutes: 60 } },
			}),
		);
		expect(wrongTarget).toContain("Invalid arguments");
		await expect(
			management.prepare(envContext, {
				action,
				parameters: [],
				body: { idleTimeoutMinutes: 60 },
			}),
		).rejects.toMatchObject({ code: "ACTION_REJECTED", status: 400 });

		for (const value of [0, 14, 16, 30.5, 10081, "15", null]) {
			const invalid = await callTool(remote, tokens.access_token, "prepare_quotum_change", {
				requestKey: `invalid-${String(value)}`,
				reason: "Invalid timeout value",
				change: { action, parameters: [], body: { idleTimeoutMinutes: value } },
			});
			expect(invalid.isError).toBe(true);
		}
		for (const body of [
			{ idleTimeoutMinutes: 60, organizationSlug },
			{ idleTimeoutMinutes: 60, projectKey: "example" },
			{ idleTimeoutMinutes: 60, environment: "sandbox" },
		]) {
			const invalid = await callTool(remote, tokens.access_token, "prepare_quotum_change", {
				requestKey: `invalid-extra-${crypto.randomUUID()}`,
				reason: "Extra body fields are refused",
				change: { action, parameters: [], body },
			});
			expect(invalid.isError).toBe(true);
		}
		const injectedParameters = await callTool(
			remote,
			tokens.access_token,
			"prepare_quotum_change",
			{
				requestKey: "invalid-parameters",
				reason: "Settings take parameters",
				change: {
					action,
					parameters: ["extra"],
					body: { idleTimeoutMinutes: 60 },
				},
			},
		);
		expect(injectedParameters.isError).toBe(true);
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(0);
		expect(await currentTimeout()).toBe(1440);

		const preview = await management.prepare(context, {
			action,
			parameters: [],
			body: { idleTimeoutMinutes: 60 },
		});
		expect(preview.before).toEqual({
			organizationSlug,
			idleTimeoutMinutes: 1440,
		});
		expect(preview.after).toEqual({ idleTimeoutMinutes: 60 });
		await browser.json(
			"/api/platform/organizations/session-timeout",
			{ organizationSlug, idleTimeoutMinutes: 60 },
			{ key: "native-timeout-60" },
		);
		expect(await currentTimeout()).toBe(60);
		const staleApproval = newApproval();
		const stale = await management.apply(
			context,
			preview,
			`mcp:${staleApproval.changeId}`,
			identity,
			staleApproval,
		);
		expect(stale).toEqual({
			status: 409,
			body: {
				success: false,
				error: {
					code: "MANAGEMENT_CHANGE_STALE",
					message: "The reviewed state changed. Prepare a new proposal.",
				},
			},
		});
		expect(await currentTimeout()).toBe(60);
		expect(
			await f.sql`SELECT metadata FROM platform_audit_events WHERE action='organization.session_timeout_updated'`,
		).toEqual([{ metadata: { previousIdleTimeoutMinutes: 1440, idleTimeoutMinutes: 60 } }]);
		expect(
			await f.sql`SELECT key FROM platform_idempotency WHERE key=${`mcp:${staleApproval.changeId}`}`,
		).toHaveLength(0);

		const team = new MerchantTeam(f.store, f.mailer);
		await expect(
			team.setSessionTimeout(
				identity,
				"native-guard-stale",
				{ organizationSlug, idleTimeoutMinutes: 15 },
				{ organizationSlug, idleTimeoutMinutes: 1440 },
			),
		).rejects.toMatchObject({ code: "MANAGEMENT_CHANGE_STALE", status: 409 });
		expect(await currentTimeout()).toBe(60);
		expect(
			await f.sql`SELECT metadata FROM platform_audit_events WHERE action='organization.session_timeout_updated'`,
		).toHaveLength(1);
	});

	it("serializes competing proposals under the reviewed-timeout guard and stores one outcome", async () => {
		const browser = await createOwner(f);
		const { identity, context } = await organizationContext(browser);
		const previewA = await management.prepare(context, {
			action,
			parameters: [],
			body: { idleTimeoutMinutes: 60 },
		});
		const previewB = await management.prepare(context, {
			action,
			parameters: [],
			body: { idleTimeoutMinutes: 240 },
		});
		expect(previewA.fingerprint).toBe(previewB.fingerprint);
		const approvalA = newApproval();
		const approvalB = newApproval();
		const reached = createDeferred<void>();
		const release = createDeferred<void>();
		let calls = 0;
		const original = MerchantTeam.prototype.setSessionTimeout;
		const spy = spyOn(MerchantTeam.prototype, "setSessionTimeout").mockImplementation(
			async function (this: MerchantTeam, ...args: Parameters<MerchantTeam["setSessionTimeout"]>) {
				calls += 1;
				if (calls === 2) reached.resolve();
				await release.promise;
				return original.apply(this, args);
			},
		);
		try {
			const first = management.apply(
				context,
				previewA,
				`mcp:${approvalA.changeId}`,
				identity,
				approvalA,
			);
			const second = management.apply(
				context,
				previewB,
				`mcp:${approvalB.changeId}`,
				identity,
				approvalB,
			);
			await reached.promise;
			release.resolve();
			const results = await Promise.all([first, second]);
			expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
			const winner = results.find((result) => result.status === 200);
			const loser = results.find((result) => result.status === 409);
			expect(winner).toMatchObject({
				status: 200,
				body: {
					success: true,
					data: {
						organizationSlug,
						idleTimeoutMinutes: expect.any(Number),
					},
				},
			});
			expect(loser).toEqual({
				status: 409,
				body: {
					success: false,
					error: {
						code: "MANAGEMENT_CHANGE_STALE",
						message: "The reviewed state changed. Prepare a new proposal.",
					},
				},
			});
			expect([60, 240]).toContain(await currentTimeout());
		} finally {
			spy.mockRestore();
		}
		expect(
			await f.sql`SELECT metadata FROM platform_audit_events WHERE action='organization.session_timeout_updated'`,
		).toHaveLength(1);
		expect(await f.sql`SELECT key FROM platform_idempotency WHERE key LIKE 'mcp:%'`).toHaveLength(
			1,
		);
	});

	it("requires explicit team.manage consent for Owner and refuses scoped consent without it", async () => {
		const owner = await createOwner(f);
		const ownerConsent = await redeem(f, remote, owner, {
			scopes: [...managementScopes],
			permissions: ["project.create"],
		});
		const ownerTools = await toolNames(remote, ownerConsent.access_token);
		expect(ownerTools).not.toContain("execute_quotum_change");
		const ownerListed = await callJson<{ actions: Array<{ action: string }> }>(
			ownerConsent,
			"list_quotum_actions",
		);
		expect(ownerListed.actions.some((item) => item.action === action)).toBe(false);
		const ownerDetail = await callTool(remote, ownerConsent.access_token, "get_quotum_action", {
			action,
		});
		expect(ownerDetail.isError).toBe(true);
		expect(toolError(ownerDetail)).toContain("NOT_FOUND");
		const ownerForged = toolError(
			await prepareTimeout(ownerConsent, "owner-without-team-manage", 60),
		);
		expect(ownerForged).toContain("Invalid arguments");
		const grantsBeforeScopeDenial = (
			await f.sql`SELECT id FROM platform_mcp_authorizations WHERE approved_at IS NOT NULL`
		).length;
		await expect(
			redeem(f, remote, owner, {
				scopes: [MCP_READ_SCOPE, "offline_access", MCP_WRITE_SCOPE],
				permissions: ["team.manage"],
			}),
		).rejects.toThrow("/api/auth/oauth2/consent");
		expect(
			await f.sql`SELECT id FROM platform_mcp_authorizations WHERE approved_at IS NOT NULL`,
		).toHaveLength(grantsBeforeScopeDenial);
	});

	it.each(["Viewer", "Developer", "Operator"] as const)(
		"denies %s without team.manage consent or workflow access",
		async (role) => {
			const owner = await createOwner(f);
			const email = `${role.toLowerCase()}@example.com`;
			const member = await joinMember(owner, email, role);
			const grantsBeforeRoleDenial = (
				await f.sql`SELECT id FROM platform_mcp_authorizations WHERE approved_at IS NOT NULL`
			).length;
			await expect(
				redeem(f, remote, member.browser, {
					email,
					scopes: [...managementScopes],
					permissions: ["team.manage"],
				}),
			).rejects.toThrow("/api/auth/oauth2/consent");
			expect(
				await f.sql`SELECT id FROM platform_mcp_authorizations WHERE approved_at IS NOT NULL`,
			).toHaveLength(grantsBeforeRoleDenial);
			const tokens = await redeem(f, remote, member.browser, {
				email,
				scopes: [...managementScopes],
				permissions: [],
			});
			expect(tokens.scope?.split(" ")).toEqual([MCP_READ_SCOPE, "offline_access"]);
			const tools = await toolNames(remote, tokens.access_token);
			expect(tools).not.toContain("prepare_quotum_change");
			const listed = await callJson<{ actions: Array<{ action: string; kind: string }> }>(
				tokens,
				"list_quotum_actions",
			);
			expect(listed.actions.some((item) => item.action === action)).toBe(false);
			const detail = await callTool(remote, tokens.access_token, "get_quotum_action", {
				action,
			});
			expect(detail.isError).toBe(true);
			const memberContext = await organizationContext(member.browser);
			await expect(
				management.prepare(memberContext.context, {
					action,
					parameters: [],
					body: { idleTimeoutMinutes: 60 },
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		},
	);

	it("denies a Developer project-grant workflow the settings action", async () => {
		const owner = await createOwner(f);
		const developer = await joinMember(owner, "developer-grant@example.com", "Developer");
		const developerTokens = await redeem(f, remote, developer.browser, {
			email: developer.email,
			scopes: [...managementScopes],
			permissions: ["project.create"],
		});
		const developerTools = await toolNames(remote, developerTokens.access_token);
		expect(developerTools).toContain("prepare_quotum_change");
		const developerListed = await callJson<{ actions: Array<{ action: string }> }>(
			developerTokens,
			"list_quotum_actions",
		);
		expect(developerListed.actions.some((item) => item.action === action)).toBe(false);
		const developerDenied = toolError(
			await callTool(remote, developerTokens.access_token, "get_quotum_action", { action }),
		);
		expect(developerDenied).toContain("NOT_FOUND");
		const forged = toolError(await prepareTimeout(developerTokens, "developer-timeout", 60));
		expect(forged).toContain("Invalid arguments");
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(0);
	});

	it("allows an Admin with explicit team.manage consent to prepare and approve the setting", async () => {
		const owner = await createOwner(f);
		const admin = await joinMember(owner, "admin-grant@example.com", "Admin");
		const adminTokens = await redeem(f, remote, admin.browser, {
			email: admin.email,
			scopes: [...managementScopes],
			permissions: ["team.manage"],
		});
		const adminTools = await toolNames(remote, adminTokens.access_token);
		expect(adminTools).toContain("prepare_quotum_change");
		const adminListed = await callJson<{ actions: Array<{ action: string }> }>(
			adminTokens,
			"list_quotum_actions",
		);
		expect(adminListed.actions.some((item) => item.action === action)).toBe(true);
		const adminPrepared = await callJson<{
			id: string;
			requestHash: string;
			status: string;
			before: unknown;
		}>(adminTokens, "prepare_quotum_change", {
			requestKey: "admin-timeout",
			reason: "Set the admin-reviewed timeout",
			change: { action, parameters: [], body: { idleTimeoutMinutes: 30 } },
		});
		expect(adminPrepared).toMatchObject({
			status: "pending",
			before: { organizationSlug, idleTimeoutMinutes: 1440 },
		});
		const adminApproved = await approve(admin.browser, adminPrepared);
		expect(adminApproved.status).toBe("completed");
		expect(await currentTimeout()).toBe(30);
	});

	it("enforces the shortest active organization timeout and expires idle console sessions without changing MCP grants", async () => {
		const browser = await createOwner(f);
		await browser.json("/api/platform/organizations", {
			name: "Bravo Company",
			slug: "bravo",
		});
		await browser.json(
			"/api/platform/organizations/session-timeout",
			{ organizationSlug: "bravo", idleTimeoutMinutes: 30 },
			{ key: "bravo-timeout-30" },
		);
		const viewer = await joinMember(browser, "viewer-expire@example.com", "Viewer");
		const tokens = await redeem(f, remote, browser, {
			scopes: [...managementScopes],
			permissions: ["team.manage"],
		});
		const [grantBefore] = await f.sql<
			{ id: string; scopes: string[]; permissions: string[]; revoked_at: Date | null }[]
		>`SELECT id,scopes,permissions,revoked_at FROM platform_mcp_authorizations WHERE approved_at IS NOT NULL`;
		if (!grantBefore) throw new Error("Missing approved grant");

		const prepared60 = await callJson<{
			id: string;
			requestHash: string;
			status: string;
			before: unknown;
			after: unknown;
		}>(tokens, "prepare_quotum_change", {
			requestKey: "settings-shortest-60",
			reason: "Set Acme timeout to one hour",
			change: { action, parameters: [], body: { idleTimeoutMinutes: 60 } },
		});
		expect(prepared60).toMatchObject({
			status: "pending",
			before: { organizationSlug, idleTimeoutMinutes: 1440 },
			after: { idleTimeoutMinutes: 60 },
		});
		expect((await approve(browser, prepared60)).status).toBe("completed");
		expect(await currentTimeout()).toBe(60);
		expect(
			(await browser.json<{ idleTimeoutMinutes: number }>("/api/platform/session"))
				.idleTimeoutMinutes,
		).toBe(30);
		const teamAcme = await callJson<{ idleTimeoutMinutes: number }>(tokens, "list_team");
		expect(teamAcme.idleTimeoutMinutes).toBe(60);
		expect((await viewer.browser.request("/api/platform/session")).status).toBe(200);

		f.advance(20 * minute);
		expect((await browser.request("/api/platform/session")).status).toBe(200);
		const prepared15 = await callJson<{
			id: string;
			requestHash: string;
			status: string;
			before: unknown;
			after: unknown;
		}>(tokens, "prepare_quotum_change", {
			requestKey: "settings-shortest-15",
			reason: "Shorten Acme timeout to expire idle sessions",
			change: { action, parameters: [], body: { idleTimeoutMinutes: 15 } },
		});
		expect(prepared15).toMatchObject({
			status: "pending",
			before: { organizationSlug, idleTimeoutMinutes: 60 },
			after: { idleTimeoutMinutes: 15 },
		});
		expect((await approve(browser, prepared15)).status).toBe("completed");
		expect(await currentTimeout()).toBe(15);
		expect((await viewer.browser.request("/api/platform/session")).status).toBe(401);
		const ownerSession = await browser.json<{ idleTimeoutMinutes: number }>(
			"/api/platform/session",
		);
		expect(ownerSession.idleTimeoutMinutes).toBe(15);
		const [grantAfter] = await f.sql<
			{ id: string; scopes: string[]; permissions: string[]; revoked_at: Date | null }[]
		>`SELECT id,scopes,permissions,revoked_at FROM platform_mcp_authorizations WHERE id=${grantBefore.id}`;
		expect(grantAfter).toEqual(grantBefore);
		expect((await callTool(remote, tokens.access_token, "list_team", {})).isError).not.toBe(true);
	});
});
