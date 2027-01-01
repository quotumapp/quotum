import { describe, expect, it } from "bun:test";
import type Stripe from "stripe";
import type { Change } from "../../../src/db/repository/plan-changes";
import {
	changeReceipt,
	matches,
	planChange,
	renewalAmountMatches,
	safeInvoiceUrl,
} from "../../../src/providers/stripe/plan-changes";

const change: Change = {
	id: "11111111-2222-4333-8444-555555555555",
	account: "example",
	actor: "buyer",
	customer_id: "cust_1",
	subscription_id: "sub_local_1",
	status: "requires_review",
	expires_at: "2027-01-01T00:15:00Z",
	confirm_key: "confirm-1",
	undo_key: null,
	undo_actor: null,
	invoice_id: null,
	schedule_id: "sched_1",
	reason: "schedule_unverified",
	revision: 2,
	dispatched_at: "2027-01-01T00:00:00Z",
	terms: {
		input: { planKey: "starter", version: 2, quantities: {} },
		fingerprint: "a".repeat(64),
		source: "1",
		target: "2",
		external: "sub_stripe_1",
		subscription: "sub_local_1",
		customer: "cus_1",
		identity: "acct_1",
		previousInvoice: "in_prev",
		sourceKey: "pro",
		sourceVersion: 1,
		action: "downgrade",
		currency: "USD",
		renewal: 1800000000,
		at: 1799900000,
		dueNowMinor: 0,
		prorationMinor: 0,
		recurringMinor: 2550,
		lines: [
			{
				price: "price_starter",
				product: "prod_starter",
				store: "1",
				component: "1",
				quantity: 1,
				amount: 2550,
				interval: "month",
				count: 1,
			},
		],
		original: [{ price: "price_pro", quantity: 1, id: "si_1" }],
		scheduleHash: "b".repeat(64),
	},
};

