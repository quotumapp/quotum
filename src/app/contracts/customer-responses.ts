import { z } from "zod";
import { billingCadenceUnits } from "../../shared/cadence";
import {
	BillingAccountAvailableActionsSchema,
	EntitlementSnapshotSchema,
	StripeBillingAccountSummarySchema,
	SubscriptionChangeOperationSchema,
} from "./provider-responses";

/** Authored HTTP wire schemas. Update these with the handlers; OpenAPI is generated from them. */
export const getV1BillingAccountsByBillingAccountIdEntitlementsResponse200Schema = z.object({
	success: z.literal(true),
	data: z.object({
		billingAccountId: z.string(),
		entitlements: z.array(
			z.object({
				key: z.string(),
				active: z.boolean(),
				expiresAt: z.union([z.null(), z.string()]),
				metadata: z.record(z.string(), z.unknown()),
			}),
		),
		generatedAt: z.string(),
	}),
});

export const getV1CatalogResponse200Schema = z.object({
	success: z.literal(true),
	data: z.object({
		schemaVersion: z.literal(1),
		plans: z.array(
			z.object({
				key: z.string(),
				name: z.string(),
				version: z.number(),
				kind: z.enum(["base", "addon"]),
				tierRank: z.number(),
				trialDays: z.union([z.null(), z.number()]),
				trialRequiresPaymentMethod: z.boolean(),
				trialEndBehavior: z.enum(["cancel", "pause"]),
				upgradeProrationBehavior: z.enum(["always_invoice", "create_prorations", "none"]),
				downgradeProrationBehavior: z.enum(["always_invoice", "create_prorations", "none"]),
				components: z.array(
					z.object({
						key: z.string(),
						kind: z.enum(["base", "licensed", "metered_overage"]),
						featureKey: z.union([z.null(), z.string()]),
						featureUnit: z.union([z.null(), z.string()]),
						includedQuantity: z.union([z.null(), z.string()]),
						currency: z.string(),
						priceBook: z
							.array(
								z.object({
									currency: z.string(),
									unitAmountMinor: z.number(),
									tiers: z.array(
										z.object({
											unitAmountMinor: z.number(),
											flatAmountMinor: z.number().optional(),
										}),
									),
								}),
							)
							.optional(),
						unitAmountMinor: z.number(),
						pricingModel: z.enum(["flat", "graduated", "volume"]),
						tiers: z.array(
							z.object({
								upToQuantity: z.union([z.null(), z.string()]),
								unitAmountMinor: z.number(),
								flatAmountMinor: z.number(),
							}),
						),
						billingUnits: z.string(),
						interval: z.enum(billingCadenceUnits),
						intervalCount: z.number(),
						minimumQuantity: z.number(),
						maximumQuantity: z.union([z.null(), z.number()]),
						taxBehavior: z.enum(["inclusive", "exclusive", "unspecified"]),
					}),
				),
			}),
		),
		oneTimePurchases: z.array(
			z.object({
				key: z.string(),
				name: z.string(),
				kind: z.enum(["topup", "gift", "one_time"]),
				currency: z.string(),
				amountMinor: z.number(),
				credits: z.number(),
			}),
		),
	}),
});

export const getV1BillingAccountsByBillingAccountIdBillingAccountResponse200Schema = z.object({
	success: z.literal(true),
	data: StripeBillingAccountSummarySchema,
});

