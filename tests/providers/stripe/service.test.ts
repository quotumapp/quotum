import { describe, expect, it, setSystemTime } from "bun:test";
import Stripe from "stripe";
import type { AutoTopupJob } from "../../../src/billing/auto-topup";
import type { UsageInvoiceJob } from "../../../src/billing/recurring";
import type {
	ProviderSubscriptionReconciliationRow,
	StoreEventReplayJobRow,
	StripeRecordingResult,
	StripeRecurringCheckoutPlan,
	StripeReversalSkipReason,
	StripeSkipReason,
	StripeWebStoreProductRow,
} from "../../../src/db/repository";
import { IdentityConflictError } from "../../../src/db/repository/identity-conflicts";
import type { BillingLogger } from "../../../src/observability/logger";
import { STRIPE_LIVE_READ_ORDER_MARGIN_SECONDS } from "../../../src/providers/stripe/normalizer";
import { StripeBillingService } from "../../../src/providers/stripe/service";
import type { StripeCatalog } from "../../../src/providers/stripe/types";
import type { DeepPartial } from "../../helpers/deep-partial";

const config = {
	checkoutSuccessUrl: "https://app.acme.com/billing/success?session_id={CHECKOUT_SESSION_ID}",
	checkoutCancelUrl: "https://app.acme.com/billing",
	portalReturnUrl: "https://app.acme.com/account/billing",
};

const checkoutUrl = "https://checkout.stripe.com/c/pay/cs_123";
const portalUrl = "https://billing.stripe.com/session/bps_123";
const entitlementSnapshot = {
	billingAccountId: "user_1",
	generatedAt: "2026-06-01T00:00:00.000Z",
	entitlements: [],
};

function stripeProduct(
	overrides: Partial<StripeWebStoreProductRow> = {},
): StripeWebStoreProductRow {
	return {
		storeProductId: "store_product_credits_100",
		productId: "internal_product_credits_100",
		productKey: "credits_100",
		productType: "consumable",
		creditAmount: 100,
		externalProductId: "prod_stripe_credits_100",
		externalPriceId: "price_credits_100",
		billingPeriod: "one_time",
		billingPeriodCount: 1,
		currency: "usd",
		priceAmount: 499,
		...overrides,
	};
}

function serviceFixture(
	overrides: {
		config?: Partial<
			typeof config & {
				accountIdentity?: string | null;
				connectedAccountId?: string;
				connectedAccountLivemode?: boolean;
				taxMode?: "disabled" | "test" | "registered";
			}
		>;
		products?: Record<string, StripeWebStoreProductRow>;
		checkoutSession?: Partial<Stripe.Checkout.Session>;
		portalSession?: Partial<Stripe.BillingPortal.Session>;
		statusSession?: {
			id?: string;
			status?: string | null;
			payment_status?: string | null;
			client_reference_id?: string | null;
			customer_email?: string | null;
			customer_details?: { email?: string | null } | null;
			metadata?: Stripe.Metadata | null;
		};
		webhookEvent?: unknown;
		constructWebhookError?: unknown;
		paymentIntentError?: Error;
		retrieveCheckoutSessionError?: unknown;
		latestCharge?: string | null;
		expireRace?: boolean;
		retrievedSubscription?: Record<string, unknown>;
		recordingResult?: "processed" | "skipped" | "ignored";
		reversalSkipReason?: StripeReversalSkipReason;
		/** Why the purchase and subscription recordings skip, as the repository reports it. */
		recordingSkipReason?: StripeSkipReason;
		/** What linking a Stripe customer to a billing account throws. */
		linkError?: Error;
		/** How many unlink receipts the account has; absent leaves the repository without the count. */
		customerUnlinks?: number;
		logger?: BillingLogger;
		paymentInvoice?: string | Error;
		customerId?: string;
		existingCustomerId?: string | null;
		linkedCustomerId?: string;
		catalog?: StripeCatalog;
		recurringPlan?: StripeRecurringCheckoutPlan;
		defaultPaymentMethod?: string | null;
		finalizedInvoice?: Record<string, unknown>;
		activationInvoice?: Record<string, unknown>;
		paidInvoice?: Record<string, unknown>;
		payInvoiceError?: unknown;
		/** Database clock pinned for live reconciliation read ordering. */
		databaseNow?: Date;
	} = {},
) {
	const calls: unknown[] = [];
	const repositoryInputs: unknown[] = [];
	const checkoutRequestInputs: unknown[] = [];
	const products = overrides.products ?? {
		credits_100: stripeProduct(),
		premium_monthly: stripeProduct({
			storeProductId: "store_product_premium_monthly",
			productId: "internal_product_premium",
			productKey: "premium_monthly",
			productType: "subscription",
			creditAmount: 0,
			externalProductId: "prod_stripe_premium",
			externalPriceId: "price_premium_monthly",
			billingPeriod: "month",
			billingPeriodCount: 1,
			priceAmount: 999,
		}),
	};
	const checkoutSession = {
		id: "cs_123",
		url: checkoutUrl,
		...overrides.checkoutSession,
	} as Stripe.Checkout.Session;
	const portalSession = {
		id: "bps_123",
		url: portalUrl,
		...overrides.portalSession,
	} as Stripe.BillingPortal.Session;
	const statusSession = {
		id: "cs_123",
		status: "complete",
		payment_status: "paid",
		client_reference_id: "user_1",
		metadata: { billingAccountId: "user_1" },
		...overrides.statusSession,
	} as Stripe.Checkout.Session;
	const customerId = overrides.customerId ?? "cus_123";
	const existingCustomerId = overrides.existingCustomerId ?? null;
	const linkedCustomerId = overrides.linkedCustomerId;
	const recordingResult = (): StripeRecordingResult =>
		overrides.recordingSkipReason !== undefined
			? {
					processingStatus: "skipped",
					billingAccountId: null,
					entitlements: null,
					skipReason: overrides.recordingSkipReason,
				}
			: overrides.recordingResult === "skipped"
				? { processingStatus: "skipped", billingAccountId: null, entitlements: null }
				: overrides.recordingResult === "ignored"
					? { processingStatus: "ignored", billingAccountId: null, entitlements: null }
					: {
							processingStatus: "processed",
							billingAccountId: "user_1",
							entitlements: entitlementSnapshot,
						};

	const service = new StripeBillingService({
		config: { ...config, ...overrides.config },
		logger: overrides.logger,
		client: {
			retrieveInvoice: async () => overrides.activationInvoice,
			createCustomer(input) {
				calls.push({ method: "createCustomer", input });
				return Promise.resolve({ id: customerId } as Stripe.Customer);
			},
			createCheckoutSession(params) {
				calls.push({ method: "createCheckoutSession", params });
				return Promise.resolve(checkoutSession);
			},
			createPortalSession(params) {
				calls.push({ method: "createPortalSession", params });
				return Promise.resolve(portalSession);
			},
			async retrievePaymentIntent(id) {
				calls.push({ method: "retrievePaymentIntent", id });
				if (overrides.paymentIntentError) throw overrides.paymentIntentError;
				return {
					id,
					latest_charge: overrides.latestCharge === undefined ? "ch_123" : overrides.latestCharge,
				};
			},
			async findInvoiceIdForPaymentIntent(paymentIntentId) {
				calls.push({ method: "findInvoiceIdForPaymentIntent", paymentIntentId });
				if (overrides.paymentInvoice instanceof Error) throw overrides.paymentInvoice;
				return overrides.paymentInvoice ?? null;
			},
			retrieveCheckoutSession(sessionId) {
				calls.push({ method: "retrieveCheckoutSession", sessionId });
				if (overrides.retrieveCheckoutSessionError !== undefined) {
					return Promise.reject(overrides.retrieveCheckoutSessionError);
				}
				return Promise.resolve(statusSession);
			},
			expireCheckoutSession(sessionId) {
				calls.push({ method: "expireCheckoutSession", sessionId });
				if (overrides.expireRace) {
					statusSession.status = "complete";
					statusSession.payment_status = "paid";
					throw new Error("Already completed");
				}
				statusSession.status = "expired";
				return Promise.resolve(statusSession);
			},
			constructWebhookEvent(rawBody, signature) {
				calls.push({ method: "constructWebhookEvent", rawBody, signature });
				if (overrides.constructWebhookError !== undefined) {
					throw overrides.constructWebhookError;
				}

				return (
					overrides.webhookEvent ??
					stripeEvent("checkout.session.completed", checkoutSessionObject())
				);
			},
			retrieveSubscription(subscriptionId) {
				calls.push({ method: "retrieveSubscription", subscriptionId });
				return Promise.resolve(overrides.retrievedSubscription ?? subscriptionObject());
			},
			createSubscription() {
				return Promise.reject(new Error("subscriptions.create is not used in this test"));
			},
			listCustomerSubscriptions() {
				return Promise.resolve([]);
			},
			retrieveDefaultPaymentMethod(stripeCustomerId) {
				calls.push({ method: "retrieveDefaultPaymentMethod", stripeCustomerId });
				return Promise.resolve(
					overrides.defaultPaymentMethod === undefined
						? "pm_default"
						: overrides.defaultPaymentMethod,
				);
			},
			updateSubscription(subscriptionId, params, idempotencyKey) {
				calls.push({ method: "updateSubscription", subscriptionId, params, idempotencyKey });
				return Promise.resolve({ id: subscriptionId });
			},
			createInvoice(params, idempotencyKey) {
				calls.push({ method: "createInvoice", params, idempotencyKey });
				return Promise.resolve({ id: "in_usage" });
			},
			addInvoiceLines(invoiceId, params, idempotencyKey) {
				calls.push({ method: "addInvoiceLines", invoiceId, params, idempotencyKey });
				return Promise.resolve({});
			},
			finalizeInvoice(invoiceId, idempotencyKey) {
				calls.push({ method: "finalizeInvoice", invoiceId, idempotencyKey });
				return Promise.resolve(
					overrides.finalizedInvoice ?? {
						id: invoiceId,
						status: "open",
						total: 500,
						amount_paid: 0,
						currency: "usd",
						payments: { data: [] },
					},
				);
			},
			sendInvoice(invoiceId, idempotencyKey) {
				calls.push({ method: "sendInvoice", invoiceId, idempotencyKey });
				return Promise.resolve({ id: invoiceId, status: "open" });
			},
			payInvoice(invoiceId, idempotencyKey) {
				calls.push({ method: "payInvoice", invoiceId, idempotencyKey });
				if (overrides.payInvoiceError !== undefined) throw overrides.payInvoiceError;
				return Promise.resolve(
					overrides.paidInvoice ?? {
						id: invoiceId,
						status: "paid",
						total: 500,
						amount_paid: 500,
						currency: "usd",
						payments: {
							data: [{ payment: { type: "payment_intent", payment_intent: "pi_topup" } }],
						},
					},
				);
			},
			voidInvoice(invoiceId, idempotencyKey) {
				calls.push({ method: "voidInvoice", invoiceId, idempotencyKey });
				return Promise.resolve({ id: invoiceId, status: "void" });
			},
		},
		repository: {
			listStripeCatalog() {
				return Promise.resolve(
					overrides.catalog ?? {
						schemaVersion: 1 as const,
						plans: [],
						oneTimePurchases: [],
					},
				);
			},
			getStripeBillingAccountSummary() {
				return Promise.resolve({
					schemaVersion: 1 as const,
					customerExists: false,
					subscriptions: [],
					recentInvoices: [],
				});
			},
			prepareStripeCheckoutRequest(input) {
				checkoutRequestInputs.push(input);
				return Promise.resolve({
					status: "creating" as const,
					externalSessionId: null,
					sessionUrl: null,
				});
			},
			completeStripeCheckoutRequest(input) {
				return Promise.resolve({
					status: "created" as const,
					externalSessionId: input.externalSessionId,
					sessionUrl: input.sessionUrl,
				});
			},
			getStripeWebStoreProductByKey(productKey) {
				calls.push({ method: "getStripeWebStoreProductByKey", productKey });
				const product = products[productKey];
				if (product === undefined) {
					throw new Error(`Missing product ${productKey}`);
				}
				return Promise.resolve(product);
			},
			getStripeRecurringCheckoutPlanByKey() {
				if (overrides.recurringPlan === undefined) throw new Error("Missing recurring plan");
				return Promise.resolve(overrides.recurringPlan);
			},
			hasActiveBasePlan() {
				return Promise.resolve(true);
			},
			getStripeProviderCustomer(input) {
				calls.push({ method: "getStripeProviderCustomer", input });
				return Promise.resolve(existingCustomerId);
			},
			...(overrides.customerUnlinks === undefined
				? {}
				: {
						countStripeCustomerUnlinks(input: { billingAccountId: string }) {
							calls.push({ method: "countStripeCustomerUnlinks", input });
							return Promise.resolve(overrides.customerUnlinks ?? 0);
						},
					}),
			linkStripeProviderCustomer(input) {
				calls.push({ method: "linkStripeProviderCustomer", input });
				if (overrides.linkError !== undefined) return Promise.reject(overrides.linkError);
				return Promise.resolve(linkedCustomerId ?? input.stripeCustomerId);
			},
			recordStripeCreditPurchaseAndEnqueueProjection(input) {
				calls.push({ method: "recordStripeCreditPurchaseAndEnqueueProjection", input });
				repositoryInputs.push(input);
				return Promise.resolve(recordingResult());
			},
			recordStripeSubscriptionAndEnqueueProjection(input) {
				calls.push({ method: "recordStripeSubscriptionAndEnqueueProjection", input });
				repositoryInputs.push(input);
				return Promise.resolve(recordingResult());
			},
			recordStripeCreditReversalAndEnqueueProjection(input) {
				calls.push({ method: "recordStripeCreditReversalAndEnqueueProjection", input });
				repositoryInputs.push(input);
				return Promise.resolve(
					overrides.reversalSkipReason === undefined
						? recordingResult()
						: {
								processingStatus: "skipped",
								billingAccountId: null,
								entitlements: null,
								skipReason: overrides.reversalSkipReason,
							},
				);
			},
			recordStripeInvoiceReversalAndEnqueueProjection(input) {
				calls.push({ method: "recordStripeInvoiceReversalAndEnqueueProjection", input });
				repositoryInputs.push(input);
				return Promise.resolve(recordingResult());
			},
			readStripeClock() {
				return Promise.resolve(overrides.databaseNow ?? new Date());
			},
			recordStripeSkippedEvent(input) {
				calls.push({ method: "recordStripeSkippedEvent", input });
				repositoryInputs.push(input);
				return Promise.resolve({
					processingStatus: "skipped",
					billingAccountId: null,
					entitlements: null,
				});
			},
		},
	});

	return { calls, checkoutRequestInputs, repositoryInputs, service };
}

