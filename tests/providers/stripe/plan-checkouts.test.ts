import { describe, expect, it } from "bun:test";
import type { Attempt } from "../../../src/db/repository/plan-checkouts";
import {
	marker,
	matchesSubscription,
	receipt,
	verifiedStart,
} from "../../../src/providers/stripe/plan-checkouts";

const checkout: Attempt = {
	id: "11111111-2222-4333-8444-555555555555",
	account: "example",
	actor: "buyer",
	status: "open",
	plan_version_id: "2",
	provider_account_id: "acct_example",
	stripe_customer: "cus_example",
	session_id: "cs_example",
	subscription_id: "sub_example",
	invoice_id: "in_example",
	reason: null,
	created_at: "2027-01-01T00:00:00Z",
	expires_at: "2027-01-01T00:31:00Z",
	customer_id: "local",
	request_hash: "a".repeat(64),
	terms: {
		planKey: "team",
		version: 2,
		currency: "USD",
		trialDays: null,
		card: true,
		trialEnd: "cancel",
		success: "https://billing.example.test/success",
		cancel: "https://billing.example.test/cancel",
		tax: false,
		lines: [
			{
				price: "price_team",
				product: "prod_team",
				store: "1",
				component: "2",
				quantity: 1,
				amount: 1500,
				interval: "month",
				count: 1,
			},
		],
	},
};
const metadata = { quotumPlanCheckoutId: checkout.id };
const price = {
	id: "price_team",
	product: { id: "prod_team" },
	currency: "usd",
	unit_amount: 1500,
};
const item = { quantity: 1, price };
const session = {
	status: "complete",
	payment_status: "paid",
	invoice: checkout.invoice_id,
	subscription: { id: checkout.subscription_id },
};
const invoice = {
	id: checkout.invoice_id,
	customer: checkout.stripe_customer,
	currency: "usd",
	status: "paid",
	amount_remaining: 0,
	amount_due: 1500,
	billing_reason: "subscription_create",
	parent: { subscription_details: { subscription: checkout.subscription_id, metadata } },
};
const sub = {
	metadata,
	customer: checkout.stripe_customer,
	id: checkout.subscription_id,
	status: "active",
	items: { data: [item] },
	latest_invoice: invoice,
};

describe("Stripe plan checkout evidence", () => {
	it("returns a redirect only to the opening actor for a currently open receipt", () => {
		const link = "https://checkout.stripe.test/example";
		expect(receipt(checkout, "buyer", link)).toMatchObject({ canResume: true, url: link });
		expect(receipt(checkout, "buyer", "javascript:alert()").url).toBeNull();
		expect(receipt(checkout, "other", link)).toMatchObject({ canResume: false, url: null });
		expect(receipt({ ...checkout, status: "requires_review" }, "buyer", link).url).toBeNull();
		expect(JSON.stringify(receipt(checkout))).not.toMatch(
			/buyer|prod_team|price_team|cus_example|cs_example|sub_example|in_example/,
		);
	});
	it("finds the subscription marker on both invoice layouts and rejects malformed markers", () => {
		expect(marker(invoice)).toBe(checkout.id);
		expect(marker({ subscription_details: { metadata } })).toBe(checkout.id);
		expect(marker({ metadata: { quotumPlanCheckoutId: "wrong" } })).toBeUndefined();
		expect(marker(null)).toBeUndefined();
	});
	it("requires the whole set of matching subscription items", () => {
		expect(matchesSubscription(checkout, sub)).toBe(true);
		for (const change of [
			{ metadata: {} },
			{ customer: "cus_other" },
			{ items: { data: [item], has_more: true } },
			{ items: { data: [item, item] } },
			{ items: { data: [{ ...item, quantity: 2 }] } },
			...[
				{ currency: "eur" },
				{ unit_amount: 1501 },
				{ id: "price_other" },
				{ product: "prod_other" },
			].map((diff) => ({ items: { data: [{ ...item, price: { ...price, ...diff } }] } })),
		])
			expect(matchesSubscription(checkout, { ...sub, ...change })).toBe(false);
	});
	it("uses each provider item only once when reserved lines have identical attributes", () => {
		const repeated = {
			...checkout,
			terms: { ...checkout.terms, lines: [...checkout.terms.lines, ...checkout.terms.lines] },
		};
		const matches = (second: typeof item) =>
			matchesSubscription(repeated, { ...sub, items: { data: [item, second] } });
		expect(matches({ ...item })).toBe(true);
		expect(matches({ ...item, quantity: 2 })).toBe(false);
	});
	it("rejects a later invoice, other subscription, residual debt or unconfirmed payment", () => {
		expect(verifiedStart(checkout, session, sub)).toBe(true);
		for (const diff of [
			{ billing_reason: "subscription_cycle" },
			{ status: "open" },
			{ amount_remaining: 1 },
			{ id: "in_other" },
			{ parent: { subscription_details: { subscription: "sub_other" } } },
			{ currency: "eur" },
			{ customer: "cus_other" },
		])
			expect(
				verifiedStart(checkout, session, { ...sub, latest_invoice: { ...invoice, ...diff } }),
			).toBe(false);
		for (const diff of [
			{ status: "open" },
			{ subscription: "sub_other" },
			{ payment_status: "unpaid" },
			{ payment_status: "no_payment_required" },
		])
			expect(verifiedStart(checkout, { ...session, ...diff }, sub)).toBe(false);
	});
	it("accepts a zero-due paid trial only for its reserved length", () => {
		const trial = { ...checkout, terms: { ...checkout.terms, trialDays: 7, card: false } };
		const free = { ...session, payment_status: "no_payment_required" };
		const trialing = {
			...sub,
			status: "trialing",
			trial_start: 100,
			trial_end: 604900,
			latest_invoice: { ...invoice, amount_due: 0 },
		};
		expect(verifiedStart(trial, free, trialing)).toBe(true);
		expect(verifiedStart(trial, free, { ...trialing, trial_end: 604899 })).toBe(false);
		expect(verifiedStart(trial, free, { ...trialing, status: "paused" })).toBe(false);
		expect(verifiedStart(checkout, free, trialing)).toBe(false);
	});
});
