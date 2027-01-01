import { type SQL, sql } from "drizzle-orm";
import { sha256Hex, stableJson } from "../../billing/decimal";
import { BillingError } from "../../billing/errors";
import type { ProjectInstanceContext } from "../../projects/context";
import { joinTransaction } from "./base";
import { CustomerPlanRepository, type PlanSnapshot } from "./customer-plans";
import { addOnLimitQuery, meterLimitScopeConflictQuery } from "./meter-limit-scope-guards";
import type { Attempt, CheckoutTerms } from "./plan-checkouts";
import { executeOne, executeRows, jsonb } from "./query";
import { lockSubscriptions } from "./self-service";
import type { QueryExecutor, RecordStripeCreditPurchaseProjectionInput } from "./types";
import { selectWebCurrency } from "./web-currency";

export type PurchaseSelection = { kind: "addon" | "credit_pack"; key: string; version: number };
export type PurchasePermission = PurchaseSelection & { enabled: boolean };
export type PurchaseOffer = PurchaseSelection & {
	name: string;
	currency: string;
	unitAmountMinor: number;
	interval: string | null;
	intervalCount: number | null;
	credits: {
		featureKey: string;
		quantity: string;
		expiresAfterSeconds: number | null;
		expiryInterval: string | null;
		expiryIntervalCount: number;
	} | null;
};
export type PurchaseConfig = {
	success: string;
	cancel: string;
	identity: string | null;
	tax: boolean;
};
export type PurchaseTerms = {
	offer: PurchaseOffer;
	permission: string;
	base: { external: string; customer: string; version: string; renewal: string } | null;
	selectedCurrency?: string;
};
type Product = PurchaseSelection & {
	component: string;
	versionId: string | null;
	optionId: string | null;
	name: string;
	store: string;
	price: string;
	product: string;
	permission: string | null;
	currency: string;
	amount: number;
	interval: string | null;
	count: number | null;
	credits: PurchaseOffer["credits"];
};
export function unavailablePurchase(): never {
	throw new BillingError("Refresh the available purchases", "PURCHASE_UNAVAILABLE", 409);
}
function sameSelection(a: PurchaseSelection, b: PurchaseSelection) {
	return a.kind === b.kind && a.key === b.key && a.version === b.version;
}

