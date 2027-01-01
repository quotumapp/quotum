import type Stripe from "stripe";
import { BillingError } from "../../billing/errors";
import {
	conflict,
	type Renewal,
	type RenewalInput,
	type RenewalStore,
	type RenewalTerms,
	unavailable,
} from "../../db/repository/renewal-changes";
import type { StripeBillingServiceDependencies } from "./service";

export type RenewalCommand =
	| { kind: "preview"; account: string; actor: string; input: RenewalInput }
	| { kind: "confirm"; account: string; actor: string; id: string; key: string }
	| { kind: "reconcile"; account: string; actor: string; id: string }
	| { kind: "poll"; account?: undefined; id: string };

export function renewalReceipt(row: Renewal) {
	const t = row.terms;
	return {
		id: row.id,
		quoteId: row.id,
		status: row.status,
		subscriptionId: t.visible.subscriptionId,
		action: t.visible.action,
		kind: t.visible.kind,
		planKey: t.visible.planKey,
		version: t.visible.version,
		periodEnd: t.periodEnd,
		accessEndsAt: t.visible.action === "cancel" ? t.periodEnd : null,
		postpaidUsageSettlesAt: t.visible.postpaidUsageSettlesAt,
		keepsGrantedAllocations: true as const,
		expiresAt: new Date(row.expires_at).toISOString(),
	};
}

type Context = {
	d: StripeBillingServiceDependencies;
	store: RenewalStore;
	apply: (live: Stripe.Subscription, id: string, startedAt: Date) => Promise<void>;
};
function matches(s: Stripe.Subscription, t: RenewalTerms, external: string, end: string | null) {
	return (
		s?.id === external &&
		end &&
		(typeof s.customer === "string" ? s.customer : s.customer?.id) === t.customer &&
		typeof s.cancel_at_period_end === "boolean" &&
		["active", "trialing"].includes(s.status) &&
		!s.pending_update &&
		!s.pause_collection &&
		!s.schedule &&
		!s.items?.has_more &&
		s.items?.data.length > 0 &&
		s.items.data.every((i) => i.current_period_end * 1000 === Date.parse(end)) &&
		(s.cancel_at == null || (s.cancel_at_period_end && s.cancel_at * 1000 === Date.parse(end)))
	);
}

async function inspect(c: Context, t: RenewalTerms, account: string, after: boolean) {
	const { client, config } = c.d;
	if (t.identity !== (config.accountIdentity ?? null) || !client.updateSubscription) unavailable();
	const startedAt = (await c.d.repository.readStripeClock?.()) ?? new Date();
	const s = (await client.retrieveSubscription(t.external)) as Stripe.Subscription;
	if (
		!matches(s, t, t.external, t.periodEnd) ||
		(s.metadata?.billingAccountId && s.metadata.billingAccountId !== account) ||
		s.items.data.length !== t.items.length ||
		!t.items.every(
			(i) =>
				i.id &&
				i.price &&
				s.items.data.some(
					(l) => l.id === i.id && l.quantity === i.quantity && l.price?.id === i.price,
				),
		)
	)
		unavailable();
	const cancel = t.visible.action === "cancel";
	if (!after && (!!s.cancel_at_period_end === cancel || Date.parse(t.periodEnd) <= Date.now()))
		unavailable();
	// A base plan must cover its add-ons until the last paid day. Check both the
	// local set and Stripe, including subscriptions that arrived during the review.
	if ((t.visible.kind === "base" && cancel) || (t.visible.kind === "addon" && !cancel)) {
		const others = (await client.listCustomerSubscriptions(
			t.customer,
		)) as unknown as Stripe.Subscription[];
		if (
			cancel &&
			others.some(
				(o) =>
					o.id !== t.external &&
					!["canceled", "incomplete_expired"].includes(o.status) &&
					!t.related.some((a) => a.external === o.id),
			)
		)
			unavailable();
		for (const dep of t.related) {
			const live = others.find((o) => o.id === dep.external);
			if (
				!live ||
				!matches(live, t, dep.external, dep.periodEnd) ||
				!!live.cancel_at_period_end !== cancel
			)
				unavailable();
		}
	}
	return { s, startedAt };
}

