import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type {
	MerchantRole,
	MerchantScope,
	OnboardingDraftView,
	ProvisioningOperationView,
} from "../../src/platform/contracts";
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

const promoteCalls: unknown[] = [];
const validationBase = stubConnectionValidation();
const validationCalls: string[] = [];
const f = merchantFixture({
	mcp: {
		origin: "https://api.example.test",
		writesEnabled: true,
		sandboxExecutionEnabled: true,
	},
	connectionValidation: {
		normalize: validationBase.normalize,
		async validate(kind, environment, input, context) {
			validationCalls.push(kind);
			return validationBase.validate(kind, environment, input, context);
		},
	},
	environmentBilling: {
		async catalogReadiness(id) {
			const [row] = await f.sql<{ revision: string | null }[]>`
				SELECT published_catalog_revision_id::text AS revision FROM projects WHERE id=${id}
			`;
			return {
				revisionId: row?.revision ?? null,
				providers: row?.revision ? ["stripe"] : [],
				ready: !!row?.revision,
			};
		},
		async promote(input) {
			promoteCalls.push(input);
			return {
				catalog: { products: [] },
				sourceRevisionId: "sandbox-revision",
				targetRevisionId: null,
			};
		},
	},
});
if (!f.connections) throw new Error("Connection service missing");
const connectionService = f.connections;
const team = new MerchantTeam(f.store, f.mailer);
const management = new McpManagement(f.store, f.onboarding, team, connectionService);

