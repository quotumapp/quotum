import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	setSystemTime,
} from "bun:test";
import type { SQL } from "bun";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import { stripeCheckoutSessionObject, stripeEvent } from "./helpers/fake-provider-clients";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	type LocalPostgresContext,
} from "./helpers/local-postgres";

const localDescribe = describeLocalPostgres(describe, describe.skip);
let context: LocalPostgresContext;

localDescribe("HTTP edge integration", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});

	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
		// Keep each request burst in one fixed window, even if CI crosses a minute boundary.
		setSystemTime(new Date());
	});

	afterEach(() => setSystemTime());

	afterAll(async () => {
		await context.sql.close();
	});

	it("returns 429 and rate limit headers when verify limit is exceeded", async () => {
		const fixture = createIntegrationApp({
			env: withRateLimit({ verifyLimit: 2 }),
			repository: context.repository,
		});

		expect((await invalidVerify(fixture)).status).toBe(400);
		expect((await invalidVerify(fixture)).status).toBe(400);
		const limited = await invalidVerify(fixture);

		expect(limited.status).toBe(429);
		expect(limited.headers.get("ratelimit-remaining")).toBe("0");
		expect(limited.headers.get("ratelimit-reset")).toEqual(expect.any(String));
		expect(await limited.json()).toEqual({
			success: false,
			error: {
				code: "RATE_LIMITED",
				message: "Too many requests",
				requestId: expect.any(String),
				retryAfter: expect.any(Number),
			},
		});
	});

	it("scopes rate limit buckets per project", async () => {
		const fixture = createIntegrationApp({
			env: withRateLimit({ verifyLimit: 2 }),
			repository: context.repository,
		});

		expect((await invalidVerify(fixture, "acme")).status).toBe(400);
		expect((await invalidVerify(fixture, "acme")).status).toBe(400);
		expect((await invalidVerify(fixture, "acme")).status).toBe(429);

		const globex = await invalidVerify(fixture, "globex");
		expect(globex.status).toBe(400);
		expect(globex.headers.get("ratelimit-remaining")).toBe("1");
	});

	it("limits webhook, verify, and admin route groups independently", async () => {
		const fixture = createIntegrationApp({
			env: withRateLimit({ verifyLimit: 1, webhookLimit: 1, adminLimit: 1 }),
			repository: context.repository,
		});

		expect((await invalidVerify(fixture)).status).toBe(400);
		expect((await invalidAppleWebhook(fixture)).status).toBe(400);
		expect((await adminMetrics(fixture)).status).toBe(200);

		expect((await invalidVerify(fixture)).status).toBe(429);
		expect((await invalidAppleWebhook(fixture)).status).toBe(429);
		expect((await adminMetrics(fixture)).status).toBe(429);

		const nextMinute = new Date();
		nextMinute.setUTCSeconds(60, 0);
		setSystemTime(nextMinute);
		expect((await adminMetrics(fixture)).status).toBe(200);
	});

	it("uses X-Forwarded-For only when trusted for rate limit buckets", async () => {
		const untrusted = createIntegrationApp({
			env: withRateLimit({ verifyLimit: 1, trustProxyHeaders: false }),
			repository: context.repository,
		});

		expect((await invalidVerify(untrusted, "acme", { "x-forwarded-for": "10.0.0.1" })).status).toBe(
			400,
		);
		expect((await invalidVerify(untrusted, "acme", { "x-forwarded-for": "10.0.0.2" })).status).toBe(
			429,
		);

		const trusted = createIntegrationApp({
			env: withRateLimit({ verifyLimit: 1, trustProxyHeaders: true }),
			repository: context.repository,
		});

		expect((await invalidVerify(trusted, "acme", { "x-forwarded-for": "10.0.0.1" })).status).toBe(
			400,
		);
		expect((await invalidVerify(trusted, "acme", { "x-forwarded-for": "10.0.0.2" })).status).toBe(
			400,
		);
	});

	it("handles concurrent multi-project mutations without cross-tenant bleed", async () => {
		const fixture = createIntegrationApp({
			env: withRateLimit({
				verifyLimit: 10,
				webhookLimit: 10,
				adminLimit: 10,
			}),
			repository: context.repository,
			stripeEvent: stripeEvent(
				"checkout.session.completed",
				stripeCheckoutSessionObject({
					id: "cs_http_edge",
					payment_intent: {
						id: "pi_http_edge",
						latest_charge: "ch_http_edge",
						metadata: { billingAccountId: "integration_user" },
					},
				}),
				"evt_http_edge_checkout",
			),
		});
		await createAppleAccountToken(fixture);
		await createGoogleAccountLink(fixture, "globex");

		const [appleVerify, googleVerify, stripeWebhook, globexRead] = await Promise.all([
			verifyAppleSubscription(fixture),
			verifyGoogleConsumable(fixture, "globex"),
			postStripeWebhook(fixture),
			testRequest(fixture.app, "/v1/billing-accounts/integration_user/entitlements", {
				headers: fixture.authHeaders("globex"),
			}),
		]);

		expect(appleVerify.status).toBe(200);
		expect(googleVerify.status).toBe(200);
		expect(stripeWebhook.status).toBe(200);
		expect(globexRead.status).toBe(200);
		await expectProjectCounts(context.sql, {
			acme: {
				customers: 1,
				provider_customers: 2,
				purchases: 2,
				subscriptions: 1,
				entitlements: 1,
				projection_sync_jobs: 2,
			},
			globex: {
				customers: 1,
				provider_customers: 1,
				purchases: 1,
				subscriptions: 0,
				entitlements: 0,
				projection_sync_jobs: 1,
			},
		});

		const acmeEntitlements = await testRequest(
			fixture.app,
			"/v1/billing-accounts/integration_user/entitlements",
			{ headers: fixture.authHeaders("acme") },
		);
		const globexEntitlements = await testRequest(
			fixture.app,
			"/v1/billing-accounts/integration_user/entitlements",
			{ headers: fixture.authHeaders("globex") },
		);
		expect((await acmeEntitlements.json()).data.entitlements).toHaveLength(1);
		expect((await globexEntitlements.json()).data.entitlements).toHaveLength(0);
	});
});

