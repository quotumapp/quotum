import type Stripe from "stripe";
import type {
	AppleDecodedNotificationPayload,
	AppleDecodedRenewalInfoPayload,
	AppleDecodedTransactionPayload,
} from "../../../src/providers/apple/types";
import { createFakeStripeIdempotency } from "../../../src/providers/stripe/testing/fake-idempotency";
import { createFakeStripePromotions } from "../../../src/providers/stripe/testing/fake-promotions";
import type { DeepPartial } from "../../helpers/deep-partial";

type JsonRecord = Record<string, unknown>;

function attachFailNext<T extends { client: object }>(value: T) {
	const pending = new Map<string, Error>();
	const client = new Proxy(value.client, {
		get(target, prop, receiver) {
			const orig = Reflect.get(target, prop, receiver);
			if (typeof orig !== "function") {
				return orig;
			}
			return (...args: unknown[]) => {
				const error = pending.get(String(prop));
				if (error !== undefined) {
					pending.delete(String(prop));
					throw error;
				}
				return orig.apply(target, args);
			};
		},
	});
	return {
		...value,
		client,
		failNext(method: string, error: Error) {
			pending.set(method, error);
		},
	};
}
type AppleDateInput = Date | number | string;
const farFutureSubscriptionExpiry = "2099-06-30T00:00:00.000Z";
const farFutureSubscriptionPeriodEnd = 4_086_460_800;
const seededStripeEchoCreditsAmount = 499;
/** The client secret every embedded fake Checkout session answers. */
export const embeddedClientSecret = "cs_test_integration_secret_fake";

interface FakeAppleStoreKitClientOptions {
	transactionId: string;
	originalTransactionId: string;
	productId?: string;
	purchaseDate?: AppleDateInput;
	expiresDate?: AppleDateInput;
}

interface FakeGooglePlayClientOptions {
	obfuscatedAccountId: string;
	productId?: string;
	subscriptionProductId?: string;
	basePlanId?: string;
	quantity?: number;
	refundableQuantity?: number;
}

interface FakeStripeRefund {
	id: string;
	status: string;
	amount: number;
	currency: string;
	payment_intent: string;
	metadata: Record<string, string>;
}

interface FakeStripeBillingClientOptions {
	event?: JsonRecord;
	constructWebhookError?: Error;
	createCustomerId?: (input: { billingAccountId: string; email: string | null }) => string;
	createCheckoutSessionFailures?: number;
	checkoutSession?: JsonRecord;
	/** The invoice each PaymentIntent settled; a payment that is absent settled none. */
	invoicePayments?: Record<string, string>;
	/** The status Stripe reports for each refund it creates; `succeeded` when absent. */
	refundStatus?: string;
}

export function createFakeAppleStoreKitClient(options: FakeAppleStoreKitClientOptions) {
	const calls: string[] = [];
	let appAccountToken = "00000000-0000-0000-0000-000000000000";
	let renewalAppAccountToken: string | undefined = appAccountToken;
	let transactionAppAccountToken: string | undefined = appAccountToken;
	let expiresDate: AppleDateInput = options.expiresDate ?? farFutureSubscriptionExpiry;
	let productId = options.productId ?? "premium_monthly";
	let notificationType = "DID_RENEW";
	let notificationUuid = "00000000-0000-0000-0000-000000000001";
	let storeKitStatus = 1;

	const renewalInfo = (): AppleDecodedRenewalInfoPayload => ({
		autoRenewProductId: productId,
		autoRenewStatus: 1,
		environment: "Sandbox",
		...appleAccountTokenPayload(renewalAppAccountToken),
	});
	const transaction = (): AppleDecodedTransactionPayload => ({
		bundleId: "com.acme.app",
		environment: "Sandbox",
		expiresDate: appleDateMillis(expiresDate),
		originalTransactionId: options.originalTransactionId,
		productId,
		purchaseDate: appleDateMillis(options.purchaseDate ?? "2026-05-31T00:00:00.000Z"),
		transactionId: options.transactionId,
		type: "Auto-Renewable Subscription",
		webOrderLineItemId: `${options.originalTransactionId}_line`,
		...appleAccountTokenPayload(transactionAppAccountToken),
	});
	const notification = (): AppleDecodedNotificationPayload => ({
		data: {
			bundleId: "com.acme.app",
			environment: "Sandbox",
			status: 1,
		},
		notificationType,
		notificationUUID: notificationUuid,
	});

	return attachFailNext({
		calls,
		client: {
			async getLatestSubscriptionStatus(originalTransactionId: string) {
				calls.push(`getLatestSubscriptionStatus:${originalTransactionId}`);

				return {
					environment: "sandbox" as const,
					renewalInfo: renewalInfo(),
					storeKitStatus,
					transaction: transaction(),
				};
			},
			async verifyNotification(signedPayload: string) {
				calls.push(`verifyNotification:${signedPayload}`);

				return {
					environment: "sandbox" as const,
					notification: notification(),
					renewalInfo: renewalInfo(),
					transaction: transaction(),
				};
			},
			async verifyTransaction(transactionId: string) {
				calls.push(`verifyTransaction:${transactionId}`);

				return {
					environment: "sandbox" as const,
					renewalInfo: renewalInfo(),
					transaction: transaction(),
				};
			},
		},
		setAppAccountToken(token: string) {
			appAccountToken = token;
			renewalAppAccountToken = token;
			transactionAppAccountToken = token;
		},
		setRenewalAppAccountToken(token: string | undefined) {
			renewalAppAccountToken = token;
		},
		setTransactionAppAccountToken(token: string | undefined) {
			transactionAppAccountToken = token;
		},
		/** The product the transactions this client returns from now on report. */
		setProductId(next: string) {
			productId = next;
		},
		/** The subscription's expiry in the transactions this client returns from now on. */
		setExpiresDate(next: AppleDateInput) {
			expiresDate = next;
		},
		/** The next notifications' type and id; the id is the event's idempotency key. */
		setNotification(next: { type: string; uuid: string }) {
			notificationType = next.type;
			notificationUuid = next.uuid;
		},
		/** The StoreKit status that provider reconciliation reads back (1 active, 2 expired). */
		setStoreKitStatus(next: number) {
			storeKitStatus = next;
		},
	});
}

