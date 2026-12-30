import { describe, expect, it, setSystemTime } from "bun:test";
import type { OpenAPIObject } from "openapi3-ts/oas31";
import { createApp as createBillingApp } from "../../src/app";
import { EntitlementService } from "../../src/billing/entitlements";
import { generateOpenApi } from "../../src/composition/openapi";
import { BillingAdminOperations } from "../../src/operations/admin";
import type { FixtureBillingEnv as BillingEnv } from "../../src/testing/connection-fixtures";
import { fixtureConnections } from "../../src/testing/connection-fixtures";
import { testRequest, withOpenApiAssertions } from "../helpers/openapi";
import { projectContextResolver, projectInstanceContext } from "../helpers/project-context";

const METHODS = ["get", "post", "put", "delete", "patch"] as const;

/** Operations that declare the operator key, straight from the generated contract document. */
function operatorKeyRoutes(document: OpenAPIObject) {
	return Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
		METHODS.flatMap((method) => {
			const operation = (
				item as Record<string, { security?: Record<string, string[]>[] } | undefined>
			)?.[method];
			return operation?.security?.some((scheme) => "operatorKey" in scheme)
				? [{ path, method }]
				: [];
		}),
	);
}

const env: BillingEnv = {
	postgresUri: "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
	postgresPreparedStatements: true,
	authMode: "api_key",
	operatorApiKey: "operator-secret-key",
	trustGatewayProjectHeader: false,
	connectionFixtures: [
		{
			projectInstanceKey: "acme",
			projectionUrl: "https://acme.example.com",
			projectionSecret: "acme-projection-secret",
		},
	],
	runtimeEnvironment: "development",
	workerId: "worker-a",
	workerPollIntervalMs: 5000,
	projectionSyncMaxAttempts: 10,
	storeEventReplayMaxAttempts: 10,
	storeEventReplayPollIntervalMs: 5000,
	subscriptionReconciliationMaxAttempts: 10,
	subscriptionReconciliationPollIntervalMs: 60000,
	providerReconciliationStaleAfterMs: 21600000,
	meteringMaintenancePollIntervalMs: 60000,
	rateLimit: {
		windowMs: 60000,
		verifyLimit: 120,
		webhookLimit: 600,
		adminLimit: 60,
		meteringLimit: 6000,
		trustProxyHeaders: false,
	},
	sentry: {
		dsn: null,
		environment: "test",
		release: null,
		enableLogs: true,
		tracesSampleRate: 0.01,
		logLevel: "warn",
		captureExpectedErrors: false,
	},
};

const invalidOperatorKey = {
	success: false,
	error: {
		code: "BILLING_OPERATOR_KEY_INVALID",
		message: "Invalid billing operator key",
		requestId: expect.any(String),
	},
};

function operatorTestApp(appEnv: BillingEnv = env) {
	return createBillingApp({
		env: appEnv,
		connections: fixtureConnections(env.connectionFixtures),
		projectContextResolver: projectContextResolver({
			contexts: [projectInstanceContext("acme")],
			credentials: { secret: "acme" },
		}),
		entitlementService: new EntitlementService({
			getEntitlementSnapshot() {
				throw new Error("unused");
			},
		}),
		adminOperations: new BillingAdminOperations({
			replayWorker: {
				runOne() {
					throw new Error("unused");
				},
			},
			reconciliationWorker: {
				runOnce() {
					throw new Error("unused");
				},
			},
		}),
	});
}

function requestHeaders(verb: string, operatorKey?: string): Record<string, string> {
	const headers: Record<string, string> = { authorization: "Bearer secret" };
	if (operatorKey !== undefined) {
		headers["x-billing-operator-key"] = operatorKey;
	}
	if (verb !== "GET") {
		headers["content-type"] = "application/json";
		headers["x-billing-actor"] = "operator-test";
		headers["idempotency-key"] = "operator-auth";
	}
	return headers;
}