function withRateLimit(
	overrides: Partial<LocalPostgresContext["env"]["rateLimit"]>,
): LocalPostgresContext["env"] {
	return {
		...context.env,
		rateLimit: {
			windowMs: 60_000,
			verifyLimit: 2,
			webhookLimit: 2,
			adminLimit: 1,
			meteringLimit: 2,
			trustProxyHeaders: false,
			...overrides,
		},
	};
}

async function invalidVerify(
	fixture: ReturnType<typeof createIntegrationApp>,
	projectKey: "acme" | "globex" = "acme",
	headers: HeadersInit = {},
): Promise<Response> {
	return await testRequest(fixture.app, "/v1/purchases/verify", {
		method: "POST",
		headers: {
			...fixture.authHeaders(projectKey),
			...headers,
			"content-type": "application/json",
		},
		body: JSON.stringify({ provider: "apple" }),
	});
}

async function invalidAppleWebhook(
	fixture: ReturnType<typeof createIntegrationApp>,
): Promise<Response> {
	return await testRequest(fixture.app, "/v1/projects/acme/webhooks/apple", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({}),
	});
}

async function adminMetrics(fixture: ReturnType<typeof createIntegrationApp>): Promise<Response> {
	return await testRequest(fixture.app, "/v1/admin/metrics", {
		headers: {
			...fixture.authHeaders("acme"),
			"x-billing-operator-key": "billing-integration-operator-key",
		},
	});
}