// Restrict the catalog to one fixed recurring base component or one consumable pack.
// Grants, trials, gifts and metered or adjustable prices have distinct fulfillment rules.
function products(pid: string, selected?: string, owner?: { id: string; account: string }) {
	return sql`
      WITH offers AS (
        SELECT 'addon' AS kind,p.key,v.version,p.name,v.id AS version_id,NULL::bigint AS option_id,
          pc.id AS component,b.store_product_id,pc.billing_interval AS interval,pc.billing_interval_count AS count,
          coalesce(nullif(b.book_currency,''),pc.currency) AS currency,
          coalesce((book->>'unitAmountMinor')::bigint,pc.unit_amount_minor) AS amount,NULL::jsonb AS credits
        FROM plans p
        JOIN plan_versions v ON v.project_id=p.project_id AND v.id=p.active_version_id
        JOIN price_components pc ON pc.project_id=v.project_id AND pc.plan_version_id=v.id
        JOIN provider_price_bindings b ON b.project_id=pc.project_id AND b.price_component_id=pc.id
          AND b.provider='stripe' AND b.channel='web' AND b.status='published'
        LEFT JOIN LATERAL jsonb_array_elements(pc.price_book) book ON book->>'currency'=b.book_currency
        WHERE p.project_id=${pid} AND p.active AND v.status='published' AND v.plan_kind='addon'
          AND v.visibility='public' AND coalesce(v.trial_days,0)=0
          AND pc.component_kind='base' AND pc.charge_timing='in_advance' AND pc.pricing_model='flat'
          AND pc.minimum_quantity=1 AND (b.book_currency='' OR book IS NOT NULL)
          AND NOT EXISTS(SELECT 1 FROM price_components extra WHERE extra.project_id=p.project_id
            AND extra.plan_version_id=v.id AND extra.id<>pc.id)
          AND NOT EXISTS(SELECT 1 FROM plan_items it WHERE it.project_id=p.project_id
            AND it.plan_version_id=v.id AND (it.allocation_scope<>'account' OR it.overage_policy='allowed'))
          ${
						owner
							? sql`AND coalesce(nullif(b.book_currency,''),pc.currency)=coalesce(${selected ?? null}::text,pc.currency)
            AND ${compatibleAddon(pid, owner.id, owner.account, sql`v.id`)}`
							: sql``
					}
        UNION ALL
        SELECT 'credit_pack',t.key,rev.revision,f.name,NULL::bigint,t.id,t.id,bind.store_product_id,
          NULL,NULL,upper(sp.currency),sp.price_amount,
          jsonb_build_object('featureKey',f.key,'quantity',trim_scale(t.quantity)::text,
             'expiresAfterSeconds',t.expires_after_seconds,'expiryInterval',t.expiry_interval,
             'expiryIntervalCount',t.expiry_interval_count)
        FROM topup_options t
        JOIN projects pr ON pr.id=t.project_id AND pr.published_catalog_revision_id=t.catalog_revision_id
        JOIN catalog_revisions rev ON rev.project_id=t.project_id AND rev.id=t.catalog_revision_id AND rev.status='published'
        JOIN features f ON f.project_id=t.project_id AND f.id=t.feature_id AND f.active AND f.meter_kind='consumable'
        JOIN provider_topup_bindings bind ON bind.project_id=t.project_id AND bind.topup_option_id=t.id
          AND bind.provider='stripe' AND bind.channel='web' AND bind.status='published'
        JOIN store_products sp ON sp.project_id=t.project_id AND sp.id=bind.store_product_id
        WHERE t.project_id=${pid}
          AND (t.expires_after_seconds IS NULL OR t.expires_after_seconds<=9007199254740991)
          AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(t.price_book) book
            WHERE book->>'currency'=upper(sp.currency) AND (book->>'unitAmountMinor')::bigint<>sp.price_amount)
          ${
						owner
							? sql`AND CASE WHEN ${selected ?? null}::text IS NULL THEN NOT EXISTS (
             SELECT 1 FROM jsonb_array_elements(t.price_book) book WHERE book->>'currency'=upper(sp.currency)
           ) ELSE upper(sp.currency)=${selected ?? null} END`
							: sql``
					}
      )
      SELECT offers.kind,offers.key,offers.version,offers.name,offers.version_id::text AS "versionId",
        offers.option_id::text AS "optionId",offers.component::text,sp.id AS store,sp.external_price_id AS price,
        sp.external_product_id AS product,offers.currency,offers.amount::float8 AS amount,offers.interval,
        offers.count,offers.credits,
        (SELECT CASE WHEN decision.enabled THEN decision.id::text END FROM purchase_permissions decision
          WHERE decision.project_id=sp.project_id AND decision.plan_version_id IS NOT DISTINCT FROM offers.version_id
            AND decision.topup_option_id IS NOT DISTINCT FROM offers.option_id ORDER BY decision.id DESC LIMIT 1) AS permission
      FROM offers
      JOIN store_products sp ON sp.project_id=${pid} AND sp.id=offers.store_product_id AND sp.active
      JOIN products prod ON prod.project_id=sp.project_id AND prod.id=sp.product_id AND prod.active
      WHERE sp.provider='stripe' AND sp.channel='web' AND sp.external_price_id<>'' AND sp.external_product_id<>''
        AND offers.currency=upper(sp.currency) AND offers.amount=sp.price_amount AND offers.amount BETWEEN 1 AND 9007199254740991
        AND ((offers.kind='credit_pack' AND prod.type='consumable' AND prod.credit_amount>0 AND sp.billing_period='one_time')
           OR (offers.kind='addon' AND prod.type='subscription' AND sp.billing_period=offers.interval AND sp.billing_period_count=offers.count))
      ORDER BY offers.kind,offers.key,offers.version,offers.currency
    `;
}

export async function purchasePermissions(db: QueryExecutor, pid: string) {
	const rows = await executeRows<Product>(db, products(pid));
	const seen = new Map<string, PurchasePermission>();
	for (const { kind, key, version, permission } of rows)
		seen.set(`${kind}:${key}`, { kind, key, version, enabled: !!permission });
	return [...seen.values()];
}
export async function setPurchasePermission(
	tx: QueryExecutor,
	pid: string,
	input: PurchasePermission,
	actor: string,
) {
	await executeRows(tx, sql`SELECT id FROM projects WHERE id=${pid} FOR UPDATE`);
	const target = (await executeRows<Product>(tx, products(pid))).find((p) =>
		sameSelection(p, input),
	);
	if (!target) unavailablePurchase();
	await executeRows(
		tx,
		sql`
        INSERT INTO purchase_permissions(project_id,plan_version_id,topup_option_id,enabled,actor)
        VALUES(${pid},${target.versionId},${target.optionId},${input.enabled},${actor})
    `,
	);
	return input;
}

