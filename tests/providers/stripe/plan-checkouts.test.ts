import { describe, expect, it } from "bun:test";
import type { Attempt } from "../../../src/db/repository/plan-checkouts";
import {
	marker,
	matchesSubscription,
	receipt,
	verifiedCredit,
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
	payment_intent_id: null,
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

		for (const invalid of [
			"https://",
			"https://user:password@checkout.stripe.test/s",
			"https://checkout.stripe.test/s\nparam",
		])
			expect(receipt(checkout, "buyer", invalid).url).toBeNull();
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

describe("Stripe self-service credit evidence", () => {
	const pack: Attempt = {
		...checkout,
		plan_version_id: null,
		subscription_id: null,
		invoice_id: null,
		terms: {
			...checkout.terms,
			purchase: {
				offer: {
					kind: "credit_pack",
					key: "team",
					name: "Team credits",
					version: 2,
					currency: "USD",
					unitAmountMinor: 1500,
					interval: null,
					intervalCount: null,
					credits: {
						featureKey: "exports",
						quantity: "10",
						expiresAfterSeconds: null,
						expiryInterval: null,
						expiryIntervalCount: 1,
					},
				},
				base: null,
				permission: "1",
			},
		},
	};
	const intent = {
		id: "pi_credits",
		latest_charge: {
			id: "ch_credits",
			customer: pack.stripe_customer,
			payment_intent: "pi_credits",
			currency: "usd",
			status: "succeeded",
			amount: 1500,
			amount_captured: 1500,
			amount_refunded: 0,
			refunded: false,
			captured: true,
			paid: true,
			disputed: false,
			receipt_url: "private",
		},
		status: "succeeded",
		customer: pack.stripe_customer,
		amount_received: 1500,
		currency: "usd",
		created: 1800000000,
		client_secret: "private",
	};
	const items = { has_more: false, data: [item] };
	const paid = {
		id: pack.session_id,
		metadata,
		client_reference_id: pack.account,
		customer: pack.stripe_customer,
		status: "complete",
		mode: "payment",
		payment_status: "paid",
		currency: "usd",
		amount_subtotal: 1500,
		amount_total: 1500,
		line_items: items,
		payment_intent: intent,
		total_details: { amount_tax: 0, amount_discount: 0, amount_shipping: null },
	};

	it("requires exactly one matched item, session and successful payment for this buyer", () => {
		const evidence = verifiedCredit(pack, paid);
		expect(evidence).toMatchObject({
			payment_intent: { id: intent.id, latest_charge: "ch_credits" },
		});
		expect(JSON.stringify(evidence)).not.toContain("private");
		expect(verifiedCredit(checkout, paid)).toBeNull();
		for (const override of [
			{ id: "cs_another" },
			{ metadata: {} },
			{ client_reference_id: "other" },
			{ customer: "cus_another" },
			{ status: "open" },
			{ mode: "subscription" },
			{ payment_status: "unpaid" },
			{ currency: "eur" },
			{ amount_subtotal: 1499 },
			{ amount_total: 1499 },
			{ amount_total: 1501 },
			{ total_details: { amount_discount: 2 } },
			{ total_details: { amount_shipping: 10 } },
			{ line_items: { ...items, has_more: true } },
			{ line_items: { ...items, data: [item, item] } },
			{ line_items: { ...items, data: [{ ...item, quantity: 2 }] } },
			...[
				{ id: "price_other" },
				{ currency: "eur" },
				{ unit_amount: 1499 },
				{ product: "prod_other" },
			].map((change) => ({
				line_items: { ...items, data: [{ ...item, price: { ...price, ...change } }] },
			})),
			...[
				{ id: null },
				{ latest_charge: null },
				{ latest_charge: "ch_credits" },
				...[
					{ id: null },
					{ payment_intent: "pi_other" },
					{ customer: "cus_other" },
					{ currency: "eur" },
					{ status: "failed" },
					{ amount: 1501 },
					{ amount_captured: 1400 },
					{ captured: false },
					{ paid: false },
					{ disputed: undefined },
					{ refunded: true },
					{ amount_refunded: 1500 },
					{ amount_refunded: -1 },
					{ amount_refunded: 1501 },
					{ amount_refunded: 0.1 },
					{ amount_refunded: null },
				].map((change) => ({ latest_charge: { ...intent.latest_charge, ...change } })),
				{ status: "processing" },
				{ currency: "eur" },
				{ created: 0 },
				{ amount_received: 1499 },
				{ customer: "cus_another" },
			].map((change) => ({ payment_intent: { ...intent, ...change } })),
		])
			expect(verifiedCredit(pack, { ...paid, ...override })).toBeNull();
	});
	it("accepts inclusive or exclusive tax only after Stripe finishes the tax calculation", () => {
		const taxable = { ...pack, terms: { ...pack.terms, tax: true } };
		const taxed = {
			...paid,
			automatic_tax: { enabled: true, status: "complete" },
			total_details: { ...paid.total_details, amount_tax: 150 },
		};
		const exclusive = {
			...taxed,
			amount_total: 1650,
			payment_intent: {
				...intent,
				amount_received: 1650,
				latest_charge: { ...intent.latest_charge, amount: 1650, amount_captured: 1650 },
			},
		};
		expect(verifiedCredit(taxable, taxed)).toMatchObject({ amount_total: 1500 });
		expect(verifiedCredit(taxable, exclusive)).toMatchObject({ amount_total: 1650 });
		expect(verifiedCredit(taxable, paid)).toBeNull();
		expect(verifiedCredit(pack, taxed)).toBeNull();
		expect(
			verifiedCredit(taxable, { ...exclusive, automatic_tax: { enabled: true, status: "failed" } }),
		).toBeNull();
		expect(
			verifiedCredit(taxable, {
				...exclusive,
				total_details: { ...taxed.total_details, amount_tax: 149 },
			}),
		).toBeNull();
	});
});