describe("Stripe plan change helpers", () => {
	it("uses multiset consumption when matching duplicate price+quantity lines", () => {
		const line = { price: "price_dup", quantity: 2 };
		expect(
			matches(
				[
					{ price: "price_dup", quantity: 2 },
					{ price: { id: "price_dup" }, quantity: 2 },
				],
				[line, line],
			),
		).toBe(true);
		expect(
			matches(
				[
					{ price: "price_dup", quantity: 2 },
					{ price: "price_dup", quantity: 3 },
				],
				[line, line],
			),
		).toBe(false);
	});

	it("validates downgrade renewal amounts with customer credit or debit balances", () => {
		const inv = (fields: Partial<Stripe.Invoice>) => fields as Stripe.Invoice;
		expect(renewalAmountMatches(inv({ subtotal: 2550, total: 2550, amount_due: 1550 }), 2550)).toBe(
			true,
		);
		expect(renewalAmountMatches(inv({ subtotal: 2550, total: 2550, amount_due: 0 }), 2550)).toBe(
			true,
		);
		expect(renewalAmountMatches(inv({ subtotal: 2550, total: 2550, amount_due: 3000 }), 2550)).toBe(
			true,
		);
		expect(renewalAmountMatches(inv({ subtotal: 2400, total: 2400, amount_due: 2400 }), 2550)).toBe(
			false,
		);
		expect(renewalAmountMatches(inv({ amount_due: 2550 }), 2550)).toBe(true);
		expect(renewalAmountMatches(inv({ amount_due: 2400 }), 2550)).toBe(false);
	});

	it("validates invoice.stripe.com strictly without userinfo or control chars", () => {
		expect(safeInvoiceUrl("https://invoice.stripe.com/i/acct_1/test")).toBe(
			"https://invoice.stripe.com/i/acct_1/test",
		);
		expect(safeInvoiceUrl("https://user:pass@invoice.stripe.com/i/pay")).toBeNull();
		expect(safeInvoiceUrl("https://invoice.stripe.com.evil.test/i/pay")).toBeNull();
		expect(safeInvoiceUrl("https://invoice.stripe.com/i/\npay")).toBeNull();
		expect(
			changeReceipt(
				{ ...change, status: "payment_required" },
				"buyer",
				"https://user@invoice.stripe.com/i/pay",
			).url,
		).toBeNull();
	});

	it("guards operator dismiss against active pending updates, schedules, and applied upgrades", async () => {
		let current: Change = { ...change };
		let dismissedSteps = 0;
		let clearedSchedules = 0;
		let liveSub: Record<string, unknown> = {
			id: "sub_stripe_1",
			status: "active",
			items: { data: [{ price: "price_pro", quantity: 1 }] },
		};
		let scheduleStatus = "released";
		const store = {
			get: async () => current,
			audit: async () => {},
			clearSchedule: async (_row: Change, providerScheduleId: string) => {
				expect(providerScheduleId).toBe("sub_sched_1");
				clearedSchedules += 1;
			},
			update: async (_row: Change, status: Change["status"], reason?: string | null) => {
				current = { ...current, status, reason: reason ?? null };
				return current;
			},
		};
		const ctx = {
			d: {
				config: { accountIdentity: "acct_1" },
				client: {
					retrieveSubscription: async () => liveSub,
					schedules: {
						retrieve: async () => ({
							status: scheduleStatus,
							metadata: { quotum_schedule: "sched_1" },
						}),
					},
				},
				repository: {
					readStripeClock: async () => new Date(),
					schedules: {
						detail: async () => ({ providerScheduleId: "sub_sched_1" }),
						dismissStep: async () => {
							dismissedSteps += 1;
						},
					},
				},
			},
			store,
			draft: async () => {
				throw new Error("unused");
			},
			items: () => [],
			apply: async () => {},
		} as never;
		const cmd = { kind: "dismiss" as const, id: change.id, account: change.account, actor: "op" };

		current = { ...change, status: "processing" };
		await expect(planChange(ctx, cmd)).rejects.toMatchObject({
			code: "PLAN_CHANGE_NOT_REVIEWABLE",
			status: 409,
		});

		current = { ...change, status: "requires_review" };
		liveSub = {
			...liveSub,
			pending_update: { metadata: { quotum_plan_change: change.id } },
		};
		await expect(planChange(ctx, cmd)).rejects.toMatchObject({
			code: "PLAN_CHANGE_ACTIVE_IN_PROVIDER",
			status: 409,
		});

		liveSub = {
			id: "sub_stripe_1",
			status: "active",
			items: { data: [{ price: "price_pro", quantity: 1 }] },
		};
		scheduleStatus = "active";
		await expect(planChange(ctx, cmd)).rejects.toMatchObject({
			code: "PLAN_CHANGE_ACTIVE_IN_PROVIDER",
			status: 409,
		});

		scheduleStatus = "released";
		current = {
			...change,
			status: "requires_review",
			terms: { ...change.terms, action: "upgrade" },
			schedule_id: null,
		};
		liveSub = {
			id: "sub_stripe_1",
			status: "active",
			items: { data: [{ price: "price_starter", quantity: 1 }] },
		};
		await expect(planChange(ctx, cmd)).rejects.toMatchObject({
			code: "PLAN_CHANGE_ACTIVE_IN_PROVIDER",
			status: 409,
		});

		current = { ...change, status: "requires_review" };
		liveSub = {
			id: "sub_stripe_1",
			status: "active",
			items: { data: [{ price: "price_pro", quantity: 1 }] },
		};
		expect(await planChange(ctx, cmd)).toMatchObject({ status: "failed" });
		expect(dismissedSteps).toBe(1);
		expect(clearedSchedules).toBe(1);
		expect(await planChange(ctx, cmd)).toMatchObject({ status: "failed" });
		expect(dismissedSteps).toBe(1);
		expect(clearedSchedules).toBe(1);
	});
});