function compatibleAddon(pid: string, customer: string, account: string, version: SQL) {
	return sql`
     NOT EXISTS(${meterLimitScopeConflictQuery({ projectId: pid, customer: { customerId: customer }, planVersionId: version })})
     AND NOT EXISTS(${addOnLimitQuery(pid, account, version)})
     AND NOT EXISTS(
        SELECT 1 FROM plan_versions target
        JOIN plan_versions held ON held.project_id=target.project_id AND held.plan_id=target.plan_id
        JOIN subscriptions sub ON sub.project_id=held.project_id AND sub.plan_version_id=held.id
        WHERE target.project_id=${pid} AND target.id=${version} AND sub.customer_id=${customer}
          AND (sub.provider_status='paused' OR sub.status IN ('active','billing_retry','grace_period')
            OR (sub.status='cancelled' AND coalesce(sub.expires_at,sub.current_period_end)>now()))
     )
     AND NOT EXISTS(
        SELECT 1 FROM plan_versions target
        JOIN plan_grants g ON g.project_id=target.project_id AND g.plan_id=target.plan_id
        WHERE target.project_id=${pid} AND target.id=${version} AND g.customer_id=${customer}
          AND g.status='active' AND (g.ends_at IS NULL OR g.ends_at>now())
     )
     AND NOT EXISTS(
        SELECT 1 FROM subscription_schedule_steps st
        WHERE st.project_id=${pid} AND st.billing_account_id=${account}
          AND st.status NOT IN ('completed','released','cancelled')
          AND NOT EXISTS(SELECT 1 FROM subscription_schedule_steps newer
            WHERE newer.project_id=st.project_id AND newer.schedule_id=st.schedule_id AND newer.id>st.id)
     )
    `;
}
function eligibleBase(s: PlanSnapshot, identity: string | null) {
	const sub = s.current;
	if (
		!sub?.eligible ||
		!sub.version ||
		!sub.customer ||
		!sub.renewal ||
		sub.identity !== identity ||
		sub.provider !== "stripe" ||
		sub.cancelling ||
		sub.state !== "active" ||
		sub.pending ||
		s.protectedGrant ||
		s.controlled ||
		s.pendingChange ||
		s.subscriptions.length !== 1 ||
		!s.items.some((i) => i.amount > 0 && i.quantity > 0)
	)
		return null;
	return {
		external: sub.external,
		customer: sub.customer,
		version: sub.version,
		renewal: sub.renewal,
	};
}

export async function addonActivationAllowed(
	tx: QueryExecutor,
	pid: string,
	row: Attempt,
	state: PlanSnapshot,
	account: string,
) {
	const base = row.terms.purchase?.base;
	return !!(
		base &&
		base.customer === row.stripe_customer &&
		stableJson(eligibleBase(state, row.provider_account_id)) === stableJson(base) &&
		(await executeOne(
			tx,
			sql`SELECT 1 WHERE ${compatibleAddon(pid, row.customer_id, account, sql`${row.plan_version_id}::bigint`)}`,
		))
	);
}

async function options(
	tx: QueryExecutor,
	project: ProjectInstanceContext,
	account: string,
	identity: string | null,
	selectedCurrency?: string,
) {
	const pid = project.projectInstanceId;
	const owner = await executeOne<{ id: string }>(
		tx,
		sql`
        SELECT id FROM customers WHERE project_id=${pid} AND billing_account_id=${account} AND erased_at IS NULL
    `,
	);
	if (!owner) throw new BillingError("Account not found", "BILLING_ACCOUNT_NOT_FOUND", 404);
	const state = await new CustomerPlanRepository(joinTransaction(tx)).snapshot(
		project,
		account,
		false,
		selectedCurrency,
		"",
	);
	if (
		state.pendingCheckout ||
		state.pendingChange ||
		(await executeOne(
			tx,
			sql`
        SELECT 1 FROM checkout_requests WHERE project_id=${pid} AND customer_id=${owner.id}
          AND (status='creating' OR (status='created' AND currency_released_at IS NULL AND created_at>now()-interval '24 hours'))
        UNION ALL SELECT 1 FROM commercial_action_previews WHERE project_id=${pid} AND billing_account_id=${account} AND status='executing'
        UNION ALL SELECT 1 FROM provider_operations WHERE project_id=${pid} AND billing_account_id=${account}
          AND provider='stripe' AND status IN ('prepared','in_flight','reconciling','requires_review')
    `,
		))
	)
		return [];
	const rows = await executeRows<Product>(tx, products(pid, state.selected, { ...owner, account }));
	const base = eligibleBase(state, identity);
	const result = [];
	const counts = new Map<string, number>();
	for (const row of rows) {
		const entry = `${row.kind}:${row.key}`;
		counts.set(entry, (counts.get(entry) ?? 0) + 1);
	}
	for (const item of rows) {
		if (!item.permission || (item.kind === "addon" && !base)) continue;
		if (counts.get(`${item.kind}:${item.key}`) !== 1) continue;
		const offer: PurchaseOffer = {
			kind: item.kind,
			key: item.key,
			version: item.version,
			name: item.name,
			currency: item.currency,
			unitAmountMinor: item.amount,
			interval: item.interval,
			intervalCount: item.count,
			credits: item.credits,
		};
		const purchase: PurchaseTerms = {
			offer,
			permission: item.permission,
			base: item.kind === "addon" ? base : null,
			...(selectedCurrency ? { selectedCurrency } : {}),
		};
		result.push({ item, purchase, customer: owner.id });
	}
	return result;
}
export async function purchaseOffers(
	tx: QueryExecutor,
	project: ProjectInstanceContext,
	account: string,
	identity: string | null,
	currency?: string,
) {
	return (await options(tx, project, account, identity, currency)).map(
		({ purchase }) => purchase.offer,
	);
}

