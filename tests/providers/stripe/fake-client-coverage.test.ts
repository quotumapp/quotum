import { describe, expect, it } from "bun:test";
import Stripe from "stripe";
import { buildStripeConfig } from "../../../src/providers/stripe/client";
import { FakeStripeBillingClient } from "../../../src/providers/stripe/testing/fake-client";

const config = buildStripeConfig({
	secretKey: "sk_test_fake",
	webhookSecret: "whsec_fake",
	checkoutSuccessUrl: "https://app.example.test/success",
	checkoutCancelUrl: "https://app.example.test/cancel",
	portalReturnUrl: "https://app.example.test/account",
});

function checkoutParams(
	overrides: Partial<Stripe.Checkout.SessionCreateParams> = {},
): Stripe.Checkout.SessionCreateParams {
	return {
		mode: "payment",
		success_url: config.checkoutSuccessUrl,
		line_items: [{ price: "price_credits_10", quantity: 1 }],
		...overrides,
	};
}

describe("FakeStripeBillingClient coverage", () => {
	it("covers customer, checkout, portal, setup and payment intent helpers", async () => {
		const client = new FakeStripeBillingClient(config);
		const customer = await client.createCustomer({
			billingAccountId: "acct",
			email: "a@example.test",
			linkGeneration: 2,
		});
		expect(customer.id).toMatch(/^cus_fake_/);
		expect(client.defaultPaymentMethodWrites).toEqual([]);
		client.failNext("createCustomer", new Error("customer failed"));
		await expect(client.createCustomer({ billingAccountId: "acct", email: null })).rejects.toThrow(
			"customer failed",
		);

		const hosted = await client.createCheckoutSession(checkoutParams(), "idem-checkout");
		expect(hosted.url).toContain("https://checkout.stripe.test/session/");
		expect(hosted.client_secret).toBeNull();
		const replay = await client.createCheckoutSession(checkoutParams(), "idem-checkout");
		expect(replay.id).toBe(hosted.id);
		const embedded = await client.createCheckoutSession(
			checkoutParams({ ui_mode: "embedded_page", redirect_on_completion: "never" }),
		);
		expect(embedded.url).toBeNull();
		expect(embedded.client_secret).toContain("_secret_");
		const setup = await client.createCheckoutSession(
			checkoutParams({ mode: "setup", customer: "cus_1" }),
		);
		const setupSession = await client.retrieveSetupCheckoutSession(setup.id);
		expect(setupSession.mode).toBe("setup");
		const retrieved = await client.retrieveCheckoutSession(setup.id);
		expect(retrieved.ui_mode).toBe("hosted_page");
		expect(retrieved.status).toBe("open");
		const embeddedRetrieved = await client.retrieveCheckoutSession(embedded.id);
		expect(embeddedRetrieved.ui_mode).toBe("embedded_page");
		expect(embeddedRetrieved.status).toBe("complete");

		const portal = await client.createPortalSession({
			customer: "cus_1",
			return_url: config.portalReturnUrl,
		});
		expect(portal.url).toContain("https://billing.stripe.test/session/");

		const completed = client.completeSetupSession(setup.id);
		expect(completed.paymentMethodId).toMatch(/^pm_fake_/);
		const custom = await client.createCheckoutSession(
			checkoutParams({ mode: "setup", customer: "cus_2" }),
		);
		expect(
			client.completeSetupSession(custom.id, {
				brand: "mastercard",
				last4: "4444",
				expMonth: 1,
				expYear: 2030,
			}).paymentMethodId,
		).toMatch(/^pm_fake_/);
		const intent = await client.retrieveSetupIntent(completed.setupIntentId);
		expect(intent.status).toBe("succeeded");
		await expect(client.retrieveSetupIntent("seti_missing")).rejects.toThrow(
			"Unknown fake Stripe setup intent",
		);
		const expired = await client.createCheckoutSession(checkoutParams({ mode: "setup" }));
		client.expireSetupSession(expired.id);
		expect((await client.retrieveCheckoutSession(expired.id)).status).toBe("expired");
		expect(() => client.completeSetupSession(hosted.id)).toThrow("is not a setup session");
		await expect(client.retrieveSetupCheckoutSession("cs_missing")).rejects.toMatchObject({
			statusCode: 404,
		});

		await client.updateCustomerDefaultPaymentMethod({
			customerId: "cus_1",
			paymentMethodId: "pm_1",
			idempotencyKey: "idem-default",
		});
		expect(client.defaultPaymentMethodWrites).toHaveLength(1);
		expect(await client.retrieveDefaultPaymentMethod("cus_1")).toBe("pm_1");
		expect(await client.retrieveBillingCustomer("cus_1")).toMatchObject({
			id: "cus_1",
			livemode: false,
			invoice_settings: {
				default_payment_method: {
					customer: "cus_1",
					id: "pm_1",
					type: "card",
					card: { last4: "4242" },
				},
			},
		});
		expect(await client.retrieveDefaultPaymentMethod("cus_other")).toBe("pm_fake_default");
		const intentResult = await client.retrievePaymentIntent("pi_1");
		expect(intentResult.latest_charge).toMatch(/^ch_fake_/);
		client.failNext("retrievePaymentIntent", new Error("pi failed"));
		await expect(client.retrievePaymentIntent("pi_1")).rejects.toThrow("pi failed");
	});

	it("covers invoice, payment and refund lookups", async () => {
		const client = new FakeStripeBillingClient(config);
		const invoice = await client.createInvoice(
			{
				currency: "usd",
				metadata: { kind: "test", count: 2, ignored: null },
			},
			"idem-invoice",
		);
		expect(await client.findPaymentIntentForInvoice(invoice.id)).toMatch(/^pi_fake_/);
		client.attachInvoicePayment("pi_attached", "in_attached");
		expect(await client.findPaymentIntentForInvoice("in_attached")).toBe("pi_attached");
		expect(await client.findInvoiceIdForPaymentIntent("pi_attached")).toBe("in_attached");
		expect(await client.findInvoicesByMetadata({ kind: "test", count: "2" })).toHaveLength(1);
		expect(await client.findInvoicesByMetadata({ kind: "other" })).toHaveLength(0);

		const refund = await client.createRefund(
			{ paymentIntentId: "pi_1", amountMinor: 100, metadata: { note: "refund" } },
			"idem-refund",
		);
		expect(
			await client.createRefund(
				{ paymentIntentId: "pi_1", amountMinor: 100, metadata: { note: "refund" } },
				"idem-refund",
			),
		).toEqual(refund);
		expect(await client.listPaymentIntentRefunds("pi_1")).toEqual([refund]);
		expect(await client.listPaymentIntentRefunds("pi_none")).toEqual([]);
	});

	it("covers webhook construction, subscriptions and subscription discounts", async () => {
		const client = new FakeStripeBillingClient(config, {
			defaultPaymentMethod: null,
			priceAmountsMinor: { price_custom: 1200 },
		});
		expect(await client.retrieveDefaultPaymentMethod("cus_new")).toBeNull();
		const payload = JSON.stringify({
			id: "evt_1",
			object: "event",
			api_version: "2026-09-30.endive",
			created: 1,
			data: {
				object: {
					id: "sub_webhook",
					object: "subscription",
					customer: "cus_1",
				},
			},
			livemode: false,
			pending_webhooks: 1,
			request: { id: null, idempotency_key: null },
			type: "customer.subscription.created",
		});
		const signature = await Stripe.webhooks.generateTestHeaderStringAsync({
			payload,
			secret: config.webhookSecret,
		});
		const event = await client.constructWebhookEvent(payload, signature);
		expect(event.type).toBe("customer.subscription.created");
		expect(await client.retrieveSubscription("sub_webhook")).toMatchObject({
			id: "sub_webhook",
		});
		await expect(client.retrieveSubscription("sub_missing")).rejects.toThrow(
			"Unknown fake Stripe subscription",
		);

		const created = await client.createSubscription(
			{
				customer: "cus_1",
				items: [{ price: "price_custom" }],
				metadata: { externalProductId: "prod_x" },
			},
			"idem-sub",
		);
		expect(created.status).toBe("active");
		expect(await client.createSubscription({ customer: "cus_1", items: [] }, "idem-sub")).toEqual(
			created,
		);
		const trial = await client.createSubscription(
			{ customer: "cus_1", items: [{ price: "price_custom", quantity: 2 }], trial_period_days: 3 },
			"idem-trial",
		);
		expect(trial.status).toBe("trialing");
		client.loseNextSubscriptionCreate = true;
		await expect(
			client.createSubscription({ customer: "cus_1", items: [] }, "idem-lost"),
		).rejects.toThrow("response was lost");
		expect(await client.listCustomerSubscriptions("cus_1")).toHaveLength(4);

		expect(
			await client.updateSubscription(
				"sub_1",
				{ discounts: [{ coupon: "coupon_new" }] },
				"idem-update-1",
			),
		).toEqual({ id: "sub_1" });
		expect(
			await client.updateSubscription(
				"sub_1",
				{ discounts: [{ coupon: "coupon_new" }] },
				"idem-update-1",
			),
		).toEqual({ id: "sub_1" });
		const before = await client.retrieveSubscriptionDiscounts("sub_1");
		const existingId = before[0]?.id ?? "missing";
		await client.updateSubscription(
			"sub_1",
			{
				discounts: [
					{ discount: existingId },
					{ discount: "di_unknown" },
					{ coupon: "coupon_other" },
				],
			},
			"idem-update-2",
		);
		const discounts = await client.retrieveSubscriptionDiscounts("sub_1");
		expect(discounts).toHaveLength(3);
		expect(discounts[2]?.couponId).toBe("coupon_other");
		expect(discounts).toContainEqual({ id: "di_unknown", couponId: null });

		const cancelled = await client.cancelSubscription("sub_1", "idem-cancel");
		expect(await client.cancelSubscription("sub_1", "idem-cancel")).toEqual(cancelled);
		expect(cancelled).toEqual({ id: "sub_1" });
	});

	it("covers invoice mutations, line pricing and failures", async () => {
		const client = new FakeStripeBillingClient(config);
		const invoice = await client.createInvoice({ currency: "eur" }, "idem-lines");
		expect(await client.createInvoice({ currency: "eur" }, "idem-lines")).toEqual({
			id: invoice.id,
		});
		const lineParams = {
			lines: [
				{ amount: 300, quantity: 2, currency: "eur" },
				{
					price_data: {
						currency: "eur",
						product: "prod_1",
						unit_amount: 250,
					},
					quantity: 3,
				},
				{ pricing: { price: "price_credits_10" }, quantity: 1 },
			],
		} as const;
		const firstAdd = await client.addInvoiceLines(
			invoice.id,
			lineParams as unknown as Stripe.InvoiceAddLinesParams,
			"idem-lines-add",
		);
		expect(firstAdd).toMatchObject({ id: invoice.id, total: 1849 });
		const replay = await client.addInvoiceLines(
			invoice.id,
			lineParams as unknown as Stripe.InvoiceAddLinesParams,
			"idem-lines-add",
		);
		expect(replay).toMatchObject({ total: 1849 });
		await expect(
			client.addInvoiceLines(
				invoice.id,
				{ lines: [{ pricing: { price: { id: "price_obj" } } } as never] },
				"idem-bad-line",
			),
		).rejects.toThrow("must contain an amount");
		await expect(
			client.addInvoiceLines(
				invoice.id,
				{ lines: [{ pricing: { price: "price_missing" } }] },
				"idem-unknown-price",
			),
		).rejects.toThrow("Unknown fake Stripe price");

		const paidClient = new FakeStripeBillingClient(config, {
			priceAmountsMinor: { price_custom: 1200 },
		});
		const paidInvoice = await paidClient.createInvoice(
			{ currency: "usd", metadata: {} },
			"idem-paid",
		);
		await paidClient.addInvoiceLines(
			paidInvoice.id,
			{ lines: [{ pricing: { price: "price_custom" }, quantity: 2 }] },
			"idem-paid-lines",
		);
		const finalized = await paidClient.finalizeInvoice(paidInvoice.id, "idem-finalize");
		expect(finalized).toMatchObject({ status: "open", total: 2400 });
		const paid = await paidClient.payInvoice(paidInvoice.id, "idem-pay");
		expect(paid).toMatchObject({ status: "paid", amount_paid: 2400 });
		expect(await paidClient.retrieveInvoice(paidInvoice.id)).toMatchObject({ status: "paid" });

		const actionClient = new FakeStripeBillingClient(config, {
			paymentBehavior: "action_required",
		});
		const actionInvoice = await actionClient.createInvoice({}, "idem-action");
		await expect(
			actionClient.payInvoice(actionInvoice.id, "idem-pay-action"),
		).rejects.toMatchObject({
			code: "invoice_payment_intent_requires_action",
		});
		const retryClient = new FakeStripeBillingClient(config, {
			paymentBehavior: "retryable_failure",
		});
		const retryInvoice = await retryClient.createInvoice({}, "idem-retry");
		await expect(retryClient.payInvoice(retryInvoice.id, "idem-pay-retry")).rejects.toThrow(
			"temporarily unavailable",
		);
		const voidInvoice = await retryClient.createInvoice({}, "idem-void");
		expect(await retryClient.voidInvoice(voidInvoice.id, "idem-void-action")).toMatchObject({
			status: "void",
		});
		await expect(retryClient.retrieveInvoice("in_missing")).rejects.toThrow(
			"Unknown fake Stripe invoice",
		);
	});
});
