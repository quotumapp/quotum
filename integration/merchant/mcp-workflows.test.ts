import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type {
	BillingChangeDescriptor,
	BillingChangeDisclosure,
	BillingChangesPort,
} from "../../src/platform/application/billing-changes";
import type { MerchantRole, MerchantScope } from "../../src/platform/contracts";
import { type ChangeDisclosure, McpChanges } from "../../src/platform/mcp/changes";
import { McpManagement } from "../../src/platform/mcp/management";
import { mcpChangeApprovalTarget } from "../../src/platform/step-up";
import { MerchantTeam } from "../../src/platform/team";
import {
	MerchantBrowser,
	merchantFixture,
	merchantTestScope,
	onboard,
	stubConnectionValidation,
} from "./fixture";

const f = merchantFixture({
	mcp: {
		origin: "https://api.example.test",
		writesEnabled: true,
		sandboxExecutionEnabled: true,
	},
	connectionValidation: stubConnectionValidation(),
	environmentBilling: {
		async catalogReadiness() {
			return { revisionId: null, providers: [], ready: false };
		},
		async promote() {
			throw new Error("Unused");
		},
	},
});
function defaultChangesPort(): BillingChangesPort {
	const port = f.billingPort.changes;
	if (!port) throw new Error("Billing change port missing");
	return port;
}

const baseChangesPort = defaultChangesPort();
if (!f.connections) throw new Error("Connection service missing");
const connectionService = f.connections;
const management = new McpManagement(
	f.store,
	f.onboarding,
	new MerchantTeam(f.store, f.mailer),
	connectionService,
);

const sandboxTarget = { projectKey: "example", environment: "sandbox" as const };
const productionTarget = { projectKey: "example", environment: "production" as const };
const productionScope: MerchantScope = { ...merchantTestScope, environment: "production" };
const allBillingPermissions = [
	"catalog.publish.sandbox",
	"catalog.publish.production",
	"operations.write",
	"operations.recover",
];

