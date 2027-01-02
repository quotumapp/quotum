import { describe, expect, it } from "bun:test";
import { describePlan, displayQuote } from "../../src/billing/customer-plans";
import type { PlanSnapshot } from "../../src/db/repository/customer-plans";

function snapshotFixture(): PlanSnapshot {
	const basePrice = {
		component_kind: "base" as const,
		feature_key: null,
		minimum_quantity: 1,
		maximum_quantity: 1,
		external_price_id: "price_basic",
		external_product_id: "prod_basic",
		store_id: "1",
		component_id: "10",
		currency: "USD",
		amount: 1000,
		interval: "month",
		count: 1,
		model: "flat" as const,
	};
	return {
		current: {
			sourceKey: "pro",
			sourceVersion: 1,
			identity: "acct_1",
			permission: "1",
			eligible: true,
			id: "sub-id",
			external: "sub_1",
			customer: "cus_1",
			provider: "stripe",
			version: "2",
			privatePlan: false,
			updated: "2027-01-01T00:00:00Z",
			rank: 20,
			state: "active",
			cancelling: false,
			renewal: null,
			pending: null,
			pendingAt: null,
		},
		items: [
			{
				price: "price_pro",
				amount: 2000,
				currency: "USD",
				interval: "month",
				count: 1,
				model: "flat",
				component_kind: "base",
				feature_key: null,
				provider_subscription_item_id: "si_1",
				quantity: 1,
			},
		],
		subscriptions: [
			{
				sourceKey: "pro",
				sourceVersion: 1,
				identity: "acct_1",
				permission: "1",
				eligible: true,
				id: "sub-id",
				external: "sub_1",
				customer: "cus_1",
				provider: "stripe",
				version: "2",
				privatePlan: false,
				updated: "2027-01-01T00:00:00Z",
				rank: 20,
				state: "active",
				cancelling: false,
				renewal: null,
				pending: null,
				pendingAt: null,
			},
		],
		grant: null,
		protectedGrant: false,
		controlled: false,
		scheduled: new Map(),
		pendingCheckout: false,
		pendingChange: false,
		includePrivate: false,
		selected: "USD",
		plans: [
			{
				key: "basic",
				name: "Basic",
				id: "1",
				version: 1,
				rank: 10,
				days: null,
				card: true,
				trialEnd: "cancel",
				enabled: false,
				eligible: true,
				permission: null,
				changePermission: null,
				upgrade: "always_invoice",
				downgrade: "none",
				used: false,
				scopeConflict: false,
				prices: [basePrice],
			},
		],
	};
}

describe("customer plans helpers", () => {
	it("reports period_missing in both reason and changeBlockedReason when downgrade lacks renewal", () => {
		const state = snapshotFixture();
		const target = state.plans[0];
		if (!target) throw new Error("Missing plan fixture");
		const offer = describePlan(state, target, true);
		expect(offer.action).toBe("none");
		expect(offer.reason).toBe("period_missing");
		expect(offer.changeEligible).toBe(false);
		expect(offer.changeBlockedReason).toBe("period_missing");
	});

	it("reports no_charge for an immediate change with prorationBehavior none", () => {
		const state = snapshotFixture();
		if (state.current) state.current.renewal = "2027-02-01T00:00:00Z";
		const target = state.plans[0];
		if (!target) throw new Error("Missing plan fixture");
		const offer = describePlan(state, target, true);
		const quoted = displayQuote(offer, {
			preview: {
				action: "subscription_change",
				effectiveMode: "immediate",
				effectiveAt: "2027-01-01T00:00:00Z",
				prorationBehavior: "none",
				estimatedTotalMinor: 0,
				nextCycle: { totalMinor: 1000, interval: "month", intervalCount: 1 },
			} as never,
			estimate: { prorationMinor: 0, dueNowMinor: 0 },
		});
		expect(quoted).toMatchObject({
			amountStatus: "no_charge",
			prorationMinor: 0,
			dueNowMinor: 0,
		});
	});
});
