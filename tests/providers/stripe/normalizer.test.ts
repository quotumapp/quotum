import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import type Stripe from "stripe";
import type { SubscriptionStatus } from "../../../src/billing/types";
import {
	normalizeStripeCheckoutSession,
	normalizeStripeCheckoutSessionTermination,
	normalizeStripeDispute,
	normalizeStripeInvoice,
	normalizeStripeRefund,
	normalizeStripeSubscription,
	STRIPE_LIVE_READ_ORDER_MARGIN_SECONDS,
	stripeLiveReadOrder,
} from "../../../src/providers/stripe/normalizer";
import type { DeepPartial } from "../../helpers/deep-partial";

const stripeSeconds = 1770000000;
const now = new Date("2026-06-01T00:00:00.000Z");
const futurePeriodEnd = Math.floor(Date.parse("2026-06-30T00:00:00.000Z") / 1000);
const pastPeriodEnd = Math.floor(Date.parse("2026-05-31T00:00:00.000Z") / 1000);

function checkoutMetadata(overrides: Record<string, string> = {}) {
	return {
		billingAccountId: "user_1",
		productKey: "credits_100",
		purchaseKind: "consumable",
		externalProductId: "prod_credits_100",
		externalPriceId: "price_credits_100",
		...overrides,
	};
}

/**
 * A subscription as it was before 2025-03-31.basil, with the billing period on the subscription.
 * The normalizer still reads that period first, and these tests keep it working.
 */
function legacySubscriptionFixture(overrides: Record<string, unknown> = {}) {
	return {
		id: "sub_123",
		customer: "cus_123",
		latest_invoice: "in_123",
		status: "active",
		created: stripeSeconds,
		current_period_end: futurePeriodEnd,
		cancel_at_period_end: false,
		metadata: {
			billingAccountId: "user_1",
			externalProductId: "prod_premium",
			externalPriceId: "price_premium_monthly",
		},
		...overrides,
	};
}

/** A pre-basil invoice: a top-level subscription id and line prices instead of parent details. */
function legacyInvoiceFixture(overrides: Record<string, unknown> = {}) {
	return {
		id: "in_123",
		customer: "cus_123",
		subscription: "sub_123",
		status: "paid",
		created: stripeSeconds,
		metadata: {
			billingAccountId: "user_1",
			externalProductId: "prod_premium",
			externalPriceId: "price_premium_monthly",
		},
		lines: {
			data: [
				{
					period: {
						start: stripeSeconds,
						end: futurePeriodEnd,
					},
					price: {
						id: "price_premium_monthly",
						product: "prod_premium",
					},
				},
			],
		},
		...overrides,
	};
}

/** A subscription as the pinned API version sends it: the billing period is on each item. */
function subscriptionFixture(overrides: DeepPartial<Stripe.Subscription> = {}) {
	return {
		id: "sub_123",
		object: "subscription",
		customer: "cus_123",
		latest_invoice: "in_123",
		status: "active",
		created: stripeSeconds,
		cancel_at_period_end: false,
		items: {
			object: "list",
			data: [{ id: "si_123", object: "subscription_item", current_period_end: futurePeriodEnd }],
		},
		metadata: {
			billingAccountId: "user_1",
			externalProductId: "prod_premium",
			externalPriceId: "price_premium_monthly",
		},
		...overrides,
	} satisfies DeepPartial<Stripe.Subscription>;
}

