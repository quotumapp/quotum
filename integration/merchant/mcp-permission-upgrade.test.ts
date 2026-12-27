import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { McpAuthorizations, type McpGrant } from "../../src/platform/mcp/authorization";
import {
	effectivePermissionsForGrant,
	effectivePermissionsForToken,
	effectiveSandboxExecutionForGrant,
	effectiveSandboxExecutionForToken,
} from "../../src/platform/mcp/permissions";
import { assertOpenApiResponse } from "../../tests/helpers/openapi";
import { MerchantBrowser, merchantFixture, onboard, serviceToken, testConfig } from "./fixture";

const origin = "https://api.example.test";
const resource = `${origin}/mcp`;
const merchantScope = {
	kind: "merchant",
	organizationSlug: "acme",
	projectKey: "example",
	environment: "sandbox",
} as const;
const organizationScope = { kind: "organization", organizationSlug: "acme" } as const;
const sandboxTarget = { projectKey: "example", environment: "sandbox" as const };
const broadTokenScopes = [
	"quotum.read",
	"offline_access",
	"quotum.billing.write",
	"quotum.management",
	"quotum.sandbox.execute",
];
const seedScopes = [
	"quotum.read",
	"quotum.billing.write",
	"offline_access",
	"quotum.management",
	"quotum.sandbox.execute",
	"quotum.auto",
];
const oldSeedScopes = ["quotum.read", "quotum.billing.write", "offline_access"];

const f = merchantFixture({
	mcp: { origin, writesEnabled: true, sandboxExecutionEnabled: true },
});

beforeEach(() => f.reset());
afterAll(() => f.sql.close());

function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function record(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`Missing ${label}`);
	}
	return value as Record<string, unknown>;
}

async function transitionBlock(): Promise<string> {
	const guide = await Bun.file(
		new URL("../../docs/upgrade-transitions.md", import.meta.url),
	).text();
	const section = guide.split("## Role-based remote MCP access\n")[1]?.split("\n## ")[0] ?? "";
	const blocks = [...section.matchAll(/```sql\n([\s\S]*?)```/gu)].map((match) => match[1] ?? "");
	expect(blocks).toHaveLength(1);
	const block = blocks[0];
	if (block === undefined) throw new Error("Missing role-based MCP transition SQL");
	return block;
}

async function runSqlBlock(block: string): Promise<void> {
	const reserved = await f.client.reserve();
	try {
		await reserved.unsafe(block);
	} catch (error) {
		await reserved`ROLLBACK`.catch(() => undefined);
		throw error;
	} finally {
		reserved.release();
	}
}

interface LegacyContext {
	userId: string;
	principalId: string;
	organizationId: string;
	sandboxInstanceId: string;
	productionInstanceId: string;
}

interface LegacyState extends LegacyContext {
	browser: MerchantBrowser;
	legacyWriteId: string;
	legacyReadId: string;
	pendingChangeId: string;
	completedChangeId: string;
	admissionId: string;
	rawRefreshToken: string;
	refreshTokenHash: string;
	accessTokenHash: string;
}

async function insertChange(input: {
	authorizationId: string;
	principalId: string;
	projectInstanceId: string | null;
	requestKey: string;
	action: string;
	capability: string;
	parameters: string[];
	body: unknown;
	scope: unknown;
	status: string;
	result?: unknown;
	stepUpAction: string | null;
	sensitive?: boolean;
	directEligible?: boolean;
}): Promise<string> {
	const preview = {
		input: {
			action: input.action,
			parameters: input.parameters,
			body: input.body,
		},
		before: null,
		after: input.body,
		fingerprint: hash(`preview-${input.requestKey}`),
	};
	const resultText = input.result === undefined ? null : JSON.stringify(input.result);
	const includeDirectEligible = input.directEligible !== undefined;
	const [row] = includeDirectEligible
		? await f.sql<{ id: string }[]>`
			INSERT INTO platform_mcp_changes(
				authorization_id, principal_id, project_instance_id, request_key, request_hash,
				action, parameters, body, reason, preview, capability, step_up_action, sensitive,
				scope, status, result, created_at, expires_at, applied_at, direct_eligible
			) VALUES (
				${input.authorizationId}, ${input.principalId}, ${input.projectInstanceId},
				${input.requestKey}, ${hash(`request-${input.requestKey}`)},
				${input.action}, ${JSON.stringify(input.parameters)}::text::jsonb,
				${JSON.stringify(input.body)}::text::jsonb, 'Synthetic MCP proposal',
				${JSON.stringify(preview)}::text::jsonb, ${input.capability}, ${input.stepUpAction},
				${input.sensitive ?? false}, ${JSON.stringify(input.scope)}::text::jsonb,
				${input.status}, ${resultText}::text::jsonb,
				now() - interval '1 day', now() + interval '1 day',
				CASE WHEN ${input.status} = 'completed' THEN now() - interval '12 hours' END,
				${input.directEligible ?? false}
			) RETURNING id`
		: await f.sql<{ id: string }[]>`
			INSERT INTO platform_mcp_changes(
				authorization_id, principal_id, project_instance_id, request_key, request_hash,
				action, parameters, body, reason, preview, capability, step_up_action, sensitive,
				scope, status, result, created_at, expires_at, applied_at
			) VALUES (
				${input.authorizationId}, ${input.principalId}, ${input.projectInstanceId},
				${input.requestKey}, ${hash(`request-${input.requestKey}`)},
				${input.action}, ${JSON.stringify(input.parameters)}::text::jsonb,
				${JSON.stringify(input.body)}::text::jsonb, 'Synthetic MCP proposal',
				${JSON.stringify(preview)}::text::jsonb, ${input.capability}, ${input.stepUpAction},
				${input.sensitive ?? false}, ${JSON.stringify(input.scope)}::text::jsonb,
				${input.status}, ${resultText}::text::jsonb,
				now() - interval '1 day', now() + interval '1 day',
				CASE WHEN ${input.status} = 'completed' THEN now() - interval '12 hours' END
			) RETURNING id`;
	if (!row) throw new Error(`Missing change ${input.requestKey}`);
	return row.id;
}

