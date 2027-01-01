import { describe, expect, it } from "bun:test";
import type Stripe from "stripe";
import { estimatePlanChange } from "../../../src/providers/stripe/plan-estimate";

const input = {
	customer: "cus_a",
	intent: {
		kind: "subscription_change" as const,
		externalSubscriptionId: "sub_a",
		targetPlanKey: "team",
		quantities: {},
	},
};
const at = 1900000000;
const preview = {
	effectiveMode: "immediate" as const,
	effectiveAt: new Date(at * 1000).toISOString(),
	currency: "USD",
	prorationBehavior: "always_invoice" as const,
};
const line = {
	period: { start: at },
	amount: -600,
	parent: { subscription_item_details: { proration: true, subscription: "sub_a" } },
};
const invoice = {
	customer: "cus_a",
	currency: "usd",
	amount_due: 0,
	collection_method: "charge_automatically",
	due_date: null as number | null,
	starting_balance: 0,
	automatic_tax: { enabled: false },
	lines: { has_more: false, data: [line] },
};
const items = [{ id: "si_1", price: "price_1", quantity: 1 }];
function quote(overrides: Partial<typeof invoice> = {}) {
	return estimatePlanChange(
		async () => ({ ...invoice, ...overrides }) as unknown as Stripe.Invoice,
		input,
		preview,
		items,
	);
}
describe("upgrade estimates", () => {
	it("distinguishes credits from cash due today and filters unrelated lines", async () => {
		expect(await quote()).toEqual({ prorationMinor: -600, dueNowMinor: 0 });
		expect(
			await quote({
				amount_due: 10000,
				lines: {
					has_more: false,
					data: [line, { ...line, amount: 10600, period: { start: at + 86400 } }],
				},
			}),
		).toEqual({ prorationMinor: -600, dueNowMinor: null });
	});
	it("keeps the signed adjustment separate from payment terms and prior debt", async () => {
		const change = {
			amount_due: 500,
			lines: { has_more: false, data: [{ ...line, amount: 500 }] },
		};
		for (const extra of [
			{ collection_method: "send_invoice", due_date: at + 30 * 86400 },
			{ collection_method: "send_invoice" },
			{ starting_balance: 1200, amount_due: 1700 },
		])
			expect(await quote({ ...change, ...extra })).toEqual({
				prorationMinor: 500,
				dueNowMinor: null,
			});
		expect(await quote({ ...change, starting_balance: -500, amount_due: 0 })).toEqual({
			prorationMinor: 500,
			dueNowMinor: 0,
		});
	});
	it("does not present a deferred invoice as an immediate charge", async () => {
		const result = await estimatePlanChange(
			async (params) => {
				expect(params.subscription_details).toEqual({
					items,
					proration_behavior: "create_prorations",
					proration_date: at,
				});
				return { ...invoice, amount_due: 4900 } as unknown as Stripe.Invoice;
			},
			input,
			{ ...preview, prorationBehavior: "create_prorations" },
			items,
		);
		expect(result).toEqual({ prorationMinor: -600, dueNowMinor: null });
	});
	it("requires complete, attributable lines and matching scope, tax and currency", async () => {
		expect(await quote({ customer: "cus_b" })).toBeNull();
		expect(await quote({ currency: "gbp" })).toBeNull();
		expect(await quote({ automatic_tax: { enabled: true } })).toBeNull();
		expect(await quote({ lines: { ...invoice.lines, has_more: true } })).toBeNull();
		expect(await quote({ lines: { has_more: false, data: [] } })).toBeNull();
		expect(
			await quote({ lines: { has_more: false, data: [{ ...line, amount: 2 ** 54 }] } }),
		).toBeNull();
	});
	it("skips createPreview and returns zero when prorations are disabled", async () => {
		const calls: Stripe.InvoiceCreatePreviewParams[] = [];
		const result = await estimatePlanChange(
			async (params) => {
				calls.push(params);
				return { ...invoice, lines: { has_more: false, data: [] } } as unknown as Stripe.Invoice;
			},
			input,
			{ ...preview, prorationBehavior: "none" },
			items,
		);
		expect(calls).toEqual([]);
		expect(result).toEqual({ prorationMinor: 0, dueNowMinor: 0 });
	});
	it("sums more than ten proration lines when pagination has already completed", async () => {
		const lines = Array.from({ length: 12 }, (_, idx) => ({
			...line,
			amount: idx % 2 === 0 ? -100 : 250,
		}));
		const result = await quote({
			amount_due: 900,
			lines: { has_more: false, data: lines },
		});
		expect(result).toEqual({ prorationMinor: 900, dueNowMinor: 900 });
	});
});
