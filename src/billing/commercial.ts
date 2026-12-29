import type { BillingCadenceUnit } from "../shared/cadence";
import { InvalidRequestError } from "./errors";
import type { PaymentSetupPlanStatus, PaymentSetupStatus } from "./payment-setup";
import type { StripeProrationBehavior } from "./pricing";
import type { CommercialPromotion, PromotionDiscountDuration } from "./promotions";
import type { RefundBasis, RefundMode, RefundRequestStatus, RefundTargetKind } from "./refunds";
import type { BillingProvider } from "./types";

/** Feature keys whose allowance or usage an immediate plan change carries over. */
export interface CommercialCarryOver {
	balances?: string[];
	usages?: string[];
}

/**
 * How the customer pays: on the provider's hosted page (`url`), or in a form the caller embeds in
 * its own page (`clientSecret`). Embedded Checkout returns to `successUrl` and has no cancel URL.
 */
export type CheckoutUiMode = "hosted" | "embedded";

/** What the caller needs to show a Checkout session; the client secret is never stored. */
export type CheckoutSessionHandle =
	| { url: string; clientSecret?: never }
	| { url?: never; clientSecret: string };

interface CheckoutExecution {
	kind: "checkout";
	sessionId: string;
	duplicate: boolean;
	promotionRedemption?: { id: string; status: "reserved" | "applied" } | null;
}

export type CommercialActionIntent =
	| import("./schedules").ScheduleIntent
	| {
			kind: "checkout_plan";
			currency?: string;
			planKey: string;
			quantities: Record<string, number>;
			email?: string | null;
			successUrl?: string | null;
			cancelUrl?: string | null;
			expiresAt?: number;
			promotionCode?: string | null;
			allowPromotionCodes?: boolean;
			uiMode?: CheckoutUiMode;
	  }
	| {
			kind: "checkout_product";
			currency?: string;
			productKey: string;
			email?: string | null;
			successUrl?: string | null;
			cancelUrl?: string | null;
			expiresAt?: number;
			promotionCode?: string | null;
			allowPromotionCodes?: boolean;
			uiMode?: CheckoutUiMode;
	  }
	| {
			kind: "subscription_change";
			currency?: string;
			externalSubscriptionId: string;
			targetPlanKey: string;
			quantities: Record<string, number>;
			effectiveMode?: "immediate" | "period_end";
			prorationBehavior?: StripeProrationBehavior;
			promotionCode?: string | null;
			/**
			 * Consumable features whose unused allowance (`balances`) or usage this period (`usages`)
			 * an immediate change carries into the new plan version; by default neither carries.
			 */
			carryOver?: CommercialCarryOver;
	  }
	| {
			kind: "cancel";
			externalSubscriptionId: string;
			/** `immediate` ends access now; `period_end` keeps it until the paid period ends. */
			effectiveMode: "immediate" | "period_end";
	  }
	| {
			kind: "uncancel";
			externalSubscriptionId: string;
	  }
	/**
	 * Saves a payment method for later off-session charges. Without `plan` it needs no catalog item
	 * and no subscription, and `currency` only selects which setup methods the provider offers.
	 * With `plan`, `currency` must be that plan's currency and the saved card starts the plan.
	 */
	| {
			kind: "setup_payment";
			currency: string;
			email?: string | null;
			successUrl?: string | null;
			cancelUrl?: string | null;
			plan?: {
				planKey: string;
				quantities: Record<string, number>;
			};
	  }
	/**
	 * Asks the provider to return money for one payment: the latest paid invoice of a subscription,
	 * or one purchase. The ledger follows the provider's refund event, not this request.
	 * `cancelImmediately` also ends a subscription target once the provider accepts the refund.
	 */
	| {
			kind: "refund";
			target:
				| { type: "subscription_payment"; externalSubscriptionId: string }
				| { type: "purchase"; purchaseId: string };
			mode: RefundMode;
			cancelImmediately?: boolean;
			reason: string;
	  };

/** What a preview says a cancellation would do; `none` when the state already holds. */
export type CommercialCancellationAction = "cancel" | "uncancel" | "none";

export interface CommercialLineItem {
	key: string;
	label: string;
	quantity: number;
	unitAmountMinor: number;
	currency: string;
	/** The recurring billing interval, or null for a one-off line. */
	interval: BillingCadenceUnit | null;
	intervalCount: number | null;
	pricingModel: "flat" | "graduated" | "volume";
	/** Null when Stripe prices the line, such as tiered pricing. */
	subtotalMinor?: number | null;
	discountMinor?: number | null;
	totalMinor?: number | null;
}

export interface CommercialPreviewPromotion {
	promotionKey: string;
	promotionName: string;
	promotionCodeId: string;
	code: string;
	discount: {
		type: "percent" | "amount";
		percentOffBps: number | null;
		amountOffMinor: number | null;
		currency: string | null;
		duration: PromotionDiscountDuration;
		durationMonths: number | null;
	};
}