beforeEach(async () => {
	await f.reset();
	const mcp = f.store.config.mcp;
	if (!mcp) throw new Error("Missing MCP config");
	mcp.writesEnabled = true;
	mcp.sandboxExecutionEnabled = true;
	mcp.proposalLimits = undefined;
	mcp.proposalTtlSeconds = undefined;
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

async function insertGrant(
	_browser: MerchantBrowser,
	options: {
		scopes?: readonly string[];
		permissions?: readonly string[] | null;
		sandboxExecution?: boolean;
		role?: MerchantRole;
	} = {},
) {
	if (options.role)
		await f.sql`UPDATE platform_memberships SET role=${options.role} WHERE organization_id=(SELECT id FROM platform_organizations WHERE slug='acme')`;
	const scopes = options.scopes ?? [
		"quotum.read",
		"quotum.billing.write",
		"quotum.management",
		"quotum.sandbox.execute",
	];
	const permissions =
		options.permissions === undefined
			? [...allBillingPermissions, "project.create", "team.manage", "credentials.production"]
			: options.permissions;
	const [row] =
		permissions === null
			? await f.sql<{ id: string }[]>`
				INSERT INTO platform_mcp_authorizations(principal_id,organization_id,client_id,client_name,scopes,permissions,sandbox_execution,expires_at,approved_at)
				SELECT m.principal_id,m.organization_id,'quotum-claude-code','Workflow test',${JSON.stringify(scopes)}::text::jsonb,NULL,${options.sandboxExecution ?? false},now()+interval '30 days',now()
				FROM platform_memberships m JOIN platform_organizations o ON o.id=m.organization_id
				WHERE o.slug='acme' LIMIT 1 RETURNING id`
			: await f.sql<{ id: string }[]>`
				INSERT INTO platform_mcp_authorizations(principal_id,organization_id,client_id,client_name,scopes,permissions,sandbox_execution,expires_at,approved_at)
				SELECT m.principal_id,m.organization_id,'quotum-claude-code','Workflow test',${JSON.stringify(scopes)}::text::jsonb,${JSON.stringify(permissions)}::text::jsonb,${options.sandboxExecution ?? false},now()+interval '30 days',now()
				FROM platform_memberships m JOIN platform_organizations o ON o.id=m.organization_id
				WHERE o.slug='acme' LIMIT 1 RETURNING id`;
	if (!row) throw new Error("Missing grant");
	return row.id;
}

async function setup(
	options: {
		scopes?: readonly string[];
		permissions?: readonly string[] | null;
		sandboxExecution?: boolean;
		role?: MerchantRole;
		tokenScopes?: readonly string[];
		port?: BillingChangesPort;
		management?: McpManagement;
	} = {},
) {
	const browser = new MerchantBrowser(f);
	await onboard(browser);
	const identity = await identityOf(browser);
	const grantId = await insertGrant(browser, options);
	const changes = new McpChanges(
		f.store,
		options.port ?? baseChangesPort,
		options.tokenScopes,
		options.management ?? management,
	);
	return { browser, identity, grantId, changes };
}

class StepUpRaceManagement extends McpManagement {
	beforeApply: (() => Promise<void>) | null = null;
	override async apply(
		context: Parameters<McpManagement["apply"]>[0],
		preview: Parameters<McpManagement["apply"]>[1],
		key: Parameters<McpManagement["apply"]>[2],
		identity: Parameters<McpManagement["apply"]>[3],
		approval: Parameters<McpManagement["apply"]>[4],
	) {
		const hook = this.beforeApply;
		this.beforeApply = null;
		if (hook) await hook();
		return await super.apply(context, preview, key, identity, approval);
	}
}

function createStepUpRaceManagement(): StepUpRaceManagement {
	return new StepUpRaceManagement(
		f.store,
		f.onboarding,
		new MerchantTeam(f.store, f.mailer),
		connectionService,
	);
}

function serializedContains(value: unknown, marker: string): boolean {
	return JSON.stringify(value)?.includes(marker) === true;
}

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function descriptor(
	action: string,
	capability: BillingChangeDescriptor["capability"],
	stepUpAction: BillingChangeDescriptor["stepUpAction"],
): BillingChangeDescriptor {
	return { action, capability, stepUpAction, alwaysSensitive: false };
}

function createFakePort(input: {
	actions: readonly BillingChangeDescriptor[];
	direct?: (preview: Awaited<ReturnType<BillingChangesPort["prepare"]>>) => boolean;
	apply?: BillingChangesPort["apply"];
}): {
	port: BillingChangesPort;
	calls: { prepare: number; apply: number; recover: number };
} {
	const calls = { prepare: 0, apply: 0, recover: 0 };
	const port: BillingChangesPort = {
		actions: input.actions,
		async inspect() {
			return {};
		},
		async prepare(_context, change) {
			calls.prepare += 1;
			return {
				input: change,
				before: {},
				after: change.body,
				fingerprint: "f".repeat(64),
			};
		},
		canExecuteDirectly: input.direct,
		async apply(context, preview, key, options) {
			calls.apply += 1;
			if (input.apply) return await input.apply(context, preview, key, options);
			return { status: 200, body: { success: true, data: { applied: true } } };
		},
		async recover() {
			calls.recover += 1;
			return null;
		},
	};
	return { port, calls };
}

describe("unified change workflow", () => {
	it("prepares and approves organization management proposals with management-only consent and shared quota", async () => {
		const { changes, grantId, identity } = await setup({
			scopes: ["quotum.read", "quotum.management"],
			permissions: ["project.create", "team.manage"],
			tokenScopes: ["quotum.read", "quotum.management"],
		});
		const proposal = await changes.prepare(grantId, undefined, {
			action: "projects.create",
			parameters: [],
			body: { name: "Workflow Project", key: "workflow" },
			requestKey: "org-create",
			reason: "Create the workflow project",
		});
		expect(proposal.scope).toEqual({ kind: "organization", organizationSlug: "acme" });
		expect(proposal.stepUp).toBeNull();
		expect(proposal.directEligible).toBe(false);
		const [row] = await f.sql<
			{
				project_instance_id: string | null;
				step_up_action: string | null;
				direct_eligible: boolean;
				scope: unknown;
			}[]
		>`SELECT project_instance_id,step_up_action,direct_eligible,scope FROM platform_mcp_changes WHERE id=${proposal.id}`;
		expect(row).toEqual({
			project_instance_id: null,
			step_up_action: null,
			direct_eligible: false,
			scope: { kind: "organization", organizationSlug: "acme" },
		});

		// Discovery includes organization actions without any billing write consent.
		const capabilities = await changes.capabilities(grantId, sandboxTarget);
		expect(capabilities.find((action) => action.action === "projects.create")).toMatchObject({
			permission: "project.create",
			capability: "project.create",
			target: "organization",
			scope: "quotum.management",
			available: true,
		});
		expect(capabilities.find((action) => action.action === "entities.write")?.available).toBe(
			false,
		);

		// Billing actions cannot run on management-only consent and target rules are explicit.
		await expect(
			changes.prepare(grantId, sandboxTarget, {
				action: "entities.write",
				parameters: ["customer-a"],
				body: { externalId: "team-a", kind: "team" },
				requestKey: "no-billing",
				reason: "Not allowed",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(
			changes.prepare(grantId, sandboxTarget, {
				action: "projects.create",
				parameters: [],
				body: { name: "Wrong Target", key: "wrong" },
				requestKey: "wrong-target",
				reason: "Not allowed",
			}),
		).rejects.toMatchObject({ code: "ACTION_REJECTED", status: 400 });
		await expect(
			changes.prepare(grantId, undefined, {
				action: "credentials.rotate",
				parameters: [],
				body: { access: "full" },
				requestKey: "missing-env",
				reason: "Not allowed",
			}),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });

		const mcp = f.store.config.mcp;
		if (!mcp) throw new Error("Missing MCP config");
		mcp.proposalLimits = {
			maxPending: 1,
			maxDaily: 1000,
			maxProposalBytes: 131072,
			maxRetainedBytes: 1048576,
		};
		await expect(
			changes.prepare(grantId, undefined, {
				action: "team.invitations.create",
				parameters: [],
				body: { email: "quota@example.com", role: "Developer" },
				requestKey: "quota-blocked",
				reason: "Quota check",
			}),
		).rejects.toMatchObject({ code: "MCP_QUOTA_EXCEEDED", status: 429 });
		mcp.proposalLimits = undefined;

		const list = await changes.list(grantId);
		expect(list.find((item) => item.id === proposal.id)).toMatchObject({
			scope: { kind: "organization", organizationSlug: "acme" },
			stepUp: null,
			directEligible: false,
		});
		expect(list.find((item) => item.id === proposal.id)).not.toHaveProperty("before");
		expect(list.find((item) => item.id === proposal.id)).not.toHaveProperty("result");

		const approved = await changes.decide(identity, proposal.id, true, null, proposal.requestHash);
		expect(approved.status).toBe("completed");
		expect(approved.scope).toEqual({ kind: "organization", organizationSlug: "acme" });
		expect(approved.result).toMatchObject({ status: 200, body: { success: true } });
		expect(await f.sql`SELECT id FROM platform_projects WHERE key='workflow'`).toHaveLength(1);
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE action='mcp.change_approved' AND target=${proposal.id}`,
		).toHaveLength(1);
		const replay = await changes.decide(identity, proposal.id, true, null, proposal.requestHash);
		expect(replay.status).toBe("completed");
		expect(await f.sql`SELECT id FROM platform_projects WHERE key='workflow'`).toHaveLength(1);
		expect((await changes.get(grantId, proposal.id)).status).toBe("completed");
		expect((await changes.browserGet(identity, proposal.id)).scope).toEqual({
			kind: "organization",
			organizationSlug: "acme",
		});

		// An organization action cannot be cancelled or approved after its consent is withdrawn.
		const pending = await changes.prepare(grantId, undefined, {
			action: "team.invitations.create",
			parameters: [],
			body: { email: "revoked@example.com", role: "Viewer" },
			requestKey: "withdraw",
			reason: "Invite later",
		});
		await f.sql`UPDATE platform_mcp_authorizations SET permissions=${JSON.stringify(["credentials.production"])}::text::jsonb WHERE id=${grantId}`;
		await expect(
			changes.prepare(grantId, undefined, {
				action: "projects.create",
				parameters: [],
				body: { name: "Blocked", key: "blocked" },
				requestKey: "after-withdraw",
				reason: "Denied",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(changes.browserGet(identity, pending.id)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		await expect(
			changes.decide(identity, pending.id, true, null, pending.requestHash),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${pending.id}`)[0]?.status,
		).toBe("pending");
	});

	it("caps management actions at live role, saved selections and token scopes", async () => {
		const { changes, grantId, identity } = await setup({
			scopes: ["quotum.read", "quotum.management"],
			permissions: ["project.create"],
			tokenScopes: ["quotum.read", "quotum.management"],
		});
		const payload = {
			action: "projects.create",
			parameters: [],
			body: { name: "Guarded", key: "guarded" },
			requestKey: "guarded",
			reason: "Role and consent test",
		};
		const prepared = await changes.prepare(grantId, undefined, payload);
		await f.sql`UPDATE platform_memberships SET role='Viewer' WHERE organization_id=(SELECT id FROM platform_organizations WHERE slug='acme')`;
		await expect(changes.prepare(grantId, undefined, payload)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		await expect(changes.browserGet(identity, prepared.id)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		expect((await changes.list(grantId)).map((item) => item.id)).toEqual([]);
		await f.sql`UPDATE platform_memberships SET role='Owner' WHERE organization_id=(SELECT id FROM platform_organizations WHERE slug='acme')`;

		const narrowed = new McpChanges(f.store, baseChangesPort, ["quotum.read"], management);
		await expect(narrowed.prepare(grantId, undefined, payload)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		await expect(narrowed.capabilities(grantId)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		const orgOnly = await changes.capabilities(grantId);
		expect(orgOnly.some((action) => action.action === "projects.create")).toBe(true);

		// Legacy grants without saved selections stay read-only for management too.
		const legacyId = await insertGrant(new MerchantBrowser(f), {
			scopes: ["quotum.read", "quotum.management"],
			permissions: null,
			sandboxExecution: false,
		});
		const legacy = new McpChanges(f.store, baseChangesPort, undefined, management);
		await expect(legacy.prepare(legacyId, undefined, payload)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(legacy.capabilities(legacyId)).rejects.toThrow("management consent");

		const billingOnlyId = await insertGrant(new MerchantBrowser(f), {
			scopes: ["quotum.read", "quotum.billing.write"],
			permissions: ["operations.write"],
			role: "Owner",
		});
		await expect(changes.prepare(billingOnlyId, undefined, payload)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		await expect(changes.prepare(grantId, undefined, payload)).resolves.toMatchObject({
			id: prepared.id,
		});
	});

	it("consumes native production step-up once and returns a browser-only credential disclosure", async () => {
		const { changes, grantId, identity, browser } = await setup({
			scopes: ["quotum.read", "quotum.management"],
			permissions: ["credentials.production"],
			tokenScopes: ["quotum.read", "quotum.management"],
		});
		const proposal = await changes.prepare(grantId, productionTarget, {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "full" },
			requestKey: "rotate-full",
			reason: "Rotate the production full credential",
		});
		expect(proposal.stepUp?.action).toBe("credentials.rotate");
		expect(proposal.directEligible).toBe(false);

		await expect(
			changes.decide(identity, proposal.id, true, null, proposal.requestHash),
		).rejects.toMatchObject({ code: "STEP_UP_REQUIRED", status: 403 });
		await expect(
			changes.decide(identity, proposal.id, true, "not-a-real-step-up-token", proposal.requestHash),
		).rejects.toMatchObject({ code: "STEP_UP_EXPIRED", status: 409 });
		expect(await f.sql`SELECT id FROM platform_project_api_credentials`).toHaveLength(0);
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${proposal.id}`)[0]?.status,
		).toBe("pending");
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE action='mcp.change_approved'`,
		).toHaveLength(0);

		const challenge = await browser.json<{ id: string }>("/api/platform/step-up", {
			scope: productionScope,
			action: "credentials.rotate",
			target: mcpChangeApprovalTarget({
				changeId: proposal.id,
				requestHash: proposal.requestHash,
			}),
			returnTo: "/",
		});
		await f.sql`DELETE FROM platform_rate_limits`;
		const token = await browser.completeStepUp(challenge.id);
		const approved = await changes.decide(identity, proposal.id, true, token, proposal.requestHash);
		expect(approved.status).toBe("completed");
		const disclosure = approved.disclosure as ChangeDisclosure | undefined;
		expect(disclosure?.kind).toBe("credential");
		expect(disclosure?.value).toMatch(/^pqpk_[A-Za-z0-9_-]{43}$/);
		const secret = disclosure?.value ?? "";
		expect(JSON.stringify(approved.result)).not.toContain(secret);
		expect(JSON.stringify(approved)).toContain("disclosure");
		const [stored] = await f.sql<{ status: string; result: unknown }[]>`
			SELECT status,result FROM platform_mcp_changes WHERE id=${proposal.id}`;
		expect(stored?.status).toBe("completed");
		expect(JSON.stringify(stored)).not.toContain(secret);
		expect(JSON.stringify(stored)).not.toContain("disclosure");
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE target=${proposal.id} AND metadata::text LIKE ${`%${secret}%`}`,
		).toHaveLength(0);
		expect(JSON.stringify(await f.sql`SELECT * FROM platform_connection_operations`)).not.toContain(
			secret,
		);
		expect(
			JSON.stringify(
				await f.sql`
					SELECT result FROM platform_idempotency
					WHERE principal_id=${identity.principalId} AND key=${`mcp:${proposal.id}`}`,
			),
		).not.toContain(secret);
		expect(
			await f.sql`SELECT consumed_at FROM platform_step_up_grants WHERE consumed_at IS NOT NULL`,
		).toHaveLength(1);
		expect(
			await f.sql`SELECT id FROM platform_project_api_credentials WHERE access='full' AND revoked_at IS NULL`,
		).toHaveLength(1);

		const browserView = await changes.browserGet(identity, proposal.id);
		expect(browserView).not.toHaveProperty("disclosure");
		expect(JSON.stringify(browserView)).not.toContain(secret);
		const replay = await changes.decide(identity, proposal.id, true, token, proposal.requestHash);
		expect(replay.status).toBe("completed");
		expect(replay).not.toHaveProperty("disclosure");
		expect(JSON.stringify(replay)).not.toContain(secret);
		expect(
			await f.sql`SELECT id FROM platform_project_api_credentials WHERE access='full' AND revoked_at IS NULL`,
		).toHaveLength(1);
	});

	it("restores a post-claim native step-up failure to pending and then succeeds once", async () => {
		const race = createStepUpRaceManagement();
		const { changes, grantId, identity, browser } = await setup({
			management: race,
			scopes: ["quotum.read", "quotum.management"],
			permissions: ["credentials.production"],
			tokenScopes: ["quotum.read", "quotum.management"],
		});
		const proposal = await changes.prepare(grantId, productionTarget, {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "full" },
			requestKey: "native-step-up-restore",
			reason: "Restore after a native confirmation race",
		});
		const issueToken = async () => {
			const challenge = await browser.json<{ id: string }>("/api/platform/step-up", {
				scope: productionScope,
				action: "credentials.rotate",
				target: mcpChangeApprovalTarget({
					changeId: proposal.id,
					requestHash: proposal.requestHash,
				}),
				returnTo: "/",
			});
			await f.sql`DELETE FROM platform_rate_limits`;
			return await browser.completeStepUp(challenge.id);
		};
		const racedToken = await issueToken();
		race.beforeApply = async () => {
			// Another request consumed the grant after this approval claimed the proposal.
			await f.sql`
				UPDATE platform_step_up_grants SET consumed_at=now()
				WHERE token_hash=${f.store.hash(racedToken)} AND consumed_at IS NULL`;
		};
		const failure = await changes
			.decide(identity, proposal.id, true, racedToken, proposal.requestHash)
			.catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "STEP_UP_EXPIRED", status: 409 });
		expect(failure).not.toHaveProperty("disclosure");
		const [restored] = await f.sql<
			{ status: string; result: unknown; applied_at: Date | null }[]
		>`SELECT status,result,applied_at FROM platform_mcp_changes WHERE id=${proposal.id}`;
		expect(restored).toEqual({ status: "pending", result: null, applied_at: null });
		expect(await f.sql`SELECT id FROM platform_project_api_credentials`).toHaveLength(0);
		expect(await f.sql`SELECT id FROM platform_connection_operations`).toHaveLength(0);
		expect(
			await f.sql`SELECT principal_id FROM platform_idempotency WHERE key=${`mcp:${proposal.id}`}`,
		).toHaveLength(0);
		expect(
			await f.sql`
				SELECT id FROM platform_audit_events
				WHERE action IN ('mcp.change_result','credential.issued','credential.rotated')`,
		).toHaveLength(0);

		const freshToken = await issueToken();
		const approved = await changes.decide(
			identity,
			proposal.id,
			true,
			freshToken,
			proposal.requestHash,
		);
		expect(approved.status).toBe("completed");
		const disclosure = approved.disclosure as ChangeDisclosure | undefined;
		expect(disclosure?.kind).toBe("credential");
		const secret = disclosure?.value ?? "";
		expect(secret.startsWith("pqpk_")).toBe(true);
		expect(serializedContains(approved.result, secret)).toBe(false);
		const [stored] = await f.sql<{ status: string; result: unknown }[]>`
			SELECT status,result FROM platform_mcp_changes WHERE id=${proposal.id}`;
		expect(stored?.status).toBe("completed");
		expect(serializedContains(stored?.result, secret)).toBe(false);
		expect(serializedContains(stored?.result, "disclosure")).toBe(false);
		expect(
			serializedContains(
				await f.sql`
					SELECT result FROM platform_idempotency
					WHERE principal_id=${identity.principalId} AND key=${`mcp:${proposal.id}`}`,
				secret,
			),
		).toBe(false);
		expect(
			serializedContains(await f.sql`SELECT * FROM platform_connection_operations`, secret),
		).toBe(false);
		expect(
			serializedContains(await f.sql`SELECT metadata FROM platform_audit_events`, secret),
		).toBe(false);
		expect(
			await f.sql`
				SELECT count(*)::int AS count FROM platform_project_api_credentials
				WHERE access='full' AND revoked_at IS NULL`,
		).toEqual([{ count: 1 }]);

		const replay = await changes.decide(
			identity,
			proposal.id,
			true,
			freshToken,
			proposal.requestHash,
		);
		expect(replay.status).toBe("completed");
		expect(replay).not.toHaveProperty("disclosure");
		expect(serializedContains(replay, secret)).toBe(false);
		expect(
			await f.sql`
				SELECT count(*)::int AS count FROM platform_project_api_credentials
				WHERE access='full' AND revoked_at IS NULL`,
		).toEqual([{ count: 1 }]);
		expect(
			await f.sql`
				SELECT count(*)::int AS count FROM platform_connection_operations
				WHERE request_key=${`mcp:${proposal.id}`}`,
		).toEqual([{ count: 1 }]);
		expect(
			await f.sql`
				SELECT count(*)::int AS count FROM platform_idempotency
				WHERE principal_id=${identity.principalId} AND key=${`mcp:${proposal.id}`}`,
		).toEqual([{ count: 1 }]);
	});

	it("does not undo a terminal decision while restoring a post-claim step-up failure", async () => {
		const race = createStepUpRaceManagement();
		const { changes, grantId, identity, browser } = await setup({
			management: race,
			scopes: ["quotum.read", "quotum.management"],
			permissions: ["credentials.production"],
			tokenScopes: ["quotum.read", "quotum.management"],
		});
		const proposal = await changes.prepare(grantId, productionTarget, {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "full" },
			requestKey: "native-step-up-terminal",
			reason: "Keep a terminal decision on restore",
		});
		const challenge = await browser.json<{ id: string }>("/api/platform/step-up", {
			scope: productionScope,
			action: "credentials.rotate",
			target: mcpChangeApprovalTarget({
				changeId: proposal.id,
				requestHash: proposal.requestHash,
			}),
			returnTo: "/",
		});
		await f.sql`DELETE FROM platform_rate_limits`;
		const token = await browser.completeStepUp(challenge.id);
		const terminalResult = {
			status: 200,
			body: { success: true, data: { access: "full" } },
		};
		race.beforeApply = async () => {
			// Simulate a terminal recovery committing before the native confirmation fails.
			await f.sql`
				UPDATE platform_mcp_changes
				SET status='completed',result=${JSON.stringify(terminalResult)}::text::jsonb,applied_at=now()
				WHERE id=${proposal.id}`;
			await f.sql`
				UPDATE platform_step_up_grants SET consumed_at=now()
				WHERE token_hash=${f.store.hash(token)} AND consumed_at IS NULL`;
		};
		const failure = await changes
			.decide(identity, proposal.id, true, token, proposal.requestHash)
			.catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "STEP_UP_EXPIRED", status: 409 });
		const [row] = await f.sql<{ status: string; result: unknown }[]>`
			SELECT status,result FROM platform_mcp_changes WHERE id=${proposal.id}`;
		expect(row).toEqual({ status: "completed", result: terminalResult });
		expect(await f.sql`SELECT id FROM platform_project_api_credentials`).toHaveLength(0);
		expect(await f.sql`SELECT id FROM platform_connection_operations`).toHaveLength(0);
		expect(
			await f.sql`SELECT principal_id FROM platform_idempotency WHERE key=${`mcp:${proposal.id}`}`,
		).toHaveLength(0);
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE action='mcp.change_result' AND target=${proposal.id}`,
		).toHaveLength(0);
		const view = await changes.browserGet(identity, proposal.id);
		expect(view.status).toBe("completed");
		expect(view.result).toEqual(terminalResult);
		expect(view).not.toHaveProperty("disclosure");
	});

	it("omits wrong-action disclosures and keeps the approval request hash check", async () => {
		const secret = "whsec_workflow_wrong_action_secret";
		const fake = createFakePort({
			actions: [descriptor("catalog.publish", "catalog.publish.sandbox", "catalog.publish")],
			async apply() {
				return {
					status: 201,
					body: { success: true, data: { secret: null, secretDisclosed: false } },
					disclosure: { kind: "webhookSecret", value: secret },
				};
			},
		});
		const { changes, grantId, identity } = await setup({
			port: fake.port,
			scopes: ["quotum.read", "quotum.billing.write"],
			permissions: ["catalog.publish.sandbox"],
		});
		const proposal = await changes.prepare(grantId, sandboxTarget, {
			action: "catalog.publish",
			parameters: [],
			body: { catalog: {} },
			requestKey: "webhook-secret",
			reason: "Create endpoint",
		});
		await expect(
			changes.decide(identity, proposal.id, true, null, "0".repeat(64)),
		).rejects.toMatchObject({ code: "ACTION_MISMATCH", status: 409 });
		expect(
			(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${proposal.id}`)[0]?.status,
		).toBe("pending");
		const approved = await changes.decide(identity, proposal.id, true, null, proposal.requestHash);
		expect(approved.status).toBe("completed");
		expect(approved).not.toHaveProperty("disclosure");
		expect(serializedContains(approved, secret)).toBe(false);
		const [row] = await f.sql<{ result: unknown }[]>`
			SELECT result FROM platform_mcp_changes WHERE id=${proposal.id}`;
		expect(serializedContains(row?.result, secret)).toBe(false);
		expect(serializedContains(row?.result, "disclosure")).toBe(false);
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE action='mcp.change_result' AND metadata::text LIKE ${`%${secret}%`}`,
		).toHaveLength(0);
		const view = await changes.browserGet(identity, proposal.id);
		expect(view).not.toHaveProperty("disclosure");
		expect(serializedContains(view, secret)).toBe(false);
		const replay = await changes.decide(identity, proposal.id, true, null, proposal.requestHash);
		expect(replay.status).toBe("completed");
		expect(replay).not.toHaveProperty("disclosure");
		expect(serializedContains(replay, secret)).toBe(false);
		expect(fake.calls.apply).toBe(1);
	});

	it("maps real webhook descriptors to management-scope permissions and derived capabilities", async () => {
		const { changes, grantId, identity } = await setup({
			port: baseChangesPort,
			scopes: ["quotum.read", "quotum.management"],
			permissions: ["webhooks.sandbox"],
			tokenScopes: ["quotum.read", "quotum.management"],
		});
		const capabilities = await changes.capabilities(grantId, sandboxTarget);
		expect(
			capabilities.find((action) => action.action === "webhooks.endpoints.create"),
		).toMatchObject({
			permission: "webhooks.sandbox",
			capability: "sandbox.configure",
			scope: "quotum.management",
			target: "environment",
			available: true,
		});
		const proposal = await changes.prepare(grantId, sandboxTarget, {
			action: "webhooks.endpoints.create",
			parameters: [],
			body: {
				url: "https://hooks.example.test/events",
				description: "Workflow events",
				eventTypes: ["invoice.paid"],
				enabled: true,
			},
			requestKey: "real-webhook",
			reason: "Create a webhook endpoint",
		});
		expect(proposal.stepUp).toBeNull();
		const approved = await changes.decide(identity, proposal.id, true, null, proposal.requestHash);
		expect(approved.status).toBe("completed");
		expect(approved.disclosure?.kind).toBe("webhookSecret");
		const secret = approved.disclosure?.value ?? "";
		expect(secret).toMatch(/^whsec_/);
		expect(JSON.stringify(approved.result)).not.toContain(secret);
		const [stored] = await f.sql<{ result: unknown }[]>`
			SELECT result FROM platform_mcp_changes WHERE id=${proposal.id}`;
		expect(JSON.stringify(stored?.result)).not.toContain(secret);
		expect(JSON.stringify(stored?.result)).not.toContain("disclosure");
		const receipts = await f.sql<{ response: unknown }[]>`
			SELECT response FROM billing_administration_receipts
			WHERE operation_key=${`mcp:${proposal.id}`}`;
		expect(receipts).toHaveLength(1);
		expect(JSON.stringify(receipts)).not.toContain(secret);
		expect(JSON.stringify(receipts)).not.toContain("disclosure");
		const replay = await changes.decide(identity, proposal.id, true, null, proposal.requestHash);
		expect(replay.status).toBe("completed");
		expect(replay).not.toHaveProperty("disclosure");

		const created = approved.result as {
			body: { data: { endpoint: { id: string } } };
		};
		const endpointId = created.body.data.endpoint.id;
		expect(endpointId).toMatch(/^[0-9a-f-]{36}$/);
		const rotateProposal = await changes.prepare(grantId, sandboxTarget, {
			action: "webhooks.endpoints.rotate-secret",
			parameters: [endpointId],
			body: { overlapHours: 0 },
			requestKey: "real-webhook-rotate",
			reason: "Rotate the webhook endpoint secret",
		});
		expect(rotateProposal.stepUp).toBeNull();
		const rotated = await changes.decide(
			identity,
			rotateProposal.id,
			true,
			null,
			rotateProposal.requestHash,
		);
		expect(rotated.status).toBe("completed");
		expect(rotated.disclosure?.kind).toBe("webhookSecret");
		const rotatedSecret = rotated.disclosure?.value ?? "";
		expect(rotatedSecret.startsWith("whsec_")).toBe(true);
		expect(rotatedSecret === secret).toBe(false);
		expect(serializedContains(rotated.result, rotatedSecret)).toBe(false);
		const [rotatedStored] = await f.sql<{ result: unknown }[]>`
			SELECT result FROM platform_mcp_changes WHERE id=${rotateProposal.id}`;
		expect(serializedContains(rotatedStored?.result, rotatedSecret)).toBe(false);
		expect(serializedContains(rotatedStored?.result, "disclosure")).toBe(false);
		const rotatedReplay = await changes.decide(
			identity,
			rotateProposal.id,
			true,
			null,
			rotateProposal.requestHash,
		);
		expect(rotatedReplay.status).toBe("completed");
		expect(rotatedReplay).not.toHaveProperty("disclosure");
		expect(serializedContains(rotatedReplay, rotatedSecret)).toBe(false);
	});

	it("returns hosted commercial links only for fresh hosted checkout and payment setup approvals", async () => {
		const hostedCheckoutUrl = "https://checkout.stripe.test/session/cs_synthetic_plan";
		const hostedProductUrl = "https://checkout.stripe.test/session/cs_synthetic_product";
		const setupUrl = "https://checkout.stripe.test/setup/cs_setup_synthetic";
		const responses: Array<{
			status: number;
			body: unknown;
			disclosure: BillingChangeDisclosure;
		}> = [
			{
				status: 200,
				body: { success: true, data: { kind: "checkout", duplicate: false } },
				disclosure: { kind: "hostedUrl", value: hostedCheckoutUrl },
			},
			{
				status: 201,
				body: {
					success: true,
					data: {
						kind: "checkout",
						duplicate: false,
						promotionRedemption: { id: "promo-synthetic", status: "applied" },
					},
				},
				disclosure: { kind: "hostedUrl", value: hostedProductUrl },
			},
			{
				status: 200,
				body: {
					success: true,
					data: {
						kind: "payment_setup",
						setupId: "setup-synthetic",
						status: "awaiting_customer",
						expiresAt: "2099-01-01T00:00:00.000Z",
						reused: false,
						plan: null,
					},
				},
				disclosure: { kind: "hostedUrl", value: setupUrl },
			},
		];
		const fake = createFakePort({
			actions: [descriptor("commercial.execute", "operations.write", "operations.write")],
			async apply() {
				const next = responses.shift();
				if (!next) throw new Error("Unexpected commercial apply");
				return next;
			},
		});
		const { changes, grantId, identity } = await setup({
			port: fake.port,
			scopes: ["quotum.read", "quotum.billing.write"],
			permissions: ["operations.write"],
		});
		const scenarios: Array<{ body: unknown; url: string }> = [
			{
				body: {
					intent: {
						kind: "checkout_plan",
						planKey: "pro",
						quantities: {},
						uiMode: "hosted",
					},
				},
				url: hostedCheckoutUrl,
			},
			{
				body: { intent: { kind: "checkout_product", productKey: "credits" } },
				url: hostedProductUrl,
			},
			{ body: { intent: { kind: "setup_payment", currency: "usd" } }, url: setupUrl },
		];
		for (const [index, scenario] of scenarios.entries()) {
			const proposal = await changes.prepare(grantId, sandboxTarget, {
				action: "commercial.execute",
				parameters: ["customer-a"],
				body: scenario.body,
				requestKey: `commercial-hosted-${index}`,
				reason: "Approve a hosted commercial link",
			});
			const approved = await changes.decide(
				identity,
				proposal.id,
				true,
				null,
				proposal.requestHash,
			);
			expect(approved.status).toBe("completed");
			const disclosure = approved.disclosure as ChangeDisclosure | undefined;
			expect(disclosure?.kind).toBe("hostedUrl");
			expect(disclosure?.value === scenario.url).toBe(true);
			expect(serializedContains(approved.result, scenario.url)).toBe(false);
			const [stored] = await f.sql<{ status: string; result: unknown }[]>`
				SELECT status,result FROM platform_mcp_changes WHERE id=${proposal.id}`;
			expect(stored?.status).toBe("completed");
			expect(serializedContains(stored, scenario.url)).toBe(false);
			expect(serializedContains(stored, "disclosure")).toBe(false);
			const replay = await changes.decide(identity, proposal.id, true, null, proposal.requestHash);
			expect(replay.status).toBe("completed");
			expect(replay).not.toHaveProperty("disclosure");
			expect(serializedContains(replay, scenario.url)).toBe(false);
			const view = await changes.get(grantId, proposal.id);
			expect(view).not.toHaveProperty("disclosure");
			expect(serializedContains(view, scenario.url)).toBe(false);
		}
		expect(fake.calls.apply).toBe(3);
	});

	it("omits hosted commercial disclosures for mismatched, stale, linked, embedded or non-2xx results", async () => {
		const rejectedUrl = "https://checkout.stripe.test/session/cs_synthetic_rejected";
		const wrongKindSecret = "whsec_synthetic_wrong_kind";
		const cases: Array<{
			body: unknown;
			response: {
				status: number;
				body: unknown;
				disclosure: BillingChangeDisclosure;
			};
			expectedStatus: string;
		}> = [
			{
				body: { intent: { kind: "setup_payment", currency: "usd" } },
				response: {
					status: 200,
					body: { success: true, data: { kind: "checkout", duplicate: false } },
					disclosure: { kind: "hostedUrl", value: rejectedUrl },
				},
				expectedStatus: "completed",
			},
			{
				body: { intent: { kind: "checkout_product", productKey: "credits" } },
				response: {
					status: 200,
					body: {
						success: true,
						data: {
							kind: "payment_setup",
							setupId: "setup-synthetic",
							status: "awaiting_customer",
							expiresAt: "2099-01-01T00:00:00.000Z",
							reused: false,
							plan: null,
						},
					},
					disclosure: { kind: "hostedUrl", value: rejectedUrl },
				},
				expectedStatus: "completed",
			},
			{
				body: {
					intent: {
						kind: "checkout_plan",
						planKey: "pro",
						quantities: {},
						uiMode: "embedded",
					},
				},
				response: {
					status: 200,
					body: { success: true, data: { kind: "checkout", duplicate: false } },
					disclosure: { kind: "hostedUrl", value: rejectedUrl },
				},
				expectedStatus: "completed",
			},
			{
				body: {
					intent: {
						kind: "checkout_product",
						productKey: "credits",
						successUrl: "https://caller.example.test/return",
					},
				},
				response: {
					status: 200,
					body: { success: true, data: { kind: "checkout", duplicate: false } },
					disclosure: { kind: "hostedUrl", value: rejectedUrl },
				},
				expectedStatus: "completed",
			},
			{
				body: { intent: { kind: "checkout_product", productKey: "credits" } },
				response: {
					status: 200,
					body: { success: true, data: { kind: "checkout", duplicate: true } },
					disclosure: { kind: "hostedUrl", value: rejectedUrl },
				},
				expectedStatus: "completed",
			},
			{
				body: { intent: { kind: "setup_payment", currency: "usd" } },
				response: {
					status: 200,
					body: {
						success: true,
						data: {
							kind: "payment_setup",
							setupId: "setup-synthetic",
							status: "awaiting_customer",
							expiresAt: "2099-01-01T00:00:00.000Z",
							reused: true,
							plan: null,
						},
					},
					disclosure: { kind: "hostedUrl", value: rejectedUrl },
				},
				expectedStatus: "completed",
			},
			{
				body: {
					intent: {
						kind: "subscription_change",
						externalSubscriptionId: "sub-synthetic",
						targetPlanKey: "pro",
						quantities: {},
					},
				},
				response: {
					status: 200,
					body: { success: true, data: { kind: "checkout", duplicate: false } },
					disclosure: { kind: "hostedUrl", value: rejectedUrl },
				},
				expectedStatus: "completed",
			},
			{
				body: { intent: { kind: "checkout_product", productKey: "credits" } },
				response: {
					status: 409,
					body: {
						success: false,
						error: { code: "STALE_STATE", message: "Synthetic stale commercial state" },
					},
					disclosure: { kind: "hostedUrl", value: rejectedUrl },
				},
				expectedStatus: "stale",
			},
			{
				body: { intent: { kind: "checkout_product", productKey: "credits" } },
				response: {
					status: 200,
					body: { success: true, data: { kind: "checkout", duplicate: false } },
					disclosure: { kind: "webhookSecret", value: wrongKindSecret },
				},
				expectedStatus: "completed",
			},
		];
		const queue = [...cases];
		const fake = createFakePort({
			actions: [descriptor("commercial.execute", "operations.write", "operations.write")],
			async apply() {
				const next = queue.shift();
				if (!next) throw new Error("Unexpected commercial apply");
				return next.response;
			},
		});
		const { changes, grantId, identity } = await setup({
			port: fake.port,
			scopes: ["quotum.read", "quotum.billing.write"],
			permissions: ["operations.write"],
		});
		for (const [index, scenario] of cases.entries()) {
			const proposal = await changes.prepare(grantId, sandboxTarget, {
				action: "commercial.execute",
				parameters: ["customer-a"],
				body: scenario.body,
				requestKey: `commercial-rejected-${index}`,
				reason: "Refuse a mismatched commercial link",
			});
			const approved = await changes.decide(
				identity,
				proposal.id,
				true,
				null,
				proposal.requestHash,
			);
			expect(approved.status).toBe(scenario.expectedStatus);
			expect(approved).not.toHaveProperty("disclosure");
			expect(serializedContains(approved, rejectedUrl)).toBe(false);
			expect(serializedContains(approved, wrongKindSecret)).toBe(false);
			const [stored] = await f.sql<{ result: unknown }[]>`
				SELECT result FROM platform_mcp_changes WHERE id=${proposal.id}`;
			expect(serializedContains(stored?.result, rejectedUrl)).toBe(false);
			expect(serializedContains(stored?.result, wrongKindSecret)).toBe(false);
			expect(serializedContains(stored?.result, "disclosure")).toBe(false);
		}
		expect(fake.calls.apply).toBe(cases.length);
	});

	it("binds disclosures to this approval's persisted result and unchanged target", async () => {
		const hostedUrl = "https://checkout.stripe.test/session/cs_synthetic_drift";
		const commercialBody = { intent: { kind: "checkout_product", productKey: "credits" } };
		const sanitizedResult = {
			status: 200,
			body: { success: true, data: { kind: "checkout", duplicate: false } },
		};
		let hook: ((changeId: string) => Promise<void>) | null = null;
		const fake = createFakePort({
			actions: [descriptor("commercial.execute", "operations.write", "operations.write")],
			async apply(_context, _preview, key) {
				const changeId = key.startsWith("mcp:") ? key.slice(4) : "";
				if (!changeId) throw new Error("Missing change key prefix");
				const run = hook;
				hook = null;
				if (run) await run(changeId);
				return {
					...sanitizedResult,
					disclosure: { kind: "hostedUrl", value: hostedUrl },
				};
			},
		});
		const { changes, grantId, identity } = await setup({
			port: fake.port,
			scopes: ["quotum.read", "quotum.billing.write"],
			permissions: ["operations.write"],
		});
		const prepare = (key: string) =>
			changes.prepare(grantId, sandboxTarget, {
				action: "commercial.execute",
				parameters: ["customer-a"],
				body: commercialBody,
				requestKey: key,
				reason: "Check disclosure binding",
			});

		// A concurrent recovery completed the row before this attempt persisted its result.
		const alreadyPersisted = await prepare("commercial-already-persisted");
		hook = async (changeId) => {
			await f.sql`
				UPDATE platform_mcp_changes
				SET status='completed',result=${JSON.stringify(sanitizedResult)}::text::jsonb,applied_at=now()
				WHERE id=${changeId}`;
		};
		const persistedElsewhere = await changes.decide(
			identity,
			alreadyPersisted.id,
			true,
			null,
			alreadyPersisted.requestHash,
		);
		expect(persistedElsewhere.status).toBe("completed");
		expect(persistedElsewhere.result).toEqual(sanitizedResult);
		expect(persistedElsewhere).not.toHaveProperty("disclosure");
		expect(serializedContains(persistedElsewhere, hostedUrl)).toBe(false);

		// The row's target changes between claim and persistence.
		const [productionInstance] = await f.sql<{ id: string }[]>`
			SELECT i.id
			FROM projects i
			JOIN platform_projects p ON p.id=i.platform_project_id
			JOIN platform_organizations o ON o.id=p.organization_id
			WHERE o.slug='acme' AND p.key='example'
				AND i.environment='production' AND i.internal_project=false
			LIMIT 1`;
		if (!productionInstance) throw new Error("Missing production instance");
		const targetChanged = await prepare("commercial-target-changed");
		hook = async (changeId) => {
			await f.sql`
				UPDATE platform_mcp_changes
				SET scope=${JSON.stringify({ ...merchantTestScope, environment: "production" })}::text::jsonb,
					project_instance_id=${productionInstance.id}
				WHERE id=${changeId}`;
		};
		const shifted = await changes.decide(
			identity,
			targetChanged.id,
			true,
			null,
			targetChanged.requestHash,
		);
		expect(shifted.status).toBe("completed");
		expect(shifted.scope).toEqual({
			kind: "merchant",
			organizationSlug: "acme",
			projectKey: "example",
			environment: "production",
		});
		expect(shifted).not.toHaveProperty("disclosure");
		expect(serializedContains(shifted, hostedUrl)).toBe(false);
		const [shiftedStored] = await f.sql<{ result: unknown }[]>`
			SELECT result FROM platform_mcp_changes WHERE id=${targetChanged.id}`;
		expect(serializedContains(shiftedStored?.result, hostedUrl)).toBe(false);
		expect(serializedContains(shiftedStored?.result, "disclosure")).toBe(false);
		expect(fake.calls.apply).toBe(2);
	});

	it("executes eligible sandbox proposals directly once, gates overrides and keeps terminal duplicates idempotent", async () => {
		let direct = true;
		const gate = deferred<void>();
		const started = deferred<void>();
		let holdApply = false;
		const fake = createFakePort({
			actions: [descriptor("entities.write", "operations.write", "operations.write")],
			direct: () => direct,
			async apply(_context, _preview, _key, options) {
				if (holdApply) {
					holdApply = false;
					started.resolve();
					await gate.promise;
				}
				return {
					status: 200,
					body: { success: true, data: { applied: true, direct: options?.direct === true } },
					...(options?.direct
						? { disclosure: { kind: "webhookSecret" as const, value: "whsec_direct_secret" } }
						: {}),
				};
			},
		});
		const { changes, grantId } = await setup({
			port: fake.port,
			scopes: ["quotum.read", "quotum.billing.write", "quotum.sandbox.execute"],
			permissions: ["operations.write"],
			sandboxExecution: true,
			tokenScopes: ["quotum.read", "quotum.billing.write", "quotum.sandbox.execute"],
		});
		const input = (key: string) => ({
			action: "entities.write",
			parameters: ["customer-a"],
			body: { externalId: `team-${key}`, kind: "team" },
			requestKey: key,
			reason: "Create a team entity directly",
		});
		const proposal = await changes.prepare(grantId, sandboxTarget, input("direct-race"));
		expect(proposal.directEligible).toBe(true);
		const [stored] = await f.sql<{ direct_eligible: boolean }[]>`
			SELECT direct_eligible FROM platform_mcp_changes WHERE id=${proposal.id}`;
		expect(stored?.direct_eligible).toBe(true);

		await expect(changes.execute(grantId, proposal.id, "0".repeat(64))).rejects.toMatchObject({
			code: "ACTION_MISMATCH",
			status: 409,
		});
		await expect(
			changes.execute(crypto.randomUUID(), proposal.id, proposal.requestHash),
		).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });

		// Live token, role/consent and deployment downgrades hide eligibility and deny execution.
		const narrowed = new McpChanges(
			f.store,
			fake.port,
			["quotum.read", "quotum.billing.write"],
			management,
		);
		expect((await narrowed.get(grantId, proposal.id)).directEligible).toBe(false);
		await expect(
			narrowed.execute(grantId, proposal.id, proposal.requestHash),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		const mcp = f.store.config.mcp;
		if (!mcp) throw new Error("Missing MCP config");
		mcp.sandboxExecutionEnabled = false;
		expect((await changes.get(grantId, proposal.id)).directEligible).toBe(false);
		await expect(changes.execute(grantId, proposal.id, proposal.requestHash)).rejects.toMatchObject(
			{ code: "FORBIDDEN", status: 403 },
		);
		mcp.sandboxExecutionEnabled = true;
		direct = false;
		await expect(changes.execute(grantId, proposal.id, proposal.requestHash)).rejects.toMatchObject(
			{ code: "ACTION_REJECTED", status: 409 },
		);
		direct = true;
		await f.sql`UPDATE platform_memberships SET role='Operator' WHERE organization_id=(SELECT id FROM platform_organizations WHERE slug='acme')`;
		await expect(changes.execute(grantId, proposal.id, proposal.requestHash)).rejects.toMatchObject(
			{ code: "FORBIDDEN", status: 403 },
		);
		await f.sql`UPDATE platform_memberships SET role='Owner' WHERE organization_id=(SELECT id FROM platform_organizations WHERE slug='acme')`;
		expect(fake.calls.apply).toBe(0);

		// A production proposal is never direct eligible, even when the predicate returns true.
		const production = await changes.prepare(grantId, productionTarget, input("direct-production"));
		expect(production.directEligible).toBe(false);
		const [productionRow] = await f.sql<{ direct_eligible: boolean }[]>`
			SELECT direct_eligible FROM platform_mcp_changes WHERE id=${production.id}`;
		expect(productionRow?.direct_eligible).toBe(false);
		await expect(
			changes.execute(grantId, production.id, production.requestHash),
		).rejects.toMatchObject({ code: "ACTION_REJECTED", status: 409 });

		// Concurrent execution claims the proposal once.
		holdApply = true;
		const first = changes.execute(grantId, proposal.id, proposal.requestHash);
		const second = changes.execute(grantId, proposal.id, proposal.requestHash);
		try {
			await started.promise;
			const competing = await Promise.race([first, second]);
			expect(competing.status).toBe("applying");
			expect(fake.calls.apply).toBe(1);
		} finally {
			gate.resolve();
			holdApply = false;
		}
		const [firstResult, secondResult] = await Promise.all([first, second]);
		expect([firstResult.status, secondResult.status].sort()).toEqual(["applying", "completed"]);
		expect(firstResult).not.toHaveProperty("disclosure");
		expect(secondResult).not.toHaveProperty("disclosure");
		expect(fake.calls.apply).toBe(1);
		const completed = await changes.get(grantId, proposal.id);
		expect(completed.status).toBe("completed");
		expect(completed.result).toEqual({
			status: 200,
			body: { success: true, data: { applied: true, direct: true } },
		});
		expect(JSON.stringify(completed)).not.toContain("whsec_direct_secret");
		expect(JSON.stringify(completed)).not.toContain("disclosure");

		const duplicate = await changes.execute(grantId, proposal.id, proposal.requestHash);
		expect(duplicate.status).toBe("completed");
		expect(duplicate.result).toEqual(completed.result);
		expect(fake.calls.apply).toBe(1);
		const resultAudits = await f.sql<{ metadata: unknown }[]>`
			SELECT metadata FROM platform_audit_events WHERE action='mcp.change_result' AND target=${proposal.id}`;
		expect(resultAudits).toHaveLength(1);
		expect(resultAudits[0]?.metadata).toMatchObject({
			action: "entities.write",
			status: "completed",
			mode: "direct",
		});
		const directAudits = await f.sql<{ metadata: unknown }[]>`
			SELECT metadata FROM platform_audit_events WHERE action='mcp.change_direct_executed' AND target=${proposal.id}`;
		expect(directAudits).toHaveLength(1);
		expect(directAudits[0]?.metadata).toMatchObject({ action: "entities.write", mode: "direct" });
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE action='mcp.change_approved' AND target=${proposal.id}`,
		).toHaveLength(0);
	});

	it("requires a verified bearer opt-in at prepare and execute and never elevates older proposals", async () => {
		const fake = createFakePort({
			actions: [descriptor("entities.write", "operations.write", "operations.write")],
			direct: () => true,
		});
		const {
			changes: browserChanges,
			grantId,
			identity,
		} = await setup({
			port: fake.port,
			scopes: ["quotum.read", "quotum.billing.write", "quotum.sandbox.execute"],
			permissions: ["operations.write"],
			sandboxExecution: true,
		});
		const fullScopes = ["quotum.read", "quotum.billing.write", "quotum.sandbox.execute"];
		const full = new McpChanges(f.store, fake.port, fullScopes, management);
		const narrowed = new McpChanges(
			f.store,
			fake.port,
			["quotum.read", "quotum.billing.write"],
			management,
		);
		const input = (key: string) => ({
			action: "entities.write",
			parameters: ["customer-a"],
			body: { externalId: `team-${key}`, kind: "team" },
			requestKey: key,
			reason: "Direct opt-in test",
		});
		const storedDirect = async (id: string) => {
			const [row] = await f.sql<{ direct_eligible: boolean }[]>`
				SELECT direct_eligible FROM platform_mcp_changes WHERE id=${id}`;
			return row?.direct_eligible;
		};

		// A browser service without a verified bearer scope list never prepares or executes
		// direct eligibility directly.
		const noScopes = await browserChanges.prepare(grantId, sandboxTarget, input("no-scopes"));
		expect(noScopes.directEligible).toBe(false);
		expect(await storedDirect(noScopes.id)).toBe(false);
		const forgedInput = {
			...input("forged-snapshot"),
			directEligible: true,
			approvalUrl: "https://evil.example/approve",
			disclosure: { kind: "credential", value: "forged_secret_marker" },
			projectionSecret: "forged_projection_secret_marker",
		};
		const forgedSnapshot = await browserChanges.prepare(grantId, sandboxTarget, forgedInput);
		expect(forgedSnapshot.directEligible).toBe(false);
		expect(forgedSnapshot).not.toHaveProperty("disclosure");
		expect(forgedSnapshot.approvalUrl).toStartWith("https://merchant.example.test/mcp/changes/");
		const [forgedRow] = await f.sql<{ row: string }[]>`
			SELECT row_to_json(c)::text AS row FROM platform_mcp_changes c WHERE id=${forgedSnapshot.id}`;
		expect(forgedRow?.row).not.toContain("evil.example");
		expect(forgedRow?.row).not.toContain("forged_secret_marker");
		expect(forgedRow?.row).not.toContain("forged_projection_secret_marker");
		expect(forgedRow?.row).not.toContain('"directEligible"');
		await expect(
			browserChanges.execute(grantId, noScopes.id, noScopes.requestHash),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		const browserApproved = await browserChanges.decide(
			identity,
			noScopes.id,
			true,
			null,
			noScopes.requestHash,
		);
		expect(browserApproved.status).toBe("completed");
		expect(fake.calls.apply).toBe(1);

		// A narrowed bearer missing the sandbox execution scope does not mark the proposal eligible;
		// switching to a full token later never upgrades the stored row or its replay.
		const narrowedProposal = await narrowed.prepare(grantId, sandboxTarget, input("narrowed"));
		expect(narrowedProposal.directEligible).toBe(false);
		expect(await storedDirect(narrowedProposal.id)).toBe(false);
		await expect(
			narrowed.execute(grantId, narrowedProposal.id, narrowedProposal.requestHash),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		expect((await full.get(grantId, narrowedProposal.id)).directEligible).toBe(false);
		await expect(
			full.execute(grantId, narrowedProposal.id, narrowedProposal.requestHash),
		).rejects.toMatchObject({ code: "ACTION_REJECTED", status: 409 });
		const replayNarrowed = await full.prepare(grantId, sandboxTarget, input("narrowed"));
		expect(replayNarrowed.id).toBe(narrowedProposal.id);
		expect(replayNarrowed.directEligible).toBe(false);
		expect(await storedDirect(narrowedProposal.id)).toBe(false);
		expect(fake.calls.apply).toBe(1);

		// A full verified bearer may prepare direct eligibility, and the browser may display it
		// informationally, but the browser service still cannot execute it.
		const eligible = await full.prepare(grantId, sandboxTarget, input("eligible"));
		expect(eligible.directEligible).toBe(true);
		expect(await storedDirect(eligible.id)).toBe(true);
		const [storage] = await f.sql<{ bytes: string }[]>`
			SELECT storage_bytes::text AS bytes FROM platform_mcp_changes WHERE id=${eligible.id}`;
		expect(Number(storage?.bytes)).toBeGreaterThan(65536);
		expect(Number(storage?.bytes)).toBeLessThan(100_000);
		expect((await browserChanges.get(grantId, eligible.id)).directEligible).toBe(true);
		await expect(
			browserChanges.execute(grantId, eligible.id, eligible.requestHash),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(full.execute(grantId, eligible.id, "")).rejects.toMatchObject({
			code: "INVALID_REQUEST",
			status: 400,
		});
		await expect(full.execute(grantId, eligible.id, "0".repeat(64))).rejects.toMatchObject({
			code: "ACTION_MISMATCH",
			status: 409,
		});

		// A deployment flag off at preparation stores ineligible, and re-enabling it does not
		// elevate that proposal or its replay.
		const mcp = f.store.config.mcp;
		if (!mcp) throw new Error("Missing MCP config");
		mcp.sandboxExecutionEnabled = false;
		const flagOff = await full.prepare(grantId, sandboxTarget, input("flag-off"));
		expect(flagOff.directEligible).toBe(false);
		expect(await storedDirect(flagOff.id)).toBe(false);
		mcp.sandboxExecutionEnabled = true;
		expect((await full.get(grantId, flagOff.id)).directEligible).toBe(false);
		await expect(full.execute(grantId, flagOff.id, flagOff.requestHash)).rejects.toMatchObject({
			code: "ACTION_REJECTED",
			status: 409,
		});
		const replayFlag = await full.prepare(grantId, sandboxTarget, input("flag-off"));
		expect(replayFlag.id).toBe(flagOff.id);
		expect(replayFlag.directEligible).toBe(false);
		expect(await storedDirect(flagOff.id)).toBe(false);
		const afterFlag = await full.prepare(grantId, sandboxTarget, input("after-flag"));
		expect(afterFlag.directEligible).toBe(true);

		// A grant without the live execution opt-in stores ineligible; restoring the grant does
		// not elevate earlier proposals. A live downgrade hides and denies an already eligible one.
		await f.sql`UPDATE platform_mcp_authorizations SET sandbox_execution=false WHERE id=${grantId}`;
		const grantOff = await full.prepare(grantId, sandboxTarget, input("grant-off"));
		expect(grantOff.directEligible).toBe(false);
		expect(await storedDirect(grantOff.id)).toBe(false);
		await f.sql`UPDATE platform_mcp_authorizations SET sandbox_execution=true WHERE id=${grantId}`;
		expect((await full.get(grantId, grantOff.id)).directEligible).toBe(false);
		await expect(full.execute(grantId, grantOff.id, grantOff.requestHash)).rejects.toMatchObject({
			code: "ACTION_REJECTED",
			status: 409,
		});
		const replayGrant = await full.prepare(grantId, sandboxTarget, input("grant-off"));
		expect(replayGrant.id).toBe(grantOff.id);
		expect(replayGrant.directEligible).toBe(false);
		expect(await storedDirect(grantOff.id)).toBe(false);
		await f.sql`UPDATE platform_mcp_authorizations SET sandbox_execution=false WHERE id=${grantId}`;
		expect((await full.get(grantId, eligible.id)).directEligible).toBe(false);
		await expect(full.execute(grantId, eligible.id, eligible.requestHash)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
		await f.sql`UPDATE platform_mcp_authorizations SET sandbox_execution=true WHERE id=${grantId}`;

		// Replacing an eligible proposal cancels it without executing; the replacement remains
		// eligible under the current verified bearer.
		const replacement = await full.prepare(grantId, sandboxTarget, {
			...input("replacement"),
			replacesChangeId: eligible.id,
		});
		expect(replacement.directEligible).toBe(true);
		expect((await full.get(grantId, eligible.id)).status).toBe("cancelled");
		const appliedBefore = fake.calls.apply;
		expect((await full.execute(grantId, eligible.id, eligible.requestHash)).status).toBe(
			"cancelled",
		);
		expect(fake.calls.apply).toBe(appliedBefore);
		const directOutcome = await full.execute(grantId, replacement.id, replacement.requestHash);
		expect(directOutcome.status).toBe("completed");
		expect(fake.calls.apply).toBe(appliedBefore + 1);
		const directRetry = await full.execute(grantId, replacement.id, replacement.requestHash);
		expect(directRetry.status).toBe("completed");
		expect(directRetry.result).toEqual(directOutcome.result);
		expect(fake.calls.apply).toBe(appliedBefore + 1);
	});

	it("serializes a conflicting browser and direct claim and returns the winner's terminal status", async () => {
		const gate = deferred<void>();
		const started = deferred<void>();
		let hold = false;
		let applyStatus = 200;
		const fake = createFakePort({
			actions: [descriptor("entities.write", "operations.write", "operations.write")],
			direct: () => true,
			async apply(_context, _preview, _key, options) {
				if (hold) {
					started.resolve();
					await gate.promise;
				}
				return {
					status: applyStatus,
					body:
						applyStatus < 400
							? { success: true, data: { applied: true, direct: options?.direct === true } }
							: { success: false, error: { code: "STALE_STATE", message: "Synthetic stale" } },
				};
			},
		});
		const {
			changes: browserChanges,
			grantId,
			identity,
		} = await setup({
			port: fake.port,
			scopes: ["quotum.read", "quotum.billing.write", "quotum.sandbox.execute"],
			permissions: ["operations.write"],
			sandboxExecution: true,
		});
		const full = new McpChanges(
			f.store,
			fake.port,
			["quotum.read", "quotum.billing.write", "quotum.sandbox.execute"],
			management,
		);
		const input = (key: string) => ({
			action: "entities.write",
			parameters: ["customer-a"],
			body: { externalId: `team-${key}`, kind: "team" },
			requestKey: key,
			reason: "Race test",
		});
		const first = await full.prepare(grantId, sandboxTarget, input("browser-wins"));
		hold = true;
		const browserRun = browserChanges.decide(identity, first.id, true, null, first.requestHash);
		await started.promise;
		const directLoser = await full.execute(grantId, first.id, first.requestHash);
		expect(directLoser.status).toBe("applying");
		gate.resolve();
		const browserWinner = await browserRun;
		expect(browserWinner.status).toBe("completed");
		expect(fake.calls.apply).toBe(1);
		const completed = await full.get(grantId, first.id);
		expect(completed.status).toBe("completed");
		expect(completed.result).toEqual(browserWinner.result);
		const retry = await full.execute(grantId, first.id, first.requestHash);
		expect(retry.status).toBe("completed");
		expect(retry.result).toEqual(completed.result);
		expect(fake.calls.apply).toBe(1);

		// When another action won with a terminal failure, direct retry reports that terminal
		// status without applying again.
		const second = await full.prepare(grantId, sandboxTarget, input("browser-stale"));
		hold = false;
		applyStatus = 409;
		const staleBrowser = await browserChanges.decide(
			identity,
			second.id,
			true,
			null,
			second.requestHash,
		);
		expect(staleBrowser.status).toBe("stale");
		const staleDirect = await full.execute(grantId, second.id, second.requestHash);
		expect(staleDirect.status).toBe("stale");
		expect(staleDirect.result).toEqual(staleBrowser.result);
		expect(fake.calls.apply).toBe(2);
	});

	it("keeps step-up unused on mismatched or competing approval replays", async () => {
		const gate = deferred<void>();
		const started = deferred<void>();
		let hold = false;
		const fake = createFakePort({
			actions: [
				{
					action: "entities.write",
					capability: "operations.write",
					stepUpAction: "operations.write",
					alwaysSensitive: false,
				},
			],
			async apply() {
				if (hold) {
					started.resolve();
					await gate.promise;
				}
				return { status: 200, body: { success: true, data: { applied: true } } };
			},
		});
		const { changes, grantId, identity, browser } = await setup({
			port: fake.port,
			scopes: ["quotum.read", "quotum.billing.write"],
			permissions: ["operations.write"],
		});
		const proposal = await changes.prepare(grantId, productionTarget, {
			action: "entities.write",
			parameters: ["customer-a"],
			body: { externalId: "team-step-up", kind: "team" },
			requestKey: "step-up-replay",
			reason: "Sensitive approval",
		});
		// Stored sensitivity and step-up columns cannot waive the recomputed claim.
		await f.sql`UPDATE platform_mcp_changes SET sensitive=false,step_up_action=NULL WHERE id=${proposal.id}`;
		for (const requestHash of [null, "", "abc", "A".repeat(64), undefined]) {
			const response = await browser.request(
				`/api/platform/mcp/changes/${proposal.id}/approve`,
				requestHash === undefined ? {} : { requestHash },
			);
			expect(response.status).toBe(400);
		}
		expect(
			(
				await browser.request(`/api/platform/mcp/changes/not-a-uuid/approve`, {
					requestHash: proposal.requestHash,
				})
			).status,
		).toBe(400);
		const stepUp = async () => {
			const challenge = await browser.json<{ id: string }>("/api/platform/step-up", {
				scope: productionScope,
				action: "operations.write",
				target: mcpChangeApprovalTarget({
					changeId: proposal.id,
					requestHash: proposal.requestHash,
				}),
				returnTo: "/",
			});
			await f.sql`DELETE FROM platform_rate_limits`;
			return await browser.completeStepUp(challenge.id);
		};
		const tokenOne = await stepUp();
		const tokenTwo = await stepUp();
		const consumed = async () =>
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_step_up_grants WHERE consumed_at IS NOT NULL`;
		await expect(
			changes.decide(identity, proposal.id, true, tokenOne, "0".repeat(64)),
		).rejects.toMatchObject({ code: "ACTION_MISMATCH", status: 409 });
		expect(await consumed()).toEqual([{ count: 0 }]);
		await expect(
			changes.decide(identity, proposal.id, true, null, proposal.requestHash),
		).rejects.toMatchObject({ code: "STEP_UP_REQUIRED", status: 403 });
		expect(await consumed()).toEqual([{ count: 0 }]);
		hold = true;
		const first = changes.decide(identity, proposal.id, true, tokenOne, proposal.requestHash);
		await started.promise;
		const competing = await changes
			.decide(identity, proposal.id, true, tokenTwo, "0".repeat(64))
			.catch((error: unknown) => error);
		expect(competing).toMatchObject({ code: "ACTION_MISMATCH", status: 409 });
		const whileApplying = await changes.decide(
			identity,
			proposal.id,
			true,
			tokenTwo,
			proposal.requestHash,
		);
		expect(whileApplying.status).toBe("applying");
		gate.resolve();
		expect((await first).status).toBe("completed");
		expect(await consumed()).toEqual([{ count: 1 }]);
		expect(
			await f.sql<{ consumed_at: Date | null }[]>`
				SELECT consumed_at FROM platform_step_up_grants ORDER BY created_at`,
		).toEqual([{ consumed_at: expect.any(Date) }, { consumed_at: null }]);
		expect(fake.calls.apply).toBe(1);
	});

	it("rejects malformed scope shapes and allows valid historical merchant and organization rows", async () => {
		const { grantId, identity } = await setup({
			scopes: ["quotum.read", "quotum.billing.write"],
			permissions: ["operations.write"],
		});
		const [instance] = await f.sql<{ id: string }[]>`
			SELECT i.id
			FROM projects i
			JOIN platform_projects p ON p.id=i.platform_project_id
			JOIN platform_organizations o ON o.id=p.organization_id
			WHERE o.slug='acme' AND p.key='example' AND i.environment='sandbox'
			LIMIT 1`;
		if (!instance) throw new Error("Missing sandbox instance");
		const insertScope = async (
			scope: unknown,
			options: {
				projectInstanceId?: string | null;
				directEligible?: boolean;
				stepUpAction?: string | null;
			} = {},
		) =>
			await f.sql`
				INSERT INTO platform_mcp_changes(
					authorization_id,principal_id,project_instance_id,request_key,request_hash,action,
					parameters,body,reason,preview,capability,step_up_action,sensitive,scope,
					direct_eligible,expires_at
				) VALUES (
					${grantId},${identity.principalId},
					${options.projectInstanceId === undefined ? instance.id : options.projectInstanceId},
					${crypto.randomUUID()},${"a".repeat(64)},'entities.write',
					'[]'::jsonb,'{}'::jsonb,'Scope constraint test',
					'{"input":{"action":"entities.write","parameters":[],"body":{}}}'::text::jsonb,
					'operations.write',
					${options.stepUpAction === undefined ? "operations.write" : options.stepUpAction},
					false,${JSON.stringify(scope)}::text::jsonb,
					${options.directEligible ?? false},now()+interval '1 hour'
				)`;
		const merchant = {
			kind: "merchant",
			organizationSlug: "acme",
			projectKey: "example",
			environment: "sandbox",
		};
		const organization = { kind: "organization", organizationSlug: "acme" };
		for (const scope of [
			{},
			null,
			[],
			"merchant",
			{ ...merchant, kind: 7 },
			{ ...merchant, kind: undefined },
			{ ...merchant, kind: "legacy" },
			{ ...merchant, organizationSlug: 7 },
			{ ...merchant, organizationSlug: "" },
			{ ...merchant, organizationSlug: "   " },
			{ ...merchant, projectKey: 7 },
			{ ...merchant, projectKey: "" },
			{ ...merchant, projectKey: "   " },
			{ kind: "merchant", organizationSlug: "acme", environment: "sandbox" },
			{ kind: "merchant", organizationSlug: "acme", projectKey: "example" },
			{ ...merchant, environment: undefined },
			{ ...merchant, environment: 7 },
			{ ...merchant, environment: "staging" },
			{ ...merchant, extra: true },
			{ kind: "organization" },
			{ ...organization, projectKey: "example" },
			{ ...organization, environment: "sandbox" },
			{ ...organization, organizationSlug: 7 },
			{ ...organization, organizationSlug: "" },
			{ ...organization, organizationSlug: "   " },
			{ ...organization, organizationSlug: "acme", extra: true },
		]) {
			await expect(insertScope(scope)).rejects.toThrow();
		}
		for (const legacy of [
			{ organizationSlug: "a", projectKey: "b" },
			{ organizationSlug: "o".repeat(80), projectKey: "p".repeat(80) },
			{ organizationSlug: "legacy_org-", projectKey: "project_key-" },
			{ organizationSlug: "Legacy Org", projectKey: "Legacy Key" },
		]) {
			await expect(
				insertScope({ kind: "merchant", ...legacy, environment: "sandbox" }),
			).resolves.toBeDefined();
		}
		for (const organizationSlug of ["a", "o".repeat(80), "legacy_org-", "Legacy Org"])
			await expect(
				insertScope(
					{ kind: "organization", organizationSlug },
					{ projectInstanceId: null, stepUpAction: null },
				),
			).resolves.toBeDefined();
		await expect(insertScope(merchant, { projectInstanceId: null })).rejects.toThrow();
		await expect(
			insertScope(organization, {
				projectInstanceId: null,
				directEligible: true,
				stepUpAction: null,
			}),
		).rejects.toThrow();
		await expect(insertScope(organization, { projectInstanceId: instance.id })).rejects.toThrow();
		await expect(
			insertScope(organization, { projectInstanceId: null, stepUpAction: null }),
		).resolves.toBeDefined();
		await expect(insertScope({ ...merchant, environment: "production" })).resolves.toBeDefined();
		await expect(
			insertScope({ ...merchant, environment: "production" }, { directEligible: true }),
		).rejects.toThrow();
		await expect(insertScope(merchant, { directEligible: true })).resolves.toBeDefined();
	});

	it("rejects tampered preview, target and action claims without applying", async () => {
		const fake = createFakePort({
			actions: [descriptor("entities.write", "operations.write", "operations.write")],
		});
		const { changes, grantId, identity } = await setup({
			port: fake.port,
			scopes: ["quotum.read", "quotum.billing.write"],
			permissions: ["operations.write"],
		});
		let index = 0;
		const prepare = async () => {
			index += 1;
			return await changes.prepare(grantId, sandboxTarget, {
				action: "entities.write",
				parameters: ["customer-a"],
				body: { externalId: `team-tamper-${index}`, kind: "team" },
				requestKey: `tamper-${index}`,
				reason: "Tamper test",
			});
		};
		const bodyTamper = await prepare();
		await f.sql`UPDATE platform_mcp_changes SET body='{"externalId":"tampered","kind":"team"}'::jsonb WHERE id=${bodyTamper.id}`;
		await expect(
			changes.decide(identity, bodyTamper.id, true, null, bodyTamper.requestHash),
		).rejects.toMatchObject({ code: "ACTION_REJECTED", status: 409 });

		const previewTamper = await prepare();
		await f.sql`UPDATE platform_mcp_changes SET preview=jsonb_set(preview,'{input,body}','{"externalId":"tampered","kind":"team"}'::jsonb) WHERE id=${previewTamper.id}`;
		await expect(
			changes.decide(identity, previewTamper.id, true, null, previewTamper.requestHash),
		).rejects.toMatchObject({ code: "ACTION_REJECTED", status: 409 });

		const actionTamper = await prepare();
		await f.sql`UPDATE platform_mcp_changes SET preview=jsonb_set(preview,'{input,action}','"catalog.publish"'::jsonb) WHERE id=${actionTamper.id}`;
		await expect(
			changes.decide(identity, actionTamper.id, true, null, actionTamper.requestHash),
		).rejects.toMatchObject({ code: "ACTION_REJECTED", status: 409 });

		const targetTamper = await prepare();
		await f.sql`UPDATE platform_mcp_changes SET scope=jsonb_set(scope,'{environment}','"production"'::jsonb) WHERE id=${targetTamper.id}`;
		await expect(
			changes.decide(identity, targetTamper.id, true, null, targetTamper.requestHash),
		).rejects.toMatchObject({ code: "CONTEXT_UNAVAILABLE", status: 403 });

		for (const proposal of [bodyTamper, previewTamper, actionTamper, targetTamper]) {
			expect(
				(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${proposal.id}`)[0]?.status,
			).toBe("pending");
		}
		expect(fake.calls.apply).toBe(0);
	});
});
