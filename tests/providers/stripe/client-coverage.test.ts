import { describe, expect, it } from "bun:test";
import type Stripe from "stripe";
import { buildStripeConfig, StripeBillingClient } from "../../../src/providers/stripe/client";

const config = buildStripeConfig({
	secretKey: "sk_test_client",
	webhookSecret: "whsec_client",
	checkoutSuccessUrl: "https://app.example.test/success",
	checkoutCancelUrl: "https://app.example.test/cancel",
	portalReturnUrl: "https://app.example.test/account",
});

type ClientLike = NonNullable<ConstructorParameters<typeof StripeBillingClient>[1]>;

function stub(overrides: Record<string, unknown> = {}): ClientLike {
	const calls: unknown[] = [];
	const base = {
		paymentIntents: {
			async retrieve(id: string) {
				calls.push(["paymentIntents.retrieve", id]);
				return { id } as Stripe.PaymentIntent;
			},
		},
		customers: {
			async create(params: Stripe.CustomerCreateParams, options?: Stripe.RequestOptions) {
				calls.push(["customers.create", params, options]);
				return { id: "cus_1" } as Stripe.Customer;
			},
		},
		checkout: {
			sessions: {
				async create(params: Stripe.Checkout.SessionCreateParams, options?: Stripe.RequestOptions) {
					calls.push(["checkout.sessions.create", params, options]);
					return { id: "cs_1" } as Stripe.Checkout.Session;
				},
				async retrieve(sessionId: string, params: Stripe.Checkout.SessionRetrieveParams) {
					calls.push(["checkout.sessions.retrieve", sessionId, params]);
					return { id: sessionId } as Stripe.Checkout.Session;
				},
			},
		},
		billingPortal: {
			sessions: {
				async create(params: Stripe.BillingPortal.SessionCreateParams) {
					calls.push(["billingPortal.sessions.create", params]);
					return { url: "https://billing.example.test" } as Stripe.BillingPortal.Session;
				},
			},
		},
		subscriptions: {
			async retrieve(subscriptionId: string, params: Stripe.SubscriptionRetrieveParams) {
				calls.push(["subscriptions.retrieve", subscriptionId, params]);
				return { id: subscriptionId, discounts: [] } as unknown as Stripe.Subscription;
			},
		},
		webhooks: {
			constructEvent(rawBody: string, signature: string, secret: string) {
				calls.push(["webhooks.constructEvent", rawBody, signature, secret]);
				return { id: "evt_sync" } as Stripe.Event;
			},
		},
	};
	const merged = { ...base, ...overrides };
	return Object.assign(merged, { calls }) as unknown as ClientLike;
}

function clientFor(overrides: Record<string, unknown> = {}) {
	const stripe = stub(overrides);
	return {
		client: new StripeBillingClient(config, stripe),
		calls: (stripe as unknown as { calls: unknown[] }).calls,
	};
}

