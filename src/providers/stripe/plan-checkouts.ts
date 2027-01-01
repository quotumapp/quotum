import type Stripe from "stripe";
import { BillingError } from "../../billing/errors";
import type { Attempt, CheckoutStore, Selection } from "../../db/repository/plan-checkouts";
import { finished } from "../../db/repository/plan-checkouts";
import type { StripeBillingServiceDependencies } from "./service";

export type CheckoutCommand =
	| { kind: "start"; account: string; actor: string; key: string; input: Selection }
	| {
			kind: "resume" | "expire" | "reconcile" | "dismiss" | "poll";
			id: string;
			account?: string;
			actor?: string;
	  };
type Context = {
	dependencies: StripeBillingServiceDependencies;
	store: CheckoutStore;
	success: string;
	cancel: string;
	customer: (account: string) => Promise<string>;
	activate: (subscription: Record<string, unknown>, id: string, readAt: Date) => Promise<void>;
};
function hasUnsafeUrlChars(value: string) {
	for (const char of value) {
		const code = char.codePointAt(0) ?? 0;
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || char === "\\" || /\s/u.test(char))
			return true;
	}
	return false;
}
export function safeCheckoutUrl(value: string | null | undefined): string | null {
	if (!value?.startsWith("https://") || hasUnsafeUrlChars(value)) return null;
	try {
		const parsed = new URL(value);
		if (
			parsed.protocol !== "https:" ||
			parsed.username !== "" ||
			parsed.password !== "" ||
			(parsed.hostname !== "checkout.stripe.com" && parsed.hostname !== "checkout.stripe.test")
		)
			return null;
		return value;
	} catch {
		return null;
	}
}
export function receipt(row: Attempt, actor?: string, url?: string | null) {
	const own = actor === row.actor;
	return {
		id: row.id,
		planKey: row.terms.planKey,
		version: row.terms.version,
		status: row.status,
		expiresAt: new Date(row.expires_at).toISOString(),
		canResume: own && row.status === "open",
		url: own && row.status === "open" ? safeCheckoutUrl(url) : null,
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
	const metadata = {
		quotumPlanCheckoutId: row.id,
		billingAccountId: row.account,
		productKey: t.planKey,
		planKey: t.planKey,
		planVersionId: String(row.plan_version_id),
		purchaseKind: "subscription",
		billingEnvironment: "web",
		externalPriceId: first.price,
		externalProductId: first.product,
	};
	return {
		customer: row.stripe_customer,
		mode: "subscription",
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
		subscription_data: {
			metadata,
			...(t.trialDays
				? {
						trial_period_days: t.trialDays,
						trial_settings: { end_behavior: { missing_payment_method: t.trialEnd } },
					}
				: {}),
		},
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
					!price.transform_quantity &&
					price.recurring?.interval === (months > 1 ? "month" : line.interval) &&
					price.recurring.interval_count === months * line.count &&
					price.recurring.usage_type === "licensed"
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
export async function planCheckout(ctx: Context, cmd: CheckoutCommand) {
	const {
		store,
		dependencies: { client, config },
	} = ctx;
	const identity = config.accountIdentity ?? null;
	let row =
		cmd.kind === "start"
			? await store.reserve(cmd.account, cmd.actor, cmd.key, cmd.input, {
					identity,
					success: ctx.success,
					cancel: ctx.cancel,
					tax: (config.taxMode ?? "disabled") !== "disabled",
				})
			: await store.get(cmd.id, cmd.account);
	if ((cmd.kind === "reconcile" || cmd.kind === "dismiss") && cmd.actor)
		await store.audit(row, cmd.actor);
	if (cmd.kind === "resume" && row.actor !== cmd.actor)
		throw new BillingError("Checkout belongs to another buyer", "CHECKOUT_BUYER_MISMATCH", 403);
	if (cmd.kind === "dismiss") {
		if (row.status === "failed" && row.reason === "operator_dismissed") return receipt(row);
		if (row.status !== "requires_review")
			throw new BillingError(
				"Only checkouts requiring review can be dismissed",
				"PLAN_CHECKOUT_NOT_REVIEWABLE",
				409,
			);
		const isStripeNotFound = (error: unknown) => {
			const candidate = error as { statusCode?: unknown; code?: unknown } | null;
			return candidate?.statusCode === 404 || candidate?.code === "resource_missing";
		};
		const isInactiveSubscription = (status: unknown) =>
			status === "canceled" || status === "incomplete_expired";
		if (identity === row.provider_account_id) {
			const sessionIds = new Set<string>();
			if (row.session_id) sessionIds.add(row.session_id);
			if (!row.session_id && row.stripe_customer && client.findPlanCheckoutSessions) {
				for (const sid of await client.findPlanCheckoutSessions(
					row.stripe_customer,
					row.id,
					Math.floor(new Date(row.created_at).getTime() / 1000) - 60,
				))
					sessionIds.add(sid);
			}
			for (const sessionId of sessionIds) {
				let session: Record<string, unknown> | null = null;
				try {
					session = object(await client.retrieveCheckoutSession(sessionId));
				} catch (error) {
					if (!isStripeNotFound(error)) throw error;
				}
				if (!session) continue;
				if (session.status === "open")
					throw new BillingError(
						"Resolve or expire the active Stripe checkout before dismissing",
						"PLAN_CHECKOUT_ACTIVE_IN_PROVIDER",
						409,
					);
				const subId = id(session.subscription);
				if (subId) {
					let sub: Record<string, unknown> | null = null;
					try {
						sub = object(await client.retrieveSubscription(subId));
					} catch (error) {
						if (!isStripeNotFound(error)) throw error;
					}
					if (sub && !isInactiveSubscription(sub.status))
						throw new BillingError(
							"Resolve or cancel the active Stripe subscription before dismissing",
							"PLAN_CHECKOUT_ACTIVE_IN_PROVIDER",
							409,
						);
				}
			}
			if (row.subscription_id) {
				let sub: Record<string, unknown> | null = null;
				try {
					sub = object(await client.retrieveSubscription(row.subscription_id));
				} catch (error) {
					if (!isStripeNotFound(error)) throw error;
				}
				if (sub && !isInactiveSubscription(sub.status))
					throw new BillingError(
						"Resolve or cancel the active Stripe subscription before dismissing",
						"PLAN_CHECKOUT_ACTIVE_IN_PROVIDER",
						409,
					);
			}
		}
		return receipt(await store.update(row, "failed", "operator_dismissed"));
	}
	if (finished(row.status) || (row.status === "requires_review" && cmd.kind !== "reconcile"))
		return receipt(row, cmd.actor);
	const review = async (reason: string, target: Attempt = row) =>
		receipt(await store.update(target, "requires_review", reason));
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
					const customer = await ctx.customer(row.account);
					if (!(await store.bindCustomer(row, customer))) {
						const current = await store.get(row.id);
						if (current.status !== "creating" || current.stripe_customer === customer)
							return receipt(current, cmd.actor);
						return review("customer_mismatch", current);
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
		const load = async () => object(await client.retrieveCheckoutSession(sessionId));
		let session = await load();
		const valid = () =>
			session.id === sessionId &&
			session.mode === "subscription" &&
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
				(cmd.kind === "resume" || cmd.kind === "start") && typeof session.url === "string"
					? session.url
					: null,
			);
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
		await ctx.activate(sub, row.id, readAt);
		return receipt(await store.get(row.id), cmd.actor);
	} catch (error) {
		const current = await store.get(row.id);
		if (finished(current.status)) return receipt(current, cmd.actor);
		if (error instanceof BillingError && error.code === "PLAN_CHECKOUT_CONFLICT")
			return review("conflicting_subscription", current);
		if (age > 3600000) return review("recovery_failed", current);
		return { ...receipt(current, cmd.actor), canResume: false };
	}
}
