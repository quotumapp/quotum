import type Stripe from "stripe";
import { BillingError } from "../../billing/errors";
import type { Attempt, CheckoutStore, Selection } from "../../db/repository/plan-checkouts";
import { finished } from "../../db/repository/plan-checkouts";
import type { StripeBillingServiceDependencies } from "./service";

export type CheckoutCommand =
	| { kind: "purchase"; account: string; actor: string; id: string; key: string }
	| { kind: "start"; account: string; actor: string; key: string; input: Selection }
	| {
			kind: "resume" | "expire" | "reconcile" | "poll";
			id: string;
			account?: string;
			purchase?: boolean;
			actor?: string;
	  };
type Context = {
	dependencies: StripeBillingServiceDependencies;
	store: CheckoutStore;
	success: string;
	cancel: string;
	customer: (account: string) => Promise<string>;
	credit: (session: Record<string, unknown>, id: string) => Promise<void>;
	activate: (subscription: Record<string, unknown>, id: string, readAt: Date) => Promise<void>;
};
function checkoutLink(value: string | null | undefined) {
	if (!value?.startsWith("https://") || /\s|\\/.test(value)) return null;
	try {
		const link = new URL(value);
		return link.hostname && !link.username && !link.password ? value : null;
	} catch {
		return null;
	}
}

export function receipt(row: Attempt, actor?: string, url?: string | null) {
	const own = actor === row.actor;
	return {
		id: row.id,
		...(row.terms.purchase ? { offer: row.terms.purchase.offer } : {}),
		planKey: row.terms.planKey,
		version: row.terms.version,
		status: row.status,
		expiresAt: new Date(row.expires_at).toISOString(),
		canResume: own && row.status === "open",
		url: own && row.status === "open" ? checkoutLink(url) : null,
	};
}
const object = (x: unknown): Record<string, unknown> =>
	x !== null && typeof x === "object" ? (x as Record<string, unknown>) : {};
const id = (x: unknown) =>
	typeof x === "string" ? x : typeof object(x).id === "string" ? String(object(x).id) : undefined;