describe("operator-key contracts", () => {
	it("returns 403 without a challenge for missing, wrong, and same-length wrong operator keys", async () => {
		const routes = operatorKeyRoutes(await generateOpenApi("0.0.0-test"));
		expect(routes.length).toBeGreaterThan(0);
		const app = withOpenApiAssertions(operatorTestApp());
		for (const { path, method } of routes) {
			const requestPath = fillPath(path);
			const verb = method.toUpperCase();
			for (const operatorKey of [undefined, "wrong-operator-key", "operator-secret-kez"]) {
				const response = await testRequest(app, requestPath, {
					method: verb,
					headers: requestHeaders(verb, operatorKey),
					body: verb === "GET" ? undefined : "{}",
				});
				expect(response.status, `${verb} ${requestPath}`).toBe(403);
				// The project credential passed, so a Bearer challenge would point at the wrong header.
				expect(response.headers.get("www-authenticate"), `${verb} ${requestPath}`).toBeNull();
				expect(await response.json()).toEqual(invalidOperatorKey);
			}
		}
	});

	it("counts wrong operator keys against the admin rate limit on every operator route", async () => {
		const routes = operatorKeyRoutes(await generateOpenApi("0.0.0-test"));
		expect(routes.length).toBeGreaterThan(0);
		const limitedEnv = { ...env, rateLimit: { ...env.rateLimit, adminLimit: 1 } };
		// The limiter counts in fixed windows aligned to the wall clock, so a pair of requests that
		// straddles a window boundary sees a renewed budget and the second one is not limited. Hold
		// the clock five seconds into a window while the routes run.
		const windowMs = env.rateLimit.windowMs;
		setSystemTime(Math.floor(Date.UTC(2026, 0, 1) / windowMs) * windowMs + 5_000);
		try {
			for (const { path, method } of routes) {
				// The limiter keys on the route pattern, so each route gets a fresh app and budget.
				const app = withOpenApiAssertions(operatorTestApp(limitedEnv));
				const requestPath = fillPath(path);
				const verb = method.toUpperCase();
				const send = () =>
					testRequest(app, requestPath, {
						method: verb,
						headers: requestHeaders(verb, "wrong-operator-key"),
						body: verb === "GET" ? undefined : "{}",
					});
				expect((await send()).status, `${verb} ${requestPath}`).toBe(403);
				const limited = await send();
				expect(limited.status, `${verb} ${requestPath}`).toBe(429);
				expect(await limited.json()).toEqual({
					success: false,
					error: {
						code: "RATE_LIMITED",
						message: "Too many requests",
						requestId: expect.any(String),
						retryAfter: expect.any(Number),
					},
				});
			}
		} finally {
			setSystemTime();
		}
	});

	it("documents the operator key on exactly the routes the runtime guards", async () => {
		const document = await generateOpenApi("0.0.0-test");
		const documented = new Set(
			operatorKeyRoutes(document).map(({ path, method }) => `${method.toUpperCase()} ${path}`),
		);
		expect(documented.size).toBeGreaterThan(0);
		// Nothing below reaches Postgres: operator routes answer before their handler, and the closed
		// port makes any handler that does run fail at once instead of touching a local database.
		const app = operatorTestApp({
			...env,
			postgresUri: "postgresql://postgres:postgres@127.0.0.1:1/unused",
			rateLimit: {
				...env.rateLimit,
				verifyLimit: 100_000,
				webhookLimit: 100_000,
				adminLimit: 100_000,
				meteringLimit: 100_000,
			},
		});
		const guarded = new Set<string>();
		let probed = 0;
		for (const route of app.routes) {
			// Provider webhooks authenticate with a signature, not a project credential.
			if (!route.path.startsWith("/v1/") || route.path.includes("/webhooks/")) continue;
			probed += 1;
			const verb = route.method.toUpperCase();
			const response = await app.handle(
				new Request(`http://localhost${fillRoutePath(route.path)}`, {
					method: verb,
					headers: requestHeaders(verb),
					body: verb === "GET" ? undefined : "{}",
				}),
			);
			const text = await response.text();
			if (response.status === 403 && text.includes(invalidOperatorKey.error.code))
				guarded.add(`${verb} ${route.path.replace(/:([A-Za-z][A-Za-z0-9]*)/g, "{$1}")}`);
		}

		// A route the runtime guards but the contract omits sends generated clients without the key.
		expect(probed).toBeGreaterThan(80);
		expect([...guarded].sort()).toEqual([...documented].sort());
	});

	it("never reaches an operator handler through path variants the guard does not see", async () => {
		const routes = operatorKeyRoutes(await generateOpenApi("0.0.0-test"));
		const app = operatorTestApp();
		for (const { path, method } of routes) {
			const verb = method.toUpperCase();
			const requestPath = fillPath(path);
			const variants = [
				// Elysia matches `/x/` as `/x` unless strictPath is set, so strict routing leaves it unmatched.
				{ url: `http://localhost${requestPath}/`, status: 404 },
				// Elysia skips the first 11 URL characters when it looks for the path, so the extra
				// segment makes the router see the real `/v1/...` path and run the operator guard.
				{ url: `http://a/xx${requestPath}`, status: 403 },
				// With one segment, the shifted path does not match a route.
				{ url: `http://a/x${requestPath}`, status: 404 },
			];
			for (const variant of variants) {
				const response = await app.handle(
					new Request(variant.url, {
						method: verb,
						headers: requestHeaders(verb),
						body: verb === "GET" ? undefined : "{}",
					}),
				);
				expect(response.status, `${verb} ${variant.url}`).toBe(variant.status);
			}
		}
	});
});

function fillPath(path: string): string {
	return path.replace(/\{[A-Za-z][A-Za-z0-9]*\}/g, "00000000-0000-4000-8000-000000000001");
}

/** A registered route pattern (`:param` placeholders) with every parameter filled in. */
function fillRoutePath(path: string): string {
	return path.replace(/:[A-Za-z][A-Za-z0-9]*/g, "00000000-0000-4000-8000-000000000001");
}