describe("Stripe normalizer", () => {
	it("normalizes paid payment-mode Checkout sessions to credit purchases", () => {
		const command = normalizeStripeCheckoutSession({
			eventId: "evt_123",
			session: {
				id: "cs_123",
				mode: "payment",
				payment_status: "paid",
				customer: "cus_123",
				payment_intent: "pi_123",
				amount_total: 499,
				currency: "usd",
				created: stripeSeconds,
				metadata: checkoutMetadata(),
			},
		});

		expect(command).toMatchObject({
			kind: "credit_purchase",
			billingAccountId: "user_1",
			stripeCustomerId: "cus_123",
			externalProductId: "prod_credits_100",
			externalPriceId: "price_credits_100",
			transactionId: "pi_123",
			paymentIntentId: "pi_123",
			chargeId: null,
			amountPaidCents: 499,
			currency: "usd",
			eventType: "checkout.session.completed",
			externalEventId: "evt_123",
			projectionIdempotencyKey: "stripe:payment:pi_123:projection",
		});
		if (command.kind !== "credit_purchase") {
			throw new Error("Expected credit purchase command");
		}
		expect(command.purchasedAt.toISOString()).toBe("2026-02-02T02:40:00.000Z");
	});

	it("records fully discounted payment Checkout sessions by Checkout Session id", () => {
		const command = normalizeStripeCheckoutSession({
			eventId: "evt_free",
			session: {
				id: "cs_free",
				mode: "payment",
				payment_status: "no_payment_required",
				customer: "cus_123",
				payment_intent: null,
				amount_total: 0,
				currency: "usd",
				created: stripeSeconds,
				metadata: checkoutMetadata(),
			},
		});

		expect(command).toMatchObject({
			kind: "credit_purchase",
			billingAccountId: "user_1",
			transactionId: "cs_free",
			paymentIntentId: null,
			checkoutSessionId: "cs_free",
			amountPaidCents: 0,
			currency: "usd",
			projectionIdempotencyKey: "stripe:payment:cs_free:projection",
		});
	});

	it("keeps the PaymentIntent identity when a fully discounted session still has one", () => {
		const command = normalizeStripeCheckoutSession({
			eventId: "evt_free_with_intent",
			session: {
				id: "cs_free_with_intent",
				mode: "payment",
				payment_status: "no_payment_required",
				customer: "cus_123",
				payment_intent: "pi_free",
				amount_total: 0,
				currency: "usd",
				created: stripeSeconds,
				metadata: checkoutMetadata(),
			},
		});

		expect(command).toMatchObject({
			kind: "credit_purchase",
			transactionId: "pi_free",
			paymentIntentId: "pi_free",
			checkoutSessionId: "cs_free_with_intent",
			projectionIdempotencyKey: "stripe:payment:pi_free:projection",
		});
	});

	// capability: promotion.code_entry
	// capability: promotion.hosted_code
	it("carries Quotum and hosted-entry discount facts from completed Checkout sessions", () => {
		const quotum = normalizeStripeCheckoutSession({
			eventId: "evt_discounted",
			session: {
				id: "cs_discounted",
				mode: "payment",
				payment_status: "paid",
				customer: "cus_123",
				payment_intent: "pi_discounted",
				amount_subtotal: 499,
				amount_total: 399,
				total_details: { amount_discount: 100, amount_tax: 0 },
				discounts: [{ coupon: { id: "quotum_coupon" }, promotion_code: null }],
				currency: "usd",
				created: stripeSeconds,
				metadata: { ...checkoutMetadata(), quotumPromotionRedemptionId: "redemption-1" },
			},
		});
		const hosted = normalizeStripeCheckoutSession({
			eventId: "evt_hosted",
			session: {
				id: "cs_hosted",
				mode: "subscription",
				payment_status: "paid",
				customer: "cus_123",
				subscription: "sub_hosted",
				amount_subtotal: 999,
				amount_total: 799,
				total_details: { amount_discount: 200 },
				discounts: [{ coupon: "quotum_coupon", promotion_code: "promo_hosted" }],
				currency: "usd",
				created: stripeSeconds,
				metadata: checkoutMetadata({ productKey: "premium_monthly", purchaseKind: "subscription" }),
			},
		});

		expect(quotum).toMatchObject({
			promotion: {
				checkoutSessionId: "cs_discounted",
				redemptionId: "redemption-1",
				couponIds: ["quotum_coupon"],
				promotionCodeIds: [],
				subscriptionId: null,
				currency: "usd",
				amountSubtotalMinor: 499,
				amountDiscountMinor: 100,
				amountTotalMinor: 399,
			},
		});
		expect(hosted).toMatchObject({
			kind: "identity_only",
			promotion: {
				redemptionId: null,
				promotionCodeIds: ["promo_hosted"],
				subscriptionId: "sub_hosted",
				amountDiscountMinor: 200,
			},
		});
	});

	// capability: promotion.code_entry
	it("releases a reserved promotion only for sessions Quotum created with one", () => {
		expect(
			normalizeStripeCheckoutSessionTermination({
				eventId: "evt_expired",
				eventType: "checkout.session.expired",
				session: { id: "cs_expired", metadata: { quotumPromotionRedemptionId: "redemption-1" } },
			}),
		).toMatchObject({
			kind: "checkout_promotion_release",
			checkoutSessionId: "cs_expired",
			redemptionId: "redemption-1",
		});
		expect(
			normalizeStripeCheckoutSessionTermination({
				eventId: "evt_expired_plain",
				eventType: "checkout.session.async_payment_failed",
				session: { id: "cs_plain", metadata: {} },
			}),
		).toMatchObject({ kind: "ignored", reason: "checkout_session_without_promotion" });
	});

	it("ignores payment Checkout sessions that owe money but are not paid", () => {
		for (const session of [
			{ payment_status: "unpaid", amount_total: 499 },
			{ payment_status: "no_payment_required", amount_total: 499 },
			{ payment_status: "no_payment_required", amount_total: null },
		]) {
			const command = normalizeStripeCheckoutSession({
				eventId: "evt_unpaid",
				session: {
					id: "cs_unpaid",
					mode: "payment",
					customer: "cus_123",
					payment_intent: null,
					currency: "usd",
					created: stripeSeconds,
					metadata: checkoutMetadata(),
					...session,
				},
			});

			expect(command).toMatchObject({ kind: "ignored", reason: "payment_session_not_paid" });
		}
	});

	it("normalizes subscription-mode Checkout sessions to identity only without grants", () => {
		const command = normalizeStripeCheckoutSession({
			eventId: "evt_sub",
			session: {
				id: "cs_sub",
				mode: "subscription",
				payment_status: "paid",
				customer: "cus_123",
				subscription: "sub_123",
				created: stripeSeconds,
				metadata: checkoutMetadata({
					productKey: "premium_monthly",
					purchaseKind: "subscription",
				}),
			},
		});

		expect(command).toEqual({
			kind: "identity_only",
			billingAccountId: "user_1",
			stripeCustomerId: "cus_123",
			eventType: "checkout.session.completed",
			externalEventId: "evt_sub",
			rawPayload: expect.any(Object),
			promotion: null,
		});
		expect("projectionIdempotencyKey" in command).toBe(false);
	});

	// capability: refund.sync
	it("normalizes successful refunds to credit reversals by refund id", () => {
		const command = normalizeStripeRefund({
			eventId: "evt_refund",
			refund: {
				id: "re_123",
				status: "succeeded",
				amount: 499,
				currency: "usd",
				payment_intent: "pi_123",
				charge: "ch_123",
				created: stripeSeconds,
				metadata: {
					billingAccountId: "user_1",
					productKey: "credits_100",
					purchaseKind: "consumable",
				},
			},
		});

		expect(command).toMatchObject({
			kind: "credit_reversal",
			reversalReason: "refund",
			reversalId: "re_123",
			billingAccountId: "user_1",
			paymentIntentId: "pi_123",
			chargeId: "ch_123",
			reversalAmount: 499,
			reversalCurrency: "usd",
			eventType: "refund.created",
			externalEventId: "evt_refund",
			projectionIdempotencyKey: "stripe:refund:re_123:reversal",
		});
		if (command.kind !== "credit_reversal") {
			throw new Error("Expected credit reversal command");
		}
		expect(command.reversedAt.toISOString()).toBe("2026-02-02T02:40:00.000Z");
	});

	it("requires refund reversal amount and currency", () => {
		for (const missingField of ["amount", "currency"]) {
			const refund = {
				id: "re_missing_amount",
				status: "succeeded",
				amount: 499,
				currency: "usd",
				payment_intent: "pi_123",
				charge: "ch_123",
				created: stripeSeconds,
			} as Record<string, unknown>;
			delete refund[missingField];

			expect(() =>
				normalizeStripeRefund({
					eventId: `evt_refund_missing_${missingField}`,
					refund,
				}),
			).toThrow(`Stripe refund ${missingField} is required`);
		}
	});

	it("ignores refunds that are not succeeded", () => {
		for (const status of ["pending", "failed", "canceled"]) {
			const command = normalizeStripeRefund({
				eventId: `evt_refund_${status}`,
				eventType: "refund.updated",
				refund: {
					id: `re_${status}`,
					status,
					payment_intent: "pi_123",
					charge: "ch_123",
					created: stripeSeconds,
				},
			});

			expect(command).toMatchObject({
				kind: "ignored",
				reason: "refund_not_succeeded",
				eventType: "refund.updated",
				externalEventId: `evt_refund_${status}`,
			});
		}
	});

	it("ignores charge.refunded events instead of emitting refund reversals", () => {
		const command = normalizeStripeRefund({
			eventId: "evt_charge_refunded",
			eventType: "charge.refunded",
			refund: {
				id: "ch_123",
				payment_intent: "pi_123",
				amount_refunded: 499,
				currency: "usd",
				created: stripeSeconds,
			},
		});

		expect(command).toMatchObject({
			kind: "ignored",
			reason: "charge_refunded_not_supported",
			eventType: "charge.refunded",
			externalEventId: "evt_charge_refunded",
		});
	});

	// capability: refund.sync
	it("normalizes disputes to credit reversals by dispute id", () => {
		const command = normalizeStripeDispute({
			eventId: "evt_dispute",
			dispute: {
				id: "dp_123",
				amount: 499,
				currency: "usd",
				charge: "ch_123",
				created: stripeSeconds,
				metadata: {
					billingAccountId: "user_1",
					paymentIntentId: "pi_123",
				},
			},
		});

		expect(command).toMatchObject({
			kind: "credit_reversal",
			reversalReason: "dispute",
			reversalId: "dp_123",
			billingAccountId: "user_1",
			paymentIntentId: "pi_123",
			chargeId: "ch_123",
			reversalAmount: 499,
			reversalCurrency: "usd",
			eventType: "charge.dispute.created",
			externalEventId: "evt_dispute",
			projectionIdempotencyKey: "stripe:dispute:dp_123:reversal",
		});
	});

	it("requires dispute reversal amount and currency", () => {
		for (const missingField of ["amount", "currency"]) {
			const dispute = {
				id: "dp_missing_amount",
				amount: 499,
				currency: "usd",
				charge: "ch_123",
				created: stripeSeconds,
				metadata: { paymentIntentId: "pi_123" },
			} as Record<string, unknown>;
			delete dispute[missingField];

			expect(() =>
				normalizeStripeDispute({
					eventId: `evt_dispute_missing_${missingField}`,
					dispute,
				}),
			).toThrow(`Stripe dispute ${missingField} is required`);
		}
	});

	it("ignores invoices without subscriptions", () => {
		const command = normalizeStripeInvoice({
			eventId: "evt_invoice",
			eventType: "invoice.paid",
			invoice: {
				id: "in_123",
				customer: "cus_123",
				subscription: null,
				status: "paid",
				created: stripeSeconds,
			},
		});

		expect(command).toMatchObject({
			kind: "ignored",
			reason: "invoice_without_subscription",
			eventType: "invoice.paid",
			externalEventId: "evt_invoice",
		});
	});

	it("derives paid and failed invoice expiry and event-scoped idempotency keys", () => {
		const paid = normalizeStripeInvoice({
			eventId: "evt_invoice_paid",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				status: "paid",
			}),
		});
		const failed = normalizeStripeInvoice({
			eventId: "evt_invoice_failed",
			eventType: "invoice.payment_failed",
			invoice: legacyInvoiceFixture({
				status: "open",
			}),
		});

		if (paid.kind !== "subscription" || failed.kind !== "subscription") {
			throw new Error("Expected subscription invoice commands");
		}

		expect(paid.subscriptionStatus).toBe("active");
		expect(failed.subscriptionStatus).toBe("billing_retry");
		expect(paid.expiresAt?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
		expect(failed.expiresAt?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
		expect(paid.projectionIdempotencyKey).toBe(
			"stripe:invoice:in_123:invoice.paid:evt_invoice_paid:projection",
		);
		expect(failed.projectionIdempotencyKey).toBe(
			"stripe:invoice:in_123:invoice.payment_failed:evt_invoice_failed:projection",
		);
		expect(paid.projectionIdempotencyKey).not.toBe(failed.projectionIdempotencyKey);
	});

	it("falls back to subscription metadata and line price data for recurring invoices", () => {
		const command = normalizeStripeInvoice({
			eventId: "evt_invoice_line_fallback",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				metadata: {},
				subscription: {
					id: "sub_123",
					current_period_end: futurePeriodEnd,
					metadata: {
						billingAccountId: "user_from_subscription",
					},
				},
				lines: {
					data: [
						{
							period: {
								end: futurePeriodEnd,
							},
							price: {
								id: "price_from_line",
								product: {
									id: "prod_from_line",
								},
							},
						},
					],
				},
			}),
		});

		expect(command).toMatchObject({
			kind: "subscription",
			billingAccountId: "user_from_subscription",
			externalProductId: "prod_from_line",
			externalPriceId: "price_from_line",
			stripeSubscriptionId: "sub_123",
		});
		if (command.kind !== "subscription") {
			throw new Error("Expected subscription invoice command");
		}
		expect(command.expiresAt?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
	});

	it("normalizes current-shaped invoices with parent subscription details", () => {
		const command = normalizeStripeInvoice({
			eventId: "evt_invoice_parent_subscription",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				subscription: undefined,
				metadata: {},
				parent: {
					subscription_details: {
						subscription: "sub_parent_123",
						metadata: {
							billingAccountId: "user_from_parent",
						},
					},
				},
				lines: {
					data: [
						{
							subscription: "sub_parent_123",
							period: {
								end: futurePeriodEnd,
							},
							price: {
								id: "price_parent_subscription",
								product: "prod_parent_subscription",
							},
						},
					],
				},
			}),
		});

		expect(command).toMatchObject({
			kind: "subscription",
			billingAccountId: "user_from_parent",
			stripeSubscriptionId: "sub_parent_123",
			externalProductId: "prod_parent_subscription",
			externalPriceId: "price_parent_subscription",
		});
		if (command.kind !== "subscription") {
			throw new Error("Expected parent subscription invoice command");
		}
		expect(command.expiresAt?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
	});

	it("uses the matching subscription line when invoices include one-time lines first", () => {
		const command = normalizeStripeInvoice({
			eventId: "evt_invoice_mixed_lines",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				subscription: undefined,
				metadata: {},
				parent: undefined,
				lines: {
					data: [
						{
							period: {
								end: Math.floor(Date.parse("2026-07-15T00:00:00.000Z") / 1000),
							},
							price: {
								id: "price_one_time",
								product: "prod_one_time",
							},
							parent: {
								invoice_item_details: {
									subscription: "sub_mixed_123",
								},
							},
						},
						{
							metadata: {
								billingAccountId: "user_from_subscription_line",
							},
							period: {
								end: futurePeriodEnd,
							},
							price: {
								id: "price_subscription",
								product: "prod_subscription",
							},
							parent: {
								subscription_item_details: {
									subscription: "sub_mixed_123",
								},
							},
						},
					],
				},
			}),
		});

		expect(command).toMatchObject({
			kind: "subscription",
			billingAccountId: "user_from_subscription_line",
			stripeSubscriptionId: "sub_mixed_123",
			externalProductId: "prod_subscription",
			externalPriceId: "price_subscription",
		});
		if (command.kind !== "subscription") {
			throw new Error("Expected mixed-line subscription invoice command");
		}
		expect(command.expiresAt?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
	});

	it("ignores legacy invoiceitem lines when selecting recurring subscription line", () => {
		const command = normalizeStripeInvoice({
			eventId: "evt_invoice_legacy_mixed_lines",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				subscription: undefined,
				metadata: {},
				parent: undefined,
				lines: {
					data: [
						{
							type: "invoiceitem",
							subscription: "sub_legacy_mixed",
							period: {
								end: Math.floor(Date.parse("2026-07-15T00:00:00.000Z") / 1000),
							},
							price: {
								id: "price_one_time",
								product: "prod_one_time",
							},
						},
						{
							type: "subscription",
							subscription: "sub_legacy_mixed",
							metadata: {
								billingAccountId: "user_from_legacy_subscription_line",
							},
							period: {
								end: futurePeriodEnd,
							},
							price: {
								id: "price_subscription",
								product: "prod_subscription",
							},
						},
					],
				},
			}),
		});

		expect(command).toMatchObject({
			kind: "subscription",
			billingAccountId: "user_from_legacy_subscription_line",
			stripeSubscriptionId: "sub_legacy_mixed",
			externalProductId: "prod_subscription",
			externalPriceId: "price_subscription",
		});
		if (command.kind !== "subscription") {
			throw new Error("Expected legacy mixed-line subscription invoice command");
		}
		expect(command.expiresAt?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
	});

	it("does not use legacy invoiceitem lines for subscription grant fields", () => {
		const command = normalizeStripeInvoice({
			eventId: "evt_invoice_legacy_invoice_item_only",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				subscription: undefined,
				metadata: {
					billingAccountId: "user_from_invoice_metadata",
					externalProductId: "prod_from_invoice_metadata",
					externalPriceId: "price_from_invoice_metadata",
				},
				parent: undefined,
				lines: {
					data: [
						{
							type: "invoiceitem",
							subscription: "sub_invoice_item_only",
							metadata: {
								billingAccountId: "user_from_invoiceitem_line",
							},
							period: {
								end: Math.floor(Date.parse("2026-07-15T00:00:00.000Z") / 1000),
							},
							price: {
								id: "price_one_time",
								product: "prod_one_time",
							},
						},
					],
				},
			}),
		});

		expect(command).toMatchObject({
			kind: "subscription",
			billingAccountId: "user_from_invoice_metadata",
			stripeSubscriptionId: "sub_invoice_item_only",
			externalProductId: "prod_from_invoice_metadata",
			externalPriceId: "price_from_invoice_metadata",
			expiresAt: null,
		});
	});

	it("does not use current invoice item lines for subscription grant fields", () => {
		const command = normalizeStripeInvoice({
			eventId: "evt_invoice_current_invoice_item_only",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				subscription: undefined,
				metadata: {
					billingAccountId: "user_from_invoice_metadata",
					externalProductId: "prod_from_invoice_metadata",
					externalPriceId: "price_from_invoice_metadata",
				},
				parent: {
					subscription_details: {
						subscription: "sub_parent_invoice_item_only",
						metadata: {
							billingAccountId: "user_from_parent_metadata",
						},
					},
				},
				lines: {
					data: [
						{
							metadata: {
								billingAccountId: "user_from_current_invoiceitem_line",
							},
							period: {
								end: Math.floor(Date.parse("2026-07-15T00:00:00.000Z") / 1000),
							},
							price: {
								id: "price_one_time",
								product: "prod_one_time",
							},
							parent: {
								invoice_item_details: {
									subscription: "sub_parent_invoice_item_only",
								},
							},
						},
					],
				},
			}),
		});

		expect(command).toMatchObject({
			kind: "subscription",
			billingAccountId: "user_from_invoice_metadata",
			stripeSubscriptionId: "sub_parent_invoice_item_only",
			externalProductId: "prod_from_invoice_metadata",
			externalPriceId: "price_from_invoice_metadata",
			expiresAt: null,
		});
	});

	it("prefers the invoiced subscription line over stale Checkout metadata", () => {
		const staleMetadata = {
			billingAccountId: "user_1",
			externalProductId: "prod_premium",
			externalPriceId: "price_premium_monthly",
		};
		const command = normalizeStripeInvoice({
			eventId: "evt_invoice_after_upgrade",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				subscription: undefined,
				metadata: staleMetadata,
				parent: {
					subscription_details: {
						subscription: "sub_123",
						metadata: staleMetadata,
					},
				},
				lines: {
					data: [
						{
							period: {
								start: stripeSeconds,
								end: futurePeriodEnd,
							},
							pricing: {
								price_details: {
									product: "prod_upgrade",
									price: "price_upgrade",
								},
							},
							parent: {
								subscription_item_details: {
									subscription: "sub_123",
									subscription_item: "si_123",
									proration: false,
								},
							},
						},
					],
				},
			}),
		});

		expect(command).toMatchObject({
			kind: "subscription",
			billingAccountId: "user_1",
			stripeSubscriptionId: "sub_123",
			externalProductId: "prod_upgrade",
			externalPriceId: "price_upgrade",
		});
	});

	it("chooses the added price among several subscription lines", () => {
		const changedPeriodEnd = Math.floor(Date.parse("2026-07-31T00:00:00.000Z") / 1000);
		const subscriptionItemLine = (
			price: string,
			proration: boolean,
			periodEnd: number,
		): Record<string, unknown> => ({
			period: { start: stripeSeconds, end: periodEnd },
			pricing: { price_details: { product: `prod_${price}`, price: `price_${price}` } },
			parent: { subscription_item_details: { subscription: "sub_123", proration } },
		});
		const prorationInvoice = normalizeStripeInvoice({
			eventId: "evt_invoice_proration",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				lines: {
					data: [
						subscriptionItemLine("old", true, futurePeriodEnd),
						subscriptionItemLine("new", true, futurePeriodEnd),
					],
				},
			}),
		});
		const renewalInvoice = normalizeStripeInvoice({
			eventId: "evt_invoice_renewal_after_change",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				lines: {
					data: [
						subscriptionItemLine("new", false, changedPeriodEnd),
						subscriptionItemLine("old", true, futurePeriodEnd),
					],
				},
			}),
		});
		const legacyInvoice = normalizeStripeInvoice({
			eventId: "evt_invoice_legacy_proration",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				lines: {
					data: [
						{
							type: "subscription",
							subscription: "sub_123",
							proration: true,
							period: { start: stripeSeconds, end: futurePeriodEnd },
							price: { id: "price_old", product: "prod_old" },
						},
						{
							type: "subscription",
							subscription: "sub_123",
							proration: false,
							period: { start: stripeSeconds, end: changedPeriodEnd },
							price: { id: "price_new", product: "prod_new" },
						},
					],
				},
			}),
		});

		// Both change lines are prorations with one period, so the last listed price is the new one.
		expect(prorationInvoice).toMatchObject({
			externalProductId: "prod_new",
			externalPriceId: "price_new",
		});
		expect(renewalInvoice).toMatchObject({
			externalProductId: "prod_new",
			externalPriceId: "price_new",
		});
		expect(legacyInvoice).toMatchObject({
			externalProductId: "prod_new",
			externalPriceId: "price_new",
		});
		if (renewalInvoice.kind !== "subscription" || legacyInvoice.kind !== "subscription") {
			throw new Error("Expected subscription invoice commands");
		}
		expect(renewalInvoice.expiresAt?.toISOString()).toBe("2026-07-31T00:00:00.000Z");
		expect(legacyInvoice.expiresAt?.toISOString()).toBe("2026-07-31T00:00:00.000Z");
	});

	it.each([false, true])(
		"selects a proration debit independently of line order (reversed=%s)",
		(reversed) => {
			const line = (price: string, amount: number) => ({
				amount,
				period: { start: stripeSeconds, end: futurePeriodEnd },
				pricing: { price_details: { product: `prod_${price}`, price: `price_${price}` } },
				parent: { subscription_item_details: { subscription: "sub_123", proration: true } },
			});
			const lines = [line("new", 1500), line("old", -500)];
			const command = normalizeStripeInvoice({
				eventId: "evt_proration_order",
				eventType: "invoice.paid",
				invoice: legacyInvoiceFixture({ lines: { data: reversed ? lines.reverse() : lines } }),
			});
			expect(command).toMatchObject({
				externalProductId: "prod_new",
				externalPriceId: "price_new",
			});
		},
	);

	it("keeps metadata identity when the subscription line carries no price", () => {
		const command = normalizeStripeInvoice({
			eventId: "evt_invoice_line_without_price",
			eventType: "invoice.paid",
			invoice: legacyInvoiceFixture({
				lines: {
					data: [
						{
							period: { start: stripeSeconds, end: futurePeriodEnd },
							parent: { subscription_item_details: { subscription: "sub_123" } },
						},
					],
				},
			}),
		});

		expect(command).toMatchObject({
			kind: "subscription",
			externalProductId: "prod_premium",
			externalPriceId: "price_premium_monthly",
		});
		if (command.kind !== "subscription") {
			throw new Error("Expected subscription invoice command");
		}
		expect(command.expiresAt?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
	});

	it("maps Stripe subscription statuses to billing subscription statuses", () => {
		const cases: {
			stripeStatus: string;
			expectedStatus: SubscriptionStatus;
			currentPeriodEnd: number;
		}[] = [
			{ stripeStatus: "active", expectedStatus: "active", currentPeriodEnd: futurePeriodEnd },
			{ stripeStatus: "trialing", expectedStatus: "active", currentPeriodEnd: futurePeriodEnd },
			{
				stripeStatus: "past_due",
				expectedStatus: "billing_retry",
				currentPeriodEnd: futurePeriodEnd,
			},
			{ stripeStatus: "canceled", expectedStatus: "cancelled", currentPeriodEnd: futurePeriodEnd },
			{ stripeStatus: "canceled", expectedStatus: "expired", currentPeriodEnd: pastPeriodEnd },
			{ stripeStatus: "unpaid", expectedStatus: "expired", currentPeriodEnd: futurePeriodEnd },
			{
				stripeStatus: "incomplete_expired",
				expectedStatus: "expired",
				currentPeriodEnd: futurePeriodEnd,
			},
		];

		for (const testCase of cases) {
			const command = normalizeStripeSubscription({
				eventId: `evt_${testCase.stripeStatus}_${testCase.expectedStatus}`,
				eventType: "customer.subscription.updated",
				subscription: legacySubscriptionFixture({
					status: testCase.stripeStatus,
					current_period_end: testCase.currentPeriodEnd,
				}),
				now,
			});

			expect(command.subscriptionStatus).toBe(testCase.expectedStatus);
			expect(command.projectionIdempotencyKey).toBe(
				`stripe:subscription:sub_123:customer.subscription.updated:evt_${testCase.stripeStatus}_${testCase.expectedStatus}:projection`,
			);
		}

		const scheduledCancellation = normalizeStripeSubscription({
			eventId: "evt_cancel_at_period_end",
			eventType: "customer.subscription.updated",
			subscription: legacySubscriptionFixture({
				status: "active",
				cancel_at_period_end: true,
				current_period_end: futurePeriodEnd,
			}),
			now,
		});

		expect(scheduledCancellation.subscriptionStatus).toBe("active");
		expect(scheduledCancellation.autoRenew).toBe(false);
	});

	it("derives subscription expiry and canceled status from current item periods", () => {
		const active = normalizeStripeSubscription({
			eventId: "evt_items_active",
			eventType: "customer.subscription.updated",
			subscription: subscriptionFixture({
				schedule: "sub_sched_1",
				items: {
					data: [
						{
							id: "si_123",
							current_period_end: futurePeriodEnd,
						},
					],
				},
			}),
			now,
		});
		const expired = normalizeStripeSubscription({
			eventId: "evt_items_canceled",
			eventType: "customer.subscription.updated",
			subscription: subscriptionFixture({
				status: "canceled",
				items: {
					data: [
						{
							id: "si_123",
							current_period_end: pastPeriodEnd,
						},
					],
				},
			}),
			now,
		});

		expect(active.providerScheduleId).toBe("sub_sched_1");
		expect(active.expiresAt?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
		expect(active.subscriptionStatus).toBe("active");
		expect(expired.expiresAt?.toISOString()).toBe("2026-05-31T00:00:00.000Z");
		expect(expired.subscriptionStatus).toBe("expired");
	});

	it("spans every item's current period when the subscription carries none of its own", () => {
		// Since 2025-03-31.basil Stripe sends the billing period on each item only. Items can sit
		// in different periods: access runs from the earliest start until the last end, and
		// neither bound comes from the first or the last item here.
		const mayStart = Math.floor(Date.parse("2026-05-01T00:00:00.000Z") / 1000);
		const juneStart = Math.floor(Date.parse("2026-06-01T00:00:00.000Z") / 1000);
		const julyEnd = Math.floor(Date.parse("2026-07-31T00:00:00.000Z") / 1000);
		const item = (id: string, start: number, end: number) => ({
			id,
			current_period_start: start,
			current_period_end: end,
		});
		const command = normalizeStripeSubscription({
			eventId: "evt_items_multi",
			eventType: "customer.subscription.updated",
			subscription: subscriptionFixture({
				items: {
					data: [
						item("si_first", juneStart, futurePeriodEnd),
						item("si_latest_end", juneStart, julyEnd),
						item("si_earliest_start", mayStart, futurePeriodEnd),
						item("si_last", juneStart, futurePeriodEnd),
					],
				},
			}),
			now,
		});

		expect(command.expiresAt?.toISOString()).toBe("2026-07-31T00:00:00.000Z");
		expect(command.currentPeriodStart?.toISOString()).toBe("2026-05-01T00:00:00.000Z");
		expect(command.subscriptionStatus).toBe("active");
	});

	it("reads trial bounds from trial_start and trial_end", () => {
		const trialStart = Math.floor(Date.parse("2026-05-25T00:00:00.000Z") / 1000);
		const trialEnd = Math.floor(Date.parse("2026-06-08T00:00:00.000Z") / 1000);
		const command = normalizeStripeSubscription({
			eventId: "evt_trialing",
			eventType: "customer.subscription.updated",
			subscription: subscriptionFixture({
				status: "trialing",
				trial_start: trialStart,
				trial_end: trialEnd,
			}),
			now,
		});

		expect(command.trialStart?.toISOString()).toBe("2026-05-25T00:00:00.000Z");
		expect(command.trialEnd?.toISOString()).toBe("2026-06-08T00:00:00.000Z");
	});

	it("expires a subscription Stripe ended mid-period, ahead of the period it was paid through", () => {
		const endedAt = Math.floor(Date.parse("2026-06-05T00:00:00.000Z") / 1000);
		const immediate = normalizeStripeSubscription({
			eventId: "evt_cancelled_now",
			eventType: "customer.subscription.deleted",
			subscription: legacySubscriptionFixture({
				status: "canceled",
				ended_at: endedAt,
				canceled_at: endedAt,
				current_period_end: futurePeriodEnd,
			}),
			now: new Date("2026-06-06T00:00:00.000Z"),
		});

		// An immediate cancellation ends access when Stripe ended it, not at the paid period end.
		expect(immediate.expiresAt?.toISOString()).toBe("2026-06-05T00:00:00.000Z");
		expect(immediate.subscriptionStatus).toBe("expired");
		expect(immediate.autoRenew).toBe(false);
	});

	it("derives subscription product and price from current items before metadata", () => {
		const command = normalizeStripeSubscription({
			eventId: "evt_plan_changed",
			eventType: "customer.subscription.updated",
			subscription: legacySubscriptionFixture({
				metadata: {
					billingAccountId: "user_1",
					externalProductId: "prod_old",
					externalPriceId: "price_old",
				},
				items: {
					data: [
						{
							id: "si_123",
							current_period_end: futurePeriodEnd,
							price: {
								id: "price_new",
								product: {
									id: "prod_new",
								},
							},
						},
					],
				},
			}),
			now,
		});

		expect(command).toMatchObject({
			externalProductId: "prod_new",
			externalPriceId: "price_new",
		});
	});

	it("reads the change that last updated a subscription from its metadata", () => {
		const subscription = (metadata: unknown) =>
			normalizeStripeSubscription({
				eventId: "evt_change_stamp",
				eventType: "customer.subscription.updated",
				subscription: {
					...subscriptionFixture({
						items: {
							object: "list",
							data: [
								{
									id: "si_123",
									object: "subscription_item",
									current_period_end: futurePeriodEnd,
									price: { id: "price_premium_monthly", product: "prod_premium" },
								},
							],
						},
					}),
					metadata,
				},
			});

		expect(subscription({ billingAccountId: "user_123", billingChangeId: "42" })).toMatchObject({
			billingChangeId: "42",
		});
		// Metadata without the stamp: no Quotum change has updated the subscription.
		expect(subscription({ billingAccountId: "user_123" }).billingChangeId).toBeNull();
		// No metadata at all: nothing to tell, so the stamp is unknown rather than absent.
		expect(subscription(undefined).billingChangeId).toBeUndefined();
	});

	it("reads the change stamp Stripe froze onto an invoice", () => {
		const invoice = (parent: unknown) => {
			const command = normalizeStripeInvoice({
				eventId: "evt_invoice_change_stamp",
				eventType: "invoice.paid",
				invoice: legacyInvoiceFixture({ parent }),
			});
			if (command.kind !== "subscription") throw new Error("Expected a subscription command");
			return command.billingChangeId;
		};

		expect(invoice({ subscription_details: { metadata: { billingChangeId: "42" } } })).toBe("42");
		expect(invoice({ subscription_details: { metadata: {} } })).toBeNull();
		expect(invoice(undefined)).toBeUndefined();
	});

	it("uses event-scoped subscription keys for provider webhooks", () => {
		const active = normalizeStripeSubscription({
			eventId: "evt_subscription_active",
			eventType: "customer.subscription.updated",
			subscription: legacySubscriptionFixture({
				status: "active",
			}),
			now,
		});
		const retry = normalizeStripeSubscription({
			eventId: "evt_subscription_retry",
			eventType: "customer.subscription.updated",
			subscription: legacySubscriptionFixture({
				status: "past_due",
			}),
			now,
		});

		expect(active.projectionIdempotencyKey).toBe(
			"stripe:subscription:sub_123:customer.subscription.updated:evt_subscription_active:projection",
		);
		expect(retry.projectionIdempotencyKey).toBe(
			"stripe:subscription:sub_123:customer.subscription.updated:evt_subscription_retry:projection",
		);
		expect(active.projectionIdempotencyKey).not.toBe(retry.projectionIdempotencyKey);
	});

	// capability: trial.ending_notice
	it("asks for a trial-ending fact only on trial_will_end", () => {
		const trial = { status: "trialing", trial_start: 1_780_000_000, trial_end: 1_781_209_600 };
		const ending = normalizeStripeSubscription({
			eventId: "evt_trial_will_end",
			eventType: "customer.subscription.trial_will_end",
			subscription: subscriptionFixture(trial),
			now,
		});
		const updated = normalizeStripeSubscription({
			eventId: "evt_subscription_updated",
			eventType: "customer.subscription.updated",
			subscription: subscriptionFixture(trial),
			now,
		});

		expect(ending).toMatchObject({
			trialNotice: "ending",
			subscriptionStatus: "active",
			providerStatus: "trialing",
			projectionReason: "provider_webhook",
			projectionIdempotencyKey:
				"stripe:subscription:sub_123:customer.subscription.trial_will_end:evt_trial_will_end:projection",
		});
		expect(ending.trialEnd?.toISOString()).toBe("2026-06-11T20:26:40.000Z");
		expect(updated.trialNotice).toBeNull();
	});

	it("uses deterministic state keys for subscription reconciliation", () => {
		const active = normalizeStripeSubscription({
			eventId: "evt_reconcile_active",
			eventType: "provider_reconciliation",
			projectionReason: "provider_reconciliation",
			subscription: legacySubscriptionFixture({
				status: "active",
				current_period_end: futurePeriodEnd,
				cancel_at_period_end: false,
			}),
			now,
		});
		const retry = normalizeStripeSubscription({
			eventId: "evt_reconcile_retry",
			eventType: "provider_reconciliation",
			projectionReason: "provider_reconciliation",
			subscription: legacySubscriptionFixture({
				status: "past_due",
				current_period_end: futurePeriodEnd,
				cancel_at_period_end: false,
			}),
			now,
		});
		const nonRenewing = normalizeStripeSubscription({
			eventId: "evt_reconcile_non_renewing",
			eventType: "provider_reconciliation",
			projectionReason: "provider_reconciliation",
			subscription: legacySubscriptionFixture({
				status: "active",
				current_period_end: futurePeriodEnd,
				cancel_at_period_end: true,
			}),
			now,
		});
		const laterExpiry = normalizeStripeSubscription({
			eventId: "evt_reconcile_later_expiry",
			eventType: "provider_reconciliation",
			projectionReason: "provider_reconciliation",
			subscription: legacySubscriptionFixture({
				status: "active",
				current_period_end: Math.floor(Date.parse("2026-07-31T00:00:00.000Z") / 1000),
				cancel_at_period_end: false,
			}),
			now,
		});

		expect(active.projectionIdempotencyKey).toBe(
			"stripe:subscription:sub_123:provider_reconciliation:prod_premium:price_premium_monthly:active:period_end:2026-06-30T00:00:00.000Z:auto_renew:true:projection",
		);
		expect(
			new Set([
				active.projectionIdempotencyKey,
				retry.projectionIdempotencyKey,
				nonRenewing.projectionIdempotencyKey,
				laterExpiry.projectionIdempotencyKey,
			]).size,
		).toBe(4);
	});

	it("uses current item periods in subscription reconciliation state keys", () => {
		const june = normalizeStripeSubscription({
			eventId: "evt_reconcile_items_june",
			eventType: "provider_reconciliation",
			projectionReason: "provider_reconciliation",
			subscription: subscriptionFixture({
				items: {
					data: [
						{
							id: "si_123",
							current_period_end: futurePeriodEnd,
						},
					],
				},
			}),
			now,
		});
		const july = normalizeStripeSubscription({
			eventId: "evt_reconcile_items_july",
			eventType: "provider_reconciliation",
			projectionReason: "provider_reconciliation",
			subscription: subscriptionFixture({
				items: {
					data: [
						{
							id: "si_123",
							current_period_end: Math.floor(Date.parse("2026-07-31T00:00:00.000Z") / 1000),
						},
					],
				},
			}),
			now,
		});

		expect(june.projectionIdempotencyKey).toContain("period_end:2026-06-30T00:00:00.000Z");
		expect(july.projectionIdempotencyKey).toContain("period_end:2026-07-31T00:00:00.000Z");
		expect(june.projectionIdempotencyKey).not.toBe(july.projectionIdempotencyKey);
	});
});