export function marker(raw: unknown) {
	const data = object(raw);
	const parent = object(object(data.parent).subscription_details);
	const value =
		object(data.metadata).quotumPlanCheckoutId ??
		object(parent.metadata).quotumPlanCheckoutId ??
		object(object(data.subscription_details).metadata).quotumPlanCheckoutId;
	return typeof value === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
		? value
		: undefined;
}
function params(row: Attempt): Stripe.Checkout.SessionCreateParams {
	const t = row.terms;
	const first = t.lines[0];
	if (!first || !row.stripe_customer) throw new Error("Missing checkout terms");
	const credit = t.purchase?.offer.kind === "credit_pack";
	const metadata = {
		quotumPlanCheckoutId: row.id,
		billingAccountId: row.account,
		productKey: t.planKey,
		...(credit
			? { purchaseKind: "consumable" }
			: {
					planKey: t.planKey,
					planVersionId: String(row.plan_version_id),
					purchaseKind: "subscription",
				}),
		billingEnvironment: "web",
		externalPriceId: first.price,
		externalProductId: first.product,
	};
	return {
		customer: row.stripe_customer,
		mode: credit ? "payment" : "subscription",
		client_reference_id: row.account,
		metadata,
		success_url: t.success,
		cancel_url: t.cancel,
		expires_at: Math.floor(new Date(row.expires_at).getTime() / 1000),
		allowed_payment_method_types: ["card"],
		adaptive_pricing: { enabled: false },
		line_items: t.lines.map((l) => ({ price: l.price, quantity: l.quantity })),
		...(t.tax
			? {
					automatic_tax: { enabled: true },
					tax_id_collection: { enabled: true },
					customer_update: { address: "auto", name: "auto" },
				}
			: {}),
		...(t.trialDays && !t.card ? { payment_method_collection: "if_required" } : {}),
		...(credit
			? { payment_intent_data: { metadata } }
			: {
					subscription_data: {
						metadata,
						...(t.trialDays
							? {
									trial_period_days: t.trialDays,
									trial_settings: { end_behavior: { missing_payment_method: t.trialEnd } },
								}
							: {}),
					},
				}),
	};
}
// Validate the binding before any Checkout write. A retired price can still fulfill
// a session created earlier, so recovery uses the stored terms after binding.
async function pricesMatch(
	row: Attempt,
	prices: StripeBillingServiceDependencies["client"]["prices"],
) {
	if (!prices) return false;
	const lines = row.terms.lines;
	for (let offset = 0; offset < lines.length; offset += 4) {
		const verified = await Promise.all(
			lines.slice(offset, offset + 4).map(async (line) => {
				const price = await prices.retrieve(
					line.price,
					{},
					{ timeout: 5000, maxNetworkRetries: 0 },
				);
				const months = line.interval === "quarter" ? 3 : line.interval === "semi_annual" ? 6 : 1;
				return (
					price.active &&
					price.id === line.price &&
					id(price.product) === line.product &&
					price.currency.toUpperCase() === row.terms.currency.toUpperCase() &&
					price.unit_amount === line.amount &&
					(!row.terms.purchase || price.billing_scheme === "per_unit") &&
					!price.transform_quantity &&
					(row.terms.purchase?.offer.kind === "credit_pack"
						? price.type === "one_time" && !price.recurring
						: price.recurring?.interval === (months > 1 ? "month" : line.interval) &&
							price.recurring.interval_count === months * line.count &&
							price.recurring.usage_type === "licensed")
				);
			}),
		);
		if (verified.some((value) => !value)) return false;
	}
	return true;
}
export function matchesSubscription(row: Attempt, sub: Record<string, unknown>) {
	const items = object(sub.items),
		data = items.data;
	if (
		!Array.isArray(data) ||
		items.has_more ||
		data.length !== row.terms.lines.length ||
		marker(sub) !== row.id ||
		id(sub.customer) !== row.stripe_customer
	)
		return false;
	const remaining = row.terms.lines.slice();
	for (const item of data) {
		const price = object(item.price);
		const index = remaining.findIndex(
			(l) =>
				l.price === price.id &&
				l.product === id(price.product) &&
				l.quantity === item.quantity &&
				l.amount === price.unit_amount &&
				String(price.currency).toLowerCase() === row.terms.currency.toLowerCase(),
		);
		if (index < 0) return false;
		remaining.splice(index, 1);
	}
	return true;
}
// Each purchase is a single fixed-price item without discounts or shipping.
// Automatic tax can be included in the listed price or added at Checkout.
function purchaseTotal(row: Attempt, session: Record<string, unknown>) {
	const line = row.terms.lines[0];
	const details = object(session.total_details);
	const tax = object(session.automatic_tax);
	const total = session.amount_total;
	if (
		!line ||
		row.terms.lines.length !== 1 ||
		line.quantity !== 1 ||
		session.currency !== row.terms.currency.toLowerCase() ||
		session.amount_subtotal !== line.amount ||
		typeof total !== "number" ||
		!Number.isSafeInteger(total) ||
		total < line.amount ||
		(details.amount_discount ?? 0) !== 0 ||
		(details.amount_shipping ?? 0) !== 0
	)
		return false;
	if (!row.terms.tax)
		return total === line.amount && !tax.enabled && (details.amount_tax ?? 0) === 0;
	const amount = details.amount_tax;
	return (
		tax.enabled === true &&
		tax.status === "complete" &&
		typeof amount === "number" &&
		Number.isSafeInteger(amount) &&
		amount >= 0 &&
		amount <= total &&
		(total === line.amount || total - line.amount === amount)
	);
}

