import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { currentCredentialStateFingerprint } from "../../src/platform/connections/lifecycle";
import type { MerchantRole, MerchantScope } from "../../src/platform/contracts";
import { McpManagement } from "../../src/platform/mcp/management";
import { mcpChangeApprovalTarget } from "../../src/platform/step-up";
import { MerchantTeam } from "../../src/platform/team";
import { createDeferred } from "../../tests/helpers/deferred";
import {
	MerchantBrowser,
	merchantFixture,
	merchantTestScope,
	onboard,
	stubConnectionValidation,
} from "./fixture";

const f = merchantFixture({
	mcp: { origin: "https://api.example.test", writesEnabled: true },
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
if (!f.connections) throw new Error("Connection service missing");
const connectionService = f.connections;
const team = new MerchantTeam(f.store, f.mailer);
const management = new McpManagement(f.store, f.onboarding, team, connectionService);

beforeEach(() => f.reset());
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
async function projectInstanceId(scope: MerchantScope): Promise<string> {
	const [row] = await f.sql<{ id: string }[]>`
		SELECT i.id
		FROM projects i
		JOIN platform_projects p ON p.id=i.platform_project_id
		JOIN platform_organizations o ON o.id=p.organization_id
		WHERE o.slug=${scope.organizationSlug} AND p.key=${scope.projectKey}
			AND i.environment=${scope.environment} AND i.internal_project=false
		LIMIT 1`;
	if (!row) throw new Error("Project instance missing");
	return row.id;
}
async function memberContexts(browser: MerchantBrowser, scope: MerchantScope = merchantTestScope) {
	const identity = await identityOf(browser);
	return {
		identity,
		org: {
			target: "organization" as const,
			principalId: identity.principalId,
			organizationSlug: scope.organizationSlug,
		},
		env: {
			target: "environment" as const,
			principalId: identity.principalId,
			organizationSlug: scope.organizationSlug,
			scope,
			projectInstanceId: await projectInstanceId(scope),
		},
	};
}
let hashCounter = 0;
function newApproval(token: string | null = null) {
	hashCounter += 1;
	const byte = (((hashCounter % 15) + 1) * 16).toString(16);
	return {
		changeId: crypto.randomUUID(),
		requestHash: byte.repeat(32),
		token,
	};
}
async function stepUpApproval(
	browser: MerchantBrowser,
	scope: MerchantScope,
	action: string,
	approval = newApproval(),
) {
	const target = mcpChangeApprovalTarget(approval);
	const challenge = await browser.json<{ id: string }>("/api/platform/step-up", {
		scope,
		action,
		target,
		returnTo: "/",
	});
	await f.sql`DELETE FROM platform_rate_limits`;
	return { ...approval, token: await browser.completeStepUp(challenge.id) };
}
async function joinMember(
	owner: MerchantBrowser,
	email: string,
	role: Exclude<MerchantRole, "Owner">,
): Promise<{
	browser: MerchantBrowser;
	identity: Awaited<ReturnType<typeof identityOf>>;
	membershipId: string;
}> {
	await f.sql`DELETE FROM platform_rate_limits`;
	const browser = new MerchantBrowser(f);
	await browser.signup(email);
	await owner.json("/api/platform/team/invitations", {
		organizationSlug: "acme",
		email,
		role,
	});
	await browser.json("/api/platform/invitations/accept", {
		token: f.mailer.link("invitation", email),
	});
	const [row] = await f.sql<{ id: string }[]>`
		SELECT m.id
		FROM platform_memberships m
		JOIN platform_organizations o ON o.id=m.organization_id
		JOIN platform_principals p ON p.id=m.principal_id
		JOIN platform_auth_users u ON u.id=p.auth_user_id
		WHERE o.slug='acme' AND u.email=${email}`;
	if (!row) throw new Error("Membership missing");
	return { browser, identity: await identityOf(browser), membershipId: row.id };
}
async function barrier<T extends (...args: never[]) => Promise<unknown>>(
	target: { [key: string]: unknown },
	method: string,
) {
	const reached = createDeferred<void>();
	const release = createDeferred<void>();
	let calls = 0;
	const original = (target[method] as T).bind(target);
	const spy = spyOn(target, method as never).mockImplementation((async (...args: Parameters<T>) => {
		calls += 1;
		if (calls === 2) reached.resolve();
		await release.promise;
		return original(...args);
	}) as never);
	return { spy, reached, release };
}

describe("management concurrency guards", () => {
	it("serializes two competing credential rotations so exactly one issues and discloses", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		const ctx = await memberContexts(owner);
		const input = {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "full" },
		};
		const previewA = await management.prepare(ctx.env, input);
		const previewB = await management.prepare(ctx.env, input);
		expect(previewA.fingerprint).toBe(previewB.fingerprint);
		const approvalA = newApproval();
		const approvalB = newApproval();
		const held = await barrier<typeof connectionService.rotateCredential>(
			connectionService as unknown as Record<string, unknown>,
			"rotateCredential",
		);
		try {
			const first = management.apply(
				ctx.env,
				previewA,
				`mcp:${approvalA.changeId}`,
				ctx.identity,
				approvalA,
			);
			const second = management.apply(
				ctx.env,
				previewB,
				`mcp:${approvalB.changeId}`,
				ctx.identity,
				approvalB,
			);
			await held.reached.promise;
			held.release.resolve();
			const results = await Promise.all([first, second]);
			expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
			const winner = results.find((result) => result.status === 200);
			const loser = results.find((result) => result.status === 409);
			expect(winner?.disclosure?.value).toMatch(/^sqpk_[A-Za-z0-9_-]{43}$/);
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
			expect(loser?.disclosure).toBeUndefined();
		} finally {
			held.spy.mockRestore();
		}
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_project_api_credentials
				WHERE revoked_at IS NULL AND access='full'`,
		).toEqual([{ count: 1 }]);
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_audit_events
				WHERE action IN ('credential.issued','credential.rotated')`,
		).toEqual([{ count: 1 }]);
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_connection_operations
				WHERE action='credential.rotate'`,
		).toEqual([{ count: 1 }]);
	});

	it("serializes two competing credential revocations on the same live version", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		await owner.json(
			"/api/platform/environments/credentials/rotate",
			{ scope: merchantTestScope, access: "read_only" },
			{ key: "seed-read-only-version" },
		);
		const ctx = await memberContexts(owner);
		const input = {
			action: "credentials.revoke",
			parameters: [],
			body: { access: "read_only" },
		};
		const previewA = await management.prepare(ctx.env, input);
		const previewB = await management.prepare(ctx.env, input);
		expect(previewA.fingerprint).toBe(previewB.fingerprint);
		const approvalA = newApproval();
		const approvalB = newApproval();
		const held = await barrier<typeof connectionService.revokeCredential>(
			connectionService as unknown as Record<string, unknown>,
			"revokeCredential",
		);
		try {
			const first = management.apply(
				ctx.env,
				previewA,
				`mcp:${approvalA.changeId}`,
				ctx.identity,
				approvalA,
			);
			const second = management.apply(
				ctx.env,
				previewB,
				`mcp:${approvalB.changeId}`,
				ctx.identity,
				approvalB,
			);
			await held.reached.promise;
			held.release.resolve();
			const results = await Promise.all([first, second]);
			expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
			expect(results.find((result) => result.status === 200)).toEqual({
				status: 200,
				body: { success: true, data: { access: "read_only", revoked: true } },
			});
			expect(results.find((result) => result.status === 409)).toMatchObject({
				status: 409,
				body: {
					success: false,
					error: { code: "MANAGEMENT_CHANGE_STALE" },
				},
			});
		} finally {
			held.spy.mockRestore();
		}
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_project_api_credentials
				WHERE revoked_at IS NULL AND access='read_only'`,
		).toEqual([{ count: 0 }]);
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_audit_events
				WHERE action='credential.revoked'`,
		).toEqual([{ count: 1 }]);
	});

	it("serializes two competing member updates from the same reviewed state", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		const ownerContext = await memberContexts(owner);
		const member = await joinMember(owner, "target@example.com", "Developer");
		const previewAdmin = await management.prepare(ownerContext.org, {
			action: "team.members.update",
			parameters: [member.membershipId],
			body: { role: "Admin" },
		});
		const previewViewer = await management.prepare(ownerContext.org, {
			action: "team.members.update",
			parameters: [member.membershipId],
			body: { role: "Viewer" },
		});
		expect(previewAdmin.fingerprint).toBe(previewViewer.fingerprint);
		const approvalAdmin = newApproval();
		const approvalViewer = newApproval();
		const held = await barrier<typeof team.updateMember>(
			team as unknown as Record<string, unknown>,
			"updateMember",
		);
		try {
			const first = management.apply(
				ownerContext.org,
				previewAdmin,
				`mcp:${approvalAdmin.changeId}`,
				ownerContext.identity,
				approvalAdmin,
			);
			const second = management.apply(
				ownerContext.org,
				previewViewer,
				`mcp:${approvalViewer.changeId}`,
				ownerContext.identity,
				approvalViewer,
			);
			await held.reached.promise;
			held.release.resolve();
			const results = await Promise.all([first, second]);
			expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
			expect(results.find((result) => result.status === 200)).toEqual({
				status: 200,
				body: { success: true, data: { status: "updated" } },
			});
			expect(results.find((result) => result.status === 409)).toMatchObject({
				status: 409,
				body: {
					success: false,
					error: { code: "MANAGEMENT_CHANGE_STALE" },
				},
			});
		} finally {
			held.spy.mockRestore();
		}
		const [memberRow] = await f.sql<{ role: string }[]>`
			SELECT role FROM platform_memberships WHERE id=${member.membershipId}`;
		expect(["Admin", "Viewer"]).toContain(memberRow?.role);
		const updates = await f.sql<{ metadata: { role: string; status: string } }[]>`
			SELECT metadata FROM platform_audit_events WHERE action='membership.updated'`;
		expect(updates).toEqual([{ metadata: { role: memberRow?.role, status: "active" } }]);
	});

	it("maps competing connection commit and disable conflicts to the same stale response", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		const ctx = await memberContexts(owner);
		const draft = await owner.json<{ draftId: string }>(
			"/api/platform/connections/projection/drafts",
			{
				scope: merchantTestScope,
				expectedRevision: 0,
				settings: { projectionUrl: "https://receiver.example.test" },
				secrets: {},
			},
			{ key: "draft-for-concurrency" },
		);
		await owner.json("/api/platform/connections/projection/validate", {
			scope: merchantTestScope,
			draftId: draft.draftId,
		});
		const commitInput = {
			action: "connections.commit",
			parameters: ["projection", draft.draftId],
			body: {},
		};
		const commitA = await management.prepare(ctx.env, commitInput);
		const commitB = await management.prepare(ctx.env, commitInput);
		const commitApprovalA = newApproval();
		const commitApprovalB = newApproval();
		const commitHeld = await barrier<typeof connectionService.commit>(
			connectionService as unknown as Record<string, unknown>,
			"commit",
		);
		try {
			const first = management.apply(
				ctx.env,
				commitA,
				`mcp:${commitApprovalA.changeId}`,
				ctx.identity,
				commitApprovalA,
			);
			const second = management.apply(
				ctx.env,
				commitB,
				`mcp:${commitApprovalB.changeId}`,
				ctx.identity,
				commitApprovalB,
			);
			await commitHeld.reached.promise;
			commitHeld.release.resolve();
			const results = await Promise.all([first, second]);
			expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
			expect(results.find((result) => result.status === 409)).toMatchObject({
				body: { error: { code: "MANAGEMENT_CHANGE_STALE" } },
			});
		} finally {
			commitHeld.spy.mockRestore();
		}
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_audit_events
				WHERE action='connection.committed'`,
		).toEqual([{ count: 1 }]);

		const disableInput = {
			action: "connections.disable",
			parameters: ["projection"],
			body: { expectedRevision: 1 },
		};
		const disableA = await management.prepare(ctx.env, disableInput);
		const disableB = await management.prepare(ctx.env, disableInput);
		const disableApprovalA = newApproval();
		const disableApprovalB = newApproval();
		const disableHeld = await barrier<typeof connectionService.disable>(
			connectionService as unknown as Record<string, unknown>,
			"disable",
		);
		try {
			const first = management.apply(
				ctx.env,
				disableA,
				`mcp:${disableApprovalA.changeId}`,
				ctx.identity,
				disableApprovalA,
			);
			const second = management.apply(
				ctx.env,
				disableB,
				`mcp:${disableApprovalB.changeId}`,
				ctx.identity,
				disableApprovalB,
			);
			await disableHeld.reached.promise;
			disableHeld.release.resolve();
			const results = await Promise.all([first, second]);
			expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
			expect(results.find((result) => result.status === 409)).toMatchObject({
				body: { error: { code: "MANAGEMENT_CHANGE_STALE" } },
			});
		} finally {
			disableHeld.spy.mockRestore();
		}
		expect(
			await f.sql<{ enabled: boolean; revision: number }[]>`
				SELECT enabled,revision FROM platform_connections
				WHERE project_instance_id=${ctx.env.projectInstanceId} AND kind='projection'`,
		).toEqual([{ enabled: false, revision: 2 }]);
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_audit_events
				WHERE action='connection.disabled'`,
		).toEqual([{ count: 1 }]);
	});

	it("enforces native credential and membership guards after receipts and before mutation", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		const ctx = await memberContexts(owner);
		const absentFull = await currentCredentialStateFingerprint(
			f.store.sql,
			(value) => f.store.hash(value),
			ctx.env.projectInstanceId,
			"full",
			f.store.now(),
		);
		const issued = await connectionService.rotateCredential(
			ctx.identity,
			merchantTestScope,
			"direct-rotate-1",
			null,
			"full",
			{ access: "full", fingerprint: absentFull },
		);
		expect(issued).toMatchObject({ access: "full", credentialDisclosed: true });
		const replay = await connectionService.rotateCredential(
			ctx.identity,
			merchantTestScope,
			"direct-rotate-1",
			null,
			"full",
			{ access: "full", fingerprint: absentFull },
		);
		expect(replay).toEqual({ access: "full", credentialDisclosed: false });
		await expect(
			connectionService.rotateCredential(
				ctx.identity,
				merchantTestScope,
				"direct-rotate-2",
				null,
				"full",
				{ access: "full", fingerprint: absentFull },
			),
		).rejects.toMatchObject({ code: "MANAGEMENT_CHANGE_STALE", status: 409 });
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_project_api_credentials
				WHERE revoked_at IS NULL AND access='full'`,
		).toEqual([{ count: 1 }]);

		const member = await joinMember(owner, "native-target@example.com", "Developer");
		const expected = {
			memberId: member.membershipId,
			role: "Developer" as const,
			status: "active" as const,
		};
		expect(
			await team.updateMember(
				ctx.identity,
				"direct-member-1",
				member.membershipId,
				{ organizationSlug: "acme", role: "Admin" },
				expected,
			),
		).toEqual({ status: "updated" });
		expect(
			await team.updateMember(
				ctx.identity,
				"direct-member-1",
				member.membershipId,
				{ organizationSlug: "acme", role: "Admin" },
				expected,
			),
		).toEqual({ status: "updated" });
		await expect(
			team.updateMember(
				ctx.identity,
				"direct-member-2",
				member.membershipId,
				{ organizationSlug: "acme", role: "Viewer" },
				expected,
			),
		).rejects.toMatchObject({ code: "MANAGEMENT_CHANGE_STALE", status: 409 });
		expect(
			await f.sql<{ role: string }[]>`
				SELECT role FROM platform_memberships WHERE id=${member.membershipId}`,
		).toEqual([{ role: "Admin" }]);
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_audit_events
				WHERE action='membership.updated' AND target=${member.membershipId}`,
		).toEqual([{ count: 1 }]);
	});

	it("fails closed when authority is lost mid-action or a receipt is replayed without authority", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		const developer = await joinMember(owner, "developer@example.com", "Developer");
		const developerContext = await memberContexts(developer.browser);
		const preview = await management.prepare(developerContext.env, {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "full" },
		});
		const approval = newApproval();
		const reached = createDeferred<void>();
		const release = createDeferred<void>();
		const original = connectionService.rotateCredential.bind(connectionService);
		const spy = spyOn(connectionService, "rotateCredential").mockImplementation(async (...args) => {
			reached.resolve();
			await release.promise;
			return original(...args);
		});
		try {
			const applying = management.apply(
				developerContext.env,
				preview,
				`mcp:${approval.changeId}`,
				developerContext.identity,
				approval,
			);
			await reached.promise;
			await f.sql`UPDATE platform_memberships SET role='Viewer' WHERE id=${developer.membershipId}`;
			release.resolve();
			const refused = await applying;
			expect(refused).toMatchObject({
				status: 403,
				body: { error: { code: "FORBIDDEN" } },
			});
			expect(refused.disclosure).toBeUndefined();
		} finally {
			spy.mockRestore();
		}
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_project_api_credentials
				WHERE revoked_at IS NULL`,
		).toEqual([{ count: 0 }]);

		await f.sql`UPDATE platform_memberships SET role='Developer' WHERE id=${developer.membershipId}`;
		const directExpected = await currentCredentialStateFingerprint(
			f.store.sql,
			(value) => f.store.hash(value),
			developerContext.env.projectInstanceId,
			"full",
			f.store.now(),
		);
		const issued = await connectionService.rotateCredential(
			developerContext.identity,
			merchantTestScope,
			"developer-replay",
			null,
			"full",
			{ access: "full", fingerprint: directExpected },
		);
		expect(issued).toMatchObject({ access: "full", credentialDisclosed: true });
		await f.sql`UPDATE platform_memberships SET role='Viewer' WHERE id=${developer.membershipId}`;
		await expect(
			connectionService.rotateCredential(
				developerContext.identity,
				merchantTestScope,
				"developer-replay",
				null,
				"full",
				{ access: "full", fingerprint: directExpected },
			),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
	});

	it("checks production step-up after stale credential state and leaves the unused grant open", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		const prodScope: MerchantScope = { ...merchantTestScope, environment: "production" };
		const ctx = await memberContexts(owner, prodScope);
		const previewA = await management.prepare(ctx.env, {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "full" },
		});
		const previewB = await management.prepare(ctx.env, {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "full" },
		});
		const approvalA = await stepUpApproval(owner, prodScope, "credentials.rotate", newApproval());
		const approvalB = await stepUpApproval(owner, prodScope, "credentials.rotate", newApproval());
		const held = await barrier<typeof connectionService.rotateCredential>(
			connectionService as unknown as Record<string, unknown>,
			"rotateCredential",
		);
		try {
			const first = management.apply(
				ctx.env,
				previewA,
				`mcp:${approvalA.changeId}`,
				ctx.identity,
				approvalA,
			);
			const second = management.apply(
				ctx.env,
				previewB,
				`mcp:${approvalB.changeId}`,
				ctx.identity,
				approvalB,
			);
			await held.reached.promise;
			held.release.resolve();
			const results = await Promise.all([first, second]);
			expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
		} finally {
			held.spy.mockRestore();
		}
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_step_up_grants
				WHERE consumed_at IS NOT NULL`,
		).toEqual([{ count: 1 }]);
		expect(
			await f.sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM platform_step_up_grants
				WHERE consumed_at IS NULL AND verified_at IS NOT NULL`,
		).toEqual([{ count: 1 }]);
	});
});