export function createFakeGooglePlayClient(options: FakeGooglePlayClientOptions) {
	const calls: string[] = [];
	const productId = options.productId ?? "echo_credits_10";
	const subscriptionProductId = options.subscriptionProductId ?? "premium_monthly";
	const basePlanId = options.basePlanId ?? "monthly-base";
	const quantity = options.quantity ?? 1;
	let refundableQuantity = options.refundableQuantity ?? quantity;
	let productPurchaseState = "PURCHASED";
	let productConsumptionState = "CONSUMPTION_STATE_YET_TO_BE_CONSUMED";
	let subscriptionLineItemOverrides: Record<string, unknown> = {};

	return attachFailNext({
		calls,
		client: {
			async acknowledgeProductPurchase(productId: string, token: string) {
				calls.push(`acknowledgeProductPurchase:${productId}:${token}`);
			},
			async acknowledgeSubscriptionPurchase(
				subscriptionId: string,
				token: string,
				obfuscatedAccountId: string,
			) {
				calls.push(
					`acknowledgeSubscriptionPurchase:${subscriptionId}:${token}:${obfuscatedAccountId}`,
				);
			},
			async consumeProductPurchase(productId: string, token: string) {
				calls.push(`consumeProductPurchase:${productId}:${token}`);
			},
			async getProductPurchase(token: string) {
				calls.push(`getProductPurchase:${token}`);

				return {
					acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
					obfuscatedExternalAccountId: options.obfuscatedAccountId,
					orderId: "GPA.1111-2222-3333-44444",
					productLineItem: [
						{
							productId,
							productOfferDetails: {
								consumptionState: productConsumptionState,
								quantity,
								refundableQuantity,
							},
						},
					],
					purchaseCompletionTime: "2026-05-31T00:00:00.000Z",
					purchaseStateContext: {
						purchaseState: productPurchaseState,
					},
				};
			},
			async getSubscriptionPurchase(token: string) {
				calls.push(`getSubscriptionPurchase:${token}`);

				return {
					acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
					externalAccountIdentifiers: {
						obfuscatedExternalAccountId: options.obfuscatedAccountId,
					},
					latestOrderId: "GPA.5555-6666-7777-88888",
					lineItems: [
						{
							autoRenewingPlan: {
								autoRenewEnabled: true,
							},
							expiryTime: farFutureSubscriptionExpiry,
							offerDetails: {
								basePlanId,
							},
							productId: subscriptionProductId,
							...subscriptionLineItemOverrides,
						},
					],
					startTime: "2026-05-31T00:00:00.000Z",
					subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
				};
			},
		},
		setProductPurchaseState(state: "PURCHASED" | "CANCELLED") {
			productPurchaseState = state;
		},
		setProductConsumptionState(
			state: "CONSUMPTION_STATE_YET_TO_BE_CONSUMED" | "CONSUMPTION_STATE_CONSUMED",
		) {
			productConsumptionState = state;
		},
		setRefundableQuantity(value: number) {
			refundableQuantity = value;
		},
		/** Merges fields such as `offerPhase` or `expiryTime` into the subscription line item. */
		setSubscriptionLineItem(overrides: Record<string, unknown>) {
			subscriptionLineItemOverrides = overrides;
		},
	});
}

