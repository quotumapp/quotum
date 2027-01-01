import type Stripe from "stripe";
import type { CommercialActionIntent, CommercialPreviewDraft } from "../../billing/commercial";
import { BillingError } from "../../billing/errors";
import type { SubscriptionChangeOperation } from "../../billing/recurring";
import type { SeatInput } from "../../billing/seat-changes";
import {
	type Change,
	type ChangeSelection,
	type ChangeStore,
	type ChangeTerms,
	conflict,
	staleChange,
} from "../../db/repository/plan-changes";
import type { ScheduleContext } from "../../db/repository/schedules";
import { canonicalJson } from "../../shared/canonical-json";
import { invoiceSubscriptionId } from "./normalizer";
import { estimatePlanChange } from "./plan-estimate";
import { quoteSeatReduction } from "./schedules";
import type { StripeBillingServiceDependencies } from "./service";

export type ChangeCommand = { seat?: boolean } & (
	| { kind: "preview"; account: string; actor: string; input: ChangeSelection | SeatInput }
	| { kind: "confirm" | "undo"; account: string; actor: string; id: string; key: string }
	| { kind: "resume" | "reconcile"; account: string; actor: string; id: string }
	| { kind: "poll"; id: string; account?: undefined; actor?: undefined }
);
type Context = {
	d: StripeBillingServiceDependencies;
	store: ChangeStore;
	draft: (account: string, intent: CommercialActionIntent) => Promise<CommercialPreviewDraft>;
	items: (items: SubscriptionChangeOperation["items"]) => Stripe.SubscriptionUpdateParams.Item[];
	apply: (sub: Record<string, unknown>, id: string, read: Date) => Promise<void>;
};
const iso = (n: number) => new Date(n * 1000).toISOString();
const id = (v: unknown) => (typeof v === "string" ? v : (v as { id?: string } | null)?.id);
const now = () => Math.floor(Date.now() / 1000);
export function changeReceipt(row: Change, actor?: string, url?: string | null) {
	const t = row.terms;
	const canResume = row.actor === actor && row.status === "payment_required";
	return {
		id: row.id,
		quoteId: row.id,
		status: row.status,
		action: t.seat ? (t.action === "upgrade" ? "increase" : "decrease") : t.action,
		...(t.seat
			? {
					featureKey: t.seat.featureKey,
					quantity: t.seat.quantity,
					previousQuantity: t.seat.previousQuantity,
					assigned: t.seat.assigned,
				}
			: {}),
		sourcePlanKey: t.sourceKey,
		sourceVersion: t.sourceVersion,
		planKey: t.input.planKey,
		version: t.input.version,
		quantities: t.input.quantities ?? {},
		currency: t.currency,
		prorationMinor: t.prorationMinor,
		dueNowMinor: t.dueNowMinor,
		recurringMinor: t.recurringMinor,
		interval: t.lines[0]?.interval,
		intervalCount: t.lines[0]?.count,
		effectiveMode: t.action === "upgrade" ? "immediate" : "period_end",
		effectiveAt: iso(t.action === "upgrade" ? t.at : t.renewal),
		renewalAt: iso(t.renewal),
		expiresAt: new Date(row.expires_at).toISOString(),
		allowanceEffect: t.seat ? "preserve" : "reset_plan_keep_purchases",
		canResume,
		canUndo: row.status === "scheduled" && !row.undo_key && now() < t.renewal,
		url: canResume && url && /^https:\/\/invoice\.stripe\.com\//.test(url) ? url : null,
	};
}
type Line = { price: string; quantity: number; id?: string };
function matches(
	items: { price: unknown; quantity?: number | null; id?: string }[],
	lines: Line[],
) {
	return (
		items.length === lines.length &&
		lines.every(
			(l) =>
				items.filter(
					(i) => id(i.price) === l.price && i.quantity === l.quantity && (!l.id || l.id === i.id),
				).length === 1,
		)
	);
}
function sameCadence(price: Stripe.Price, interval: string, count: number) {
	const months = interval === "quarter" ? 3 : interval === "semi_annual" ? 6 : 1;
	return (
		price.recurring?.interval === (months > 1 ? "month" : interval) &&
		price.recurring.interval_count === count * months
	);
}
function clean(s: Stripe.Subscription, external: string, customer: string) {
	return (
		s?.id === external &&
		id(s.customer) === customer &&
		s.collection_method === "charge_automatically" &&
		!s.cancel_at &&
		!s.cancel_at_period_end &&
		!s.pause_collection &&
		!s.discounts?.length &&
		!s.automatic_tax?.enabled &&
		!s.default_tax_rates?.length &&
		!s.items?.has_more &&
		s.items.data.every((i) => !i.discounts?.length && !i.tax_rates?.length)
	);
}
async function prepare(
	c: Context,
	account: string,
	selection: ChangeSelection | SeatInput,
	at = now(),
) {
	const { request, offer, plan, sub, items, reviewFingerprint, input, seat } =
		await c.store.snapshot(account, selection);
	const { client, config } = c.d;
	const customer = sub.customer,
		currency = offer.currency,
		identity = config.accountIdentity ?? null;
	const renewal = Date.parse(sub.renewal ?? "") / 1000;
	if (
		!sub.version ||
		!customer ||
		!currency ||
		!Number.isInteger(renewal) ||
		renewal <= now() ||
		identity !== sub.identity ||
		!client.prices
	)
		staleChange();
	if (!client.hasOpenInvoice || (await client.hasOpenInvoice(customer))) staleChange();
	const others = await client.listCustomerSubscriptions(customer);
	if (
		others.some(
			(s) =>
				s.id !== sub.external &&
				(s.pending_update || ["incomplete", "past_due", "unpaid"].includes(String(s.status))),
		)
	)
		staleChange();
	const live = (await client.retrieveSubscription(sub.external)) as Stripe.Subscription;
	const invoice = live.latest_invoice as Stripe.Invoice;
	const original = items.map((i) => ({
		price: i.price,
		id: i.provider_subscription_item_id,
		quantity: i.quantity,
	}));
	if (
		!clean(live, sub.external, customer) ||
		live.status !== "active" ||
		(live.trial_end != null && live.trial_end > now()) ||
		live.schedule ||
		live.pending_update ||
		!invoice?.id ||
		!(
			(invoice.status === "paid" && invoice.amount_remaining === 0) ||
			(invoice.status === "void" && (await c.store.expiredInvoice(sub.id, invoice.id)))
		) ||
		id(invoice.customer) !== customer ||
		!matches(live.items.data, original) ||
		live.items.data.some(
			(i) =>
				i.current_period_end !== renewal ||
				i.price.currency.toUpperCase() !== currency ||
				!sameCadence(i.price, items[0]?.interval ?? "", items[0]?.count ?? 0) ||
				i.price.recurring?.usage_type !== "licensed" ||
				i.price.transform_quantity ||
				i.price.billing_scheme !== "per_unit" ||
				i.price.unit_amount !== items.find((x) => x.price === i.price.id)?.amount,
		)
	)
		staleChange();
	const lines = await Promise.all(
		plan.prices.map(async (p) => {
			if (!p.external_price_id || !p.external_product_id || !p.store_id || !client.prices)
				staleChange();
			const price = await client.prices.retrieve(p.external_price_id);
			const quantity =
				p.component_kind === "base" ? 1 : offer.changeQuantities[p.feature_key ?? ""];
			if (
				!quantity ||
				!price.active ||
				price.id !== p.external_price_id ||
				id(price.product) !== p.external_product_id ||
				price.currency.toUpperCase() !== currency ||
				price.unit_amount !== p.amount ||
				!sameCadence(price, p.interval, p.count) ||
				price.recurring?.usage_type !== "licensed" ||
				price.transform_quantity ||
				price.billing_scheme !== "per_unit"
			)
				staleChange();
			return {
				price: price.id,
				product: p.external_product_id,
				store: p.store_id,
				component: p.component_id,
				quantity,
				amount: p.amount,
				interval: p.interval,
				count: p.count,
			};
		}),
	);
	const recurringMinor = lines.reduce((sum, l) => sum + l.amount * l.quantity, 0);
	if (!Number.isSafeInteger(recurringMinor) || recurringMinor <= 0) staleChange();
	const action = offer.action === "upgrade" ? "upgrade" : "downgrade";
	let schedule: ScheduleContext | undefined,
		scheduleHash: string | null = null,
		prorationMinor = 0,
		dueNowMinor = 0;
	const updates = c.items(request.items);
	if (action === "upgrade") {
		if (!client.updateSubscription) staleChange();
		const amount = await estimatePlanChange(
			client.previewPlanInvoice?.bind(client),
			request,
			{
				currency,
				effectiveAt: iso(at),
				effectiveMode: "immediate",
				prorationBehavior: "always_invoice",
			},
			updates,
		);
		if (amount?.dueNowMinor == null || amount.prorationMinor == null) staleChange();
		dueNowMinor = amount.dueNowMinor;
		prorationMinor = amount.prorationMinor;
	} else if (seat) {
		({ schedule, scheduleHash } = await quoteSeatReduction(c.d, account, live, {
			customer,
			currency,
			planKey: plan.key,
			version: plan.id,
			renewal,
			recurringMinor,
			at,
			lines: lines.map((l, index) => ({ ...l, key: plan.prices[index]?.feature_key ?? plan.key })),
		}));
	} else {
		const draft = await c.draft(account, {
			kind: "subscription_schedule",
			currency: input.currency,
			change: {
				action: "set",
				externalSubscriptionId: sub.external,
				phases: [
					{
						startsAt: iso(renewal),
						planKey: plan.key,
						quantities: offer.changeQuantities,
						prorationBehavior: "none",
					},
				],
			},
		});
		schedule = draft.providerContext as unknown as ScheduleContext;
		const step = schedule.requests[0];
		if (
			!step ||
			step.quote.phases[0]?.planVersionId !== plan.id ||
			!matches(step.phases[0]?.items ?? [], lines)
		)
			staleChange();
		scheduleHash = draft.stateFingerprint;
	}
	const terms: ChangeTerms = {
		...(seat ? { seat } : {}),
		input,
		fingerprint: reviewFingerprint,
		source: sub.version,
		target: plan.id,
		subscription: sub.id,
		customer,
		external: sub.external,
		identity,
		previousInvoice: invoice.id,
		sourceKey: sub.sourceKey,
		sourceVersion: sub.sourceVersion,
		action,
		currency,
		renewal,
		at,
		dueNowMinor,
		prorationMinor,
		recurringMinor,
		lines,
		original,
		scheduleHash,
	};
	return { terms, schedule, updates };
}