describe("StripeBillingClient coverage", () => {
	it("covers customer, setup, checkout and portal delegation", async () => {
		const missingUpdate = clientFor({ customers: { create: stub().customers.create } });
		await expect(
			missingUpdate.client.updateCustomerDefaultPaymentMethod({
				customerId: "cus_1",
				paymentMethodId: "pm_1",
				idempotencyKey: "idem",
			}),
		).rejects.toThrow("customer updates are unavailable");
		const updateCalls: unknown[] = [];
		const updating = clientFor({
			customers: {
				create: stub().customers.create,
				async update(...args: unknown[]) {
					updateCalls.push(args);
					return { id: "cus_1" } as Stripe.Customer;
				},
			},
		});
		await updating.client.updateCustomerDefaultPaymentMethod({
			customerId: "cus_1",
			paymentMethodId: "pm_1",
			idempotencyKey: "idem",
		});
		expect(updateCalls).toEqual([
			[
				"cus_1",
				{ invoice_settings: { default_payment_method: "pm_1" } },
				{ idempotencyKey: "idem" },
			],
		]);

		const missingSetup = clientFor({
			customers: stub().customers,
			setupIntents: undefined,
		});
		await expect(missingSetup.client.retrieveSetupIntent("seti_1")).rejects.toThrow(
			"setup intents are unavailable",
		);
		const setupCalls: unknown[] = [];
		const withSetup = clientFor({
			setupIntents: {
				async retrieve(id: string, params?: Stripe.SetupIntentRetrieveParams) {
					setupCalls.push([id, params]);
					return { id, status: "succeeded" } as Stripe.SetupIntent;
				},
			},
		});
		expect(await withSetup.client.retrieveSetupIntent("seti_1")).toMatchObject({
			id: "seti_1",
		});
		expect(setupCalls).toEqual([["seti_1", { expand: ["payment_method"] }]]);
		expect(await withSetup.client.retrieveSetupCheckoutSession("cs_1")).toMatchObject({
			id: "cs_1",
		});

		const missingRetrieve = clientFor({
			customers: { create: stub().customers.create },
		});
		await expect(missingRetrieve.client.retrieveDefaultPaymentMethod("cus_1")).rejects.toThrow(
			"customer retrieval is unavailable",
		);
		const retrievedCustomers: Array<Record<string, unknown>> = [
			{ id: "cus_1", deleted: true },
			{ id: "cus_1", invoice_settings: { default_payment_method: "pm_string" } },
			{ id: "cus_1", invoice_settings: { default_payment_method: { id: "pm_object" } } },
			{ id: "cus_1", invoice_settings: { default_payment_method: null } },
		];
		const retrieving = clientFor({
			customers: {
				create: stub().customers.create,
				async retrieve() {
					return retrievedCustomers.shift();
				},
			},
		});
		expect(await retrieving.client.retrieveDefaultPaymentMethod("cus_1")).toBeNull();
		expect(await retrieving.client.retrieveDefaultPaymentMethod("cus_1")).toBe("pm_string");
		expect(await retrieving.client.retrieveDefaultPaymentMethod("cus_1")).toBe("pm_object");
		expect(await retrieving.client.retrieveDefaultPaymentMethod("cus_1")).toBeNull();

		const { client, calls } = clientFor();
		await client.createCheckoutSession({ mode: "payment" }, "idem-checkout");
		await client.createCheckoutSession({ mode: "payment" });
		await client.createPortalSession({ customer: "cus_1", return_url: config.portalReturnUrl });
		await client.retrieveCheckoutSession("cs_2");
		await client.retrieveSubscription("sub_2");
		expect(calls.map((call) => (call as unknown[])[0])).toEqual([
			"checkout.sessions.create",
			"checkout.sessions.create",
			"billingPortal.sessions.create",
			"checkout.sessions.retrieve",
			"subscriptions.retrieve",
		]);
		const checkoutOptions = calls[0] as unknown[];
		expect((checkoutOptions[2] as { idempotencyKey: string }).idempotencyKey).toBe("idem-checkout");
		const generatedOptions = calls[1] as unknown[];
		expect((generatedOptions[2] as { idempotencyKey: string }).idempotencyKey).toMatch(
			/^quotum-api:checkout-sessions:create:/,
		);

		const noExpire = clientFor({
			checkout: {
				sessions: {
					create: stub().checkout.sessions.create,
					retrieve: stub().checkout.sessions.retrieve,
				},
			},
		});
		expect(() => noExpire.client.expireCheckoutSession("cs_1")).toThrow(
			"Checkout expiration is unavailable",
		);
		const expireCalls: unknown[] = [];
		const withExpire = clientFor({
			checkout: {
				sessions: {
					create: stub().checkout.sessions.create,
					retrieve: stub().checkout.sessions.retrieve,
					async expire(id: string) {
						expireCalls.push(id);
						return { id, status: "expired" } as Stripe.Checkout.Session;
					},
				},
			},
		});
		expect(await withExpire.client.expireCheckoutSession("cs_1")).toMatchObject({
			status: "expired",
		});
		expect(expireCalls).toEqual(["cs_1"]);
	});

	it("covers invoice payment, refund, invoice and coupon/promotion APIs", async () => {
		const missingPayments = clientFor({ invoicePayments: undefined });
		await expect(missingPayments.client.findInvoiceIdForPaymentIntent("pi_1")).rejects.toThrow(
			"Invoice payments are unavailable",
		);
		await expect(missingPayments.client.findPaymentIntentForInvoice("in_1")).rejects.toThrow(
			"Invoice payments are unavailable",
		);
		const payments: Array<Stripe.ApiList<Stripe.InvoicePayment>> = [
			{ data: [] } as unknown as Stripe.ApiList<Stripe.InvoicePayment>,
			{ data: [{ invoice: "in_string" }] } as unknown as Stripe.ApiList<Stripe.InvoicePayment>,
			{
				data: [{ invoice: { id: "in_object" } }],
			} as unknown as Stripe.ApiList<Stripe.InvoicePayment>,
			{ data: [{ payment: { type: "card" } }] } as unknown as Stripe.ApiList<Stripe.InvoicePayment>,
			{
				data: [{ payment: { type: "payment_intent", payment_intent: "pi_string" } }],
			} as unknown as Stripe.ApiList<Stripe.InvoicePayment>,
			{
				data: [{ payment: { type: "payment_intent", payment_intent: { id: "pi_object" } } }],
			} as unknown as Stripe.ApiList<Stripe.InvoicePayment>,
			{
				data: [{ payment: { type: "payment_intent", payment_intent: null } }],
			} as unknown as Stripe.ApiList<Stripe.InvoicePayment>,
		];
		const withPayments = clientFor({
			invoicePayments: {
				async list() {
					return payments.shift();
				},
			},
		});
		expect(await withPayments.client.findInvoiceIdForPaymentIntent("pi_1")).toBeNull();
		expect(await withPayments.client.findInvoiceIdForPaymentIntent("pi_1")).toBe("in_string");
		expect(await withPayments.client.findInvoiceIdForPaymentIntent("pi_1")).toBe("in_object");
		expect(await withPayments.client.findPaymentIntentForInvoice("in_1")).toBeNull();
		expect(await withPayments.client.findPaymentIntentForInvoice("in_1")).toBe("pi_string");
		expect(await withPayments.client.findPaymentIntentForInvoice("in_1")).toBe("pi_object");
		expect(await withPayments.client.findPaymentIntentForInvoice("in_1")).toBeNull();

		const missingRefunds = clientFor({ refunds: undefined });
		expect(() =>
			missingRefunds.client.createRefund(
				{ paymentIntentId: "pi_1", amountMinor: 10, metadata: {} },
				"idem",
			),
		).toThrow("Stripe refunds are unavailable");
		await expect(missingRefunds.client.listPaymentIntentRefunds("pi_1")).rejects.toThrow(
			"Stripe refunds are unavailable",
		);
		const refundCalls: unknown[] = [];
		const withRefunds = clientFor({
			refunds: {
				async create(params: unknown, options: unknown) {
					refundCalls.push(["create", params, options]);
					return { id: "re_1" };
				},
				async list(params: unknown) {
					refundCalls.push(["list", params]);
					return { data: [{ id: "re_1" }] };
				},
			},
		});
		expect(
			await withRefunds.client.createRefund(
				{ paymentIntentId: "pi_1", amountMinor: 10, metadata: { m: "1" } },
				"idem",
			),
		).toMatchObject({ id: "re_1" });
		expect(await withRefunds.client.listPaymentIntentRefunds("pi_1")).toMatchObject([
			{ id: "re_1" },
		]);
		expect(refundCalls).toEqual([
			[
				"create",
				{
					payment_intent: "pi_1",
					amount: 10,
					reason: "requested_by_customer",
					metadata: { m: "1" },
				},
				{ idempotencyKey: "idem" },
			],
			["list", { payment_intent: "pi_1", limit: 100 }],
		]);

		const noInvoices = clientFor({ invoices: undefined });
		expect(() => noInvoices.client.retrieveInvoice("in_1")).toThrow(
			"Stripe invoice recovery is unavailable",
		);
		await expect(noInvoices.client.findInvoicesByMetadata({ a: "b" })).rejects.toThrow(
			"Stripe invoice search is unavailable",
		);
		expect(() => noInvoices.client.createInvoice({}, "idem")).toThrow(
			"Stripe invoices are unavailable",
		);
		expect(() => noInvoices.client.addInvoiceLines("in_1", { lines: [] }, "idem")).toThrow(
			"Stripe invoices are unavailable",
		);
		expect(() => noInvoices.client.finalizeInvoice("in_1", "idem")).toThrow(
			"Stripe invoices are unavailable",
		);
		expect(() => noInvoices.client.payInvoice("in_1", "idem")).toThrow(
			"Stripe invoices are unavailable",
		);
		expect(() => noInvoices.client.voidInvoice("in_1", "idem")).toThrow(
			"Stripe invoice voiding is unavailable",
		);
		const noRetrieveOrVoid = clientFor({
			invoices: {
				async create() {
					return {};
				},
				async addLines() {
					return {};
				},
				async finalizeInvoice() {
					return {};
				},
				async pay() {
					return {};
				},
			},
		});
		expect(() => noRetrieveOrVoid.client.retrieveInvoice("in_1")).toThrow(
			"Stripe invoice recovery is unavailable",
		);
		await expect(noRetrieveOrVoid.client.findInvoicesByMetadata({ a: "b" })).rejects.toThrow(
			"Stripe invoice search is unavailable",
		);
		expect(() => noRetrieveOrVoid.client.voidInvoice("in_1", "idem")).toThrow(
			"Stripe invoice voiding is unavailable",
		);
		const invoiceCalls: unknown[] = [];
		const withInvoices = clientFor({
			invoices: {
				async retrieve(id: string, params: unknown) {
					invoiceCalls.push(["retrieve", id, params]);
					return { id };
				},
				async search(params: unknown) {
					invoiceCalls.push(["search", params]);
					return { data: [{ id: "in_1" }] };
				},
				async create(params: unknown, options: unknown) {
					invoiceCalls.push(["create", params, options]);
					return { id: "in_1" };
				},
				async addLines(id: string, params: unknown, options: unknown) {
					invoiceCalls.push(["addLines", id, params, options]);
					return { id };
				},
				async finalizeInvoice(id: string, params: unknown, options: unknown) {
					invoiceCalls.push(["finalizeInvoice", id, params, options]);
					return { id };
				},
				async pay(id: string, params: unknown, options: unknown) {
					invoiceCalls.push(["pay", id, params, options]);
					return { id };
				},
				async voidInvoice(id: string, params: unknown, options: unknown) {
					invoiceCalls.push(["voidInvoice", id, params, options]);
					return { id };
				},
			},
		});
		expect(await withInvoices.client.retrieveInvoice("in_1")).toMatchObject({ id: "in_1" });
		expect(await withInvoices.client.findInvoicesByMetadata({ a: "x\\y'z" })).toMatchObject([
			{ id: "in_1" },
		]);
		expect(await withInvoices.client.createInvoice({}, "idem")).toMatchObject({ id: "in_1" });
		expect(await withInvoices.client.addInvoiceLines("in_1", { lines: [] }, "idem")).toMatchObject({
			id: "in_1",
		});
		expect(await withInvoices.client.finalizeInvoice("in_1", "idem")).toMatchObject({ id: "in_1" });
		expect(await withInvoices.client.payInvoice("in_1", "idem")).toMatchObject({ id: "in_1" });
		expect(await withInvoices.client.voidInvoice("in_1", "idem")).toMatchObject({ id: "in_1" });
		expect(invoiceCalls[1]).toEqual(["search", { query: "metadata['a']:'x\\\\y\\'z'", limit: 10 }]);

		const noCoupons = clientFor({ coupons: undefined, promotionCodes: undefined });
		expect(() => noCoupons.client.createCoupon({}, "idem")).toThrow(
			"Stripe coupons are unavailable",
		);
		expect(() => noCoupons.client.retrieveCoupon("coupon_1")).toThrow(
			"Stripe coupons are unavailable",
		);
		expect(() => noCoupons.client.createPromotionCode({} as never, "idem")).toThrow(
			"Stripe promotion codes are unavailable",
		);
		expect(() => noCoupons.client.updatePromotionCode("promo_1", {}, "idem")).toThrow(
			"Stripe promotion codes are unavailable",
		);
		await expect(
			noCoupons.client.findPromotionCodes({ code: "SAVE", coupon: "coupon_1" }),
		).rejects.toThrow("Stripe promotion codes are unavailable");
		const promotionCalls: unknown[] = [];
		const withPromotions = clientFor({
			coupons: {
				async create(params: unknown, options: unknown) {
					promotionCalls.push(["coupon.create", params, options]);
					return { id: "coupon_1" };
				},
				async retrieve(id: string) {
					promotionCalls.push(["coupon.retrieve", id]);
					return { id };
				},
			},
			promotionCodes: {
				async create(params: unknown, options: unknown) {
					promotionCalls.push(["promo.create", params, options]);
					return { id: "promo_1" };
				},
				async update(id: string, params: unknown, options: unknown) {
					promotionCalls.push(["promo.update", id, params, options]);
					return { id };
				},
				async list(params: unknown) {
					promotionCalls.push(["promo.list", params]);
					return { data: [{ id: "promo_1" }] };
				},
			},
		});
		expect(await withPromotions.client.createCoupon({}, "idem")).toMatchObject({ id: "coupon_1" });
		expect(await withPromotions.client.retrieveCoupon("coupon_1")).toMatchObject({
			id: "coupon_1",
		});
		expect(await withPromotions.client.createPromotionCode({} as never, "idem")).toMatchObject({
			id: "promo_1",
		});
		expect(await withPromotions.client.updatePromotionCode("promo_1", {}, "idem")).toMatchObject({
			id: "promo_1",
		});
		expect(
			await withPromotions.client.findPromotionCodes({ code: "SAVE", coupon: "coupon_1" }),
		).toMatchObject([{ id: "promo_1" }]);
	});

	it("covers subscription listing, discounts, updates, cancellation and webhooks", async () => {
		const noCreate = clientFor({
			subscriptions: { retrieve: stub().subscriptions.retrieve },
		});
		await expect(noCreate.client.createSubscription({ customer: "cus_1" }, "idem")).rejects.toThrow(
			"Stripe subscription creation is unavailable",
		);
		await expect(noCreate.client.listCustomerSubscriptions("cus_1")).rejects.toThrow(
			"Stripe subscription listing is unavailable",
		);
		expect(() => noCreate.client.updateSubscription("sub_1", {}, "idem")).toThrow(
			"Stripe subscription updates are unavailable",
		);
		expect(() => noCreate.client.cancelSubscription("sub_1", "idem")).toThrow(
			"Stripe subscription cancellation is unavailable",
		);

		const pages = [
			{ data: [{ id: "sub_1" }], has_more: true },
			{ data: [{ id: "sub_2" }], has_more: false },
		];
		const listParams: unknown[] = [];
		const withSubscriptions = clientFor({
			subscriptions: {
				async retrieve() {
					return {
						id: "sub_1",
						discounts: [
							"di_string",
							{
								id: "di_object",
								source: { coupon: "coupon_string" },
							},
							{
								id: "di_object_2",
								source: { coupon: { id: "coupon_object" } },
							},
							{
								id: "di_object_3",
								source: { coupon: null },
							},
						],
					};
				},
				async create(params: unknown, options: unknown) {
					listParams.push(["create", params, options]);
					return { id: "sub_1" };
				},
				async list(params: unknown) {
					listParams.push(["list", params]);
					return pages.shift() ?? { data: [], has_more: false };
				},
				async update(id: string, params: unknown, options: unknown) {
					listParams.push(["update", id, params, options]);
					return { id };
				},
				async cancel(id: string, params: unknown, options: unknown) {
					listParams.push(["cancel", id, params, options]);
					return { id };
				},
			},
		});
		expect(
			await withSubscriptions.client.createSubscription({ customer: "cus_1" }, "idem"),
		).toEqual({
			id: "sub_1",
		});
		expect(await withSubscriptions.client.listCustomerSubscriptions("cus_1")).toEqual([
			{ id: "sub_1" },
			{ id: "sub_2" },
		]);
		expect(listParams[1]).toEqual(["list", { customer: "cus_1", status: "all", limit: 100 }]);
		expect(listParams[2]).toEqual([
			"list",
			{ customer: "cus_1", status: "all", limit: 100, starting_after: "sub_1" },
		]);
		expect(await withSubscriptions.client.retrieveSubscriptionDiscounts("sub_1")).toEqual([
			{ id: "di_string", couponId: null },
			{ id: "di_object", couponId: "coupon_string" },
			{ id: "di_object_2", couponId: "coupon_object" },
			{ id: "di_object_3", couponId: null },
		]);
		expect(await withSubscriptions.client.updateSubscription("sub_1", {}, "idem")).toMatchObject({
			id: "sub_1",
		});
		expect(await withSubscriptions.client.cancelSubscription("sub_1", "idem")).toMatchObject({
			id: "sub_1",
		});
		expect(listParams).toContainEqual([
			"cancel",
			"sub_1",
			{ prorate: false, invoice_now: false },
			{ idempotencyKey: "idem" },
		]);

		for (const stuck of [
			{ data: [{ id: "sub_1" }], has_more: true },
			{ data: [{ id: "sub_1" }], has_more: true },
		]) {
			const stuckClient = clientFor({
				subscriptions: {
					retrieve: stub().subscriptions.retrieve,
					async list() {
						return stuck;
					},
				},
			});
			await expect(stuckClient.client.listCustomerSubscriptions("cus_1")).rejects.toThrow(
				"pagination did not advance",
			);
			break;
		}
		const emptyStuck = clientFor({
			subscriptions: {
				retrieve: stub().subscriptions.retrieve,
				async list() {
					return { data: [], has_more: true };
				},
			},
		});
		await expect(emptyStuck.client.listCustomerSubscriptions("cus_1")).rejects.toThrow(
			"pagination did not advance",
		);

		const sync = clientFor();
		expect(await sync.client.constructWebhookEvent("body", "sig")).toMatchObject({
			id: "evt_sync",
		});
		const asyncStripe = clientFor({
			webhooks: {
				constructEvent: stub().webhooks.constructEvent,
				async constructEventAsync(rawBody: string, signature: string, secret: string) {
					return { id: "evt_async", rawBody, signature, secret } as unknown as Stripe.Event;
				},
			},
		});
		expect(await asyncStripe.client.constructWebhookEvent("body", "sig")).toMatchObject({
			id: "evt_async",
		});
	});
});
