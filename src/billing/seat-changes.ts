import type { PlanSnapshot } from "../db/repository/customer-plans";
import { canonicalJson } from "../shared/canonical-json";
import type { PlanQuoteRequest } from "./customer-plans";
import { sha256Hex } from "./decimal";
import { BillingError } from "./errors";

export type SeatInput = { featureKey: string; quantity: number };
export function seatsUnavailable(): never {
	throw new BillingError("Refresh licensed seat quantities", "SEAT_CHANGE_UNAVAILABLE", 409);
}

// Only the version already on the subscription can be changed. A newer catalog
// version or an unrelated plan-switch permission must not select new prices.
export function seatOptions(s: PlanSnapshot) {
	const sub = s.current,
		plan = s.plans[0];
	if (
		!sub ||
		!plan ||
		sub.version !== plan.id ||
		!plan.seatPermission ||
		sub.provider !== "stripe" ||
		!sub.eligible ||
		!sub.customer ||
		!sub.renewal ||
		!plan.eligible ||
		!plan.assigned ||
		sub.cancelling ||
		sub.state !== "active" ||
		s.protectedGrant ||
		s.subscriptions.length !== 1 ||
		plan.scopeConflict ||
		plan.prices.length !== s.items.length ||
		plan.prices.length > 20 ||
		new Set(plan.prices.map((p) => p.external_price_id)).size !== plan.prices.length
	)
		return [];
	const prices = plan.prices;
	const blockedReason =
		s.pendingCheckout || s.pendingChange || s.controlled || sub.pending ? "pending_change" : null;
	const list = [];
	for (const p of prices) {
		const item = s.items.find(
			(i) => i.component_kind === p.component_kind && i.feature_key === p.feature_key,
		);
		if (
			!item ||
			p.model !== "flat" ||
			item.model !== "flat" ||
			!p.store_id ||
			!p.external_product_id ||
			!p.external_price_id ||
			p.external_price_id !== item.price ||
			!item.provider_subscription_item_id ||
			p.amount !== item.amount ||
			!Number.isSafeInteger(p.amount) ||
			p.amount < 0 ||
			item.currency.toUpperCase() !== p.currency.toUpperCase() ||
			p.currency !== prices[0]?.currency ||
			p.interval !== item.interval ||
			p.count !== item.count ||
			p.interval !== prices[0]?.interval ||
			p.count !== prices[0]?.count ||
			item.quantity < p.minimum_quantity ||
			(p.maximum_quantity !== null && item.quantity > p.maximum_quantity)
		)
			return [];
		if (p.component_kind === "base" && item.quantity === 1) continue;
		const featureKey = p.feature_key;
		if (p.component_kind !== "licensed" || !featureKey || !Object.hasOwn(plan.assigned, featureKey))
			return [];
		if (!p.amount) continue;
		const assigned = plan.assigned[featureKey] ?? 0;
		list.push({
			featureKey,
			planKey: plan.key,
			version: plan.version,
			quantity: item.quantity,
			assigned,
			minimumQuantity: Math.max(p.minimum_quantity, assigned),
			maximumQuantity: p.maximum_quantity,
			currency: p.currency.toUpperCase(),
			unitAmountMinor: p.amount,
			interval: p.interval,
			intervalCount: p.count,
			renewalAt: new Date(sub.renewal).toISOString(),
			blockedReason,
		});
	}
	return list;
}

export function seatQuote(s: PlanSnapshot, account: string, input: SeatInput) {
	const { featureKey, quantity } = input;
	const seat = seatOptions(s).find((o) => o.featureKey === featureKey);
	const sub = s.current,
		plan = s.plans[0];
	const line = s.items.find((i) => i.feature_key === featureKey && i.component_kind === "licensed");
	if (
		!sub ||
		!plan ||
		!line ||
		!seat ||
		seat.blockedReason ||
		!Number.isSafeInteger(quantity) ||
		quantity === seat.quantity ||
		quantity < seat.minimumQuantity ||
		quantity > Math.min(1_000_000, seat.maximumQuantity ?? 1_000_000)
	)
		seatsUnavailable();
	const quantities = Object.fromEntries(
		s.items.flatMap((i) =>
			i.component_kind === "licensed" && i.feature_key
				? [[i.feature_key, i.feature_key === featureKey ? quantity : i.quantity] as const]
				: [],
		),
	);
	const currency = seat.currency;
	const request: PlanQuoteRequest = {
		billingAccountId: account,
		customer: sub.customer,
		sourceVersion: plan.id,
		targetVersion: plan.id,
		items: [
			{
				providerSubscriptionItemId: line.provider_subscription_item_id,
				externalPriceId: line.price,
				quantity,
			},
		],
		intent: {
			kind: "subscription_change",
			externalSubscriptionId: sub.external,
			targetPlanKey: plan.key,
			quantities,
			currency,
		},
	};
	return {
		sub,
		plan,
		items: s.items,
		request,
		seat: {
			featureKey,
			quantity,
			previousQuantity: seat.quantity,
			assigned: seat.assigned,
			item: line.provider_subscription_item_id,
		},
		input: { planKey: plan.key, version: plan.version, currency, quantities },
		offer: {
			action: quantity > seat.quantity ? "upgrade" : "downgrade",
			currency,
			changeQuantities: quantities,
		},
		reviewFingerprint: sha256Hex(
			canonicalJson({
				account,
				seat,
				quantities,
				permission: plan.seatPermission,
				prices: plan.prices,
				items: s.items,
				subscription: sub.id,
				updated: sub.updated,
				renewal: sub.renewal,
				customer: sub.customer,
				identity: sub.identity,
			}),
		),
	};
}