describe("subscription status event clock", () => {
	afterEach(() => setSystemTime());

	it("judges canceled subscription expiry by Stripe event time, not the process clock", () => {
		const subscription = legacySubscriptionFixture({
			status: "canceled",
			current_period_end: pastPeriodEnd,
		});

		setSystemTime(new Date("2026-05-01T00:00:00.000Z"));
		const expired = normalizeStripeSubscription({
			eventId: "evt_deleted_after_period",
			eventType: "customer.subscription.deleted",
			eventCreated: Math.floor(Date.parse("2026-06-01T00:00:00.000Z") / 1000),
			subscription,
		});
		expect(expired.subscriptionStatus).toBe("expired");

		setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
		const cancelled = normalizeStripeSubscription({
			eventId: "evt_updated_before_period_end",
			eventType: "customer.subscription.updated",
			eventCreated: Math.floor(Date.parse("2026-05-01T00:00:00.000Z") / 1000),
			subscription,
		});
		expect(cancelled.subscriptionStatus).toBe("cancelled");
	});

	it("recovers a live read instant from its order and the margin", () => {
		const readStartedAt = Math.floor(Date.parse("2026-06-01T00:01:00.000Z") / 1000);
		const eventCreated = stripeLiveReadOrder(new Date(readStartedAt * 1000));
		const expiry = readStartedAt - 30;
		setSystemTime(new Date("2020-01-01T00:00:00.000Z"));

		const command = normalizeStripeSubscription({
			eventId: "evt_provider_reconciliation",
			eventType: "provider_reconciliation",
			projectionReason: "provider_reconciliation",
			eventCreated,
			subscription: legacySubscriptionFixture({
				status: "canceled",
				current_period_end: expiry,
			}),
		});

		expect(eventCreated).toBe(readStartedAt - STRIPE_LIVE_READ_ORDER_MARGIN_SECONDS);
		expect(command.subscriptionStatus).toBe("expired");
	});
});