export function createFakeStripeBillingClient(options: FakeStripeBillingClientOptions = {}) {
	const calls: string[] = [];
	const checkoutSessionParams: Stripe.Checkout.SessionCreateParams[] = [];
	const subscriptionCreateParams: Stripe.SubscriptionCreateParams[] = [];
	const createdSubscriptions = new Map<string, JsonRecord>();
	const subscriptionsByIdempotencyKey = new Map<string, JsonRecord>();
	let loseNextSubscriptionCreate = false;
	const portalSessionParams: Stripe.BillingPortal.SessionCreateParams[] = [];
	const expiredSessions = new Set<string>();
	const embeddedSessionSecrets = new Map<string, string>();
	const invoices = new Map<
		string,
		{
			id: string;
			metadata: unknown;
			lines: Stripe.InvoiceAddLinesParams.Line[];
			customer: string | null;
			total: number;
			status: "draft" | "open" | "paid" | "void";
			currency: string;
			paymentIntentId: string;
		}
	>();
	const invoicesByIdempotencyKey = new Map<string, string>();
	const invoiceLineKeys = new Set<string>();
	let checkoutSessionFailuresRemaining = options.createCheckoutSessionFailures ?? 0;
	const deletedCustomers = new Set<string>();
	const idempotency = createFakeStripeIdempotency();
	const promotions = createFakeStripePromotions(idempotency);
	const subscriptionUpdates: Array<{
		subscriptionId: string;
		params: Stripe.SubscriptionUpdateParams;
		idempotencyKey: string;
	}> = [];
	const subscriptionCancellations: Array<{ subscriptionId: string; idempotencyKey: string }> = [];
	const setupSessions = new Map<
		string,
		{
			id: string;
			customerId: string;
			setupIntentId: string;
			metadata: unknown;
			status: "open" | "complete" | "expired";
			paymentMethod: JsonRecord | null;
		}
	>();
	const setupSessionsByIdempotencyKey = new Map<string, string>();
	const defaultPaymentMethodWrites: Array<{
		customerId: string;
		paymentMethodId: string;
		idempotencyKey: string;
	}> = [];
	const invoiceCreateParams: Stripe.InvoiceCreateParams[] = [];
	const refundCreates: Array<{
		paymentIntentId: string;
		amountMinor: number;
		metadata: Record<string, string>;
		idempotencyKey: string;
	}> = [];
	const refundsByIdempotencyKey = new Map<string, FakeStripeRefund>();
	const refundsByPaymentIntent = new Map<string, FakeStripeRefund[]>();
	let refundStatus = options.refundStatus ?? "succeeded";
	let loseNextRefundCreate = false;
	const subscriptionDiscounts = new Map<string, Array<{ id: string; couponId: string | null }>>();
	let event =
		options.event ?? stripeEvent("customer.subscription.updated", stripeSubscriptionObject());

	const requireSetupSession = (sessionId: string) => {
		const session = setupSessions.get(sessionId);
		if (session === undefined) throw new Error(`Unknown fake Stripe setup session: ${sessionId}`);
		return session;
	};

	return attachFailNext({
		calls,
		checkoutSessionParams,
		subscriptionCreateParams,
		/** The next create stores the subscription, then throws, as a response that never arrived. */
		loseNextSubscriptionCreate() {
			loseNextSubscriptionCreate = true;
		},
		/** Forgets every idempotency key and replay, simulating Stripe's 24 hour expiry. */
		expireIdempotencyKeys() {
			idempotency.expireAll();
			promotions.expireIdempotencyKeys();
			subscriptionsByIdempotencyKey.clear();
			invoicesByIdempotencyKey.clear();
			invoiceLineKeys.clear();
			refundsByIdempotencyKey.clear();
		},
		defaultPaymentMethodWrites,
		invoiceCreateParams,
		/** Every refund the service asked for, in order. */
		refundCreates,
		/** The status Stripe reports for the refunds it creates from now on. */
		setRefundStatus(status: string) {
			refundStatus = status;
		},
		/** The next refund is created, then the call throws, as a response that never arrived. */
		loseNextRefundCreate() {
			loseNextRefundCreate = true;
		},
		/** Stripe's refunds of a payment, as a list call returns them. */
		refundsOf(paymentIntentId: string) {
			return refundsByPaymentIntent.get(paymentIntentId) ?? [];
		},
		/** Deletes a customer as the Stripe Dashboard does: every later use of its id is refused. */
		deleteCustomer(customerId: string) {
			deletedCustomers.add(customerId);
		},
		/** The event the next verified webhook delivers; the signature check itself is faked. */
		setWebhookEvent(next: JsonRecord) {
			event = next;
		},
		/** Drives the fake through a customer finishing hosted setup with a saved card. */
		completeSetupSession(sessionId: string) {
			const session = requireSetupSession(sessionId);
			session.status = "complete";
			session.paymentMethod = {
				id: `pm_setup_${sessionId}`,
				type: "card",
				card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2031 },
			};
			return { setupIntentId: session.setupIntentId, paymentMethodId: `pm_setup_${sessionId}` };
		},
		/** Drives the fake through a hosted link the customer never finished. */
		expireSetupSession(sessionId: string) {
			requireSetupSession(sessionId).status = "expired";
		},
		promotions: promotions.state,
		subscriptionUpdates,
		subscriptionCancellations,
		subscriptionDiscounts,
		client: {
			async retrieveSubscriptionDiscounts(subscriptionId: string) {
				calls.push(`retrieveSubscriptionDiscounts:${subscriptionId}`);
				return subscriptionDiscounts.get(subscriptionId) ?? [];
			},
			async updateSubscription(
				subscriptionId: string,
				params: Stripe.SubscriptionUpdateParams,
				idempotencyKey: string,
			) {
				calls.push(`updateSubscription:${idempotencyKey}`);
				idempotency.claim(idempotencyKey, `POST /v1/subscriptions/${subscriptionId}`, params);
				subscriptionUpdates.push({ subscriptionId, params, idempotencyKey });
				return { id: subscriptionId };
			},
			async cancelSubscription(subscriptionId: string, idempotencyKey: string) {
				calls.push(`cancelSubscription:${idempotencyKey}`);
				idempotency.claim(idempotencyKey, `DELETE /v1/subscriptions/${subscriptionId}`);
				subscriptionCancellations.push({ subscriptionId, idempotencyKey });
				return { id: subscriptionId };
			},
			createCoupon: promotions.createCoupon,
			retrieveCoupon: promotions.retrieveCoupon,
			createPromotionCode: promotions.createPromotionCode,
			updatePromotionCode: promotions.updatePromotionCode,
			findPromotionCodes: promotions.findPromotionCodes,
			async createCheckoutSession(
				params: Stripe.Checkout.SessionCreateParams,
				idempotencyKey?: string,
			) {
				calls.push("createCheckoutSession");
				checkoutSessionParams.push(params);
				if (typeof params.customer === "string" && deletedCustomers.has(params.customer)) {
					// Shaped like stripe-node's error for a customer id Stripe no longer has.
					throw Object.assign(new Error(`No such customer: '${params.customer}'`), {
						type: "StripeInvalidRequestError",
						rawType: "invalid_request_error",
						code: "resource_missing",
						param: "customer",
						statusCode: 400,
					});
				}
				if (checkoutSessionFailuresRemaining > 0) {
					checkoutSessionFailuresRemaining -= 1;
					throw new Error("Fake Stripe Checkout is temporarily unavailable");
				}
				idempotency.claim(idempotencyKey, "POST /v1/checkout/sessions", params);
				if (params.ui_mode === "embedded_page") {
					// An embedded session has no URL; Stripe answers its client secret on every read.
					embeddedSessionSecrets.set("cs_test_integration", embeddedClientSecret);
					return { id: "cs_test_integration", url: null, client_secret: embeddedClientSecret };
				}
				if (params.mode !== "setup") {
					return {
						id: "cs_test_integration",
						url: "https://checkout.stripe.test/session/cs_test_integration",
					};
				}
				// Stripe replays the original session for a repeated idempotency key.
				const existing =
					idempotencyKey === undefined
						? undefined
						: setupSessionsByIdempotencyKey.get(idempotencyKey);
				const id = existing ?? `cs_setup_integration_${setupSessions.size + 1}`;
				if (existing === undefined) {
					setupSessions.set(id, {
						id,
						customerId: String(params.customer ?? ""),
						setupIntentId: `seti_${id}`,
						metadata: params.setup_intent_data?.metadata,
						status: "open",
						paymentMethod: null,
					});
					if (idempotencyKey !== undefined) setupSessionsByIdempotencyKey.set(idempotencyKey, id);
				}
				return { id, url: `https://checkout.stripe.test/setup/${id}` };
			},
			async retrieveSetupCheckoutSession(sessionId: string) {
				calls.push(`retrieveSetupCheckoutSession:${sessionId}`);
				const session = requireSetupSession(sessionId);
				return {
					id: session.id,
					mode: "setup",
					status: session.status,
					setup_intent: session.setupIntentId,
				};
			},
			async retrieveSetupIntent(setupIntentId: string) {
				calls.push(`retrieveSetupIntent:${setupIntentId}`);
				const session = [...setupSessions.values()].find(
					(entry) => entry.setupIntentId === setupIntentId,
				);
				if (session === undefined) {
					throw new Error(`Unknown fake Stripe setup intent: ${setupIntentId}`);
				}
				return {
					id: setupIntentId,
					status: session.paymentMethod === null ? "requires_payment_method" : "succeeded",
					customer: session.customerId,
					metadata: session.metadata,
					payment_method: session.paymentMethod
						? { ...session.paymentMethod, customer: session.customerId }
						: null,
				};
			},
			async updateCustomerDefaultPaymentMethod(input: {
				customerId: string;
				paymentMethodId: string;
				idempotencyKey: string;
			}) {
				calls.push(`updateCustomerDefaultPaymentMethod:${input.idempotencyKey}`);
				idempotency.claim(input.idempotencyKey, `POST /v1/customers/${input.customerId}`, {
					invoice_settings: { default_payment_method: input.paymentMethodId },
				});
				defaultPaymentMethodWrites.push(input);
			},
			async createCustomer(input: {
				billingAccountId: string;
				email: string | null;
				idempotencyScope?: string | null;
				linkGeneration?: number;
			}) {
				const { billingAccountId } = input;
				calls.push(`createCustomer:${billingAccountId}`);
				// As Stripe replays a creation: the same account gets the same customer until an
				// unlink changes the request's idempotency key.
				const generation = input.linkGeneration ?? 0;
				const replayed = stripeCustomerIdForBillingAccount(billingAccountId);

				return {
					id:
						options.createCustomerId?.(input) ??
						(generation > 0 ? `${replayed}_${generation}` : replayed),
				};
			},
			async createPortalSession(params: Stripe.BillingPortal.SessionCreateParams) {
				calls.push("createPortalSession");
				portalSessionParams.push(params);

				return { url: "https://billing.stripe.test/session/bps_integration" };
			},
			constructWebhookEvent(rawBody: string, signature: string) {
				calls.push(`constructWebhookEvent:${rawBody}:${signature}`);

				if (options.constructWebhookError !== undefined) {
					throw options.constructWebhookError;
				}

				return event;
			},
			async retrievePaymentIntent(id: string) {
				calls.push(`retrievePaymentIntent:${id}`);
				return { id, latest_charge: "ch_integration" };
			},
			async findInvoiceIdForPaymentIntent(paymentIntentId: string) {
				calls.push(`findInvoiceIdForPaymentIntent:${paymentIntentId}`);
				return options.invoicePayments?.[paymentIntentId] ?? null;
			},
			async findPaymentIntentForInvoice(invoiceId: string) {
				calls.push(`findPaymentIntentForInvoice:${invoiceId}`);
				const entry = Object.entries(options.invoicePayments ?? {}).find(
					([, invoice]) => invoice === invoiceId,
				);
				return entry?.[0] ?? null;
			},
			async createRefund(
				params: {
					paymentIntentId: string;
					amountMinor: number;
					metadata: Record<string, string>;
				},
				idempotencyKey: string,
			) {
				calls.push(`createRefund:${idempotencyKey}`);
				idempotency.claim(idempotencyKey, "POST /v1/refunds", {
					payment_intent: params.paymentIntentId,
					amount: params.amountMinor,
					metadata: params.metadata,
				});
				// Stripe replays the original refund for a repeated idempotency key.
				const replay = refundsByIdempotencyKey.get(idempotencyKey);
				if (replay !== undefined) return replay;
				refundCreates.push({ ...params, idempotencyKey });
				const refund: FakeStripeRefund = {
					id: `re_fake_${refundCreates.length}`,
					status: refundStatus,
					amount: params.amountMinor,
					currency: "usd",
					payment_intent: params.paymentIntentId,
					metadata: params.metadata,
				};
				refundsByIdempotencyKey.set(idempotencyKey, refund);
				refundsByPaymentIntent.set(params.paymentIntentId, [
					refund,
					...(refundsByPaymentIntent.get(params.paymentIntentId) ?? []),
				]);
				if (loseNextRefundCreate) {
					loseNextRefundCreate = false;
					throw new Error("Fake Stripe lost the refund response");
				}
				return refund;
			},
			async listPaymentIntentRefunds(paymentIntentId: string) {
				calls.push(`listPaymentIntentRefunds:${paymentIntentId}`);
				return refundsByPaymentIntent.get(paymentIntentId) ?? [];
			},
			async retrieveCheckoutSession(sessionId: string) {
				calls.push(`retrieveCheckoutSession:${sessionId}`);
				const expired = expiredSessions.has(sessionId);
				const clientSecret = embeddedSessionSecrets.get(sessionId);
				return stripeCheckoutSessionObject({
					id: sessionId,
					...(options.checkoutSession ?? {}),
					...(expired ? { status: "expired", payment_status: "unpaid" } : {}),
					...(clientSecret === undefined
						? {}
						: { ui_mode: "embedded_page", client_secret: clientSecret, url: null }),
				});
			},
			async expireCheckoutSession(sessionId: string) {
				calls.push(`expireCheckoutSession:${sessionId}`);
				expiredSessions.add(sessionId);
			},
			async retrieveSubscription(subscriptionId: string) {
				calls.push(`retrieveSubscription:${subscriptionId}`);
				return (
					createdSubscriptions.get(subscriptionId) ??
					stripeSubscriptionObject({ id: subscriptionId })
				);
			},
			async createSubscription(params: Stripe.SubscriptionCreateParams, idempotencyKey: string) {
				calls.push(`createSubscription:${idempotencyKey}`);
				const replay = subscriptionsByIdempotencyKey.get(idempotencyKey);
				if (replay !== undefined) return replay;
				subscriptionCreateParams.push(params);
				const id = `sub_setup_${createdSubscriptions.size + 1}`;
				const metadata = (params.metadata ?? {}) as Record<string, string>;
				const subscription = stripeSubscriptionObject({
					id,
					customer: params.customer,
					status: (params.trial_period_days ?? 0) > 0 ? "trialing" : "active",
					metadata,
					items: {
						data: (params.items ?? []).map((item, index) => ({
							id: `si_${id}_${index}`,
							quantity: item.quantity ?? 1,
							current_period_end: farFutureSubscriptionPeriodEnd,
							price: {
								id: item.price,
								product:
									typeof metadata.externalProductId === "string"
										? metadata.externalProductId
										: "prod_stripe_premium",
							},
						})),
					},
				});
				createdSubscriptions.set(id, subscription);
				subscriptionsByIdempotencyKey.set(idempotencyKey, subscription);
				if (loseNextSubscriptionCreate) {
					loseNextSubscriptionCreate = false;
					throw new Error("Fake Stripe subscription create response was lost");
				}
				return subscription;
			},
			async hasOpenInvoice() {
				return false;
			},
			async listCustomerSubscriptions(customerId: string) {
				calls.push(`listCustomerSubscriptions:${customerId}`);
				return [...createdSubscriptions.values()].filter(
					(subscription) => subscription.customer === customerId,
				);
			},
			async retrieveDefaultPaymentMethod(customerId: string) {
				calls.push(`retrieveDefaultPaymentMethod:${customerId}`);
				// A completed hosted setup is what puts a card here, exactly as Stripe would.
				const saved = defaultPaymentMethodWrites.findLast(
					(write) => write.customerId === customerId,
				);
				return saved?.paymentMethodId ?? "pm_integration";
			},
			async retrieveInvoice(invoiceId: string) {
				const invoice = invoices.get(invoiceId);
				if (!invoice) throw new Error("Unknown fake invoice");
				return {
					...stripeInvoiceReceipt(invoice),
					customer: invoice.customer,
					attempted: invoice.status === "paid",
					metadata: invoice.metadata,
					lines: {
						data: invoice.lines.map((line) => ({
							...line,
							amount: line.amount ?? line.price_data?.unit_amount,
							currency: invoice.currency,
						})),
						has_more: false,
					},
				};
			},
			async findInvoicesByMetadata(metadata: Record<string, string>) {
				const entries = Object.entries(metadata);
				return [...invoices.values()]
					.filter((invoice) => {
						if (typeof invoice.metadata !== "object" || invoice.metadata === null) return false;
						const saved = invoice.metadata as Record<string, unknown>;
						return entries.every(([key, value]) => saved[key] === value);
					})
					.map((invoice) => ({
						...stripeInvoiceReceipt(invoice),
						metadata: invoice.metadata,
						lines: { data: invoice.lines, has_more: false },
					}));
			},
			async createInvoice(params: Stripe.InvoiceCreateParams, idempotencyKey: string) {
				calls.push(`createInvoice:${idempotencyKey}`);
				idempotency.claim(idempotencyKey, "POST /v1/invoices", params);
				invoiceCreateParams.push(params);
				const replayId = invoicesByIdempotencyKey.get(idempotencyKey);
				if (replayId !== undefined) return { id: replayId };
				const baseId = `in_integration_${idempotencyKey}`;
				let id = baseId;
				let suffix = 1;
				while (invoices.has(id)) id = `${baseId}_${++suffix}`;
				invoices.set(id, {
					customer: params.customer ?? null,
					metadata: params.metadata,
					lines: [],
					id,
					total: 0,
					status: "draft",
					currency: params.currency ?? "usd",
					paymentIntentId: `pi_integration_${id}`,
				});
				invoicesByIdempotencyKey.set(idempotencyKey, id);
				return { id };
			},
			async addInvoiceLines(
				invoiceId: string,
				params: Stripe.InvoiceAddLinesParams,
				idempotencyKey: string,
			) {
				calls.push(`addInvoiceLines:${idempotencyKey}`);
				idempotency.claim(idempotencyKey, `POST /v1/invoices/${invoiceId}/add_lines`, params);
				const invoice = invoices.get(invoiceId);
				if (invoice === undefined) throw new Error(`Unknown fake Stripe invoice: ${invoiceId}`);
				if (invoiceLineKeys.has(idempotencyKey)) return stripeInvoiceReceipt(invoice);
				invoice.total = seededStripeEchoCreditsAmount;
				invoice.lines.push(...params.lines);
				invoiceLineKeys.add(idempotencyKey);
				return stripeInvoiceReceipt(invoice);
			},
			async finalizeInvoice(invoiceId: string, idempotencyKey: string) {
				calls.push(`finalizeInvoice:${idempotencyKey}`);
				idempotency.claim(idempotencyKey, `POST /v1/invoices/${invoiceId}/finalize`);
				const invoice = invoices.get(invoiceId);
				if (invoice === undefined) throw new Error(`Unknown fake Stripe invoice: ${invoiceId}`);
				if (invoice.status === "draft") invoice.status = "open";
				return stripeInvoiceReceipt(invoice);
			},
			async payInvoice(invoiceId: string, idempotencyKey: string) {
				calls.push(`payInvoice:${idempotencyKey}`);
				idempotency.claim(idempotencyKey, `POST /v1/invoices/${invoiceId}/pay`);
				const invoice = invoices.get(invoiceId);
				if (invoice === undefined) throw new Error(`Unknown fake Stripe invoice: ${invoiceId}`);
				invoice.status = "paid";
				return stripeInvoiceReceipt(invoice);
			},
			async voidInvoice(invoiceId: string, idempotencyKey: string) {
				calls.push(`voidInvoice:${idempotencyKey}`);
				idempotency.claim(idempotencyKey, `POST /v1/invoices/${invoiceId}/void`);
				const invoice = invoices.get(invoiceId);
				if (invoice === undefined) throw new Error(`Unknown fake Stripe invoice: ${invoiceId}`);
				invoice.status = "void";
				return stripeInvoiceReceipt(invoice);
			},
		},
		portalSessionParams,
	});
}