// A late review cannot infer the historical switch from a new period. Close
// the obsolete request only when Stripe and the projected lifecycle agree.
async function superseded(c: Context, row: Renewal) {
	const t = row.terms;
	const s = (await c.d.client.retrieveSubscription(t.external)) as Stripe.Subscription;
	if (
		s?.id !== t.external ||
		(typeof s.customer === "string" ? s.customer : s.customer?.id) !== t.customer ||
		(s.metadata?.billingAccountId && s.metadata.billingAccountId !== row.account)
	)
		return false;
	if (s.status === "canceled") return c.store.expired(row, null);
	const next = s.items?.data[0]?.current_period_end;
	if (!next || next * 1000 <= Date.parse(t.periodEnd)) return false;
	const end = new Date(next * 1000).toISOString();
	return (
		matches(s, t, t.external, end) &&
		c.store.expired(row, { end, cancelling: s.cancel_at_period_end })
	);
}

export async function renewalChange(c: Context, cmd: RenewalCommand) {
	const { store } = c;
	if (cmd.kind === "preview") {
		const terms = await store.prepare(cmd.account, cmd.input);
		await inspect(c, terms, cmd.account, false);
		return renewalReceipt(await store.quote(cmd.account, cmd.actor, terms));
	}
	let row = await store.get(cmd.id, cmd.account, cmd.kind === "confirm");
	if (cmd.kind === "confirm") {
		if (row.actor !== cmd.actor)
			throw new BillingError(
				"Renewal quote belongs to another buyer",
				"RENEWAL_BUYER_MISMATCH",
				403,
			);
		if (row.confirm_key && row.confirm_key !== cmd.key) conflict();
		if (!row.confirm_key) {
			let won = false;
			try {
				if (new Date(row.expires_at).getTime() <= Date.now()) unavailable();
				await inspect(c, row.terms, row.account, false);
				won = await store.accept(row, cmd.key);
			} catch (error) {
				// Another copy of this request may have committed while Stripe was being read.
				const latest = await store.get(row.id, row.account, true);
				if (!latest.confirm_key) throw error;
				if (latest.confirm_key !== cmd.key) conflict();
				return renewalReceipt(latest);
			}
			row = await store.get(row.id);
			if (won) {
				try {
					await c.d.client.updateSubscription?.(
						row.terms.external,
						{ cancel_at_period_end: row.terms.visible.action === "cancel" },
						`renewal:${row.id}`,
					);
				} catch {
					// A lost response can still represent success. No poll or replay writes to Stripe.
				}
			}
		}
	}
	if (cmd.kind === "reconcile") await store.audit(row, cmd.actor);
	if (
		row.status !== "processing" &&
		!(row.status === "requires_review" && cmd.kind === "reconcile")
	)
		return renewalReceipt(row);
	const aged = Date.now() - new Date(row.updated_at).getTime() >= 120000;
	if (row.terms.identity !== (c.d.config.accountIdentity ?? null))
		return renewalReceipt(await store.update(row, "requires_review", "connection_changed"));
	try {
		if (Date.parse(row.terms.periodEnd) <= Date.now()) {
			if (
				cmd.kind === "reconcile" &&
				row.status === "requires_review" &&
				(await superseded(c, row))
			)
				return renewalReceipt(await store.update(row, "failed", "period_elapsed"));
			return renewalReceipt(await store.update(row, "requires_review", "period_elapsed"));
		}
		const { s, startedAt } = await inspect(c, row.terms, row.account, true);
		if (!!s.cancel_at_period_end === (row.terms.visible.action === "cancel")) {
			await c.apply(s, row.id, startedAt);
			const verified = await store.get(row.id);
			if (verified.status === "processing") throw new Error("Renewal still pending");
			return renewalReceipt(verified);
		}
		if (cmd.kind === "reconcile" && row.status === "requires_review")
			return renewalReceipt(await store.update(row, "failed", "verified_unchanged"));
	} catch {
		// Recovery stays on the original Stripe connection. The worker will retry
		// transient read or projection failures before escalating to an operator.
	}
	return renewalReceipt(
		aged
			? await store.update(row, "requires_review", "verification_unavailable")
			: await store.get(row.id),
	);
}
