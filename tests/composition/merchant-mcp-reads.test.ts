import { describe, expect, it } from "bun:test";
import type { AdminBillingReader, AdminCustomerDetail } from "../../src/admin/types";
import type { ProviderOperation } from "../../src/billing/provider-operations";
import type { RefundRequest } from "../../src/billing/refunds";
import { createMerchantBillingPort } from "../../src/composition/merchant-billing";
import { createMerchantMcpReads } from "../../src/composition/merchant-mcp-reads";
import type { BillingRepository } from "../../src/db/repository";
import type { StripeBillingAccountSummary } from "../../src/db/repository/types";
import type {
	WebhookDeliveryRecord,
	WebhookEndpointRecord,
	WebhookEndpointServiceLike,
} from "../../src/events/endpoints";
import type { ProviderCapabilityReads } from "../../src/providers/capability-read-types";
import { projectContextResolver, projectInstanceContext } from "../helpers/project-context";

const project = projectInstanceContext("acme");
const target = { projectKey: "acme", environment: "production" as const };
const customerId = "33333333-3333-4333-8333-333333333333";
const operationId = "44444444-4444-4444-8444-444444444444";
const endpointId = "55555555-5555-4555-8555-555555555555";
const deliveryId = "66666666-6666-4666-8666-666666666666";
const accountId = "account-1";
const now = "2026-01-01T00:00:00.000Z";

const customerDetail: AdminCustomerDetail = {
	customer: {
		id: customerId,
		projectKey: "acme",
		billingAccountId: accountId,
		email: "payer@example.com",
		metadata: { plan: "pro" },
		createdAt: now,
		updatedAt: now,
	},
	entitlementSnapshot: {
		billingAccountId: accountId,
		entitlements: [],
		generatedAt: now,
	},
	providerCustomers: [],
	activeSubscriptions: [],
	recentPurchases: [],
	recentStoreEvents: [],
	recentProjectionJobs: [],
};

const endpoint: WebhookEndpointRecord = {
	id: endpointId,
	url: "https://hooks.example.com/events",
	description: "receiver",
	eventTypes: [],
	enabled: true,
	disabledReason: null,
	secretGeneration: 1,
	previousSecretExpiresAt: null,
	failingSince: null,
	createdBy: "merchant:principal",
	createdAt: now,
	updatedAt: now,
};

const delivery: WebhookDeliveryRecord = {
	id: deliveryId,
	endpointId,
	eventId: "77777777-7777-4777-8777-777777777777",
	eventType: "invoice.paid",
	billingAccountId: accountId,
	status: "failed",
	attempts: 3,
	nextAttemptAt: null,
	lastError: "HTTP 500",
	lastStatusCode: 500,
	lastAttemptAt: now,
	deliveredAt: null,
	occurredAt: now,
	createdAt: now,
};

const billingAccount: StripeBillingAccountSummary = {
	schemaVersion: 1,
	customerExists: true,
	subscriptions: [],
	recentInvoices: [],
};

const refund: RefundRequest = {
	id: operationId,
	billingAccountId: accountId,
	provider: "stripe",
	targetKind: "purchase",
	externalInvoiceId: null,
	purchaseId: null,
	providerPaymentId: "pi_test",
	amountMinor: 100,
	currency: "usd",
	mode: "full",
	basis: "full",
	cancelImmediately: false,
	reason: "requested",
	status: "succeeded",
	providerRefundId: "re_test",
	failureCode: null,
	providerIdempotencyKey: "provider-key-secret",
	createdAt: now,
	updatedAt: now,
	completedAt: now,
};

const providerOperation: ProviderOperation = {
	id: operationId,
	billingAccountId: accountId,
	provider: "stripe",
	providerAccountId: "acct_secret",
	connectionVersionId: "connection-secret",
	idempotencyKey: "idempotency-secret",
	resourceKey: "resource",
	operation: "refund.issue",
	requestHash: "hash-secret",
	request: { secret: "request-secret" },
	status: "succeeded",
	attempts: 1,
	result: { secret: "result-secret" },
	providerObjectId: "re_test",
	errorCode: null,
	createdAt: now,
	updatedAt: now,
};