import { changeQuote, scheduleReceipt } from "../../billing/schedules";
export const postV1BillingAccountsByBillingAccountIdCommercialActionsPreviewResponse200Schema =
	z.object({
		success: z.literal(true),
		data: z.object({
			schemaVersion: z.literal(1),
			previewToken: z.string(),
			intentHash: z.string(),
			stateFingerprint: z.string(),
			expiresAt: z.string(),
			billingAccountId: z.string(),
			schedules: z.array(changeQuote).optional(),
			action: z.enum([
				"subscription_schedule",
				"subscription_composite",
				"checkout_plan",
				"checkout_product",
				"subscription_change",
				"cancel",
				"uncancel",
				"setup_payment",
				"refund",
				"none",
			]),
			provider: z.enum(["stripe", "paddle"]),
			lineItems: z.array(
				z.object({
					key: z.string(),
					label: z.string(),
					quantity: z.number(),
					unitAmountMinor: z.number(),
					currency: z.string(),
					interval: z.union([z.null(), z.enum(billingCadenceUnits)]),
					intervalCount: z.union([z.null(), z.number()]),
					pricingModel: z.enum(["flat", "graduated", "volume"]),
					subtotalMinor: z.union([z.null(), z.number()]),
					discountMinor: z.union([z.null(), z.number()]),
					totalMinor: z.union([z.null(), z.number()]),
				}),
			),
			estimatedTotalMinor: z.union([z.null(), z.number()]),
			subtotalMinor: z.union([z.null(), z.number()]),
			discountTotalMinor: z.union([z.null(), z.number()]),
			currency: z.union([z.null(), z.string()]),
			amountStatus: z.enum(["exact", "provider_calculated"]),
			promotionCodeEntry: z.enum(["none", "code", "hosted"]),
			promotion: z.union([
				z.null(),
				z.object({
					promotionKey: z.string(),
					promotionName: z.string(),
					promotionCodeId: z.string(),
					code: z.string(),
					discount: z.object({
						type: z.enum(["percent", "amount"]),
						percentOffBps: z.union([z.null(), z.number()]),
						amountOffMinor: z.union([z.null(), z.number()]),
						currency: z.union([z.null(), z.string()]),
						duration: z.enum(["once", "repeating", "forever"]),
						durationMonths: z.union([z.null(), z.number()]),
					}),
				}),
			]),
			nextCycle: z.union([
				z.null(),
				z.object({
					interval: z.enum(billingCadenceUnits),
					intervalCount: z.number(),
					currency: z.union([z.null(), z.string()]),
					subtotalMinor: z.union([z.null(), z.number()]),
					discountMinor: z.union([z.null(), z.number()]),
					totalMinor: z.union([z.null(), z.number()]),
					discountStatus: z.enum(["none", "applies", "ended", "provider_calculated"]),
				}),
			]),
			cancellation: z.union([
				z.null(),
				z.object({
					action: z.enum(["cancel", "uncancel", "none"]),
					accessEndsAt: z.union([z.null(), z.string()]),
					cancelAtPeriodEnd: z.boolean(),
					keepsGrantedAllocations: z.boolean(),
					postpaidUsageSettlesAt: z.union([z.null(), z.string()]),
					supersedesChangeId: z.union([z.null(), z.string()]),
					activeAddOnSubscriptionIds: z.array(z.string()),
				}),
			]),
			refund: z.union([
				z.null(),
				z.object({
					targetKind: z.enum(["subscription_payment", "purchase"]),
					externalInvoiceId: z.union([z.null(), z.string()]),
					purchaseId: z.union([z.null(), z.string()]),
					providerPaymentId: z.string(),
					currency: z.string(),
					amountPaidMinor: z.number(),
					refundedMinor: z.number(),
					refundableMinor: z.number(),
					refundAmountMinor: z.number(),
					basis: z.enum(["full", "remaining_time", "unconsumed_credit"]),
					cancelsSubscriptionId: z.union([z.null(), z.string()]),
				}),
			]),
			paymentSetup: z.union([
				z.null(),
				z.object({
					currency: z.string(),
					appliesTo: z.literal("account_default"),
					preservesSubscriptionPaymentMethods: z.literal(true),
					reusesExistingSetup: z.boolean(),
					existingSetupId: z.union([z.null(), z.string()]),
					existingSetupExpiresAt: z.union([z.null(), z.string()]),
					plan: z.union([
						z.null(),
						z.object({
							planKey: z.string(),
							planVersionId: z.string(),
							trialDays: z.union([z.null(), z.number()]),
							startsAfterSetup: z.literal(true),
						}),
					]),
				}),
			]),
			carryOver: z.union([
				z.null(),
				z.object({
					features: z.array(
						z.object({
							featureKey: z.string(),
							balance: z.object({ carried: z.boolean(), quantity: z.string() }),
							usage: z.object({ carried: z.boolean(), quantity: z.string() }),
						}),
					),
				}),
			]),
			effectiveMode: z.union([z.null(), z.literal("immediate"), z.literal("period_end")]),
			effectiveAt: z.union([z.null(), z.string()]),
			prorationBehavior: z.union([
				z.null(),
				z.literal("always_invoice"),
				z.literal("create_prorations"),
				z.literal("none"),
			]),
			changeKind: z.union([
				z.null(),
				z.literal("quantity"),
				z.literal("upgrade"),
				z.literal("downgrade"),
			]),
			fromPlanVersionId: z.union([z.null(), z.string()]),
			toPlanVersionId: z.union([z.null(), z.string()]),
			targetId: z.string(),
			warnings: z.array(z.string()),
		}),
	});