function checkoutMetadata(product: StripeWebStoreProductRow) {
	return {
		billingAccountId: "user_1",
		productKey: product.productKey,
		storeProductId: product.storeProductId,
		purchaseKind: product.productType,
		billingEnvironment: "web",
		externalProductId: product.externalProductId,
		externalPriceId: product.externalPriceId,
	};
}

function stripeEvent(type: string, object: Record<string, unknown>, id = "evt_123") {
	return {
		id,
		type,
		data: { object },
	};
}

function checkoutSessionObject(overrides: DeepPartial<Stripe.Checkout.Session> = {}) {
	return {
		id: "cs_123",
		mode: "payment",
		payment_status: "paid",
		customer: "cus_123",
		payment_intent: { id: "pi_123", object: "payment_intent", latest_charge: "ch_123" },
		created: 1_780_185_600,
		metadata: {
			billingAccountId: "user_1",
			productKey: "credits_100",
			purchaseKind: "consumable",
			externalProductId: "prod_credits_100",
			externalPriceId: "price_credits_100",
		},
		...overrides,
	} satisfies DeepPartial<Stripe.Checkout.Session>;
}

function invoiceObject(overrides: DeepPartial<Stripe.Invoice> = {}) {
	return {
		id: "in_123",
		object: "invoice",
		status: "paid",
		customer: "cus_123",
		created: 1_780_185_600,
		parent: {
			subscription_details: {
				subscription: "sub_123",
				metadata: {
					billingAccountId: "user_1",
					externalProductId: "prod_premium",
					externalPriceId: "price_premium_monthly",
				},
			},
		},
		lines: {
			data: [
				{
					parent: {
						subscription_item_details: { subscription: "sub_123", subscription_item: "si_123" },
					},
					period: { start: 1_780_185_600, end: 1_782_777_600 },
					pricing: { price_details: { price: "price_premium_monthly", product: "prod_premium" } },
				},
			],
		},
		...overrides,
	} satisfies DeepPartial<Stripe.Invoice>;
}

function subscriptionObject(overrides: DeepPartial<Stripe.Subscription> = {}) {
	return {
		id: "sub_123",
		status: "active",
		customer: "cus_123",
		latest_invoice: "in_123",
		created: 1_780_185_600,
		items: {
			object: "list",
			data: [{ id: "si_123", object: "subscription_item", current_period_end: 1_782_777_600 }],
		},
		cancel_at_period_end: false,
		metadata: {
			billingAccountId: "user_1",
			externalProductId: "prod_premium",
			externalPriceId: "price_premium_monthly",
		},
		...overrides,
	} satisfies DeepPartial<Stripe.Subscription>;
}

function refundObject(overrides: DeepPartial<Stripe.Refund> = {}) {
	return {
		id: "re_123",
		status: "succeeded",
		amount: 499,
		currency: "usd",
		payment_intent: "pi_123",
		charge: "ch_123",
		created: 1_780_185_600,
		metadata: { billingAccountId: "user_1" },
		...overrides,
	} satisfies DeepPartial<Stripe.Refund>;
}

function disputeObject(overrides: DeepPartial<Stripe.Dispute> = {}) {
	return {
		id: "dp_123",
		amount: 499,
		currency: "usd",
		payment_intent: "pi_123",
		charge: "ch_123",
		created: 1_780_185_600,
		metadata: { billingAccountId: "user_1" },
		...overrides,
	} satisfies DeepPartial<Stripe.Dispute>;
}

function storeEvent(overrides: Partial<StoreEventReplayJobRow> = {}): StoreEventReplayJobRow {
	return {
		id: "event_1",
		project_id: "project_1",
		project_key: "acme",
		provider: "stripe",
		channel: "web",
		external_event_id: "evt_123",
		event_type: "checkout.session.completed",
		customer_id: null,
		store_product_id: null,
		transaction_id: "pi_123",
		purchase_kind: "consumable",
		processing_status: "processing",
		processing_error: "Stripe customer could not be resolved",
		attempts: 1,
		next_attempt_at: null,
		raw_payload: checkoutSessionObject(),
		processed_at: null,
		locked_at: "2026-06-01T00:00:00.000Z",
		locked_by: "worker-a",
		created_at: "2026-06-01T00:00:00.000Z",
		updated_at: "2026-06-01T00:00:00.000Z",
		...overrides,
	};
}

function reconciliationSubscription(
	overrides: Partial<ProviderSubscriptionReconciliationRow> = {},
): ProviderSubscriptionReconciliationRow {
	return {
		id: "subscription_1",
		project_id: "project_1",
		project_key: "acme",
		provider: "stripe",
		channel: "web",
		external_subscription_id: "sub_123",
		external_product_id: "prod_premium",
		external_price_id: "price_premium_monthly",
		latest_transaction_id: "in_123",
		status: "active",
		expires_at: "2026-06-30T00:00:00.000Z",
		provider_reconciliation_attempts: 1,
		provider_account_id: null,
		...overrides,
	};
}

function endedSubscriptionUsageJob(overrides: Partial<UsageInvoiceJob> = {}): UsageInvoiceJob {
	return {
		jobKind: "period",
		jobId: "period-1",
		periodId: "period-1",
		adjustmentId: null,
		projectInstanceId: "00000000-0000-4000-8000-000000000003",
		projectKey: "acme",
		provider: "stripe",
		providerAccountId: null,
		billingAccountId: "user_1",
		externalCustomerId: "cus_123",
		externalSubscriptionId: "sub_123",
		subscriptionStatus: "expired",
		externalProductId: "prod_usage",
		featureKey: "api_calls",
		periodStartAt: "2026-01-01T00:00:00.000Z",
		periodEndAt: "2026-02-01T00:00:00.000Z",
		usageQuantity: "1250",
		adjustmentQuantity: null,
		includedQuantity: "1000",
		billableQuantity: "250",
		amountMinor: 125,
		currency: "usd",
		...overrides,
	};
}

function autoTopupJob(): AutoTopupJob {
	return {
		jobId: "topup-job-1",
		projectId: "project-1",
		projectKey: "acme",
		provider: "stripe",
		providerAccountId: null,
		policyId: "7",
		customerId: "customer-1",
		billingAccountId: "user_1",
		externalCustomerId: "cus_123",
		storeProductId: "store-topup",
		externalPriceId: "price_topup",
		amountMinor: 500,
		maximumChargeMinor: 600,
		currency: "USD",
		attempts: 1,
		consecutiveFailures: 0,
		maxConsecutiveFailures: 3,
	};
}

