import { createHash, randomUUID } from "node:crypto";
import Stripe from "stripe";
import type { StripeBillingEnv } from "../../env";
import { canonicalJson } from "../../shared/canonical-json";

export const STRIPE_API_VERSION = "2026-09-30.endive" as const;

export interface StripeBillingConfig extends StripeBillingEnv {
	apiVersion: typeof STRIPE_API_VERSION;
}

interface StripeClientLike {
	prices?: Pick<Stripe["prices"], "retrieve">;
	paymentIntents: { retrieve(id: string): Promise<Stripe.PaymentIntent> };
	invoicePayments?: {
		list(params: Stripe.InvoicePaymentListParams): Promise<Stripe.ApiList<Stripe.InvoicePayment>>;
	};
	customers: {
		create(
			params: Stripe.CustomerCreateParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Customer>;
		retrieve?(
			customerId: string,
			params?: Stripe.CustomerRetrieveParams,
		): Promise<Stripe.Customer | Stripe.DeletedCustomer>;
		update?(
			customerId: string,
			params: Stripe.CustomerUpdateParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Customer>;
	};
	setupIntents?: {
		retrieve(
			setupIntentId: string,
			params?: Stripe.SetupIntentRetrieveParams,
		): Promise<Stripe.SetupIntent>;
	};
	checkout: {
		sessions: {
			list?: Stripe["checkout"]["sessions"]["list"];
			create(
				params: Stripe.Checkout.SessionCreateParams,
				options?: Stripe.RequestOptions,
			): Promise<Stripe.Checkout.Session>;
			expire?(sessionId: string): Promise<Stripe.Checkout.Session>;
			retrieve(
				sessionId: string,
				params: Stripe.Checkout.SessionRetrieveParams,
			): Promise<Stripe.Checkout.Session>;
		};
	};
	billingPortal: {
		sessions: {
			create(
				params: Stripe.BillingPortal.SessionCreateParams,
				options?: Stripe.RequestOptions,
			): Promise<Stripe.BillingPortal.Session>;
		};
	};
	subscriptionSchedules?: Pick<
		Stripe["subscriptionSchedules"],
		"create" | "update" | "retrieve" | "release" | "list"
	>;
	subscriptionItems?: {
		list(
			params: Stripe.SubscriptionItemListParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.ApiList<Stripe.SubscriptionItem>>;
	};
	subscriptions: {
		retrieve(
			subscriptionId: string,
			params: Stripe.SubscriptionRetrieveParams,
		): Promise<Stripe.Subscription>;
		update?(
			subscriptionId: string,
			params: Stripe.SubscriptionUpdateParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Subscription>;
		cancel?(
			subscriptionId: string,
			params?: Stripe.SubscriptionCancelParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Subscription>;
		create?(
			params: Stripe.SubscriptionCreateParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Subscription>;
		list?(params: Stripe.SubscriptionListParams): Promise<Stripe.ApiList<Stripe.Subscription>>;
	};
	invoices?: {
		list?: Stripe["invoices"]["list"];
		createPreview?: Stripe["invoices"]["createPreview"];
		listLineItems?(
			invoiceId: string,
			options: { limit: number },
			requestOptions?: Stripe.RequestOptions,
		): AsyncIterable<Stripe.InvoiceLineItem>;
		retrieve?(invoiceId: string, params?: Stripe.InvoiceRetrieveParams): Promise<Stripe.Invoice>;
		search?(
			params: Stripe.InvoiceSearchParams,
			options?: Stripe.RequestOptions,
		): Promise<{ data: Stripe.Invoice[]; has_more: boolean }>;
		create(
			params: Stripe.InvoiceCreateParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Invoice>;
		addLines(
			invoiceId: string,
			params: Stripe.InvoiceAddLinesParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Invoice>;
		sendInvoice?(
			id: string,
			params?: Stripe.InvoiceSendInvoiceParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Invoice>;
		finalizeInvoice(
			invoiceId: string,
			params?: Stripe.InvoiceFinalizeInvoiceParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Invoice>;
		pay(
			invoiceId: string,
			params?: Stripe.InvoicePayParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Invoice>;
		voidInvoice?(
			invoiceId: string,
			params?: Stripe.InvoiceVoidInvoiceParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Invoice>;
	};
	refunds?: {
		create(
			params: Stripe.RefundCreateParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Refund>;
		list(params: Stripe.RefundListParams): Promise<Stripe.ApiList<Stripe.Refund>>;
	};
	coupons?: {
		create(
			params: Stripe.CouponCreateParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.Coupon>;
		retrieve(couponId: string): Promise<Stripe.Coupon>;
	};
	promotionCodes?: {
		create(
			params: Stripe.PromotionCodeCreateParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.PromotionCode>;
		update(
			promotionCodeId: string,
			params: Stripe.PromotionCodeUpdateParams,
			options?: Stripe.RequestOptions,
		): Promise<Stripe.PromotionCode>;
		list(params: Stripe.PromotionCodeListParams): Promise<Stripe.ApiList<Stripe.PromotionCode>>;
	};
	webhooks: {
		constructEvent(rawBody: string, signature: string, secret: string): Stripe.Event;
		constructEventAsync?(rawBody: string, signature: string, secret: string): Promise<Stripe.Event>;
	};
}

export function buildStripeConfig(env: StripeBillingEnv): StripeBillingConfig {
	return { ...env, apiVersion: STRIPE_API_VERSION };
}

export class StripeBillingClient {
	private readonly stripe: StripeClientLike;
	get prices() {
		return this.stripe.prices;
	}
	get schedules() {
		return this.stripe.subscriptionSchedules;
	}

	constructor(
		private readonly config: StripeBillingConfig,
		stripe: StripeClientLike = new Stripe(config.secretKey, { apiVersion: config.apiVersion }),
	) {
		this.stripe = stripe;
	}

	createCustomer(input: {
		billingAccountId: string;
		email: string | null;
		/** Scopes the idempotency key to one tenant, so two projects never share a created customer. */
		idempotencyScope?: string | null;
		/**
		 * How many times an operator has unlinked this account's customer. Stripe replays a creation
		 * for a day, so without it an unlinked account would be handed the customer it just lost.
		 */
		linkGeneration?: number;
	}): Promise<Stripe.Customer> {
		const params: Stripe.CustomerCreateParams = {
			email: input.email ?? undefined,
			metadata: { billingAccountId: input.billingAccountId },
		};
		const request =
			input.idempotencyScope == null
				? params
				: {
						scope: input.idempotencyScope,
						params,
					};
		const generation = input.linkGeneration ?? 0;
		return this.stripe.customers.create(params, {
			// An account that was never unlinked keeps the key it always had.
			idempotencyKey: stripeIdempotencyKey(
				"customers:create",
				generation > 0 ? { generation, request } : request,
			),
		});
	}

	/** Points the customer's invoice default at a saved method; nothing else on the customer moves. */
	async updateCustomerDefaultPaymentMethod(input: {
		customerId: string;
		paymentMethodId: string;
		idempotencyKey: string;
	}): Promise<void> {
		if (this.stripe.customers.update === undefined) {
			throw new Error("Stripe customer updates are unavailable");
		}
		await this.stripe.customers.update(
			input.customerId,
			{ invoice_settings: { default_payment_method: input.paymentMethodId } },
			{ idempotencyKey: input.idempotencyKey },
		);
	}

	async retrieveSetupIntent(setupIntentId: string): Promise<Record<string, unknown>> {
		if (this.stripe.setupIntents === undefined) {
			throw new Error("Stripe setup intents are unavailable");
		}
		const setupIntent = await this.stripe.setupIntents.retrieve(setupIntentId, {
			expand: ["payment_method"],
		});
		return setupIntent as unknown as Record<string, unknown>;
	}

	/** The hosted setup session with its SetupIntent and saved method, as stored provider facts. */
	async retrieveSetupCheckoutSession(sessionId: string): Promise<Record<string, unknown>> {
		const session = await this.stripe.checkout.sessions.retrieve(sessionId, {
			expand: ["setup_intent", "setup_intent.payment_method"],
		});
		return session as unknown as Record<string, unknown>;
	}

	async retrieveDefaultPaymentMethod(customerId: string): Promise<string | null> {
		if (this.stripe.customers.retrieve === undefined) {
			throw new Error("Stripe customer retrieval is unavailable");
		}
		const customer = await this.stripe.customers.retrieve(customerId, {
			expand: ["invoice_settings.default_payment_method"],
		});
		if ("deleted" in customer && customer.deleted) return null;
		const paymentMethod = customer.invoice_settings.default_payment_method;
		if (typeof paymentMethod === "string") return paymentMethod;
		return paymentMethod?.id ?? null;
	}

	createCheckoutSession(params: Stripe.Checkout.SessionCreateParams, idempotencyKey?: string) {
		return this.stripe.checkout.sessions.create(params, {
			idempotencyKey: idempotencyKey ?? stripeOperationIdempotencyKey("checkout-sessions:create"),
		});
	}

	createPortalSession(params: Stripe.BillingPortal.SessionCreateParams) {
		return this.stripe.billingPortal.sessions.create(params, {
			idempotencyKey: stripeOperationIdempotencyKey("portal-sessions:create"),
		});
	}

	expireCheckoutSession(sessionId: string) {
		if (!this.stripe.checkout.sessions.expire)
			throw new Error("Checkout expiration is unavailable");
		return this.stripe.checkout.sessions.expire(sessionId);
	}

	retrievePaymentIntent(id: string) {
		return this.stripe.paymentIntents.retrieve(id);
	}

	/**
	 * The pinned API no longer names the invoice on a PaymentIntent, charge or refund; the invoice
	 * payment that references the PaymentIntent does.
	 * https://docs.stripe.com/changelog/basil/2025-03-31/add-support-for-multiple-partial-payments-on-invoices
	 */
	async findInvoiceIdForPaymentIntent(paymentIntentId: string): Promise<string | null> {
		if (!this.stripe.invoicePayments) throw new Error("Invoice payments are unavailable");
		const payments = await this.stripe.invoicePayments.list({
			payment: { type: "payment_intent", payment_intent: paymentIntentId },
			limit: 1,
		});
		const invoice = payments.data[0]?.invoice;
		return typeof invoice === "string" ? invoice : (invoice?.id ?? null);
	}

	/**
	 * The PaymentIntent that paid an invoice, or null when none did. This is the inverse of
	 * {@link findInvoiceIdForPaymentIntent}: a refund draws on the PaymentIntent, and the pinned API no
	 * longer names it on the invoice.
	 */
	async findPaymentIntentForInvoice(invoiceId: string): Promise<string | null> {
		if (!this.stripe.invoicePayments) throw new Error("Invoice payments are unavailable");
		const payments = await this.stripe.invoicePayments.list({
			invoice: invoiceId,
			status: "paid",
			limit: 1,
		});
		const payment = payments.data[0]?.payment;
		if (payment?.type !== "payment_intent") return null;
		const intent = payment.payment_intent;
		return typeof intent === "string" ? intent : (intent?.id ?? null);
	}

	/**
	 * Returns money for a PaymentIntent. The idempotency key makes a repeated call within Stripe's
	 * retention window answer with the refund the first call created.
	 */
	createRefund(
		params: { paymentIntentId: string; amountMinor: number; metadata: Record<string, string> },
		idempotencyKey: string,
	) {
		if (this.stripe.refunds === undefined) throw new Error("Stripe refunds are unavailable");
		return this.stripe.refunds.create(
			{
				payment_intent: params.paymentIntentId,
				amount: params.amountMinor,
				reason: "requested_by_customer",
				metadata: params.metadata,
			},
			{ idempotencyKey },
		);
	}

	/** Every refund of a PaymentIntent, newest first; used to find one whose creation was not seen. */
	async listPaymentIntentRefunds(paymentIntentId: string) {
		if (this.stripe.refunds === undefined) throw new Error("Stripe refunds are unavailable");
		const refunds = await this.stripe.refunds.list({
			payment_intent: paymentIntentId,
			limit: 100,
		});
		return refunds.data;
	}

	async findPlanCheckoutSessions(customer: string, attempt: string, since: number) {
		const sessions = this.stripe.checkout.sessions;
		if (!sessions.list) throw new Error("Checkout lookup unavailable");
		const found: string[] = [];
		for await (const s of sessions.list({
			customer,
			created: { gte: since, lte: since + 3600 },
			limit: 100,
		})) {
			if (s.metadata?.quotumPlanCheckoutId === attempt) found.push(s.id);
		}
		return found;
	}
	retrieveCheckoutSession(sessionId: string, includeLines = false) {
		return this.stripe.checkout.sessions.retrieve(sessionId, {
			expand: includeLines
				? ["payment_intent.latest_charge", "line_items"]
				: ["payment_intent", "subscription"],
		});
	}

	async previewPlanInvoice(params: Stripe.InvoiceCreatePreviewParams) {
		if (!this.stripe.invoices?.createPreview) throw new Error("Invoice estimate unavailable");
		const options = { timeout: 5000, maxNetworkRetries: 0 };
		const invoice = await this.stripe.invoices.createPreview(params, options);
		if (invoice.lines?.has_more && invoice.id && this.stripe.invoices.listLineItems) {
			const data: Stripe.InvoiceLineItem[] = [];
			for await (const row of this.stripe.invoices.listLineItems(
				invoice.id,
				{ limit: 100 },
				options,
			)) {
				if (data.length >= 100) return invoice;
				data.push(row);
			}
			return { ...invoice, lines: { ...invoice.lines, data, has_more: false } };
		}
		return invoice;
	}
	async hasOpenInvoice(customer: string) {
		if (!this.stripe.invoices?.list) throw new Error("Stripe invoice listing is unavailable");
		const page = await this.stripe.invoices.list({ customer, status: "open", limit: 1 });
		return page.data.length > 0 || page.has_more;
	}
	async retrieveSubscription(subscriptionId: string) {
		const subscription = await this.stripe.subscriptions.retrieve(subscriptionId, {
			expand: ["latest_invoice"],
		});
		if (subscription.items?.has_more && this.stripe.subscriptionItems?.list) {
			const data: Stripe.SubscriptionItem[] = [];
			let startingAfter: string | undefined;
			while (true) {
				const page = await this.stripe.subscriptionItems.list({
					subscription: subscriptionId,
					limit: 100,
					...(startingAfter === undefined ? {} : { starting_after: startingAfter }),
				});
				data.push(...page.data);
				if (!page.has_more) {
					return { ...subscription, items: { ...subscription.items, data, has_more: false } };
				}
				if (data.length >= 200) return subscription;
				const next = page.data.at(-1)?.id;
				if (next === undefined || next === startingAfter) {
					throw new Error("Stripe subscription item pagination did not advance");
				}
				startingAfter = next;
			}
		}
		return subscription;
	}

	async createSubscription(
		params: Stripe.SubscriptionCreateParams,
		idempotencyKey: string,
	): Promise<Record<string, unknown>> {
		if (this.stripe.subscriptions.create === undefined) {
			throw new Error("Stripe subscription creation is unavailable");
		}
		const subscription = await this.stripe.subscriptions.create(params, { idempotencyKey });
		return subscription as unknown as Record<string, unknown>;
	}

	async listCustomerSubscriptions(customerId: string): Promise<Array<Record<string, unknown>>> {
		if (this.stripe.subscriptions.list === undefined) {
			throw new Error("Stripe subscription listing is unavailable");
		}
		const subscriptions: Stripe.Subscription[] = [];
		let startingAfter: string | undefined;
		while (true) {
			const page = await this.stripe.subscriptions.list({
				customer: customerId,
				status: "all",
				limit: 100,
				...(startingAfter === undefined ? {} : { starting_after: startingAfter }),
			});
			subscriptions.push(...page.data);
			if (!page.has_more) return subscriptions as unknown as Array<Record<string, unknown>>;
			const next = page.data.at(-1)?.id;
			if (next === undefined || next === startingAfter) {
				throw new Error("Stripe subscription pagination did not advance");
			}
			startingAfter = next;
		}
	}

	/** The subscription's current discounts, so an update can keep them when adding a coupon. */
	async retrieveSubscriptionDiscounts(
		subscriptionId: string,
	): Promise<Array<{ id: string; couponId: string | null }>> {
		const subscription = await this.stripe.subscriptions.retrieve(subscriptionId, {
			expand: ["discounts"],
		});
		return subscription.discounts.flatMap((discount) =>
			typeof discount === "string"
				? [{ id: discount, couponId: null }]
				: [
						{
							id: discount.id,
							couponId:
								typeof discount.source.coupon === "string"
									? discount.source.coupon
									: (discount.source.coupon?.id ?? null),
						},
					],
		);
	}

	updateSubscription(
		subscriptionId: string,
		params: Stripe.SubscriptionUpdateParams,
		idempotencyKey: string,
	) {
		if (this.stripe.subscriptions.update === undefined)
			throw new Error("Stripe subscription updates are unavailable");
		return this.stripe.subscriptions.update(subscriptionId, params, { idempotencyKey });
	}

	/**
	 * Ends the subscription now. Quotum asks for no proration credit and no closing invoice: an
	 * immediate cancellation ends access without refunding the paid period, and postpaid usage in
	 * the open period settles on its own window rather than being pulled forward.
	 */
	cancelSubscription(subscriptionId: string, idempotencyKey: string) {
		if (this.stripe.subscriptions.cancel === undefined)
			throw new Error("Stripe subscription cancellation is unavailable");
		return this.stripe.subscriptions.cancel(
			subscriptionId,
			{ prorate: false, invoice_now: false },
			{ idempotencyKey },
		);
	}

	async retrieveInvoice(invoiceId: string) {
		if (!this.stripe.invoices?.retrieve) throw new Error("Stripe invoice recovery is unavailable");
		const invoice = await this.stripe.invoices.retrieve(invoiceId, { expand: ["payments"] });
		if (invoice.lines?.has_more && this.stripe.invoices.listLineItems) {
			const data: Stripe.InvoiceLineItem[] = [];
			for await (const row of this.stripe.invoices.listLineItems(invoiceId, { limit: 100 })) {
				if (data.length >= 100) throw new Error("Usage pricing lines exceed the reviewed limit");
				data.push(row);
			}
			return { ...invoice, lines: { ...invoice.lines, data, has_more: false } };
		}
		return invoice;
	}

	/** Finds invoices carrying every given metadata entry, used once an idempotency key may have expired. */
	async findInvoicesByMetadata(
		metadata: Record<string, string>,
	): Promise<Record<string, unknown>[]> {
		if (!this.stripe.invoices?.search) throw new Error("Stripe invoice search is unavailable");
		const query = Object.entries(metadata)
			.map(
				([key, value]) =>
					`metadata['${key}']:'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`,
			)
			.join(" AND ");
		const result = await this.stripe.invoices.search({ query, limit: 10 });
		if (result.has_more) throw new Error("Stripe invoice search returned an incomplete result");
		return result.data as unknown as Record<string, unknown>[];
	}

	createInvoice(params: Stripe.InvoiceCreateParams, idempotencyKey: string) {
		if (this.stripe.invoices === undefined) throw new Error("Stripe invoices are unavailable");
		return this.stripe.invoices.create(params, { idempotencyKey });
	}

	addInvoiceLines(invoiceId: string, params: Stripe.InvoiceAddLinesParams, idempotencyKey: string) {
		if (this.stripe.invoices === undefined) throw new Error("Stripe invoices are unavailable");
		return this.stripe.invoices.addLines(invoiceId, params, { idempotencyKey });
	}

	sendInvoice(invoiceId: string, idempotencyKey: string) {
		if (!this.stripe.invoices?.sendInvoice) throw new Error("Invoice delivery is unavailable");
		return this.stripe.invoices.sendInvoice(invoiceId, {}, { idempotencyKey });
	}
	finalizeInvoice(invoiceId: string, idempotencyKey: string) {
		if (this.stripe.invoices === undefined) throw new Error("Stripe invoices are unavailable");
		return this.stripe.invoices.finalizeInvoice(invoiceId, {}, { idempotencyKey });
	}

	payInvoice(invoiceId: string, idempotencyKey: string) {
		if (this.stripe.invoices === undefined) throw new Error("Stripe invoices are unavailable");
		return this.stripe.invoices.pay(
			invoiceId,
			{ expand: ["payments.data.payment.payment_intent"] },
			{ idempotencyKey },
		);
	}

	voidInvoice(invoiceId: string, idempotencyKey: string) {
		if (this.stripe.invoices?.voidInvoice === undefined) {
			throw new Error("Stripe invoice voiding is unavailable");
		}
		return this.stripe.invoices.voidInvoice(invoiceId, {}, { idempotencyKey });
	}

	createCoupon(params: Stripe.CouponCreateParams, idempotencyKey: string) {
		if (this.stripe.coupons === undefined) throw new Error("Stripe coupons are unavailable");
		return this.stripe.coupons.create(params, { idempotencyKey });
	}

	retrieveCoupon(couponId: string) {
		if (this.stripe.coupons === undefined) throw new Error("Stripe coupons are unavailable");
		return this.stripe.coupons.retrieve(couponId);
	}

	createPromotionCode(params: Stripe.PromotionCodeCreateParams, idempotencyKey: string) {
		if (this.stripe.promotionCodes === undefined) {
			throw new Error("Stripe promotion codes are unavailable");
		}
		return this.stripe.promotionCodes.create(params, { idempotencyKey });
	}

	updatePromotionCode(
		promotionCodeId: string,
		params: Stripe.PromotionCodeUpdateParams,
		idempotencyKey: string,
	) {
		if (this.stripe.promotionCodes === undefined) {
			throw new Error("Stripe promotion codes are unavailable");
		}
		return this.stripe.promotionCodes.update(promotionCodeId, params, { idempotencyKey });
	}

	async findPromotionCodes(input: { code: string; coupon: string }) {
		if (this.stripe.promotionCodes === undefined) {
			throw new Error("Stripe promotion codes are unavailable");
		}
		const page = await this.stripe.promotionCodes.list({
			code: input.code,
			coupon: input.coupon,
			limit: 10,
		});
		return page.data;
	}

	async constructWebhookEvent(rawBody: string, signature: string): Promise<Stripe.Event> {
		if (this.stripe.webhooks.constructEventAsync !== undefined) {
			return await this.stripe.webhooks.constructEventAsync(
				rawBody,
				signature,
				this.config.webhookSecret,
			);
		}

		return this.stripe.webhooks.constructEvent(rawBody, signature, this.config.webhookSecret);
	}
}

function stripeOperationIdempotencyKey(scope: string): string {
	return `quotum-api:${scope}:${randomUUID()}`;
}

function stripeIdempotencyKey(scope: string, params: unknown): string {
	return `quotum-api:${scope}:${createHash("sha256").update(canonicalJson(params)).digest("hex")}`;
}
