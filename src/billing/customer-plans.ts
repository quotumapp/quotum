import type { PlanSnapshot } from "../db/repository/customer-plans";
import { canonicalJson } from "../shared/canonical-json";
import type { CommercialActionIntent, CommercialPreviewDraft } from "./commercial";
import { sha256Hex } from "./decimal";
import { BillingError, InvalidRequestError } from "./errors";
import { classifySubscriptionChange, defaultChangeTiming } from "./pricing";
import type { SubscriptionChangeOperation } from "./recurring";
import { subscriptionItemChanges } from "./recurring";

type Plan = PlanSnapshot["plans"][number];
export type PlanQuoteRequest = {
	billingAccountId: string;
	intent: Extract<CommercialActionIntent, { kind: "checkout_plan" | "subscription_change" }>;
	customer: string | null;
	items: SubscriptionChangeOperation["items"];
	targetVersion: string;
	sourceVersion: string | null;
};
export type PlanAmounts = { prorationMinor: number | null; dueNowMinor: number | null };
export type PlanQuote = {
	preview: CommercialPreviewDraft["preview"];
	estimate: PlanAmounts | null;
};

function hasPrices(plan: Plan) {
	return (
		plan.prices.some((p) => p.component_kind !== "metered_overage") &&
		plan.prices.every(
			(p) =>
				p.external_price_id &&
				p.currency === plan.prices[0]?.currency &&
				Number.isSafeInteger(p.amount),
		)
	);
}
function blocked(state: PlanSnapshot, plan: Plan, connected: boolean) {
	const sub = state.current;
	if (state.subscriptions.length > 1) return "multiple_subscriptions";
	if (sub && (sub.provider !== "stripe" || sub.rank === null || !sub.version))
		return "externally_managed";
	if (sub?.privatePlan && !state.includePrivate) return "subscription_unavailable";
	if (sub?.pending) return "pending_change";
	if (state.controlled) return "schedule_managed";
	if (sub && (sub.cancelling || sub.state !== "active")) return "subscription_unavailable";
	if (plan.scopeConflict) return "meter_limit_conflict";
	if (!connected) return "provider_unavailable";
	if (!hasPrices(plan)) return state.selected ? "currency_unavailable" : "price_unavailable";
	return null;
}