async function insertLegacyChange(
	context: LegacyContext,
	grantId: string,
	requestKey: string,
	status: string,
	result?: unknown,
): Promise<string> {
	return insertChange({
		authorizationId: grantId,
		principalId: context.principalId,
		projectInstanceId: context.sandboxInstanceId,
		requestKey,
		action: "entities.write",
		capability: "operations.write",
		parameters: ["customer-a"],
		body: { externalId: `team-${requestKey}`, kind: "team" },
		scope: merchantScope,
		status,
		...(result === undefined ? {} : { result }),
		stepUpAction: "operations.write",
		sensitive: false,
	});
}

async function seedLegacyState(): Promise<LegacyState> {
	const browser = new MerchantBrowser(f);
	await onboard(browser);
	const [context] = await f.sql<
		{
			user_id: string;
			principal_id: string;
			organization_id: string;
			sandbox_instance_id: string;
			production_instance_id: string;
		}[]
	>`
		SELECT u.id AS user_id, p.id AS principal_id, o.id AS organization_id,
			sandbox.id AS sandbox_instance_id, production.id AS production_instance_id
		FROM platform_auth_users u
		JOIN platform_principals p ON p.auth_user_id = u.id
		JOIN platform_memberships m ON m.principal_id = p.id AND m.status = 'active'
		JOIN platform_organizations o ON o.id = m.organization_id AND o.slug = 'acme'
		JOIN platform_projects lp ON lp.organization_id = o.id AND lp.key = 'example'
		JOIN projects sandbox ON sandbox.platform_project_id = lp.id AND sandbox.environment = 'sandbox'
		JOIN projects production ON production.platform_project_id = lp.id AND production.environment = 'production'
		WHERE u.email = 'owner@example.com'
		LIMIT 1`;
	if (!context) throw new Error("Missing onboarded merchant context");
	const legacyContext: LegacyContext = {
		userId: context.user_id,
		principalId: context.principal_id,
		organizationId: context.organization_id,
		sandboxInstanceId: context.sandbox_instance_id,
		productionInstanceId: context.production_instance_id,
	};

	await f.sql`DELETE FROM platform_auth_oauth_clients WHERE client_id IN ('quotum-claude-code', 'quotum-cursor')`;
	await f.sql`
		INSERT INTO platform_auth_oauth_clients(
			client_id, name, redirect_uris, scopes, grant_types, response_types,
			token_endpoint_auth_method, require_p_k_c_e, skip_consent, created_at, updated_at
		) VALUES
		('quotum-claude-code', 'Claude Code', ARRAY['http://localhost:8788/callback'],
			ARRAY['quotum.read', 'quotum.billing.write', 'offline_access'],
			ARRAY['authorization_code', 'refresh_token'], ARRAY['code'], 'none', true, false, now(), now()),
		('quotum-cursor', 'Cursor', ARRAY['http://localhost:8787/callback'],
			ARRAY['quotum.read', 'quotum.billing.write', 'offline_access'],
			ARRAY['authorization_code', 'refresh_token'], ARRAY['code'], 'none', true, false, now(), now()),
		('custom-production-client', 'Custom Production', ARRAY['http://localhost:8799/callback'],
			ARRAY['quotum.read', 'offline_access'],
			ARRAY['authorization_code', 'refresh_token'], ARRAY['code'], 'none', true, false, now(), now())`;

	const legacyWriteCode = hash("legacy-write-code");
	const [legacyWrite] = await f.sql<{ id: string }[]>`
		INSERT INTO platform_mcp_authorizations(
			principal_id, organization_id, client_id, client_name, scopes, code_hash,
			created_at, expires_at, approved_at
		) VALUES (
			${legacyContext.principalId}, ${legacyContext.organizationId}, 'quotum-claude-code', 'Claude Code',
			${JSON.stringify(["quotum.read", "offline_access", "quotum.billing.write"])}::text::jsonb,
			${legacyWriteCode}, now() - interval '10 days', now() + interval '30 days',
			now() - interval '9 days'
		) RETURNING id`;
	if (!legacyWrite) throw new Error("Missing legacy write grant");
	const [legacyRead] = await f.sql<{ id: string }[]>`
		INSERT INTO platform_mcp_authorizations(
			principal_id, organization_id, client_id, client_name, scopes, code_hash,
			created_at, expires_at, approved_at
		) VALUES (
			${legacyContext.principalId}, ${legacyContext.organizationId}, 'quotum-cursor', 'Cursor',
			${JSON.stringify(["quotum.read", "offline_access"])}::text::jsonb,
			${hash("legacy-read-code")}, now() - interval '8 days', now() + interval '30 days',
			now() - interval '7 days'
		) RETURNING id`;
	if (!legacyRead) throw new Error("Missing legacy read grant");

	const binding = new McpAuthorizations(f.store);
	const rawRefreshToken = "legacy-refresh-token-synthetic";
	const refreshTokenHash = binding.tokenHash(rawRefreshToken);
	const accessTokenHash = binding.tokenHash("legacy-access-token-synthetic");
	await f.sql`
		INSERT INTO platform_auth_oauth_refresh_tokens(
			token, client_id, user_id, authorization_code_id, expires_at, created_at,
			revoked, rotated_at, rotation_replay_response, rotation_replay_expires_at, scopes
		) VALUES (
			${refreshTokenHash}, 'quotum-claude-code', ${legacyContext.userId}, ${legacyWriteCode},
			now() + interval '20 days', now() - interval '1 day', now() - interval '1 hour',
			now() - interval '1 hour', '{"access_token":"synthetic-replay-response"}',
			now() + interval '1 hour',
			ARRAY['quotum.read', 'offline_access', 'quotum.billing.write']
		)`;
	await f.sql`
		INSERT INTO platform_auth_oauth_access_tokens(
			token, client_id, user_id, authorization_code_id, expires_at, created_at, scopes
		) VALUES (
			${accessTokenHash}, 'quotum-claude-code', ${legacyContext.userId}, ${legacyWriteCode},
			now() + interval '1 hour', now() - interval '1 hour',
			ARRAY['quotum.read', 'offline_access', 'quotum.billing.write']
		)`;

	const pendingChangeId = await insertLegacyChange(
		legacyContext,
		legacyWrite.id,
		"legacy-pending",
		"pending",
	);
	const completedChangeId = await insertLegacyChange(
		legacyContext,
		legacyWrite.id,
		"legacy-completed",
		"completed",
		{ status: 200, body: { success: true, data: { externalId: "team-legacy" } } },
	);
	const [admission] = await f.sql<{ id: string }[]>`
		INSERT INTO platform_mcp_proposal_admissions(
			organization_id, authorization_id, request_key, request_hash, reserved_bytes, expires_at
		) VALUES (
			${legacyContext.organizationId}, ${legacyWrite.id}, 'legacy-admission',
			${hash("legacy-admission")}, 4096, now() + interval '5 minutes'
		) RETURNING id`;
	if (!admission) throw new Error("Missing legacy admission");
	await f.sql`
		INSERT INTO platform_mcp_proposal_days(organization_id, day, attempts)
		VALUES (${legacyContext.organizationId}, (now() AT TIME ZONE 'UTC')::date, 4)
		ON CONFLICT (organization_id, day) DO UPDATE SET attempts = EXCLUDED.attempts`;

	return {
		browser,
		...legacyContext,
		legacyWriteId: legacyWrite.id,
		legacyReadId: legacyRead.id,
		pendingChangeId,
		completedChangeId,
		admissionId: admission.id,
		rawRefreshToken,
		refreshTokenHash,
		accessTokenHash,
	};
}

