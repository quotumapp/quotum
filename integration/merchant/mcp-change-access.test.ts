import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type {
	BillingChangeDescriptor,
	BillingChangesPort,
} from "../../src/platform/application/billing-changes";
import type { MerchantRole } from "../../src/platform/contracts";
import { McpChanges } from "../../src/platform/mcp/changes";
import { MerchantBrowser, merchantFixture, onboard } from "./fixture";

const f = merchantFixture({ mcp: { origin: "https://api.example.test", writesEnabled: true } });
afterAll(() => f.sql.close());

const catalogAction: BillingChangeDescriptor = {
	action: "catalog.publish",
	capability: "catalog.publish.sandbox",
	stepUpAction: "catalog.publish",
	alwaysSensitive: false,
};
const writeAction: BillingChangeDescriptor = {
	action: "entities.write",
	capability: "operations.write",
	stepUpAction: "operations.write",
	alwaysSensitive: false,
};
const recoverAction: BillingChangeDescriptor = {
	action: "projections.retry",
	capability: "operations.recover",
	stepUpAction: "operations.recover",
	alwaysSensitive: true,
};
const allBillingPermissions = [
	"catalog.publish.sandbox",
	"catalog.publish.production",
	"operations.write",
	"operations.recover",
];
const target = { projectKey: "example", environment: "sandbox" as const };
const production = { projectKey: "example", environment: "production" as const };
let prepareCalls = 0;
let applyCalls = 0;
let inspectCalls = 0;
let recoverCalls = 0;
let recovered: { status: number; body: unknown } | null = null;
let recoverHook: (() => Promise<void> | void) | undefined;
let applyResult: { status: number; body: unknown } = { status: 200, body: { applied: true } };
let applyHook: (() => Promise<void> | void) | undefined;
let prepareGate:
	| {
			started: Promise<void>;
			released: Promise<void>;
			markStarted: () => void;
	  }
	| undefined;
const port: BillingChangesPort = {
	actions: [catalogAction, writeAction, recoverAction],
	async inspect(_context, input) {
		inspectCalls++;
		return { resource: input.resource };
	},
	async prepare(_context, input) {
		prepareCalls++;
		const gate = prepareGate;
		if (gate) {
			gate.markStarted();
			await gate.released;
		}
		return { input, before: {}, after: input.body, fingerprint: "access-test" };
	},
	async apply() {
		applyCalls++;
		if (applyHook) await applyHook();
		return applyResult;
	},
	async recover() {
		recoverCalls++;
		if (recoverHook) await recoverHook();
		return recovered;
	},
};
const changes = new McpChanges(f.store, port);
function request(action: string, requestKey: string) {
	return { action, parameters: [], body: {}, requestKey, reason: "Access test" };
}
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
async function setRole(role: MerchantRole) {
	await f.sql`UPDATE platform_memberships SET role=${role} WHERE organization_id=(SELECT id FROM platform_organizations WHERE slug='acme')`;
}
async function insertGrant(
	options: {
		scopes?: readonly string[];
		permissions?: readonly string[] | null;
		sandboxExecution?: boolean;
	} = {},
) {
	const scopes = options.scopes ?? ["quotum.read", "quotum.billing.write"];
	const permissions =
		options.permissions === undefined ? allBillingPermissions : options.permissions;
	const [row] =
		permissions === null
			? await f.sql<{ id: string; organization_id: string; principal_id: string }[]>`
				INSERT INTO platform_mcp_authorizations(principal_id,organization_id,client_id,client_name,scopes,sandbox_execution,expires_at,approved_at)
				SELECT m.principal_id,m.organization_id,'quotum-claude-code','Access test',${JSON.stringify(scopes)}::text::jsonb,${options.sandboxExecution ?? false},now()+interval '30 days',now()
				FROM platform_memberships m JOIN platform_organizations o ON o.id=m.organization_id
				WHERE o.slug='acme' LIMIT 1 RETURNING id,organization_id,principal_id`
			: await f.sql<{ id: string; organization_id: string; principal_id: string }[]>`
				INSERT INTO platform_mcp_authorizations(principal_id,organization_id,client_id,client_name,scopes,permissions,sandbox_execution,expires_at,approved_at)
				SELECT m.principal_id,m.organization_id,'quotum-claude-code','Access test',${JSON.stringify(scopes)}::text::jsonb,${JSON.stringify(permissions)}::text::jsonb,${options.sandboxExecution ?? false},now()+interval '30 days',now()
				FROM platform_memberships m JOIN platform_organizations o ON o.id=m.organization_id
				WHERE o.slug='acme' LIMIT 1 RETURNING id,organization_id,principal_id`;
	if (!row) throw new Error("Missing grant");
	return row;
}
async function setPermissions(id: string, permissions: readonly string[] | null) {
	if (permissions === null)
		await f.sql`UPDATE platform_mcp_authorizations SET permissions=NULL WHERE id=${id}`;
	else
		await f.sql`UPDATE platform_mcp_authorizations SET permissions=${JSON.stringify(permissions)}::text::jsonb WHERE id=${id}`;
}
async function setup(
	options: {
		scopes?: readonly string[];
		permissions?: readonly string[] | null;
		sandboxExecution?: boolean;
		role?: MerchantRole;
	} = {},
) {
	const browser = new MerchantBrowser(f);
	await onboard(browser);
	if (options.role) await setRole(options.role);
	const identity = await f.store.authenticate(
		new Request("https://merchant.example.test/api/platform/session", {
			headers: {
				cookie: [...browser.cookies].map(([key, value]) => `${key}=${value}`).join("; "),
			},
		}),
	);
	const grant = await insertGrant(options);
	return { browser, identity, ...grant };
}
function scoped(scopes: readonly string[]) {
	return new McpChanges(f.store, port, scopes);
}