beforeEach(async () => {
	f.store.config.projectLimit = 5;
	promoteCalls.length = 0;
	validationCalls.length = 0;
	await f.reset();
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
async function applyChange(
	context: Parameters<McpManagement["apply"]>[0],
	preview: Parameters<McpManagement["apply"]>[1],
	identity: Parameters<McpManagement["apply"]>[3],
	approval = newApproval(),
) {
	return management.apply(context, preview, `mcp:${approval.changeId}`, identity, approval);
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
async function draftConnection(
	browser: MerchantBrowser,
	scope: MerchantScope,
	kind: "stripe" | "apple" | "google" | "paddle" | "projection",
	settings: Record<string, unknown>,
	secrets: Record<string, string>,
) {
	return browser.json<{ draftId: string; projectionSecret?: string }>(
		`/api/platform/connections/${kind}/drafts`,
		{ scope, expectedRevision: 0, settings, secrets },
	);
}
async function joinMember(
	owner: MerchantBrowser,
	email: string,
	role: Exclude<MerchantRole, "Owner">,
): Promise<{ browser: MerchantBrowser; membershipId: string }> {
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
	return { browser, membershipId: row.id };
}

describe("management organization actions and scoped reads", () => {
	it("supports no-project organization targets, project actions, team actions and safe reads", async () => {
		const owner = new MerchantBrowser(f);
		await owner.signup();
		await owner.json("/api/platform/onboarding/organization", {
			name: "Acme Company",
			slug: "acme",
		});
		const ownerIdentity = await identityOf(owner);
		const ownerContext = {
			identity: ownerIdentity,
			org: {
				target: "organization" as const,
				principalId: ownerIdentity.principalId,
				organizationSlug: "acme",
			},
		};
		const teamBefore = await management.listTeam(ownerContext.org);
		expect(teamBefore.organizationSlug).toBe("acme");
		expect(teamBefore.members.map((member) => member.email)).toEqual(["owner@example.com"]);

		const createPreview = await management.prepare(ownerContext.org, {
			action: "projects.create",
			parameters: [],
			body: { name: "Example Project", key: "example" },
		});
		expect(createPreview.before).toEqual({
			organizationSlug: "acme",
			projectLimit: 5,
			projects: [],
		});
		expect(createPreview.after).toEqual({
			organizationSlug: "acme",
			project: { name: "Example Project", key: "example" },
			provisioning: true,
		});
		const createApproval = newApproval();
		const created = await applyChange(
			ownerContext.org,
			createPreview,
			ownerContext.identity,
			createApproval,
		);
		expect(created.status).toBe(200);
		const operation = (created.body as { data: ProvisioningOperationView }).data;
		expect(operation.status).toBe("succeeded");
		expect(operation.projectKey).toBe("example");
		expect(
			await management.recover(ownerContext.org, createPreview, `mcp:${createApproval.changeId}`),
		).toEqual({ status: 200, body: { success: true, data: { id: operation.id } } });
		// Only the exact context, principal and server-owned key can recover the receipt.
		expect(
			await management.recover(
				{ ...ownerContext.org, organizationSlug: "elsewhere" },
				createPreview,
				`mcp:${createApproval.changeId}`,
			),
		).toBeNull();
		expect(
			await management.recover(
				{ ...ownerContext.org, principalId: crypto.randomUUID() },
				createPreview,
				`mcp:${createApproval.changeId}`,
			),
		).toBeNull();
		expect(
			await management.recover(ownerContext.org, createPreview, `mcp:${crypto.randomUUID()}`),
		).toBeNull();
		expect(await management.recover(ownerContext.org, createPreview, "not-a-key")).toBeNull();
		await expect(
			management.apply(
				ownerContext.org,
				createPreview,
				`mcp:${crypto.randomUUID()}`,
				ownerContext.identity,
				createApproval,
			),
		).rejects.toMatchObject({ code: "ACTION_REJECTED" });
		const tamperedPreview = { ...createPreview, fingerprint: "0".repeat(64) };
		expect(
			await management.recover(ownerContext.org, tamperedPreview, `mcp:${createApproval.changeId}`),
		).toBeNull();
		expect(await f.sql`SELECT lifecycle_status FROM projects ORDER BY environment`).toEqual([
			{ lifecycle_status: "active" },
			{ lifecycle_status: "active" },
		]);
		const readOperation = await management.getProvisioning(ownerContext.org, operation.id);
		expect(readOperation).toEqual(operation);

		const retryPreview = await management.prepare(ownerContext.org, {
			action: "projects.retry",
			parameters: [operation.id],
			body: {},
		});
		expect(retryPreview.before).toEqual(operation);
		const retryApproval = newApproval();
		const retried = await applyChange(
			ownerContext.org,
			retryPreview,
			ownerContext.identity,
			retryApproval,
		);
		expect(retried.status).toBe(200);
		expect((retried.body as { data: ProvisioningOperationView }).data.status).toBe("succeeded");
		expect(
			await management.recover(ownerContext.org, retryPreview, `mcp:${retryApproval.changeId}`),
		).toEqual(retried);
		expect(
			await management.recover(
				{ ...ownerContext.org, organizationSlug: "globex" },
				retryPreview,
				`mcp:${retryApproval.changeId}`,
			),
		).toBeNull();

		const invitePreview = await management.prepare(ownerContext.org, {
			action: "team.invitations.create",
			parameters: [],
			body: { email: "Invitee@Example.com", role: "Developer" },
		});
		expect(invitePreview.after).toEqual({
			invitation: {
				email: "invitee@example.com",
				role: "Developer",
				replacesExpiredInvitation: false,
			},
		});
		const inviteApproval = newApproval();
		const invited = await applyChange(
			ownerContext.org,
			invitePreview,
			ownerContext.identity,
			inviteApproval,
		);
		expect(invited.status).toBe(200);
		expect(
			await management.recover(ownerContext.org, invitePreview, `mcp:${inviteApproval.changeId}`),
		).toEqual(invited);
		const invitation = (invited.body as { data: { id: string; email: string } }).data;
		expect(invitation.email).toBe("invitee@example.com");
		expect(JSON.stringify(invited.body)).not.toContain("token=");
		const invitationMessages = () =>
			f.mailer.messages.filter(
				(message) => message.kind === "invitation" && message.to === "invitee@example.com",
			);
		expect(invitationMessages()).toHaveLength(1);

		const resendPreview = await management.prepare(ownerContext.org, {
			action: "team.invitations.resend",
			parameters: [invitation.id],
			body: { role: "Viewer" },
		});
		const resendApproval = newApproval();
		const resent = await applyChange(
			ownerContext.org,
			resendPreview,
			ownerContext.identity,
			resendApproval,
		);
		expect(resent.status).toBe(200);
		expect(
			await management.recover(ownerContext.org, resendPreview, `mcp:${resendApproval.changeId}`),
		).toEqual(resent);
		const replacement = (resent.body as { data: { id: string; role: string } }).data;
		expect(replacement.id).not.toBe(invitation.id);
		expect(replacement.role).toBe("Viewer");
		expect(await f.sql`SELECT status FROM platform_invitations WHERE id=${invitation.id}`).toEqual([
			{ status: "replaced" },
		]);
		expect(invitationMessages()).toHaveLength(2);

		const revokePreview = await management.prepare(ownerContext.org, {
			action: "team.invitations.revoke",
			parameters: [replacement.id],
			body: {},
		});
		const revokeApproval = newApproval();
		const revoked = await applyChange(
			ownerContext.org,
			revokePreview,
			ownerContext.identity,
			revokeApproval,
		);
		expect(revoked).toEqual({
			status: 200,
			body: { success: true, data: { status: "revoked" } },
		});
		expect(
			await management.recover(ownerContext.org, revokePreview, `mcp:${revokeApproval.changeId}`),
		).toEqual(revoked);
		expect(await f.sql`SELECT status FROM platform_invitations WHERE id=${replacement.id}`).toEqual(
			[{ status: "revoked" }],
		);

		const member = await joinMember(owner, "member@example.com", "Developer");
		const updatePreview = await management.prepare(ownerContext.org, {
			action: "team.members.update",
			parameters: [member.membershipId],
			body: { role: "Admin" },
		});
		const updateApproval = newApproval();
		const updated = await applyChange(
			ownerContext.org,
			updatePreview,
			ownerContext.identity,
			updateApproval,
		);
		expect(updated).toEqual({
			status: 200,
			body: { success: true, data: { status: "updated" } },
		});
		expect(
			await management.recover(ownerContext.org, updatePreview, `mcp:${updateApproval.changeId}`),
		).toEqual(updated);
		expect(
			await f.sql`SELECT role FROM platform_memberships WHERE id=${member.membershipId}`,
		).toEqual([{ role: "Admin" }]);
		const team = await management.listTeam(ownerContext.org);
		expect(team.canManage).toBe(true);
		expect(JSON.stringify(team)).not.toContain("token=");
	});
});

describe("management deployment gate", () => {
	it("requires deployment writes for management changes while keeping reads available", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		const ownerContext = await memberContexts(owner);
		if (!f.store.config.mcp) throw new Error("Missing MCP config");
		f.store.config.mcp.writesEnabled = false;
		await expect(
			management.prepare(ownerContext.org, {
				action: "projects.create",
				parameters: [],
				body: { name: "Blocked", key: "blocked" },
			}),
		).rejects.toMatchObject({ code: "MCP_WRITES_DISABLED", status: 403 });
		await expect(management.listTeam(ownerContext.org)).resolves.toMatchObject({
			organizationSlug: "acme",
		});
		await expect(management.listConnections(ownerContext.env)).resolves.toEqual({
			connections: [],
		});
		f.store.config.mcp.writesEnabled = true;
	});
});

describe("management redaction, stale reviews and one-time disclosures", () => {
	it("hides settings and secrets in reads and previews, detects stale state and discloses credentials once", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		const ownerContext = await memberContexts(owner);

		const projectionDraft = await draftConnection(
			owner,
			merchantTestScope,
			"projection",
			{ projectionUrl: "https://private.example.test/hook?secret=setting" },
			{},
		);
		await draftConnection(
			owner,
			merchantTestScope,
			"stripe",
			{
				checkoutSuccessUrl: "https://private.example.test/success",
				checkoutCancelUrl: "https://private.example.test/cancel",
				portalReturnUrl: "https://private.example.test/portal",
			},
			{ secretKey: "sk_test_private_synthetic", webhookSecret: "whsec_private_synthetic" },
		);
		const projectionSecret = projectionDraft.projectionSecret ?? "";
		expect(projectionSecret).not.toBe("");

		const listed = await management.listConnections(ownerContext.env);
		const listedJson = JSON.stringify(listed);
		expect(listedJson).not.toContain("private.example.test");
		expect(listedJson).not.toContain("sk_test_private_synthetic");
		expect(listedJson).not.toContain("whsec_private_synthetic");
		expect(listedJson).not.toContain(projectionSecret);
		expect(listedJson).not.toContain("settings");
		expect(listed.connections.map((connection) => connection.kind).sort()).toEqual([
			"projection",
			"stripe",
		]);
		const listedProjection = listed.connections.find(
			(connection) => connection.kind === "projection",
		);
		expect(listedProjection?.drafts.map((draft) => draft.id)).toEqual([projectionDraft.draftId]);
		expect(listedProjection?.drafts[0]?.status).toBe("draft");

		const readiness = await management.readiness(ownerContext.env);
		const readinessJson = JSON.stringify(readiness);
		expect(readinessJson).not.toContain("private.example.test");
		expect(readinessJson).not.toContain(projectionSecret);
		expect(readinessJson).not.toContain("settings");
		expect(readiness.connections.map((connection) => connection.kind).sort()).toEqual([
			"projection",
			"stripe",
		]);
		expect(await management.credentialStatus(ownerContext.env)).toEqual({
			full: { live: false, issuedAt: null },
			readOnly: { live: false, issuedAt: null },
		});

		const validatePreview = await management.prepare(ownerContext.env, {
			action: "connections.validate",
			parameters: ["projection", projectionDraft.draftId],
			body: {},
		});
		expect(JSON.stringify(validatePreview)).not.toContain("private.example.test");
		expect(JSON.stringify(validatePreview)).not.toContain(projectionSecret);
		expect(JSON.stringify(validatePreview)).not.toContain("settings");
		const validated = await applyChange(ownerContext.env, validatePreview, ownerContext.identity);
		expect(validated.status).toBe(200);
		expect(JSON.stringify(validated)).not.toContain("private.example.test");

		// A production draft is not reachable from the sandbox context.
		const prodScope: MerchantScope = { ...merchantTestScope, environment: "production" };
		const prodDraft = await draftConnection(
			owner,
			prodScope,
			"projection",
			{ projectionUrl: "https://private.example.test/prod" },
			{},
		);
		await expect(
			management.prepare(ownerContext.env, {
				action: "connections.validate",
				parameters: ["projection", prodDraft.draftId],
				body: {},
			}),
		).rejects.toMatchObject({ code: "CONNECTION_NOT_FOUND", status: 404 });
		expect(
			(await management.listConnections(ownerContext.env)).connections.flatMap((connection) =>
				connection.drafts.map((draft) => draft.id),
			),
		).not.toContain(prodDraft.draftId);

		const commitPreview = await management.prepare(ownerContext.env, {
			action: "connections.commit",
			parameters: ["projection", projectionDraft.draftId],
			body: {},
		});
		expect(JSON.stringify(commitPreview)).not.toContain("private.example.test");
		const commitApproval = newApproval();
		const committed = await applyChange(
			ownerContext.env,
			commitPreview,
			ownerContext.identity,
			commitApproval,
		);
		expect(committed.status).toBe(200);
		expect((committed.body as { data: { enabled: boolean } }).data.enabled).toBe(true);
		const commitReplay = await applyChange(
			ownerContext.env,
			commitPreview,
			ownerContext.identity,
			commitApproval,
		);
		expect(commitReplay).toEqual(committed);

		const disablePreview = await management.prepare(ownerContext.env, {
			action: "connections.disable",
			parameters: ["projection"],
			body: { expectedRevision: 1 },
		});
		// A later native change makes the reviewed revision stale.
		await owner.json(
			"/api/platform/connections/projection/disable",
			{ scope: merchantTestScope, expectedRevision: 1 },
			{ key: "native-disable-revision" },
		);
		const staleDisable = await applyChange(ownerContext.env, disablePreview, ownerContext.identity);
		expect(staleDisable).toEqual({
			status: 409,
			body: {
				success: false,
				error: {
					code: "MANAGEMENT_CHANGE_STALE",
					message: "The reviewed state changed. Prepare a new proposal.",
				},
			},
		});

		await expect(
			management.prepare(ownerContext.env, {
				action: "credentials.rotate",
				parameters: [],
				body: {},
			}),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
		const missingAccessApproval = newApproval();
		await expect(
			management.apply(
				ownerContext.env,
				{
					input: { action: "credentials.rotate", parameters: [], body: {} },
					before: {},
					after: {},
					fingerprint: "0".repeat(64),
				},
				`mcp:${missingAccessApproval.changeId}`,
				ownerContext.identity,
				missingAccessApproval,
			),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
		const rotatePreview = await management.prepare(ownerContext.env, {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "full" },
		});
		const rotateApproval = newApproval();
		const rotated = await applyChange(
			ownerContext.env,
			rotatePreview,
			ownerContext.identity,
			rotateApproval,
		);
		expect(rotated.status).toBe(200);
		expect(rotated.body).toEqual({ success: true, data: { access: "full" } });
		if (!rotated.disclosure) throw new Error("Missing credential disclosure");
		expect(rotated.disclosure.kind).toBe("credential");
		expect(rotated.disclosure.value).toMatch(/^sqpk_[A-Za-z0-9_-]{43}$/);
		expect(JSON.stringify(rotated.body)).not.toContain(rotated.disclosure.value);
		expect(JSON.stringify(await f.sql`SELECT * FROM platform_connection_operations`)).not.toContain(
			rotated.disclosure.value,
		);
		expect(JSON.stringify(await f.sql`SELECT * FROM platform_idempotency`)).not.toContain(
			rotated.disclosure.value,
		);
		const rotateKey = `mcp:${rotateApproval.changeId}`;
		const credentialSnapshot = await f.sql<{ count: number; created_at: Date }[]>`
			SELECT count(*)::int AS count,min(created_at) AS created_at
			FROM platform_project_api_credentials WHERE revoked_at IS NULL`;
		const recoveredRotate = await management.recover(ownerContext.env, rotatePreview, rotateKey);
		expect(recoveredRotate).toEqual({
			status: 200,
			body: { success: true, data: { access: "full" } },
		});
		expect(recoveredRotate).not.toHaveProperty("disclosure");
		expect(
			await f.sql<{ count: number; created_at: Date }[]>`
				SELECT count(*)::int AS count,min(created_at) AS created_at
				FROM platform_project_api_credentials WHERE revoked_at IS NULL`,
		).toEqual(credentialSnapshot);
		const rotateReplay = await applyChange(
			ownerContext.env,
			rotatePreview,
			ownerContext.identity,
			rotateApproval,
		);
		expect(rotateReplay).toEqual({
			status: 200,
			body: {
				success: true,
				data: { access: "full" },
			},
		});
		expect(rotateReplay.disclosure).toBeUndefined();
		expect(JSON.stringify(await f.sql`SELECT * FROM platform_connection_operations`)).not.toContain(
			rotated.disclosure.value,
		);
		await f.sql`
			UPDATE platform_idempotency
			SET result='{"access":"full","credential":"leaked","credentialDisclosed":true}'::jsonb
			WHERE principal_id=${ownerContext.identity.principalId} AND key=${rotateKey}`;
		const sanitizedAgain = await management.recover(ownerContext.env, rotatePreview, rotateKey);
		expect(sanitizedAgain).toEqual({
			status: 200,
			body: { success: true, data: { access: "full" } },
		});
		expect(JSON.stringify(sanitizedAgain)).not.toContain("leaked");
		// Without the management receipt, the native row alone has no actor binding and is not trusted.
		await f.sql`DELETE FROM platform_idempotency WHERE principal_id=${ownerContext.identity.principalId} AND key=${rotateKey}`;
		expect(await management.recover(ownerContext.env, rotatePreview, rotateKey)).toBeNull();
		await f.sql`
			INSERT INTO platform_idempotency(principal_id,key,request_hash,result)
			VALUES(${ownerContext.identity.principalId},${rotateKey},${"f".repeat(64)},'{"access":"full","credential":"private"}'::jsonb)`;
		expect(await management.recover(ownerContext.env, rotatePreview, rotateKey)).toBeNull();

		const readOnlyPreview = await management.prepare(ownerContext.env, {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "read_only" },
		});
		await owner.json(
			"/api/platform/environments/credentials/rotate",
			{ scope: merchantTestScope, access: "read_only" },
			{ key: "native-read-only-rotation" },
		);
		const staleRotate = await applyChange(ownerContext.env, readOnlyPreview, ownerContext.identity);
		expect(staleRotate).toEqual({
			status: 409,
			body: {
				success: false,
				error: {
					code: "MANAGEMENT_CHANGE_STALE",
					message: "The reviewed state changed. Prepare a new proposal.",
				},
			},
		});
	});

	it("validates every connection kind and keeps projection setup redacted", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		const ownerContext = await memberContexts(owner);
		const drafts = {
			stripe: await draftConnection(
				owner,
				merchantTestScope,
				"stripe",
				{},
				{ secretKey: "sk_private_synthetic", webhookSecret: "whsec_private_synthetic" },
			),
			apple: await draftConnection(
				owner,
				merchantTestScope,
				"apple",
				{},
				{ privateKey: "apple-private-synthetic" },
			),
			google: await draftConnection(
				owner,
				merchantTestScope,
				"google",
				{},
				{
					serviceAccountJson: "google-account-synthetic",
					obfuscatedAccountIdSecret: "google-obfuscated-synthetic",
				},
			),
			paddle: await draftConnection(
				owner,
				merchantTestScope,
				"paddle",
				{},
				{ apiKey: "paddle-api-synthetic", webhookSecret: "paddle-webhook-synthetic" },
			),
		};
		for (const [kind, draft] of Object.entries(drafts)) {
			const preview = await management.prepare(ownerContext.env, {
				action: "connections.validate",
				parameters: [kind, draft.draftId],
				body: {},
			});
			const approval = newApproval();
			const result = await applyChange(ownerContext.env, preview, ownerContext.identity, approval);
			expect(result).toEqual({
				status: 200,
				body: {
					success: true,
					data: {
						draftId: draft.draftId,
						eventVerified: true,
						checks: [{ code: "TEST_VERIFIED", passed: true }],
					},
				},
			});
			expect(JSON.stringify(result.body)).not.toContain("identity");
			expect(JSON.stringify(result.body)).not.toContain("acct_isolated");
			const calls = validationCalls.length;
			const recovered = await management.recover(
				ownerContext.env,
				preview,
				`mcp:${approval.changeId}`,
			);
			expect(recovered).toEqual(result);
			expect(validationCalls.length).toBe(calls);
		}
		const listed = await management.listConnections(ownerContext.env);
		const serialized = JSON.stringify(listed);
		expect(serialized).not.toContain("synthetic");
		for (const kind of ["stripe", "apple", "google", "paddle"] as const) {
			const connection = listed.connections.find((item) => item.kind === kind);
			expect(connection?.drafts[0]?.status).toBe("validated");
		}
	});

	it("bounds accessible connection drafts in list responses", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		const ownerContext = await memberContexts(owner);
		await draftConnection(
			owner,
			merchantTestScope,
			"projection",
			{ projectionUrl: "https://private.example.test/bounded" },
			{},
		);
		await f.sql`
			INSERT INTO platform_connection_versions(
				connection_id,project_instance_id,expected_revision,settings,status,
				request_key,request_fingerprint,expires_at
			)
			SELECT c.id,c.project_instance_id,c.revision,'{}'::jsonb,'draft',
				'bulk-draft-'||g,'fingerprint',now()+interval '1 day'
			FROM platform_connections c CROSS JOIN generate_series(1,25) AS g
			WHERE c.project_instance_id=${ownerContext.env.projectInstanceId} AND c.kind='projection'`;
		const listed = await management.listConnections(ownerContext.env);
		const projection = listed.connections.find((connection) => connection.kind === "projection");
		expect(projection?.drafts).toHaveLength(20);
		expect(JSON.stringify(listed)).not.toContain("private.example.test");
	});
});