/** A hosted Checkout answers its page's `url`; an embedded one its form's `clientSecret`. */
const checkoutExecutionResponseSchemas = [
	z.object({
		kind: z.literal("checkout"),
		sessionId: z.string(),
		url: z.string(),
		duplicate: z.boolean(),
		promotionRedemption: z
			.union([z.null(), z.object({ id: z.string(), status: z.enum(["reserved", "applied"]) })])
			.optional(),
	}),
	z.object({
		kind: z.literal("checkout"),
		sessionId: z.string(),
		clientSecret: z.string(),
		duplicate: z.boolean(),
		promotionRedemption: z
			.union([z.null(), z.object({ id: z.string(), status: z.enum(["reserved", "applied"]) })])
			.optional(),
	}),
] as const;

const subscriptionCancellationExecutionSchema = z.object({
	kind: z.literal("subscription_cancellation"),
	action: z.enum(["cancel", "uncancel", "none"]),
	externalSubscriptionId: z.string(),
	effectiveMode: z.union([z.null(), z.literal("immediate"), z.literal("period_end")]),
	effectiveAt: z.union([z.null(), z.string()]),
	cancelAtPeriodEnd: z.boolean(),
	supersededChangeId: z.union([z.null(), z.string()]),
});

/** A refund Quotum asked the provider for; the refund read route carries its later state. */
const refundRequestExecutionSchema = z.object({
	kind: z.literal("refund_request"),
	refundRequestId: z.string(),
	status: z.enum(["requested", "pending", "succeeded", "failed", "requires_review"]),
	amountMinor: z.number(),
	currency: z.string(),
	providerRefundId: z.union([z.null(), z.string()]),
	cancellation: z.union([z.null(), subscriptionCancellationExecutionSchema]),
});

export const postV1BillingAccountsByBillingAccountIdCommercialActionsResponse200Schema = z.object({
	success: z.literal(true),
	data: z.union([
		...checkoutExecutionResponseSchemas,
		scheduleReceipt,
		z.object({
			kind: z.literal("subscription_change"),
			changeId: z.string(),
			status: z.enum(["pending", "failed", "cancelled", "processing", "applied"]),
			effectiveMode: z.enum(["immediate", "period_end"]),
			effectiveAt: z.string(),
			promotionRedemption: z
				.union([z.null(), z.object({ id: z.string(), status: z.enum(["reserved", "applied"]) })])
				.optional(),
		}),
		z.object({
			kind: z.literal("payment_setup"),
			setupId: z.string(),
			status: z.enum([
				"creating",
				"awaiting_customer",
				"applying_default",
				"completed",
				"expired",
				"needs_attention",
			]),
			sessionId: z.string().nullable(),
			url: z.string().nullable(),
			expiresAt: z.string(),
			reused: z.boolean(),
			plan: z.union([
				z.null(),
				z.object({
					planKey: z.string(),
					planVersionId: z.string(),
					status: z.enum(["pending", "started", "payment_failed", "plan_changed", "not_eligible"]),
				}),
			]),
		}),
		subscriptionCancellationExecutionSchema,
		refundRequestExecutionSchema,
	]),
});

export const postV1BillingAccountsByBillingAccountIdCommercialActionsResponse202Schema = z.object({
	success: z.literal(true),
	data: z.union([
		...checkoutExecutionResponseSchemas,
		scheduleReceipt,
		z.object({
			kind: z.literal("subscription_change"),
			changeId: z.string(),
			status: z.enum(["pending", "failed", "cancelled", "processing", "applied"]),
			effectiveMode: z.enum(["immediate", "period_end"]),
			effectiveAt: z.string(),
			promotionRedemption: z
				.union([z.null(), z.object({ id: z.string(), status: z.enum(["reserved", "applied"]) })])
				.optional(),
		}),
		z.object({
			kind: z.literal("payment_setup"),
			setupId: z.string(),
			status: z.enum([
				"creating",
				"awaiting_customer",
				"applying_default",
				"completed",
				"expired",
				"needs_attention",
			]),
			sessionId: z.string().nullable(),
			url: z.string().nullable(),
			expiresAt: z.string(),
			reused: z.boolean(),
			plan: z.union([
				z.null(),
				z.object({
					planKey: z.string(),
					planVersionId: z.string(),
					status: z.enum(["pending", "started", "payment_failed", "plan_changed", "not_eligible"]),
				}),
			]),
		}),
		subscriptionCancellationExecutionSchema,
		refundRequestExecutionSchema,
	]),
});