export interface CommercialPreviewNextCycle {
	interval: BillingCadenceUnit;
	intervalCount: number;
	currency: string | null;
	subtotalMinor: number | null;
	discountMinor: number | null;
	totalMinor: number | null;
	discountStatus: "none" | "applies" | "ended" | "provider_calculated";
}

/**
 * What an immediate plan change would carry into the new version, per named feature. Quantities are
 * the live figures when previewed; execution carries what the outgoing allowances hold at the switch.
 */
export interface CommercialPreviewCarryOver {
	features: Array<{
		featureKey: string;
		/** Unused quantity of the outgoing plan's live allowances. */
		balance: { carried: boolean; quantity: string };
		/** Usage this period, deducted from the new allowance up to what it grants. */
		usage: { carried: boolean; quantity: string };
	}>;
}

/**
 * The effects a cancel or uncancel preview reports. Access and entitlements end together; plan
 * allocations already granted for the paid period keep their own expiry, and postpaid usage in the
 * open period is not accelerated, so it settles when that window ends.
 */
export interface CommercialPreviewCancellation {
	action: CommercialCancellationAction;
	/** When the subscription and its entitlements end; null when nothing would change. */
	accessEndsAt: string | null;
	/** The `cancel_at_period_end` state the execution would leave behind. */
	cancelAtPeriodEnd: boolean;
	/** Granted plan allocations are never clawed back by a cancellation. */
	keepsGrantedAllocations: boolean;
	/** When open postpaid usage settles, which a cancellation never brings forward. */
	postpaidUsageSettlesAt: string | null;
	/** A queued subscription change this cancellation would mark `cancelled`. */
	supersedesChangeId: string | null;
	/** Add-on subscriptions on the same account; a base plan cannot be cancelled while any is active. */
	activeAddOnSubscriptionIds: string[];
}

/** What a refund preview says the provider would be asked to return. */
export interface CommercialPreviewRefund {
	targetKind: RefundTargetKind;
	/** The provider invoice of a subscription payment. */
	externalInvoiceId: string | null;
	purchaseId: string | null;
	/** The provider payment the refund draws on. */
	providerPaymentId: string;
	currency: string;
	amountPaidMinor: number;
	/** Returned by earlier refunds, whoever issued them. */
	refundedMinor: number;
	refundableMinor: number;
	/** What this refund would return; never more than `refundableMinor`. */
	refundAmountMinor: number;
	basis: RefundBasis;
	/** The subscription the refund would also end, or null. */
	cancelsSubscriptionId: string | null;
}

/** The plan a setup preview will start once the customer saves a card. */
export interface CommercialPreviewPaymentSetupPlan {
	planKey: string;
	planVersionId: string;
	trialDays: number | null;
	startsAfterSetup: true;
}

/**
 * What a payment-method setup preview reports. Without a plan it charges nothing and grants
 * nothing. With a plan, the line items are that plan and the saved card starts it.
 */
export interface CommercialPreviewPaymentSetup {
	/** The currency whose eligible setup methods the hosted page will offer. */
	currency: string;
	/** The saved method becomes the billing account's default for later off-session charges. */
	appliesTo: "account_default";
	/** Payment methods pinned to individual subscriptions keep whatever they already point at. */
	preservesSubscriptionPaymentMethods: true;
	/** Whether an unresolved setup exists whose link the execution would hand back unchanged. */
	reusesExistingSetup: boolean;
	existingSetupId: string | null;
	existingSetupExpiresAt: string | null;
	/** The plan started after setup, or null when the setup only saves a card. */
	plan: CommercialPreviewPaymentSetupPlan | null;
}

export interface CommercialActionPreview {
	schedules?: import("./schedules").ScheduleQuote[];
	schemaVersion: 1;
	previewToken: string;
	intentHash: string;
	stateFingerprint: string;
	expiresAt: string;
	billingAccountId: string;
	action: CommercialActionIntent["kind"] | "none";
	provider: BillingProvider;
	lineItems: CommercialLineItem[];
	estimatedTotalMinor: number | null;
	subtotalMinor: number | null;
	discountTotalMinor: number | null;
	currency: string | null;
	amountStatus: "exact" | "provider_calculated";
	promotionCodeEntry: "none" | "code" | "hosted";
	promotion: CommercialPreviewPromotion | null;
	nextCycle: CommercialPreviewNextCycle | null;
	cancellation: CommercialPreviewCancellation | null;
	refund: CommercialPreviewRefund | null;
	paymentSetup: CommercialPreviewPaymentSetup | null;
	carryOver: CommercialPreviewCarryOver | null;
	effectiveMode: "immediate" | "period_end" | null;
	effectiveAt: string | null;
	prorationBehavior: StripeProrationBehavior | null;
	changeKind: "upgrade" | "downgrade" | "quantity" | null;
	fromPlanVersionId: string | null;
	toPlanVersionId: string | null;
	targetId: string;
	warnings: string[];
}