export function verifiedStart(
	row: Attempt,
	session: Record<string, unknown>,
	sub: Record<string, unknown>,
) {
	const invoice = object(sub.latest_invoice);
	if (
		!matchesSubscription(row, sub) ||
		session.status !== "complete" ||
		!id(sub) ||
		id(session.subscription) !== id(sub) ||
		!id(invoice) ||
		(session.invoice != null && id(session.invoice) !== id(invoice)) ||
		(row.invoice_id !== null && row.invoice_id !== id(invoice)) ||
		(object(object(invoice.parent).subscription_details).subscription != null &&
			id(object(object(invoice.parent).subscription_details).subscription) !== id(sub)) ||
		invoice.status !== "paid" ||
		invoice.billing_reason !== "subscription_create" ||
		id(invoice.customer) !== row.stripe_customer ||
		String(invoice.currency).toLowerCase() !== row.terms.currency.toLowerCase() ||
		invoice.amount_remaining !== 0
	)
		return false;
	if (
		session.payment_status !== "paid" &&
		!(session.payment_status === "no_payment_required" && invoice.amount_due === 0)
	)
		return false;
	if (
		row.terms.purchase &&
		(session.payment_status !== "paid" ||
			!purchaseTotal(row, session) ||
			invoice.amount_paid !== session.amount_total)
	)
		return false;
	if (row.terms.trialDays)
		return (
			sub.status === "trialing" &&
			typeof sub.trial_end === "number" &&
			typeof sub.trial_start === "number" &&
			sub.trial_end - sub.trial_start === row.terms.trialDays * 86400 &&
			invoice.amount_due === 0
		);
	return sub.status === "active" && !sub.trial_end;
}
async function liveBase(row: Attempt, client: StripeBillingServiceDependencies["client"]) {
	const base = row.terms.purchase?.base;
	if (!base) return true;
	const sub = object(await client.retrieveSubscription(base.external));
	if (!client.hasOpenInvoice || (await client.hasOpenInvoice(base.customer))) return false;
	const line = row.terms.lines[0];
	if (!line) return false;
	// The local projection can lag a purchase made in another Stripe flow.
	for (const other of await client.listCustomerSubscriptions(base.customer)) {
		if (
			other.id === base.external ||
			(row.subscription_id && other.id === row.subscription_id) ||
			other.status === "canceled" ||
			other.status === "incomplete_expired"
		)
			continue;
		const items = object(other.items);
		if (
			other.pending_update ||
			items.has_more ||
			!Array.isArray(items.data) ||
			object(other.metadata).planKey === row.terms.planKey ||
			items.data.some((item) => object(object(item).price).id === line.price)
		)
			return false;
	}
	const items = object(sub.items);
	const metadata = object(sub.metadata);
	return (
		sub.id === base.external &&
		id(sub.customer) === base.customer &&
		sub.status === "active" &&
		sub.cancel_at_period_end === false &&
		!sub.cancel_at &&
		!sub.pending_update &&
		!sub.pause_collection &&
		!sub.schedule &&
		!items.has_more &&
		Array.isArray(items.data) &&
		items.data.length > 0 &&
		items.data.every(
			(i) => Number(object(i).current_period_end) * 1000 === Date.parse(base.renewal),
		) &&
		(!metadata.billingAccountId || metadata.billingAccountId === row.account) &&
		(!row.stripe_customer || row.stripe_customer === base.customer)
	);
}

// Do not persist expanded Stripe objects (including payment client secrets or URLs).
// Only server-retrieved, matching paid evidence reaches the existing purchase ledger.
export function verifiedCredit(row: Attempt, session: Record<string, unknown>) {
	const line = row.terms.lines[0],
		items = object(session.line_items);
	const detail = Array.isArray(items.data) && items.data.length === 1 ? object(items.data[0]) : {};
	const price = object(detail.price),
		intent = object(session.payment_intent),
		charge = object(intent.latest_charge);
	const refunded = charge.amount_refunded;
	const currency = row.terms.currency.toLowerCase();
	const total = session.amount_total;
	if (
		!line ||
		row.terms.purchase?.offer.kind !== "credit_pack" ||
		session.id !== row.session_id ||
		session.mode !== "payment" ||
		session.status !== "complete" ||
		session.client_reference_id !== row.account ||
		marker(session) !== row.id ||
		!row.stripe_customer ||
		id(session.customer) !== row.stripe_customer ||
		session.payment_status !== "paid" ||
		session.currency !== currency ||
		typeof total !== "number" ||
		!Number.isSafeInteger(total) ||
		total <= 0 ||
		!id(intent) ||
		intent.status !== "succeeded" ||
		id(intent.customer) !== row.stripe_customer ||
		intent.currency !== currency ||
		intent.amount_received !== total ||
		!id(charge) ||
		id(charge.payment_intent) !== id(intent) ||
		id(charge.customer) !== row.stripe_customer ||
		charge.status !== "succeeded" ||
		charge.paid !== true ||
		charge.captured !== true ||
		charge.currency !== currency ||
		charge.amount !== total ||
		charge.amount_captured !== total ||
		typeof refunded !== "number" ||
		!Number.isSafeInteger(refunded) ||
		refunded < 0 ||
		refunded > total ||
		charge.refunded !== (refunded === total) ||
		typeof charge.disputed !== "boolean" ||
		typeof intent.created !== "number" ||
		!Number.isSafeInteger(intent.created) ||
		intent.created <= 0
	)
		return null;
	// An intent can stay succeeded after reversal. A verified full refund
	// closes even a mismatched order, without granting or holding the buyer.
	if (charge.disputed) return "payment_disputed";
	if (refunded === total) return "payment_refunded";
	if (refunded > 0) return "payment_partially_refunded";
	if (
		!purchaseTotal(row, session) ||
		items.has_more !== false ||
		detail.quantity !== 1 ||
		price.id !== line.price ||
		id(price.product) !== line.product ||
		price.unit_amount !== line.amount ||
		price.currency !== currency
	)
		return null;
	return {
		id: row.session_id,
		mode: "payment",
		payment_status: "paid",
		currency,
		amount_total: total,
		customer: row.stripe_customer,
		created: intent.created,
		payment_intent: { id: id(intent), latest_charge: id(intent.latest_charge) },
		metadata: {
			productKey: row.terms.planKey,
			purchaseKind: "consumable",
			billingAccountId: row.account,
			externalProductId: line.product,
			externalPriceId: line.price,
			quotumPlanCheckoutId: row.id,
		},
	};
}

