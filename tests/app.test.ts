import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type {
	AdminBillingReader,
	AdminCatalogProduct,
	AdminCatalogStoreProduct,
	AdminCustomerDetail,
	AdminCustomerSearchResult,
	AdminProjectionJob,
	AdminPurchase,
	AdminStoreEvent,
	AdminSubscription,
} from "../src/admin/types";
import { createApp as createBillingApp } from "../src/app";
import type { AppDependencies } from "../src/app/types";
import { sha256Hex } from "../src/billing/decimal";
import { EntitlementService } from "../src/billing/entitlements";
import { BillingError, InternalBillingError } from "../src/billing/errors";
import { type BillingLogger, createPinoBillingLogger } from "../src/observability/logger";
import { type BillingMetrics, createInMemoryBillingMetrics } from "../src/observability/metrics";
import { BillingAdminOperations } from "../src/operations/admin";
import { AppleStoreKitClient, buildAppleStoreKitConfig } from "../src/providers/apple/client";
import { AppleStoreKitService } from "../src/providers/apple/service";
import { verifyGooglePubSubAuthorization } from "../src/providers/google/pubsub";
import { createProviderRegistry } from "../src/providers/registry";
import type { FixtureBillingEnv as BillingEnv } from "../src/testing/connection-fixtures";
import { fixtureConnections } from "../src/testing/connection-fixtures";
import { storedCommercialPreview } from "./helpers/commercial-preview";
import {
	databaseFailure,
	diagnosticParameters,
	diagnosticQuery,
} from "./helpers/database-diagnostic";
import { testRequest, withOpenApiAssertions } from "./helpers/openapi";
import { projectContextResolver, projectInstanceContext } from "./helpers/project-context";

