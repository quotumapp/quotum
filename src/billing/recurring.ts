import type { BillingCadenceUnit } from "../shared/cadence";
import type { CommercialCarryOver } from "./commercial";
import { InvalidRequestError } from "./errors";
import type { StripeProrationBehavior } from "./pricing";
import type { BillingProvider, SubscriptionStatus } from "./types";

export interface SubscriptionChangeInput {
	currency?: string;
	billingAccountId: string;
	externalSubscriptionId: string;
	targetPlanKey: string;
	quantities: Record<string, number>;
	effectiveMode?: "immediate" | "period_end";
	prorationBehavior?: StripeProrationBehavior;
	idempotencyKey: string;
	expectedStateFingerprint?: string;
	/** Features an immediate change carries into the new version; applied at the switch. */
	carryOver?: Required<CommercialCarryOver>;
	/** A validated discount to reserve with the change and apply to the Stripe subscription. */
	promotion?: {
		promotionCodeId: string;
		idempotencyKey: string;
		effectSnapshot: Record<string, unknown>;
		stripeCouponId: string;
	};
}

export interface SubscriptionChangePreview {
	stateFingerprint: string;
	changeKind: "upgrade" | "downgrade" | "quantity";
	effectiveMode: "immediate" | "period_end";
	effectiveAt: string;
	prorationBehavior: StripeProrationBehavior;
	fromPlanVersionId: string;
	toPlanVersionId: string;
	lineItems: Array<{
		key: string;
		label: string;
		quantity: number;
		unitAmountMinor: number;
		currency: string;
		interval: BillingCadenceUnit;
		intervalCount: number;
		pricingModel: "flat" | "graduated" | "volume";
	}>;
}

/** What Quotum knows locally before it asks Stripe to end or keep a subscription. */
export interface SubscriptionCancellationContext {
	customerId: string;
	externalSubscriptionId: string;
	status: SubscriptionStatus;
	planKind: "base" | "addon";
	planVersionId: string | null;
	cancelAtPeriodEnd: boolean;
	currentPeriodEnd: string | null;
	/** A queued change for this subscription; a cancel supersedes a pending one. */
	pendingChange: { id: string; status: "pending" | "processing" } | null;
	/** Live add-on subscriptions on the same account, which a base plan cannot be cancelled over. */
	activeAddOnSubscriptionIds: string[];
	/** When the open postpaid usage window closes, which a cancellation never brings forward. */
	postpaidUsageSettlesAt: string | null;
	stateFingerprint: string;
}

export interface SubscriptionChangeOperation {
	changeId: string;
	projectInstanceId: string;
	projectKey: string;
	provider: BillingProvider;
	providerAccountId: string | null;
	status: "pending" | "processing" | "applied" | "failed" | "cancelled";
	/** Local status of the subscription the change targets; an ended one can no longer be changed. */
	subscriptionStatus: SubscriptionStatus;
	/**
	 * Whether the subscription holds neither the version the change was staged from nor its target:
	 * the provider moved it elsewhere, so applying the change would undo the customer's choice.
	 */
	sourceSuperseded: boolean;
	changeKind: "upgrade" | "downgrade" | "quantity";
	effectiveMode: "immediate" | "period_end";
	effectiveAt: string;
	prorationBehavior: StripeProrationBehavior;
	externalSubscriptionId: string;
	targetPlanVersionId: string;
	/** Stripe coupon reserved with this change, added to the subscription's existing discounts. */
	discountCouponId: string | null;
	promotionRedemption: { id: string; status: "reserved" | "applied" } | null;
	items: Array<{
		providerSubscriptionItemId?: string;
		externalPriceId?: string;
		quantity?: number;
		deleted?: true;
	}>;
}

export interface UsageInvoiceJob {
	pricedLines?: import("./dimensional-overage").RatedLine[];
	invoiceTerms?: import("./invoicing").InvoiceTerms;
	threshold?: boolean;
	jobKind: "period" | "adjustment";
	jobId: string;
	periodId: string;
	adjustmentId: string | null;
	projectInstanceId: string;
	projectKey: string;
	provider: BillingProvider;
	providerAccountId: string | null;
	billingAccountId: string;
	externalCustomerId: string;
	externalSubscriptionId: string;
	/** Local status of the subscription the window belongs to, read when the job was claimed. */
	subscriptionStatus: SubscriptionStatus;
	externalProductId: string;
	featureKey: string;
	periodStartAt: string;
	periodEndAt: string;
	usageQuantity: string;
	adjustmentQuantity: string | null;
	includedQuantity: string;
	billableQuantity: string;
	amountMinor: number;
	currency: string;
	/** The provider invoice confirmed before any line, finalization or payment step. */
	externalInvoiceId?: string | null;
	/** When the first provider attempt for this job started, deciding a key replay from lookup. */
	attemptedAt?: string | null;
}

/** Stripe keeps idempotency keys for 24 hours; past half of that the invoice is looked up instead. */
export const USAGE_INVOICE_RESEND_WINDOW_MS = 12 * 60 * 60 * 1000;
/** How long Stripe retains an idempotency key for an invoice it may already have created. */
export const USAGE_INVOICE_IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Persisted right after invoice creation; a failed checkpoint aborts before further provider steps. */
export type UsageInvoiceCheckpoint = (checkpoint: { invoiceId: string }) => Promise<void>;

/** The recurring billing jobs an operator can put back in the queue once they are parked. */
export const recurringJobKinds = [
	"subscription-change",
	"usage-invoice-period",
	"usage-invoice-adjustment",
] as const;
export type RecurringJobKind = (typeof recurringJobKinds)[number];

export interface RecurringBillingRunResult {
	materializedUsagePeriods: number;
	subscriptionChangesApplied: number;
	/** Changes ended without being applied because their subscription can no longer change. */
	subscriptionChangesCancelled: number;
	usageInvoicesCreated: number;
	usageAdjustmentsCreated: number;
	failed: number;
}

// Both the invoice estimate and the queued change must replace and delete the same Stripe items.
export function subscriptionItemChanges(
	current: readonly {
		component_kind: string;
		feature_key: string | null;
		provider_subscription_item_id: string;
	}[],
	target: readonly {
		component_kind: string;
		feature_key: string | null;
		minimum_quantity: number;
		maximum_quantity: number | null;
		external_price_id: string;
	}[],
	quantities: Record<string, number>,
) {
	const usedProviderItems = new Set<string>();
	const items: SubscriptionChangeOperation["items"] = target.map((targetItem) => {
		const slot = current.find(
			(item) =>
				item.component_kind === targetItem.component_kind &&
				item.feature_key === targetItem.feature_key,
		);
		if (slot !== undefined) usedProviderItems.add(slot.provider_subscription_item_id);
		const quantity =
			targetItem.component_kind === "base"
				? 1
				: targetItem.feature_key === null
					? undefined
					: quantities[targetItem.feature_key];
		if (
			quantity === undefined ||
			quantity < targetItem.minimum_quantity ||
			(targetItem.maximum_quantity !== null && quantity > targetItem.maximum_quantity)
		) {
			throw new InvalidRequestError(
				`Explicit licensed quantity is missing or outside range for ${targetItem.feature_key ?? "base"}`,
			);
		}
		return {
			providerSubscriptionItemId: slot?.provider_subscription_item_id,
			externalPriceId: targetItem.external_price_id,
			quantity,
		};
	});
	for (const item of current) {
		if (!usedProviderItems.has(item.provider_subscription_item_id)) {
			items.push({ providerSubscriptionItemId: item.provider_subscription_item_id, deleted: true });
		}
	}
	return items;
}