function review(c: Context, row: Change, reason: string) {
	return c.store.update(row, "requires_review", reason);
}
async function read(c: Context, t: ChangeTerms) {
	const started = (await c.d.repository.readStripeClock?.()) ?? new Date();
	const live = (await c.d.client.retrieveSubscription(t.external)) as Stripe.Subscription;
	return { live, started };
}
async function verifySchedule(c: Context, row: Change, s: Stripe.Subscription) {
	const t = row.terms,
		api = c.d.client.schedules,
		store = c.d.repository.schedules;
	if (!api || !store || !row.schedule_id) return review(c, row, "schedule_unavailable");
	const step = await store.detail(row.account, row.schedule_id);
	if (["pending", "processing"].includes(step.status)) return row;
	if (!step.providerScheduleId || step.status === "requires_review" || step.status === "failed")
		return review(c, row, "schedule_unverified");
	const remote = await api.retrieve(step.providerScheduleId);
	const phase = remote.phases.find((p) => p.start_date === t.renewal);
	const released = remote.status === "released" || remote.status === "completed";
	if (
		remote.id !== step.providerScheduleId ||
		id(remote.customer) !== t.customer ||
		remote.metadata?.quotum_schedule !== row.schedule_id ||
		id(remote.subscription ?? remote.released_subscription) !== t.external ||
		remote.end_behavior !== "release" ||
		(!released &&
			(id(s.schedule) !== remote.id ||
				!phase ||
				phase.proration_behavior !== "none" ||
				!matches(phase.items, t.lines) ||
				remote.phases.at(-1) !== phase))
	)
		return review(c, row, "schedule_drift");
	const before = now() < t.renewal;
	if (before && (!matches(s.items.data, t.original) || s.status !== "active" || s.pending_update))
		return review(c, row, "subscription_drift");
	if (before && !row.undo_key)
		return released ? review(c, row, "unexpected_release") : c.store.update(row, "scheduled");
	if (!before && !matches(s.items.data, t.lines))
		return now() < t.renewal + 300 ? row : review(c, row, "transition_unverified");
	if (!before) {
		const invoice = s.latest_invoice as Stripe.Invoice;
		if (
			!invoice?.id ||
			invoice.id === t.previousInvoice ||
			invoice.status === "draft" ||
			invoice.status === "open"
		)
			return now() < t.renewal + 86400
				? c.store.update(row, "processing")
				: review(c, row, "renewal_unpaid");
		if (
			invoice.status !== "paid" ||
			invoice.billing_reason !== "subscription_cycle" ||
			invoice.amount_due !== t.recurringMinor ||
			invoice.amount_paid !== t.recurringMinor ||
			invoice.amount_remaining !== 0 ||
			invoice.currency.toUpperCase() !== t.currency ||
			id(invoice.customer) !== t.customer ||
			invoiceSubscriptionId(invoice as unknown as Record<string, unknown>) !== t.external ||
			s.status !== "active" ||
			s.items.data.some((i) => i.current_period_start !== t.renewal)
		)
			return review(c, row, "renewal_unverified");
	}
	if (!released) {
		if (before && now() >= t.renewal) return review(c, row, "renewal_race");
		const result = await api.release(
			remote.id,
			{ preserve_cancel_date: false },
			{ idempotencyKey: `plan-change-release-${row.id}` },
		);
		if (result.status !== "released" || id(result.released_subscription) !== t.external)
			return review(c, row, "release_unverified");
	}
	await store.notify(remote.id);
	const after = await read(c, t);
	if (
		after.live.schedule ||
		!clean(after.live, t.external, t.customer) ||
		after.live.pending_update
	)
		return review(c, row, "release_unverified");
	if (before) {
		if (
			now() >= t.renewal ||
			after.live.status !== "active" ||
			!matches(after.live.items.data, t.original) ||
			after.live.items.data.some((i) => i.current_period_end !== t.renewal)
		)
			return review(c, row, "renewal_race");
		return c.store.update(row, "cancelled");
	}
	return paid(c, row, after.live, after.started);
}
// A quantity update can describe only the changed item in pending_update.
// Accept that subset only when the whole current subscription is unchanged.
function pendingMatches(
	t: ChangeTerms,
	pending: NonNullable<Stripe.Subscription["pending_update"]>,
) {
	const items = pending.subscription_items ?? [];
	if (!t.seat) return matches(items, t.lines);
	const original = t.original.find((i) => i.id === t.seat?.item);
	if (
		!original ||
		!items.some(
			(i) =>
				i.id === original.id && i.quantity === t.seat?.quantity && id(i.price) === original.price,
		)
	)
		return false;
	const next = t.original.map((i) =>
		i.id === original.id ? { ...i, quantity: t.seat?.quantity ?? 0 } : i,
	);
	return items.length === 1 || matches(items, next);
}
async function paid(c: Context, row: Change, s: Stripe.Subscription, started: Date) {
	const t = row.terms,
		invoice = s.latest_invoice as Stripe.Invoice;
	if (t.seat && t.action === "upgrade" && !s.items.data.some((i) => i.id === t.seat?.item))
		return review(c, row, "seat_item_mismatch");
	if (!invoice?.id || invoice.id === t.previousInvoice) return waiting(c, row);
	if (
		(row.invoice_id && invoice.id !== row.invoice_id) ||
		id(invoice.customer) !== t.customer ||
		invoice.currency.toUpperCase() !== t.currency ||
		invoiceSubscriptionId(invoice as unknown as Record<string, unknown>) !== t.external ||
		invoice.billing_reason !==
			(t.action === "upgrade" ? "subscription_update" : "subscription_cycle") ||
		invoice.amount_due !== (t.action === "upgrade" ? t.dueNowMinor : t.recurringMinor)
	)
		return review(c, row, "invoice_mismatch");
	if (
		t.action === "upgrade" &&
		invoice.status === "void" &&
		!s.pending_update &&
		matches(s.items.data, t.original)
	)
		return c.store.update(row, "expired", null, invoice.id);
	if (
		invoice.status === "open" &&
		t.action === "upgrade" &&
		s.pending_update &&
		matches(s.items.data, t.original) &&
		pendingMatches(t, s.pending_update)
	)
		return c.store.update(row, "payment_required", null, invoice.id);
	if (
		invoice.status !== "paid" ||
		invoice.amount_remaining !== 0 ||
		invoice.amount_paid !== invoice.amount_due ||
		s.pending_update ||
		s.status !== "active" ||
		!matches(s.items.data, t.lines) ||
		(t.seat &&
			t.action === "upgrade" &&
			!matches(
				s.items.data,
				t.original.map((i) => (i.id === t.seat?.item ? { ...i, quantity: t.seat.quantity } : i)),
			)) ||
		s.items.data.some((i) =>
			t.action === "upgrade"
				? i.current_period_end !== t.renewal
				: i.current_period_start !== t.renewal,
		)
	)
		return review(c, row, "payment_unverified");
	const pinned = await c.store.update(row, "processing", null, invoice.id);
	if (pinned.status !== "processing" || pinned.invoice_id !== invoice.id) return pinned;
	await c.apply(s as unknown as Record<string, unknown>, row.id, started);
	return c.store.get(row.id);
}
function waiting(c: Context, row: Change) {
	return row.dispatched_at && Date.now() - new Date(row.dispatched_at).getTime() > 300000
		? review(c, row, "provider_outcome_unknown")
		: row;
}
async function reconcile(c: Context, row: Change, cmd: ChangeCommand) {
	const t = row.terms;
	if (t.identity !== (c.d.config.accountIdentity ?? null))
		return changeReceipt(await review(c, row, "provider_changed"));
	const { live, started } = await read(c, t);
	if (!clean(live, t.external, t.customer))
		return changeReceipt(await review(c, row, "subscription_drift"));
	if (t.action === "downgrade") return changeReceipt(await verifySchedule(c, row, live), cmd.actor);
	if (
		!live.pending_update &&
		row.invoice_id &&
		id(live.latest_invoice) === t.previousInvoice &&
		matches(live.items.data, t.original) &&
		c.d.client.retrieveInvoice
	) {
		const original = (await c.d.client.retrieveInvoice(row.invoice_id)) as Stripe.Invoice;
		if (original.status === "void")
			return changeReceipt(
				await paid(c, row, { ...live, latest_invoice: original }, started),
				cmd.actor,
			);
	}
	if (
		live.schedule ||
		(live.metadata?.quotum_plan_change !== row.id &&
			live.pending_update?.metadata?.quotum_plan_change !== row.id &&
			(!row.invoice_id || row.invoice_id !== id(live.latest_invoice)))
	)
		return changeReceipt(await waiting(c, row));
	const result = await paid(c, row, live, started);
	const invoice = live.latest_invoice as Stripe.Invoice;
	return changeReceipt(
		result,
		cmd.actor,
		cmd.kind === "resume" && invoice?.id === result.invoice_id ? invoice.hosted_invoice_url : null,
	);
}
export async function planChange(c: Context, cmd: ChangeCommand) {
	if (cmd.kind === "preview") {
		const editingSeats = "featureKey" in cmd.input;
		if (!!cmd.seat !== editingSeats) staleChange();
		const { terms } = await prepare(c, cmd.account, cmd.input);
		return changeReceipt(await c.store.quote(cmd.account, cmd.actor, terms));
	}
	let row = await c.store.get(cmd.id, cmd.account, cmd.kind === "confirm", cmd.seat);
	if ((cmd.kind === "confirm" || cmd.kind === "resume") && row.actor !== cmd.actor)
		throw new BillingError(
			"Plan change belongs to another buyer",
			"PLAN_CHANGE_BUYER_MISMATCH",
			403,
		);
	if (cmd.kind === "confirm") {
		if (row.confirm_key) {
			if (row.confirm_key !== cmd.key) conflict();
			return changeReceipt(row, cmd.actor);
		}
		let fresh: Awaited<ReturnType<typeof prepare>>, won: boolean;
		try {
			if (new Date(row.expires_at).getTime() <= Date.now()) staleChange();
			fresh = await prepare(c, cmd.account, row.terms.seat ?? row.terms.input, row.terms.at);
			if (canonicalJson(fresh.terms) !== canonicalJson(row.terms)) staleChange();
			won = await c.store.accept(row, cmd.key, fresh.schedule);
		} catch (error) {
			const latest = await c.store.get(cmd.id, cmd.account, true, cmd.seat);
			if (!latest.confirm_key) throw error;
			if (latest.confirm_key !== cmd.key) conflict();
			return changeReceipt(latest, cmd.actor);
		}
		row = await c.store.get(cmd.id);
		if (!won || row.terms.action === "downgrade") return changeReceipt(row, cmd.actor);
		// Only the transaction winner may dispatch. Lost responses are recovered by observation.
		try {
			const result = await c.d.client.updateSubscription?.(
				row.terms.external,
				{
					items: fresh.updates,
					proration_date: row.terms.at,
					proration_behavior: "always_invoice",
					payment_behavior: "pending_if_incomplete",
					metadata: { quotum_plan_change: row.id },
				},
				`plan-change-${row.id}`,
			);
			const invoice = id((result as { latest_invoice?: unknown } | undefined)?.latest_invoice);
			if (result?.id === row.terms.external && invoice && invoice !== row.terms.previousInvoice)
				row = await c.store.update(row, "processing", null, invoice);
		} catch (error) {
			if ((error as { type?: string })?.type === "StripeInvalidRequestError")
				return changeReceipt(await c.store.update(row, "failed", "provider_rejected"));
		}
	}
	if (cmd.kind === "reconcile") await c.store.audit(row, cmd.actor);
	if (cmd.kind === "undo") {
		if (row.undo_key) {
			if (row.undo_key !== cmd.key || row.undo_actor !== cmd.actor) conflict();
			return changeReceipt(row, cmd.actor);
		}
		row = await c.store.undo(row, cmd.key, cmd.actor);
	}
	if (
		!["processing", "payment_required", "scheduled", "requires_review"].includes(row.status) ||
		(row.status === "requires_review" && cmd.kind !== "reconcile")
	)
		return changeReceipt(row, cmd.actor);
	try {
		return await reconcile(c, row, cmd);
	} catch {
		const latest = await c.store.get(row.id);
		if (
			latest.status === "processing" &&
			latest.dispatched_at &&
			Date.now() - new Date(latest.dispatched_at).getTime() > 300000
		)
			return changeReceipt(await review(c, latest, "verification_unavailable"));
		return changeReceipt(latest, cmd.actor);
	}
}