function stripeCustomerIdForBillingAccount(billingAccountId: string): string {
	const normalized = billingAccountId.trim();
	if (normalized === "integration_user") {
		return "cus_integration";
	}

	const sanitized = normalized.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
	return `cus_${sanitized || "customer"}`;
}

/** The fixture objects below were created at this Stripe time, in seconds. */
const stripeFixtureCreated = 1_779_840_000;
let stripeEventSequence = 0;

/**
 * A Stripe event envelope. Unless the test says otherwise, every call gets its own id and a later
 * `created` than the call before, so events built in delivery order also arrive in Stripe order.
 */
export function stripeEvent(
	type: Stripe.Event.Type,
	object: JsonRecord,
	id?: string,
	created?: number,
) {
	stripeEventSequence += 1;
	return {
		data: { object },
		id: id ?? `evt_fixture_${stripeEventSequence}`,
		object: "event",
		type,
		created: created ?? stripeFixtureCreated + 60 + stripeEventSequence,
	};
}

/**
 * A subscription as the pinned API version sends it: since 2025-03-31.basil the billing period
 * lives on each subscription item, not on the subscription.
 */
export function stripeSubscriptionObject(overrides: DeepPartial<Stripe.Subscription> = {}) {
	return {
		cancel_at_period_end: false,
		created: stripeFixtureCreated,
		customer: "cus_integration",
		id: "sub_1",
		items: { object: "list", data: [stripeSubscriptionItemObject()] },
		latest_invoice: "in_integration",
		metadata: {
			billingAccountId: "integration_user",
			externalPriceId: "price_premium_monthly",
			externalProductId: "prod_stripe_premium",
			productKey: "premium_monthly",
			purchaseKind: "subscription",
		},
		object: "subscription",
		status: "active",
		...overrides,
	} satisfies DeepPartial<Stripe.Subscription>;
}