describe("StripeBillingService", () => {
	it("returns the canonical recurring catalog without version negotiation", async () => {
		const catalog: StripeCatalog = {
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
		};
		const { service } = serviceFixture({ catalog });

		expect(await service.getCatalog()).toEqual(catalog);
	});

	// capability: catalog.product.consumable
	// capability: checkout.hosted
	it("creates payment Checkout Sessions for consumables with session and PaymentIntent metadata", async () => {
		const product = stripeProduct();
		const { calls, service } = serviceFixture({ products: { credits_100: product } });

		const result = await service.createCheckoutSession({
			billingAccountId: " user_1 ",
			productKey: " credits_100 ",
			email: "reader@example.com",
		});

		const metadata = checkoutMetadata(product);
		expect(result).toEqual({ sessionId: "cs_123", url: checkoutUrl, duplicate: false });
		expect(calls).toEqual([
			{ method: "getStripeWebStoreProductByKey", productKey: "credits_100" },
			{
				method: "getStripeProviderCustomer",
				input: { billingAccountId: "user_1", email: "reader@example.com" },
			},
			{
				method: "createCustomer",
				input: {
					billingAccountId: "user_1",
					email: "reader@example.com",
					idempotencyScope: null,
				},
			},
			{
				method: "linkStripeProviderCustomer",
				input: {
					billingAccountId: "user_1",
					stripeCustomerId: "cus_123",
					email: "reader@example.com",
				},
			},
			{
				method: "createCheckoutSession",
				params: {
					customer: "cus_123",
					mode: "payment",
					line_items: [{ price: "price_credits_100", quantity: 1 }],
					success_url: config.checkoutSuccessUrl,
					cancel_url: config.checkoutCancelUrl,
					client_reference_id: "user_1",
					integration_identifier: "qfmxzjpa",
					metadata,
					payment_intent_data: { metadata },
				},
			},
		]);
	});

	// capability: checkout.hosted
	it("creates subscription Checkout Sessions with subscription metadata only", async () => {
		const product = stripeProduct({
			storeProductId: "store_product_premium_monthly",
			productId: "internal_product_premium",
			productKey: "premium_monthly",
			productType: "subscription",
			creditAmount: 0,
			externalProductId: "prod_stripe_premium",
			externalPriceId: "price_premium_monthly",
			billingPeriod: "month",
			billingPeriodCount: 1,
			priceAmount: 999,
		});
		const { calls, service } = serviceFixture({ products: { premium_monthly: product } });

		const result = await service.createCheckoutSession({
			billingAccountId: "user_1",
			productKey: "premium_monthly",
		});

		const metadata = checkoutMetadata(product);
		const checkoutCall = calls.at(-1) as {
			method: "createCheckoutSession";
			params: Stripe.Checkout.SessionCreateParams;
		};
		expect(result).toEqual({ sessionId: "cs_123", url: checkoutUrl, duplicate: false });
		expect(checkoutCall).toEqual({
			method: "createCheckoutSession",
			params: {
				customer: "cus_123",
				mode: "subscription",
				line_items: [{ price: "price_premium_monthly", quantity: 1 }],
				success_url: config.checkoutSuccessUrl,
				cancel_url: config.checkoutCancelUrl,
				client_reference_id: "user_1",
				integration_identifier: "qfmxzjpa",
				metadata,
				subscription_data: { metadata },
			},
		});
		expect("payment_intent_data" in checkoutCall.params).toBe(false);
	});

	// capability: checkout.hosted
	it.each(["test", "registered"] as const)(
		"lets Checkout save the business name and address of an existing customer when tax is on (%s)",
		async (taxMode) => {
			const { calls, service } = serviceFixture({ config: { taxMode } });

			await service.createCheckoutSession({
				billingAccountId: "user_1",
				productKey: "credits_100",
			});

			const call = calls.at(-1) as { params: Stripe.Checkout.SessionCreateParams };
			expect(call.params.automatic_tax).toEqual({ enabled: true });
			expect(call.params.tax_id_collection).toEqual({ enabled: true });
			// Stripe rejects tax ID collection for an existing customer without name: "auto".
			expect(call.params.customer_update).toEqual({ address: "auto", name: "auto" });
		},
	);

	// capability: checkout.plan
	it("lets recurring Checkout save the business name of an existing customer when tax is on", async () => {
		const { calls, service } = serviceFixture({
			config: { taxMode: "registered" },
			recurringPlan: {
				planVersionId: "42",
				planKey: "pro",
				name: "Pro",
				kind: "base",
				trialDays: null,
				trialRequiresPaymentMethod: true,
				trialEndBehavior: "cancel",
				trialUsed: false,
				components: [
					{
						priceComponentId: "1",
						priceKey: "base",
						componentKind: "base",
						featureKey: null,
						externalProductId: "prod_pro",
						externalPriceId: "price_pro",
						defaultQuantity: 1,
						minimumQuantity: 1,
						maximumQuantity: 1,
						unitAmountMinor: 999,
						pricingModel: "flat",
						currency: "USD",
						billingInterval: "month",
						billingIntervalCount: 1,
					},
				],
			},
		});

		await service.createRecurringCheckoutSession({ billingAccountId: "user_1", planKey: "pro" });

		const call = calls.at(-1) as { params: Stripe.Checkout.SessionCreateParams };
		expect(call.params.mode).toBe("subscription");
		expect(call.params.automatic_tax).toEqual({ enabled: true });
		expect(call.params.tax_id_collection).toEqual({ enabled: true });
		expect(call.params.customer_update).toEqual({ address: "auto", name: "auto" });
	});

	// capability: catalog.trial
	// capability: catalog.price.flat
	// capability: catalog.price.licensed
	// capability: catalog.price.hybrid
	// capability: checkout.plan
	it("creates hybrid recurring Checkout with explicit seats and trial behavior", async () => {
		const { calls, service } = serviceFixture({
			recurringPlan: {
				planVersionId: "42",
				planKey: "pro",
				name: "Pro",
				kind: "base",
				trialDays: 14,
				trialRequiresPaymentMethod: false,
				trialEndBehavior: "pause",
				trialUsed: false,
				components: [
					{
						priceComponentId: "1",
						priceKey: "base",
						componentKind: "base",
						featureKey: null,
						externalProductId: "prod_pro",
						externalPriceId: "price_pro",
						defaultQuantity: 1,
						minimumQuantity: 1,
						maximumQuantity: 1,
						unitAmountMinor: 999,
						pricingModel: "flat",
						currency: "USD",
						billingInterval: "month",
						billingIntervalCount: 1,
					},
					{
						priceComponentId: "2",
						priceKey: "seat",
						componentKind: "licensed",
						featureKey: "seats",
						externalProductId: "prod_seat",
						externalPriceId: "price_seat",
						defaultQuantity: 1,
						minimumQuantity: 1,
						maximumQuantity: 100,
						unitAmountMinor: 200,
						pricingModel: "flat",
						currency: "USD",
						billingInterval: "month",
						billingIntervalCount: 1,
					},
				],
			},
		});
		await service.createRecurringCheckoutSession({
			billingAccountId: "user_1",
			planKey: "pro",
			quantities: { seats: 8 },
		});
		const call = calls.at(-1) as { params: Stripe.Checkout.SessionCreateParams };
		expect(call.params).toMatchObject({
			mode: "subscription",
			line_items: [
				{ price: "price_pro", quantity: 1 },
				{ price: "price_seat", quantity: 8 },
			],
			payment_method_collection: "if_required",
			subscription_data: {
				trial_period_days: 14,
				trial_settings: { end_behavior: { missing_payment_method: "pause" } },
			},
		});
	});

	// capability: catalog.trial
	it("leaves the plan's trial out of Checkout once the account has had a trial of the plan", async () => {
		const { calls, service } = serviceFixture({
			recurringPlan: {
				planVersionId: "42",
				planKey: "pro",
				name: "Pro",
				kind: "base",
				trialDays: 14,
				trialRequiresPaymentMethod: false,
				trialEndBehavior: "pause",
				trialUsed: true,
				components: [
					{
						priceComponentId: "1",
						priceKey: "base",
						componentKind: "base",
						featureKey: null,
						externalProductId: "prod_pro",
						externalPriceId: "price_pro",
						defaultQuantity: 1,
						minimumQuantity: 1,
						maximumQuantity: 1,
						unitAmountMinor: 999,
						pricingModel: "flat",
						currency: "USD",
						billingInterval: "month",
						billingIntervalCount: 1,
					},
				],
			},
		});
		await service.createRecurringCheckoutSession({ billingAccountId: "user_1", planKey: "pro" });
		const call = calls.at(-1) as { params: Stripe.Checkout.SessionCreateParams };

		expect(call.params.mode).toBe("subscription");
		expect(call.params.subscription_data).not.toHaveProperty("trial_period_days");
		expect(call.params.subscription_data).not.toHaveProperty("trial_settings");
		expect(call.params).not.toHaveProperty("payment_method_collection");
	});

	// capability: settlement.collect_finalized_charge
	it("creates, lines, finalizes, and pays one idempotent usage invoice", async () => {
		const { calls, service } = serviceFixture();
		expect(
			await service.createUsageInvoice({
				jobKind: "period",
				jobId: "period-1",
				periodId: "period-1",
				adjustmentId: null,
				projectInstanceId: "00000000-0000-4000-8000-000000000003",
				projectKey: "acme",
				provider: "stripe",
				providerAccountId: null,
				billingAccountId: "user_1",
				externalCustomerId: "cus_123",
				externalSubscriptionId: "sub_123",
				subscriptionStatus: "active",
				externalProductId: "prod_usage",
				featureKey: "api_calls",
				periodStartAt: "2026-01-01T00:00:00.000Z",
				periodEndAt: "2026-02-01T00:00:00.000Z",
				usageQuantity: "1250",
				adjustmentQuantity: null,
				includedQuantity: "1000",
				billableQuantity: "250",
				amountMinor: 125,
				currency: "usd",
			}),
		).toBe("in_usage");
		expect(calls.slice(-4).map((call) => (call as { method: string }).method)).toEqual([
			"createInvoice",
			"addInvoiceLines",
			"finalizeInvoice",
			"payInvoice",
		]);
		expect(calls.at(-3)).toMatchObject({
			params: {
				lines: [
					{
						price_data: { product: "prod_usage", currency: "usd", unit_amount: 125 },
						quantity: 1,
					},
				],
			},
		});
	});

	// capability: adjustment.issue
	it("creates a negative late-correction line without attempting payment", async () => {
		const { calls, service } = serviceFixture();
		expect(
			await service.createUsageInvoice({
				jobKind: "adjustment",
				jobId: "42",
				periodId: "period-1",
				adjustmentId: "42",
				projectInstanceId: "00000000-0000-4000-8000-000000000003",
				projectKey: "acme",
				provider: "stripe",
				providerAccountId: null,
				billingAccountId: "user_1",
				externalCustomerId: "cus_123",
				externalSubscriptionId: "sub_123",
				subscriptionStatus: "active",
				externalProductId: "prod_usage",
				featureKey: "api_calls",
				periodStartAt: "2026-01-01T00:00:00.000Z",
				periodEndAt: "2026-02-01T00:00:00.000Z",
				usageQuantity: "1250",
				adjustmentQuantity: "-300",
				includedQuantity: "1000",
				billableQuantity: "250",
				amountMinor: -125,
				currency: "usd",
			}),
		).toBe("in_usage");
		expect(calls.slice(-3).map((call) => (call as { method: string }).method)).toEqual([
			"createInvoice",
			"addInvoiceLines",
			"finalizeInvoice",
		]);
		expect(calls.at(-2)).toMatchObject({
			params: { lines: [{ amount: -125, quantity: 1 }] },
		});
	});

	// capability: settlement.collect_finalized_charge
	it("bills a late usage invoice to the customer when the subscription has ended", async () => {
		const { calls, service } = serviceFixture();
		expect(await service.createUsageInvoice(endedSubscriptionUsageJob())).toBe("in_usage");
		expect(calls.slice(-5).map((call) => (call as { method: string }).method)).toEqual([
			"retrieveDefaultPaymentMethod",
			"createInvoice",
			"addInvoiceLines",
			"finalizeInvoice",
			"payInvoice",
		]);
		const created = calls.at(-4) as {
			params: Stripe.InvoiceCreateParams;
			idempotencyKey: string;
		};
		expect(created.params).toMatchObject({
			customer: "cus_123",
			currency: "usd",
			collection_method: "charge_automatically",
			default_payment_method: "pm_default",
			metadata: { usageInvoicePeriodId: "period-1", featureKey: "api_calls" },
		});
		expect(created.params.subscription).toBeUndefined();
		expect(created.idempotencyKey).toBe("billing:usage-invoice:period:period-1:create");
	});

	// capability: settlement.collect_finalized_charge
	it("sends a threshold invoice with terms and a rate without attempting a card charge", async () => {
		const { calls, service } = serviceFixture();
		const job = endedSubscriptionUsageJob({
			subscriptionStatus: "active",
			threshold: true,
			invoiceTerms: {
				collectionMethod: "send_invoice",
				issueMethod: "send",
				netTermsDays: 45,
				tax: { mode: "rate", rateId: "txr_usage" },
				invoiceTemplateId: "inr_demo",
			},
		});
		expect(await service.createUsageInvoice(job)).toBe("in_usage");
		expect(calls.at(-4)).toMatchObject({
			params: {
				collection_method: "send_invoice",
				days_until_due: 45,
				metadata: { quotum_threshold: "true" },
				rendering: { template: "inr_demo" },
				default_tax_rates: ["txr_usage"],
			},
		});
		expect(calls.slice(-4).map((call) => (call as { method: string }).method)).toEqual([
			"createInvoice",
			"addInvoiceLines",
			"finalizeInvoice",
			"sendInvoice",
		]);
	});
	it("keeps the subscription on a usage invoice while the subscription is still live", async () => {
		const { calls, service } = serviceFixture();
		expect(
			await service.createUsageInvoice(
				endedSubscriptionUsageJob({ subscriptionStatus: "billing_retry" }),
			),
		).toBe("in_usage");
		expect(calls.map((call) => (call as { method: string }).method)).not.toContain(
			"retrieveDefaultPaymentMethod",
		);
		expect(calls.at(-4)).toMatchObject({
			params: { subscription: "sub_123" },
		});
	});

	// capability: adjustment.issue
	it("credits a late correction on an ended subscription without a payment method", async () => {
		const { calls, service } = serviceFixture({ defaultPaymentMethod: null });
		expect(
			await service.createUsageInvoice(
				endedSubscriptionUsageJob({
					jobKind: "adjustment",
					jobId: "42",
					adjustmentId: "42",
					adjustmentQuantity: "-300",
					amountMinor: -125,
				}),
			),
		).toBe("in_usage");
		// A credit is never collected, so no method is looked up and none is required.
		expect(calls.map((call) => (call as { method: string }).method)).not.toContain(
			"retrieveDefaultPaymentMethod",
		);
		expect(calls.map((call) => (call as { method: string }).method)).not.toContain("payInvoice");
		const created = calls.at(-3) as { params: Stripe.InvoiceCreateParams };
		expect(created.params.subscription).toBeUndefined();
		expect(created.params.default_payment_method).toBeUndefined();
	});

	// capability: settlement.collect_finalized_charge
	it("refuses a late usage invoice when the customer has no saved payment method", async () => {
		const { calls, service } = serviceFixture({ defaultPaymentMethod: null });
		await expect(service.createUsageInvoice(endedSubscriptionUsageJob())).rejects.toThrow(
			"A saved default payment method is required to invoice usage after subscription sub_123 ended",
		);
		expect(calls.map((call) => (call as { method: string }).method)).not.toContain("createInvoice");
	});

	// capability: adjustment.issue
	it("pays a positive late-correction line like a period charge", async () => {
		const { calls, service } = serviceFixture();
		expect(
			await service.createUsageInvoice({
				jobKind: "adjustment",
				jobId: "43",
				subscriptionStatus: "active",
				periodId: "period-1",
				adjustmentId: "43",
				projectInstanceId: "00000000-0000-4000-8000-000000000003",
				projectKey: "acme",
				provider: "stripe",
				providerAccountId: null,
				billingAccountId: "user_1",
				externalCustomerId: "cus_123",
				externalSubscriptionId: "sub_123",
				externalProductId: "prod_usage",
				featureKey: "api_calls",
				periodStartAt: "2026-01-01T00:00:00.000Z",
				periodEndAt: "2026-02-01T00:00:00.000Z",
				usageQuantity: "1250",
				// Volume pricing: removing usage moved the period into a dearer tier.
				adjustmentQuantity: "-20",
				includedQuantity: "1000",
				billableQuantity: "250",
				amountMinor: 8,
				currency: "usd",
			}),
		).toBe("in_usage");
		expect(calls.slice(-4).map((call) => (call as { method: string }).method)).toEqual([
			"createInvoice",
			"addInvoiceLines",
			"finalizeInvoice",
			"payInvoice",
		]);
		expect(calls.at(-3)).toMatchObject({
			params: { lines: [{ amount: 8, quantity: 1 }] },
			idempotencyKey: "billing:usage-invoice:adjustment:43:line",
		});
		expect(calls.at(-1)).toMatchObject({
			idempotencyKey: "billing:usage-invoice:adjustment:43:pay",
		});
	});

	// capability: topup.automatic
	it("charges a saved Stripe payment method for one idempotent automatic top-up", async () => {
		const { calls, service } = serviceFixture();
		expect(await service.createAutoTopupCharge(autoTopupJob())).toEqual({
			status: "succeeded",
			externalInvoiceId: "in_usage",
			externalPaymentId: "pi_topup",
			amountPaidMinor: 500,
			currency: "USD",
		});
		expect(calls.slice(-5).map((call) => (call as { method: string }).method)).toEqual([
			"retrieveDefaultPaymentMethod",
			"createInvoice",
			"addInvoiceLines",
			"finalizeInvoice",
			"payInvoice",
		]);
		expect(calls.at(-4)).toMatchObject({
			params: {
				customer: "cus_123",
				currency: "usd",
				collection_method: "charge_automatically",
				default_payment_method: "pm_default",
			},
			idempotencyKey: "billing:auto-topup:topup-job-1:create",
		});
		expect(calls.at(-3)).toMatchObject({
			params: { lines: [{ pricing: { price: "price_topup" }, quantity: 1 }] },
			idempotencyKey: "billing:auto-topup:topup-job-1:line",
		});
	});

	// capability: topup.automatic
	it("requires a saved default payment method before an automatic top-up", async () => {
		const { calls, service } = serviceFixture({ defaultPaymentMethod: null });
		expect(await service.createAutoTopupCharge(autoTopupJob())).toEqual({
			status: "action_required",
			externalInvoiceId: null,
			externalPaymentId: null,
			reason: "A saved default payment method is required for automatic top-ups",
		});
		expect(calls.at(-1)).toEqual({
			method: "retrieveDefaultPaymentMethod",
			stripeCustomerId: "cus_123",
		});
	});

	it("voids an automatic top-up invoice before payment when tax exceeds the safety budget", async () => {
		const { calls, service } = serviceFixture({
			finalizedInvoice: {
				id: "in_usage",
				status: "open",
				total: 601,
				amount_paid: 0,
				currency: "usd",
				payments: { data: [] },
			},
		});
		expect(await service.createAutoTopupCharge(autoTopupJob())).toEqual({
			status: "safety_limit_exceeded",
			externalInvoiceId: "in_usage",
			externalPaymentId: null,
			reason: "The finalized Stripe invoice exceeded the automatic top-up safety budget",
		});
		expect(calls.slice(-2).map((call) => (call as { method: string }).method)).toEqual([
			"finalizeInvoice",
			"voidInvoice",
		]);
	});

	// capability: topup.automatic
	it("returns action-required when Stripe requests off-session authentication", async () => {
		const paymentError = Object.assign(new Error("Customer authentication is required"), {
			code: "invoice_payment_intent_requires_action",
			payment_intent: { id: "pi_action" },
		});
		const { service } = serviceFixture({ payInvoiceError: paymentError });
		expect(await service.createAutoTopupCharge(autoTopupJob())).toEqual({
			status: "action_required",
			externalInvoiceId: "in_usage",
			externalPaymentId: "pi_action",
			reason: "Customer authentication is required",
		});
	});

	it("reuses linked Stripe customers for repeat Checkout Sessions", async () => {
		const product = stripeProduct();
		const { calls, service } = serviceFixture({
			products: { credits_100: product },
			existingCustomerId: "cus_existing",
		});

		const result = await service.createCheckoutSession({
			billingAccountId: "user_1",
			productKey: "credits_100",
			email: "reader@example.com",
		});

		expect(result).toEqual({ sessionId: "cs_123", url: checkoutUrl, duplicate: false });
		expect(calls).toEqual([
			{ method: "getStripeWebStoreProductByKey", productKey: "credits_100" },
			{
				method: "getStripeProviderCustomer",
				input: { billingAccountId: "user_1", email: "reader@example.com" },
			},
			{
				method: "createCheckoutSession",
				params: {
					customer: "cus_existing",
					mode: "payment",
					line_items: [{ price: "price_credits_100", quantity: 1 }],
					success_url: config.checkoutSuccessUrl,
					cancel_url: config.checkoutCancelUrl,
					client_reference_id: "user_1",
					integration_identifier: "qfmxzjpa",
					metadata: checkoutMetadata(product),
					payment_intent_data: { metadata: checkoutMetadata(product) },
				},
			},
		]);
	});

	it("uses the linked Stripe customer returned by the repository for Checkout Sessions", async () => {
		const product = stripeProduct();
		const { calls, service } = serviceFixture({
			products: { credits_100: product },
			customerId: "cus_loser",
			linkedCustomerId: "cus_winner",
		});

		const result = await service.createCheckoutSession({
			billingAccountId: "user_1",
			productKey: "credits_100",
		});

		expect(result).toEqual({ sessionId: "cs_123", url: checkoutUrl, duplicate: false });
		expect(calls).toEqual([
			{ method: "getStripeWebStoreProductByKey", productKey: "credits_100" },
			{ method: "getStripeProviderCustomer", input: { billingAccountId: "user_1", email: null } },
			{
				method: "createCustomer",
				input: { billingAccountId: "user_1", email: null, idempotencyScope: null },
			},
			{
				method: "linkStripeProviderCustomer",
				input: { billingAccountId: "user_1", stripeCustomerId: "cus_loser", email: null },
			},
			{
				method: "createCheckoutSession",
				params: {
					customer: "cus_winner",
					mode: "payment",
					line_items: [{ price: "price_credits_100", quantity: 1 }],
					success_url: config.checkoutSuccessUrl,
					cancel_url: config.checkoutCancelUrl,
					client_reference_id: "user_1",
					integration_identifier: "qfmxzjpa",
					metadata: checkoutMetadata(product),
					payment_intent_data: { metadata: checkoutMetadata(product) },
				},
			},
		]);
	});

	it("asks Stripe for a new customer once the account's customer was unlinked", async () => {
		const never = serviceFixture({ customerUnlinks: 0 });
		const twice = serviceFixture({ customerUnlinks: 2 });

		await never.service.createPortalSession({ billingAccountId: "user_1" });
		await twice.service.createPortalSession({ billingAccountId: "user_1" });

		type RecordedCall = { method: string; input?: unknown };
		const creation = (calls: unknown[]) =>
			(calls as RecordedCall[]).find((call) => call.method === "createCustomer")?.input;
		// An account never unlinked keeps the request, and so the idempotency key, it always had.
		expect(creation(never.calls)).toEqual({
			billingAccountId: "user_1",
			email: null,
			idempotencyScope: null,
		});
		expect(creation(twice.calls)).toEqual({
			billingAccountId: "user_1",
			email: null,
			idempotencyScope: null,
			linkGeneration: 2,
		});
		expect((twice.calls as RecordedCall[]).map((call) => call.method).slice(0, 3)).toEqual([
			"getStripeProviderCustomer",
			"countStripeCustomerUnlinks",
			"createCustomer",
		]);
	});

	// capability: portal.session
	it("creates and links Stripe customers for Portal Sessions when none exists", async () => {
		const { calls, service } = serviceFixture();

		const result = await service.createPortalSession({ billingAccountId: " user_1 " });

		expect(result).toEqual({ url: portalUrl });
		expect(calls).toEqual([
			{ method: "getStripeProviderCustomer", input: { billingAccountId: "user_1", email: null } },
			{
				method: "createCustomer",
				input: { billingAccountId: "user_1", email: null, idempotencyScope: null },
			},
			{
				method: "linkStripeProviderCustomer",
				input: { billingAccountId: "user_1", stripeCustomerId: "cus_123", email: null },
			},
			{
				method: "createPortalSession",
				params: { customer: "cus_123", return_url: config.portalReturnUrl },
			},
		]);
	});

	it("uses the linked Stripe customer returned by the repository for Portal Sessions", async () => {
		const { calls, service } = serviceFixture({
			customerId: "cus_loser",
			linkedCustomerId: "cus_winner",
		});

		const result = await service.createPortalSession({ billingAccountId: "user_1" });

		expect(result).toEqual({ url: portalUrl });
		expect(calls).toEqual([
			{ method: "getStripeProviderCustomer", input: { billingAccountId: "user_1", email: null } },
			{
				method: "createCustomer",
				input: { billingAccountId: "user_1", email: null, idempotencyScope: null },
			},
			{
				method: "linkStripeProviderCustomer",
				input: { billingAccountId: "user_1", stripeCustomerId: "cus_loser", email: null },
			},
			{
				method: "createPortalSession",
				params: { customer: "cus_winner", return_url: config.portalReturnUrl },
			},
		]);
	});

	it("reuses linked Stripe customers for Portal Sessions", async () => {
		const { calls, service } = serviceFixture({ existingCustomerId: "cus_existing" });

		const result = await service.createPortalSession({ billingAccountId: "user_1" });

		expect(result).toEqual({ url: portalUrl });
		expect(calls).toEqual([
			{ method: "getStripeProviderCustomer", input: { billingAccountId: "user_1", email: null } },
			{
				method: "createPortalSession",
				params: { customer: "cus_existing", return_url: config.portalReturnUrl },
			},
		]);
	});

	it("returns Checkout Session status when metadata owns the session", async () => {
		const { calls, service } = serviceFixture({
			statusSession: {
				id: "cs_456",
				status: "open",
				payment_status: "unpaid",
				client_reference_id: null,
				metadata: { billingAccountId: "user_1" },
			},
		});

		const result = await service.getCheckoutSessionStatus({
			billingAccountId: " user_1 ",
			sessionId: " cs_456 ",
		});

		expect(result).toEqual({
			sessionId: "cs_456",
			status: "open",
			paymentStatus: "unpaid",
			customerEmail: null,
			productKey: null,
			clientSecret: null,
		});
		expect(calls).toEqual([{ method: "retrieveCheckoutSession", sessionId: "cs_456" }]);
	});

	it("returns Checkout Session status when only client reference owns the session", async () => {
		const { calls, service } = serviceFixture({
			statusSession: {
				id: "cs_client_ref",
				status: "complete",
				payment_status: "paid",
				client_reference_id: "user_1",
				metadata: null,
			},
		});

		const result = await service.getCheckoutSessionStatus({
			billingAccountId: "user_1",
			sessionId: "cs_client_ref",
		});

		expect(result).toEqual({
			sessionId: "cs_client_ref",
			status: "complete",
			paymentStatus: "paid",
			customerEmail: null,
			productKey: null,
			clientSecret: null,
		});
		expect(calls).toEqual([{ method: "retrieveCheckoutSession", sessionId: "cs_client_ref" }]);
	});

	it("returns the paying email and product key only after Checkout is paid", async () => {
		const { service } = serviceFixture({
			statusSession: {
				id: "cs_paid_email",
				status: "complete",
				payment_status: "paid",
				client_reference_id: "user_1",
				customer_email: "Buyer@Example.com",
				customer_details: { email: "  Payer@Example.com " },
				metadata: { billingAccountId: "user_1", productKey: "kmp_source" },
			},
		});

		await expect(
			service.getCheckoutSessionStatus({
				billingAccountId: "user_1",
				sessionId: "cs_paid_email",
			}),
		).resolves.toEqual({
			sessionId: "cs_paid_email",
			status: "complete",
			paymentStatus: "paid",
			customerEmail: "payer@example.com",
			productKey: "kmp_source",
			clientSecret: null,
		});
	});

	it("omits unpaid Checkout email and product key even when Stripe already has them", async () => {
		const { service } = serviceFixture({
			statusSession: {
				id: "cs_unpaid_email",
				status: "open",
				payment_status: "unpaid",
				client_reference_id: "user_1",
				customer_email: "early@example.com",
				metadata: { billingAccountId: "user_1", productKey: "kmp_source" },
			},
		});

		await expect(
			service.getCheckoutSessionStatus({
				billingAccountId: "user_1",
				sessionId: "cs_unpaid_email",
			}),
		).resolves.toEqual({
			sessionId: "cs_unpaid_email",
			status: "open",
			paymentStatus: "unpaid",
			customerEmail: null,
			productKey: null,
			clientSecret: null,
		});
	});

	it("rejects Checkout Session status when owner markers conflict", async () => {
		const { service } = serviceFixture({
			statusSession: {
				id: "cs_conflict",
				client_reference_id: "user_1",
				metadata: { billingAccountId: "other_user" },
			},
		});

		await expect(
			service.getCheckoutSessionStatus({ billingAccountId: "user_1", sessionId: "cs_conflict" }),
		).rejects.toMatchObject({
			code: "STRIPE_CHECKOUT_SESSION_ACCOUNT_MISMATCH",
			status: 403,
		});
	});

	it("answers an unknown Checkout Session as not found for status and expiry", async () => {
		// What stripe-node throws for an id Stripe does not know.
		const missing = Object.assign(new Error("No such checkout.session: 'cs_missing'"), {
			type: "StripeInvalidRequestError",
			rawType: "invalid_request_error",
			code: "resource_missing",
			statusCode: 404,
		});
		const { service, calls } = serviceFixture({ retrieveCheckoutSessionError: missing });
		for (const lookup of [
			() =>
				service.getCheckoutSessionStatus({ billingAccountId: "user_1", sessionId: "cs_missing" }),
			() => service.expireCheckoutSession({ billingAccountId: "user_1", sessionId: "cs_missing" }),
		]) {
			await expect(lookup()).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
		}
		expect(JSON.stringify(calls)).not.toContain('"expireCheckoutSession"');

		// Any other Stripe failure is not turned into a 404.
		const { service: failing } = serviceFixture({
			retrieveCheckoutSessionError: Object.assign(new Error("Stripe is down"), {
				type: "StripeAPIError",
				statusCode: 500,
			}),
		});
		await expect(
			failing.getCheckoutSessionStatus({ billingAccountId: "user_1", sessionId: "cs_x" }),
		).rejects.toThrow("Stripe is down");
	});

	it("rejects Checkout Session status when client reference belongs to another user", async () => {
		const { service } = serviceFixture({
			statusSession: {
				id: "cs_789",
				client_reference_id: "other_user",
				metadata: null,
			},
		});

		await expect(
			service.getCheckoutSessionStatus({ billingAccountId: "user_1", sessionId: "cs_789" }),
		).rejects.toMatchObject({
			code: "STRIPE_CHECKOUT_SESSION_ACCOUNT_MISMATCH",
			status: 403,
		});
	});

	it("rejects Checkout Session status without an owner marker", async () => {
		const { service } = serviceFixture({
			statusSession: {
				id: "cs_no_owner",
				client_reference_id: null,
				metadata: {},
			},
		});

		await expect(
			service.getCheckoutSessionStatus({ billingAccountId: "user_1", sessionId: "cs_no_owner" }),
		).rejects.toMatchObject({
			code: "STRIPE_CHECKOUT_SESSION_ACCOUNT_MISMATCH",
			status: 403,
		});
	});

	// capability: catalog.product.non_consumable
	// capability: checkout.hosted
	it("creates payment Checkout Sessions for non-consumable one-time purchases", async () => {
		const { calls, service } = serviceFixture({
			products: {
				lifetime: stripeProduct({ productKey: "lifetime", productType: "non_consumable" }),
			},
		});

		expect(
			await service.createCheckoutSession({
				billingAccountId: "user_1",
				productKey: "lifetime",
			}),
		).toMatchObject({ sessionId: "cs_123" });
		expect(calls.at(-1)).toMatchObject({
			method: "createCheckoutSession",
			params: {
				mode: "payment",
				metadata: { purchaseKind: "non_consumable", productKey: "lifetime" },
				line_items: [{ price: "price_credits_100", quantity: 1 }],
			},
		});
	});

	it("raises a Stripe gateway error when Checkout returns a null URL", async () => {
		const { service } = serviceFixture({
			checkoutSession: { id: "cs_null_url", url: null },
		});

		await expect(
			service.createCheckoutSession({ billingAccountId: "user_1", productKey: "credits_100" }),
		).rejects.toMatchObject({
			code: "STRIPE_CHECKOUT_URL_MISSING",
			status: 502,
		});
	});

	it("rejects blank Stripe session inputs before touching dependencies", async () => {
		const { calls, service } = serviceFixture();

		await expect(
			service.createCheckoutSession({ billingAccountId: " ", productKey: "credits_100" }),
		).rejects.toMatchObject({
			code: "INVALID_REQUEST",
			status: 400,
		});
		await expect(
			service.getCheckoutSessionStatus({ billingAccountId: "user_1", sessionId: " " }),
		).rejects.toMatchObject({
			code: "INVALID_REQUEST",
			status: 400,
		});
		expect(calls).toEqual([]);
	});

	it.each(["checkout.session.completed", "checkout.session.async_payment_succeeded"])(
		"resolves an unexpanded PaymentIntent for %s without rewriting the webhook",
		async (type) => {
			const session = checkoutSessionObject({ payment_intent: "pi_123", amount_total: 499 });
			const { calls, repositoryInputs, service } = serviceFixture({
				webhookEvent: stripeEvent(type, session),
			});
			await service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });
			expect(calls).toContainEqual({ method: "retrievePaymentIntent", id: "pi_123" });
			expect(repositoryInputs[0]).toMatchObject({
				chargeId: "ch_123",
				rawPayload: { payment_intent: "pi_123" },
			});
			expect(session.payment_intent).toBe("pi_123");
		},
	);

	it("persists lookup failures for replay and does not fulfill the purchase", async () => {
		const event = stripeEvent(
			"checkout.session.completed",
			checkoutSessionObject({ payment_intent: "pi_123" }),
		);
		const { calls, repositoryInputs, service } = serviceFixture({
			webhookEvent: event,
			paymentIntentError: new Error("provider offline"),
		});
		await expect(
			service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" }),
		).rejects.toMatchObject({ code: "BILLING_PROVIDER_UNAVAILABLE", status: 503 });
		expect(repositoryInputs).toHaveLength(1);
		expect(
			calls.some(
				(call) =>
					(call as { method: string }).method === "recordStripeCreditPurchaseAndEnqueueProjection",
			),
		).toBe(false);
		expect(calls).toContainEqual({
			method: "recordStripeSkippedEvent",
			input: expect.objectContaining({
				externalEventId: "evt_123",
				rawPayload: event.data.object,
				processingError: "provider offline",
			}),
		});
	});

	it.each([
		{ payment_intent: null, amount_total: 0, payment_status: "no_payment_required" },
		{ payment_intent: "pi_123", payment_status: "unpaid" },
		{ payment_intent: { id: "pi_123", latest_charge: "ch_expanded" }, payment_status: "paid" },
	] as const)("avoids unnecessary charge lookups (%j)", async (overrides) => {
		const { calls, service } = serviceFixture({
			webhookEvent: stripeEvent("checkout.session.completed", checkoutSessionObject(overrides)),
		});
		await service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });
		expect(
			calls.some((call) => (call as { method: string }).method === "retrievePaymentIntent"),
		).toBe(false);
	});

	it("accepts a successful PaymentIntent lookup with no charge", async () => {
		const { repositoryInputs, service } = serviceFixture({
			latestCharge: null,
			webhookEvent: stripeEvent(
				"checkout.session.completed",
				checkoutSessionObject({ payment_intent: "pi_123" }),
			),
		});
		await service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });
		expect(repositoryInputs[0]).toMatchObject({ chargeId: null, paymentIntentId: "pi_123" });
	});

	// capability: webhook.ingest
	it("verifies webhook signatures and records Stripe credit purchases from Checkout events", async () => {
		const { calls, repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent("checkout.session.completed", checkoutSessionObject()),
		});

		const result = await service.handleWebhook({
			rawBody: '{"id":"evt_123"}',
			signatureHeader: " stripe-signature ",
		});

		expect(result).toEqual({
			status: "processed",
			eventType: "checkout.session.completed",
			entitlements: entitlementSnapshot,
		});
		expect(calls[0]).toEqual({
			method: "constructWebhookEvent",
			rawBody: '{"id":"evt_123"}',
			signature: "stripe-signature",
		});
		expect(calls.map((call) => (call as { method: string }).method)).toContain(
			"recordStripeCreditPurchaseAndEnqueueProjection",
		);
		expect(repositoryInputs[0]).toMatchObject({
			billingAccountId: "user_1",
			stripeCustomerId: "cus_123",
			externalProductId: "prod_credits_100",
			externalPriceId: "price_credits_100",
			transactionId: "pi_123",
			paymentIntentId: "pi_123",
			chargeId: "ch_123",
			checkoutSessionId: "cs_123",
			amountPaidCents: null,
			currency: null,
			eventType: "checkout.session.completed",
			externalEventId: "evt_123",
			projectionIdempotencyKey: "stripe:payment:pi_123:projection",
		});
	});

	it("records async payment Checkout webhooks through credit purchase recording", async () => {
		const { repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent(
				"checkout.session.async_payment_succeeded",
				checkoutSessionObject({ payment_intent: "pi_async" }),
				"evt_checkout_async",
			),
		});

		const result = await service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(result).toMatchObject({
			status: "processed",
			eventType: "checkout.session.async_payment_succeeded",
		});
		expect(repositoryInputs[0]).toMatchObject({
			paymentIntentId: "pi_async",
			eventType: "checkout.session.async_payment_succeeded",
			externalEventId: "evt_checkout_async",
			projectionIdempotencyKey: "stripe:payment:pi_async:projection",
		});
	});

	it("records invoice and subscription webhook commands through the subscription repository", async () => {
		const invoice = serviceFixture({
			webhookEvent: stripeEvent("invoice.paid", invoiceObject(), "evt_invoice"),
		});
		const invoiceResult = await invoice.service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(invoiceResult.status).toBe("processed");
		expect(invoice.repositoryInputs[0]).toMatchObject({
			billingAccountId: "user_1",
			stripeCustomerId: "cus_123",
			stripeSubscriptionId: "sub_123",
			invoiceId: "in_123",
			externalProductId: "prod_premium",
			externalPriceId: "price_premium_monthly",
			subscriptionStatus: "active",
			eventType: "invoice.paid",
			externalEventId: "evt_invoice",
			projectionReason: "provider_webhook",
		});

		const subscription = serviceFixture({
			webhookEvent: stripeEvent(
				"customer.subscription.deleted",
				subscriptionObject({
					status: "canceled",
					cancel_at_period_end: false,
					items: { data: [{ id: "si_123", current_period_end: 1_779_926_400 }] },
				}),
				"evt_subscription",
			),
		});
		const subscriptionResult = await subscription.service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(subscriptionResult.status).toBe("processed");
		expect(subscription.repositoryInputs[0]).toMatchObject({
			stripeSubscriptionId: "sub_123",
			invoiceId: "in_123",
			subscriptionStatus: "expired",
			eventType: "customer.subscription.deleted",
			externalEventId: "evt_subscription",
			projectionReason: "provider_webhook",
		});
	});

	it("records failed invoice webhooks as billing retry subscription commands", async () => {
		const { repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent(
				"invoice.payment_failed",
				invoiceObject({ id: "in_failed", status: "open" }),
				"evt_invoice_failed",
			),
		});

		const result = await service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(result).toMatchObject({
			status: "processed",
			eventType: "invoice.payment_failed",
		});
		expect(repositoryInputs[0]).toMatchObject({
			stripeSubscriptionId: "sub_123",
			invoiceId: "in_failed",
			subscriptionStatus: "billing_retry",
			eventType: "invoice.payment_failed",
			externalEventId: "evt_invoice_failed",
			projectionReason: "provider_webhook",
		});
	});

	it("only gates invoice-intent updates on an unissued initial invoice", async () => {
		for (const [status, billing_reason, expected] of [
			["draft", "subscription_create", "ignored"],
			["void", "subscription_create", "processed"],
			["draft", "subscription_cycle", "processed"],
		] as const) {
			const sub = subscriptionObject();
			const { service } = serviceFixture({
				activationInvoice: { status, billing_reason },
				webhookEvent: stripeEvent(
					"customer.subscription.updated",
					{ ...sub, metadata: { ...sub.metadata, quotum_invoice_intent: "operation" } },
					"evt_invoice_update",
				),
			});
			expect(
				(await service.handleWebhook({ rawBody: "{}", signatureHeader: "stripe-signature" }))
					.status,
			).toBe(expected);
		}
	});
	it("records subscription updated webhooks through subscription recording", async () => {
		const { repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent(
				"customer.subscription.updated",
				subscriptionObject({ status: "past_due" }),
				"evt_subscription_updated",
			),
		});

		const result = await service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(result).toMatchObject({
			status: "processed",
			eventType: "customer.subscription.updated",
		});
		expect(repositoryInputs[0]).toMatchObject({
			stripeSubscriptionId: "sub_123",
			subscriptionStatus: "billing_retry",
			eventType: "customer.subscription.updated",
			externalEventId: "evt_subscription_updated",
			projectionReason: "provider_webhook",
		});
	});

	// capability: trial.ending_notice
	it("records trial_will_end webhooks as subscription events that ask for a trial fact", async () => {
		const { repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent(
				"customer.subscription.trial_will_end",
				subscriptionObject({
					status: "trialing",
					trial_start: 1_780_000_000,
					trial_end: 1_781_209_600,
				}),
				"evt_trial_will_end",
			),
		});

		const result = await service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(result).toMatchObject({
			status: "processed",
			eventType: "customer.subscription.trial_will_end",
		});
		expect(repositoryInputs[0]).toMatchObject({
			stripeSubscriptionId: "sub_123",
			eventType: "customer.subscription.trial_will_end",
			externalEventId: "evt_trial_will_end",
			projectionReason: "provider_webhook",
			trialNotice: "ending",
			trialEnd: new Date(1_781_209_600 * 1000),
		});
	});

	it("stores a trial_will_end event it cannot normalize as a retryable subscription event", async () => {
		const { repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent(
				"customer.subscription.trial_will_end",
				subscriptionObject({ status: undefined }),
				"evt_trial_will_end_broken",
			),
		});

		const result = await service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(result.status).toBe("skipped");
		expect(repositoryInputs[0]).toMatchObject({
			eventType: "customer.subscription.trial_will_end",
			externalEventId: "evt_trial_will_end_broken",
			transactionId: "sub_123",
			purchaseKind: "subscription",
		});
	});

	it("records subscription created webhooks through subscription recording", async () => {
		const { repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent(
				"customer.subscription.created",
				subscriptionObject({ latest_invoice: null }),
				"evt_subscription_created",
			),
		});

		const result = await service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(result).toMatchObject({
			status: "processed",
			eventType: "customer.subscription.created",
		});
		expect(repositoryInputs[0]).toMatchObject({
			stripeSubscriptionId: "sub_123",
			invoiceId: null,
			subscriptionStatus: "active",
			eventType: "customer.subscription.created",
			externalEventId: "evt_subscription_created",
			projectionReason: "provider_webhook",
		});
	});

	// capability: refund.sync
	it("records refund and dispute reversals while ignoring charge.refunded", async () => {
		const refund = serviceFixture({
			webhookEvent: stripeEvent("refund.created", refundObject(), "evt_refund"),
		});

		expect(
			await refund.service.handleWebhook({ rawBody: "{}", signatureHeader: "stripe-signature" }),
		).toMatchObject({ status: "processed", eventType: "refund.created" });
		expect(refund.repositoryInputs[0]).toMatchObject({
			reversalReason: "refund",
			reversalId: "re_123",
			paymentIntentId: "pi_123",
			chargeId: "ch_123",
			reversalAmount: 499,
			reversalCurrency: "usd",
			eventType: "refund.created",
			externalEventId: "evt_refund",
		});

		const dispute = serviceFixture({
			webhookEvent: stripeEvent("charge.dispute.created", disputeObject(), "evt_dispute"),
		});

		expect(
			await dispute.service.handleWebhook({ rawBody: "{}", signatureHeader: "stripe-signature" }),
		).toMatchObject({ status: "processed", eventType: "charge.dispute.created" });
		expect(dispute.repositoryInputs[0]).toMatchObject({
			reversalReason: "dispute",
			reversalId: "dp_123",
			paymentIntentId: "pi_123",
			reversalAmount: 499,
			reversalCurrency: "usd",
			eventType: "charge.dispute.created",
			externalEventId: "evt_dispute",
		});

		const chargeRefunded = serviceFixture({
			webhookEvent: stripeEvent(
				"charge.refunded",
				{
					id: "ch_123",
					payment_intent: "pi_123",
					amount_refunded: 499,
					currency: "usd",
					created: 1_780_185_600,
				},
				"evt_charge",
			),
		});

		expect(
			await chargeRefunded.service.handleWebhook({
				rawBody: "{}",
				signatureHeader: "stripe-signature",
			}),
		).toEqual({
			status: "ignored",
			eventType: "charge.refunded",
			entitlements: null,
		});
		expect(chargeRefunded.repositoryInputs).toEqual([]);
	});

	it("records succeeded refund updated webhooks through reversal recording", async () => {
		const { repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent(
				"refund.updated",
				refundObject({ id: "re_updated" }),
				"evt_refund_updated",
			),
		});

		const result = await service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(result).toMatchObject({
			status: "processed",
			eventType: "refund.updated",
		});
		expect(repositoryInputs[0]).toMatchObject({
			reversalReason: "refund",
			reversalId: "re_updated",
			paymentIntentId: "pi_123",
			reversalAmount: 499,
			reversalCurrency: "usd",
			eventType: "refund.updated",
			externalEventId: "evt_refund_updated",
			projectionIdempotencyKey: "stripe:refund:re_updated:reversal",
		});
	});

	it("links identity-only subscription Checkout events without granting entitlements", async () => {
		const { calls, repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent(
				"checkout.session.completed",
				checkoutSessionObject({
					mode: "subscription",
					customer: "cus_subscription",
					metadata: {
						billingAccountId: "user_1",
						productKey: "premium_monthly",
						purchaseKind: "subscription",
					},
				}),
			),
		});

		const result = await service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(result).toEqual({
			status: "processed",
			eventType: "checkout.session.completed",
			entitlements: null,
		});
		expect(calls).toContainEqual({
			method: "linkStripeProviderCustomer",
			input: { billingAccountId: "user_1", stripeCustomerId: "cus_subscription", email: null },
		});
		expect(repositoryInputs).toEqual([]);
	});

	it("rejects missing Stripe signatures before verifying or recording", async () => {
		const { calls, service } = serviceFixture();

		await expect(
			service.handleWebhook({ rawBody: "not-json", signatureHeader: "   " }),
		).rejects.toMatchObject({
			code: "INVALID_REQUEST",
			status: 400,
		});
		expect(calls).toEqual([]);
	});

	it("rejects connected-account and livemode mismatches before repository work", async () => {
		const session = stripeEvent("checkout.session.completed", checkoutSessionObject());
		for (const webhookEvent of [
			{ ...session, account: "acct_other", livemode: false },
			{ ...session, livemode: false },
			{ ...session, account: "acct_expected", livemode: true },
		]) {
			const { calls, repositoryInputs, service } = serviceFixture({
				config: { connectedAccountId: "acct_expected", connectedAccountLivemode: false },
				webhookEvent,
			});
			await expect(
				service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" }),
			).rejects.toMatchObject({
				code: "STRIPE_ACCOUNT_MISMATCH",
				status: 400,
			});
			expect(calls).toEqual([{ method: "constructWebhookEvent", rawBody: "{}", signature: "sig" }]);
			expect(repositoryInputs).toEqual([]);
		}
	});

	it("accepts a matching connected account and livemode", async () => {
		const { service } = serviceFixture({
			config: { connectedAccountId: "acct_expected", connectedAccountLivemode: false },
			webhookEvent: {
				...stripeEvent("checkout.session.completed", checkoutSessionObject()),
				account: "acct_expected",
				livemode: false,
			},
		});
		await expect(
			service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" }),
		).resolves.toMatchObject({ status: "processed" });
	});

	it("rejects non-object verified app events for a connected account", async () => {
		const { service } = serviceFixture({
			config: { connectedAccountId: "acct_expected", connectedAccountLivemode: false },
		});
		await expect(service.handleVerifiedAppEvent(null)).rejects.toMatchObject({
			code: "STRIPE_ACCOUNT_MISMATCH",
			status: 400,
		});
		await expect(service.handleVerifiedAppEvent("evt")).rejects.toMatchObject({
			code: "STRIPE_ACCOUNT_MISMATCH",
			status: 400,
		});
	});

	it("maps plain Stripe signature verifier errors to invalid signature billing errors", async () => {
		const { calls, service } = serviceFixture({
			constructWebhookError: new Error("No signatures found matching the expected signature"),
		});

		await expect(
			service.handleWebhook({ rawBody: "not-json", signatureHeader: "stripe-signature" }),
		).rejects.toMatchObject({
			code: "STRIPE_WEBHOOK_SIGNATURE_INVALID",
			status: 400,
			message: "Stripe webhook signature is invalid",
		});
		expect(calls).toEqual([
			{
				method: "constructWebhookEvent",
				rawBody: "not-json",
				signature: "stripe-signature",
			},
		]);
	});

	it("ignores unsupported valid Stripe events without DB writes", async () => {
		const { repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent("payment_intent.succeeded", { id: "pi_123" }, "evt_unsupported"),
		});

		const result = await service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(result).toEqual({
			status: "ignored",
			eventType: "payment_intent.succeeded",
			entitlements: null,
		});
		expect(repositoryInputs).toEqual([]);
	});

	it("stores retryable skipped Stripe events when supported event normalization fails", async () => {
		const { repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent(
				"checkout.session.completed",
				checkoutSessionObject({ metadata: {} }),
				"evt_missing_metadata",
			),
		});

		const result = await service.handleWebhook({
			rawBody: "{}",
			signatureHeader: "stripe-signature",
		});

		expect(result).toEqual({
			status: "skipped",
			eventType: "checkout.session.completed",
			entitlements: null,
		});
		expect(repositoryInputs[0]).toMatchObject({
			eventType: "checkout.session.completed",
			externalEventId: "evt_missing_metadata",
			transactionId: "pi_123",
			purchaseKind: "consumable",
			rawPayload: checkoutSessionObject({ metadata: {} }),
		});
		expect((repositoryInputs[0] as { processingError: string }).processingError).toContain(
			"Stripe Checkout session product key is required",
		);
	});

	// capability: event.replay
	it("validates Stripe replay provider/channel and processes stored raw payload without signatures", async () => {
		const { calls, repositoryInputs, service } = serviceFixture();

		await expect(
			service.replayStoreEvent(storeEvent({ provider: "google", channel: "android" })),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });

		const result = await service.replayStoreEvent(storeEvent());

		expect(result).toEqual({ status: "processed" });
		expect(calls.map((call) => (call as { method: string }).method)).not.toContain(
			"constructWebhookEvent",
		);
		expect(repositoryInputs[0]).toMatchObject({
			paymentIntentId: "pi_123",
			eventType: "checkout.session.completed",
			externalEventId: "evt_123",
		});
	});

	it("returns retryable when replayed Stripe recordings still skip", async () => {
		const { service } = serviceFixture({ recordingResult: "skipped" });

		const result = await service.replayStoreEvent(storeEvent());

		expect(result).toEqual({
			status: "retryable",
			reason: "stripe_recording_skipped",
		});
	});

	// capability: webhook.ingest
	it("keeps a subscription Checkout whose customer another account holds as a skipped event", async () => {
		const { calls, repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent(
				"checkout.session.completed",
				checkoutSessionObject({
					mode: "subscription",
					payment_intent: undefined,
					subscription: "sub_123",
					metadata: {
						billingAccountId: "user_1",
						productKey: "premium_monthly",
						purchaseKind: "subscription",
					},
				}),
				"evt_plan",
			),
			linkError: new IdentityConflictError(
				"customer_linked_to_other_account",
				"provider customer identity mismatch for Stripe customer id cus_123",
			),
		});

		const result = await service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });

		expect(result).toEqual({
			status: "skipped",
			eventType: "checkout.session.completed",
			entitlements: null,
		});
		expect(repositoryInputs).toEqual([
			{
				eventType: "checkout.session.completed",
				externalEventId: "evt_plan",
				transactionId: "sub_123",
				purchaseKind: "subscription",
				processingError:
					"stripe_customer_linked_to_other_account: provider customer identity mismatch for Stripe customer id cus_123",
				rawPayload: expect.objectContaining({ mode: "subscription" }),
				replayStoreEventId: undefined,
			},
		]);
		expect(calls.map((call) => (call as { method: string }).method)).toEqual([
			"constructWebhookEvent",
			"linkStripeProviderCustomer",
			"recordStripeSkippedEvent",
		]);
	});

	it("does not hide a failure that is not an identity conflict", async () => {
		const { service } = serviceFixture({
			webhookEvent: stripeEvent(
				"checkout.session.completed",
				checkoutSessionObject({
					mode: "subscription",
					metadata: {
						billingAccountId: "user_1",
						productKey: "premium_monthly",
						purchaseKind: "subscription",
					},
				}),
			),
			linkError: new Error("connection reset"),
		});

		await expect(service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" })).rejects.toThrow(
			"connection reset",
		);
	});

	// capability: webhook.ingest
	it("reports an event kept as skipped on an identity conflict at warn", async () => {
		const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
		const logger: BillingLogger = {
			info() {},
			warn(message, context) {
				warnings.push({ message, context });
			},
			error() {},
		};
		const { service } = serviceFixture({
			config: { projectKey: "acme" } as never,
			logger,
			recordingSkipReason: "stripe_account_linked_to_other_customer",
		});

		const result = await service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });

		expect(result).toEqual({
			status: "skipped",
			eventType: "checkout.session.completed",
			entitlements: null,
		});
		expect(warnings).toEqual([
			{
				message: "Stripe event kept as skipped on an identity conflict",
				context: {
					provider: "stripe",
					project: "acme",
					eventId: "evt_123",
					eventType: "checkout.session.completed",
					reason: "stripe_account_linked_to_other_customer",
				},
			},
		]);
	});

	it("stays quiet for skips that are not identity conflicts", async () => {
		const warnings: unknown[] = [];
		const { service } = serviceFixture({
			logger: { info() {}, error() {}, warn: (message) => warnings.push(message) },
			recordingResult: "skipped",
		});

		await service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });

		expect(warnings).toEqual([]);
	});

	it("retries a replayed identity conflict under its reason", async () => {
		const { service } = serviceFixture({
			recordingSkipReason: "stripe_event_identity_changed",
		});

		const result = await service.replayStoreEvent(storeEvent());

		expect(result).toEqual({ status: "retryable", reason: "stripe_event_identity_changed" });
	});

	// capability: refund.sync
	it("records a reversal against the invoice its payment settled", async () => {
		const { calls, repositoryInputs, service } = serviceFixture({
			webhookEvent: stripeEvent("refund.created", refundObject(), "evt_refund"),
			reversalSkipReason: "stripe_reversal_payment_unmatched",
			paymentInvoice: "in_123",
		});

		const result = await service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });

		expect(result).toEqual({
			status: "processed",
			eventType: "refund.created",
			entitlements: entitlementSnapshot,
		});
		expect(calls).toContainEqual({
			method: "findInvoiceIdForPaymentIntent",
			paymentIntentId: "pi_123",
		});
		expect(repositoryInputs[1]).toMatchObject({
			invoiceId: "in_123",
			reversalReason: "refund",
			reversalId: "re_123",
			paymentIntentId: "pi_123",
			externalEventId: "evt_refund",
			projectionIdempotencyKey: "stripe:refund:re_123:reversal",
		});
	});

	// capability: refund.sync
	it("asks Stripe for an invoice only when a reversal matched no purchase", async () => {
		const matched = serviceFixture({
			webhookEvent: stripeEvent("refund.created", refundObject(), "evt_refund"),
			paymentInvoice: "in_123",
		});
		const invalid = serviceFixture({
			webhookEvent: stripeEvent("refund.created", refundObject(), "evt_refund"),
			recordingResult: "skipped",
			paymentInvoice: "in_123",
		});

		await matched.service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });
		const skipped = await invalid.service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });

		expect(skipped).toEqual({ status: "skipped", eventType: "refund.created", entitlements: null });
		for (const fixture of [matched, invalid]) {
			expect(fixture.calls.map((call) => (call as { method: string }).method)).toEqual([
				"constructWebhookEvent",
				"recordStripeCreditReversalAndEnqueueProjection",
			]);
		}
	});

	// capability: event.replay
	it("names the cause when a replayed reversal still matches nothing", async () => {
		const refundEvent = storeEvent({
			external_event_id: "evt_refund",
			event_type: "refund.created",
			transaction_id: "re_123",
			raw_payload: stripeEvent("refund.created", refundObject(), "evt_refund"),
		});
		const noInvoice = serviceFixture({ reversalSkipReason: "stripe_reversal_payment_unmatched" });
		const denied = serviceFixture({
			reversalSkipReason: "stripe_reversal_payment_unmatched",
			paymentInvoice: Object.assign(new Error("rk_test_masked lacks a permission"), {
				statusCode: 403,
			}),
		});
		const unavailable = serviceFixture({
			reversalSkipReason: "stripe_reversal_payment_unmatched",
			paymentInvoice: new Error("socket hang up"),
		});

		expect(await noInvoice.service.replayStoreEvent(refundEvent)).toEqual({
			status: "retryable",
			reason: "stripe_reversal_payment_unmatched",
		});
		expect(await denied.service.replayStoreEvent(refundEvent)).toEqual({
			status: "retryable",
			reason: "stripe_reversal_invoice_lookup_failed",
		});
		expect(denied.repositoryInputs[1]).toEqual({
			eventType: "refund.created",
			externalEventId: "evt_refund",
			transactionId: "re_123",
			purchaseKind: null,
			processingError: "Stripe invoice lookup for the reversed payment failed with status 403",
			rawPayload: refundObject(),
			replayStoreEventId: refundEvent.id,
		});
		await unavailable.service.replayStoreEvent(refundEvent);
		expect(unavailable.repositoryInputs[1]).toMatchObject({
			processingError: "Stripe invoice lookup for the reversed payment failed",
		});
	});

	it("ignores unsupported stored Stripe replay events without signature verification", async () => {
		const { calls, repositoryInputs, service } = serviceFixture();

		const result = await service.replayStoreEvent(
			storeEvent({
				external_event_id: "evt_unsupported_replay",
				event_type: "payment_intent.succeeded",
				transaction_id: "pi_replay",
				raw_payload: { id: "pi_replay" },
			}),
		);

		expect(result).toEqual({
			status: "ignored",
			reason: "stripe_store_event_not_recordable",
		});
		expect(calls.map((call) => (call as { method: string }).method)).not.toContain(
			"constructWebhookEvent",
		);
		expect(repositoryInputs).toEqual([]);
	});

	it("rejects replay rows whose full Stripe payload event type conflicts with the row", async () => {
		const { repositoryInputs, service } = serviceFixture();

		await expect(
			service.replayStoreEvent(
				storeEvent({
					external_event_id: "evt_row",
					event_type: "invoice.paid",
					raw_payload: stripeEvent("refund.created", refundObject(), "evt_row"),
				}),
			),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
		expect(repositoryInputs).toEqual([]);
	});

	it("rejects replay rows whose full Stripe payload event id conflicts with the row", async () => {
		const { repositoryInputs, service } = serviceFixture();

		await expect(
			service.replayStoreEvent(
				storeEvent({
					external_event_id: "evt_row",
					event_type: "invoice.paid",
					raw_payload: stripeEvent("invoice.paid", invoiceObject(), "evt_other"),
				}),
			),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
		expect(repositoryInputs).toEqual([]);
	});

	// capability: subscription.reconcile
	it("retrieves provider subscriptions and records provider reconciliation commands", async () => {
		const { calls, repositoryInputs, service } = serviceFixture({
			retrievedSubscription: subscriptionObject(),
		});

		const readStartedAt = Math.floor(Date.now() / 1000);
		const result = await service.reconcileSubscription(reconciliationSubscription());
		const recordedAt = Math.floor(Date.now() / 1000);

		expect(result).toEqual({ status: "processed" });
		expect(calls).toContainEqual({
			method: "retrieveSubscription",
			subscriptionId: "sub_123",
		});
		// The live read is ordered from when it began, so events Stripe created before it are stale.
		const order =
			(repositoryInputs[0] as { providerEventCreated?: number }).providerEventCreated ?? 0;
		expect(order).toBeGreaterThanOrEqual(readStartedAt - STRIPE_LIVE_READ_ORDER_MARGIN_SECONDS);
		expect(order).toBeLessThanOrEqual(recordedAt - STRIPE_LIVE_READ_ORDER_MARGIN_SECONDS);
		expect(repositoryInputs[0]).toMatchObject({
			billingAccountId: "user_1",
			stripeCustomerId: "cus_123",
			stripeSubscriptionId: "sub_123",
			eventType: "provider_reconciliation",
			externalEventId: null,
			projectionReason: "provider_reconciliation",
		});
	});

	it("records Stripe SDK decimal prices as exact JSON strings for reconciliation", async () => {
		const decimal = "123456.123456789012";
		const { repositoryInputs, service } = serviceFixture({
			retrievedSubscription: subscriptionObject({
				items: {
					data: [
						{
							id: "si_123",
							current_period_end: 1_782_777_600,
							price: {
								id: "price_premium_monthly",
								product: "prod_premium",
								unit_amount_decimal: Stripe.Decimal.from(decimal),
							},
						},
					],
				},
			}),
		});

		await service.reconcileSubscription(reconciliationSubscription());

		expect(repositoryInputs[0]).toMatchObject({
			rawPayload: { items: { data: [{ price: { unit_amount_decimal: decimal } }] } },
		});
	});

	it("orders a live read by the database clock when the host clock runs ahead", async () => {
		const databaseNow = new Date("2026-06-01T12:00:00.250Z");
		const { repositoryInputs, service } = serviceFixture({
			databaseNow,
			retrievedSubscription: subscriptionObject(),
		});
		setSystemTime(new Date(databaseNow.getTime() + 2 * 86_400_000));
		try {
			expect(await service.reconcileSubscription(reconciliationSubscription())).toEqual({
				status: "processed",
			});
		} finally {
			setSystemTime();
		}
		const order =
			(repositoryInputs[0] as { providerEventCreated?: number }).providerEventCreated ?? 0;
		expect(order).toBe(
			Math.floor(databaseNow.getTime() / 1000) - STRIPE_LIVE_READ_ORDER_MARGIN_SECONDS,
		);
	});

	it("returns skipped when Stripe subscription reconciliation recording skips", async () => {
		const { repositoryInputs, service } = serviceFixture({
			recordingResult: "skipped",
			retrievedSubscription: subscriptionObject(),
		});

		const result = await service.reconcileSubscription(reconciliationSubscription());

		expect(result).toEqual({ status: "skipped" });
		expect(repositoryInputs[0]).toMatchObject({
			stripeSubscriptionId: "sub_123",
			eventType: "provider_reconciliation",
			projectionReason: "provider_reconciliation",
		});
	});

	it("rejects non-web Stripe provider subscription reconciliation rows", async () => {
		const { calls, service } = serviceFixture();

		await expect(
			service.reconcileSubscription(reconciliationSubscription({ channel: "ios" })),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
		expect(calls).toEqual([]);
	});

	it("rejects non-Stripe provider subscription reconciliation rows", async () => {
		const { service } = serviceFixture();

		await expect(
			service.reconcileSubscription(
				reconciliationSubscription({ provider: "google", channel: "android" }),
			),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
	});
});

describe("provider account identity", () => {
	async function recordWrites(accountIdentity?: string | null) {
		const configOverride = accountIdentity === undefined ? {} : { accountIdentity };
		const checkout = serviceFixture({ config: configOverride });
		await checkout.service.createCheckoutSession({
			billingAccountId: "user_1",
			productKey: "credits_100",
			idempotencyKey: "checkout-idempotency-key",
		});
		const creditPurchase = serviceFixture({ config: configOverride });
		await creditPurchase.service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });
		const subscription = serviceFixture({
			config: configOverride,
			webhookEvent: stripeEvent("invoice.paid", invoiceObject(), "evt_invoice"),
		});
		await subscription.service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });
		const identityOnly = serviceFixture({
			config: configOverride,
			webhookEvent: stripeEvent(
				"checkout.session.completed",
				checkoutSessionObject({
					mode: "subscription",
					metadata: {
						billingAccountId: "user_1",
						productKey: "premium_monthly",
						purchaseKind: "subscription",
					},
				}),
			),
		});
		await identityOnly.service.handleWebhook({ rawBody: "{}", signatureHeader: "sig" });
		const reconciliation = serviceFixture({ config: configOverride });
		await reconciliation.service.reconcileSubscription(reconciliationSubscription());

		const linkInputs = [checkout, identityOnly].flatMap(({ calls }) =>
			calls
				.map((call) => call as { method: string; input?: unknown })
				.filter((call) => call.method === "linkStripeProviderCustomer")
				.map((call) => call.input),
		);
		return {
			checkoutRequests: checkout.checkoutRequestInputs,
			customerLinks: linkInputs,
			creditPurchases: creditPurchase.repositoryInputs,
			subscriptions: [...subscription.repositoryInputs, ...reconciliation.repositoryInputs],
		};
	}

	it("forwards the configured identity to every provider row write", async () => {
		const writes = await recordWrites("acct_identity");

		expect(writes.checkoutRequests).toHaveLength(1);
		expect(writes.customerLinks).toHaveLength(2);
		expect(writes.creditPurchases).toHaveLength(1);
		expect(writes.subscriptions).toHaveLength(2);
		for (const input of Object.values(writes).flat()) {
			expect(input).toHaveProperty("providerAccountId", "acct_identity");
		}
	});

	it("omits providerAccountId when no identity is configured", async () => {
		for (const accountIdentity of [undefined, null]) {
			const writes = await recordWrites(accountIdentity);

			expect(Object.values(writes).flat()).toHaveLength(6);
			for (const input of Object.values(writes).flat()) {
				expect(input).not.toHaveProperty("providerAccountId");
			}
		}
	});

	it("never forwards the connected account as the identity", async () => {
		const { checkoutRequestInputs, service } = serviceFixture({
			config: { connectedAccountId: "acct_connected", connectedAccountLivemode: false },
		});

		await service.createCheckoutSession({
			billingAccountId: "user_1",
			productKey: "credits_100",
			idempotencyKey: "checkout-idempotency-key",
		});

		expect(checkoutRequestInputs[0]).not.toHaveProperty("providerAccountId");
	});
});

