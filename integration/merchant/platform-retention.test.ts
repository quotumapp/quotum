import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { QuotumScheduledJob } from "../../src/composition/runtime-lifecycle";
import { closePool } from "../../src/db/client";
import type { BillingEnv } from "../../src/env";
import type {
	PlatformQuery,
	PlatformQueryExecutor,
} from "../../src/platform/persistence/query-executor";
import { PLATFORM_RETENTION_TABLES, PlatformRetentionSweep } from "../../src/platform/retention";
import { createBillingRuntime } from "../../src/runtime";
import { createIntegrationBillingEnv } from "../../tests/integration/helpers/local-postgres";
import { isolatedStripeOAuthPort, merchantFixture, testConfig } from "./fixture";

const fixture = merchantFixture();
const { sql } = fixture;
beforeEach(() => fixture.reset());
afterAll(() => fixture.sql.close());

const DAY = 24 * 60 * 60_000;
const NOW = new Date("2026-10-01T12:00:00.000Z");

/** An instant `ms` before the sweep's clock; negative values are in its future. */
function ago(ms: number): Date {
	return new Date(NOW.getTime() - ms);
}

function sweep(options: { batchSize?: number; maxBatchesPerTable?: number } = {}) {
	return new PlatformRetentionSweep(sql, { now: () => NOW, ...options });
}

interface Actor {
	userId: string;
	principalId: string;
	organizationId: string;
	sessionId: string;
}

async function actor(label = "owner"): Promise<Actor> {
	const suffix = label === "owner" ? "" : `-${label}`;
	const [user] = await sql<{ id: string }[]>`
		INSERT INTO platform_auth_users(name,email,email_verified)
		VALUES(${`Retention Owner${suffix}`},${`retention-owner${suffix}@example.com`},true) RETURNING id`;
	const [principal] = await sql<{ id: string }[]>`
		INSERT INTO platform_principals(auth_user_id) VALUES(${user?.id ?? ""}) RETURNING id`;
	const [organization] = await sql<{ id: string }[]>`
		INSERT INTO platform_organizations(slug,name) VALUES(${`acme${suffix}`},${`Acme${suffix}`}) RETURNING id`;
	const [session] = await sql<{ id: string }[]>`
		INSERT INTO platform_merchant_sessions(principal_id,token_hash,csrf_hash,auth_method,issuer,subject,absolute_expires_at)
		VALUES(${principal?.id ?? ""},${`session-token${suffix}`},${`session-csrf${suffix}`},'password','issuer','subject',${ago(-DAY)})
		RETURNING id`;
	if (!user || !principal || !organization || !session) throw new Error("Seed failed");
	return {
		userId: user.id,
		principalId: principal.id,
		organizationId: organization.id,
		sessionId: session.id,
	};
}

async function consent(
	who: Actor,
	input: { clientId?: string; referenceId: string | null },
): Promise<string> {
	const [row] = await sql<{ id: string }[]>`
		INSERT INTO platform_auth_oauth_consents(client_id,user_id,reference_id,scopes,created_at,updated_at)
		VALUES(${input.clientId ?? "quotum-claude-code"},${who.userId},${input.referenceId},ARRAY['quotum.read','offline_access'],${ago(40 * DAY)},${ago(40 * DAY)})
		RETURNING id`;
	if (!row) throw new Error("Seed failed");
	return row.id;
}

async function rateLimit(key: string, resetAt: Date) {
	await sql`INSERT INTO platform_rate_limits(key_hash,count,reset_at) VALUES(${key},1,${resetAt})`;
}

async function link(token: string, expiresAt: Date, consumedAt: Date | null = null) {
	await sql`INSERT INTO platform_auth_links(token_hash,kind,expires_at,consumed_at)
		VALUES(${token},'reset',${expiresAt},${consumedAt})`;
}

async function idempotency(who: Actor, key: string, result: unknown, createdAt: Date) {
	await sql`INSERT INTO platform_idempotency(principal_id,key,request_hash,result,created_at)
		VALUES(${who.principalId},${key},'hash',${JSON.stringify(result)}::text::jsonb,${createdAt})`;
}

async function grant(
	who: Actor,
	label: string,
	input: { expiresAt: Date; consumedAt?: Date | null },
) {
	await sql`INSERT INTO platform_step_up_grants(session_id,organization_id,scope,action,target,return_to,expires_at,consumed_at)
		VALUES(${who.sessionId},${who.organizationId},'{}'::jsonb,${label},'target','/',${input.expiresAt},${input.consumedAt ?? null})`;
}

