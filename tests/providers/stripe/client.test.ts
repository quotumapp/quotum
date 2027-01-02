import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import Stripe from "stripe";
import { buildStripeConfig, StripeBillingClient } from "../../../src/providers/stripe/client";
import { invoiceClient } from "../../../src/providers/stripe/invoicing";
import type { DeepPartial } from "../../helpers/deep-partial";

const stripeEnv = {
	secretKey: "sk_test_123",
	webhookSecret: "whsec_123",
	checkoutSuccessUrl: "https://app.acme.com/billing/success?session_id={CHECKOUT_SESSION_ID}",
	checkoutCancelUrl: "https://app.acme.com/billing",
	portalReturnUrl: "https://app.acme.com/account/billing",
};

function stripeFixture(options: { asyncWebhook?: boolean } = {}) {
	const calls: unknown[] = [];
	const requestOptions: Array<{ method: string; options?: Stripe.RequestOptions }> = [];
	const event = { id: "evt_123", object: "event" } as Stripe.Event;
	const asyncEvent = { id: "evt_async", object: "event" } as Stripe.Event;
	const stripe = {
		paymentIntents: {
			async retrieve(id: string) {
				calls.push({ method: "paymentIntents.retrieve", id });
				return { id, latest_charge: "ch_123" } as Stripe.PaymentIntent;
			},
		},
		customers: {
			create(params: Stripe.CustomerCreateParams, options?: Stripe.RequestOptions) {
				calls.push({ method: "customers.create", params });
				requestOptions.push({ method: "customers.create", options });
				return Promise.resolve({ id: "cus_123" } as Stripe.Customer);
			},
		},
		checkout: {
			sessions: {
				create(params: Stripe.Checkout.SessionCreateParams, options?: Stripe.RequestOptions) {
					calls.push({ method: "checkout.sessions.create", params });
					requestOptions.push({ method: "checkout.sessions.create", options });
					return Promise.resolve({ id: "cs_123" } as Stripe.Checkout.Session);
				},
				retrieve(sessionId: string, params: Stripe.Checkout.SessionRetrieveParams) {
					calls.push({ method: "checkout.sessions.retrieve", sessionId, params });
					return Promise.resolve({ id: sessionId } as Stripe.Checkout.Session);
				},
			},
		},
		billingPortal: {
			sessions: {
				create(params: Stripe.BillingPortal.SessionCreateParams, options?: Stripe.RequestOptions) {
					calls.push({ method: "billingPortal.sessions.create", params });
					requestOptions.push({ method: "billingPortal.sessions.create", options });
					return Promise.resolve({ id: "bps_123" } as Stripe.BillingPortal.Session);
				},
			},
		},
		subscriptions: {
			retrieve(subscriptionId: string, params: Stripe.SubscriptionRetrieveParams) {
				calls.push({ method: "subscriptions.retrieve", subscriptionId, params });
				return Promise.resolve({ id: subscriptionId } as Stripe.Subscription);
			},
		},
		webhooks: {
			constructEvent(rawBody: string, signature: string, secret: string) {
				calls.push({ method: "webhooks.constructEvent", rawBody, signature, secret });
				return event;
			},
			...(options.asyncWebhook === true
				? {
						async constructEventAsync(rawBody: string, signature: string, secret: string) {
							calls.push({ method: "webhooks.constructEventAsync", rawBody, signature, secret });
							return asyncEvent;
						},
					}
				: {}),
		},
	};

	return {
		asyncEvent,
		calls,
		client: new StripeBillingClient(buildStripeConfig(stripeEnv), stripe),
		event,
		requestOptions,
		stripe,
	};
}