describe("checkout expiration", () => {
	it("expires only an open session owned by this account", async () => {
		const { service, calls } = serviceFixture({
			statusSession: { status: "open", payment_status: "unpaid" },
		});
		expect(
			await service.expireCheckoutSession({ billingAccountId: "user_1", sessionId: "cs_123" }),
		).toMatchObject({ status: "expired", paymentStatus: "unpaid" });
		expect(
			calls.filter((call) => (call as { method: string }).method === "expireCheckoutSession"),
		).toHaveLength(1);
	});
	it("does not expire another account's session", async () => {
		const { service, calls } = serviceFixture({
			statusSession: {
				status: "open",
				client_reference_id: "other",
				metadata: { billingAccountId: "other" },
			},
		});
		await expect(
			service.expireCheckoutSession({ billingAccountId: "user_1", sessionId: "cs_123" }),
		).rejects.toMatchObject({
			message: "Stripe Checkout session does not belong to customer",
			code: "STRIPE_CHECKOUT_SESSION_ACCOUNT_MISMATCH",
			status: 403,
		});
		expect(
			calls.filter((call) => (call as { method: string }).method === "expireCheckoutSession"),
		).toHaveLength(0);
	});
	it("returns paid when completion wins the expiration race", async () => {
		const { service } = serviceFixture({
			statusSession: { status: "open", payment_status: "unpaid" },
			expireRace: true,
		});
		expect(
			await service.expireCheckoutSession({ billingAccountId: "user_1", sessionId: "cs_123" }),
		).toMatchObject({ status: "complete", paymentStatus: "paid" });
	});
	it("passes the fixed expiration deadline to Stripe", async () => {
		const { service, calls } = serviceFixture();
		await service.createCheckoutSession({
			billingAccountId: "user_1",
			productKey: "premium_monthly",
			expiresAt: 1900000000,
		});
		expect(
			calls.find((call) => (call as { method: string }).method === "createCheckoutSession"),
		).toMatchObject({ params: { expires_at: 1900000000 } });
	});
});