async function authorization(
	who: Actor,
	label: string,
	input: {
		createdAt: Date;
		expiresAt: Date;
		revokedAt?: Date | null;
		clientId?: string;
	},
): Promise<string> {
	const [row] = await sql<{ id: string }[]>`
		INSERT INTO platform_mcp_authorizations(principal_id,organization_id,client_id,client_name,created_at,expires_at,revoked_at)
		VALUES(${who.principalId},${who.organizationId},${input.clientId ?? "quotum-claude-code"},${label},${input.createdAt},${input.expiresAt},${input.revokedAt ?? null})
		RETURNING id`;
	if (!row) throw new Error("Seed failed");
	return row.id;
}

async function change(
	who: Actor,
	authorizationId: string,
	label: string,
	input: { status: string; createdAt: Date; expiresAt?: Date },
) {
	await sql`INSERT INTO platform_mcp_changes(authorization_id,principal_id,project_instance_id,request_key,request_hash,action,parameters,body,reason,preview,capability,step_up_action,sensitive,scope,status,created_at,expires_at)
		VALUES(${authorizationId},${who.principalId},gen_random_uuid(),${label},'hash','catalog.publish','[]'::jsonb,'{}'::jsonb,'Retention test','{}'::jsonb,'catalog.publish','catalog.publish',false,'{"kind":"merchant","organizationSlug":"acme","projectKey":"example","environment":"sandbox"}'::jsonb,${input.status},${input.createdAt},${input.expiresAt ?? new Date(input.createdAt.getTime() + 15 * 60_000)})`;
}

async function labels(query: Promise<readonly object[]>, column: string) {
	return (await query).map((row) => String((row as Record<string, unknown>)[column])).sort();
}