async function quoteTerms(
	tx: QueryExecutor,
	project: ProjectInstanceContext,
	account: string,
	input: PurchaseSelection,
	config: PurchaseConfig,
	currency?: string,
) {
	const match = (await options(tx, project, account, config.identity, currency)).find(({ item }) =>
		sameSelection(item, input),
	);
	if (!match) unavailablePurchase();
	const { item, purchase, customer } = match;
	const terms: CheckoutTerms = {
		planKey: item.key,
		version: item.version,
		currency: item.currency,
		trialDays: null,
		card: true,
		trialEnd: "cancel",
		success: config.success,
		cancel: config.cancel,
		tax: config.tax,
		purchase,
		lines: [
			{
				price: item.price,
				product: item.product,
				store: item.store,
				component: item.component,
				quantity: 1,
				amount: item.amount,
				interval: item.interval ?? "one_time",
				count: item.count ?? 1,
			},
		],
	};
	return { terms, item, customer, offer: purchase.offer };
}
export async function previewPurchase(
	tx: QueryExecutor,
	project: ProjectInstanceContext,
	account: string,
	actor: string,
	input: PurchaseSelection & { currency?: string },
	config: PurchaseConfig,
) {
	const { terms, item, customer, offer } = await quoteTerms(
		tx,
		project,
		account,
		input,
		config,
		input.currency,
	);
	// Only unconfirmed quotes can be discarded. A confirmed ID remains a durable receipt.
	await executeRows(
		tx,
		sql`DELETE FROM plan_checkouts
        WHERE project_id=${project.projectInstanceId} AND customer_id=${customer} AND status='quoted' AND expires_at<=now()`,
	);
	const quote = await executeOne<{ id: string; expires_at: Date | string }>(
		tx,
		sql`
        INSERT INTO plan_checkouts(project_id,customer_id,plan_version_id,topup_option_id,actor,
          request_hash,terms,provider_account_id,status,expires_at)
        VALUES(${project.projectInstanceId},${customer},${item.versionId},${item.optionId},${actor},
          ${sha256Hex(stableJson(terms))},${jsonb(terms)},${config.identity},'quoted',now()+interval '10 minutes')
        RETURNING id,expires_at
    `,
	);
	if (!quote) unavailablePurchase();
	return {
		quoteId: quote.id,
		expiresAt: new Date(quote.expires_at).toISOString(),
		offer,
		automaticTax: config.tax,
	};
}

