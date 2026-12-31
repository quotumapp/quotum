import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import { overageFeatureKey, seedOverageSubscriber } from "./helpers/overage-fixtures";
import { seedPhase3ControlCatalog } from "./helpers/phase3-fixtures";
import {
	integrationProjectCredential,
	integrationProjectReadOnlyCredential,
} from "./helpers/platform-fixture";

const localDescribe = describeLocalPostgres(describe, describe.skip);
const p = integrationProjectContext(),
	account = "reported",
	featureId = overageFeatureKey(account);
const base = `/v1/billing-accounts/${account}/customer-sessions`,
	origin = "https://example.test";
type Pair = { sessionId: string; accessToken: string; refreshToken: string; expiresAt: string };
const path = (s: Pair) => `/v1/customer-sessions/${s.sessionId}`;
let ctx: LocalPostgresContext;
let fixture: ReturnType<typeof createIntegrationApp>;
function send(url: string, headers: HeadersInit, body?: object, method = body ? "POST" : "GET") {
	return testRequest(fixture.app, url, {
		method,
		headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
		body: body ? JSON.stringify(body) : undefined,
	});
}
async function mint(entityId?: string): Promise<Pair> {
	const response = await send(base, fixture.authHeaders(), { origin, entityId });
	expect(response.status).toBe(200);
	return (await response.json()).data;
}
function read(s: Pair, resource = "summary", body?: object, source = origin) {
	return send(
		`${path(s)}/${resource}`,
		{ authorization: `Bearer ${s.accessToken}`, origin: source },
		body,
	);
}
function rotate(s: Pair, refreshToken = s.refreshToken) {
	return send(`${base}/${s.sessionId}/refresh`, fixture.authHeaders(), { refreshToken });
}
localDescribe("customer sessions", () => {
	beforeAll(async () => {
		ctx = await createLocalPostgresContext();
	});
	afterAll(async () => {
		await ctx.sql.close();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(ctx.sql);
		await seedPhase3ControlCatalog(ctx.sql);
		await seedOverageSubscriber(ctx.sql, { account, provider: "stripe", pricingModel: "volume" });
		fixture = createIntegrationApp(ctx);
	});
	it("reads safe summaries, invoices, checks and current usage, enforcing browser and backend boundaries", async () => {
		const s = await mint();
		expect((await read(s, "plans?includePrivatePlans=true")).status).toBe(400);
		const response = await read(s);
		expect(response.status).toBe(200);
		expect(response.headers.get("access-control-allow-origin")).toBe(origin);
		expect(response.headers.get("cache-control")).toBe("no-store");
		const data = (await response.json()).data;
		expect(data.subscriptions).toHaveLength(1);
		expect(data.subscriptions[0]).not.toHaveProperty("id");
		expect(data).not.toHaveProperty("billingAccountId");
		await ctx.sql`INSERT INTO billing_invoices
			(project_id,customer_id,external_invoice_id,external_subscription_id,status,amount_paid,currency,paid_at,provider_created_at)
			SELECT project_id,id,'in_private','sub_private','paid',1200,'usd',now(),now()
			FROM customers WHERE project_id=${p.projectInstanceId} AND billing_account_id=${account}`;
		const responsePage = await read(s, "invoices?status=paid&limit=1");
		expect(responsePage.status).toBe(200);
		const page = await responsePage.json();
		expect(page.data).toHaveLength(1);
		expect(page.data[0]).toMatchObject({ status: "paid", amountPaidMinor: 1200 });
		expect(page.data[0]).not.toHaveProperty("id");
		expect(JSON.stringify(page)).not.toContain("_private");
		expect((await read(s, "summary", undefined, "https://else.test")).status).toBe(401);
		expect((await read(s, "summary?billingAccountId=else")).status).toBe(400);
		expect((await read(s, "usage/check", { featureId, value: "1", entityId: "x" })).status).toBe(
			400,
		);
		expect((await send(base, fixture.authHeaders(), { origin: `${origin}/path` })).status).toBe(
			400,
		);
		expect((await send(base, fixture.authHeaders("globex"), { origin })).status).toBe(404);
		expect(
			(
				await send(
					base,
					{ authorization: `Bearer ${integrationProjectReadOnlyCredential()}` },
					{ origin },
				)
			).status,
		).toBe(403);
		expect(
			(await send(base, { authorization: `Bearer ${s.accessToken}` }, { origin })).status,
		).toBe(401);
		for (const op of ["track", "consume", "reservations"]) {
			expect(
				(
					await send(
						`/v1/billing-accounts/${account}/usage/${op}`,
						{ authorization: `Bearer ${s.accessToken}` },
						{ featureId, value: "1" },
					)
				).status,
			).toBe(401);
		}
		const other = await mint();
		const denied = await read({ ...s, accessToken: other.accessToken });
		expect(denied.status).toBe(401);
		expect(denied.headers.get("access-control-allow-origin")).toBe(origin);
		expect((await read({ ...s, accessToken: s.refreshToken })).status).toBe(401);
		for (const source of [origin, "https://other.test"]) {
			const response = await fixture.app.handle(
				new Request(`https://api.example.test${path(s)}/summary`, {
					method: "OPTIONS",
					headers: {
						origin: source,
						"access-control-request-method": "GET",
						"access-control-request-headers": "authorization",
					},
				}),
			);
			expect(response.status).toBe(source === origin ? 204 : 403);
		}
	});
	it("filters usage before aggregation and keeps balances private to account sessions", async () => {
		for (const externalId of ["team", "else"]) {
			await ctx.repository.controlsEnterprise.createEntity(p, {
				billingAccountId: account,
				kind: "team",
				externalId,
			});
			await ctx.repository.usageApi.track(p, {
				featureId,
				billingAccountId: account,
				entityId: externalId,
				value: "3",
				operationId: externalId,
			});
		}
		const s = await mint("team");
		expect((await read(s, "plans/preview", { planKey: "plan", version: 1 })).status).toBe(403);
		for (const url of ["summary", "invoices", "plans"])
			expect((await read(s, url)).status).toBe(403);
		const check = await read(s, "usage/check", { featureId, value: "1" });
		expect(check.status).toBe(200);
		expect(Object.keys((await check.json()).data).sort()).toEqual([
			"allowed",
			"checkedAt",
			"featureId",
		]);
		for (const resource of ["events", "series"]) {
			const page = await read(s, `usage/${resource}`);
			expect(page.status).toBe(200);
			const data = (await page.json()).data;
			expect(data).toHaveLength(1);
			expect(data[0].quantity).toBe("3");
			expect(data[0]).not.toHaveProperty("metadata");
			expect((await read(s, `usage/${resource}?entityId=else`)).status).toBe(400);
		}
		const all = await read(await mint(), "usage/series");
		expect((await all.json()).data[0].quantity).toBe("6");
		await ctx.repository.customers.entity(
			p,
			account,
			"team",
			{ action: "archive", version: 1 },
			"test",
		);
		await ctx.repository.customers.entity(
			p,
			account,
			"team",
			{ action: "restore", version: 2 },
			"test",
		);
		expect((await read(s, "usage/events")).status).toBe(401);
		expect((await rotate(s)).status).toBe(401);
	});
	it("binds each grant to its account and environment and enforces live suspension", async () => {
		const s = await mint();
		const sandbox = { authorization: `Bearer ${integrationProjectCredential("acme-sandbox")}` };
		const refresh = { refreshToken: s.refreshToken };
		const route = `${base}/${s.sessionId}`;
		expect((await send(`${route}/refresh`, sandbox, refresh)).status).toBe(401);
		expect(
			(
				await send(
					`${route.replace("/reported/", "/else/")}/refresh`,
					fixture.authHeaders(),
					refresh,
				)
			).status,
		).toBe(401);
		expect((await send(route, sandbox, undefined, "DELETE")).status).toBe(200);
		expect((await read(s)).status).toBe(200);
		expect(
			(await send(base, fixture.authHeaders(), { origin: "https://*.example.test" })).status,
		).toBe(400);
		expect((await send(base, fixture.authHeaders(), { origin, entityId: "missing" })).status).toBe(
			404,
		);
		expect((await read(s, "usage/check", { featureId })).status).toBe(400);
		const invalid = await read(s, "usage/check", { featureId: "unknown", value: "1" });
		expect(invalid.status).toBe(404);
		expect((await invalid.json()).error).not.toHaveProperty("details");
		try {
			await ctx.sql`UPDATE projects SET lifecycle_status='suspended' WHERE id=${p.projectInstanceId}`;
			expect((await read(s)).status).toBe(401);
			expect((await rotate(s)).status).toBe(401);
		} finally {
			await ctx.sql`UPDATE projects SET lifecycle_status='active' WHERE id=${p.projectInstanceId}`;
		}
	});
	it("rotates once, commits revocation on replay and isolates other families", async () => {
		const s = await mint(),
			other = await mint();
		expect((await rotate(s, other.refreshToken)).status).toBe(401);
		const res = await rotate(s);
		expect(res.status).toBe(200);
		const next = (await res.json()).data;
		expect(next.expiresAt).toBe(s.expiresAt);
		expect((await read(s)).status).toBe(401);
		expect((await read(next)).status).toBe(200);
		expect((await rotate(s)).status).toBe(401);
		expect((await read(next)).status).toBe(401);
		expect((await rotate(next)).status).toBe(401);
		expect((await read(other)).status).toBe(200);
		for (let i = 0; i < 2; i++)
			expect(
				(await send(`${base}/${other.sessionId}`, fixture.authHeaders(), undefined, "DELETE"))
					.status,
			).toBe(200);
		expect((await read(other)).status).toBe(401);
	});
	it("limits reads across sessions while keeping management on a separate budget", async () => {
		const first = await mint();
		fixture = createIntegrationApp({
			...ctx,
			env: {
				...ctx.env,
				rateLimit: { ...ctx.env.rateLimit, windowMs: 86_400_000, meteringLimit: 1 },
			},
		});
		const second = await mint();
		expect((await read(first)).status).toBe(200);
		const blocked = await read(second, "usage/events");
		expect(blocked.status).toBe(429);
		expect(blocked.headers.get("access-control-allow-origin")).toBe(origin);
		expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
		expect((await rotate(second)).status).toBe(429);
	});
	it("serializes concurrent refreshes, expires and purges families", async () => {
		const s = await mint();
		const responses = await Promise.all([rotate(s), rotate(s)]);
		expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
		for (const response of responses)
			if (response.ok) expect((await read((await response.json()).data)).status).toBe(401);
		const other = await mint();
		await ctx.sql`UPDATE customer_sessions SET access_expires_at=now() WHERE id=${other.sessionId}`;
		expect((await read(other)).status).toBe(401);
		expect((await rotate(other)).status).toBe(200);
		await ctx.sql`UPDATE customer_sessions SET access_expires_at=now(),expires_at=now() WHERE project_id=${p.projectInstanceId}`;
		expect((await rotate(other)).status).toBe(401);
		await ctx.repository.runMeteringMaintenance(100);
		expect(
			await ctx.sql`SELECT 1 FROM customer_session_rotations WHERE project_id=${p.projectInstanceId}`,
		).toHaveLength(0);
	});
});