const env: BillingEnv = {
	postgresUri: "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
	postgresPreparedStatements: true,
	authMode: "api_key",
	operatorApiKey: "operator-secret-key",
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
	trustGatewayProjectHeader: false,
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
const validStoreEventId = "123e4567-e89b-12d3-a456-426614174000";
const validCustomerId = "123e4567-e89b-12d3-a456-426614174001";
const validProjectionJobId = "123e4567-e89b-12d3-a456-426614174002";
const validProductId = "123e4567-e89b-12d3-a456-426614174003";
const validStoreProductId = "123e4567-e89b-12d3-a456-426614174004";
const validPurchaseId = "123e4567-e89b-12d3-a456-426614174005";
const validSubscriptionId = "123e4567-e89b-12d3-a456-426614174006";
const adminCreatedAt = "2026-05-31T00:00:00.000Z";

function withRateLimit(rateLimit: Partial<BillingEnv["rateLimit"]>): BillingEnv {
	return {
		...env,
		rateLimit: {
			...env.rateLimit,
			...rateLimit,
		},
	};
}

function withAuthMode(authMode: BillingEnv["authMode"]): BillingEnv {
	return {
		...env,
		authMode,
		trustGatewayProjectHeader: authMode === "gateway",
	};
}

function withProjects(connectionFixtures: BillingEnv["connectionFixtures"]): BillingEnv {
	return {
		...env,
		connectionFixtures,
	};
}

function createApp(dependencies: Omit<AppDependencies, "env"> & { env: BillingEnv }) {
	const contexts = dependencies.env.connectionFixtures.map((project) =>
		projectInstanceContext(project.projectInstanceKey),
	);
	return withOpenApiAssertions(
		createBillingApp({
			...dependencies,
			connections: fixtureConnections(dependencies.env.connectionFixtures),
			projectContextResolver:
				dependencies.projectContextResolver ??
				projectContextResolver({
					contexts,
					credentials: {
						secret: "acme",
						"acme-service-key-123456": "acme",
						"globex-service-key-123456": "globex",
						"inactive-project-key-123456": "inactive",
					},
				}),
		}),
	);
}

function createRecordingLogger() {
	const errors: Array<{ message: string; error: unknown; context?: Record<string, unknown> }> = [];
	const infos: Array<{ message: string; context?: Record<string, unknown> }> = [];
	const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
	const logger: BillingLogger = {
		info(message, context) {
			infos.push({ message, context });
		},
		warn(message, context) {
			warnings.push({ message, context });
		},
		error(message, error, context) {
			errors.push({ message, error, context });
		},
	};

	return { logger, errors, infos, warnings };
}

function createThrowingLogger(): BillingLogger {
	return {
		info() {
			throw new Error("logger info failed");
		},
		warn() {
			throw new Error("logger warn failed");
		},
		error() {
			throw new Error("logger error failed");
		},
	};
}

function createThrowingMetrics(): BillingMetrics {
	return {
		increment() {
			throw new Error("metrics increment failed");
		},
		renderPrometheus() {
			throw new Error("metrics render failed");
		},
	};
}

function createAdminCustomerDetail(
	overrides: Partial<AdminCustomerDetail["customer"]> = {},
): AdminCustomerDetail {
	const customer = {
		id: validCustomerId,
		projectKey: "acme",
		billingAccountId: "user_1",
		email: null,
		metadata: {},
		createdAt: adminCreatedAt,
		updatedAt: adminCreatedAt,
		...overrides,
	};

	return {
		customer,
		entitlementSnapshot: {
			billingAccountId: customer.billingAccountId,
			entitlements: [],
			generatedAt: adminCreatedAt,
		},
		providerCustomers: [],
		activeSubscriptions: [],
		recentPurchases: [],
		recentStoreEvents: [],
		recentProjectionJobs: [],
	};
}

function createAdminPurchase(overrides: Partial<AdminPurchase> = {}): AdminPurchase {
	return {
		id: validPurchaseId,
		customerId: validCustomerId,
		billingAccountId: "user_1",
		provider: "stripe",
		channel: "web",
		purchaseKind: "subscription",
		status: "completed",
		transactionId: "txn_1",
		originalTransactionId: null,
		productKey: "pro_monthly",
		entitlementKey: "pro",
		externalProductId: "prod_1",
		externalPriceId: "price_1",
		purchasedAt: adminCreatedAt,
		invalidatedAt: null,
		invalidationReason: null,
		createdAt: adminCreatedAt,
		...overrides,
	};
}

function createAdminSubscription(overrides: Partial<AdminSubscription> = {}): AdminSubscription {
	return {
		id: validSubscriptionId,
		customerId: validCustomerId,
		billingAccountId: "user_1",
		provider: "stripe",
		channel: "web",
		status: "active",
		externalSubscriptionId: "sub_1",
		externalProductId: "prod_1",
		externalPriceId: "price_1",
		productKey: "pro_monthly",
		entitlementKey: "pro",
		startsAt: adminCreatedAt,
		expiresAt: null,
		autoRenew: true,
		latestTransactionId: "txn_1",
		providerReconciliationAttempts: 0,
		providerReconciliationError: null,
		providerReconciliationNextAttemptAt: null,
		providerReconciledAt: null,
		needsAttention: false,
		createdAt: adminCreatedAt,
		updatedAt: adminCreatedAt,
		...overrides,
	};
}

function createAdminStoreEvent(overrides: Partial<AdminStoreEvent> = {}): AdminStoreEvent {
	return {
		id: validStoreEventId,
		provider: "stripe",
		channel: "web",
		externalEventId: "evt_1",
		eventType: "checkout.session.completed",
		customerId: validCustomerId,
		billingAccountId: "user_1",
		storeProductId: validStoreProductId,
		transactionId: "txn_1",
		purchaseKind: "subscription",
		processingStatus: "processed",
		processingError: null,
		attempts: 1,
		nextAttemptAt: null,
		processedAt: adminCreatedAt,
		createdAt: adminCreatedAt,
		updatedAt: adminCreatedAt,
		...overrides,
	};
}

function createAdminProjectionJob(overrides: Partial<AdminProjectionJob> = {}): AdminProjectionJob {
	return {
		id: validProjectionJobId,
		customerId: validCustomerId,
		billingAccountId: "user_1",
		idempotencyKey: "projection:user_1",
		reason: "purchase_verified",
		status: "pending",
		attempts: 0,
		lastError: null,
		nextAttemptAt: null,
		lockedAt: null,
		lockedBy: null,
		payload: {
			billingAccountId: "user_1",
			generatedAt: adminCreatedAt,
			balances: [],
			entitlements: {
				billingAccountId: "user_1",
				entitlements: [],
				generatedAt: adminCreatedAt,
			},
			reason: "purchase_verified",
		},
		createdAt: adminCreatedAt,
		updatedAt: adminCreatedAt,
		...overrides,
	};
}

function createAdminCatalogProduct(
	overrides: Partial<AdminCatalogProduct> = {},
): AdminCatalogProduct {
	return {
		id: validProductId,
		key: "pro_monthly",
		entitlementKey: "pro",
		creditAmount: 0,
		name: "Pro Monthly",
		description: null,
		type: "subscription",
		active: true,
		metadata: {},
		createdAt: adminCreatedAt,
		updatedAt: adminCreatedAt,
		...overrides,
	};
}

function createAdminCatalogStoreProduct(
	overrides: Partial<AdminCatalogStoreProduct> = {},
): AdminCatalogStoreProduct {
	return {
		id: validStoreProductId,
		productId: validProductId,
		productKey: "pro_monthly",
		provider: "stripe",
		channel: "web",
		externalProductId: "prod_1",
		externalPriceId: "price_1",
		billingPeriod: "month",
		billingPeriodCount: 1,
		currency: "usd",
		priceAmount: 999,
		active: true,
		metadata: {},
		createdAt: adminCreatedAt,
		updatedAt: adminCreatedAt,
		...overrides,
	};
}

function createFakeAdminBillingReader(
	calls: Array<{ method: string; input: unknown }>,
): AdminBillingReader {
	const listResult = <T>(item: T) => Promise.resolve({ items: [item], nextCursor: "next_1" });

	return {
		getCustomerByBillingAccountId(_project, billingAccountId) {
			calls.push({ method: "getCustomerByBillingAccountId", input: billingAccountId });
			return Promise.resolve(createAdminCustomerDetail({ billingAccountId }));
		},
		getCustomerById(_project, customerId) {
			calls.push({ method: "getCustomerById", input: customerId });
			return Promise.resolve(createAdminCustomerDetail({ id: customerId }));
		},
		searchCustomers(_project, input) {
			calls.push({ method: "searchCustomers", input });
			const result: AdminCustomerSearchResult = {
				customer: createAdminCustomerDetail().customer,
				matchType: "billing_account_id",
				matchedValue: input.query,
			};
			return listResult(result);
		},
		listPurchases(_project, input) {
			calls.push({ method: "listPurchases", input });
			return listResult(createAdminPurchase({ customerId: input.customerId ?? validCustomerId }));
		},
		listSubscriptions(_project, input) {
			calls.push({ method: "listSubscriptions", input });
			return listResult(
				createAdminSubscription({ customerId: input.customerId ?? validCustomerId }),
			);
		},
		listStoreEvents(_project, input) {
			calls.push({ method: "listStoreEvents", input });
			return listResult(createAdminStoreEvent({ customerId: input.customerId ?? validCustomerId }));
		},
		getStoreEvent(_project, input) {
			calls.push({ method: "getStoreEvent", input });
			const event = createAdminStoreEvent({ id: input.eventId });
			return Promise.resolve(
				input.includeRawPayload ? { ...event, rawPayload: { source: "raw" } } : event,
			);
		},
		listProjectionJobs(_project, input) {
			calls.push({ method: "listProjectionJobs", input });
			return listResult(
				createAdminProjectionJob({ customerId: input.customerId ?? validCustomerId }),
			);
		},
		listCatalogProducts(_project, input) {
			calls.push({ method: "listCatalogProducts", input });
			return listResult(createAdminCatalogProduct());
		},
		listCatalogStoreProducts(_project, input) {
			calls.push({ method: "listCatalogStoreProducts", input });
			return listResult(createAdminCatalogStoreProduct());
		},
		getStatsSummary(_project, input) {
			calls.push({ method: "getStatsSummary", input });
			return Promise.resolve({
				storeEvents: { pending: 0, processing: 0, processed: 0, skipped: 0, failed: 0 },
				projectionJobs: { pending: 0, processing: 0, succeeded: 0, failed: 0 },
				subscriptions: { active: 0, gracePeriod: 0, needsAttention: 0 },
				providers: {},
				recentStoreEvents: [],
			});
		},
	};
}

describe("billing app", () => {
	const appleStoreKitService = {
		getOrCreateAppAccountToken(billingAccountId: string) {
			return Promise.resolve(`token-for-${billingAccountId}`);
		},
		verifyPurchase(input: { billingAccountId: string; transactionId: string }) {
			return Promise.resolve({
				billingAccountId: input.billingAccountId,
				generatedAt: "2026-05-31T00:00:00.000Z",
				entitlements: [],
			});
		},
		handleNotification() {
			return Promise.resolve({
				status: "processed" as const,
				entitlements: {
					billingAccountId: "user_1",
					generatedAt: "2026-05-31T00:00:00.000Z",
					entitlements: [],
				},
			});
		},
	};
	const googlePlayBillingService = {
		getAccountLink(billingAccountId: string) {
			return Promise.resolve({ obfuscatedAccountId: `gpa-for-${billingAccountId}` });
		},
		verifyPurchase(input: { billingAccountId: string }) {
			return Promise.resolve({
				billingAccountId: input.billingAccountId,
				generatedAt: "2026-05-31T00:00:00.000Z",
				entitlements: [],
			});
		},
		handleRtdn() {
			return Promise.resolve({
				processed: true,
				eventType: "SUBSCRIPTION_PURCHASED",
				messageId: "message_1",
				entitlements: {
					billingAccountId: "user_1",
					generatedAt: "2026-05-31T00:00:00.000Z",
					entitlements: [],
				},
			});
		},
	};
	const stripeBillingService = {
		getCatalog() {
			return Promise.resolve({
				schemaVersion: 1 as const,
				plans: [],
				oneTimePurchases: [
					{
						key: "credits_100",
						name: "Credits 100",
						kind: "topup" as const,
						currency: "USD",
						amountMinor: 499,
						credits: 100,
					},
				],
			});
		},
		getBillingAccount(billingAccountId: string) {
			return Promise.resolve({
				schemaVersion: 1 as const,
				customerExists: billingAccountId === "user_1",
				subscriptions: [],
				recentInvoices: [],
			});
		},
		previewCommercialAction(input: { billingAccountId: string; intent: { kind: string } }) {
			return Promise.resolve({
				schemaVersion: 1 as const,
				previewToken: "11111111-1111-4111-8111-111111111111",
				intentHash: "a".repeat(64),
				stateFingerprint: "b".repeat(64),
				expiresAt: "2026-08-28T12:15:00.000Z",
				billingAccountId: input.billingAccountId,
				action: input.intent.kind as "checkout_product",
				provider: "stripe" as const,
				lineItems: [],
				estimatedTotalMinor: 499,
				subtotalMinor: 499,
				discountTotalMinor: 0,
				currency: "USD",
				amountStatus: "exact" as const,
				promotionCodeEntry: "none" as const,
				promotion: null,
				nextCycle: null,
				cancellation: null,
				refund: null,
				paymentSetup: null,
				carryOver: null,
				effectiveMode: null,
				effectiveAt: null,
				prorationBehavior: null,
				changeKind: null,
				fromPlanVersionId: null,
				toPlanVersionId: null,
				targetId: "store-product-1",
				warnings: [],
			});
		},
		executeCommercialAction() {
			return Promise.resolve({
				kind: "checkout" as const,
				sessionId: "cs_previewed",
				url: "https://checkout.stripe.com/c/pay/cs_previewed",
				duplicate: false,
			});
		},
		createCheckoutSession(input: {
			billingAccountId: string;
			productKey: string;
			email?: string | null;
		}) {
			return Promise.resolve({
				sessionId: `cs_for_${input.billingAccountId}_${input.productKey}`,
				url: "https://checkout.stripe.com/c/pay/cs_test_123",
			});
		},
		createPortalSession(input: { billingAccountId: string }) {
			return Promise.resolve({
				url: `https://billing.stripe.com/session/bps_for_${input.billingAccountId}`,
			});
		},
		getCheckoutSessionStatus(input: { billingAccountId: string; sessionId: string }) {
			return Promise.resolve({
				sessionId: input.sessionId,
				status: "complete",
				paymentStatus: "paid",
				customerEmail: null,
				productKey: null,
			});
		},
		handleWebhook() {
			return Promise.resolve({
				status: "processed" as const,
				eventType: "checkout.session.completed",
				entitlements: {
					billingAccountId: "user_1",
					generatedAt: "2026-05-31T00:00:00.000Z",
					entitlements: [],
				},
			});
		},
	};

	it("exposes public health", async () => {
		const app = createApp({ env });
		const response = await testRequest(app, "/health");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "ok" });
	});

	it("sets request ids on responses and preserves caller supplied ids", async () => {
		const app = createApp({ env });

		const generated = await testRequest(app, "/health");
		const generatedRequestId = generated.headers.get("x-request-id");
		const forwarded = await testRequest(app, "/health", {
			headers: { "x-request-id": "caller-request-1" },
		});

		expect(generatedRequestId).toBeString();
		expect(generatedRequestId).not.toBe("");
		expect(forwarded.headers.get("x-request-id")).toBe("caller-request-1");
	});

	it("classifies unexpected request errors with request ids and HTTP error metrics", async () => {
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const app = createApp({
			env,
			metrics,
			logger,
			entitlementService: {
				getSnapshot() {
					throw new InternalBillingError("Entitlement read failed");
				},
			} as unknown as EntitlementService,
		});

		const response = await testRequest(app, "/v1/billing-accounts/user_1/entitlements", {
			headers: {
				authorization: "Bearer secret",
				"x-request-id": "request-123",
			},
		});

		expect(response.status).toBe(500);
		expect(response.headers.get("x-request-id")).toBe("request-123");
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "INTERNAL_ERROR",
				message: "Billing request failed",
				requestId: expect.any(String),
			},
		});
		expect(metrics.renderPrometheus()).toContain(
			'billing_http_errors_total{classification="internal",code="INTERNAL_ERROR",route_group="customer",status="500"} 1',
		);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toBe("Billing request failed");
		expect(errors[0]?.context).toEqual({
			classification: "internal",
			code: "INTERNAL_ERROR",
			method: "GET",
			path: "/v1/billing-accounts/user_1/entitlements",
			requestId: "request-123",
			routeGroup: "customer",
			status: "500",
		});
	});

	it("logs a database-backed HTTP failure safely without changing its response or metrics", async () => {
		const lines: string[] = [];
		const error = databaseFailure();
		const metrics = createInMemoryBillingMetrics();
		const app = createApp({
			env,
			metrics,
			logger: createPinoBillingLogger({ destination: { write: (line) => lines.push(line) } }),
			entitlementService: {
				getSnapshot() {
					throw error;
				},
			} as unknown as EntitlementService,
		});
		const response = await testRequest(app, "/v1/billing-accounts/private-customer/entitlements", {
			headers: { authorization: "Bearer secret", "x-request-id": "diagnostic-request" },
		});
		expect(response.status).toBe(500);
		expect(response.headers.get("x-request-id")).toBe("diagnostic-request");
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "INTERNAL_ERROR",
				message: "Billing request failed",
				requestId: "diagnostic-request",
			},
		});
		expect(metrics.renderPrometheus()).toContain(
			'billing_http_errors_total{classification="internal",code="INTERNAL_ERROR",route_group="customer",status="500"} 1',
		);
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] ?? "")).toMatchObject({
			msg: "Billing request failed",
			context: { requestId: "diagnostic-request", path: "/v1/billing-accounts/:id/entitlements" },
			err: { type: "DatabaseError", sqlState: "40P01" },
		});
		for (const marker of [diagnosticQuery, ...diagnosticParameters, "private-customer"])
			expect(lines.join("")).not.toContain(marker);
	});

	it("splits liveness and readiness checks", async () => {
		const unavailable = createApp({
			env,
			readinessCheck: async () => false,
		});
		const available = createApp({
			env,
			readinessCheck: async () => true,
		});

		const livez = await testRequest(unavailable, "/livez");
		const notReady = await testRequest(unavailable, "/ready");
		const ready = await testRequest(available, "/ready");

		expect(livez.status).toBe(200);
		expect(await livez.json()).toEqual({ status: "ok" });
		expect(notReady.status).toBe(503);
		expect(await notReady.json()).toEqual({ status: "unavailable" });
		expect(ready.status).toBe(200);
		expect(await ready.json()).toEqual({ status: "ok" });
	});

	it("protects entitlement reads with API key auth", async () => {
		const app = createApp({ env });
		const response = await testRequest(app, "/v1/billing-accounts/user_1/entitlements");
		expect(response.status).toBe(401);
	});

	it("rate limits unknown credentials before another database-backed resolution", async () => {
		let credentialResolutionCalls = 0;
		const app = createApp({
			env: withRateLimit({
				verifyLimit: 1,
				adminLimit: 1,
				meteringLimit: 1,
				trustProxyHeaders: true,
			}),
			projectContextResolver: {
				async resolveCredential() {
					credentialResolutionCalls += 1;
					return { kind: "not_found" as const };
				},
				async resolveInstanceKey() {
					throw new Error("Gateway resolution should not be called in API-key mode");
				},
				async resolveInstanceId() {
					throw new Error("Worker resolution should not be called by HTTP authentication");
				},
			},
		});
		const unknownCredential = (suffix: number) => `sqpk_${String(suffix).padStart(43, "A")}`;
		const request = (suffix: number, ip: string) =>
			testRequest(app, "/v1/catalog", {
				headers: {
					authorization: `Bearer ${unknownCredential(suffix)}`,
					"cf-connecting-ip": ip,
				},
			});

		for (let suffix = 1; suffix <= 3; suffix += 1) {
			const response = await request(suffix, "203.0.113.50");
			expect(response.status).toBe(401);
			expect(response.headers.get("ratelimit-remaining")).toBeNull();
		}
		const limited = await request(4, "203.0.113.50");
		const otherIp = await request(5, "203.0.113.51");

		expect(limited.status).toBe(429);
		expect(limited.headers.get("ratelimit-remaining")).toBe("0");
		expect(await limited.json()).toEqual({
			success: false,
			error: {
				code: "RATE_LIMITED",
				message: "Too many requests",
				requestId: expect.any(String),
				retryAfter: expect.any(Number),
			},
		});
		expect(otherIp.status).toBe(401);
		expect(credentialResolutionCalls).toBe(4);
	});

	it("rate limits unknown gateway projects before another database-backed resolution", async () => {
		let projectResolutionCalls = 0;
		const gatewayEnv = withAuthMode("gateway");
		const app = createApp({
			env: {
				...gatewayEnv,
				rateLimit: {
					...gatewayEnv.rateLimit,
					verifyLimit: 1,
					adminLimit: 1,
					meteringLimit: 1,
					trustProxyHeaders: true,
				},
			},
			projectContextResolver: {
				async resolveCredential() {
					throw new Error("Credential resolution should not be called in gateway mode");
				},
				async resolveInstanceKey() {
					projectResolutionCalls += 1;
					return { kind: "not_found" as const };
				},
				async resolveInstanceId() {
					throw new Error("Worker resolution should not be called by HTTP authentication");
				},
			},
		});
		const request = (suffix: number, ip: string) =>
			testRequest(app, "/v1/catalog", {
				headers: {
					"x-billing-project-key": `unknown-${suffix}`,
					"x-billing-credential-access": "full",
					"cf-connecting-ip": ip,
				},
			});

		for (let suffix = 1; suffix <= 3; suffix += 1) {
			expect((await request(suffix, "203.0.113.60")).status).toBe(404);
		}
		expect((await request(4, "203.0.113.60")).status).toBe(429);
		expect((await request(5, "203.0.113.61")).status).toBe(404);
		expect(projectResolutionCalls).toBe(4);
	});

	it("protects admin replay routes with API key auth", async () => {
		const calls: string[] = [];
		const app = createApp({
			env,
			adminOperations: new BillingAdminOperations({
				replayWorker: {
					runOne(_project, eventId: string) {
						calls.push(eventId);
						return Promise.resolve({ eventId, status: "processed" as const });
					},
				},
				reconciliationWorker: {
					runOnce() {
						throw new Error("Unexpected reconciliation run");
					},
				},
			}),
		});

		const response = await testRequest(app, `/v1/admin/store-events/${validStoreEventId}/replay`, {
			method: "POST",
			headers: { "x-billing-operator-key": "operator-secret-key" },
		});

		expect(response.status).toBe(401);
		expect(calls).toEqual([]);
	});

	it("protects admin operation routes with operator key auth", async () => {
		const calls: string[] = [];
		const app = createApp({
			env,
			adminOperations: new BillingAdminOperations({
				replayWorker: {
					runOne(_project, eventId: string) {
						calls.push(eventId);
						return Promise.resolve({ eventId, status: "processed" as const });
					},
				},
				reconciliationWorker: {
					runOnce() {
						calls.push("reconcile");
						return Promise.resolve({
							outcome: "succeeded" as const,
							expiredSubscriptions: 0,
							affectedCustomers: 0,
							expiredPlanGrants: 0,
							defaultPlanGrants: 0,
							defaultPlanSkipped: 0,
							defaultPlanFailedSlices: 0,
							trialEndingNotices: 0,
							providerClaimed: 0,
							providerProcessed: 0,
							providerSkipped: 0,
							providerFailed: 0,
						});
					},
				},
			}),
		});

		for (const path of [
			`/v1/admin/store-events/${validStoreEventId}/replay`,
			"/v1/admin/reconciliation/subscriptions/run",
			`/v1/admin/projection-jobs/${validProjectionJobId}/retry`,
			`/v1/admin/subscription-changes/${validProjectionJobId}/retry`,
			`/v1/admin/usage-invoice-periods/${validProjectionJobId}/retry`,
			"/v1/admin/usage-invoice-adjustments/12/retry",
		]) {
			const missing = await testRequest(app, path, {
				method: "POST",
				headers: { authorization: "Bearer secret" },
			});
			expect(missing.status).toBe(403);
			expect(await missing.json()).toEqual({
				success: false,
				error: {
					code: "BILLING_OPERATOR_KEY_INVALID",
					message: "Invalid billing operator key",
					requestId: expect.any(String),
				},
			});
			const sameLengthWrong = await testRequest(app, path, {
				method: "POST",
				headers: {
					authorization: "Bearer secret",
					"x-billing-operator-key": "operator-secret-kez",
				},
			});
			expect(sameLengthWrong.status).toBe(403);
			expect(await sameLengthWrong.json()).toEqual({
				success: false,
				error: {
					code: "BILLING_OPERATOR_KEY_INVALID",
					message: "Invalid billing operator key",
					requestId: expect.any(String),
				},
			});
		}

		expect(calls).toEqual([]);
	});

	it("rejects gateway auth mode service routes without trusted project context", async () => {
		const app = createApp({
			env: withAuthMode("gateway"),
			entitlementService: new EntitlementService({
				getEntitlementSnapshot() {
					throw new Error("entitlement service should not be called");
				},
			}),
			appleStoreKitService,
			googlePlayBillingService,
			stripeBillingService,
		});

		const response = await testRequest(app, "/v1/billing-accounts/user_1/entitlements");

		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "BILLING_PROJECT_REQUIRED",
				message: "Billing project context is required",
				requestId: expect.any(String),
			},
		});
	});

	it("allows non-webhook service routes with trusted project headers in gateway auth mode", async () => {
		const service = new EntitlementService({
			getEntitlementSnapshot(project, billingAccountId) {
				return Promise.resolve({
					billingAccountId: `${project.projectInstanceKey}:${billingAccountId}`,
					generatedAt: "2026-05-31T00:00:00.000Z",
					entitlements: [],
				});
			},
		});
		const app = createApp({
			env: withAuthMode("gateway"),
			entitlementService: service,
			appleStoreKitService,
			googlePlayBillingService,
			stripeBillingService,
			adminOperations: new BillingAdminOperations({
				replayWorker: {
					runOne(_project, eventId: string) {
						return Promise.resolve({ eventId, status: "processed" as const });
					},
				},
				reconciliationWorker: {
					runOnce() {
						throw new Error("Unexpected reconciliation run");
					},
				},
			}),
		});

		const gatewayHeaders = {
			"x-billing-project-key": "acme",
			"x-billing-credential-access": "full",
		};
		const entitlement = await testRequest(app, "/v1/billing-accounts/user_1/entitlements", {
			headers: gatewayHeaders,
		});
		const apple = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/apple/account-token",
			{
				headers: gatewayHeaders,
			},
		);
		const google = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/google/account-link",
			{
				headers: gatewayHeaders,
			},
		);
		const stripe = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/stripe/checkout-sessions",
			{
				method: "POST",
				headers: { ...gatewayHeaders, "content-type": "application/json" },
				body: JSON.stringify({ productKey: "credits_100" }),
			},
		);
		const replay = await testRequest(app, `/v1/admin/store-events/${validStoreEventId}/replay`, {
			method: "POST",
			headers: {
				...gatewayHeaders,
				"x-billing-operator-key": "operator-secret-key",
				"x-billing-actor": "gateway-test",
			},
		});

		expect(entitlement.status).toBe(200);
		expect((await entitlement.json()).data.billingAccountId).toBe("acme:user_1");
		expect(apple.status).toBe(200);
		expect(google.status).toBe(200);
		expect(stripe.status).toBe(200);
		expect(replay.status).toBe(200);
	});

	it("rejects credentials and billing webhooks before activation", async () => {
		const entitlementCalls: string[] = [];
		const webhookCalls: string[] = [];
		const inactiveEnv = withProjects([
			{
				projectInstanceKey: "acme",
				projectionUrl: "https://acme.example.com",
				projectionSecret: "acme-projection-secret",
			},
		]);
		const inactiveContext = projectInstanceContext("acme", { lifecycleStatus: "inactive" });
		const app = createApp({
			env: inactiveEnv,
			projectContextResolver: projectContextResolver({
				contexts: [inactiveContext],
				credentials: { "inactive-project-key-123456": "acme" },
			}),
			entitlementService: new EntitlementService({
				getEntitlementSnapshot(_project, billingAccountId) {
					entitlementCalls.push(billingAccountId);
					return Promise.resolve({
						billingAccountId,
						generatedAt: "2026-05-31T00:00:00.000Z",
						entitlements: [],
					});
				},
			}),
			appleStoreKitService: {
				...appleStoreKitService,
				handleNotification() {
					webhookCalls.push("apple");
					return appleStoreKitService.handleNotification();
				},
			},
		});

		const privateRoute = await testRequest(app, "/v1/billing-accounts/user_1/entitlements", {
			headers: { authorization: "Bearer inactive-project-key-123456" },
		});
		const webhook = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ signedPayload: "signed-payload" }),
		});

		expect(privateRoute.status).toBe(401);
		expect(await privateRoute.json()).toEqual({
			success: false,
			error: {
				code: "UNAUTHORIZED",
				message: "Invalid billing API key",
				requestId: expect.any(String),
			},
		});
		expect(webhook.status).toBe(403);
		expect(entitlementCalls).toEqual([]);
		expect(webhookCalls).toEqual([]);
	});

	it("fails gateway and webhook project resolution closed when persistence is unavailable", async () => {
		const webhookCalls: string[] = [];
		const app = createApp({
			env: withAuthMode("gateway"),
			projectContextResolver: projectContextResolver({ unavailable: true }),
			appleStoreKitService: {
				...appleStoreKitService,
				handleNotification() {
					webhookCalls.push("apple");
					return appleStoreKitService.handleNotification();
				},
			},
		});

		const gateway = await testRequest(app, "/v1/billing-accounts/user_1/entitlements", {
			headers: { "x-billing-project-key": "acme", "x-billing-credential-access": "full" },
		});
		const webhook = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ signedPayload: "signed-payload" }),
		});

		for (const response of [gateway, webhook]) {
			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({
				success: false,
				error: {
					code: "BILLING_PROJECT_CONTEXT_UNAVAILABLE",
					message: "Billing project context is unavailable",
					requestId: expect.any(String),
				},
			});
		}
		expect(webhookCalls).toEqual([]);
	});

	it("isolates purchase verification rate limits by authenticated project", async () => {
		const app = createApp({
			env: {
				...withProjects([
					{
						projectInstanceKey: "acme",
						projectionUrl: "https://acme.example.com",
						projectionSecret: "acme-projection-secret",
					},
					{
						projectInstanceKey: "globex",
						projectionUrl: "https://globex.example.com",
						projectionSecret: "globex-projection-secret",
					},
				]),
				rateLimit: {
					...env.rateLimit,
					verifyLimit: 1,
				},
			},
			appleStoreKitService,
		});
		const body = JSON.stringify({
			provider: "apple",
			billingAccountId: "user_1",
			transactionId: "txn_1",
		});

		const acme = await testRequest(app, "/v1/purchases/verify", {
			method: "POST",
			headers: {
				authorization: "Bearer acme-service-key-123456",
				"content-type": "application/json",
			},
			body,
		});
		const globex = await testRequest(app, "/v1/purchases/verify", {
			method: "POST",
			headers: {
				authorization: "Bearer globex-service-key-123456",
				"content-type": "application/json",
			},
			body,
		});

		expect(acme.status).toBe(200);
		expect(globex.status).toBe(200);
	});

	it("keeps provider webhooks outside API-key and gateway auth", async () => {
		const app = createApp({
			env: withAuthMode("gateway"),
			appleStoreKitService,
			stripeBillingService,
		});

		const apple = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ signedPayload: "signed-payload" }),
		});
		const stripe = await testRequest(app, "/v1/projects/acme/webhooks/stripe", {
			method: "POST",
			headers: { "stripe-signature": "t=123,v1=abc" },
			body: JSON.stringify({
				id: "evt_test",
				type: "checkout.session.completed",
				data: { object: {} },
			}),
		});

		expect(apple.status).toBe(200);
		expect(stripe.status).toBe(200);
	});

	it("replays store events through injected admin operations", async () => {
		const calls: Array<{ projectKey: string; eventId: string }> = [];
		const { logger, infos } = createRecordingLogger();
		const app = createApp({
			env,
			logger,
			adminOperations: new BillingAdminOperations({
				replayWorker: {
					runOne(project, eventId: string) {
						calls.push({ projectKey: project.projectInstanceKey, eventId });
						return Promise.resolve({ eventId, status: "processed" as const });
					},
				},
				reconciliationWorker: {
					runOnce() {
						throw new Error("Unexpected reconciliation run");
					},
				},
			}),
		});

		const response = await testRequest(app, `/v1/admin/store-events/${validStoreEventId}/replay`, {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"x-billing-operator-key": "operator-secret-key",
				"x-billing-actor": "operator-test",
			},
		});

		expect(response.status).toBe(200);
		expect(calls).toEqual([{ projectKey: "acme", eventId: validStoreEventId }]);
		expect(infos).toContainEqual({
			message: "Billing admin store event replay requested",
			context: {
				actorDigest: sha256Hex("operator-test"),
				projectKey: "acme",
				eventId: validStoreEventId,
			},
		});
		expect(await response.json()).toEqual({
			success: true,
			data: { eventId: validStoreEventId, status: "processed" },
		});
	});

	it("returns invalid request for malformed admin replay ids", async () => {
		const calls: string[] = [];
		const app = createApp({
			env,
			adminOperations: new BillingAdminOperations({
				replayWorker: {
					runOne(_project, eventId: string) {
						calls.push(eventId);
						return Promise.resolve({ eventId, status: "processed" as const });
					},
				},
				reconciliationWorker: {
					runOnce() {
						throw new Error("Unexpected reconciliation run");
					},
				},
			}),
		});

		const response = await testRequest(app, "/v1/admin/store-events/not-a-uuid/replay", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"x-billing-operator-key": "operator-secret-key",
				"x-billing-actor": "operator-test",
			},
		});

		expect(response.status).toBe(400);
		expect(calls).toEqual([]);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "INVALID_REQUEST",
				message: "Invalid store event id",
				requestId: expect.any(String),
			},
		});
	});

	it("runs subscription reconciliation through injected admin operations", async () => {
		let calls = 0;
		const { logger, infos } = createRecordingLogger();
		const reconciliationResult = {
			outcome: "succeeded" as const,
			expiredSubscriptions: 2,
			affectedCustomers: 1,
			expiredPlanGrants: 0,
			defaultPlanGrants: 0,
			defaultPlanSkipped: 0,
			defaultPlanFailedSlices: 0,
			trialEndingNotices: 0,
			providerClaimed: 3,
			providerProcessed: 2,
			providerSkipped: 1,
			providerFailed: 0,
		};
		const app = createApp({
			env,
			logger,
			adminOperations: new BillingAdminOperations({
				replayWorker: {
					runOne() {
						throw new Error("Unexpected replay run");
					},
				},
				reconciliationWorker: {
					runOnce() {
						calls += 1;
						return Promise.resolve(reconciliationResult);
					},
				},
			}),
		});

		const response = await testRequest(app, "/v1/admin/reconciliation/subscriptions/run", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"x-billing-operator-key": "operator-secret-key",
				"x-billing-actor": "operator-test",
			},
		});

		expect(response.status).toBe(200);
		expect(calls).toBe(1);
		expect(infos).toContainEqual({
			message: "Billing admin subscription reconciliation requested",
			context: { actorDigest: sha256Hex("operator-test"), projectKey: "acme" },
		});
		expect(await response.json()).toEqual({
			success: true,
			data: reconciliationResult,
		});
	});

	it("requeues a terminal projection job through the operator route", async () => {
		const calls: Array<{ projectKey: string; jobId: string }> = [];
		const app = createApp({
			env,
			adminOperations: new BillingAdminOperations({
				replayWorker: {
					runOne() {
						throw new Error("Unexpected replay run");
					},
				},
				reconciliationWorker: {
					runOnce() {
						throw new Error("Unexpected reconciliation run");
					},
				},
				projectionRepository: {
					retryProjectionSyncJob(project, jobId) {
						calls.push({ projectKey: project.projectInstanceKey, jobId });
						return Promise.resolve({ jobId, status: "pending" as const });
					},
				},
			}),
		});

		const response = await testRequest(
			app,
			`/v1/admin/projection-jobs/${validProjectionJobId}/retry`,
			{
				method: "POST",
				headers: {
					authorization: "Bearer secret",
					"x-billing-operator-key": "operator-secret-key",
					"x-billing-actor": "operator-test",
				},
			},
		);

		expect(response.status).toBe(200);
		expect(calls).toEqual([{ projectKey: "acme", jobId: validProjectionJobId }]);
		expect(await response.json()).toEqual({
			success: true,
			data: { jobId: validProjectionJobId, status: "pending" },
		});
	});

	it("requeues parked recurring billing jobs through the operator routes", async () => {
		const calls: Array<{ projectKey: string; jobKind: string; jobId: string }> = [];
		const app = createApp({
			env,
			adminOperations: new BillingAdminOperations({
				replayWorker: {
					runOne() {
						throw new Error("Unexpected replay run");
					},
				},
				reconciliationWorker: {
					runOnce() {
						throw new Error("Unexpected reconciliation run");
					},
				},
				recurringJobRepository: {
					retryRecurringJob(project, jobKind, jobId) {
						calls.push({ projectKey: project.projectInstanceKey, jobKind, jobId });
						return Promise.resolve({ jobKind, jobId, status: "pending" as const });
					},
				},
			}),
		});
		const headers = {
			authorization: "Bearer secret",
			"x-billing-operator-key": "operator-secret-key",
			"x-billing-actor": "operator-test",
		};

		for (const [path, jobKind, jobId] of [
			[
				`/v1/admin/subscription-changes/${validProjectionJobId}/retry`,
				"subscription-change",
				validProjectionJobId,
			],
			[
				`/v1/admin/usage-invoice-periods/${validProjectionJobId}/retry`,
				"usage-invoice-period",
				validProjectionJobId,
			],
			["/v1/admin/usage-invoice-adjustments/12/retry", "usage-invoice-adjustment", "12"],
		] as const) {
			const response = await testRequest(app, path, { method: "POST", headers });
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				success: true,
				data: { jobKind, jobId, status: "pending" },
			});
			expect(calls.at(-1)).toEqual({ projectKey: "acme", jobKind, jobId });
		}
		expect(calls).toHaveLength(3);

		// Each id is cast to uuid or bigint in SQL, where a malformed one is a 22P02 or 22003 error and
		// would answer 500. The operation refuses it first, so none reaches the repository.
		for (const path of [
			"/v1/admin/subscription-changes/not-a-uuid/retry",
			"/v1/admin/subscription-changes/12/retry",
			"/v1/admin/usage-invoice-periods/not-a-uuid/retry",
			"/v1/admin/usage-invoice-periods/12/retry",
			"/v1/admin/usage-invoice-adjustments/not-a-number/retry",
			"/v1/admin/usage-invoice-adjustments/0/retry",
			"/v1/admin/usage-invoice-adjustments/9223372036854775808/retry",
			`/v1/admin/usage-invoice-adjustments/${validProjectionJobId}/retry`,
		]) {
			const invalid = await testRequest(app, path, { method: "POST", headers });
			expect(invalid.status, path).toBe(400);
			expect((await invalid.json()).error.code, path).toBe("INVALID_REQUEST");
		}
		expect(calls).toHaveLength(3);
	});

	it("requires X-Billing-Actor on operator recovery mutations before calling a handler", async () => {
		const calls: string[] = [];
		const app = createApp({
			env,
			adminOperations: new BillingAdminOperations({
				replayWorker: {
					runOne() {
						calls.push("replay");
						throw new Error("Unexpected replay run");
					},
				},
				reconciliationWorker: {
					runOnce() {
						calls.push("reconcile");
						throw new Error("Unexpected reconciliation run");
					},
				},
				projectionRepository: {
					retryProjectionSyncJob() {
						calls.push("projection");
						throw new Error("Unexpected projection retry");
					},
				},
				recurringJobRepository: {
					retryRecurringJob() {
						calls.push("recurring");
						throw new Error("Unexpected recurring retry");
					},
				},
			}),
		});

		for (const path of [
			`/v1/admin/store-events/${validStoreEventId}/replay`,
			"/v1/admin/reconciliation/subscriptions/run",
			`/v1/admin/projection-jobs/${validProjectionJobId}/retry`,
			`/v1/admin/subscription-changes/${validProjectionJobId}/retry`,
			`/v1/admin/usage-invoice-periods/${validProjectionJobId}/retry`,
			"/v1/admin/usage-invoice-adjustments/12/retry",
		]) {
			for (const actor of [undefined, "", "   ", "x".repeat(201)]) {
				const headers: Record<string, string> = {
					authorization: "Bearer secret",
					"x-billing-operator-key": "operator-secret-key",
				};
				if (actor !== undefined) headers["x-billing-actor"] = actor;
				const response = await testRequest(app, path, { method: "POST", headers });
				expect(response.status, `${path} actor=${JSON.stringify(actor)}`).toBe(400);
				expect(await response.json()).toMatchObject({
					success: false,
					error: {
						code: "INVALID_REQUEST",
						message: "X-Billing-Actor header must contain between 1 and 200 characters",
					},
				});
			}
		}
		expect(calls).toEqual([]);
	});

	it("returns not-configured errors for admin routes without injected operations", async () => {
		const app = createApp({ env });

		for (const path of [
			`/v1/admin/store-events/${validStoreEventId}/replay`,
			"/v1/admin/reconciliation/subscriptions/run",
			`/v1/admin/projection-jobs/${validProjectionJobId}/retry`,
			`/v1/admin/subscription-changes/${validProjectionJobId}/retry`,
			`/v1/admin/usage-invoice-periods/${validProjectionJobId}/retry`,
			"/v1/admin/usage-invoice-adjustments/12/retry",
		]) {
			const response = await testRequest(app, path, {
				method: "POST",
				headers: {
					authorization: "Bearer secret",
					"x-billing-operator-key": "operator-secret-key",
					"x-billing-actor": "operator-test",
				},
			});

			expect(response.status).toBe(501);
			expect(await response.json()).toEqual({
				success: false,
				error: {
					code: "BILLING_ADMIN_NOT_CONFIGURED",
					message: "Billing admin operations are not configured",
					requestId: expect.any(String),
				},
			});
		}
	});

	it("returns customer drilldowns through injected admin reader routes", async () => {
		const calls: Array<{ method: string; input: unknown }> = [];
		const app = createApp({ env, adminBillingReader: createFakeAdminBillingReader(calls) });

		const byBillingAccount = await testRequest(
			app,
			"/v1/admin/customers/by-billing-account/%20account_1%20",
			{
				headers: { authorization: "Bearer secret" },
			},
		);
		const byCustomerId = await testRequest(app, `/v1/admin/customers/${validCustomerId}`, {
			headers: { authorization: "Bearer secret" },
		});

		expect(byBillingAccount.status).toBe(200);
		expect(byCustomerId.status).toBe(200);
		expect(calls).toEqual([
			{ method: "getCustomerByBillingAccountId", input: "account_1" },
			{ method: "getCustomerById", input: validCustomerId },
		]);
		expect(await byBillingAccount.json()).toEqual({
			success: true,
			data: createAdminCustomerDetail({ billingAccountId: "account_1" }),
		});
		expect(await byCustomerId.json()).toEqual({
			success: true,
			data: createAdminCustomerDetail({ id: validCustomerId }),
		});
	});

	it("returns search and global admin list responses with pagination", async () => {
		const calls: Array<{ method: string; input: unknown }> = [];
		const app = createApp({ env, adminBillingReader: createFakeAdminBillingReader(calls) });
		const headers = {
			authorization: "Bearer secret",
			"x-billing-operator-key": "operator-secret-key",
		};

		for (const path of [
			"/v1/admin/customers/search?q=%20user_1%20&limit=2",
			"/v1/admin/purchases?provider=stripe&limit=3",
			"/v1/admin/subscriptions?needsAttention=true&limit=4",
			"/v1/admin/store-events?processingStatus=processed&limit=5",
			"/v1/admin/projection-jobs?status=pending&limit=6",
			"/v1/admin/catalog/products?limit=7",
			"/v1/admin/catalog/store-products?provider=stripe&channel=web&limit=8",
		]) {
			const response = await testRequest(app, path, { headers });

			expect(response.status).toBe(200);
			const body = await response.json();
			expect(body.success).toBe(true);
			expect(body.data).toHaveLength(1);
			expect(body.pagination).toEqual({ nextCursor: "next_1" });
		}

		expect(calls).toEqual([
			{ method: "searchCustomers", input: { query: "user_1", limit: 2, cursor: null } },
			{
				method: "listPurchases",
				input: { limit: 3, cursor: null, provider: "stripe" },
			},
			{
				method: "listSubscriptions",
				input: {
					limit: 4,
					cursor: null,
					needsAttention: true,
					staleBefore: expect.any(String),
				},
			},
			{
				method: "listStoreEvents",
				input: { limit: 5, cursor: null, processingStatus: "processed" },
			},
			{
				method: "listProjectionJobs",
				input: { limit: 6, cursor: null, status: "pending" },
			},
			{ method: "listCatalogProducts", input: { limit: 7, cursor: null } },
			{
				method: "listCatalogStoreProducts",
				input: { limit: 8, cursor: null, provider: "stripe", channel: "web" },
			},
		]);
	});

	it("returns a windowed admin stats summary as a detail response", async () => {
		const calls: Array<{ method: string; input: unknown }> = [];
		const app = createApp({ env, adminBillingReader: createFakeAdminBillingReader(calls) });
		const headers = { authorization: "Bearer secret" };

		const response = await testRequest(
			app,
			"/v1/admin/stats/summary?provider=stripe&from=2026-01-01T00%3A00%3A00.000Z",
			{ headers },
		);

		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.success).toBe(true);
		expect(body.data).toEqual({
			storeEvents: { pending: 0, processing: 0, processed: 0, skipped: 0, failed: 0 },
			projectionJobs: { pending: 0, processing: 0, succeeded: 0, failed: 0 },
			subscriptions: { active: 0, gracePeriod: 0, needsAttention: 0 },
			providers: {},
			recentStoreEvents: [],
		});
		expect(body.pagination).toBeUndefined();
		expect(calls).toEqual([
			{
				method: "getStatsSummary",
				input: { provider: "stripe", from: "2026-01-01T00:00:00.000Z" },
			},
		]);
	});

	it("passes authenticated project context into admin readers", async () => {
		const reader = createFakeAdminBillingReader([]);
		const projects: string[] = [];
		const app = createApp({
			env: {
				...env,
				connectionFixtures: [
					{
						projectInstanceKey: "acme",
						projectionUrl: "https://acme.example.com",
						projectionSecret: "acme-projection-secret",
					},
					{
						projectInstanceKey: "globex",
						projectionUrl: "https://globex.example.com",
						projectionSecret: "globex-projection-secret",
					},
				],
			},
			adminBillingReader: {
				...reader,
				listPurchases(project, input) {
					projects.push(project.projectInstanceKey);
					return reader.listPurchases(project, input);
				},
			},
		});

		const response = await testRequest(app, "/v1/admin/purchases", {
			headers: { authorization: "Bearer globex-service-key-123456" },
		});

		expect(response.status).toBe(200);
		expect(projects).toEqual(["globex"]);
	});

	it("passes parsed customer ids into child admin list routes", async () => {
		const calls: Array<{ method: string; input: unknown }> = [];
		const app = createApp({ env, adminBillingReader: createFakeAdminBillingReader(calls) });
		const headers = { authorization: "Bearer secret" };

		for (const path of [
			`/v1/admin/customers/${validCustomerId}/purchases?status=completed`,
			`/v1/admin/customers/${validCustomerId}/subscriptions?status=active`,
			`/v1/admin/customers/${validCustomerId}/store-events?eventType=checkout.session.completed`,
			`/v1/admin/customers/${validCustomerId}/projection-jobs?reason=purchase_verified`,
		]) {
			const response = await testRequest(app, path, { headers });

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				success: true,
				data: expect.any(Array),
				pagination: { nextCursor: "next_1" },
			});
		}

		expect(calls).toEqual([
			{
				method: "listPurchases",
				input: { limit: 25, cursor: null, status: "completed", customerId: validCustomerId },
			},
			{
				method: "listSubscriptions",
				input: {
					limit: 25,
					cursor: null,
					status: "active",
					staleBefore: expect.any(String),
					customerId: validCustomerId,
				},
			},
			{
				method: "listStoreEvents",
				input: {
					limit: 25,
					cursor: null,
					eventType: "checkout.session.completed",
					customerId: validCustomerId,
				},
			},
			{
				method: "listProjectionJobs",
				input: {
					limit: 25,
					cursor: null,
					reason: "purchase_verified",
					customerId: validCustomerId,
				},
			},
		]);
	});

	it("controls raw payload inclusion on admin store event details", async () => {
		const calls: Array<{ method: string; input: unknown }> = [];
		const logs = createRecordingLogger();
		const app = createApp({
			env,
			adminBillingReader: createFakeAdminBillingReader(calls),
			logger: logs.logger,
		});
		const headers = { authorization: "Bearer secret" };

		const withoutRawPayload = await testRequest(
			app,
			`/v1/admin/store-events/${validStoreEventId}`,
			{
				headers,
			},
		);
		const withRawPayload = await testRequest(
			app,
			`/v1/admin/store-events/${validStoreEventId}?includeRawPayload=true`,
			{ headers },
		);

		expect(withoutRawPayload.status).toBe(200);
		expect(withRawPayload.status).toBe(200);
		expect(await withoutRawPayload.json()).toEqual({
			success: true,
			data: createAdminStoreEvent({ id: validStoreEventId }),
		});
		expect(await withRawPayload.json()).toEqual({
			success: true,
			data: {
				...createAdminStoreEvent({ id: validStoreEventId }),
				rawPayload: { source: "raw" },
			},
		});
		expect(calls).toEqual([
			{
				method: "getStoreEvent",
				input: { eventId: validStoreEventId, includeRawPayload: false },
			},
			{
				method: "getStoreEvent",
				input: { eventId: validStoreEventId, includeRawPayload: true },
			},
		]);
		expect(logs.infos).toContainEqual({
			message: "Billing admin raw store event payload read",
			context: { projectKey: "acme", eventId: validStoreEventId },
		});
	});

	it("rejects invalid admin read filters before calling the admin reader", async () => {
		const calls: Array<{ method: string; input: unknown }> = [];
		const app = createApp({ env, adminBillingReader: createFakeAdminBillingReader(calls) });
		const headers = { authorization: "Bearer secret" };

		const response = await testRequest(app, "/v1/admin/purchases?provider=not-a-provider", {
			headers,
		});
		const cursorResponse = await testRequest(app, "/v1/admin/purchases?cursor=not-base64", {
			headers,
		});

		expect(response.status).toBe(400);
		expect(cursorResponse.status).toBe(400);
		expect(calls).toEqual([]);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "INVALID_REQUEST",
				message: "Invalid purchase filters",
				requestId: expect.any(String),
			},
		});
		expect(await cursorResponse.json()).toEqual({
			success: false,
			error: { code: "INVALID_REQUEST", message: "Invalid cursor", requestId: expect.any(String) },
		});
	});

	it("does not create default billing repositories before routes need them", async () => {
		const service = new EntitlementService({
			getEntitlementSnapshot() {
				throw new Error("Unexpected entitlement read");
			},
		});
		const app = createApp({
			env: { ...env, postgresUri: "not-a-url" },
			entitlementService: service,
		});

		const response = await testRequest(app, "/health");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "ok" });
	});

	it("returns not-configured errors for explicitly disabled admin read routes", async () => {
		const app = createApp({ env, adminBillingReader: null });

		const response = await testRequest(app, "/v1/admin/customers/search?q=user_1", {
			headers: { authorization: "Bearer secret" },
		});

		expect(response.status).toBe(501);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "BILLING_ADMIN_NOT_CONFIGURED",
				message: "Billing admin reader is not configured",
				requestId: expect.any(String),
			},
		});
	});

	it("returns entitlement snapshots", async () => {
		const service = new EntitlementService({
			getEntitlementSnapshot(_project, billingAccountId) {
				return Promise.resolve({
					billingAccountId,
					generatedAt: "2026-05-31T00:00:00.000Z",
					entitlements: [],
				});
			},
		});
		const app = createApp({ env, entitlementService: service });

		const response = await testRequest(app, "/v1/billing-accounts/user_1/entitlements", {
			headers: { authorization: "Bearer secret" },
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: {
				billingAccountId: "user_1",
				generatedAt: "2026-05-31T00:00:00.000Z",
				entitlements: [],
			},
		});
	});

	it("returns Apple app account tokens through API-key protected routes", async () => {
		const app = createApp({ env, appleStoreKitService });

		const unauthorized = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/apple/account-token",
		);
		expect(unauthorized.status).toBe(401);

		const response = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/apple/account-token",
			{
				headers: { authorization: "Bearer secret" },
			},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: { appAccountToken: "token-for-user_1" },
		});
	});

	it("verifies Apple purchases through API-key protected routes", async () => {
		const app = createApp({ env, appleStoreKitService });
		const response = await testRequest(app, "/v1/purchases/verify", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				provider: "apple",
				billingAccountId: "user_1",
				transactionId: "200000000000001",
			}),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: {
				billingAccountId: "user_1",
				generatedAt: "2026-05-31T00:00:00.000Z",
				entitlements: [],
			},
		});
	});

	it("returns Google account links through API-key protected routes", async () => {
		const app = createApp({ env, googlePlayBillingService });

		const unauthorized = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/google/account-link",
		);
		expect(unauthorized.status).toBe(401);

		const response = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/google/account-link",
			{
				headers: { authorization: "Bearer secret" },
			},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: { obfuscatedAccountId: "gpa-for-user_1" },
		});
	});

	it("returns the Stripe web catalog and customer billing account", async () => {
		const app = createApp({ env, stripeBillingService });
		const headers = { authorization: "Bearer secret" };
		const catalog = await testRequest(app, "/v1/catalog?provider=stripe&channel=web", { headers });
		const account = await testRequest(app, "/v1/billing-accounts/user_1/billing-account", {
			headers,
		});

		expect(catalog.status).toBe(200);
		expect(await catalog.json()).toEqual({
			success: true,
			data: {
				schemaVersion: 1,
				plans: [],
				oneTimePurchases: [
					{
						key: "credits_100",
						name: "Credits 100",
						kind: "topup",
						currency: "USD",
						amountMinor: 499,
						credits: 100,
					},
				],
			},
		});
		expect(account.status).toBe(200);
		expect(await account.json()).toEqual({
			success: true,
			data: {
				schemaVersion: 1,
				customerExists: true,
				subscriptions: [],
				recentInvoices: [],
			},
		});
	});

	it("previews and executes a token-bound commercial action", async () => {
		const app = createApp({
			env,
			stripeBillingService,
			commercialPreviewReader: {
				getCommercialActionPreview: async () => storedCommercialPreview(),
			},
		});
		const headers = { authorization: "Bearer secret", "content-type": "application/json" };
		const preview = await testRequest(
			app,
			"/v1/billing-accounts/user_1/commercial-actions/preview",
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					intent: { kind: "checkout_product", productKey: "credits_100" },
				}),
			},
		);
		expect(preview.status).toBe(200);
		expect((await preview.json()).data).toMatchObject({
			previewToken: "11111111-1111-4111-8111-111111111111",
			action: "checkout_product",
			estimatedTotalMinor: 499,
		});

		const execute = await testRequest(app, "/v1/billing-accounts/user_1/commercial-actions", {
			method: "POST",
			headers: { ...headers, "idempotency-key": "buy-credits-1" },
			body: JSON.stringify({ previewToken: "11111111-1111-4111-8111-111111111111" }),
		});
		expect(execute.status).toBe(200);
		expect(await execute.json()).toEqual({
			success: true,
			data: {
				kind: "checkout",
				sessionId: "cs_previewed",
				url: "https://checkout.stripe.com/c/pay/cs_previewed",
				duplicate: false,
			},
		});
	});

	it("serves bounded usage exploration and a provider-neutral billing summary", async () => {
		const calls: string[] = [];
		const app = createApp({
			env,
			billingInsightsService: {
				listUsageEvents(_project, input) {
					calls.push(`events:${input.billingAccountId}:${input.featureKey}`);
					return Promise.resolve({
						items: [
							{
								id: "22222222-2222-4222-8222-222222222222",
								recordedAt: "2026-08-28T10:00:00.000Z",
								occurredAt: null,
								effectiveAt: "2026-08-28T10:00:00.000Z",
								operation: "consume",
								featureKey: "api_calls",
								featureUnit: "request",
								entityId: null,
								quantity: "4",
								walletQuantity: "4",
								filterKey: null,
								metadata: {},
							},
						],
						nextCursor: null,
					});
				},
				listProjectUsageEvents() {
					throw new Error("Unexpected project usage events read");
				},
				getUsageSeries() {
					return Promise.resolve({ items: [] });
				},
				listInvoices() {
					throw new Error("Unexpected invoice list read");
				},
				getInvoice() {
					throw new Error("Unexpected invoice read");
				},
				getCustomerBillingSummary(_project, billingAccountId) {
					calls.push(`summary:${billingAccountId}`);
					return Promise.resolve({
						schemaVersion: 1 as const,
						billingAccountId,
						customerExists: true,
						generatedAt: "2026-08-28T10:00:00.000Z",
						subscriptions: [],
						balances: [],
						usage: [],
						recentInvoices: [],
					});
				},
			},
		});
		const headers = { authorization: "Bearer secret" };
		const events = await testRequest(
			app,
			"/v1/billing-accounts/user_1/usage/events?featureKey=api_calls&limit=25",
			{ headers },
		);
		const summary = await testRequest(app, "/v1/billing-accounts/user_1/billing-summary", {
			headers,
		});
		expect(events.status).toBe(200);
		expect((await events.json()).data[0]).toMatchObject({
			featureKey: "api_calls",
			quantity: "4",
		});
		expect(summary.status).toBe(200);
		expect((await summary.json()).data).toMatchObject({
			billingAccountId: "user_1",
			customerExists: true,
		});
		expect(calls).toEqual(["events:user_1:api_calls", "summary:user_1"]);
	});

	it("lists usage events across a project with customer identity", async () => {
		const calls: unknown[] = [];
		const app = createApp({
			env,
			billingInsightsService: {
				listUsageEvents() {
					throw new Error("Unexpected per-account usage events read");
				},
				listProjectUsageEvents(_project, input) {
					calls.push(input);
					return Promise.resolve({
						items: [
							{
								id: "22222222-2222-4222-8222-222222222222",
								recordedAt: "2026-08-28T10:00:00.000Z",
								occurredAt: null,
								effectiveAt: "2026-08-28T10:00:00.000Z",
								operation: "consume",
								featureKey: "api_calls",
								featureUnit: "request",
								entityId: null,
								quantity: "4",
								walletQuantity: "4",
								filterKey: null,
								metadata: {},
								customerId: "33333333-3333-4333-8333-333333333333",
								billingAccountId: "user_1",
								customerEmail: "user_1@example.com",
							},
						],
						nextCursor: null,
					});
				},
				getUsageSeries() {
					throw new Error("Unexpected usage series read");
				},
				listInvoices() {
					throw new Error("Unexpected invoice list read");
				},
				getInvoice() {
					throw new Error("Unexpected invoice read");
				},
				getCustomerBillingSummary(_project, billingAccountId) {
					return Promise.resolve({
						schemaVersion: 1 as const,
						billingAccountId,
						customerExists: false,
						generatedAt: "2026-08-30T00:00:00.000Z",
						subscriptions: [],
						balances: [],
						usage: [],
						recentInvoices: [],
					});
				},
			},
		});
		const headers = { authorization: "Bearer secret" };
		const response = await testRequest(
			app,
			"/v1/admin/usage-events?billingAccountId=user_1&operation=consume&limit=25",
			{ headers },
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.data[0]).toMatchObject({
			billingAccountId: "user_1",
			customerId: "33333333-3333-4333-8333-333333333333",
			customerEmail: "user_1@example.com",
			operation: "consume",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			billingAccountId: "user_1",
			operation: "consume",
			limit: 25,
		});
	});

	it("rejects malformed or unbounded usage insight queries before repository work", async () => {
		let calls = 0;
		const app = createApp({
			env,
			billingInsightsService: {
				listUsageEvents() {
					calls += 1;
					return Promise.resolve({ items: [], nextCursor: null });
				},
				listProjectUsageEvents() {
					calls += 1;
					return Promise.resolve({ items: [], nextCursor: null });
				},
				getUsageSeries() {
					calls += 1;
					return Promise.resolve({ items: [] });
				},
				listInvoices() {
					throw new Error("Unexpected invoice list read");
				},
				getInvoice() {
					throw new Error("Unexpected invoice read");
				},
				getCustomerBillingSummary(_project, billingAccountId) {
					return Promise.resolve({
						schemaVersion: 1 as const,
						billingAccountId,
						customerExists: false,
						generatedAt: "2026-08-30T00:00:00.000Z",
						subscriptions: [],
						balances: [],
						usage: [],
						recentInvoices: [],
					});
				},
			},
		});
		const headers = { authorization: "Bearer secret" };
		const paths = [
			"/v1/billing-accounts/user_1/usage/events?limit=0",
			"/v1/billing-accounts/user_1/usage/events?limit=201",
			"/v1/billing-accounts/user_1/usage/events?cursor=not-json",
			"/v1/billing-accounts/user_1/usage/events?from=2026-08-30T00:00:00.000Z&to=2026-08-30T00:00:00.000Z",
			"/v1/billing-accounts/user_1/usage/events?from=2026-01-01T00:00:00.000Z&to=2026-08-30T00:00:00.000Z",
			"/v1/billing-accounts/user_1/usage/events?unknown=true",
			"/v1/admin/usage-events?limit=0",
			"/v1/admin/usage-events?limit=201",
			"/v1/admin/usage-events?cursor=not-json",
			"/v1/admin/usage-events?from=2026-01-01T00:00:00.000Z&to=2026-08-30T00:00:00.000Z",
			"/v1/admin/usage-events?unknown=true",
			"/v1/admin/usage-events?billingAccountId=",
			"/v1/billing-accounts/user_1/usage/series?interval=year",
			"/v1/billing-accounts/user_1/usage/series?from=2026-01-01T00:00:00.000Z&to=2026-08-30T00:00:00.000Z",
		];

		for (const path of paths) {
			const response = await testRequest(app, path, { headers });
			expect(response.status).toBe(400);
			expect((await response.json()).error.code).toBe("INVALID_REQUEST");
		}
		expect(calls).toBe(0);
	});

	it("rejects obsolete schema selectors and unknown Stripe catalog query parameters", async () => {
		const app = createApp({ env, stripeBillingService });
		for (const query of ["schemaVersion=1", "schemaVersion=2", "foo=bar"]) {
			const response = await testRequest(app, `/v1/catalog?provider=stripe&channel=web&${query}`, {
				headers: { authorization: "Bearer secret" },
			});

			const key = query.split("=")[0];
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				success: false,
				error: {
					code: "INVALID_REQUEST",
					message: `Request validation failed: query: Unrecognized key: "${key}"`,
					details: { issues: [{ path: "query", message: `Unrecognized key: "${key}"` }] },
					requestId: expect.any(String),
				},
			});
		}
	});

	it("creates Stripe Checkout sessions through API-key protected routes", async () => {
		const calls: Array<{ billingAccountId: string; productKey: string; email?: string | null }> =
			[];
		const app = createApp({
			env,
			stripeBillingService: {
				...stripeBillingService,
				createCheckoutSession(input) {
					calls.push(input);
					return Promise.resolve({
						sessionId: "cs_test_123",
						url: "https://checkout.stripe.com/c/pay/cs_test_123",
					});
				},
			},
		});

		const response = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/stripe/checkout-sessions",
			{
				method: "POST",
				headers: {
					authorization: "Bearer secret",
					"content-type": "application/json",
				},
				body: JSON.stringify({ productKey: "credits_100", email: "user@example.com" }),
			},
		);

		expect(response.status).toBe(200);
		expect(calls).toEqual([
			{ billingAccountId: "user_1", productKey: "credits_100", email: "user@example.com" },
		]);
		expect(await response.json()).toEqual({
			success: true,
			data: {
				sessionId: "cs_test_123",
				url: "https://checkout.stripe.com/c/pay/cs_test_123",
			},
		});
	});

	it("selects Stripe services from the authenticated project key", async () => {
		const calls: string[] = [];
		const app = createApp({
			env: {
				...env,
				connectionFixtures: [
					{
						projectInstanceKey: "acme",
						projectionUrl: "https://acme.example.com",
						projectionSecret: "acme-projection-secret",
					},
					{
						projectInstanceKey: "globex",
						projectionUrl: "https://globex.example.com",
						projectionSecret: "globex-projection-secret",
					},
				],
			},
			projectProviderServices: {
				acme: {
					stripeBillingService: {
						...stripeBillingService,
						createCheckoutSession() {
							calls.push("acme");
							return Promise.resolve({
								sessionId: "cs_acme",
								url: "https://checkout.stripe.com/c/pay/cs_acme",
							});
						},
					},
				},
				globex: {
					stripeBillingService: {
						...stripeBillingService,
						createCheckoutSession() {
							calls.push("globex");
							return Promise.resolve({
								sessionId: "cs_globex",
								url: "https://checkout.stripe.com/c/pay/cs_globex",
							});
						},
					},
				},
			},
		});

		const response = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/stripe/checkout-sessions",
			{
				method: "POST",
				headers: {
					authorization: "Bearer globex-service-key-123456",
					"content-type": "application/json",
				},
				body: JSON.stringify({ productKey: "credits_100" }),
			},
		);

		expect(response.status).toBe(200);
		expect(calls).toEqual(["globex"]);
		expect(await response.json()).toEqual({
			success: true,
			data: {
				sessionId: "cs_globex",
				url: "https://checkout.stripe.com/c/pay/cs_globex",
			},
		});
	});

	it("selects Stripe webhook services from the project webhook route", async () => {
		const calls: string[] = [];
		const app = createApp({
			env: {
				...env,
				connectionFixtures: [
					{
						projectInstanceKey: "acme",
						projectionUrl: "https://acme.example.com",
						projectionSecret: "acme-projection-secret",
					},
					{
						projectInstanceKey: "globex",
						projectionUrl: "https://globex.example.com",
						projectionSecret: "globex-projection-secret",
					},
				],
			},
			projectProviderServices: {
				acme: {
					stripeBillingService: {
						...stripeBillingService,
						handleWebhook() {
							calls.push("acme");
							return Promise.resolve({
								status: "processed",
								eventType: "checkout.session.completed",
								entitlements: null,
							});
						},
					},
				},
				globex: {
					stripeBillingService: {
						...stripeBillingService,
						handleWebhook(input) {
							if (input.signatureHeader === "acme-signature") {
								throw new BillingError(
									"Stripe webhook signature is invalid",
									"STRIPE_WEBHOOK_SIGNATURE_INVALID",
									400,
								);
							}
							calls.push("globex");
							return Promise.resolve({
								status: "processed",
								eventType: "checkout.session.completed",
								entitlements: null,
							});
						},
					},
				},
			},
		});

		const accepted = await testRequest(app, "/v1/projects/globex/webhooks/stripe", {
			method: "POST",
			headers: { "stripe-signature": "globex-signature" },
			body: JSON.stringify({
				id: "evt_test",
				type: "checkout.session.completed",
				data: { object: {} },
			}),
		});
		const rejected = await testRequest(app, "/v1/projects/globex/webhooks/stripe", {
			method: "POST",
			headers: { "stripe-signature": "acme-signature" },
			body: JSON.stringify({
				id: "evt_test",
				type: "checkout.session.completed",
				data: { object: {} },
			}),
		});

		expect(accepted.status).toBe(200);
		expect(rejected.status).toBe(400);
		expect(calls).toEqual(["globex"]);
		expect(await rejected.json()).toEqual({
			success: false,
			error: {
				code: "STRIPE_WEBHOOK_SIGNATURE_INVALID",
				message: "Stripe webhook signature is invalid",
				requestId: expect.any(String),
			},
		});
	});

	it("refuses a provider registry combined with provider services", () => {
		const providerRegistry = createProviderRegistry({
			getRepository: () => {
				throw new Error("repository must not be built");
			},
		});
		const refusal = new Error(
			"createApp accepts either a provider registry or provider services, not both",
		);

		expect(() =>
			createBillingApp({
				env,
				providerRegistry,
				projectProviderServices: { acme: { stripeBillingService } },
			}),
		).toThrow(refusal);
		expect(() => createBillingApp({ env, providerRegistry, stripeBillingService })).toThrow(
			refusal,
		);
		expect(() => createBillingApp({ env, providerRegistry, appleStoreKitService: null })).toThrow(
			refusal,
		);
		expect(() => createBillingApp({ env, providerRegistry })).not.toThrow();
	});

	it("selects Apple webhook services from the project webhook route", async () => {
		const calls: string[] = [];
		const app = createApp({
			env: {
				...env,
				connectionFixtures: [
					{
						projectInstanceKey: "acme",
						projectionUrl: "https://acme.example.com",
						projectionSecret: "acme-projection-secret",
					},
					{
						projectInstanceKey: "globex",
						projectionUrl: "https://globex.example.com",
						projectionSecret: "globex-projection-secret",
					},
				],
			},
			projectProviderServices: {
				acme: {
					appleStoreKitService: {
						...appleStoreKitService,
						handleNotification() {
							calls.push("acme");
							return Promise.resolve({ status: "ignored" as const, entitlements: null });
						},
					},
				},
				globex: {
					appleStoreKitService: {
						...appleStoreKitService,
						handleNotification() {
							calls.push("globex");
							return Promise.resolve({ status: "ignored" as const, entitlements: null });
						},
					},
				},
			},
		});

		const response = await testRequest(app, "/v1/projects/globex/webhooks/apple", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ signedPayload: "signed-payload" }),
		});

		expect(response.status).toBe(200);
		expect(calls).toEqual(["globex"]);
	});

	it("creates Stripe Portal sessions through API-key protected routes", async () => {
		const calls: Array<{ billingAccountId: string }> = [];
		const app = createApp({
			env,
			stripeBillingService: {
				...stripeBillingService,
				createPortalSession(input) {
					calls.push(input);
					return Promise.resolve({
						url: "https://billing.stripe.com/session/bps_test_123",
					});
				},
			},
		});

		const response = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/stripe/portal-sessions",
			{
				method: "POST",
				headers: { authorization: "Bearer secret" },
			},
		);

		expect(response.status).toBe(200);
		expect(calls).toEqual([{ billingAccountId: "user_1" }]);
		expect(await response.json()).toEqual({
			success: true,
			data: { url: "https://billing.stripe.com/session/bps_test_123" },
		});
	});

	it("returns Stripe Checkout session status through API-key protected routes", async () => {
		const calls: Array<{ billingAccountId: string; sessionId: string }> = [];
		const app = createApp({
			env,
			stripeBillingService: {
				...stripeBillingService,
				getCheckoutSessionStatus(input) {
					calls.push(input);
					return Promise.resolve({
						sessionId: input.sessionId,
						status: "open",
						paymentStatus: "unpaid",
						customerEmail: null,
						productKey: null,
					});
				},
			},
		});

		const response = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/stripe/checkout-sessions/cs_test_123",
			{
				headers: { authorization: "Bearer secret" },
			},
		);

		expect(response.status).toBe(200);
		expect(calls).toEqual([{ billingAccountId: "user_1", sessionId: "cs_test_123" }]);
		// A provider that omits the client secret still answers the field, as null.
		expect(await response.json()).toEqual({
			success: true,
			data: {
				sessionId: "cs_test_123",
				status: "open",
				paymentStatus: "unpaid",
				customerEmail: null,
				productKey: null,
				clientSecret: null,
			},
		});
	});

	it("passes exact raw Stripe webhook bodies and signatures through a public route", async () => {
		const calls: Array<{ rawBody: string; signatureHeader: string | null }> = [];
		const rawBody =
			'{\n  "id": "evt_123",\n  "type": "checkout.session.completed",\n  "data": {"object": {"id": "cs_123"}}\n}';
		const app = createApp({
			env,
			stripeBillingService: {
				...stripeBillingService,
				handleWebhook(input) {
					calls.push(input);
					return Promise.resolve({
						status: "processed" as const,
						eventType: "checkout.session.completed",
						entitlements: null,
					});
				},
			},
		});

		const response = await testRequest(app, "/v1/projects/acme/webhooks/stripe", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"stripe-signature": "t=123,v1=abc",
			},
			body: rawBody,
		});

		expect(response.status).toBe(200);
		expect(calls).toEqual([{ rawBody, signatureHeader: "t=123,v1=abc" }]);
		expect(await response.json()).toEqual({
			success: true,
			data: {
				status: "processed",
				eventType: "checkout.session.completed",
				entitlements: null,
			},
		});
	});

	it("records Stripe webhook failures with metrics and logs", async () => {
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const app = createApp({
			env,
			metrics,
			logger,
			stripeBillingService: {
				...stripeBillingService,
				handleWebhook() {
					throw new BillingError(
						"Stripe webhook signature is invalid",
						"STRIPE_WEBHOOK_SIGNATURE_INVALID",
						400,
					);
				},
			},
		});

		const response = await testRequest(app, "/v1/projects/acme/webhooks/stripe", {
			method: "POST",
			headers: { "stripe-signature": "t=123,v1=abc" },
			body: JSON.stringify({
				id: "evt_test",
				type: "checkout.session.completed",
				data: { object: {} },
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "STRIPE_WEBHOOK_SIGNATURE_INVALID",
				message: "Stripe webhook signature is invalid",
				requestId: expect.any(String),
			},
		});
		expect(metrics.renderPrometheus()).toContain(
			'billing_webhook_failures_total{code="STRIPE_WEBHOOK_SIGNATURE_INVALID",provider="stripe"} 1',
		);
		expect(metrics.renderPrometheus()).toContain(
			'billing_provider_operations_total{code="STRIPE_WEBHOOK_SIGNATURE_INVALID",operation="webhook",provider="stripe",result="failed"} 1',
		);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toBe("Stripe webhook failed");
		expect(errors[0]?.context).toEqual({
			provider: "stripe",
			code: "STRIPE_WEBHOOK_SIGNATURE_INVALID",
			projectKey: "acme",
		});
	});

	it("answers an unknown project key exactly like a failed provider verification", async () => {
		const { logger, errors } = createRecordingLogger();
		// A known project without these connections must answer the same, and log the real reason.
		const unconnected = createApp({
			env,
			logger,
			stripeBillingService: null,
			appleStoreKitService: null,
			googlePlayBillingService: null,
		});
		const post = (projectKey: string, provider: string, init: RequestInit) =>
			testRequest(unconnected, `/v1/projects/${projectKey}/webhooks/${provider}`, {
				method: "POST",
				...init,
			});
		// Each response names its own request; everything else must match.
		const answer = async (response: Response) => {
			const body = (await response.json()) as { error: { code: string; requestId?: string } };
			expect(body.error.requestId).toBe(response.headers.get("x-request-id") ?? "");
			delete body.error.requestId;
			return { status: response.status, body };
		};
		const cases: Array<{ provider: string; init: RequestInit; status: number; code: string }> = [
			{
				provider: "stripe",
				init: { headers: { "stripe-signature": "t=1,v1=00" }, body: "{}" },
				status: 400,
				code: "STRIPE_WEBHOOK_SIGNATURE_INVALID",
			},
			{ provider: "stripe", init: { body: "{}" }, status: 400, code: "INVALID_REQUEST" },
			{
				provider: "apple",
				init: { body: JSON.stringify({ signedPayload: "signed-notification" }) },
				status: 400,
				code: "APPLE_SIGNED_DATA_INVALID",
			},
			{ provider: "apple", init: { body: "{}" }, status: 400, code: "INVALID_REQUEST" },
			{
				provider: "google",
				init: { headers: { authorization: "Bearer not-a-token" }, body: "{}" },
				status: 401,
				code: "GOOGLE_PLAY_RTDN_UNAUTHORIZED",
			},
			{
				provider: "google",
				init: { body: "{}" },
				status: 401,
				code: "GOOGLE_PLAY_RTDN_UNAUTHORIZED",
			},
			{
				provider: "paddle",
				init: { headers: { "paddle-signature": "ts=1;h1=00" }, body: "{}" },
				status: 400,
				code: "PADDLE_SIGNATURE_INVALID",
			},
		];
		for (const { provider, init, status, code } of cases) {
			const unknown = await answer(await post("unknown-project", provider, init));
			const known = await answer(await post("acme", provider, init));
			expect(unknown.status, `${provider} ${code}`).toBe(status);
			expect(unknown.body.error.code, provider).toBe(code);
			expect(known, `${provider} ${code}`).toEqual(unknown);
		}
		const oversized = { body: "x".repeat(256 * 1024 + 1) };
		expect(await answer(await post("unknown-project", "stripe", oversized))).toEqual(
			await answer(await post("acme", "stripe", oversized)),
		);
		const unconfigured = errors.filter(
			(entry) => entry.context?.code === "BILLING_PROVIDER_NOT_CONFIGURED",
		);
		expect(unconfigured.map((entry) => entry.context)).toEqual([
			// Both Stripe cases reach the connection check; a malformed Apple body or a missing
			// Google token is refused first, as it is for a connected project.
			{ provider: "stripe", code: "BILLING_PROVIDER_NOT_CONFIGURED", projectKey: "acme" },
			{ provider: "stripe", code: "BILLING_PROVIDER_NOT_CONFIGURED", projectKey: "acme" },
			{ provider: "apple", code: "BILLING_PROVIDER_NOT_CONFIGURED", projectKey: "acme" },
			{ provider: "google", code: "BILLING_PROVIDER_NOT_CONFIGURED", projectKey: "acme" },
			{ provider: "paddle", code: "BILLING_PROVIDER_NOT_CONFIGURED", projectKey: "acme" },
		]);
		// The logged reason names the provider the webhook was for.
		expect(unconfigured.map((entry) => (entry.error as Error).message)).toEqual([
			"Stripe provider is not configured",
			"Stripe provider is not configured",
			"Apple StoreKit provider is not configured",
			"Google Play provider is not configured",
			"Paddle provider is not configured",
		]);
	});

	it("answers a known path's wrong method with 405 and the methods it accepts", async () => {
		const app = createBillingApp({ env, connections: fixtureConnections(env.connectionFixtures) });
		const wrong = await testRequest(app, "/v1/billing-accounts/user_1/entitlements", {
			method: "DELETE",
		});
		expect(wrong.status).toBe(405);
		expect(wrong.headers.get("allow")).toBe("GET, HEAD");
		expect(await wrong.json()).toEqual({
			success: false,
			error: {
				code: "METHOD_NOT_ALLOWED",
				message: "This route accepts GET, HEAD",
				requestId: expect.any(String),
			},
		});
		const post = await testRequest(app, "/v1/admin/catalog/preview", { method: "GET" });
		expect(post.status).toBe(405);
		expect(post.headers.get("allow")).toBe("POST");
		for (const path of ["/v1/unknown", "/v1/billing-accounts/user_1/entitlements/", "/v1"]) {
			const missing = await testRequest(app, path, { method: "DELETE" });
			expect(missing.status, path).toBe(404);
			expect(missing.headers.get("allow"), path).toBeNull();
		}
	});

	it("refuses a compressed /v1 body with 415 before reading it", async () => {
		const app = createApp({ env });
		for (const encoding of ["gzip", "deflate", "identity, br", "GZIP"]) {
			const response = await testRequest(app, "/v1/billing-accounts/user_1/usage/consume", {
				method: "POST",
				headers: {
					authorization: "Bearer secret",
					"content-type": "application/json",
					"content-encoding": encoding,
				},
				body: "{}",
			});
			expect(response.status, encoding).toBe(415);
			expect(await response.json()).toEqual({
				success: false,
				error: {
					code: "UNSUPPORTED_CONTENT_ENCODING",
					message: "Send the request body without a Content-Encoding",
					requestId: expect.any(String),
				},
			});
		}
		for (const encoding of ["identity", " "]) {
			const response = await testRequest(app, "/v1/billing-accounts/user_1/usage/consume", {
				method: "POST",
				headers: {
					authorization: "Bearer secret",
					"content-type": "application/json",
					"content-encoding": encoding,
				},
				body: "{}",
			});
			expect(response.status, encoding).toBe(400);
		}
		const read = await testRequest(app, "/v1/billing-accounts/user_1/entitlements", {
			headers: { "content-encoding": "gzip" },
		});
		expect(read.status).toBe(401);
	});

	it("returns provider-not-configured for disabled Stripe routes", async () => {
		const app = createApp({ env, stripeBillingService: null });

		for (const request of [
			new Request(
				"http://localhost/v1/billing-accounts/user_1/providers/stripe/checkout-sessions",
				{
					method: "POST",
					headers: {
						authorization: "Bearer secret",
						"content-type": "application/json",
					},
					body: JSON.stringify({ productKey: "credits_100" }),
				},
			),
			new Request("http://localhost/v1/billing-accounts/user_1/providers/stripe/portal-sessions", {
				method: "POST",
				headers: { authorization: "Bearer secret" },
			}),
			new Request(
				"http://localhost/v1/billing-accounts/user_1/providers/stripe/checkout-sessions/cs_test_123",
				{ headers: { authorization: "Bearer secret" } },
			),
		]) {
			const response = await testRequest(app, request);

			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({
				success: false,
				error: {
					code: "BILLING_PROVIDER_NOT_CONFIGURED",
					message: "Stripe provider is not configured",
					requestId: expect.any(String),
				},
			});
		}
	});

	it("rejects invalid Stripe Checkout session bodies before calling the service", async () => {
		let called = false;
		const app = createApp({
			env,
			stripeBillingService: {
				...stripeBillingService,
				createCheckoutSession() {
					called = true;
					return Promise.resolve({
						sessionId: "cs_test_123",
						url: "https://checkout.stripe.com/c/pay/cs_test_123",
					});
				},
			},
		});

		const response = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/stripe/checkout-sessions",
			{
				method: "POST",
				headers: {
					authorization: "Bearer secret",
					"content-type": "application/json",
				},
				body: JSON.stringify({ productKey: "" }),
			},
		);

		expect(response.status).toBe(400);
		expect(called).toBe(false);
		const issue = {
			path: "body.productKey",
			message: "Too small: expected string to have >=1 characters",
		};
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "INVALID_REQUEST",
				message: `Request validation failed: ${issue.path}: ${issue.message}`,
				details: { issues: [issue] },
				requestId: expect.any(String),
			},
		});
	});

	it("rejects caller-supplied project selectors on private billing routes", async () => {
		let checkoutCalled = false;
		let portalCalled = false;
		let verifyCalled = false;
		let entitlementCalled = false;
		const app = createApp({
			env,
			entitlementService: new EntitlementService({
				getEntitlementSnapshot() {
					entitlementCalled = true;
					return Promise.resolve({
						billingAccountId: "user_1",
						generatedAt: "2026-05-31T00:00:00.000Z",
						entitlements: [],
					});
				},
			}),
			stripeBillingService: {
				...stripeBillingService,
				createCheckoutSession() {
					checkoutCalled = true;
					return Promise.resolve({
						sessionId: "cs_test_123",
						url: "https://checkout.stripe.com/c/pay/cs_test_123",
					});
				},
				createPortalSession() {
					portalCalled = true;
					return Promise.resolve({ url: "https://billing.stripe.com/session/bps_test_123" });
				},
			},
			appleStoreKitService: {
				...appleStoreKitService,
				verifyPurchase() {
					verifyCalled = true;
					return Promise.resolve({
						billingAccountId: "user_1",
						generatedAt: "2026-05-31T00:00:00.000Z",
						entitlements: [],
					});
				},
			},
		});

		const checkout = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/stripe/checkout-sessions",
			{
				method: "POST",
				headers: {
					authorization: "Bearer secret",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					project_id: "globex",
					productKey: "credits_100",
				}),
			},
		);
		const purchase = await testRequest(app, "/v1/purchases/verify", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				projectId: "globex",
				provider: "apple",
				billingAccountId: "user_1",
				transactionId: "200000000000001",
			}),
		});
		const nestedCheckout = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/stripe/checkout-sessions",
			{
				method: "POST",
				headers: {
					authorization: "Bearer secret",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					productKey: "credits_100",
					metadata: [{ projectId: "globex" }],
				}),
			},
		);
		const entitlement = await testRequest(
			app,
			"/v1/billing-accounts/user_1/entitlements?project_id=globex",
			{
				headers: { authorization: "Bearer secret" },
			},
		);
		// The portal body schema is not strict, so validation alone would strip the selector.
		const portal = await testRequest(
			app,
			"/v1/billing-accounts/user_1/providers/stripe/portal-sessions",
			{
				method: "POST",
				headers: {
					authorization: "Bearer secret",
					"content-type": "application/json",
				},
				body: JSON.stringify({ projectId: "globex" }),
			},
		);

		for (const response of [checkout, purchase, nestedCheckout, entitlement, portal]) {
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				success: false,
				error: {
					code: "INVALID_REQUEST",
					message: "Project is resolved from billing credentials",
					requestId: expect.any(String),
				},
			});
		}
		expect(checkoutCalled).toBe(false);
		expect(portalCalled).toBe(false);
		expect(verifyCalled).toBe(false);
		expect(entitlementCalled).toBe(false);
	});

	it("protects Stripe customer routes with API key auth", async () => {
		let calls = 0;
		const app = createApp({
			env,
			stripeBillingService: {
				...stripeBillingService,
				createCheckoutSession() {
					calls += 1;
					return Promise.resolve({
						sessionId: "cs_test_123",
						url: "https://checkout.stripe.com/c/pay/cs_test_123",
					});
				},
				createPortalSession() {
					calls += 1;
					return Promise.resolve({
						url: "https://billing.stripe.com/session/bps_test_123",
					});
				},
				getCheckoutSessionStatus() {
					calls += 1;
					return Promise.resolve({
						sessionId: "cs_test_123",
						status: "open",
						paymentStatus: "unpaid",
						customerEmail: null,
						productKey: null,
					});
				},
			},
		});

		for (const request of [
			new Request(
				"http://localhost/v1/billing-accounts/user_1/providers/stripe/checkout-sessions",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ productKey: "credits_100" }),
				},
			),
			new Request("http://localhost/v1/billing-accounts/user_1/providers/stripe/portal-sessions", {
				method: "POST",
			}),
			new Request(
				"http://localhost/v1/billing-accounts/user_1/providers/stripe/checkout-sessions/cs_test_123",
			),
		]) {
			const response = await testRequest(app, request);
			expect(response.status).toBe(401);
		}

		expect(calls).toBe(0);
	});

	it("verifies Google purchases through API-key protected routes", async () => {
		const app = createApp({ env, googlePlayBillingService });
		const response = await testRequest(app, "/v1/purchases/verify", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				provider: "google",
				billingAccountId: "user_1",
				purchaseKind: "subscription",
				purchaseToken: "purchase_token_1",
			}),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: {
				billingAccountId: "user_1",
				generatedAt: "2026-05-31T00:00:00.000Z",
				entitlements: [],
			},
		});
	});

	it("rejects Google one-time purchase verification without product ids", async () => {
		const app = createApp({ env, googlePlayBillingService });
		const response = await testRequest(app, "/v1/purchases/verify", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				provider: "google",
				billingAccountId: "user_1",
				purchaseKind: "consumable",
				purchaseToken: "purchase_token_1",
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "INVALID_REQUEST",
				message: "Invalid purchase verification body",
				requestId: expect.any(String),
			},
		});
	});

	it("returns provider-not-configured for Google purchase verification without Google service", async () => {
		const app = createApp({ env });
		const response = await testRequest(app, "/v1/purchases/verify", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				provider: "google",
				billingAccountId: "user_1",
				purchaseKind: "subscription",
				purchaseToken: "purchase_token_1",
			}),
		});

		expect(response.status).toBe(501);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "BILLING_PROVIDER_NOT_CONFIGURED",
				message: "Google Play provider is not configured",
				requestId: expect.any(String),
			},
		});
	});

	it("returns provider-not-configured for Apple purchase verification without Apple service", async () => {
		const app = createApp({ env });
		const response = await testRequest(app, "/v1/purchases/verify", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				provider: "apple",
				billingAccountId: "user_1",
				transactionId: "200000000000001",
			}),
		});

		expect(response.status).toBe(501);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "BILLING_PROVIDER_NOT_CONFIGURED",
				message: "Apple StoreKit provider is not configured",
				requestId: expect.any(String),
			},
		});
	});

	it("records purchase verification failures with metrics and logs", async () => {
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const app = createApp({
			env,
			metrics,
			logger,
			appleStoreKitService: {
				...appleStoreKitService,
				verifyPurchase() {
					throw new BillingError(
						"Apple transaction was rejected",
						"APPLE_TRANSACTION_INVALID",
						400,
					);
				},
			},
		});

		const response = await testRequest(app, "/v1/purchases/verify", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				provider: "apple",
				billingAccountId: "user_1",
				transactionId: "200000000000001",
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "APPLE_TRANSACTION_INVALID",
				message: "Apple transaction was rejected",
				requestId: expect.any(String),
			},
		});
		expect(metrics.renderPrometheus()).toContain(
			'billing_verification_failures_total{code="APPLE_TRANSACTION_INVALID",provider="apple"} 1',
		);
		expect(metrics.renderPrometheus()).toContain(
			'billing_provider_operations_total{code="APPLE_TRANSACTION_INVALID",operation="purchase_verification",provider="apple",result="failed"} 1',
		);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toBe("Purchase verification failed");
		expect(errors[0]?.context).toEqual({
			provider: "apple",
			code: "APPLE_TRANSACTION_INVALID",
			projectKey: "acme",
		});
	});

	it("preserves purchase verification errors when observability fails", async () => {
		const app = createApp({
			env,
			metrics: createThrowingMetrics(),
			logger: createThrowingLogger(),
			appleStoreKitService: {
				...appleStoreKitService,
				verifyPurchase() {
					throw new BillingError(
						"Apple transaction was rejected",
						"APPLE_TRANSACTION_INVALID",
						400,
					);
				},
			},
		});

		const response = await testRequest(app, "/v1/purchases/verify", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				provider: "apple",
				billingAccountId: "user_1",
				transactionId: "200000000000001",
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "APPLE_TRANSACTION_INVALID",
				message: "Apple transaction was rejected",
				requestId: expect.any(String),
			},
		});
	});

	it("accepts public Apple webhooks without API key auth", async () => {
		const app = createApp({ env, appleStoreKitService });
		const response = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ signedPayload: "signed-notification" }),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: {
				status: "processed",
				entitlements: {
					billingAccountId: "user_1",
					generatedAt: "2026-05-31T00:00:00.000Z",
					entitlements: [],
				},
			},
		});
	});

	it("accepts public Google webhooks without API key auth", async () => {
		const app = createApp({ env, googlePlayBillingService });
		const response = await testRequest(app, "/v1/projects/acme/webhooks/google", {
			method: "POST",
			headers: {
				authorization: "Bearer google-oidc-token",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				message: { data: "abc", messageId: "message_1" },
				subscription: "sub",
			}),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			data: {
				processed: true,
				eventType: "SUBSCRIPTION_PURCHASED",
				messageId: "message_1",
				entitlements: {
					billingAccountId: "user_1",
					generatedAt: "2026-05-31T00:00:00.000Z",
					entitlements: [],
				},
			},
		});
	});

	it("rejects invalid Google webhook bodies before calling the service", async () => {
		let called = false;
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const app = createApp({
			env,
			metrics,
			logger,
			googlePlayBillingService: {
				...googlePlayBillingService,
				handleRtdn() {
					called = true;
					return Promise.resolve({
						processed: false,
						eventType: "TEST",
						messageId: "message_1",
						entitlements: null,
					});
				},
			},
		});

		const response = await testRequest(app, "/v1/projects/acme/webhooks/google", {
			method: "POST",
			headers: {
				authorization: "Bearer google-oidc-token",
				"content-type": "application/json",
			},
			body: JSON.stringify({}),
		});

		expect(response.status).toBe(400);
		expect(called).toBe(false);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "INVALID_REQUEST",
				message: "Invalid Google webhook body",
				requestId: expect.any(String),
			},
		});
		expect(metrics.renderPrometheus()).toContain(
			'billing_webhook_failures_total{code="INVALID_REQUEST",provider="google"} 1',
		);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toBe("Google webhook failed");
		expect(errors[0]?.context).toEqual({
			provider: "google",
			code: "INVALID_REQUEST",
			projectKey: "acme",
		});
	});

	it("rejects Google webhooks without bearer tokens before body validation", async () => {
		let called = false;
		const app = createApp({
			env,
			googlePlayBillingService: {
				...googlePlayBillingService,
				handleRtdn() {
					called = true;
					return Promise.resolve({
						processed: false,
						eventType: "TEST",
						messageId: "message_1",
						entitlements: null,
					});
				},
			},
		});

		const response = await testRequest(app, "/v1/projects/acme/webhooks/google", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{",
		});

		expect(response.status).toBe(401);
		expect(called).toBe(false);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "GOOGLE_PLAY_RTDN_UNAUTHORIZED",
				message: "Google Pub/Sub push token is required",
				requestId: expect.any(String),
			},
		});
	});

	it("records Apple webhook failures with metrics and logs", async () => {
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const app = createApp({ env, appleStoreKitService, metrics, logger });

		const response = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "INVALID_REQUEST",
				message: "Invalid Apple webhook body",
				requestId: expect.any(String),
			},
		});
		expect(metrics.renderPrometheus()).toContain(
			'billing_webhook_failures_total{code="INVALID_REQUEST",provider="apple"} 1',
		);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toBe("Apple webhook failed");
		expect(errors[0]?.context).toEqual({
			provider: "apple",
			code: "INVALID_REQUEST",
			projectKey: "acme",
		});
	});

	it("exports runtime metrics by default on both metrics endpoints", async () => {
		const app = createApp({ env });
		const unauthorized = await testRequest(app, "/v1/admin/metrics");
		expect(unauthorized.status).toBe(401);
		const missingOperator = await testRequest(app, "/v1/admin/metrics", {
			headers: { authorization: "Bearer secret" },
		});
		expect(missingOperator.status).toBe(403);
		for (const path of ["/metrics", "/v1/admin/metrics"]) {
			const response = await testRequest(app, path, {
				headers:
					path === "/metrics"
						? {}
						: {
								authorization: "Bearer secret",
								"x-billing-operator-key": "operator-secret-key",
							},
			});
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("text/plain; version=0.0.4");
			const text = await response.text();
			expect(text).toContain("# TYPE process_cpu_seconds_total counter");
			expect(text).toContain("process_resident_memory_bytes ");
			expect(text).toContain(`bun_version_info{version="${Bun.version}"} 1`);
		}
	});

	it("combines injected synchronous billing metrics with runtime metrics on both endpoints", async () => {
		const metrics = createInMemoryBillingMetrics();
		metrics.increment("billing_webhook_failures_total", {
			provider: "apple",
			code: "INVALID_REQUEST",
		});
		const app = createApp({ env, metrics });

		const unauthorized = await testRequest(app, "/v1/admin/metrics");
		expect(unauthorized.status).toBe(401);
		const publicResponse = await testRequest(app, "/metrics");
		expect(publicResponse.status).toBe(200);
		expect(publicResponse.headers.get("content-type")).toBe("text/plain; version=0.0.4");
		const publicText = await publicResponse.text();
		expect(publicText).toContain("# TYPE process_cpu_seconds_total counter");
		expect(publicText).toContain(
			'billing_webhook_failures_total{code="INVALID_REQUEST",provider="apple"} 1\n',
		);

		const response = await testRequest(app, "/v1/admin/metrics", {
			headers: {
				authorization: "Bearer secret",
				"x-billing-operator-key": "operator-secret-key",
			},
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/plain; version=0.0.4");
		const adminText = await response.text();
		expect(adminText).toContain("# TYPE process_cpu_seconds_total counter");
		expect(adminText).toContain(
			'billing_webhook_failures_total{code="INVALID_REQUEST",provider="apple"} 1\n',
		);
	});

	it("verifies Google webhook authorization before body validation", async () => {
		let authorizationChecked = false;
		let called = false;
		const app = createApp({
			env,
			googlePlayBillingService: {
				...googlePlayBillingService,
				verifyRtdnAuthorization() {
					authorizationChecked = true;
					throw new BillingError(
						"Google Pub/Sub push token is invalid",
						"GOOGLE_PLAY_RTDN_UNAUTHORIZED",
						401,
					);
				},
				handleRtdn() {
					called = true;
					return Promise.resolve({
						processed: false,
						eventType: "TEST",
						messageId: "message_1",
						entitlements: null,
					});
				},
			},
		});

		const response = await testRequest(app, "/v1/projects/acme/webhooks/google", {
			method: "POST",
			headers: {
				authorization: "Bearer invalid-google-token",
				"content-type": "application/json",
			},
			body: "{",
		});

		expect(response.status).toBe(401);
		expect(authorizationChecked).toBe(true);
		expect(called).toBe(false);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "GOOGLE_PLAY_RTDN_UNAUTHORIZED",
				message: "Google Pub/Sub push token is invalid",
				requestId: expect.any(String),
			},
		});
	});

	it("answers a Google connection without push settings like an unknown project", async () => {
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		let called = false;
		const app = createApp({
			env,
			metrics,
			logger,
			googlePlayBillingService: {
				...googlePlayBillingService,
				// What the real service does for a connection saved without its push settings.
				verifyRtdnAuthorization: (authorizationHeader) =>
					verifyGooglePubSubAuthorization(
						{ authorizationHeader },
						{
							packageName: "com.acme.app",
							serviceAccountCredentials: {},
							obfuscatedAccountIdSecret: "account-link-secret",
							previousObfuscatedAccountIdSecrets: [],
							rtdnAudience: null,
							rtdnServiceAccountEmail: null,
							rtdnAuthorizedParty: null,
							enablePublisherMutations: false,
						},
					),
				handleRtdn() {
					called = true;
					return Promise.reject(new Error("an unverified push must not be handled"));
				},
			},
		});
		const push = async (projectKey: string) => {
			const response = await testRequest(app, `/v1/projects/${projectKey}/webhooks/google`, {
				method: "POST",
				headers: { authorization: "Bearer any-token", "content-type": "application/json" },
				body: "{}",
			});
			const body = (await response.json()) as {
				success: boolean;
				error: { code: string; message: string; requestId?: string };
			};
			delete body.error.requestId;
			return { status: response.status, body };
		};

		const known = await push("acme");
		expect(known).toEqual({
			status: 401,
			body: {
				success: false,
				error: {
					code: "GOOGLE_PLAY_RTDN_UNAUTHORIZED",
					message: "Google Pub/Sub push token is invalid",
				},
			},
		});
		expect(await push("unknown-project")).toEqual(known);
		expect(called).toBe(false);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.context).toEqual({
			provider: "google",
			code: "BILLING_PROVIDER_NOT_CONFIGURED",
			projectKey: "acme",
		});
		expect(errors[0]?.error).toMatchObject({
			message: "googlePlay.rtdnAudience is required for Google Play RTDN",
		});
		expect(metrics.renderPrometheus()).toContain(
			'billing_webhook_failures_total{code="BILLING_PROVIDER_NOT_CONFIGURED",provider="google"} 1',
		);
	});

	it("rejects oversized public webhook bodies", async () => {
		const app = createApp({ env, appleStoreKitService });
		const response = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": String(300 * 1024),
			},
			body: JSON.stringify({ signedPayload: "signed-notification" }),
		});

		expect(response.status).toBe(413);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "REQUEST_BODY_TOO_LARGE",
				message: "Request body is too large",
				requestId: expect.any(String),
			},
		});
	});

	it("rejects invalid Apple webhook bodies before calling the service", async () => {
		let called = false;
		const app = createApp({
			env,
			appleStoreKitService: {
				...appleStoreKitService,
				handleNotification() {
					called = true;
					return Promise.resolve({ status: "ignored" as const, entitlements: null });
				},
			},
		});

		const response = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ signedPayload: "" }),
		});

		expect(response.status).toBe(400);
		expect(called).toBe(false);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "INVALID_REQUEST",
				message: "Invalid Apple webhook body",
				requestId: expect.any(String),
			},
		});
	});

	it("answers Apple payloads the real verifier rejects with 400 and records nothing", async () => {
		const writes: string[] = [];
		const repository = {
			getOrCreateProviderCustomerToken() {
				writes.push("token");
				return Promise.resolve("token");
			},
			recordStoreKitTransactionAndEnqueueProjection() {
				writes.push("record");
				return Promise.reject(new Error("must not record"));
			},
		};
		const client = new AppleStoreKitClient(
			buildAppleStoreKitConfig({
				bundleId: "com.acme.app",
				appAppleId: null,
				issuerId: "issuer",
				keyId: "KEYID12345",
				privateKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" })
					.privateKey.export({ type: "pkcs8", format: "pem" })
					.toString(),
				environment: "sandbox",
				enableOnlineChecks: false,
				rootCertificatesDir: null,
			}),
		);
		const app = createApp({
			env,
			appleStoreKitService: new AppleStoreKitService({
				bundleId: "com.acme.app",
				environment: "sandbox",
				client,
				repository,
			}),
		});
		const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const payloads = [
			"not-a-jws",
			`${encode({ alg: "none" })}.${encode({ notificationType: "DID_RENEW" })}.`,
		];

		for (const signedPayload of payloads) {
			const response = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ signedPayload }),
			});

			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				success: false,
				error: {
					code: "APPLE_SIGNED_DATA_INVALID",
					message: "Apple signed data failed verification",
					requestId: expect.any(String),
				},
			});
		}
		expect(writes).toEqual([]);
	});

	it("answers an Apple notification for another environment with 400", async () => {
		const app = createApp({
			env,
			appleStoreKitService: new AppleStoreKitService({
				bundleId: "com.acme.app",
				environment: "sandbox",
				client: {
					verifyTransaction: () => Promise.reject(new Error("unused")),
					getLatestSubscriptionStatus: () => Promise.reject(new Error("unused")),
					verifyNotification: () =>
						Promise.resolve({
							environment: "production" as const,
							notification: {
								notificationType: "DID_RENEW",
								notificationUUID: "notification_1",
								data: { bundleId: "com.acme.app", environment: "Production" },
							},
							transaction: null,
							renewalInfo: null,
						}),
				},
				repository: {
					getOrCreateProviderCustomerToken: () => Promise.reject(new Error("unused")),
					recordStoreKitTransactionAndEnqueueProjection: () =>
						Promise.reject(new Error("must not record")),
				},
			}),
		});

		const response = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ signedPayload: "signed-notification" }),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "APPLE_SIGNED_DATA_INVALID",
				message: "Apple notification belongs to another environment",
				requestId: expect.any(String),
			},
		});
	});

	it("limits purchase verification requests by the verify route limit", async () => {
		const app = createApp({
			env: withRateLimit({ verifyLimit: 1 }),
			appleStoreKitService,
		});
		const request = {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"content-type": "application/json",
				"x-forwarded-for": "203.0.113.10",
			},
			body: JSON.stringify({
				provider: "apple",
				billingAccountId: "user_1",
				transactionId: "200000000000001",
			}),
		};

		const allowed = await testRequest(app, "/v1/purchases/verify", request);
		const limited = await testRequest(app, "/v1/purchases/verify", request);

		expect(allowed.status).toBe(200);
		expect(limited.status).toBe(429);
		expect(limited.headers.get("ratelimit-remaining")).toBe("0");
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

	it("rejects oversized purchase verification bodies before provider work", async () => {
		let called = false;
		const app = createApp({
			env,
			appleStoreKitService: {
				...appleStoreKitService,
				verifyPurchase() {
					called = true;
					return Promise.resolve({
						billingAccountId: "user_1",
						generatedAt: "2026-05-31T00:00:00.000Z",
						entitlements: [],
					});
				},
			},
		});

		const response = await testRequest(app, "/v1/purchases/verify", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				provider: "apple",
				billingAccountId: "user_1",
				transactionId: "2".repeat(300_000),
			}),
		});

		expect(response.status).toBe(413);
		expect(called).toBe(false);
		expect(await response.json()).toEqual({
			success: false,
			error: {
				code: "REQUEST_BODY_TOO_LARGE",
				message: "Request body is too large",
				requestId: expect.any(String),
			},
		});
	});

	it("limits public webhooks by IP and path with separate Apple, Google, and Stripe buckets", async () => {
		let projectResolutionCalls = 0;
		const resolver = projectContextResolver();
		const app = createApp({
			env: withRateLimit({ webhookLimit: 1 }),
			appleStoreKitService,
			googlePlayBillingService,
			stripeBillingService,
			projectContextResolver: {
				resolveCredential: (credential) => resolver.resolveCredential(credential),
				resolveInstanceKey: async (projectInstanceKey) => {
					projectResolutionCalls += 1;
					return await resolver.resolveInstanceKey(projectInstanceKey);
				},
				resolveInstanceId: (projectInstanceId) => resolver.resolveInstanceId(projectInstanceId),
			},
		});

		const appleHeaders = {
			"content-type": "application/json",
			"x-forwarded-for": "203.0.113.20",
		};
		const googleHeaders = {
			authorization: "Bearer google-oidc-token",
			"content-type": "application/json",
			"x-forwarded-for": "203.0.113.20",
		};
		const stripeHeaders = {
			"stripe-signature": "t=123,v1=abc",
			"x-forwarded-for": "203.0.113.20",
		};

		const appleAllowed = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: appleHeaders,
			body: JSON.stringify({ signedPayload: "signed-notification" }),
		});
		const googleAllowed = await testRequest(app, "/v1/projects/acme/webhooks/google", {
			method: "POST",
			headers: googleHeaders,
			body: JSON.stringify({
				message: { data: "abc", messageId: "message_1" },
				subscription: "sub",
			}),
		});
		const stripeAllowed = await testRequest(app, "/v1/projects/acme/webhooks/stripe", {
			method: "POST",
			headers: stripeHeaders,
			body: JSON.stringify({
				id: "evt_test",
				type: "checkout.session.completed",
				data: { object: {} },
			}),
		});
		const appleLimited = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: appleHeaders,
			body: JSON.stringify({ signedPayload: "signed-notification" }),
		});
		const stripeLimited = await testRequest(app, "/v1/projects/acme/webhooks/stripe", {
			method: "POST",
			headers: stripeHeaders,
			body: JSON.stringify({
				id: "evt_test",
				type: "checkout.session.completed",
				data: { object: {} },
			}),
		});

		expect(appleAllowed.status).toBe(200);
		expect(googleAllowed.status).toBe(200);
		expect(stripeAllowed.status).toBe(200);
		expect(appleLimited.status).toBe(429);
		expect(stripeLimited.status).toBe(429);
		expect(projectResolutionCalls).toBe(3);
		expect(await appleLimited.json()).toEqual({
			success: false,
			error: {
				code: "RATE_LIMITED",
				message: "Too many requests",
				requestId: expect.any(String),
				retryAfter: expect.any(Number),
			},
		});
		expect(await stripeLimited.json()).toEqual({
			success: false,
			error: {
				code: "RATE_LIMITED",
				message: "Too many requests",
				requestId: expect.any(String),
				retryAfter: expect.any(Number),
			},
		});
	});

	it("uses Cloudflare IP before x-forwarded-for when keying app route limits", async () => {
		const app = createApp({
			env: withRateLimit({ webhookLimit: 1, trustProxyHeaders: true }),
			appleStoreKitService,
		});

		const first = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-forwarded-for": "203.0.113.30, 198.51.100.10",
				"cf-connecting-ip": "198.51.100.20",
			},
			body: JSON.stringify({ signedPayload: "signed-notification" }),
		});
		const sameFirstIp = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-forwarded-for": "203.0.113.31, 198.51.100.99",
				"cf-connecting-ip": "198.51.100.20",
			},
			body: JSON.stringify({ signedPayload: "signed-notification" }),
		});
		const differentCloudflareIp = await testRequest(app, "/v1/projects/acme/webhooks/apple", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-forwarded-for": "203.0.113.30, 198.51.100.10",
				"cf-connecting-ip": "198.51.100.21",
			},
			body: JSON.stringify({ signedPayload: "signed-notification" }),
		});

		expect(first.status).toBe(200);
		expect(sameFirstIp.status).toBe(429);
		expect(differentCloudflareIp.status).toBe(200);
	});

	it("authenticates admin routes before consuming admin rate limits", async () => {
		const metrics = createInMemoryBillingMetrics();
		const app = createApp({
			env: withRateLimit({ adminLimit: 1 }),
			metrics,
		});

		const unauthorized = await testRequest(app, "/v1/admin/metrics", {
			headers: { "x-forwarded-for": "203.0.113.40" },
		});
		const allowed = await testRequest(app, "/v1/admin/metrics", {
			headers: {
				authorization: "Bearer secret",
				"x-billing-operator-key": "operator-secret-key",
				"x-forwarded-for": "203.0.113.40",
			},
		});
		const limited = await testRequest(app, "/v1/admin/metrics", {
			headers: {
				authorization: "Bearer secret",
				"x-billing-operator-key": "operator-secret-key",
				"x-forwarded-for": "203.0.113.40",
			},
		});

		expect(unauthorized.status).toBe(401);
		expect(unauthorized.headers.get("ratelimit-remaining")).toBeNull();
		expect(allowed.status).toBe(200);
		expect(limited.status).toBe(429);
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

	it("does not expose the retired project provisioning route", async () => {
		const app = createApp({ env });
		const response = await testRequest(app, "/v1/admin/projects", {
			method: "POST",
			headers: { authorization: "Bearer secret", "content-type": "application/json" },
			body: JSON.stringify({ name: "Acme" }),
		});

		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({
			success: false,
			error: { code: "NOT_FOUND", message: "Route not found", requestId: expect.any(String) },
		});
	});
});