export function stripeSubscriptionItemObject(overrides: DeepPartial<Stripe.SubscriptionItem> = {}) {
	return {
		current_period_end: farFutureSubscriptionPeriodEnd,
		id: "si_integration",
		object: "subscription_item",
		price: {
			id: "price_premium_monthly",
			product: "prod_stripe_premium",
		},
		...overrides,
	} satisfies DeepPartial<Stripe.SubscriptionItem>;
}

/** Subscription overrides that put the one default item in the given billing period. */
export function stripeSubscriptionPeriod(start: number, end: number) {
	return {
		items: {
			object: "list",
			data: [
				stripeSubscriptionItemObject({ current_period_start: start, current_period_end: end }),
			],
		},
	} satisfies DeepPartial<Stripe.Subscription>;
}

/** A paid subscription invoice for sub_1 carrying the original Checkout metadata. */
export function stripeSubscriptionInvoiceObject(
	period: { start: number; end: number },
	overrides: DeepPartial<Stripe.Invoice> = {},
) {
	const metadata = {
		billingAccountId: "integration_user",
		externalProductId: "prod_stripe_premium",
		externalPriceId: "price_premium_monthly",
		productKey: "premium_monthly",
		purchaseKind: "subscription",
	};
	return {
		id: "in_subscription",
		object: "invoice",
		customer: "cus_integration",
		status: "paid",
		created: period.start,
		amount_paid: 999,
		currency: "usd",
		parent: { subscription_details: { subscription: "sub_1", metadata } },
		lines: {
			data: [
				{
					id: "il_subscription",
					parent: {
						subscription_item_details: {
							subscription: "sub_1",
							subscription_item: "si_integration",
						},
					},
					pricing: {
						price_details: { product: "prod_stripe_premium", price: "price_premium_monthly" },
					},
					period,
				},
			],
		},
		...overrides,
	} satisfies DeepPartial<Stripe.Invoice>;
}