describe("management isolation, protection and role caps", () => {
	it("isolates organizations and instances, preserves team masking and enforces protected roles", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		await owner.json("/api/platform/organizations", { name: "Globex", slug: "globex" });
		const globexOperation = await owner.json<ProvisioningOperationView>("/api/platform/projects", {
			organizationSlug: "globex",
			name: "Globex Project",
			key: "globex",
		});
		const ownerContext = await memberContexts(owner);
		await expect(
			management.getProvisioning(ownerContext.org, globexOperation.id),
		).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
		await expect(
			management.prepare(ownerContext.org, {
				action: "projects.retry",
				parameters: [globexOperation.id],
				body: {},
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
		const globexOrg = {
			target: "organization" as const,
			principalId: ownerContext.identity.principalId,
			organizationSlug: "globex",
		} as const;
		const globexRetryPreview = await management.prepare(globexOrg, {
			action: "projects.retry",
			parameters: [globexOperation.id],
			body: {},
		});
		const globexApproval = newApproval();
		const globexRetried = await applyChange(
			globexOrg,
			globexRetryPreview,
			ownerContext.identity,
			globexApproval,
		);
		expect(globexRetried.status).toBe(200);
		expect(
			await management.recover(globexOrg, globexRetryPreview, `mcp:${globexApproval.changeId}`),
		).toEqual(globexRetried);
		expect(
			await management.recover(
				ownerContext.org,
				globexRetryPreview,
				`mcp:${globexApproval.changeId}`,
			),
		).toBeNull();
		const crossOrganizationRetry = await applyChange(
			ownerContext.org,
			globexRetryPreview,
			ownerContext.identity,
		);
		expect(crossOrganizationRetry).toMatchObject({
			status: 404,
			body: { error: { code: "NOT_FOUND" } },
		});

		const prodScope: MerchantScope = { ...merchantTestScope, environment: "production" };
		const prodInstance = await projectInstanceId(prodScope);
		const mismatchedInstance = {
			...ownerContext.env,
			projectInstanceId: prodInstance,
		};
		await expect(management.listConnections(mismatchedInstance)).rejects.toMatchObject({
			code: "CONTEXT_UNAVAILABLE",
			status: 404,
		});
		await expect(management.readiness(mismatchedInstance)).rejects.toMatchObject({
			code: "CONTEXT_UNAVAILABLE",
			status: 404,
		});
		await expect(management.credentialStatus(mismatchedInstance)).rejects.toMatchObject({
			code: "CONTEXT_UNAVAILABLE",
			status: 404,
		});
		await expect(
			management.prepare(mismatchedInstance, {
				action: "credentials.rotate",
				parameters: [],
				body: { access: "full" },
			}),
		).rejects.toMatchObject({ code: "CONTEXT_UNAVAILABLE", status: 404 });
		await expect(
			management.prepare(
				{ ...ownerContext.env, scope: { ...merchantTestScope, organizationSlug: "globex" } },
				{ action: "credentials.rotate", parameters: [], body: { access: "full" } },
			),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });

		const viewer = await joinMember(owner, "viewer@example.com", "Viewer");
		const viewerContext = await memberContexts(viewer.browser);
		const viewerTeam = await management.listTeam(viewerContext.org);
		expect(viewerTeam.canManage).toBe(false);
		const viewerTeamJson = JSON.stringify(viewerTeam);
		expect(viewerTeamJson).not.toContain("owner@example.com");
		expect(viewerTeamJson).toContain("viewer@example.com");
		expect(viewerTeam.members.find((member) => member.email === "viewer@example.com")?.role).toBe(
			"Viewer",
		);
		await expect(
			management.prepare(viewerContext.org, {
				action: "team.invitations.create",
				parameters: [],
				body: { email: "x@example.com", role: "Viewer" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(
			management.prepare(viewerContext.env, {
				action: "credentials.rotate",
				parameters: [],
				body: { access: "full" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(management.readiness(viewerContext.env)).resolves.toMatchObject({
			instanceId: viewerContext.env.projectInstanceId,
		});
		await expect(management.credentialStatus(viewerContext.env)).resolves.toEqual({
			full: { live: false, issuedAt: null },
			readOnly: { live: false, issuedAt: null },
		});

		const developer = await joinMember(owner, "developer@example.com", "Developer");
		const developerContext = await memberContexts(developer.browser);
		const developerProd = await memberContexts(developer.browser, prodScope);
		await expect(
			management.prepare(developerContext.env, {
				action: "credentials.rotate",
				parameters: [],
				body: { access: "full" },
			}),
		).resolves.toMatchObject({ input: { action: "credentials.rotate" } });
		await expect(
			management.prepare(developerProd.env, {
				action: "credentials.rotate",
				parameters: [],
				body: { access: "full" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(
			management.prepare(developerContext.org, {
				action: "team.invitations.create",
				parameters: [],
				body: { email: "blocked@example.com", role: "Viewer" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		const developerRotatePreview = await management.prepare(developerContext.env, {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "full" },
		});
		const developerRotateApproval = newApproval();
		const developerRotated = await applyChange(
			developerContext.env,
			developerRotatePreview,
			developerContext.identity,
			developerRotateApproval,
		);
		expect(developerRotated.status).toBe(200);
		expect(developerRotated.disclosure?.value).toMatch(/^sqpk_/);
		expect(
			await management.recover(
				developerContext.env,
				developerRotatePreview,
				`mcp:${developerRotateApproval.changeId}`,
			),
		).toEqual({
			status: 200,
			body: { success: true, data: { access: "full" } },
		});

		// A role downgraded after preparation cannot apply or recover the prepared change.
		const prepared = await management.prepare(developerContext.org, {
			action: "projects.create",
			parameters: [],
			body: { name: "Developer Project", key: "developer-project" },
		});
		await f.sql`UPDATE platform_memberships SET role='Viewer' WHERE id=${developer.membershipId}`;
		const refused = await applyChange(developerContext.org, prepared, developerContext.identity);
		expect(refused.status).toBe(403);
		expect((refused.body as { error: { code: string } }).error.code).toBe("FORBIDDEN");
		expect(
			await management.recover(
				developerContext.env,
				developerRotatePreview,
				`mcp:${developerRotateApproval.changeId}`,
			),
		).toBeNull();
		const downgradedReplay = await applyChange(
			developerContext.env,
			developerRotatePreview,
			developerContext.identity,
			developerRotateApproval,
		);
		expect(downgradedReplay).toMatchObject({
			status: 403,
			body: { error: { code: "FORBIDDEN" } },
		});
		expect(downgradedReplay.disclosure).toBeUndefined();
		expect(
			await f.sql`SELECT count(*)::int AS count FROM platform_project_api_credentials WHERE revoked_at IS NULL`,
		).toEqual([{ count: 1 }]);
		expect(await f.sql`SELECT key FROM platform_projects ORDER BY key`).toEqual([
			{ key: "example" },
			{ key: "globex" },
		]);

		const ownerMembership = await f.sql<{ id: string }[]>`
			SELECT m.id FROM platform_memberships m
			JOIN platform_principals p ON p.id=m.principal_id
			JOIN platform_auth_users u ON u.id=p.auth_user_id
			WHERE u.email='owner@example.com' AND m.role='Owner'`;
		const ownerId = ownerMembership[0]?.id ?? "";
		await expect(
			management.prepare(ownerContext.org, {
				action: "team.members.update",
				parameters: [ownerId],
				body: { role: "Admin" },
			}),
		).rejects.toMatchObject({ code: "OWNER_PROTECTED", status: 403 });

		const suspendPreview = await management.prepare(ownerContext.org, {
			action: "team.members.update",
			parameters: [viewer.membershipId],
			body: { status: "suspended" },
		});
		const suspended = await applyChange(ownerContext.org, suspendPreview, ownerContext.identity);
		expect(suspended.status).toBe(200);
		await f.sql`UPDATE platform_organizations SET member_limit=1 WHERE slug='acme'`;
		await expect(
			management.prepare(ownerContext.org, {
				action: "team.members.update",
				parameters: [viewer.membershipId],
				body: { status: "active" },
			}),
		).rejects.toMatchObject({ code: "SEAT_LIMIT", status: 409 });
		await f.sql`UPDATE platform_organizations SET member_limit=5 WHERE slug='acme'`;
		await f.sql`UPDATE platform_memberships SET status='removed' WHERE id=${viewer.membershipId}`;
		await expect(
			management.prepare(ownerContext.org, {
				action: "team.members.update",
				parameters: [viewer.membershipId],
				body: { role: "Developer" },
			}),
		).rejects.toMatchObject({ code: "MEMBER_REMOVED", status: 409 });
	});
});

describe("management provisioning and promotion", () => {
	it("retries failed provisioning, promotes from production with catalog.author and validates promotion context", async () => {
		const owner = new MerchantBrowser(f);
		await owner.signup();
		const org = await owner.json<OnboardingDraftView>("/api/platform/onboarding/organization", {
			name: "Acme Company",
			slug: "acme",
		});
		const draft = await owner.json<OnboardingDraftView>("/api/platform/onboarding/project", {
			name: "Example Project",
			key: "example",
			revision: org.revision,
		});
		f.failProvisioning("production");
		const partial = await owner.json<ProvisioningOperationView>(
			"/api/platform/onboarding/provision",
			{ revision: draft.revision },
		);
		expect(partial.status).toBe("partially_provisioned");
		f.failProvisioning(null);
		const ownerContext = await memberContexts(owner);
		const before = await management.getProvisioning(ownerContext.org, partial.id);
		expect(before).toMatchObject({ status: "partially_provisioned", retryable: true });
		const retryPreview = await management.prepare(ownerContext.org, {
			action: "projects.retry",
			parameters: [partial.id],
			body: {},
		});
		expect(retryPreview.before).toEqual(before);
		const retried = await applyChange(ownerContext.org, retryPreview, ownerContext.identity);
		expect(retried.status).toBe(200);
		const complete = (retried.body as { data: ProvisioningOperationView }).data;
		expect(complete.status).toBe("succeeded");
		expect(complete.steps.every((step) => step.status === "succeeded")).toBe(true);
		expect(await f.sql`SELECT environment FROM projects ORDER BY environment`).toEqual([
			{ environment: "production" },
			{ environment: "sandbox" },
		]);

		const prodScope: MerchantScope = { ...merchantTestScope, environment: "production" };
		const prodContext = await memberContexts(owner, prodScope);
		const promotion = await management.preparePromotion(prodContext.env);
		expect(promotion).toEqual({
			catalog: { products: [] },
			sourceRevisionId: "sandbox-revision",
			targetRevisionId: null,
		});
		expect(promoteCalls).toEqual([
			{
				sourceInstanceId: ownerContext.env.projectInstanceId,
				targetInstanceId: prodContext.env.projectInstanceId,
				actor: ownerContext.identity.principalId,
			},
		]);
		await expect(management.preparePromotion(ownerContext.env)).rejects.toMatchObject({
			code: "INVALID_PROMOTION",
		});
		const viewer = await joinMember(owner, "promotion-viewer@example.com", "Viewer");
		const viewerProd = await memberContexts(viewer.browser, prodScope);
		await expect(management.preparePromotion(viewerProd.env)).rejects.toMatchObject({
			code: "FORBIDDEN",
			status: 403,
		});
	});
});

describe("management production step-up", () => {
	it("consumes approval-bound production grants once for native credentials and connections", async () => {
		const owner = new MerchantBrowser(f);
		await onboard(owner);
		const prodScope: MerchantScope = { ...merchantTestScope, environment: "production" };
		const prodContext = await memberContexts(owner, prodScope);

		const rotatePreview = await management.prepare(prodContext.env, {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "full" },
		});
		const missingGrant = newApproval();
		await expect(
			management.apply(
				prodContext.env,
				rotatePreview,
				`mcp:${missingGrant.changeId}`,
				prodContext.identity,
				missingGrant,
			),
		).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
		expect(await f.sql`SELECT id FROM platform_project_api_credentials`).toHaveLength(0);

		const fullApproval = await stepUpApproval(
			owner,
			prodScope,
			"credentials.rotate",
			newApproval(),
		);
		const rotatedFull = await applyChange(
			prodContext.env,
			rotatePreview,
			prodContext.identity,
			fullApproval,
		);
		expect(rotatedFull.status).toBe(200);
		expect(rotatedFull.body).toEqual({ success: true, data: { access: "full" } });
		if (!rotatedFull.disclosure) throw new Error("Missing production credential disclosure");
		expect(rotatedFull.disclosure.kind).toBe("credential");
		expect(rotatedFull.disclosure.value).toMatch(/^pqpk_[A-Za-z0-9_-]{43}$/);
		expect(JSON.stringify(rotatedFull.body)).not.toContain(rotatedFull.disclosure.value);
		expect(
			await f.sql`SELECT count(*)::int AS consumed FROM platform_step_up_grants WHERE consumed_at IS NOT NULL`,
		).toEqual([{ consumed: 1 }]);
		const recoverFull = await management.recover(
			prodContext.env,
			rotatePreview,
			`mcp:${fullApproval.changeId}`,
		);
		expect(recoverFull).toEqual({
			status: 200,
			body: { success: true, data: { access: "full" } },
		});
		expect(recoverFull).not.toHaveProperty("disclosure");
		const fullReplay = await applyChange(
			prodContext.env,
			rotatePreview,
			prodContext.identity,
			fullApproval,
		);
		expect(fullReplay).toEqual({
			status: 200,
			body: { success: true, data: { access: "full" } },
		});
		expect(fullReplay.disclosure).toBeUndefined();
		expect(
			await f.sql`SELECT count(*)::int AS consumed FROM platform_step_up_grants WHERE consumed_at IS NOT NULL`,
		).toEqual([{ consumed: 1 }]);

		const readOnlyPreview = await management.prepare(prodContext.env, {
			action: "credentials.rotate",
			parameters: [],
			body: { access: "read_only" },
		});
		const wrongAction = await stepUpApproval(owner, prodScope, "credentials.rotate", newApproval());
		await expect(
			applyChange(prodContext.env, readOnlyPreview, prodContext.identity, wrongAction),
		).rejects.toMatchObject({ code: "STEP_UP_EXPIRED" });
		expect(
			await f.sql`SELECT access FROM platform_project_api_credentials ORDER BY access`,
		).toEqual([{ access: "full" }]);
		const readOnlyApproval = await stepUpApproval(
			owner,
			prodScope,
			"credentials.rotate_read_only",
			newApproval(),
		);
		const rotatedReadOnly = await applyChange(
			prodContext.env,
			readOnlyPreview,
			prodContext.identity,
			readOnlyApproval,
		);
		expect(rotatedReadOnly.status).toBe(200);
		expect(rotatedReadOnly.body).toEqual({
			success: true,
			data: { access: "read_only" },
		});
		expect(rotatedReadOnly.disclosure?.value).toMatch(/^pqrk_[A-Za-z0-9_-]{43}$/);

		const revokePreview = await management.prepare(prodContext.env, {
			action: "credentials.revoke",
			parameters: [],
			body: { access: "read_only" },
		});
		const revokeApproval = await stepUpApproval(
			owner,
			prodScope,
			"credentials.revoke_read_only",
			newApproval(),
		);
		const revoked = await applyChange(
			prodContext.env,
			revokePreview,
			prodContext.identity,
			revokeApproval,
		);
		expect(revoked).toEqual({
			status: 200,
			body: { success: true, data: { access: "read_only", revoked: true } },
		});
		expect(revoked.disclosure).toBeUndefined();
		expect(
			await management.recover(prodContext.env, revokePreview, `mcp:${revokeApproval.changeId}`),
		).toEqual(revoked);

		const prodDraft = await draftConnection(
			owner,
			prodScope,
			"projection",
			{ projectionUrl: "https://receiver.example.test/production" },
			{},
		);
		await owner.json("/api/platform/connections/projection/validate", {
			scope: prodScope,
			draftId: prodDraft.draftId,
		});
		const commitPreview = await management.prepare(prodContext.env, {
			action: "connections.commit",
			parameters: ["projection", prodDraft.draftId],
			body: {},
		});
		const commitApproval = await stepUpApproval(
			owner,
			prodScope,
			"connections.manage",
			newApproval(),
		);
		const committed = await applyChange(
			prodContext.env,
			commitPreview,
			prodContext.identity,
			commitApproval,
		);
		expect(committed.status).toBe(200);
		const committedBody = committed.body as {
			success: boolean;
			data: { connectionId: string; revision: number; enabled: boolean };
		};
		expect(committedBody.success).toBe(true);
		expect(committedBody.data.connectionId).toMatch(/^[0-9a-f-]{36}$/);
		expect(committedBody.data.revision).toBe(1);
		expect(committedBody.data.enabled).toBe(true);
		const commitReplay = await applyChange(
			prodContext.env,
			commitPreview,
			prodContext.identity,
			commitApproval,
		);
		expect(commitReplay).toEqual(committed);
		expect(
			await management.recover(prodContext.env, commitPreview, `mcp:${commitApproval.changeId}`),
		).toEqual(committed);

		const disablePreview = await management.prepare(prodContext.env, {
			action: "connections.disable",
			parameters: ["projection"],
			body: { expectedRevision: 1 },
		});
		const disableApproval = await stepUpApproval(
			owner,
			prodScope,
			"connections.manage",
			newApproval(),
		);
		const disabled = await applyChange(
			prodContext.env,
			disablePreview,
			prodContext.identity,
			disableApproval,
		);
		expect(disabled).toEqual({
			status: 200,
			body: { success: true, data: { enabled: false, revision: 2 } },
		});
		expect(
			await management.recover(prodContext.env, disablePreview, `mcp:${disableApproval.changeId}`),
		).toEqual(disabled);

		// Validation does not consume natively; lifecycle consumes its grant separately.
		const validateActivePreview = await management.prepare(prodContext.env, {
			action: "connections.validate",
			parameters: ["projection", prodDraft.draftId],
			body: {},
		});
		const consumedBefore = await f.sql<
			{ count: number }[]
		>`SELECT count(*)::int AS count FROM platform_step_up_grants WHERE consumed_at IS NOT NULL`;
		const revalidated = await applyChange(
			prodContext.env,
			validateActivePreview,
			prodContext.identity,
		);
		expect(revalidated.status).toBe(200);
		expect(
			await f.sql`SELECT count(*)::int AS count FROM platform_step_up_grants WHERE consumed_at IS NOT NULL`,
		).toEqual(consumedBefore);

		// Native and approval target validation both remain strict.
		const nativeChallenge = await owner.json<{ id: string }>("/api/platform/step-up", {
			scope: prodScope,
			action: "connections.manage",
			target: prodDraft.draftId,
			returnTo: "/",
		});
		expect(nativeChallenge.id).toBeTruthy();
		const malformed = await owner.request("/api/platform/step-up", {
			scope: prodScope,
			action: "connections.manage",
			target: `POST /api/platform/mcp/changes/not-a-uuid/approve ${"a".repeat(64)}`,
			returnTo: "/",
		});
		expect([malformed.status, (await malformed.json()).error.code]).toEqual([
			400,
			"ACTION_REJECTED",
		]);
		const malformedCredential = await owner.request("/api/platform/step-up", {
			scope: prodScope,
			action: "credentials.rotate",
			target: `POST /api/platform/mcp/changes/not-a-uuid/approve ${"a".repeat(64)}`,
			returnTo: "/",
		});
		expect([malformedCredential.status, (await malformedCredential.json()).error.code]).toEqual([
			400,
			"ACTION_REJECTED",
		]);
		const nativeCredential = await owner.json<{ id: string }>("/api/platform/step-up", {
			scope: prodScope,
			action: "credentials.rotate",
			target: "issue-production-native",
			returnTo: "/",
		});
		expect(nativeCredential.id).toBeTruthy();
	});
});