describe("platform retention sweep", () => {
	it("deletes expired rows from every listed table and keeps live ones", async () => {
		const who = await actor();

		await rateLimit("rate-expired-old", ago(2 * DAY));
		await rateLimit("rate-expired-boundary", ago(1 * DAY));
		await rateLimit("rate-expired-recent", ago(DAY / 2));
		await rateLimit("rate-live", ago(-DAY / 24));

		await link("link-expired-old", ago(8 * DAY));
		await link("link-consumed-old", ago(-DAY), ago(8 * DAY));
		await link("link-expired-recent", ago(6 * DAY));
		await link("link-consumed-recent", ago(-DAY), ago(6 * DAY));
		await link("link-live", ago(-DAY));

		const stored = { state: "completed", response: { status: 200, body: { ok: true } } };
		await idempotency(who, "idem-completed-old", stored, ago(31 * DAY));
		await idempotency(who, "idem-result-old", { organizationId: "acme" }, ago(31 * DAY));
		await idempotency(who, "idem-completed-recent", stored, ago(29 * DAY));
		await idempotency(who, "idem-pending-old", { state: "pending" }, ago(31 * DAY));

		await grant(who, "grant-expired-old", { expiresAt: ago(8 * DAY) });
		await grant(who, "grant-consumed-old", { expiresAt: ago(-DAY), consumedAt: ago(8 * DAY) });
		await grant(who, "grant-expired-recent", { expiresAt: ago(6 * DAY) });
		await grant(who, "grant-consumed-recent", { expiresAt: ago(-DAY), consumedAt: ago(6 * DAY) });
		await grant(who, "grant-live", { expiresAt: ago(-DAY / 24) });

		const active = await authorization(who, "auth-active", {
			createdAt: ago(5 * DAY),
			expiresAt: ago(-25 * DAY),
		});
		await authorization(who, "auth-revoked-old", {
			createdAt: ago(40 * DAY),
			expiresAt: ago(-10 * DAY),
			revokedAt: ago(31 * DAY),
		});
		await authorization(who, "auth-expired-old", {
			createdAt: ago(70 * DAY),
			expiresAt: ago(31 * DAY),
		});
		await authorization(who, "auth-revoked-recent", {
			createdAt: ago(40 * DAY),
			expiresAt: ago(-10 * DAY),
			revokedAt: ago(29 * DAY),
		});
		await authorization(who, "auth-expired-recent", {
			createdAt: ago(60 * DAY),
			expiresAt: ago(29 * DAY),
		});
		const review = await authorization(who, "auth-needs-review", {
			createdAt: ago(70 * DAY),
			expiresAt: ago(40 * DAY),
		});
		const finished = await authorization(who, "auth-finished-old", {
			createdAt: ago(70 * DAY),
			expiresAt: ago(40 * DAY),
		});
		const recent = await authorization(who, "auth-recent-change", {
			createdAt: ago(70 * DAY),
			expiresAt: ago(40 * DAY),
		});

		for (const status of ["completed", "rejected", "cancelled", "expired", "stale", "failed"])
			await change(who, active, `change-${status}-old`, { status, createdAt: ago(31 * DAY) });
		await change(who, active, "change-completed-recent", {
			status: "completed",
			createdAt: ago(29 * DAY),
		});
		await change(who, active, "change-pending-abandoned", {
			status: "pending",
			createdAt: ago(40 * DAY),
		});
		await change(who, active, "change-pending-live", {
			status: "pending",
			createdAt: ago(DAY / 24),
			expiresAt: ago(-14 * 60_000),
		});
		await change(who, active, "change-applying-old", {
			status: "applying",
			createdAt: ago(40 * DAY),
		});
		await change(who, review, "change-needs-review-old", {
			status: "needs_review",
			createdAt: ago(40 * DAY),
		});
		await change(who, finished, "change-finished-old", {
			status: "completed",
			createdAt: ago(40 * DAY),
		});
		await change(who, recent, "change-finished-recent", {
			status: "completed",
			createdAt: ago(5 * DAY),
		});

		const result = await sweep().runOnce();

		expect(result.failures).toEqual([]);
		expect(result.capped).toEqual([]);
		expect(result.deleted).toEqual({
			platform_rate_limits: 1,
			platform_connection_versions: 0,
			platform_connection_secrets: 0,
			platform_connection_operations: 0,
			platform_connection_oauth_states: 0,
			platform_stripe_app_events: 0,

			platform_mcp_proposal_admissions: 0,
			platform_mcp_proposal_days: 0,
			platform_auth_links: 2,
			platform_idempotency: 2,
			platform_step_up_grants: 2,
			platform_mcp_changes: 8,
			platform_mcp_authorizations: 3,
			platform_auth_oauth_consents: 0,
		});
		expect(await labels(sql`SELECT key_hash FROM platform_rate_limits`, "key_hash")).toEqual([
			"rate-expired-boundary",
			"rate-expired-recent",
			"rate-live",
		]);
		expect(await labels(sql`SELECT token_hash FROM platform_auth_links`, "token_hash")).toEqual([
			"link-consumed-recent",
			"link-expired-recent",
			"link-live",
		]);
		expect(await labels(sql`SELECT key FROM platform_idempotency`, "key")).toEqual([
			"idem-completed-recent",
			"idem-pending-old",
		]);
		expect(await labels(sql`SELECT action FROM platform_step_up_grants`, "action")).toEqual([
			"grant-consumed-recent",
			"grant-expired-recent",
			"grant-live",
		]);
		expect(await labels(sql`SELECT request_key FROM platform_mcp_changes`, "request_key")).toEqual([
			"change-applying-old",
			"change-completed-recent",
			"change-finished-recent",
			"change-needs-review-old",
			"change-pending-live",
		]);
		expect(
			await labels(sql`SELECT client_name FROM platform_mcp_authorizations`, "client_name"),
		).toEqual([
			"auth-active",
			"auth-expired-recent",
			"auth-needs-review",
			"auth-recent-change",
			"auth-revoked-recent",
		]);
	});

	it("removes a grant in the sweep that removes its last proposal", async () => {
		const who = await actor();
		const grantId = await authorization(who, "auth-finished-old", {
			createdAt: ago(70 * DAY),
			expiresAt: ago(40 * DAY),
		});
		const consentId = await consent(who, { referenceId: grantId });
		await change(who, grantId, "change-completed-old", {
			status: "completed",
			createdAt: ago(40 * DAY),
		});

		const first = await sweep().runOnce();

		expect(first.failures).toEqual([]);
		expect(first.deleted.platform_mcp_changes).toBe(1);
		expect(first.deleted.platform_mcp_authorizations).toBe(1);
		expect(first.deleted.platform_auth_oauth_consents).toBe(1);
		expect(await sql`SELECT id FROM platform_mcp_authorizations`).toHaveLength(0);
		expect(
			await sql`SELECT id FROM platform_auth_oauth_consents WHERE id=${consentId}`,
		).toHaveLength(0);
		expect(await sweep().runOnce()).toMatchObject({ failures: [], capped: [] });
	});

	it("removes only a pruned grant's own grant-specific consents", async () => {
		const who = await actor();
		const other = await actor("other");
		const keptConsents: string[] = [];

		const expired = await authorization(who, "consent-expired-old", {
			createdAt: ago(70 * DAY),
			expiresAt: ago(40 * DAY),
		});
		const revoked = await authorization(who, "consent-revoked-old", {
			createdAt: ago(70 * DAY),
			expiresAt: ago(-DAY),
			revokedAt: ago(40 * DAY),
			clientId: "quotum-cursor",
		});
		const legacyGrant = await authorization(who, "consent-legacy-old", {
			createdAt: ago(70 * DAY),
			expiresAt: ago(40 * DAY),
		});
		await consent(who, { referenceId: expired });
		await consent(who, { clientId: "quotum-cursor", referenceId: revoked });
		await consent(who, { referenceId: legacyGrant });

		keptConsents.push(
			await consent(who, { referenceId: who.organizationId }),
			await consent(who, { referenceId: null }),
			await consent(other, { referenceId: expired }),
			await consent(who, { clientId: "quotum-cursor", referenceId: expired }),
			await consent(who, { referenceId: "11111111-1111-4111-8111-111111111111" }),
		);

		const active = await authorization(who, "consent-active", {
			createdAt: ago(5 * DAY),
			expiresAt: ago(-25 * DAY),
		});
		keptConsents.push(await consent(who, { referenceId: active }));

		const recentExpired = await authorization(who, "consent-recent-expired", {
			createdAt: ago(60 * DAY),
			expiresAt: ago(29 * DAY),
		});
		keptConsents.push(await consent(who, { referenceId: recentExpired }));

		const recentRevoked = await authorization(who, "consent-recent-revoked", {
			createdAt: ago(60 * DAY),
			expiresAt: ago(-DAY),
			revokedAt: ago(29 * DAY),
		});
		keptConsents.push(await consent(who, { referenceId: recentRevoked }));

		const proposalKept = await authorization(who, "consent-proposal-kept", {
			createdAt: ago(70 * DAY),
			expiresAt: ago(40 * DAY),
		});
		keptConsents.push(await consent(who, { referenceId: proposalKept }));
		await change(who, proposalKept, "change-failed-recent", {
			status: "failed",
			createdAt: ago(5 * DAY),
		});

		const result = await sweep().runOnce();

		expect(result.failures).toEqual([]);
		expect(result.capped).toEqual([]);
		expect(result.deleted.platform_mcp_authorizations).toBe(3);
		expect(result.deleted.platform_auth_oauth_consents).toBe(3);
		const expectedGrants = [
			"consent-active",
			"consent-proposal-kept",
			"consent-recent-expired",
			"consent-recent-revoked",
		];
		expect(
			await labels(sql`SELECT client_name FROM platform_mcp_authorizations`, "client_name"),
		).toEqual(expectedGrants);
		expect(await labels(sql`SELECT id FROM platform_auth_oauth_consents`, "id")).toEqual(
			[...keptConsents].sort(),
		);

		const again = await sweep().runOnce();
		expect(again.failures).toEqual([]);
		expect(again.deleted.platform_mcp_authorizations).toBe(0);
		expect(again.deleted.platform_auth_oauth_consents).toBe(0);
		expect(
			await labels(sql`SELECT client_name FROM platform_mcp_authorizations`, "client_name"),
		).toEqual(expectedGrants);
		expect(await labels(sql`SELECT id FROM platform_auth_oauth_consents`, "id")).toEqual(
			[...keptConsents].sort(),
		);
	});

	it("bounds grant and consent pairs per batch and drains the rest on the next sweep", async () => {
		const who = await actor();
		for (let index = 0; index < 3; index += 1) {
			const grantId = await authorization(who, `consent-batch-${index}`, {
				createdAt: ago(70 * DAY),
				expiresAt: ago(40 * DAY),
			});
			await consent(who, { referenceId: grantId });
		}

		const first = await sweep({ batchSize: 2, maxBatchesPerTable: 1 }).runOnce();

		expect(first.failures).toEqual([]);
		expect(first.capped).toContain("platform_mcp_authorizations");
		expect(first.deleted.platform_mcp_authorizations).toBe(2);
		expect(first.deleted.platform_auth_oauth_consents).toBe(2);
		const [remainingGrant] = await sql<{ id: string }[]>`
			SELECT id FROM platform_mcp_authorizations`;
		const [remainingConsent] = await sql<{ reference_id: string }[]>`
			SELECT reference_id FROM platform_auth_oauth_consents`;
		expect(remainingConsent?.reference_id).toBe(remainingGrant?.id ?? "");

		const second = await sweep({ batchSize: 2, maxBatchesPerTable: 1 }).runOnce();

		expect(second.failures).toEqual([]);
		expect(second.capped).toEqual([]);
		expect(second.deleted.platform_mcp_authorizations).toBe(1);
		expect(second.deleted.platform_auth_oauth_consents).toBe(1);
		expect(await sql`SELECT id FROM platform_mcp_authorizations`).toHaveLength(0);
		expect(await sql`SELECT id FROM platform_auth_oauth_consents`).toHaveLength(0);
	});

	it("leaves audit events, memberships, sessions and every unlisted table alone", async () => {
		const who = await actor();
		await sql`INSERT INTO platform_audit_events(principal_id,organization_id,action,created_at)
			VALUES(${who.principalId},${who.organizationId},'session.created',${ago(400 * DAY)})`;
		await sql`INSERT INTO platform_memberships(organization_id,principal_id,role,status,created_at)
			VALUES(${who.organizationId},${who.principalId},'Owner','removed',${ago(400 * DAY)})`;
		await sql`INSERT INTO platform_merchant_sessions(principal_id,token_hash,csrf_hash,auth_method,issuer,subject,created_at,last_seen_at,absolute_expires_at,revoked_at)
			VALUES(${who.principalId},'old-session','csrf','password','issuer','subject',${ago(400 * DAY)},${ago(400 * DAY)},${ago(399 * DAY)},${ago(399 * DAY)})`;
		await sql`INSERT INTO platform_auth_verifications(identifier,value,expires_at)
			VALUES('otp','123456',${ago(400 * DAY)})`;
		await rateLimit("rate-expired-old", ago(2 * DAY));
		const tables = [
			"platform_audit_events",
			"platform_memberships",
			"platform_merchant_sessions",
			"platform_auth_verifications",
			"platform_principals",
			"platform_organizations",
			"platform_auth_oauth_clients",
		];
		const count = async (table: string) => {
			const [row] = await fixture.client.unsafe(`SELECT count(*)::int AS n FROM ${table}`);
			return row?.n;
		};
		const before = await Promise.all(tables.map(count));

		const result = await sweep().runOnce();

		expect(result.deleted.platform_rate_limits).toBe(1);
		expect(await Promise.all(tables.map(count))).toEqual(before);
	});

	it("deletes in bounded batches and continues on the next sweep", async () => {
		for (let index = 0; index < 5; index += 1) await rateLimit(`rate-old-${index}`, ago(3 * DAY));
		await rateLimit("rate-live", ago(-DAY));

		const first = await sweep({ batchSize: 2, maxBatchesPerTable: 2 }).runOnce();

		expect(first.deleted.platform_rate_limits).toBe(4);
		expect(first.capped).toEqual(["platform_rate_limits"]);
		expect(await sql`SELECT key_hash FROM platform_rate_limits`).toHaveLength(2);

		const second = await sweep({ batchSize: 2, maxBatchesPerTable: 2 }).runOnce();

		expect(second.deleted.platform_rate_limits).toBe(1);
		expect(second.capped).toEqual([]);
		expect(await labels(sql`SELECT key_hash FROM platform_rate_limits`, "key_hash")).toEqual([
			"rate-live",
		]);
	});

	it("lets concurrent sweeps split the work without errors or double deletes", async () => {
		const expired = 60;
		for (let index = 0; index < expired; index += 1)
			await rateLimit(`rate-old-${index}`, ago(3 * DAY));
		await rateLimit("rate-live", ago(-DAY));

		const results = await Promise.all([
			sweep({ batchSize: 7 }).runOnce(),
			sweep({ batchSize: 7 }).runOnce(),
			sweep({ batchSize: 7 }).runOnce(),
		]);

		for (const result of results) expect(result.failures).toEqual([]);
		const deleted = results.reduce((sum, result) => sum + result.deleted.platform_rate_limits, 0);
		const remaining =
			await sql`SELECT key_hash FROM platform_rate_limits WHERE key_hash <> 'rate-live'`;
		expect(deleted + remaining.length).toBe(expired);
		await sweep().runOnce();
		expect(await labels(sql`SELECT key_hash FROM platform_rate_limits`, "key_hash")).toEqual([
			"rate-live",
		]);
	});

	it("skips rows a request holds locked instead of waiting for them", async () => {
		const who = await actor();
		const grantId = await authorization(who, "auth-expired-old", {
			createdAt: ago(70 * DAY),
			expiresAt: ago(40 * DAY),
		});
		const consentId = await consent(who, { referenceId: grantId });
		await rateLimit("rate-old", ago(2 * DAY));
		await rateLimit("rate-locked", ago(2 * DAY));

		await sql.begin(async (request) => {
			// What a proposal approval or a rate-limited request holds while it works.
			await request`SELECT id FROM platform_mcp_authorizations WHERE id=${grantId} FOR UPDATE`;
			await request`SELECT key_hash FROM platform_rate_limits WHERE key_hash='rate-locked' FOR UPDATE`;
			const result = await sweep().runOnce();
			expect(result.failures).toEqual([]);
			expect(result.deleted.platform_rate_limits).toBe(1);
			expect(result.deleted.platform_mcp_authorizations).toBe(0);
			expect(result.deleted.platform_auth_oauth_consents).toBe(0);
		});

		const after = await sweep().runOnce();
		expect(after.deleted.platform_rate_limits).toBe(1);
		expect(after.deleted.platform_mcp_authorizations).toBe(1);
		expect(after.deleted.platform_auth_oauth_consents).toBe(1);
		expect(
			await sql`SELECT id FROM platform_auth_oauth_consents WHERE id=${consentId}`,
		).toHaveLength(0);
	});

	it("keeps a grant and consent together while a request locks the consent", async () => {
		const who = await actor();
		const grantId = await authorization(who, "consent-locked-old", {
			createdAt: ago(70 * DAY),
			expiresAt: ago(40 * DAY),
		});
		const consentId = await consent(who, { referenceId: grantId });

		await sql.begin(async (request) => {
			await request`SELECT id FROM platform_auth_oauth_consents WHERE id=${consentId} FOR UPDATE`;
			const result = await sweep().runOnce();
			expect(result.failures).toEqual([]);
			expect(result.capped).toEqual([]);
			expect(result.deleted.platform_mcp_authorizations).toBe(0);
			expect(result.deleted.platform_auth_oauth_consents).toBe(0);
			expect(
				await request`SELECT id FROM platform_mcp_authorizations WHERE id=${grantId}`,
			).toHaveLength(1);
			expect(
				await request`SELECT id FROM platform_auth_oauth_consents WHERE id=${consentId}`,
			).toHaveLength(1);
		});

		const after = await sweep().runOnce();
		expect(after.failures).toEqual([]);
		expect(after.deleted.platform_mcp_authorizations).toBe(1);
		expect(after.deleted.platform_auth_oauth_consents).toBe(1);
		expect(await sql`SELECT id FROM platform_mcp_authorizations WHERE id=${grantId}`).toHaveLength(
			0,
		);
		expect(
			await sql`SELECT id FROM platform_auth_oauth_consents WHERE id=${consentId}`,
		).toHaveLength(0);
		const again = await sweep().runOnce();
		expect(again.deleted.platform_mcp_authorizations).toBe(0);
		expect(again.deleted.platform_auth_oauth_consents).toBe(0);
	});

	it("is a no-op on empty tables and on a second run", async () => {
		const empty = await sweep().runOnce();
		expect(Object.values(empty.deleted)).toEqual(PLATFORM_RETENTION_TABLES.map(() => 0));
		await rateLimit("rate-old", ago(2 * DAY));
		expect((await sweep().runOnce()).deleted.platform_rate_limits).toBe(1);
		expect((await sweep().runOnce()).deleted.platform_rate_limits).toBe(0);
	});
});