const emptyPage = { items: [], nextCursor: null };
const webhooks: WebhookEndpointServiceLike = {
	async createEndpoint() {
		throw new Error("unused");
	},
	async listEndpoints() {
		return [endpoint];
	},
	async getEndpoint() {
		return endpoint;
	},
	async updateEndpoint() {
		throw new Error("unused");
	},
	async deleteEndpoint() {
		throw new Error("unused");
	},
	async rotateSecret() {
		throw new Error("unused");
	},
	async sendTestEvent() {
		throw new Error("unused");
	},
	async replay() {
		throw new Error("unused");
	},
	async listDeliveries() {
		return { items: [delivery], nextCursor: null };
	},
	async retryDelivery() {
		throw new Error("unused");
	},
};

const reader: AdminBillingReader = {
	async getCustomerByBillingAccountId() {
		return customerDetail;
	},
	async getCustomerById() {
		return customerDetail;
	},
	async searchCustomers() {
		return emptyPage;
	},
	async listPurchases() {
		return emptyPage;
	},
	async listSubscriptions() {
		return emptyPage;
	},
	async listStoreEvents() {
		return emptyPage;
	},
	async getStoreEvent() {
		throw new Error("unused");
	},
	async listProjectionJobs() {
		return emptyPage;
	},
	async listCatalogProducts() {
		return emptyPage;
	},
	async listCatalogStoreProducts() {
		return emptyPage;
	},
	async getStatsSummary() {
		throw new Error("unused");
	},
};

const repository = {
	async listProjectUsageEvents() {
		return emptyPage;
	},
	async getUsageSeries() {
		return {
			nextCursor: "series-next",
			retainedFrom: "2026-01-01T03:00:00.000Z",
			items: [
				{
					periodStart: "2026-01-01T00:00:00.000Z",
					featureKey: "tokens",
					featureUnit: "credits",
					groupValue: false,
					quantity: "2",
					walletQuantity: "2",
					eventCount: 1,
				},
			],
		};
	},
	refundRequests: {
		async listRefundRequests() {
			return [refund];
		},
	},
	providerOperations: {
		async get() {
			return providerOperation;
		},
	},
	referrals: {
		async listAccountReferrals() {
			return emptyPage;
		},
	},
} as unknown as BillingRepository;

const port = createMerchantBillingPort({
	repository,
	reader,
	resolver: projectContextResolver({ contexts: [project] }),
	providers: {
		appleStoreKitService: async () => null,
		googlePlayBillingService: async () => null,
		stripeBillingService: async () => ({
			async createCheckoutSession() {
				throw new Error("unused");
			},
			async createPortalSession() {
				throw new Error("unused");
			},
			async getCheckoutSessionStatus() {
				throw new Error("unused");
			},
			async handleWebhook() {
				throw new Error("unused");
			},
			async getBillingAccount() {
				return billingAccount;
			},
		}),
		paddleBillingService: async () => null,
	},
	capabilityReads: {} as ProviderCapabilityReads,
	webhooks,
});

const reads = createMerchantMcpReads(port, async () => ({
	projectInstanceId: project.projectInstanceId,
	actor: "merchant:principal",
}));

const visibleCustomer = Object.fromEntries(
	Object.entries(customerDetail.customer).filter(([key]) => key !== "email" && key !== "metadata"),
);
const visibleRefund = Object.fromEntries(
	Object.entries(refund).filter(([key]) => key !== "providerIdempotencyKey"),
);
const visibleEndpoint = {
	id: endpoint.id,
	url: endpoint.url,
	description: endpoint.description,
	eventTypes: endpoint.eventTypes,
	enabled: endpoint.enabled,
	disabledReason: endpoint.disabledReason,
	failingSince: endpoint.failingSince,
	createdBy: endpoint.createdBy,
	createdAt: endpoint.createdAt,
	updatedAt: endpoint.updatedAt,
};