export async function planCheckout(ctx: Context, cmd: CheckoutCommand) {
	const {
		store,
		dependencies: { client, config },
	} = ctx;
	const identity = config.accountIdentity ?? null;
	const settings = {
		identity,
		success: ctx.success,
		cancel: ctx.cancel,
		tax: (config.taxMode ?? "disabled") !== "disabled",
	};
	let row =
		cmd.kind === "start"
			? await store.reserve(cmd.account, cmd.actor, cmd.key, cmd.input, settings)
			: cmd.kind === "purchase"
				? await store.confirmPurchase(cmd.account, cmd.actor, cmd.id, cmd.key, settings)
				: await store.get(cmd.id, cmd.account, cmd.purchase);
	const credit = row.terms.purchase?.offer.kind === "credit_pack";
	if (cmd.kind === "reconcile" && cmd.actor) await store.audit(row, cmd.actor);
	if (cmd.kind === "resume" && row.actor !== cmd.actor)
		throw new BillingError("Checkout belongs to another buyer", "CHECKOUT_BUYER_MISMATCH", 403);
	if (finished(row.status) || (row.status === "requires_review" && cmd.kind !== "reconcile"))
		return receipt(row, cmd.actor);
	const review = async (reason: string) =>
		receipt(await store.update(row, "requires_review", reason));
	if (identity !== row.provider_account_id) return review("provider_changed");
	const clock = async () => (await ctx.dependencies.repository.readStripeClock?.()) ?? new Date();
	const age = (await clock()).getTime() - new Date(row.created_at).getTime();
	try {
		if (!row.session_id) {
			if (
				row.status === "creating" &&
				!row.stripe_customer &&
				(cmd.kind === "expire" || age >= 45000)
			) {
				// The customer binding is a prerequisite for dispatch. A concurrent bind
				// invalidates this transition in the store before any session can be sent.
				return receipt(
					await store.update(row, cmd.kind === "expire" ? "expired" : "failed", "not_dispatched"),
					cmd.actor,
				);
			}
			if (row.status === "creating" && cmd.kind !== "expire" && age < 45000) {
				if (!row.stripe_customer) {
					if (!(await pricesMatch(row, client.prices)))
						return receipt(await store.update(row, "failed", "price_mismatch"), cmd.actor);
					if (!(await liveBase(row, client)))
						return receipt(await store.update(row, "failed", "base_changed"), cmd.actor);
					const customer = await ctx.customer(row.account);
					if (row.terms.purchase?.base && row.terms.purchase.base.customer !== customer)
						return receipt(await store.update(row, "failed", "customer_mismatch"), cmd.actor);
					if (!(await store.bindCustomer(row, customer))) {
						const current = await store.get(row.id);
						if (current.status !== "creating" || current.stripe_customer === customer)
							return receipt(current, cmd.actor);
						return review("customer_mismatch");
					}
					row = await store.get(row.id);
				}
				if (row.status !== "creating") return receipt(row, cmd.actor);
				if ((await clock()).getTime() - new Date(row.created_at).getTime() >= 45000)
					return receipt(row, cmd.actor);
				const created = await client
					.createCheckoutSession(params(row), `plan-checkout:${row.id}`)
					.catch(async (error: unknown) => {
						if (object(error).type === "StripeInvalidRequestError" && age < 30000) {
							await store.update(row, "failed", "rejected");
						}
						throw error;
					});
				row = await store.update(row, "open", null, { session: created.id });
			} else {
				const matches =
					row.stripe_customer && client.findPlanCheckoutSessions
						? await client.findPlanCheckoutSessions(
								row.stripe_customer,
								row.id,
								Math.floor(new Date(row.created_at).getTime() / 1000) - 60,
							)
						: [];
				if (matches.length !== 1) return review("creation_unconfirmed");
				row = await store.update(row, "processing", null, { session: matches[0] });
			}
		}
		if (!row.session_id || finished(row.status)) return receipt(row, cmd.actor);
		const sessionId = row.session_id;
		const load = async () => object(await client.retrieveCheckoutSession(sessionId, credit));
		let session = await load();
		const valid = () =>
			session.id === sessionId &&
			session.mode === (credit ? "payment" : "subscription") &&
			session.client_reference_id === row.account &&
			marker(session) === row.id &&
			id(session.customer) === row.stripe_customer;
		if (!valid()) return review("session_mismatch");
		if (cmd.kind === "expire" && session.status === "open") {
			if (!client.expireCheckoutSession) throw new Error("Expiry unavailable");
			await client.expireCheckoutSession(sessionId).catch(() => undefined);
			session = await load();
			if (!valid()) return review("session_mismatch");
		}
		if (session.status === "expired") return receipt(await store.update(row, "expired"));
		if (session.status === "open") {
			if (
				row.status !== "open" ||
				Number(session.expires_at) !== new Date(row.expires_at).getTime() / 1000
			)
				row = await store.update(row, "open", null, {
					expires: typeof session.expires_at === "number" ? session.expires_at : undefined,
				});
			return receipt(
				row,
				cmd.actor,
				(cmd.kind === "resume" || cmd.kind === "start" || cmd.kind === "purchase") &&
					typeof session.url === "string"
					? session.url
					: null,
			);
		}
		if (credit) {
			if (session.status !== "complete") return review("session_unconfirmed");
			row = await store.update(row, "processing");
			if (row.status !== "processing") return receipt(row, cmd.actor);
			if (session.payment_status === "unpaid") {
				if (object(session.payment_intent).status === "canceled")
					return receipt(await store.update(row, "failed", "payment_canceled"));
				return age > 3600000 ? review("payment_unconfirmed") : receipt(row, cmd.actor);
			}
			const verified = verifiedCredit(row, session);
			if (!verified) return review("payment_mismatch");
			if (verified === "payment_refunded")
				return receipt(await store.update(row, "failed", verified));
			if (typeof verified === "string") return review(verified);
			await ctx.credit(verified, row.id);
			return receipt(await store.get(row.id), cmd.actor);
		}
		const subscription = id(session.subscription);
		if (session.status !== "complete" || !subscription) return review("session_unconfirmed");
		const readAt = await clock();
		const sub = object(await client.retrieveSubscription(subscription));
		if (sub.id !== subscription || !matchesSubscription(row, sub))
			return review("subscription_mismatch");
		if (row.subscription_id && row.subscription_id !== subscription)
			return review("subscription_mismatch");
		if (cmd.kind === "reconcile" && sub.status === "canceled")
			return receipt(await store.update(row, "failed", "subscription_canceled"));
		row = await store.update(row, "processing", null, {
			subscription,
			invoice: id(sub.latest_invoice),
		});
		if (row.status !== "processing") return receipt(row);
		if (!verifiedStart(row, session, sub))
			return age > 3600000 ? review("payment_unconfirmed") : receipt(row);
		if (!(await liveBase(row, client))) return review("base_changed");
		await ctx.activate(sub, row.id, readAt);
		return receipt(await store.get(row.id), cmd.actor);
	} catch (error) {
		const current = await store.get(row.id);
		if (finished(current.status)) return receipt(current, cmd.actor);
		if (credit && error instanceof BillingError && error.code === "PURCHASE_UNAVAILABLE")
			return review("credit_product_mismatch");
		if (error instanceof BillingError && error.code === "PLAN_CHECKOUT_CONFLICT")
			return review("conflicting_subscription");
		if (age > 3600000) return review("recovery_failed");
		return { ...receipt(current, cmd.actor), canResume: false };
	}
}