describe("platform retention plans", () => {
	/** The statements one sweep sends, taken from a run against an executor that deletes nothing. */
	async function sweepStatements(): Promise<PlatformQuery[]> {
		const statements: PlatformQuery[] = [];
		const recorder: PlatformQueryExecutor = {
			async query<Row>(query: PlatformQuery) {
				statements.push(query);
				return [{ deleted: 0 }] as unknown as Row[];
			},
		};
		await new PlatformRetentionSweep(recorder, { now: () => NOW }).runOnce();
		return statements;
	}

	/** Rows no window has reached, which is what a sweep finds in steady state. */
	async function seedLiveRows() {
		const who = await actor();
		const live = ago(-DAY);
		const recent = ago(60 * 60_000);
		await sql`INSERT INTO platform_rate_limits(key_hash,count,reset_at)
			SELECT 'rate-' || n, 1, ${live}::timestamptz FROM generate_series(1, 300) n`;
		await sql`INSERT INTO platform_auth_links(token_hash,kind,expires_at,consumed_at)
			SELECT 'link-' || n, 'reset', ${live}::timestamptz,
				CASE WHEN n % 2 = 0 THEN ${recent}::timestamptz END
			FROM generate_series(1, 300) n`;
		await sql`INSERT INTO platform_idempotency(principal_id,key,request_hash,result,created_at)
			SELECT ${who.principalId}, 'key-' || n, 'hash', '{"state":"done"}'::jsonb, ${recent}::timestamptz
			FROM generate_series(1, 300) n`;
		await sql`INSERT INTO platform_step_up_grants(session_id,organization_id,scope,action,target,return_to,expires_at,consumed_at)
			SELECT ${who.sessionId}, ${who.organizationId}, '{}'::jsonb, 'grant-' || n, 'target', '/',
				${live}::timestamptz, CASE WHEN n % 2 = 0 THEN ${recent}::timestamptz END
			FROM generate_series(1, 300) n`;
		await sql`INSERT INTO platform_mcp_authorizations(principal_id,organization_id,client_id,client_name,created_at,expires_at,revoked_at)
			SELECT ${who.principalId}, ${who.organizationId}, 'quotum-claude-code', 'grant-' || n,
				${recent}::timestamptz, ${live}::timestamptz, CASE WHEN n % 2 = 0 THEN ${recent}::timestamptz END
			FROM generate_series(1, 300) n`;
		await sql`INSERT INTO platform_auth_oauth_consents(client_id,user_id,reference_id,scopes,created_at,updated_at)
			SELECT 'quotum-claude-code', ${who.userId}, a.id::text, ARRAY['quotum.read','offline_access'],
				${recent}::timestamptz, ${recent}::timestamptz
			FROM platform_mcp_authorizations a`;
		await sql`INSERT INTO platform_auth_oauth_consents(client_id,user_id,reference_id,scopes,created_at,updated_at)
			VALUES('quotum-claude-code',${who.userId},${who.organizationId},ARRAY['quotum.read'],${recent},${recent})`;
		await sql`INSERT INTO platform_mcp_changes(authorization_id,principal_id,project_instance_id,request_key,request_hash,action,parameters,body,reason,preview,capability,step_up_action,sensitive,scope,status,created_at,expires_at)
			SELECT a.id, a.principal_id, gen_random_uuid(), 'change-' || a.client_name, 'hash', 'catalog.publish', '[]'::jsonb, '{}'::jsonb,
				'Retention test', '{}'::jsonb, 'catalog.publish', 'catalog.publish', false, '{"kind":"merchant","organizationSlug":"acme","projectKey":"example","environment":"sandbox"}'::jsonb, 'completed',
				${recent}::timestamptz, ${live}::timestamptz
			FROM platform_mcp_authorizations a`;
		await sql`ANALYZE platform_rate_limits, platform_auth_links, platform_idempotency,
			platform_step_up_grants, platform_mcp_authorizations, platform_auth_oauth_consents,
			platform_mcp_changes`;
	}

	it("reads every table through the indexes on its window columns", async () => {
		await seedLiveRows();
		const statements = await sweepStatements();
		expect(statements).toHaveLength(PLATFORM_RETENTION_TABLES.length - 2);

		// With sequential scans off, a plan names an index only when the statement can use one.
		const plans = await sql.begin(async (transaction) => {
			await transaction`SET LOCAL enable_seqscan = off`;
			const planned: string[] = [];
			for (const statement of statements) {
				const rows = await transaction.query<{ "QUERY PLAN": string }>({
					text: `EXPLAIN (COSTS OFF) ${statement.text}`,
					values: statement.values,
				});
				planned.push(rows.map((row) => row["QUERY PLAN"]).join("\n"));
			}
			return planned;
		});

		// Rows go by either instant of a pair, and an OR is served only when both arms have an index.
		const expected: Record<(typeof PLATFORM_RETENTION_TABLES)[number], string[]> = {
			platform_rate_limits: ["platform_rate_limits_reset_idx"],
			platform_connection_versions: ["platform_connection_versions_expiry_idx"],
			platform_connection_secrets: ["platform_connection_secrets_pkey"],
			platform_connection_operations: ["platform_connection_operations_retention_idx"],
			platform_connection_oauth_states: [
				"platform_connection_oauth_expiry_idx",
				"platform_connection_oauth_consumed_idx",
			],
			platform_stripe_app_events: ["platform_stripe_app_events_processed_idx"],

			platform_mcp_proposal_admissions: ["platform_mcp_proposal_admissions_expiry_idx"],
			platform_mcp_proposal_days: ["platform_mcp_proposal_days_retention_idx"],
			platform_auth_links: ["platform_auth_links_expiry_idx", "platform_auth_links_consumed_idx"],
			platform_idempotency: ["platform_idempotency_created_idx"],
			platform_step_up_grants: ["platform_step_up_expiry_idx", "platform_step_up_consumed_idx"],
			platform_mcp_changes: ["platform_mcp_changes_created_idx"],
			platform_mcp_authorizations: [
				"platform_mcp_authorizations_expiry_idx",
				"platform_mcp_authorizations_revoked_idx",
			],
			platform_auth_oauth_consents: ["platform_auth_oauth_consents_user_id_idx"],
		};
		for (const table of PLATFORM_RETENTION_TABLES) {
			const index = statements.findIndex((statement) =>
				statement.text.includes(`DELETE FROM ${table}`),
			);
			expect(index).toBeGreaterThanOrEqual(0);
			const plan = plans[index] ?? "";
			for (const name of expected[table]) expect(plan).toContain(name);
			expect(plan).not.toContain(`Seq Scan on ${table}`);
		}
	});
});