function changeOffer(state: PlanSnapshot, plan: Plan, action: string, reason: string | null) {
	const sub = state.current;
	const seats = Object.fromEntries(
		state.items.flatMap((i) =>
			i.component_kind === "licensed" && i.feature_key
				? [[i.feature_key, i.quantity] as const]
				: [],
		),
	);
	const denied = (reason: string) => ({
		changeEligible: false,
		changeBlockedReason: reason,
		changeQuantities: {} as Record<string, number>,
	});
	if (!sub || reason || !["upgrade", "downgrade"].includes(action))
		return denied(reason ?? "not_a_change");
	if (!sub.permission || !plan.changePermission) return denied("changes_disabled");
	if (state.pendingChange || state.pendingCheckout) return denied("pending_change");
	if (
		!sub.eligible ||
		!sub.customer ||
		!sub.renewal ||
		state.protectedGrant ||
		!plan.eligible ||
		plan.prices.length > 20 ||
		(action === "upgrade" ? plan.upgrade !== "always_invoice" : plan.downgrade !== "none")
	)
		return denied("unsupported_terms");
	const prices = plan.prices;
	if (
		!prices.some((p) => p.amount > 0) ||
		!state.items.some((i) => i.amount > 0) ||
		prices.length !== state.items.length
	)
		return denied("incompatible_prices");
	for (const p of prices) {
		const i = state.items.find(
			(i) => i.component_kind === p.component_kind && i.feature_key === p.feature_key,
		);
		if (
			!i?.price ||
			!p.store_id ||
			!p.external_product_id ||
			i.model !== "flat" ||
			p.model !== "flat" ||
			i.currency.toUpperCase() !== p.currency.toUpperCase() ||
			i.interval !== p.interval ||
			i.count !== p.count ||
			p.interval !== prices[0]?.interval ||
			p.count !== prices[0]?.count
		)
			return denied("incompatible_prices");
		if (
			i.quantity < p.minimum_quantity ||
			(p.maximum_quantity !== null && i.quantity > p.maximum_quantity) ||
			(p.component_kind === "base" && i.quantity !== 1)
		)
			return denied("incompatible_quantities");
	}
	return { changeEligible: true, changeBlockedReason: null, changeQuantities: seats };
}
export function describePlan(state: PlanSnapshot, plan: Plan, connected: boolean) {
	const sub = state.current;
	const current =
		state.subscriptions.some((s) => s.version === plan.id) || (!sub && state.grant === plan.id);
	const scheduledAt = state.scheduled.get(plan.id) ?? null;
	const reason = blocked(state, plan, connected);
	const action =
		current || scheduledAt || reason
			? "none"
			: sub?.version && sub.rank !== null
				? classifySubscriptionChange({
						fromPlanVersionId: sub.version,
						toPlanVersionId: plan.id,
						fromTierRank: sub.rank,
						toTierRank: plan.rank,
						quantitiesChanged: false,
					})
				: "activate";
	const mode =
		action === "none" ? null : action === "activate" ? "immediate" : defaultChangeTiming(action);
	const missingDate = mode === "period_end" && !sub?.renewal;
	const effectiveAction = missingDate ? "none" : action;
	const effectiveReason = missingDate ? "period_missing" : reason;
	const priced = hasPrices(plan);
	return {
		...changeOffer(state, plan, effectiveAction, effectiveReason),
		checkoutEligible: !!(
			!state.pendingChange &&
			effectiveAction === "activate" &&
			plan.enabled &&
			plan.eligible &&
			!state.pendingCheckout &&
			!state.protectedGrant &&
			plan.prices.length <= 20 &&
			plan.prices.some((p) => p.amount > 0) &&
			plan.prices.every(
				(p) =>
					p.model === "flat" &&
					p.component_kind !== "metered_overage" &&
					p.interval === plan.prices[0]?.interval &&
					p.count === plan.prices[0]?.count,
			)
		),
		trialEndBehavior: plan.trialEnd,
		planKey: plan.key,
		name: plan.name,
		version: plan.version,
		current,
		scheduledAt,
		action: effectiveAction,
		reason: effectiveReason,
		effectiveMode: missingDate ? null : mode,
		trialAvailable: effectiveAction === "activate" && !!plan.days && !plan.used,
		trialDays: plan.days,
		trialRequiresPaymentMethod: plan.card,
		currency: priced ? (plan.prices[0]?.currency.toUpperCase() ?? null) : null,
		prices: priced
			? plan.prices
					.filter((p) => p.component_kind !== "metered_overage")
					.map((p) => ({
						kind: p.component_kind,
						featureKey: p.feature_key,
						minimumQuantity: p.minimum_quantity,
						maximumQuantity: p.maximum_quantity,
						unitAmountMinor: p.model === "flat" ? p.amount : null,
						pricingModel: p.model,
						interval: p.interval,
						intervalCount: p.count,
					}))
			: [],
		metered: plan.prices.some((p) => p.component_kind === "metered_overage"),
	};
}
export function quoteRequest(
	state: PlanSnapshot,
	account: string,
	input: {
		planKey: string;
		version: number;
		quantities?: Record<string, number>;
		currency?: string;
	},
) {
	const plan = state.plans.find((p) => p.key === input.planKey);
	if (!plan) throw new BillingError("Plan not found", "BILLING_PLAN_NOT_FOUND", 404);
	const offer = describePlan(state, plan, true);
	if (plan.version !== input.version || offer.action === "none")
		throw new BillingError("Refresh the available plans", "PLAN_NOT_AVAILABLE", 409);
	const quantities = input.quantities ?? {};
	const licensed = offer.prices.filter((p) => p.kind === "licensed");
	if (
		Object.keys(quantities).length !== licensed.length ||
		licensed.some((l) => !l.featureKey || !Object.hasOwn(quantities, l.featureKey))
	)
		throw new InvalidRequestError("Provide the licensed quantities for this plan");
	if (offer.changeEligible && canonicalJson(quantities) !== canonicalJson(offer.changeQuantities)) {
		offer.changeEligible = false;
		offer.changeBlockedReason = "incompatible_quantities";
	}
	const current = state.current;
	const target = plan.prices.flatMap((p) =>
		p.component_kind !== "metered_overage" && p.external_price_id
			? [{ ...p, external_price_id: p.external_price_id }]
			: [],
	);
	const request: PlanQuoteRequest = {
		billingAccountId: account,
		customer: current?.customer ?? null,
		targetVersion: plan.id,
		sourceVersion: current?.version ?? null,
		items: current ? subscriptionItemChanges(state.items, target, quantities) : [],
		intent: current
			? {
					kind: "subscription_change",
					externalSubscriptionId: current.external,
					targetPlanKey: plan.key,
					quantities,
					currency: input.currency,
				}
			: { kind: "checkout_plan", planKey: plan.key, quantities, currency: input.currency },
	};
	// Include the original subscription quantities and renewal date. They affect
	// proration even if the customer requested the same target and seat count.
	const fingerprint = canonicalJson({
		plan: current
			? { ...plan, enabled: undefined, permission: undefined }
			: { ...plan, changePermission: undefined, upgrade: undefined, downgrade: undefined },
		current: current ?? null,
		items: state.items,
		selected: state.selected ?? null,
	});
	return {
		offer,
		request,
		fingerprint,
		reviewFingerprint: sha256Hex(canonicalJson({ account, fingerprint, quantities })),
	};
}
export function displayQuote(
	offer: ReturnType<typeof describePlan>,
	{ preview, estimate }: PlanQuote,
) {
	const checkout = preview.action === "checkout_plan";
	const deferred = preview.effectiveMode === "period_end";
	const noProration = preview.effectiveMode === "immediate" && preview.prorationBehavior === "none";
	const dueNowMinor = checkout
		? offer.trialAvailable
			? 0
			: preview.estimatedTotalMinor
		: deferred
			? 0
			: (estimate?.dueNowMinor ?? null);
	return {
		planKey: offer.planKey,
		version: offer.version,
		action: offer.action,
		currency: offer.currency,
		trialDays: offer.trialAvailable ? offer.trialDays : null,
		effectiveMode: preview.effectiveMode,
		effectiveAt: preview.effectiveAt,
		prorationBehavior: preview.prorationBehavior,
		prorationMinor: estimate?.prorationMinor ?? null,
		dueNowMinor,
		amountStatus:
			dueNowMinor === null
				? "unavailable"
				: deferred || offer.trialAvailable || noProration
					? "no_charge"
					: "estimate",
		recurringMinor: preview.nextCycle?.totalMinor ?? null,
		interval: preview.nextCycle?.interval ?? null,
		intervalCount: preview.nextCycle?.intervalCount ?? null,
	};
}