async function createAppleAccountToken(
	fixture: ReturnType<typeof createIntegrationApp>,
): Promise<void> {
	const response = await testRequest(
		fixture.app,
		"/v1/billing-accounts/integration_user/providers/apple/account-token",
		{ headers: fixture.authHeaders("acme") },
	);
	const body = await response.json();
	expect(response.status).toBe(200);
	fixture.apple.setAppAccountToken(body.data.appAccountToken);
}

async function createGoogleAccountLink(
	fixture: ReturnType<typeof createIntegrationApp>,
	projectKey: "globex",
): Promise<void> {
	const response = await testRequest(
		fixture.app,
		"/v1/billing-accounts/integration_user/providers/google/account-link",
		{ headers: fixture.authHeaders(projectKey) },
	);
	expect(response.status).toBe(200);
}

async function verifyAppleSubscription(
	fixture: ReturnType<typeof createIntegrationApp>,
): Promise<Response> {
	return await testRequest(fixture.app, "/v1/purchases/verify", {
		method: "POST",
		headers: {
			...fixture.authHeaders("acme"),
			"content-type": "application/json",
		},
		body: JSON.stringify({
			provider: "apple",
			billingAccountId: "integration_user",
			transactionId: "200000000000001",
		}),
	});
}

async function verifyGoogleConsumable(
	fixture: ReturnType<typeof createIntegrationApp>,
	projectKey: "globex",
): Promise<Response> {
	return await testRequest(fixture.app, "/v1/purchases/verify", {
		method: "POST",
		headers: {
			...fixture.authHeaders(projectKey),
			"content-type": "application/json",
		},
		body: JSON.stringify({
			provider: "google",
			billingAccountId: "integration_user",
			purchaseKind: "consumable",
			purchaseToken: "globex_http_edge_purchase",
			productId: "echo_credits_10",
		}),
	});
}

async function postStripeWebhook(
	fixture: ReturnType<typeof createIntegrationApp>,
): Promise<Response> {
	return await testRequest(fixture.app, "/v1/projects/acme/webhooks/stripe", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"stripe-signature": "sig_test",
		},
		body: JSON.stringify({
			id: "evt_http_edge_checkout",
			type: "checkout.session.completed",
			data: { object: {} },
		}),
	});
}

async function expectProjectCounts(
	sql: SQL,
	expected: Record<
		"acme" | "globex",
		{
			customers: number;
			provider_customers: number;
			purchases: number;
			subscriptions: number;
			entitlements: number;
			projection_sync_jobs: number;
		}
	>,
): Promise<void> {
	for (const [projectKey, counts] of Object.entries(expected)) {
		const rows = await sql<{ table_name: string; count: string }[]>`
			SELECT 'customers' AS table_name, count(*)::text AS count
			FROM customers
			JOIN projects ON projects.id = customers.project_id
			WHERE projects.key = ${projectKey}
			UNION ALL
			SELECT 'provider_customers' AS table_name, count(*)::text AS count
			FROM provider_customers
			JOIN projects ON projects.id = provider_customers.project_id
			WHERE projects.key = ${projectKey}
			UNION ALL
			SELECT 'purchases' AS table_name, count(*)::text AS count
			FROM purchases
			JOIN projects ON projects.id = purchases.project_id
			WHERE projects.key = ${projectKey}
			UNION ALL
			SELECT 'subscriptions' AS table_name, count(*)::text AS count
			FROM subscriptions
			JOIN projects ON projects.id = subscriptions.project_id
			WHERE projects.key = ${projectKey}
			UNION ALL
			SELECT 'entitlements' AS table_name, count(*)::text AS count
			FROM entitlements
			JOIN projects ON projects.id = entitlements.project_id
			WHERE projects.key = ${projectKey}
			UNION ALL
			SELECT 'projection_sync_jobs' AS table_name, count(*)::text AS count
			FROM projection_sync_jobs
			JOIN projects ON projects.id = projection_sync_jobs.project_id
			WHERE projects.key = ${projectKey}
		`;
		expect(Object.fromEntries(rows.map((row) => [row.table_name, Number(row.count)]))).toEqual(
			counts,
		);
	}
}