export const getV1BillingAccountsByBillingAccountIdProvidersAppleAccountTokenResponse200Schema =
	z.object({ success: z.literal(true), data: z.object({ appAccountToken: z.string() }) });

export const getV1BillingAccountsByBillingAccountIdProvidersGoogleAccountLinkResponse200Schema =
	z.object({ success: z.literal(true), data: z.object({ obfuscatedAccountId: z.string() }) });

export const postV1BillingAccountsByBillingAccountIdProvidersStripeCheckoutSessionsResponse200Schema =
	z.object({
		success: z.literal(true),
		data: z.union([
			z.object({ sessionId: z.string(), url: z.string(), duplicate: z.boolean().optional() }),
			z.object({
				sessionId: z.string(),
				clientSecret: z.string(),
				duplicate: z.boolean().optional(),
			}),
		]),
	});

export const postV1BillingAccountsByBillingAccountIdProvidersStripePortalSessionsResponse200Schema =
	z.object({ success: z.literal(true), data: z.object({ url: z.string() }) });

export const postV1BillingAccountsByBillingAccountIdSubscriptionsBySubscriptionIdChangesResponse202Schema =
	z.object({ success: z.literal(true), data: SubscriptionChangeOperationSchema });

export const getV1BillingAccountsByBillingAccountIdProvidersStripeCheckoutSessionsBySessionIdResponse200Schema =
	z.object({
		success: z.literal(true),
		data: z.object({
			sessionId: z.string(),
			status: z.union([z.null(), z.string()]),
			paymentStatus: z.union([z.null(), z.string()]),
			customerEmail: z.union([z.null(), z.string()]),
			productKey: z.union([z.null(), z.string()]),
			clientSecret: z.union([z.null(), z.string()]),
		}),
	});

export const PaymentSetupSessionSchema = z.object({
	setupId: z.string(),
	billingAccountId: z.string(),
	provider: z.literal("stripe"),
	status: z.enum([
		"creating",
		"awaiting_customer",
		"applying_default",
		"completed",
		"expired",
		"needs_attention",
	]),
	currency: z.string(),
	sessionId: z.union([z.null(), z.string()]),
	/** The reusable hosted link while the setup is open; null once it completed or expired. */
	url: z.union([z.null(), z.string()]),
	expiresAt: z.union([z.null(), z.string()]),
	completedAt: z.union([z.null(), z.string()]),
	card: z.union([
		z.null(),
		z.object({
			brand: z.union([z.null(), z.string()]),
			last4: z.union([z.null(), z.string()]),
			expMonth: z.union([z.null(), z.number()]),
			expYear: z.union([z.null(), z.number()]),
		}),
	]),
	attention: z.union([z.null(), z.string()]),
	plan: z.union([
		z.null(),
		z.object({
			planKey: z.string(),
			planVersionId: z.string(),
			quantities: z.record(z.string(), z.number()),
			status: z.enum(["pending", "started", "payment_failed", "plan_changed", "not_eligible"]),
			externalSubscriptionId: z.union([z.null(), z.string()]),
			failure: z.union([
				z.null(),
				z.object({
					code: z.string(),
					message: z.string(),
				}),
			]),
			resolvedAt: z.union([z.null(), z.string()]),
		}),
	]),
	createdAt: z.string(),
	updatedAt: z.string(),
});

export const getV1BillingAccountsByBillingAccountIdPaymentSetupSessionsBySessionIdResponse200Schema =
	z.object({ success: z.literal(true), data: PaymentSetupSessionSchema });

export const postV1PurchasesVerifyResponse200Schema = z.object({
	success: z.literal(true),
	data: EntitlementSnapshotSchema,
});

export const getV1BillingAccountsByBillingAccountIdAvailableActionsResponse200Schema = z.object({
	success: z.literal(true),
	data: BillingAccountAvailableActionsSchema,
});