export interface StoredCommercialActionPreview {
	/** Private provider snapshot; never part of the public preview response. */
	providerContext?: Record<string, unknown>;
	intent: CommercialActionIntent;
	preview: CommercialActionPreview;
	status: "previewed" | "executing" | "executed";
	executionIdempotencyKey: string | null;
	executionResult: StoredCommercialActionExecutionResult | null;
}

/** An execution as stored: an embedded Checkout keeps no handle, because its secret is not stored. */
export type StoredCommercialActionExecutionResult =
	| Exclude<CommercialActionExecutionResult, { kind: "checkout" }>
	| (CheckoutExecution & { url?: string; clientSecret?: never });

/**
 * Refuses an embedded Checkout where its answer would be stored, such as a merchant console or MCP
 * change: the client secret must reach only the trusted backend that asked for it.
 */
export function refuseEmbeddedCheckout(intent: CommercialActionIntent): void {
	if (
		(intent.kind === "checkout_plan" || intent.kind === "checkout_product") &&
		intent.uiMode === "embedded"
	) {
		throw new InvalidRequestError("Embedded Checkout is available only to trusted backends");
	}
}

/**
 * The console and MCP change proposals show a person a summary of what a preview charges, and a
 * refund charges nothing, so that summary would not say that money goes back. Until they render a
 * refund, only a trusted backend with a full project credential asks for one.
 */
export function refuseRefund(intent: CommercialActionIntent): void {
	if (intent.kind === "refund") {
		throw new InvalidRequestError(
			"A refund is requested by a trusted backend, not through the console or a change proposal",
		);
	}
}

/**
 * The stored execution as the caller receives it, or null for an embedded Checkout, whose client
 * secret only the provider can answer again.
 */
export function storedExecutionAnswer(
	result: StoredCommercialActionExecutionResult,
): CommercialActionExecutionResult | null {
	if (result.kind !== "checkout") return result;
	return result.url === undefined ? null : { ...result, url: result.url };
}

/** A subscription cancellation as an execution reports it. */
export interface SubscriptionCancellationExecution {
	kind: "subscription_cancellation";
	action: CommercialCancellationAction;
	externalSubscriptionId: string;
	effectiveMode: "immediate" | "period_end" | null;
	/** When access ends, or null once a cancellation is cleared or nothing changed. */
	effectiveAt: string | null;
	cancelAtPeriodEnd: boolean;
	/** The queued change this cancellation marked `cancelled`. */
	supersededChangeId: string | null;
}

export type CommercialActionExecutionResult =
	| import("./schedules").ScheduleReceipt
	| (CheckoutExecution & CheckoutSessionHandle)
	| {
			kind: "subscription_change";
			changeId: string;
			status: "pending" | "processing" | "applied" | "failed" | "cancelled";
			effectiveMode: "immediate" | "period_end";
			effectiveAt: string;
			promotionRedemption?: { id: string; status: "reserved" | "applied" } | null;
	  }
	/**
	 * A hosted setup link. Creating it does not mean the customer finished setup; the persisted
	 * record, read back through the payment-setup session route, is what says that.
	 */
	| {
			kind: "payment_setup";
			setupId: string;
			status: PaymentSetupStatus;
			sessionId: string | null;
			url: string | null;
			expiresAt: string;
			/**
			 * True when this call did not create the link: an unfinished setup's link was handed
			 * back, or the provider replayed the session an interrupted attempt had already made.
			 */
			reused: boolean;
			/**
			 * The plan this setup will start, still `pending` until the customer finishes. Null when
			 * the setup only saves a card. The session read carries the terminal outcome.
			 */
			plan: {
				planKey: string;
				planVersionId: string;
				status: PaymentSetupPlanStatus;
			} | null;
	  }
	| SubscriptionCancellationExecution
	/**
	 * A refund the provider was asked for. Its status can still move from `pending` to `succeeded`
	 * or `failed`, and balances change only when the provider's refund event arrives; the refund
	 * read route carries the later state.
	 */
	| {
			kind: "refund_request";
			refundRequestId: string;
			status: RefundRequestStatus;
			amountMinor: number;
			currency: string;
			providerRefundId: string | null;
			/** Set when the refund also ended the subscription. */
			cancellation: SubscriptionCancellationExecution | null;
	  };

export interface CommercialPreviewDraft {
	providerContext?: Record<string, unknown>;
	billingAccountId: string;
	intent: CommercialActionIntent;
	intentHash: string;
	stateFingerprint: string;
	preview: Omit<CommercialActionPreview, "previewToken" | "expiresAt">;
	/** Server-side only: the validated code behind the preview, never stored or returned. */
	promotion?: CommercialPromotion | null;
	/** Server-side only: the provider-state fingerprint before promotion state is folded in. */
	providerStateFingerprint?: string;
}