describe("merchant MCP reads through the real merchant billing port", () => {
	it("accepts every schema against the real parsers and preserves real envelopes", async () => {
		expect(await reads.read("get_customer_detail", { ...target, customerId })).toEqual({
			customer: visibleCustomer,
			entitlementSnapshot: customerDetail.entitlementSnapshot,
			providerCustomers: [],
			activeSubscriptions: [],
			recentPurchases: [],
			recentStoreEvents: [],
			recentProjectionJobs: [],
		});

		const purchases = await reads.read("list_customer_purchases", {
			...target,
			customerId,
			provider: "stripe",
			channel: "web",
			billingAccountId: accountId,
			productKey: "tokens",
			entitlementKey: "tokens",
			from: "2026-01-01",
			to: "2026-01-02",
			purchaseKind: "subscription",
			status: "completed",
			transactionId: "tx",
			orderId: "order",
			limit: 10,
		});
		expect(purchases).toEqual({ data: [], nextCursor: null });

		expect(
			await reads.read("list_customer_subscriptions", {
				...target,
				customerId,
				status: "active",
				needsAttention: true,
			}),
		).toEqual({ data: [], nextCursor: null });
		expect(
			await reads.read("list_customer_store_events", {
				...target,
				customerId,
				processingStatus: "failed",
				eventType: "invoice.paid",
				externalEventId: "evt_1",
			}),
		).toEqual({ data: [], nextCursor: null });
		expect(
			await reads.read("list_customer_projection_jobs", {
				...target,
				customerId,
				status: "failed",
				reason: "provider_webhook",
			}),
		).toEqual({ data: [], nextCursor: null });
		expect(await reads.read("list_purchases", { ...target })).toEqual({
			data: [],
			nextCursor: null,
		});
		expect(await reads.read("list_subscriptions", { ...target })).toEqual({
			data: [],
			nextCursor: null,
		});
		expect(
			await reads.read("list_project_usage_events", {
				...target,
				billingAccountId: accountId,
				featureKey: "tokens",
				entityId: "entity",
				operation: "consume",
				from: "2026-01-01T00:00:00Z",
				to: "2026-01-02T00:00:00Z",
				limit: 10,
			}),
		).toEqual({ data: [], nextCursor: null });
		expect(await reads.read("list_catalog_products", { ...target })).toEqual({
			data: [],
			nextCursor: null,
		});
		expect(
			await reads.read("list_catalog_store_products", {
				...target,
				provider: "apple",
				channel: "ios",
				productKey: "tokens",
			}),
		).toEqual({ data: [], nextCursor: null });
		expect(
			await reads.read("get_billing_account", { ...target, billingAccountId: accountId }),
		).toEqual(billingAccount);
		expect(await reads.read("list_refunds", { ...target, billingAccountId: accountId })).toEqual([
			visibleRefund,
		]);
		expect(
			await reads.read("get_provider_operation", {
				...target,
				billingAccountId: accountId,
				operationId,
			}),
		).toEqual({
			id: operationId,
			provider: "stripe",
			operation: "refund.issue",
			status: "succeeded",
			providerObjectId: "re_test",
			errorCode: null,
			createdAt: now,
			updatedAt: now,
		});
		expect(
			await reads.read("get_usage_series", {
				...target,
				billingAccountId: accountId,
				featureKey: "tokens",
				from: "2026-01-01T00:00:00.000Z",
				to: "2026-01-02T00:00:00.000Z",
				interval: "month",
				groupBy: "dimension.spot",
				dimensions: { zone: null },
			}),
		).toEqual({
			data: [
				{
					periodStart: "2026-01-01T00:00:00.000Z",
					featureKey: "tokens",
					featureUnit: "credits",
					groupValue: false,
					quantity: "2",
					walletQuantity: "2",
					eventCount: 1,
				},
			],
			meta: {
				from: "2026-01-01T00:00:00.000Z",
				to: "2026-01-02T00:00:00.000Z",
				interval: "month",
				nextCursor: "series-next",
				retainedFrom: "2026-01-01T03:00:00.000Z",
			},
		});
		expect(
			await reads.read("list_account_referrals", {
				...target,
				billingAccountId: accountId,
				role: "referee",
				cursor: "77777777-7777-4777-8777-777777777777",
			}),
		).toEqual({ data: [], nextCursor: null });
		expect(await reads.read("list_webhook_endpoints", target)).toEqual([visibleEndpoint]);
		expect(await reads.read("get_webhook_endpoint", { ...target, endpointId })).toEqual(
			visibleEndpoint,
		);
		expect(await reads.read("list_webhook_deliveries", { ...target })).toEqual({
			data: [delivery],
			nextCursor: null,
		});
		expect(await reads.read("list_webhook_event_types", target)).toMatchObject({
			subscribable: expect.any(Array),
			deliverable: expect.any(Array),
		});
	});
});