function stripeInvoiceReceipt(invoice: {
	id: string;
	total: number;
	status: "draft" | "open" | "paid" | "void";
	currency: string;
	paymentIntentId: string;
}) {
	return {
		id: invoice.id,
		object: "invoice",
		status: invoice.status,
		total: invoice.total,
		amount_paid: invoice.status === "paid" ? invoice.total : 0,
		currency: invoice.currency,
		payments: {
			object: "list",
			data:
				invoice.status === "paid"
					? [
							{
								payment: {
									type: "payment_intent",
									payment_intent: invoice.paymentIntentId,
								},
							},
						]
					: [],
		},
	} satisfies DeepPartial<Stripe.Invoice>;
}

/**
 * A payment Checkout Session. A session has no charge of its own; the charge is the payment
 * intent's `latest_charge`, which reaches us when the payment intent is expanded.
 */
export function stripeCheckoutSessionObject(overrides: DeepPartial<Stripe.Checkout.Session> = {}) {
	return {
		amount_total: seededStripeEchoCreditsAmount,
		client_reference_id: "integration_user",
		created: stripeFixtureCreated,
		currency: "usd",
		customer: "cus_integration",
		id: "cs_test_integration",
		metadata: {
			billingAccountId: "integration_user",
			externalPriceId: "price_credits_10",
			externalProductId: "prod_stripe_credits_10",
			productKey: "echo_credits_10",
			purchaseKind: "consumable",
		},
		mode: "payment",
		object: "checkout.session",
		payment_intent: {
			id: "pi_integration",
			latest_charge: "ch_integration",
			metadata: {
				billingAccountId: "integration_user",
			},
			object: "payment_intent",
		},
		payment_status: "paid",
		status: "complete",
		...overrides,
	} satisfies DeepPartial<Stripe.Checkout.Session>;
}