async function readChange(id: string): Promise<Record<string, unknown>> {
	const [row] = await f.sql<{ row: unknown }[]>`
		SELECT to_jsonb(c) AS row FROM platform_mcp_changes c WHERE c.id = ${id}`;
	return record(row?.row, `change ${id}`);
}

async function readRefreshToken(token: string): Promise<Record<string, unknown>> {
	const [row] = await f.sql<{ row: unknown }[]>`
		SELECT to_jsonb(t) AS row FROM platform_auth_oauth_refresh_tokens t WHERE t.token = ${token}`;
	return record(row?.row, "refresh token");
}

async function readAccessToken(token: string): Promise<Record<string, unknown>> {
	const [row] = await f.sql<{ row: unknown }[]>`
		SELECT to_jsonb(t) AS row FROM platform_auth_oauth_access_tokens t WHERE t.token = ${token}`;
	return record(row?.row, "access token");
}

async function readAdmission(id: string): Promise<Record<string, unknown>> {
	const [row] = await f.sql<{ row: unknown }[]>`
		SELECT to_jsonb(a) AS row FROM platform_mcp_proposal_admissions a WHERE a.id = ${id}`;
	return record(row?.row, `admission ${id}`);
}

async function readAdmissions(organizationId: string): Promise<Record<string, unknown>[]> {
	const rows = await f.sql<{ row: Record<string, unknown> }[]>`
		SELECT to_jsonb(a) AS row FROM platform_mcp_proposal_admissions a
		WHERE a.organization_id = ${organizationId} ORDER BY a.id`;
	return rows.map((row) => row.row);
}

async function readDays(organizationId: string): Promise<Record<string, unknown>[]> {
	const rows = await f.sql<{ row: Record<string, unknown> }[]>`
		SELECT to_jsonb(d) AS row FROM platform_mcp_proposal_days d
		WHERE d.organization_id = ${organizationId} ORDER BY d.day`;
	return rows.map((row) => row.row);
}

async function readClientRows(): Promise<{ client_id: string; scopes: string[] }[]> {
	return f.sql<{ client_id: string; scopes: string[] }[]>`
		SELECT client_id, scopes FROM platform_auth_oauth_clients
		WHERE client_id IN ('quotum-claude-code', 'quotum-cursor', 'custom-production-client')
		ORDER BY client_id`;
}

async function readClientJson(clientId: string): Promise<Record<string, unknown>> {
	const [row] = await f.sql<{ row: unknown }[]>`
		SELECT to_jsonb(c) AS row FROM platform_auth_oauth_clients c WHERE c.client_id = ${clientId}`;
	return record(row?.row, `client ${clientId}`);
}