// A quote does not hold the account. Confirmation takes the common lock, rechecks
// exactly what the actor reviewed, then becomes the one recoverable Checkout attempt.
export async function confirmPurchase(
	tx: QueryExecutor,
	project: ProjectInstanceContext,
	account: string,
	actor: string,
	id: string,
	key: string,
	config: PurchaseConfig,
) {
	const pid = project.projectInstanceId;
	const owner = await lockSubscriptions(tx, pid, account);
	const prior = await executeOne<Attempt>(
		tx,
		sql`
        SELECT o.*,${account}::text AS account FROM plan_checkouts o
        WHERE project_id=${pid} AND customer_id=${owner} AND (idempotency_key=${key} OR ${key}=ANY(alternate_keys))
    `,
	);
	if (prior) {
		if (prior.id !== id || prior.actor !== actor || !prior.terms.purchase)
			throw new BillingError("Purchase request changed", "IDEMPOTENCY_CONFLICT", 409);
		return { row: prior, created: false };
	}
	const quote = await executeOne<Attempt & { quoted: boolean }>(
		tx,
		sql`
        SELECT o.*,status='quoted' AS quoted,${account}::text AS account FROM plan_checkouts o
        WHERE project_id=${pid} AND customer_id=${owner} AND id=${id} AND actor=${actor}
        FOR UPDATE
    `,
	);
	const purchase = quote?.terms.purchase;
	if (!quote || !purchase) unavailablePurchase();
	if (!quote.quoted) {
		await executeRows(
			tx,
			sql`UPDATE plan_checkouts SET alternate_keys=array_append(alternate_keys,${key}::text)
            WHERE project_id=${pid} AND id=${id}`,
		);
		return { row: quote, created: false };
	}
	if (quote.provider_account_id !== config.identity) unavailablePurchase();
	await selectWebCurrency(tx, pid, account, purchase.selectedCurrency, true);
	await executeRows(tx, sql`SELECT id FROM projects WHERE id=${pid} FOR SHARE`);
	const refreshed = await quoteTerms(
		tx,
		project,
		account,
		purchase.offer,
		config,
		purchase.selectedCurrency,
	);
	if (stableJson(refreshed.terms) !== stableJson(quote.terms)) unavailablePurchase();
	const row = await executeOne<Attempt>(
		tx,
		sql`
        UPDATE plan_checkouts SET status='creating',idempotency_key=${key},created_at=now(),updated_at=now(),
            expires_at=now()+interval '31 minutes'
        WHERE project_id=${pid} AND customer_id=${owner} AND id=${id} AND status='quoted' AND expires_at>clock_timestamp()
        RETURNING *,${account}::text AS account
    `,
	);
	if (!row) unavailablePurchase();
	return { row, created: true };
}

// Provider metadata can route a webhook but cannot authorize a credit. An owned
// Session is fulfilled only by the Checkout worker after re-reading Stripe.
// The legacy path must also ignore a markerless retry after a catalog republish.
export async function creditCheckout(
	tx: QueryExecutor,
	pid: string,
	customer: string,
	input: RecordStripeCreditPurchaseProjectionInput,
) {
	if (!input.verifiedCreditCheckoutId) {
		const owned = await executeOne(
			tx,
			sql`SELECT id FROM plan_checkouts
            WHERE project_id=${pid} AND topup_option_id IS NOT NULL
              AND (session_id=${input.checkoutSessionId ?? null} OR payment_intent_id=${input.transactionId})`,
		);
		return owned ? "handled" : null;
	}
	await executeRows(
		tx,
		sql`SELECT id FROM customers WHERE project_id=${pid} AND id=${customer} FOR UPDATE`,
	);
	const row = await executeOne<Attempt & { option: string }>(
		tx,
		sql`
        SELECT o.*,o.topup_option_id::text AS option FROM plan_checkouts o
        JOIN customers c ON c.project_id=o.project_id AND c.id=o.customer_id
        WHERE o.project_id=${pid} AND o.customer_id=${customer} AND c.erased_at IS NULL
            AND c.billing_account_id=${input.billingAccountId} AND o.id=${input.verifiedCreditCheckoutId}
            AND o.session_id=${input.checkoutSessionId ?? null} AND o.stripe_customer=${input.stripeCustomerId}
            AND o.provider_account_id IS NOT DISTINCT FROM ${input.providerAccountId ?? null}
            AND o.topup_option_id IS NOT NULL AND o.status IN ('processing','activated')
        FOR UPDATE OF o
    `,
	);
	const line = row?.terms.lines[0];
	if (
		!row ||
		!line ||
		row.terms.purchase?.offer.kind !== "credit_pack" ||
		input.purchaseKind !== "consumable" ||
		!input.paymentIntentId ||
		input.transactionId !== input.paymentIntentId ||
		line.product !== input.externalProductId ||
		line.price !== input.externalPriceId ||
		row.terms.currency !== input.currency?.toUpperCase() ||
		!input.amountPaidCents ||
		input.amountPaidCents < line.amount ||
		(!row.terms.tax && input.amountPaidCents !== line.amount) ||
		(row.payment_intent_id && row.payment_intent_id !== input.paymentIntentId)
	)
		throw new Error("Invalid credit purchase");
	return row.status === "activated"
		? "handled"
		: { id: row.id, store: line.store, option: row.option };
}