export function stripeRefundObject(overrides: DeepPartial<Stripe.Refund> = {}) {
	return {
		amount: seededStripeEchoCreditsAmount,
		charge: "ch_integration",
		created: stripeFixtureCreated,
		currency: "usd",
		id: "re_integration",
		metadata: {
			billingAccountId: "integration_user",
			productKey: "echo_credits_10",
		},
		object: "refund",
		payment_intent: "pi_integration",
		reason: "requested_by_customer",
		status: "succeeded",
		...overrides,
	} satisfies DeepPartial<Stripe.Refund>;
}

export function stripeRefundedChargeObject(overrides: DeepPartial<Stripe.Charge> = {}) {
	return {
		amount_refunded: seededStripeEchoCreditsAmount,
		created: stripeFixtureCreated,
		currency: "usd",
		customer: "cus_integration",
		id: "ch_integration",
		object: "charge",
		payment_intent: "pi_integration",
		...overrides,
	} satisfies DeepPartial<Stripe.Charge>;
}

function appleDateMillis(input: AppleDateInput): number {
	if (typeof input === "number") {
		return input;
	}

	return new Date(input).getTime();
}

function appleAccountTokenPayload(token: string | undefined): { appAccountToken?: string } {
	return token === undefined ? {} : { appAccountToken: token };
}
