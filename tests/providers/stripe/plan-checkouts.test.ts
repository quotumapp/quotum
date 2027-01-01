import { describe, expect, it } from "bun:test";
import type { Attempt } from "../../../src/db/repository/plan-checkouts";
import {
	marker,
	matchesSubscription,
	planCheckout,
	receipt,
	safeCheckoutUrl,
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
		expect(receipt(checkout, "buyer", "https://checkout.stripe.com/c/pay/cs_123").url).toBe(
			"https://checkout.stripe.com/c/pay/cs_123",
		);
		expect(receipt(checkout, "buyer", "javascript:alert()").url).toBeNull();
		expect(receipt(checkout, "buyer", "https://evil.example/session").url).toBeNull();
		expect(safeCheckoutUrl("https://user:pass@checkout.stripe.com/c/pay/cs_123")).toBeNull();
		expect(safeCheckoutUrl("https://checkout.stripe.com/c/pay/cs\n123")).toBeNull();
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

	it("passes reloaded row to review() on bindCustomer mismatch and catch recovery_failed", async () => {
		const makeStore = (initial: Attempt, concurrent: Attempt) => {
			let current = initial;
			let gets = 0;
			return {
				get: async () => {
					gets += 1;
					if (gets === 1) return initial;
					return current;
				},
				bindCustomer: async () => {
					current = concurrent;
					return false;
				},
				update: async (target: Attempt, status: Attempt["status"], reason?: string | null) => {
					if (
						target.status === current.status &&
						target.stripe_customer === current.stripe_customer &&
						target.session_id === current.session_id
					) {
						current = { ...current, status, reason: reason ?? null };
					}
					return current;
				},
				audit: async () => {},
			};
		};
		const initial: Attempt = {
			...checkout,
			status: "creating",
			stripe_customer: null,
			session_id: null,
			subscription_id: null,
			invoice_id: null,
			created_at: new Date().toISOString(),
		};
		const concurrent: Attempt = { ...initial, stripe_customer: "cus_other" };
		const store = makeStore(initial, concurrent);
		const mismatch = await planCheckout(
			{
				dependencies: {
					config: { accountIdentity: "acct_example" },
					client: {
						prices: {
							retrieve: async () => ({
								id: "price_team",
								active: true,
								product: "prod_team",
								currency: "usd",
								unit_amount: 1500,
								recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
							}),
						},
					},
					repository: { readStripeClock: async () => new Date() },
				} as never,
				store: store as never,
				success: checkout.terms.success,
				cancel: checkout.terms.cancel,
				customer: async () => "cus_example",
				activate: async () => {},
			},
			{ kind: "resume", id: checkout.id, account: checkout.account, actor: checkout.actor },
		);
		expect(mismatch.status).toBe("requires_review");

		// Catch recovery_failed uses reloaded row whose session_id changed concurrently
		const oldOpen: Attempt = {
			...checkout,
			status: "open",
			session_id: "cs_old",
			created_at: new Date(Date.now() - 3_700_000).toISOString(),
		};
		const refreshed: Attempt = { ...oldOpen, status: "processing", session_id: "cs_new" };
		const catchStore = makeStore(oldOpen, refreshed);
		const caught = await planCheckout(
			{
				dependencies: {
					config: { accountIdentity: "acct_example" },
					client: {
						retrieveCheckoutSession: async () => {
							await catchStore.bindCustomer();
							throw new Error("Stripe down");
						},
					},
					repository: { readStripeClock: async () => new Date() },
				} as never,
				store: catchStore as never,
				success: checkout.terms.success,
				cancel: checkout.terms.cancel,
				customer: async () => "cus_example",
				activate: async () => {},
			},
			{ kind: "reconcile", id: checkout.id, account: checkout.account, actor: "operator" },
		);
		expect(caught.status).toBe("requires_review");
	});

	it("validates operator dismiss preconditions and is idempotent", async () => {
		let current: Attempt = {
			...checkout,
			status: "requires_review",
			session_id: null,
			subscription_id: null,
		};
		let sessionStatus = "expired";
		let subStatus = "canceled";
		let audits = 0;
		const store = {
			get: async () => current,
			audit: async () => {
				audits += 1;
			},
			update: async (_target: Attempt, status: Attempt["status"], reason?: string | null) => {
				current = { ...current, status, reason: reason ?? null };
				return current;
			},
		};
		const ctx = (
			hasOpenSession: boolean,
			overrides?: Partial<{
				retrieveCheckoutSession: () => Promise<unknown>;
				retrieveSubscription: () => Promise<unknown>;
			}>,
		) => ({
			dependencies: {
				config: { accountIdentity: "acct_example" },
				client: {
					findPlanCheckoutSessions: async () => (hasOpenSession ? ["cs_found"] : []),
					retrieveCheckoutSession:
						overrides?.retrieveCheckoutSession ??
						(async () => ({
							status: sessionStatus,
							subscription: sessionStatus === "complete" ? "sub_live" : undefined,
						})),
					retrieveSubscription:
						overrides?.retrieveSubscription ?? (async () => ({ status: subStatus })),
				},
				repository: { readStripeClock: async () => new Date() },
			} as never,
			store: store as never,
			success: checkout.terms.success,
			cancel: checkout.terms.cancel,
			customer: async () => "cus_example",
			activate: async () => {},
		});
		const cmd = {
			kind: "dismiss" as const,
			id: checkout.id,
			account: checkout.account,
			actor: "op",
		};

		current = { ...checkout, status: "open" };
		await expect(planCheckout(ctx(false), cmd)).rejects.toMatchObject({
			code: "PLAN_CHECKOUT_NOT_REVIEWABLE",
			status: 409,
		});

		current = { ...checkout, status: "requires_review", session_id: null, subscription_id: null };
		sessionStatus = "open";
		await expect(planCheckout(ctx(true), cmd)).rejects.toMatchObject({
			code: "PLAN_CHECKOUT_ACTIVE_IN_PROVIDER",
			status: 409,
		});

		sessionStatus = "complete";
		subStatus = "active";
		await expect(planCheckout(ctx(true), cmd)).rejects.toMatchObject({
			code: "PLAN_CHECKOUT_ACTIVE_IN_PROVIDER",
			status: 409,
		});

		// Stripe 404 on session lookup is treated as absent and allows dismissal
		const notFound = Object.assign(new Error("No such checkout.session"), {
			statusCode: 404,
			code: "resource_missing",
		});
		expect(
			await planCheckout(
				ctx(true, {
					retrieveCheckoutSession: async () => {
						throw notFound;
					},
				}),
				cmd,
			),
		).toMatchObject({ status: "failed" });
		expect(audits).toBeGreaterThanOrEqual(4);
		expect(await planCheckout(ctx(false), cmd)).toMatchObject({ status: "failed" });

		// incomplete_expired subscription does not block dismissal
		current = {
			...checkout,
			status: "requires_review",
			session_id: null,
			subscription_id: "sub_exp",
		};
		sessionStatus = "complete";
		subStatus = "incomplete_expired";
		expect(await planCheckout(ctx(true), cmd)).toMatchObject({ status: "failed" });
	});
});