describe("stripeLiveReadOrder", () => {
	it("orders a live read a margin before the second it began", () => {
		expect(stripeLiveReadOrder(new Date("2026-09-30T12:00:00.900Z"))).toBe(
			Date.UTC(2026, 8, 30, 12) / 1000 - STRIPE_LIVE_READ_ORDER_MARGIN_SECONDS,
		);
	});

	it("never orders a read before the epoch", () => {
		expect(stripeLiveReadOrder(new Date(0))).toBe(0);
	});
});

describe("paused self-service trial subscriptions", () => {
	it("dates a trial-end pause to trialEnd, but keeps current_period_end after conversion", () => {
		const trialStart = Math.floor(Date.parse("2026-05-01T00:00:00.000Z") / 1000);
		const trialEnd = Math.floor(Date.parse("2026-05-08T00:00:00.000Z") / 1000);
		const paidStart = Math.floor(Date.parse("2026-06-08T00:00:00.000Z") / 1000);
		const paidEnd = Math.floor(Date.parse("2026-07-08T00:00:00.000Z") / 1000);
		const metadata = {
			billingAccountId: "user_1",
			externalProductId: "prod_premium",
			externalPriceId: "price_premium_monthly",
			quotumPlanCheckoutId: "11111111-2222-4333-8444-555555555555",
		};

		const trialPaused = normalizeStripeSubscription({
			eventId: "evt_trial_paused",
			eventType: "customer.subscription.paused",
			subscription: subscriptionFixture({
				status: "paused",
				metadata,
				trial_start: trialStart,
				trial_end: trialEnd,
				items: {
					data: [{ id: "si_123", current_period_start: trialStart, current_period_end: trialEnd }],
				},
			}),
			now: new Date("2026-05-09T00:00:00.000Z"),
		});
		expect(trialPaused.subscriptionStatus).toBe("expired");
		expect(trialPaused.expiresAt?.toISOString()).toBe("2026-05-08T00:00:00.000Z");

		const paidLaterPaused = normalizeStripeSubscription({
			eventId: "evt_paid_paused",
			eventType: "customer.subscription.paused",
			subscription: subscriptionFixture({
				status: "paused",
				metadata,
				trial_start: trialStart,
				trial_end: trialEnd,
				items: {
					data: [{ id: "si_123", current_period_start: paidStart, current_period_end: paidEnd }],
				},
			}),
			now: new Date("2026-06-15T00:00:00.000Z"),
		});
		expect(paidLaterPaused.subscriptionStatus).toBe("expired");
		expect(paidLaterPaused.expiresAt?.toISOString()).toBe("2026-07-08T00:00:00.000Z");
	});
});