async function ageRestoredStorage(changeId: string): Promise<string> {
	const [row] = await f.sql<{ stored: string }[]>`
		UPDATE platform_mcp_changes c
		SET storage_bytes = octet_length(convert_to(
			(to_jsonb(c) - 'storage_bytes' - 'result' - 'status' - 'applied_at' - 'direct_eligible')::text,
			'UTF8'
		)) + 1024 + GREATEST(65536, COALESCE(octet_length(convert_to(c.result::text, 'UTF8')), 0))
		WHERE c.id = ${changeId}
		RETURNING storage_bytes::text AS stored`;
	if (!row) throw new Error(`Missing change ${changeId}`);
	return row.stored;
}

function expectSameFields(
	before: Record<string, unknown>,
	after: Record<string, unknown>,
	omitted: readonly string[],
): void {
	for (const key of Object.keys(before)) {
		if (omitted.includes(key)) continue;
		expect(after[key]).toEqual(before[key]);
	}
}

async function readRawGrant(id: string): Promise<McpGrant> {
	const [row] = await f.sql<McpGrant[]>`
		SELECT * FROM platform_mcp_authorizations WHERE id = ${id}`;
	if (!row) throw new Error(`Missing grant ${id}`);
	return row;
}

async function readGrantRow(id: string): Promise<Record<string, unknown>> {
	const [row] = await f.sql<{ row: unknown }[]>`
		SELECT to_jsonb(g) AS row FROM platform_mcp_authorizations g WHERE g.id = ${id}`;
	return record(row?.row, `grant ${id}`);
}

async function expectTriggerAccounting(changeId: string): Promise<void> {
	const [row] = await f.sql<
		{
			stored: string;
			expected: string;
			organization_id: string;
			authorization_organization_id: string;
		}[]
	>`
		SELECT c.storage_bytes::text AS stored,
			(octet_length(convert_to(
				(to_jsonb(c) - 'storage_bytes' - 'result' - 'status' - 'applied_at')::text,
				'UTF8'
			)) + 1024 + GREATEST(65536, COALESCE(octet_length(convert_to(c.result::text, 'UTF8')), 0)))::text AS expected,
			c.organization_id::text AS organization_id,
			a.organization_id::text AS authorization_organization_id
		FROM platform_mcp_changes c
		JOIN platform_mcp_authorizations a ON a.id = c.authorization_id
		WHERE c.id = ${changeId}`;
	if (!row) throw new Error(`Missing change accounting for ${changeId}`);
	expect(row.stored).toBe(row.expected);
	expect(Number(row.stored)).toBeGreaterThan(0);
	expect(row.organization_id).toBe(row.authorization_organization_id);
}

function authorizationQuery(clientId: string, redirectUri: string, scope: string) {
	const verifier = randomBytes(32).toString("base64url");
	return new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: redirectUri,
		scope,
		state: crypto.randomUUID(),
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
		resource,
	});
}

async function startAuthorization(query: URLSearchParams): Promise<URL> {
	const path = `/api/auth/oauth2/authorize?${query}`;
	const response = await f.app.handle(
		new Request(new URL(path, testConfig.origin), {
			headers: {
				accept: "application/json",
				"x-quotum-service-token": serviceToken,
				"x-quotum-client-ip": "192.0.2.10",
				origin: testConfig.origin,
			},
		}),
	);
	await assertOpenApiResponse("GET", path, response);
	expect(response.status).toBe(200);
	const body = record(await response.json(), "authorization continuation");
	if (typeof body.url !== "string") throw new Error("Missing authorization continuation URL");
	return new URL(body.url, testConfig.origin);
}