beforeEach(async () => {
	await f.reset();
	prepareCalls = 0;
	applyCalls = 0;
	inspectCalls = 0;
	recoverCalls = 0;
	recovered = null;
	recoverHook = undefined;
	applyResult = { status: 200, body: { applied: true } };
	applyHook = undefined;
	prepareGate = undefined;
	const mcp = f.store.config.mcp;
	if (!mcp) throw new Error("Missing MCP config");
	mcp.writesEnabled = true;
	mcp.sandboxExecutionEnabled = false;
});

describe("MCP change permissions", () => {
	it("caps actions at saved consent and maps catalog publication by environment", async () => {
		const { id } = await setup({ permissions: ["catalog.publish.sandbox"] });
		const sandboxCapabilities = await changes.capabilities(id, target);
		expect(
			sandboxCapabilities.find((action) => action.action === "catalog.publish")?.available,
		).toBe(true);
		expect(
			sandboxCapabilities.find((action) => action.action === "entities.write")?.available,
		).toBe(false);
		expect(
			sandboxCapabilities.find((action) => action.action === "projections.retry")?.available,
		).toBe(false);
		const productionCapabilities = await changes.capabilities(id, production);
		expect(
			productionCapabilities.find((action) => action.action === "catalog.publish"),
		).toMatchObject({ capability: "catalog.publish.production", available: false });
		expect(
			(await changes.prepare(id, target, request("catalog.publish", "sandbox-catalog"))).status,
		).toBe("pending");
		await expect(
			changes.prepare(id, production, request("catalog.publish", "production-catalog")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(
			changes.prepare(id, target, request("entities.write", "unconsented-write")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(
			changes.inspect(id, target, { resource: "entities", parameters: [], query: {} }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		expect(inspectCalls).toBe(0);
		expect(prepareCalls).toBe(1);

		await setPermissions(id, ["catalog.publish.production"]);
		expect(
			(await changes.prepare(id, production, request("catalog.publish", "production-ok"))).status,
		).toBe("pending");
		await expect(
			changes.prepare(id, target, request("catalog.publish", "sandbox-denied")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		expect(
			(await changes.capabilities(id, production)).find(
				(action) => action.action === "catalog.publish",
			)?.available,
		).toBe(true);
		expect(
			(await changes.capabilities(id, target)).find((action) => action.action === "catalog.publish")
				?.available,
		).toBe(false);
	});

	it("caps actions at the live role separately from consent, including role growth", async () => {
		const { id } = await setup();
		expect(
			(await changes.capabilities(id, target))
				.filter((action) => action.available)
				.map((action) => action.action)
				.sort(),
		).toEqual(["catalog.publish", "entities.write", "projections.retry"]);
		await setRole("Developer");
		const developer = await changes.capabilities(id, target);
		expect(developer.filter((action) => action.available).map((action) => action.action)).toEqual([
			"catalog.publish",
		]);
		expect((await changes.capabilities(id, production)).some((action) => action.available)).toBe(
			false,
		);
		expect(
			(await changes.prepare(id, target, request("catalog.publish", "developer-catalog"))).status,
		).toBe("pending");
		await expect(
			changes.prepare(id, target, request("entities.write", "developer-write")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(
			changes.prepare(id, production, request("catalog.publish", "developer-production")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(
			changes.prepare(id, target, request("projections.retry", "developer-recover")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(
			changes.inspect(id, target, { resource: "entities", parameters: [], query: {} }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});

		await setRole("Viewer");
		expect((await changes.capabilities(id, target)).some((action) => action.available)).toBe(false);
		await expect(
			changes.prepare(id, target, request("catalog.publish", "viewer-catalog")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });

		// Growing the role never widens consent saved earlier.
		await setRole("Owner");
		await setPermissions(id, ["catalog.publish.sandbox"]);
		await setRole("Developer");
		await setRole("Owner");
		expect(
			(await changes.prepare(id, target, request("catalog.publish", "consent-catalog"))).status,
		).toBe("pending");
		await expect(
			changes.prepare(id, target, request("entities.write", "consent-write")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
	});

	it("requires billing write consent and explicit permissions for sensitive reads", async () => {
		const withoutWrite = await setup({
			scopes: ["quotum.read", "offline_access"],
			permissions: allBillingPermissions,
		});
		await expect(
			changes.prepare(withoutWrite.id, target, request("catalog.publish", "no-write")),
		).rejects.toThrow("write consent");
		await expect(changes.capabilities(withoutWrite.id, target)).rejects.toThrow("write consent");
		await expect(
			changes.inspect(withoutWrite.id, target, { resource: "entities", parameters: [], query: {} }),
		).rejects.toThrow("write consent");
		expect(prepareCalls).toBe(0);
		expect(inspectCalls).toBe(0);

		const noPermissions = await insertGrant({ permissions: [] });
		await expect(
			changes.prepare(noPermissions.id, target, request("entities.write", "no-permissions")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(changes.capabilities(noPermissions.id, target)).rejects.toThrow("write consent");
		await expect(changes.list(noPermissions.id)).rejects.toThrow("write consent");

		const managementOnly = await insertGrant({
			scopes: ["quotum.read", "quotum.billing.write", "quotum.management"],
			permissions: ["project.create", "team.manage"],
		});
		await expect(
			changes.prepare(managementOnly.id, target, request("entities.write", "management-only")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(changes.capabilities(managementOnly.id, target)).rejects.toThrow("write consent");
	});

	it("uses verified token scopes to narrow MCP access and never widen consent", async () => {
		const { id } = await setup();
		const writeToken = scoped(["quotum.read", "quotum.billing.write"]);
		const prepared = await writeToken.prepare(id, target, request("entities.write", "token"));
		expect((await writeToken.get(id, prepared.id)).id).toBe(prepared.id);
		expect((await writeToken.list(id)).map((item) => item.id)).toEqual([prepared.id]);
		await expect(
			writeToken.prepare(id, target, request("entities.write", "token-duplicate")),
		).resolves.toMatchObject({ status: "pending" });

		for (const scopes of [
			["quotum.read"],
			["quotum.billing.write"],
			["quotum.read", "quotum.offline_access"],
		]) {
			const narrowed = scoped(scopes);
			await expect(
				narrowed.prepare(id, target, request("entities.write", `narrow-${scopes.join("-")}`)),
			).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
			await expect(narrowed.get(id, prepared.id)).rejects.toMatchObject({
				code: "FORBIDDEN",
				status: 403,
			});
			await expect(narrowed.list(id)).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
			await expect(narrowed.cancel(id, prepared.id)).rejects.toMatchObject({
				code: "FORBIDDEN",
				status: 403,
			});
		}
		expect(prepareCalls).toBe(2);
		expect((await changes.get(id, prepared.id)).status).toBe("pending");

		// A forged management scope and extra billing scope cannot widen the grant's saved selection.
		await setPermissions(id, ["operations.write"]);
		const forged = scoped(["quotum.read", "quotum.billing.write", "quotum.management"]);
		expect(
			(await forged.prepare(id, target, request("entities.write", "forged-allowed"))).status,
		).toBe("pending");
		await expect(
			forged.prepare(id, target, request("catalog.publish", "forged-denied")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });

		const scopeMissing = await insertGrant({
			scopes: ["quotum.read"],
			permissions: ["operations.write"],
		});
		await expect(
			forged.prepare(scopeMissing.id, target, request("entities.write", "forged-scope")),
		).rejects.toThrow("write consent");
	});

	it("denies legacy, revoked and expired grants across reads, mutations and recovery", async () => {
		const { id, identity } = await setup();
		const saved = await changes.prepare(id, target, request("entities.write", "legacy"));
		await setPermissions(id, null);
		await expect(changes.get(id, saved.id)).rejects.toThrow("write consent");
		await expect(changes.list(id)).rejects.toThrow("write consent");
		await expect(changes.capabilities(id, target)).rejects.toThrow("write consent");
		await expect(changes.prepare(id, target, request("entities.write", "legacy"))).rejects.toThrow(
			"write consent",
		);
		await expect(
			changes.prepare(id, target, request("entities.write", "legacy-new")),
		).rejects.toThrow("write consent");
		await expect(changes.cancel(id, saved.id)).rejects.toThrow("write consent");
		await expect(
			changes.inspect(id, target, { resource: "entities", parameters: [], query: {} }),
		).rejects.toThrow("write consent");
		await expect(changes.browserGet(identity, saved.id)).rejects.toThrow("write consent");
		await expect(changes.decide(identity, saved.id, true, null)).rejects.toThrow("write consent");
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${saved.id}`)[0]?.status,
		).toBe("pending");
		expect(applyCalls).toBe(0);
		expect(prepareCalls).toBe(1);

		await setPermissions(id, allBillingPermissions);
		await f.sql`UPDATE platform_mcp_authorizations SET revoked_at=now() WHERE id=${id}`;
		await expect(changes.get(id, saved.id)).rejects.toMatchObject({
			code: "MCP_AUTHORIZATION_REVOKED",
			status: 401,
		});
		await expect(changes.list(id)).rejects.toMatchObject({ code: "MCP_AUTHORIZATION_REVOKED" });
		await expect(changes.cancel(id, saved.id)).rejects.toMatchObject({
			code: "MCP_AUTHORIZATION_REVOKED",
		});
		await expect(changes.browserGet(identity, saved.id)).rejects.toMatchObject({
			code: "MCP_AUTHORIZATION_REVOKED",
		});
		await expect(changes.decide(identity, saved.id, true, null)).rejects.toMatchObject({
			code: "MCP_AUTHORIZATION_REVOKED",
		});
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${saved.id}`)[0]?.status,
		).toBe("pending");

		const expired = await insertGrant();
		const pending = await changes.prepare(expired.id, target, request("entities.write", "expire"));
		await f.sql`UPDATE platform_mcp_authorizations SET created_at=now()-interval '2 days',expires_at=now()-interval '1 second' WHERE id=${expired.id}`;
		await expect(changes.get(expired.id, pending.id)).rejects.toMatchObject({
			code: "MCP_AUTHORIZATION_REVOKED",
			status: 401,
		});
		await expect(changes.browserGet(identity, pending.id)).rejects.toMatchObject({
			code: "MCP_AUTHORIZATION_REVOKED",
		});
		await expect(changes.decide(identity, pending.id, true, null)).rejects.toMatchObject({
			code: "MCP_AUTHORIZATION_REVOKED",
		});
		await expect(changes.cancel(expired.id, pending.id)).rejects.toMatchObject({
			code: "MCP_AUTHORIZATION_REVOKED",
		});
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${pending.id}`)[0]?.status,
		).toBe("pending");
	});

	it("revalidates authority during preview, commit and idempotent replay", async () => {
		const { id } = await setup();
		const gate = deferred();
		const release = deferred();
		prepareGate = {
			started: gate.promise,
			released: release.promise,
			markStarted: () => gate.resolve(),
		};
		const pending = changes.prepare(id, target, request("entities.write", "preview-role"));
		await gate.promise;
		await setRole("Operator");
		release.resolve();
		await expect(pending).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		prepareGate = undefined;
		expect(prepareCalls).toBe(1);
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(0);
		expect(await f.sql`SELECT id FROM platform_mcp_proposal_admissions`).toHaveLength(0);

		await setRole("Owner");
		const gate2 = deferred();
		const release2 = deferred();
		prepareGate = {
			started: gate2.promise,
			released: release2.promise,
			markStarted: () => gate2.resolve(),
		};
		const pending2 = changes.prepare(id, target, request("entities.write", "preview-expiry"));
		await gate2.promise;
		await f.sql`UPDATE platform_mcp_authorizations SET created_at=now()-interval '2 days',expires_at=now()-interval '1 second' WHERE id=${id}`;
		release2.resolve();
		await expect(pending2).rejects.toMatchObject({
			code: "MCP_AUTHORIZATION_REVOKED",
			status: 401,
		});
		prepareGate = undefined;
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(0);
		expect(await f.sql`SELECT id FROM platform_mcp_proposal_admissions`).toHaveLength(0);

		const membership = await insertGrant();
		const gate3 = deferred();
		const release3 = deferred();
		prepareGate = {
			started: gate3.promise,
			released: release3.promise,
			markStarted: () => gate3.resolve(),
		};
		const pending3 = changes.prepare(
			membership.id,
			target,
			request("entities.write", "preview-membership"),
		);
		await gate3.promise;
		await f.sql`UPDATE platform_memberships SET status='suspended'`;
		release3.resolve();
		await expect(pending3).rejects.toMatchObject({
			code: "MCP_AUTHORIZATION_REVOKED",
			status: 401,
		});
		prepareGate = undefined;
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(0);
		expect(await f.sql`SELECT id FROM platform_mcp_proposal_admissions`).toHaveLength(0);
		await f.sql`UPDATE platform_memberships SET status='active'`;

		const fresh = await insertGrant();
		const saved = await changes.prepare(fresh.id, target, request("entities.write", "replay-key"));
		await setPermissions(fresh.id, ["catalog.publish.sandbox"]);
		await expect(
			changes.prepare(fresh.id, target, request("entities.write", "replay-key")),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(changes.get(fresh.id, saved.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
		await setPermissions(fresh.id, allBillingPermissions);
		expect(
			(await changes.prepare(fresh.id, target, request("entities.write", "replay-key"))).id,
		).toBe(saved.id);
		expect(prepareCalls).toBe(4);
	});

	it("revalidates replacement of the old proposal even when the new action is allowed", async () => {
		const { id } = await setup();
		const old = await changes.prepare(id, target, request("entities.write", "old"));
		await setPermissions(id, ["operations.recover"]);
		await expect(
			changes.prepare(id, target, {
				...request("projections.retry", "replacement"),
				replacesChangeId: old.id,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		expect(prepareCalls).toBe(1);
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${old.id}`)[0]?.status,
		).toBe("pending");
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(1);
		expect(await f.sql`SELECT id FROM platform_mcp_proposal_admissions`).toHaveLength(0);

		await setPermissions(id, allBillingPermissions);
		const replacement = await changes.prepare(id, target, {
			...request("projections.retry", "replacement-ok"),
			replacesChangeId: old.id,
		});
		expect(prepareCalls).toBe(2);
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${old.id}`)[0]?.status,
		).toBe("cancelled");
		expect(replacement.status).toBe("pending");

		const expiring = await changes.prepare(id, target, request("entities.write", "old-expiring"));
		expect(prepareCalls).toBe(3);
		await f.sql`UPDATE platform_mcp_changes SET expires_at=now()-interval '1 second' WHERE id=${expiring.id}`;
		await expect(
			changes.prepare(id, target, {
				...request("entities.write", "replacement-expired"),
				replacesChangeId: expiring.id,
			}),
		).rejects.toMatchObject({ code: "ACTION_REJECTED", status: 409 });
		expect(prepareCalls).toBe(3);
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${expiring.id}`)[0]?.status,
		).toBe("pending");
		expect(await f.sql`SELECT id FROM platform_mcp_proposal_admissions`).toHaveLength(0);
	});

	it("isolates cross-grant reads, cancellations and replacements", async () => {
		const owner = await setup();
		const other = await insertGrant();
		const saved = await changes.prepare(
			owner.id,
			target,
			request("entities.write", "owner-change"),
		);
		await expect(changes.get(other.id, saved.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(changes.cancel(other.id, saved.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(changes.list(other.id)).resolves.toEqual([]);
		await expect(
			changes.prepare(other.id, target, {
				...request("entities.write", "cross-replacement"),
				replacesChangeId: saved.id,
			}),
		).rejects.toMatchObject({ code: "ACTION_REJECTED", status: 409 });
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${saved.id}`)[0]?.status,
		).toBe("pending");
		expect(
			(await f.sql`SELECT authorization_id FROM platform_mcp_changes`)[0]?.authorization_id,
		).toBe(owner.id);
		expect((await changes.get(owner.id, saved.id)).status).toBe("pending");
	});

	it("cancels only a pending proposal with current authority", async () => {
		const { id } = await setup();
		const saved = await changes.prepare(id, target, request("entities.write", "cancel"));
		await setPermissions(id, ["catalog.publish.sandbox"]);
		await expect(changes.cancel(id, saved.id)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${saved.id}`)[0]?.status,
		).toBe("pending");
		await setPermissions(id, allBillingPermissions);
		await setRole("Operator");
		await expect(changes.cancel(id, saved.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${saved.id}`)[0]?.status,
		).toBe("pending");
		await setRole("Owner");
		expect((await changes.cancel(id, saved.id)).status).toBe("cancelled");
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${saved.id}`)[0]?.status,
		).toBe("cancelled");
		expect((await changes.cancel(id, saved.id)).status).toBe("cancelled");
		expect(applyCalls).toBe(0);
	});
});

describe("MCP browser approval and listing access", () => {
	it("requires current permission and role to read, reject or approve a pending proposal", async () => {
		const { id, identity } = await setup();
		const saved = await changes.prepare(id, target, request("entities.write", "browser"));
		expect((await changes.browserGet(identity, saved.id)).status).toBe("pending");
		await setPermissions(id, ["catalog.publish.sandbox"]);
		await expect(changes.browserGet(identity, saved.id)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		await expect(changes.decide(identity, saved.id, true, null)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		await expect(changes.decide(identity, saved.id, false, null)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${saved.id}`)[0]?.status,
		).toBe("pending");
		expect(applyCalls).toBe(0);

		await setPermissions(id, allBillingPermissions);
		await setRole("Viewer");
		await expect(changes.browserGet(identity, saved.id)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(changes.decide(identity, saved.id, true, null)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await setRole("Owner");
		const approved = await changes.decide(identity, saved.id, true, null);
		expect(approved.status).toBe("completed");
		expect(applyCalls).toBe(1);
		expect((await changes.decide(identity, saved.id, true, null)).status).toBe("completed");
		expect(applyCalls).toBe(1);

		const rejected = await changes.prepare(id, target, request("entities.write", "browser-reject"));
		await setPermissions(id, ["catalog.publish.sandbox"]);
		await expect(changes.decide(identity, rejected.id, false, null)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await setPermissions(id, allBillingPermissions);
		expect((await changes.decide(identity, rejected.id, false, null)).status).toBe("rejected");
		expect(applyCalls).toBe(1);
	});

	it("requires current authority before returning or storing a recovery result", async () => {
		const { id, identity } = await setup();
		const saved = await changes.prepare(id, target, request("entities.write", "recover"));
		await f.sql`UPDATE platform_mcp_changes SET status='applying' WHERE id=${saved.id}`;
		recovered = { status: 200, body: { recovered: true } };
		await setPermissions(id, ["catalog.publish.sandbox"]);
		await expect(changes.get(id, saved.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(changes.browserGet(identity, saved.id)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(recoverCalls).toBe(0);
		expect(
			(await f.sql`SELECT status,result FROM platform_mcp_changes WHERE id=${saved.id}`)[0],
		).toEqual({
			status: "applying",
			result: null,
		});
		await setPermissions(id, allBillingPermissions);
		expect((await changes.get(id, saved.id)).status).toBe("completed");
		expect(recoverCalls).toBe(1);
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${saved.id}`)[0]?.status,
		).toBe("completed");

		const expiring = await changes.prepare(
			id,
			target,
			request("entities.write", "recover-expired"),
		);
		await f.sql`UPDATE platform_mcp_changes SET status='applying',expires_at=now()-interval '1 second' WHERE id=${expiring.id}`;
		recovered = null;
		await setRole("Viewer");
		await expect(changes.get(id, expiring.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${expiring.id}`)[0]?.status,
		).toBe("applying");
		await setRole("Owner");
		expect((await changes.get(id, expiring.id)).status).toBe("needs_review");
	});

	it("checks stored request binding and recomputes capability and sensitivity", async () => {
		const { id, identity } = await setup();
		const saved = await changes.prepare(id, target, request("entities.write", "binding"));
		await f.sql`UPDATE platform_mcp_changes SET action='catalog.publish' WHERE id=${saved.id}`;
		await expect(changes.get(id, saved.id)).rejects.toMatchObject({
			code: "ACTION_REJECTED",
			status: 409,
		});
		await expect(changes.list(id)).resolves.toEqual([]);
		await expect(changes.browserGet(identity, saved.id)).rejects.toMatchObject({
			code: "ACTION_REJECTED",
			status: 409,
		});
		await expect(changes.decide(identity, saved.id, true, null)).rejects.toMatchObject({
			code: "ACTION_REJECTED",
			status: 409,
		});
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${saved.id}`)[0]?.status,
		).toBe("pending");
		expect(applyCalls).toBe(0);

		await f.sql`UPDATE platform_mcp_changes SET action='entities.write',preview=jsonb_set(preview,'{input,parameters}','["tampered"]'::jsonb) WHERE id=${saved.id}`;
		await expect(changes.get(id, saved.id)).rejects.toMatchObject({ code: "ACTION_REJECTED" });
		await expect(changes.list(id)).resolves.toEqual([]);
		await f.sql`UPDATE platform_mcp_changes SET preview=jsonb_set(preview,'{input,parameters}','[]'::jsonb) WHERE id=${saved.id}`;

		const productionSaved = await changes.prepare(
			id,
			production,
			request("entities.write", "sensitive"),
		);
		await f.sql`UPDATE platform_mcp_changes SET sensitive=false,step_up_action='operations.recover' WHERE id=${productionSaved.id}`;
		const reviewed = await changes.browserGet(identity, productionSaved.id);
		expect(reviewed.stepUp?.action).toBe("operations.write");
		await expect(changes.decide(identity, productionSaved.id, true, null)).rejects.toMatchObject({
			code: "STEP_UP_REQUIRED",
			status: 403,
		});
		expect(
			(
				await f.sql<{ status: string }[]>`
				SELECT status FROM platform_mcp_changes WHERE id=${productionSaved.id}`
			)[0]?.status,
		).toBe("pending");
		expect(applyCalls).toBe(0);
	});

	it("persists apply outcomes after authority changes mid-apply", async () => {
		const { id, identity } = await setup();
		const saved = await changes.prepare(id, target, request("entities.write", "mid-apply"));
		applyHook = async () => {
			await setRole("Viewer");
		};
		await expect(changes.decide(identity, saved.id, true, null)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		expect(applyCalls).toBe(1);
		const [row] = await f.sql<
			{ status: string; result: unknown }[]
		>`SELECT status,result FROM platform_mcp_changes WHERE id=${saved.id}`;
		expect(row).toEqual({ status: "completed", result: applyResult });
		const audits = await f.sql<{ metadata: unknown }[]>`
			SELECT metadata FROM platform_audit_events
			WHERE action='mcp.change_result' AND target=${saved.id}`;
		expect(audits).toHaveLength(1);
		expect(audits[0]?.metadata).toMatchObject({
			action: "entities.write",
			status: "completed",
		});
		await setRole("Owner");
		expect((await changes.get(id, saved.id)).status).toBe("completed");
	});

	it("persists apply outcomes after session revocation mid-apply", async () => {
		const { id, identity } = await setup();
		const saved = await changes.prepare(id, target, request("entities.write", "mid-session"));
		applyHook = async () => {
			await f.sql`UPDATE platform_merchant_sessions SET revoked_at=now() WHERE id=${identity.sessionId}`;
		};
		await expect(changes.decide(identity, saved.id, true, null)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
			status: 401,
		});
		const [row] = await f.sql<
			{ status: string; result: unknown }[]
		>`SELECT status,result FROM platform_mcp_changes WHERE id=${saved.id}`;
		expect(row).toEqual({ status: "completed", result: applyResult });
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE action='mcp.change_result' AND target=${saved.id}`,
		).toHaveLength(1);
	});

	it("maps apply and recovery outcomes consistently and never replays uncertain effects", async () => {
		const { id, identity } = await setup();
		const stale = await changes.prepare(id, target, request("entities.write", "apply-409"));
		applyResult = { status: 409, body: { stale: true } };
		expect((await changes.decide(identity, stale.id, true, null)).status).toBe("stale");

		const failed = await changes.prepare(id, target, request("entities.write", "apply-400"));
		applyResult = { status: 400, body: { failed: true } };
		expect((await changes.decide(identity, failed.id, true, null)).status).toBe("failed");

		applyResult = { status: 503, body: { uncertain: true } };
		const uncertain = await changes.prepare(id, target, request("entities.write", "apply-503"));
		expect((await changes.decide(identity, uncertain.id, true, null)).status).toBe("needs_review");
		expect(applyCalls).toBe(3);
		expect((await changes.decide(identity, uncertain.id, true, null)).status).toBe("needs_review");
		expect(applyCalls).toBe(3);

		const recoveringStale = await changes.prepare(
			id,
			target,
			request("entities.write", "recover-409"),
		);
		await f.sql`UPDATE platform_mcp_changes SET status='applying' WHERE id=${recoveringStale.id}`;
		recovered = { status: 409, body: { recovered: true } };
		expect((await changes.get(id, recoveringStale.id)).status).toBe("stale");

		const recoveringUncertain = await changes.prepare(
			id,
			target,
			request("entities.write", "recover-503"),
		);
		await f.sql`UPDATE platform_mcp_changes SET status='applying' WHERE id=${recoveringUncertain.id}`;
		recovered = { status: 503, body: { recovered: true } };
		const recoveredView = await changes.get(id, recoveringUncertain.id);
		expect(recoveredView.status).toBe("needs_review");
		expect(recoveredView.result).toEqual(recovered);
		expect(applyCalls).toBe(3);
	});

	it("records uncertain thrown apply errors, rethrows them and does not replay", async () => {
		const { id, identity } = await setup();
		const saved = await changes.prepare(id, target, request("entities.write", "apply-throw"));
		applyHook = async () => {
			throw new Error("synthetic uncertain apply");
		};
		await expect(changes.decide(identity, saved.id, true, null)).rejects.toThrow(
			"synthetic uncertain apply",
		);
		expect(applyCalls).toBe(1);
		const [row] = await f.sql<
			{ status: string; result: unknown }[]
		>`SELECT status,result FROM platform_mcp_changes WHERE id=${saved.id}`;
		expect(row).toEqual({ status: "needs_review", result: null });
		const audits = await f.sql<{ metadata: unknown }[]>`
			SELECT metadata FROM platform_audit_events
			WHERE action='mcp.change_result' AND target=${saved.id}`;
		expect(audits).toHaveLength(1);
		expect(audits[0]?.metadata).toMatchObject({ action: "entities.write", status: "needs_review" });
		expect((await changes.decide(identity, saved.id, true, null)).status).toBe("needs_review");
		expect(applyCalls).toBe(1);
	});

	it("persists recovered results before denying changed authority", async () => {
		const { id } = await setup();
		const saved = await changes.prepare(id, target, request("entities.write", "recover-rights"));
		await f.sql`UPDATE platform_mcp_changes SET status='applying' WHERE id=${saved.id}`;
		recovered = { status: 200, body: { recovered: true } };
		recoverHook = async () => {
			await setPermissions(id, ["catalog.publish.sandbox"]);
		};
		await expect(changes.get(id, saved.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
		const [row] = await f.sql<
			{ status: string; result: unknown }[]
		>`SELECT status,result FROM platform_mcp_changes WHERE id=${saved.id}`;
		expect(row).toEqual({ status: "completed", result: recovered });
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE action='mcp.change_result' AND target=${saved.id}`,
		).toHaveLength(1);
	});

	it("filters inaccessible targets and permissions before limiting the newest 25", async () => {
		const { id, browser } = await setup();
		await browser.json("/api/platform/projects", {
			organizationSlug: "acme",
			key: "other",
			name: "Other Project",
		});
		const accessible = [];
		for (let index = 0; index < 25; index += 1)
			accessible.push(
				await changes.prepare(id, target, request("catalog.publish", `accessible-${index}`)),
			);
		const newerInaccessible = [];
		for (let index = 0; index < 3; index += 1)
			newerInaccessible.push(
				await changes.prepare(id, target, request("entities.write", `newer-inaccessible-${index}`)),
			);
		const otherTarget = { projectKey: "other", environment: "sandbox" as const };
		const suspended = [];
		for (let index = 0; index < 3; index += 1)
			suspended.push(
				await changes.prepare(id, otherTarget, request("catalog.publish", `newer-other-${index}`)),
			);
		const newerProduction = [];
		for (let index = 0; index < 2; index += 1)
			newerProduction.push(
				await changes.prepare(
					id,
					production,
					request("catalog.publish", `newer-production-${index}`),
				),
			);
		// Suspended-target, production-only and write rows are all newer than every accessible
		// sandbox catalog row; SQL must filter before LIMIT 25.
		await f.sql`UPDATE projects SET lifecycle_status='suspended' WHERE platform_project_id=(SELECT id FROM platform_projects WHERE key='other')`;
		await setRole("Developer");
		const listed = await changes.list(id);
		expect(listed).toHaveLength(25);
		expect(
			listed.every(
				(item) => item.action === "catalog.publish" && item.scope.projectKey === "example",
			),
		).toBe(true);
		expect(new Set(listed.map((item) => item.id))).toEqual(
			new Set(accessible.map((item) => item.id)),
		);
		for (const item of listed) {
			expect(item).not.toHaveProperty("before");
			expect(item).not.toHaveProperty("after");
			expect(item).not.toHaveProperty("body");
			expect(item).not.toHaveProperty("result");
			expect(item.approvalUrl).toStartWith("https://merchant.example.test/mcp/changes/");
			expect(item.nextSteps.length).toBeGreaterThan(0);
			expect(item.expiresAt).toBeString();
			expect(item.createdAt).toBeString();
		}
		const ids = new Set(listed.map((item) => item.id));
		expect(ids.has(newerInaccessible[0]?.id ?? "")).toBe(false);
		expect(ids.has(suspended[0]?.id ?? "")).toBe(false);
		expect(ids.has(newerProduction[0]?.id ?? "")).toBe(false);
		await expect(changes.get(id, suspended[0]?.id ?? "")).rejects.toMatchObject({
			code: "CONTEXT_UNAVAILABLE",
			status: 404,
		});
		const detail = await changes.get(id, accessible[0]?.id ?? "");
		expect(detail).toHaveProperty("before");
		expect(detail).toHaveProperty("after");
	});

	it("fails closed with accurate errors while writes are disabled", async () => {
		const { id, identity } = await setup();
		const saved = await changes.prepare(id, target, request("entities.write", "disabled"));
		const mcp = f.store.config.mcp;
		if (!mcp) throw new Error("Missing MCP config");
		mcp.writesEnabled = false;
		await expect(changes.capabilities(id, target)).rejects.toMatchObject({
			code: "MCP_WRITES_DISABLED",
			status: 403,
		});
		await expect(
			changes.prepare(id, target, request("entities.write", "disabled-new")),
		).rejects.toMatchObject({ code: "MCP_WRITES_DISABLED", status: 403 });
		await expect(
			changes.inspect(id, target, { resource: "entities", parameters: [], query: {} }),
		).rejects.toMatchObject({ code: "MCP_WRITES_DISABLED", status: 403 });
		await expect(changes.get(id, saved.id)).rejects.toMatchObject({
			code: "MCP_WRITES_DISABLED",
		});
		await expect(changes.list(id)).rejects.toMatchObject({ code: "MCP_WRITES_DISABLED" });
		await expect(changes.browserGet(identity, saved.id)).rejects.toMatchObject({
			code: "MCP_WRITES_DISABLED",
		});
		await expect(changes.decide(identity, saved.id, true, null)).rejects.toMatchObject({
			code: "MCP_WRITES_DISABLED",
		});
		await expect(changes.cancel(id, saved.id)).rejects.toMatchObject({
			code: "MCP_WRITES_DISABLED",
		});
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${saved.id}`)[0]?.status,
		).toBe("pending");
		expect(prepareCalls).toBe(1);
		expect(applyCalls).toBe(0);
		expect(inspectCalls).toBe(0);
		mcp.writesEnabled = true;
		expect((await changes.get(id, saved.id)).status).toBe("pending");
	});

	it("allows get_billing_configuration only with effective operations.write", async () => {
		const { id } = await setup({ permissions: ["catalog.publish.sandbox"] });
		await expect(
			changes.inspect(id, target, { resource: "entities", parameters: [], query: {} }),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		expect(inspectCalls).toBe(0);
		await setPermissions(id, ["operations.write"]);
		await expect(
			changes.inspect(id, target, { resource: "entities", parameters: [], query: {} }),
		).resolves.toEqual({ resource: "entities" });
		expect(inspectCalls).toBe(1);
		await setRole("Developer");
		await expect(
			changes.inspect(id, target, { resource: "entities", parameters: [], query: {} }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(inspectCalls).toBe(1);
		await setRole("Owner");
		await expect(
			scoped(["quotum.read"]).inspect(id, target, {
				resource: "entities",
				parameters: [],
				query: {},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(inspectCalls).toBe(1);
	});
});