describe("runtime wiring", () => {
	const secrets = {
		QUOTUM_SECRETS_KEY_ID: "test",
		QUOTUM_SECRETS_KEY_BASE64: Buffer.alloc(32, 7).toString("base64"),
		QUOTUM_AUTH_SECRET: testConfig.secret,
	};

	async function scheduledJobs(
		merchant: "merchant" | "headless",
		overrides: Partial<BillingEnv> = {},
	): Promise<QuotumScheduledJob[]> {
		// These cases pick their own pool size, so start from no process-wide default connection.
		await closePool();
		const previous = Object.fromEntries(Object.keys(secrets).map((key) => [key, process.env[key]]));
		Object.assign(process.env, secrets);
		const jobs: QuotumScheduledJob[] = [];
		const runtime = createBillingRuntime(
			createIntegrationBillingEnv(process.env.POSTGRES_URI ?? "", overrides),
			{
				merchant:
					merchant === "headless"
						? null
						: {
								config: testConfig,
								mailer: fixture.mailer,
								stripeOAuth: isolatedStripeOAuthPort(),
							},
				scheduler: {
					schedule(job) {
						jobs.push(job);
						return { async stop() {} };
					},
				},
			},
		);
		try {
			await runtime.start();
		} finally {
			await runtime.stop();
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
		return jobs;
	}

	it("passes independent worker intervals to the scheduler in both runtime modes", async () => {
		const overrides = {
			projectionSyncPollIntervalMs: 101,
			eventDeliveryPollIntervalMs: 102,
			storeEventReplayPollIntervalMs: 103,
			subscriptionReconciliationPollIntervalMs: 104,
			meteringMaintenancePollIntervalMs: 105,
			recurringBillingPollIntervalMs: 106,
			autoTopupPollIntervalMs: 107,
			promotionMaintenancePollIntervalMs: 108,
			customerErasurePollIntervalMs: 109,
			providerOperationRecoveryPollIntervalMs: 110,
			usagePartitionUpkeepPollIntervalMs: 111,
			stripeAppEventsPollIntervalMs: 112,
			platformRetentionPollIntervalMs: 113,
			postgresMaxConnections: 2,
		};
		const expected = {
			projection_sync: 101,
			domain_event_delivery: 102,
			store_event_replay: 103,
			subscription_reconciliation: 104,
			metering_maintenance: 105,
			recurring_billing: 106,
			auto_topup: 107,
			promotion_maintenance: 108,
			customer_erasure: 109,
			provider_operation_recovery: 110,
			usage_partition_upkeep: 111,
		};
		for (const mode of ["headless", "merchant"] as const) {
			const jobs = await scheduledJobs(mode, overrides);
			const intervals = Object.fromEntries(jobs.map((job) => [job.name, job.pollIntervalMs]));
			expect(intervals).toMatchObject(expected);
			expect(intervals.platform_retention).toBe(113);
			const stripeAppEventsInterval: number | undefined = intervals.stripe_app_events;
			expect(stripeAppEventsInterval === 112).toBe(mode === "merchant");
			expect(stripeAppEventsInterval === undefined).toBe(mode === "headless");
		}
		const disabled = await scheduledJobs("headless", { ...overrides, usagePartitionUpkeep: false });
		expect(disabled.map((job) => job.name)).not.toContain("usage_partition_upkeep");
	});

	it("schedules the sweep when the merchant platform is enabled and it deletes expired rows", async () => {
		const jobs = await scheduledJobs("merchant");
		const job = jobs.find((candidate) => candidate.name === "platform_retention");
		expect(job?.pollIntervalMs).toBe(15 * 60_000);
		expect(jobs.filter((candidate) => candidate.name === "platform_retention")).toHaveLength(1);
		const who = await actor();
		await sql`INSERT INTO platform_rate_limits(key_hash,count,reset_at) VALUES('rate-old',1,now()-interval '2 days'),('rate-live',1,now()+interval '1 hour')`;
		await sql`INSERT INTO platform_idempotency(principal_id,key,request_hash,result,created_at)
			VALUES(${who.principalId},'old','hash','{"ok":true}'::jsonb,now()-interval '31 days')`;

		await job?.runOnce();

		expect(await labels(sql`SELECT key_hash FROM platform_rate_limits`, "key_hash")).toEqual([
			"rate-live",
		]);
		expect(await sql`SELECT key FROM platform_idempotency`).toHaveLength(0);
	});

	it("schedules a connection-only sweep in a headless process", async () => {
		const jobs = await scheduledJobs("headless");
		expect(jobs.length).toBeGreaterThan(0);
		expect(jobs.map((job) => job.name)).toContain("platform_retention");
	});
});