describe("role-based remote MCP restore transition", () => {
	it("runs the documented restore transition without widening legacy consent or losing history", async () => {
		const state = await seedLegacyState();
		const block = await transitionBlock();

		const clientsBefore = await readClientRows();
		expect(clientsBefore).toEqual([
			{ client_id: "custom-production-client", scopes: ["quotum.read", "offline_access"] },
			{ client_id: "quotum-claude-code", scopes: oldSeedScopes },
			{ client_id: "quotum-cursor", scopes: oldSeedScopes },
		]);
		const customClientBefore = await f.sql<{ row: unknown }[]>`
			SELECT to_jsonb(c) AS row FROM platform_auth_oauth_clients c
			WHERE c.client_id = 'custom-production-client'`;
		const hashedSeedBefore = await f.sql<{ row: unknown }[]>`
			SELECT to_jsonb(c) AS row FROM platform_auth_oauth_clients c
			WHERE c.client_id = 'quotum-claude-code'`;

		const grantBeforeWrite = await readGrantRow(state.legacyWriteId);
		const grantBeforeRead = await readGrantRow(state.legacyReadId);
		const rawWriteBefore = await readRawGrant(state.legacyWriteId);
		expect(rawWriteBefore.permissions).toBeNull();
		expect(rawWriteBefore.sandbox_execution).toBe(false);
		expect(rawWriteBefore.scopes).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
		]);

		const pendingBefore = await readChange(state.pendingChangeId);
		const completedBefore = await readChange(state.completedChangeId);
		const refreshBefore = await readRefreshToken(state.refreshTokenHash);
		const accessBefore = await readAccessToken(state.accessTokenHash);
		const admissionBefore = await readAdmission(state.admissionId);
		const daysBefore = await readDays(state.organizationId);

		await runSqlBlock(block);

		const clientsAfter = await readClientRows();
		expect(clientsAfter).toEqual([
			{ client_id: "custom-production-client", scopes: ["quotum.read", "offline_access"] },
			{ client_id: "quotum-claude-code", scopes: seedScopes },
			{ client_id: "quotum-cursor", scopes: seedScopes },
		]);
		expect(
			await f.sql<{ row: unknown }[]>`
				SELECT to_jsonb(c) AS row FROM platform_auth_oauth_clients c
				WHERE c.client_id = 'custom-production-client'`,
		).toEqual(customClientBefore);
		const hashedSeedAfter = await f.sql<{ row: unknown }[]>`
			SELECT to_jsonb(c) AS row FROM platform_auth_oauth_clients c
			WHERE c.client_id = 'quotum-claude-code'`;
		expect(record(hashedSeedAfter[0]?.row, "seed client").updated_at).not.toBe(
			record(hashedSeedBefore[0]?.row, "old seed client").updated_at,
		);

		expect(await readGrantRow(state.legacyWriteId)).toEqual(grantBeforeWrite);
		expect(await readGrantRow(state.legacyReadId)).toEqual(grantBeforeRead);
		const rawWriteAfter = await readRawGrant(state.legacyWriteId);
		expect(rawWriteAfter.permissions).toBeNull();
		expect(rawWriteAfter.sandbox_execution).toBe(false);

		const pendingAfter = await readChange(state.pendingChangeId);
		expect(pendingBefore.status).toBe("pending");
		expect(pendingAfter.status).toBe("cancelled");
		for (const field of [
			"organization_id",
			"authorization_id",
			"principal_id",
			"project_instance_id",
			"request_key",
			"request_hash",
			"action",
			"parameters",
			"body",
			"reason",
			"preview",
			"capability",
			"step_up_action",
			"sensitive",
			"scope",
			"result",
			"storage_bytes",
			"created_at",
			"expires_at",
			"applied_at",
			"direct_eligible",
		]) {
			expect(pendingAfter[field]).toEqual(pendingBefore[field]);
		}
		expect(pendingAfter.project_instance_id).toBe(state.sandboxInstanceId);
		expect(pendingAfter.step_up_action).toBe("operations.write");
		expect(pendingAfter.direct_eligible).toBe(false);
		expect(pendingAfter.scope).toEqual(merchantScope);
		expect(pendingAfter.request_hash).toBe(hash("request-legacy-pending"));
		expect(await readChange(state.completedChangeId)).toEqual(completedBefore);
		expect(await readRefreshToken(state.refreshTokenHash)).toEqual(refreshBefore);
		expect(await readAccessToken(state.accessTokenHash)).toEqual(accessBefore);
		expect(await readAdmission(state.admissionId)).toEqual(admissionBefore);
		expect(await readDays(state.organizationId)).toEqual(daysBefore);
		await expectTriggerAccounting(state.pendingChangeId);
		await expectTriggerAccounting(state.completedChangeId);

		const config = f.store.config;
		expect(config.mcp?.sandboxExecutionEnabled).toBe(true);
		expect(effectivePermissionsForGrant(rawWriteAfter, "Owner", config)).toEqual([]);
		expect(effectivePermissionsForToken(rawWriteAfter, broadTokenScopes, "Owner", config)).toEqual(
			[],
		);
		expect(effectiveSandboxExecutionForGrant(rawWriteAfter, "Owner", config)).toBe(false);
		expect(
			effectiveSandboxExecutionForToken(rawWriteAfter, broadTokenScopes, "Owner", config),
		).toBe(false);

		const grants = new McpAuthorizations(f.store);
		const validatedWrite = await grants.byId(state.legacyWriteId);
		expect(validatedWrite.scopes).toEqual(["quotum.read", "offline_access"]);
		expect(validatedWrite.permissions).toBeNull();
		expect(validatedWrite.legacyWrite).toBe(true);
		const validatedRead = await grants.byId(state.legacyReadId);
		expect(validatedRead.scopes).toEqual(["quotum.read", "offline_access"]);
		expect(validatedRead.permissions).toBeNull();
		expect(validatedRead.legacyWrite).toBe(false);

		const listed = await grants.list(state.principalId, { organizationSlug: "acme" });
		expect(listed.connections.find((item) => item.id === state.legacyWriteId)).toMatchObject({
			role: "Owner",
			scopes: ["quotum.read", "offline_access", "quotum.billing.write"],
			grantedPermissions: [],
			effectivePermissions: [],
			sandboxExecution: false,
			legacyWrite: true,
		});
		expect(listed.connections.find((item) => item.id === state.legacyReadId)).toMatchObject({
			role: "Owner",
			scopes: ["quotum.read", "offline_access"],
			grantedPermissions: [],
			effectivePermissions: [],
			sandboxExecution: false,
			legacyWrite: false,
		});
		expect((await grants.projects(state.legacyWriteId)).projects[0]?.projectKey).toBe("example");
		expect(
			(await grants.target(state.legacyWriteId, sandboxTarget)).context.projectInstanceId,
		).toBe(state.sandboxInstanceId);
		const checkedRefresh = await grants.checkRefresh(state.rawRefreshToken, "quotum-claude-code");
		expect(checkedRefresh.scopes).toEqual(["quotum.read", "offline_access"]);
		expect(await readRefreshToken(state.refreshTokenHash)).toEqual(refreshBefore);

		await expect(
			f.mcpChanges.capabilities(state.legacyWriteId, sandboxTarget),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			f.mcpChanges.prepare(state.legacyWriteId, sandboxTarget, {
				requestKey: "after-transition",
				reason: "Try legacy write",
				action: "entities.write",
				parameters: ["customer-a"],
				body: { externalId: "team-a", kind: "team" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const customRedirect = await startAuthorization(
			authorizationQuery(
				"custom-production-client",
				"http://localhost:8799/callback",
				"quotum.read offline_access quotum.management",
			),
		);
		expect(customRedirect.origin).toBe("http://localhost:8799");
		expect(customRedirect.pathname).toBe("/callback");
		expect(customRedirect.searchParams.get("error")).toBe("invalid_scope");
		expect(customRedirect.searchParams.get("error_description")).toContain("quotum.management");
		const narrowRedirect = await startAuthorization(
			authorizationQuery(
				"custom-production-client",
				"http://localhost:8799/callback",
				"quotum.read offline_access quotum.billing.write",
			),
		);
		expect(narrowRedirect.searchParams.get("error")).toBe("invalid_scope");
		expect(narrowRedirect.searchParams.get("error_description")).toContain("quotum.billing.write");
		const seedStart = await startAuthorization(
			authorizationQuery(
				"quotum-claude-code",
				"http://localhost:8788/callback",
				"quotum.read offline_access quotum.billing.write quotum.management quotum.sandbox.execute",
			),
		);
		expect(seedStart.origin).toBe(testConfig.origin);
		expect(seedStart.pathname).toBe("/sign-in");
	});

	it("upgrades the previous five-scope seed without adding Auto to an authorization", async () => {
		await seedLegacyState();
		await f.sql`UPDATE platform_auth_oauth_clients SET scopes = ARRAY['quotum.read','quotum.billing.write','offline_access','quotum.management','quotum.sandbox.execute'] WHERE client_id='quotum-cursor'`;
		await runSqlBlock(await transitionBlock());
		expect((await readClientJson("quotum-cursor")).scopes).toEqual(seedScopes);
		expect(
			await f.sql`SELECT id FROM platform_mcp_authorizations WHERE scopes @> '["quotum.auto"]'::jsonb OR auto_settings <> '[]'::jsonb`,
		).toHaveLength(0);
	});

	it("leaves narrowed built-in clients unchanged and still restricted", async () => {
		await seedLegacyState();
		await f.sql`
			UPDATE platform_auth_oauth_clients
			SET scopes = ARRAY['quotum.read', 'offline_access']
			WHERE client_id = 'quotum-cursor'`;
		const narrowedBefore = await readClientJson("quotum-cursor");
		const claudeBefore = await readClientJson("quotum-claude-code");
		const customBefore = await readClientJson("custom-production-client");

		await runSqlBlock(await transitionBlock());

		expect(await readClientJson("quotum-cursor")).toEqual(narrowedBefore);
		const narrowed = await readClientJson("quotum-cursor");
		expect(narrowed.scopes).toEqual(["quotum.read", "offline_access"]);
		expect(narrowed.require_p_k_c_e).toBe(true);
		expect(narrowed.token_endpoint_auth_method).toBe("none");
		expect(narrowed.client_secret).toBeNull();
		const claudeAfter = await readClientJson("quotum-claude-code");
		expect(claudeAfter.scopes).toEqual(seedScopes);
		expect(claudeAfter.updated_at).not.toBe(claudeBefore.updated_at);
		expect(claudeAfter.skip_consent).toBe(false);
		expect(claudeAfter.disabled).toBe(false);
		expect(claudeAfter.require_p_k_c_e).toBe(true);
		expect(await readClientJson("custom-production-client")).toEqual(customBefore);

		const denied = await startAuthorization(
			authorizationQuery(
				"quotum-cursor",
				"http://localhost:8787/callback",
				"quotum.read offline_access quotum.billing.write quotum.management",
			),
		);
		expect(denied.origin).toBe("http://localhost:8787");
		expect(denied.pathname).toBe("/callback");
		expect(denied.searchParams.get("error")).toBe("invalid_scope");
		expect(denied.searchParams.get("error_description")).toContain("quotum.billing.write");
	});

	it("leaves disabled, consent-skipping and reconfigured built-ins unchanged", async () => {
		await seedLegacyState();
		await f.sql`
			UPDATE platform_auth_oauth_clients
			SET disabled = true, skip_consent = true, require_p_k_c_e = false,
				metadata = '{"restricted":true}'::jsonb
			WHERE client_id = 'quotum-claude-code'`;
		await f.sql`
			UPDATE platform_auth_oauth_clients
			SET redirect_uris = ARRAY['https://custom.example/callback']
			WHERE client_id = 'quotum-cursor'`;
		const claudeBefore = await readClientJson("quotum-claude-code");
		const cursorBefore = await readClientJson("quotum-cursor");
		const customBefore = await readClientJson("custom-production-client");

		await runSqlBlock(await transitionBlock());

		expect(await readClientJson("quotum-claude-code")).toEqual(claudeBefore);
		expect(await readClientJson("quotum-cursor")).toEqual(cursorBefore);
		expect(await readClientJson("custom-production-client")).toEqual(customBefore);
	});

	it("recalculates restored proposal storage through the trigger while keeping hashes and receipts", async () => {
		const state = await seedLegacyState();
		const oldPendingStorage = await ageRestoredStorage(state.pendingChangeId);
		const oldCompletedStorage = await ageRestoredStorage(state.completedChangeId);
		const pendingBefore = await readChange(state.pendingChangeId);
		const completedBefore = await readChange(state.completedChangeId);
		const admissionBefore = await readAdmission(state.admissionId);
		expect(pendingBefore.storage_bytes).toBe(Number(oldPendingStorage));
		expect(completedBefore.storage_bytes).toBe(Number(oldCompletedStorage));
		expect(completedBefore.status).toBe("completed");

		await runSqlBlock(await transitionBlock());

		const pendingAfter = await readChange(state.pendingChangeId);
		const completedAfter = await readChange(state.completedChangeId);
		expectSameFields(pendingBefore, pendingAfter, ["status", "storage_bytes"]);
		expectSameFields(completedBefore, completedAfter, ["storage_bytes"]);
		expect(pendingAfter.status).toBe("cancelled");
		expect(completedAfter.status).toBe("completed");
		expect(completedAfter.request_hash).toBe(hash("request-legacy-completed"));
		expect(completedAfter.preview).toEqual(completedBefore.preview);
		expect(completedAfter.result).toEqual(completedBefore.result);
		expect(Number(pendingAfter.storage_bytes)).toBeGreaterThan(Number(oldPendingStorage));
		expect(Number(completedAfter.storage_bytes)).toBeGreaterThan(Number(oldCompletedStorage));
		await expectTriggerAccounting(state.pendingChangeId);
		await expectTriggerAccounting(state.completedChangeId);
		expect(await readAdmission(state.admissionId)).toEqual(admissionBefore);
	});

	it("refuses the transition while a legacy application or review remains unresolved", async () => {
		const state = await seedLegacyState();
		const block = await transitionBlock();
		const applyingId = await insertLegacyChange(
			state,
			state.legacyWriteId,
			"legacy-applying",
			"applying",
		);
		const reviewResult = {
			status: 503,
			body: { success: false, error: { code: "SERVICE_UNAVAILABLE", message: "Outcome unknown" } },
		};
		const reviewId = await insertLegacyChange(
			state,
			state.legacyWriteId,
			"legacy-review",
			"needs_review",
			reviewResult,
		);
		const pendingBefore = await readChange(state.pendingChangeId);
		const applyingBefore = await readChange(applyingId);
		const reviewBefore = await readChange(reviewId);
		const clientsBefore = await readClientRows();
		const admissionBefore = await readAdmission(state.admissionId);
		const refreshBefore = await readRefreshToken(state.refreshTokenHash);

		await expect(runSqlBlock(block)).rejects.toThrow(
			"Reconcile applying or needs_review MCP changes on legacy grants before upgrading",
		);
		expect(await readChange(state.pendingChangeId)).toEqual(pendingBefore);
		expect(await readChange(applyingId)).toEqual(applyingBefore);
		expect(await readChange(reviewId)).toEqual(reviewBefore);
		expect(await readClientRows()).toEqual(clientsBefore);
		expect(await readAdmission(state.admissionId)).toEqual(admissionBefore);
		expect(await readRefreshToken(state.refreshTokenHash)).toEqual(refreshBefore);

		const reconciled = {
			status: 200,
			body: { success: true, data: { externalId: "team-reconciled" } },
		};
		await f.sql`
			UPDATE platform_mcp_changes
			SET status = 'completed', result = ${JSON.stringify(reconciled)}::text::jsonb,
				applied_at = now()
			WHERE id = ${applyingId} OR id = ${reviewId}`;
		await runSqlBlock(block);
		expect((await readChange(state.pendingChangeId)).status).toBe("cancelled");
		expect(await readChange(applyingId)).toMatchObject({
			status: "completed",
			result: reconciled,
		});
		expect(await readChange(reviewId)).toMatchObject({
			status: "completed",
			result: reconciled,
		});
		await expectTriggerAccounting(applyingId);
		await expectTriggerAccounting(reviewId);
		expect(await readClientRows()).toEqual([
			{ client_id: "custom-production-client", scopes: ["quotum.read", "offline_access"] },
			{ client_id: "quotum-claude-code", scopes: seedScopes },
			{ client_id: "quotum-cursor", scopes: seedScopes },
		]);
	});

	it("leaves fresh granular and organization-only records unchanged when rerun", async () => {
		const state = await seedLegacyState();
		const block = await transitionBlock();
		await runSqlBlock(block);
		const legacyPending = await readChange(state.pendingChangeId);
		const legacyCompleted = await readChange(state.completedChangeId);
		const refreshBefore = await readRefreshToken(state.refreshTokenHash);
		const accessBefore = await readAccessToken(state.accessTokenHash);
		const legacyAdmissionBefore = await readAdmission(state.admissionId);

		const freshScopes = [
			"quotum.read",
			"quotum.billing.write",
			"offline_access",
			"quotum.management",
			"quotum.sandbox.execute",
		];
		const freshPermissions = ["operations.write", "team.manage", "catalog.publish.sandbox"];
		const [freshGrant] = await f.sql<{ id: string }[]>`
			INSERT INTO platform_mcp_authorizations(
				principal_id, organization_id, client_id, client_name, scopes, permissions,
				sandbox_execution, code_hash, created_at, expires_at, approved_at
			) VALUES (
				${state.principalId}, ${state.organizationId}, 'quotum-claude-code', 'Claude Code',
				${JSON.stringify(freshScopes)}::text::jsonb,
				${JSON.stringify(freshPermissions)}::text::jsonb, true,
				${hash("fresh-granular-code")}, now() - interval '1 hour', now() + interval '30 days',
				now() - interval '30 minutes'
			) RETURNING id`;
		if (!freshGrant) throw new Error("Missing fresh granular grant");
		const freshPendingId = await insertChange({
			authorizationId: freshGrant.id,
			principalId: state.principalId,
			projectInstanceId: state.sandboxInstanceId,
			requestKey: "fresh-pending",
			action: "entities.write",
			capability: "operations.write",
			parameters: ["customer-a"],
			body: { externalId: "team-fresh", kind: "team" },
			scope: merchantScope,
			status: "pending",
			stepUpAction: "operations.write",
			sensitive: true,
			directEligible: true,
		});
		const freshApplyingId = await insertChange({
			authorizationId: freshGrant.id,
			principalId: state.principalId,
			projectInstanceId: state.sandboxInstanceId,
			requestKey: "fresh-applying",
			action: "entities.write",
			capability: "operations.write",
			parameters: ["customer-a"],
			body: { externalId: "team-applying", kind: "team" },
			scope: merchantScope,
			status: "applying",
			stepUpAction: "operations.write",
			directEligible: false,
		});
		const freshReviewResult = {
			status: 503,
			body: { success: false, error: { code: "SERVICE_UNAVAILABLE", message: "Synthetic review" } },
		};
		const freshReviewId = await insertChange({
			authorizationId: freshGrant.id,
			principalId: state.principalId,
			projectInstanceId: state.sandboxInstanceId,
			requestKey: "fresh-review",
			action: "entities.write",
			capability: "operations.write",
			parameters: ["customer-a"],
			body: { externalId: "team-review", kind: "team" },
			scope: merchantScope,
			status: "needs_review",
			result: freshReviewResult,
			stepUpAction: "operations.write",
			directEligible: false,
		});
		const freshOrganizationId = await insertChange({
			authorizationId: freshGrant.id,
			principalId: state.principalId,
			projectInstanceId: null,
			requestKey: "fresh-organization",
			action: "projects.create",
			capability: "project.create",
			parameters: [],
			body: { name: "Second Project", key: "second" },
			scope: organizationScope,
			status: "pending",
			stepUpAction: null,
			sensitive: false,
		});
		await f.sql`
			INSERT INTO platform_mcp_proposal_admissions(
				organization_id, authorization_id, request_key, request_hash, reserved_bytes, expires_at
			) VALUES (
				${state.organizationId}, ${freshGrant.id}, 'fresh-admission',
				${hash("fresh-admission")}, 2048, now() + interval '5 minutes'
			)`;
		await f.sql`
			UPDATE platform_mcp_proposal_days
			SET attempts = 7
			WHERE organization_id = ${state.organizationId}
				AND day = (now() AT TIME ZONE 'UTC')::date`;

		const freshGrantBefore = await readGrantRow(freshGrant.id);
		const freshChangesBefore = await Promise.all(
			[freshPendingId, freshApplyingId, freshReviewId, freshOrganizationId].map(readChange),
		);
		const admissionsBefore = await readAdmissions(state.organizationId);
		const daysBefore = await readDays(state.organizationId);

		await runSqlBlock(block);

		expect(await readChange(state.pendingChangeId)).toEqual(legacyPending);
		expect(await readChange(state.completedChangeId)).toEqual(legacyCompleted);
		expect(await readRefreshToken(state.refreshTokenHash)).toEqual(refreshBefore);
		expect(await readAccessToken(state.accessTokenHash)).toEqual(accessBefore);
		expect(await readAdmission(state.admissionId)).toEqual(legacyAdmissionBefore);
		expect(await readGrantRow(freshGrant.id)).toEqual(freshGrantBefore);
		const freshChangesAfter = await Promise.all(
			[freshPendingId, freshApplyingId, freshReviewId, freshOrganizationId].map(readChange),
		);
		expect(freshChangesAfter).toEqual(freshChangesBefore);
		expect(await readAdmissions(state.organizationId)).toEqual(admissionsBefore);
		expect(await readDays(state.organizationId)).toEqual(daysBefore);
		expect(await readClientRows()).toEqual([
			{ client_id: "custom-production-client", scopes: ["quotum.read", "offline_access"] },
			{ client_id: "quotum-claude-code", scopes: seedScopes },
			{ client_id: "quotum-cursor", scopes: seedScopes },
		]);

		const organizationChange = await readChange(freshOrganizationId);
		expect(organizationChange.project_instance_id).toBeNull();
		expect(organizationChange.step_up_action).toBeNull();
		expect(organizationChange.direct_eligible).toBe(false);
		expect(organizationChange.scope).toEqual(organizationScope);
		expect(organizationChange.status).toBe("pending");
		expect((await readChange(freshPendingId)).direct_eligible).toBe(true);
		expect((await readChange(freshApplyingId)).status).toBe("applying");
		expect((await readChange(freshReviewId)).result).toEqual(freshReviewResult);
		await expectTriggerAccounting(freshPendingId);
		await expectTriggerAccounting(freshOrganizationId);

		const config = f.store.config;
		const rawFreshGrant = await readRawGrant(freshGrant.id);
		expect(rawFreshGrant.permissions).toEqual(freshPermissions);
		expect(rawFreshGrant.sandbox_execution).toBe(true);
		expect(effectivePermissionsForGrant(rawFreshGrant, "Owner", config)).toEqual([
			"catalog.publish.sandbox",
			"operations.write",
			"team.manage",
		]);
		expect(effectiveSandboxExecutionForGrant(rawFreshGrant, "Owner", config)).toBe(true);
	});
});