describe("StripeBillingClient", () => {
	it("requests only a bounded invoice preview", async () => {
		const { stripe, client } = stripeFixture();
		await expect(client.previewPlanInvoice({})).rejects.toThrow("unavailable");
		const calls: unknown[] = [];
		Object.assign(stripe, {
			invoices: {
				createPreview: async (...args: unknown[]) => {
					calls.push(args);
					return { amount_due: 50 };
				},
			},
		});
		const params = { customer: "cus_test", subscription: "sub_test" };
		expect((await client.previewPlanInvoice(params)).amount_due).toBe(50);
		expect(calls).toEqual([[params, { timeout: 5000, maxNetworkRetries: 0 }]]);
	});

	it("paginates previewPlanInvoice lines when has_more is true and stops above 100 lines", async () => {
		const { stripe, client } = stripeFixture();
		const listCalls: unknown[] = [];
		const makeLines = (count: number) =>
			Array.from({ length: count }, (_, idx) => ({ id: `il_${idx}` }) as Stripe.InvoiceLineItem);
		let lineCount = 12;
		Object.assign(stripe, {
			invoices: {
				createPreview: async () => ({
					id: "upcoming_in_1",
					lines: { object: "list", data: makeLines(10), has_more: true },
				}),
				listLineItems: async function* (
					id: string,
					opts: { limit: number },
					requestOptions?: Stripe.RequestOptions,
				) {
					listCalls.push({ id, opts, requestOptions });
					for (const line of makeLines(lineCount)) yield line;
				},
			},
		});
		const expanded = await client.previewPlanInvoice({ customer: "cus_test" });
		expect(expanded.lines.has_more).toBe(false);
		expect(expanded.lines.data).toHaveLength(12);
		expect(listCalls).toEqual([
			{
				id: "upcoming_in_1",
				opts: { limit: 100 },
				requestOptions: { timeout: 5000, maxNetworkRetries: 0 },
			},
		]);

		lineCount = 101;
		const oversized = await client.previewPlanInvoice({ customer: "cus_test" });
		expect(oversized.lines.has_more).toBe(true);
		expect(oversized.lines.data).toHaveLength(10);
	});

	it("paginates retrieveSubscription items when has_more is true and guards cursor progress", async () => {
		const { stripe } = stripeFixture();
		const itemCalls: Stripe.SubscriptionItemListParams[] = [];
		const makeItems = (start: number, count: number) =>
			Array.from(
				{ length: count },
				(_, i) => ({ id: `si_${start + i}` }) as Stripe.SubscriptionItem,
			);
		const client = new StripeBillingClient(buildStripeConfig(stripeEnv), {
			...stripe,
			subscriptions: {
				retrieve: async (id) =>
					({
						id,
						items: { object: "list", data: makeItems(0, 10), has_more: true },
					}) as unknown as Stripe.Subscription,
			},
			subscriptionItems: {
				list: async (params) => {
					itemCalls.push(params);
					if (params.starting_after === undefined) {
						return {
							object: "list",
							url: "/v1/subscription_items",
							data: makeItems(0, 10),
							has_more: true,
						};
					}
					return {
						object: "list",
						url: "/v1/subscription_items",
						data: makeItems(10, 2),
						has_more: false,
					};
				},
			},
		});
		const sub = await client.retrieveSubscription("sub_123");
		expect(sub.items.has_more).toBe(false);
		expect(sub.items.data).toHaveLength(12);
		expect(itemCalls).toEqual([
			{ subscription: "sub_123", limit: 100 },
			{ subscription: "sub_123", limit: 100, starting_after: "si_9" },
		]);

		const stalled = new StripeBillingClient(buildStripeConfig(stripeEnv), {
			...stripe,
			subscriptions: {
				retrieve: async (id) =>
					({
						id,
						items: { object: "list", data: makeItems(0, 1), has_more: true },
					}) as unknown as Stripe.Subscription,
			},
			subscriptionItems: {
				list: async () => ({
					object: "list",
					url: "/v1/subscription_items",
					data: makeItems(0, 1),
					has_more: true,
				}),
			},
		});
		await expect(stalled.retrieveSubscription("sub_123")).rejects.toThrow(
			"Stripe subscription item pagination did not advance",
		);
	});

	it("constructs a project invoice client and delivers with an explicit idempotency key", async () => {
		const sdk = invoiceClient(stripeEnv);
		expect(sdk.invoices.createPreview).toBeFunction();
		const { stripe, client } = stripeFixture();
		expect(() => client.sendInvoice("in_a", "deliver")).toThrow("Invoice delivery is unavailable");
		const calls: unknown[] = [];
		const unexpected = async (): Promise<never> => {
			throw new Error("Unexpected provider write");
		};
		const mail = new StripeBillingClient(buildStripeConfig(stripeEnv), {
			...stripe,
			invoices: {
				create: unexpected,
				addLines: unexpected,
				finalizeInvoice: unexpected,
				pay: unexpected,
				sendInvoice: async (id, params, options) => {
					calls.push({ id, params, options });
					return { id } as Stripe.Invoice;
				},
			},
		});
		await mail.sendInvoice("in_a", "deliver");
		expect(calls).toEqual([{ id: "in_a", params: {}, options: { idempotencyKey: "deliver" } }]);
	});

	it("retrieves the PaymentIntent charge identity without expanding the charge", async () => {
		const { client, calls } = stripeFixture();
		expect(await client.retrievePaymentIntent("pi_123")).toMatchObject({
			id: "pi_123",
			latest_charge: "ch_123",
		});
		expect(calls).toEqual([{ method: "paymentIntents.retrieve", id: "pi_123" }]);
	});

	it("finds the invoice a PaymentIntent settled through its invoice payment", async () => {
		const { calls, stripe } = stripeFixture();
		const invoices: Array<string | { id: string }> = ["in_123", { id: "in_expanded" }];
		const client = new StripeBillingClient(buildStripeConfig(stripeEnv), {
			...stripe,
			invoicePayments: {
				list(params: Stripe.InvoicePaymentListParams) {
					calls.push({ method: "invoicePayments.list", params });
					const invoice = invoices.shift();
					return Promise.resolve({
						data: invoice === undefined ? [] : [{ invoice }],
					} as Stripe.ApiList<Stripe.InvoicePayment>);
				},
			},
		});

		expect(await client.findInvoiceIdForPaymentIntent("pi_123")).toBe("in_123");
		expect(await client.findInvoiceIdForPaymentIntent("pi_123")).toBe("in_expanded");
		expect(await client.findInvoiceIdForPaymentIntent("pi_one_time")).toBeNull();
		expect(calls[0]).toEqual({
			method: "invoicePayments.list",
			params: { payment: { type: "payment_intent", payment_intent: "pi_123" }, limit: 1 },
		});
		await expect(stripeFixture().client.findInvoiceIdForPaymentIntent("pi_123")).rejects.toThrow(
			"Invoice payments are unavailable",
		);
	});

	it("builds config from Stripe env", () => {
		const config = buildStripeConfig(stripeEnv);

		expect(config.secretKey).toBe("sk_test_123");
		expect(config.webhookSecret).toBe("whsec_123");
		expect(config).toMatchObject({ apiVersion: "2026-09-30.endive" });
	});

	it("creates customers with billing account metadata without requiring an email", async () => {
		const { calls, client } = stripeFixture();

		const customer = await client.createCustomer({
			billingAccountId: "user_1",
			email: null,
		});

		expect(customer.id).toBe("cus_123");
		expect(calls).toEqual([
			{
				method: "customers.create",
				params: {
					email: undefined,
					metadata: { billingAccountId: "user_1" },
				},
			},
		]);
	});

	it("preserves unscoped customer keys and isolates explicit project scopes", async () => {
		const { client, requestOptions } = stripeFixture();
		const input = { billingAccountId: "user_1", email: "reader@example.com" };
		await client.createCustomer(input);
		await client.createCustomer({ ...input, idempotencyScope: null });
		await client.createCustomer({ ...input, idempotencyScope: "project_a" });
		await client.createCustomer({ ...input, idempotencyScope: "project_b" });
		const keys = requestOptions.map((call) => call.options?.idempotencyKey);
		const legacyHash = createHash("sha256")
			.update('{"email":"reader@example.com","metadata":{"billingAccountId":"user_1"}}')
			.digest("hex");
		expect(keys[0]).toBe(`quotum-api:customers:create:${legacyHash}`);
		expect(keys[1]).toBe(keys[0]);
		expect(new Set([keys[0], keys[2], keys[3]]).size).toBe(3);
	});

	it("changes the customer key only for an account whose customer was unlinked", async () => {
		const { client, requestOptions } = stripeFixture();
		const input = { billingAccountId: "user_1", email: "reader@example.com" };
		await client.createCustomer(input);
		await client.createCustomer({ ...input, linkGeneration: 0 });
		await client.createCustomer({ ...input, linkGeneration: 1 });
		await client.createCustomer({ ...input, linkGeneration: 2 });
		await client.createCustomer({ ...input, idempotencyScope: "project_a" });
		await client.createCustomer({ ...input, idempotencyScope: "project_a", linkGeneration: 1 });
		const keys = requestOptions.map((call) => call.options?.idempotencyKey);

		// Stripe replays a creation for a day; a new key is what gets the account a new customer.
		expect(keys[1]).toBe(keys[0]);
		expect(new Set(keys).size).toBe(5);
	});

	it("passes Checkout Session creation params through to Stripe", async () => {
		const { calls, client } = stripeFixture();
		const params = {
			mode: "payment",
			line_items: [{ price: "price_123", quantity: 1 }],
			success_url: stripeEnv.checkoutSuccessUrl,
			cancel_url: stripeEnv.checkoutCancelUrl,
		} satisfies Stripe.Checkout.SessionCreateParams;

		const session = await client.createCheckoutSession(params);

		expect(session.id).toBe("cs_123");
		expect(calls).toEqual([{ method: "checkout.sessions.create", params }]);
	});

	it("passes Billing Portal Session creation params through to Stripe", async () => {
		const { calls, client } = stripeFixture();
		const params = {
			customer: "cus_123",
			return_url: stripeEnv.portalReturnUrl,
		} satisfies Stripe.BillingPortal.SessionCreateParams;

		const session = await client.createPortalSession(params);

		expect(session.id).toBe("bps_123");
		expect(calls).toEqual([{ method: "billingPortal.sessions.create", params }]);
	});

	it("uses stable customer and unique operation idempotency keys on Stripe create calls", async () => {
		const { client, requestOptions } = stripeFixture();

		await client.createCustomer({ billingAccountId: "user_1", email: "reader@example.com" });
		await client.createCheckoutSession({
			mode: "payment",
			line_items: [{ price: "price_123", quantity: 1 }],
			success_url: stripeEnv.checkoutSuccessUrl,
			cancel_url: stripeEnv.checkoutCancelUrl,
			client_reference_id: "user_1",
		});
		await client.createPortalSession({
			customer: "cus_123",
			return_url: stripeEnv.portalReturnUrl,
		});
		await client.createCheckoutSession({
			mode: "payment",
			line_items: [{ price: "price_123", quantity: 1 }],
			success_url: stripeEnv.checkoutSuccessUrl,
			cancel_url: stripeEnv.checkoutCancelUrl,
			client_reference_id: "user_1",
		});

		expect(requestOptions).toEqual([
			{
				method: "customers.create",
				options: { idempotencyKey: expect.stringMatching(/^quotum-api:customers:create:/) },
			},
			{
				method: "checkout.sessions.create",
				options: {
					idempotencyKey: expect.stringMatching(/^quotum-api:checkout-sessions:create:/),
				},
			},
			{
				method: "billingPortal.sessions.create",
				options: {
					idempotencyKey: expect.stringMatching(/^quotum-api:portal-sessions:create:/),
				},
			},
			{
				method: "checkout.sessions.create",
				options: {
					idempotencyKey: expect.stringMatching(/^quotum-api:checkout-sessions:create:/),
				},
			},
		]);
		expect(requestOptions[1]?.options?.idempotencyKey).not.toBe(
			requestOptions[3]?.options?.idempotencyKey,
		);
	});

	it("retrieves Checkout Sessions with payment and subscription expansions", async () => {
		const { calls, client } = stripeFixture();

		const session = await client.retrieveCheckoutSession("cs_123");

		expect(session.id).toBe("cs_123");
		expect(calls).toEqual([
			{
				method: "checkout.sessions.retrieve",
				sessionId: "cs_123",
				params: { expand: ["payment_intent", "subscription"] },
			},
		]);
	});

	it("expands Checkout items and the latest charge for credit fulfillment", async () => {
		const { calls, client } = stripeFixture();
		await client.retrieveCheckoutSession("cs_pack", true);
		expect(calls).toEqual([
			{
				method: "checkout.sessions.retrieve",
				sessionId: "cs_pack",
				params: { expand: ["payment_intent.latest_charge", "line_items"] },
			},
		]);
	});

	it("retrieves subscriptions with latest invoice expansion", async () => {
		const { calls, client } = stripeFixture();

		const subscription = await client.retrieveSubscription("sub_123");

		expect(subscription.id).toBe("sub_123");
		expect(calls).toEqual([
			{
				method: "subscriptions.retrieve",
				subscriptionId: "sub_123",
				params: { expand: ["latest_invoice"] },
			},
		]);
	});

	it("lists every customer subscription page, including canceled subscriptions", async () => {
		const { stripe } = stripeFixture();
		const calls: Stripe.SubscriptionListParams[] = [];
		const recent = Array.from(
			{ length: 100 },
			(_, index) =>
				({
					id: `sub_recent_${index}`,
					customer: "cus_123",
					status: "canceled",
				}) satisfies DeepPartial<Stripe.Subscription>,
		);
		const original = {
			id: "sub_original",
			customer: "cus_123",
			status: "active",
			metadata: { quotumPaymentSetupId: "setup_1" },
		} satisfies DeepPartial<Stripe.Subscription>;
		const client = new StripeBillingClient(buildStripeConfig(stripeEnv), {
			...stripe,
			subscriptions: {
				...stripe.subscriptions,
				async list(params) {
					calls.push(params);
					const firstPage = params.starting_after === undefined;
					return {
						object: "list",
						url: "/v1/subscriptions",
						data: (firstPage ? recent : [original]) as Stripe.Subscription[],
						has_more: firstPage,
					};
				},
			},
		});

		const subscriptions = await client.listCustomerSubscriptions("cus_123");
		expect(subscriptions).toHaveLength(101);
		expect(subscriptions.at(-1)).toEqual(original);
		expect(calls).toEqual([
			{ customer: "cus_123", status: "all", limit: 100 },
			{ customer: "cus_123", status: "all", limit: 100, starting_after: "sub_recent_99" },
		]);
	});

	it("fails recovery when a later subscription page cannot be read", async () => {
		const { stripe } = stripeFixture();
		const client = new StripeBillingClient(buildStripeConfig(stripeEnv), {
			...stripe,
			subscriptions: {
				...stripe.subscriptions,
				async list(params) {
					if (params.starting_after !== undefined) throw new Error("Stripe listing unavailable");
					return {
						object: "list",
						url: "/v1/subscriptions",
						data: [{ id: "sub_recent" }] as Stripe.Subscription[],
						has_more: true,
					};
				},
			},
		});
		await expect(client.listCustomerSubscriptions("cus_123")).rejects.toThrow(
			"Stripe listing unavailable",
		);
	});

	it.each(["empty", "repeated"])(
		"rejects a %s subscription pagination cursor",
		async (pageKind) => {
			const { stripe } = stripeFixture();
			const client = new StripeBillingClient(buildStripeConfig(stripeEnv), {
				...stripe,
				subscriptions: {
					...stripe.subscriptions,
					async list() {
						return {
							object: "list",
							url: "/v1/subscriptions",
							data: (pageKind === "empty" ? [] : [{ id: "sub_recent" }]) as Stripe.Subscription[],
							has_more: true,
						};
					},
				},
			});
			await expect(client.listCustomerSubscriptions("cus_123")).rejects.toThrow(
				"Stripe subscription pagination did not advance",
			);
		},
	);

	it("constructs webhook events with the configured webhook secret", async () => {
		const { calls, client, event } = stripeFixture();

		const result = await client.constructWebhookEvent("raw", "sig");

		expect(result).toBe(event);
		expect(calls).toEqual([
			{
				method: "webhooks.constructEvent",
				rawBody: "raw",
				signature: "sig",
				secret: "whsec_123",
			},
		]);
	});

	it("prefers async webhook event construction when the Stripe client provides it", async () => {
		const { asyncEvent, calls, client } = stripeFixture({ asyncWebhook: true });

		const result = await client.constructWebhookEvent("raw", "sig");

		expect(result).toBe(asyncEvent);
		expect(calls).toEqual([
			{
				method: "webhooks.constructEventAsync",
				rawBody: "raw",
				signature: "sig",
				secret: "whsec_123",
			},
		]);
	});

	it("verifies webhook signatures with Stripe.webhooks.generateTestHeaderString", async () => {
		const secret = "whsec_unit";
		const payload = JSON.stringify({
			id: "evt_unit",
			object: "event",
			api_version: "2026-01-28.clover",
			created: 1_780_185_600,
			type: "checkout.session.completed",
			livemode: false,
			pending_webhooks: 1,
			request: { id: null, idempotency_key: null },
			data: { object: { id: "cs_unit", object: "checkout.session" } },
		});
		const client = new StripeBillingClient(
			buildStripeConfig({
				...stripeEnv,
				secretKey: "sk_test_unit",
				webhookSecret: secret,
			}),
		);
		const header = await stripeTestHeader(payload, secret);
		const event = await client.constructWebhookEvent(payload, header);
		expect(event.id).toBe("evt_unit");
		expect(event.type).toBe("checkout.session.completed");

		const signatureMismatch = {
			type: "StripeSignatureVerificationError",
			message: expect.stringContaining("No signatures found matching the expected signature"),
		};
		const tampered = header.replace(/v1=([0-9a-f]+)$/i, (_match, hex: string) => {
			const last = hex.at(-1) ?? "0";
			return `v1=${hex.slice(0, -1)}${last === "0" ? "1" : "0"}`;
		});
		await expect(client.constructWebhookEvent(payload, tampered)).rejects.toMatchObject(
			signatureMismatch,
		);

		const stale = await stripeTestHeader(payload, secret, {
			timestamp: Math.floor(Date.now() / 1000) - 400,
		});
		await expect(client.constructWebhookEvent(payload, stale)).rejects.toMatchObject({
			type: "StripeSignatureVerificationError",
			message: expect.stringMatching(/tolerance/i),
		});

		const wrongSecret = await stripeTestHeader(payload, "whsec_other");
		await expect(client.constructWebhookEvent(payload, wrongSecret)).rejects.toMatchObject(
			signatureMismatch,
		);

		await expect(client.constructWebhookEvent(`${payload} `, header)).rejects.toMatchObject(
			signatureMismatch,
		);

		const valid = await stripeTestHeader(payload, secret);
		const invalidV1 = valid.replace(/v1=([0-9a-f]+)/i, (_match, hex: string) => {
			const last = hex.at(-1) ?? "0";
			return `v1=${hex.slice(0, -1)}${last === "0" ? "1" : "0"}`;
		});
		const rotated = `${invalidV1},${valid.match(/v1=[0-9a-f]+/i)?.[0]}`;
		const rotatedEvent = await client.constructWebhookEvent(payload, rotated);
		expect(rotatedEvent.id).toBe("evt_unit");
	});
});

async function stripeTestHeader(
	payload: string,
	secret: string,
	options: { timestamp?: number } = {},
): Promise<string> {
	try {
		return Stripe.webhooks.generateTestHeaderString({ payload, secret, ...options });
	} catch {
		return await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret, ...options });
	}
}
