import { sql } from "drizzle-orm";
import { assertSelection, type CurrencyReview } from "../../billing/currency";
import { sha256Hex, stableJson } from "../../billing/decimal";
import { BillingError, NotFoundBillingError } from "../../billing/errors";
import { executeOne, executeRows, jsonb } from "./query";
import type { QueryExecutor } from "./types";

type Facts = {
	id: string;
	history: string[];
	pending: string[];
	obligations: string[];
	decision: string | null;
};
function state(row?: Facts) {
	const history = row?.history ?? [],
		pending = row?.pending ?? [],
		obligations = row?.obligations ?? [];
	const locked = row?.decision ?? (history.length === 1 ? (history[0] ?? null) : null);
	return {
		history,
		pending,
		obligations,
		locked,
		reviewRequired: !row?.decision && history.length > 1,
	};
}
// Financial facts survive refunds. A mobile storefront never selects a web currency.
async function accounts(tx: QueryExecutor, projectId: string, account?: string) {
	return executeRows<Facts>(
		tx,
		sql`
 SELECT c.id,
 ARRAY(SELECT upper(currency) FROM purchases WHERE project_id=c.project_id AND customer_id=c.id AND channel='web' AND provider IN ('stripe','paddle') AND amount_paid_minor>0 AND currency IS NOT NULL AND status IN ('completed','refunded')
 UNION SELECT paid_currency FROM checkout_requests WHERE project_id=c.project_id AND customer_id=c.id AND paid_currency IS NOT NULL
 UNION SELECT upper(currency) FROM billing_invoices WHERE project_id=c.project_id AND customer_id=c.id AND amount_paid>0 AND (paid_at IS NOT NULL OR status='paid') ORDER BY 1) AS history,
 ARRAY(SELECT upper(i.currency) FROM billing_invoices i WHERE i.project_id=c.project_id AND i.customer_id=c.id AND i.status IN ('draft','open')
 UNION SELECT upper(sp.currency) FROM subscriptions s JOIN store_products sp ON sp.project_id=s.project_id AND sp.id=s.store_product_id
 WHERE s.project_id=c.project_id AND s.customer_id=c.id AND s.channel='web' AND sp.currency IS NOT NULL AND (s.provider_status='paused' OR s.status IN ('active','billing_retry','grace_period') OR (s.status='cancelled' AND s.expires_at>now())) ORDER BY 1) obligations,
 ARRAY(SELECT st.request->'quote'->>'currency' FROM subscription_schedule_steps st WHERE st.project_id=c.project_id AND st.billing_account_id=c.billing_account_id AND st.status NOT IN ('completed','released','cancelled') AND NOT EXISTS (SELECT 1 FROM subscription_schedule_steps newer WHERE newer.project_id=st.project_id AND newer.schedule_id=st.schedule_id AND newer.id>st.id)
 UNION SELECT upper(terms->>'currency') FROM plan_checkouts WHERE project_id=c.project_id AND customer_id=c.id AND status IN ('creating','open','processing','requires_review')
 UNION SELECT selected_currency FROM checkout_requests WHERE project_id=c.project_id AND customer_id=c.id AND currency_released_at IS NULL AND selected_currency IS NOT NULL
 UNION SELECT upper(g.invoice_conversion->>'currency') FROM plan_grants g WHERE g.project_id=c.project_id AND g.customer_id=c.id AND g.origin='trial' AND g.status IN ('active','expired') AND g.invoice_conversion->>'status'='pending' AND g.invoice_conversion->>'currency' IS NOT NULL
 UNION SELECT upper(currency) FROM auto_topup_jobs WHERE project_id=c.project_id AND customer_id=c.id AND status IN ('pending','processing','requires_review','provider_action_required') AND currency IS NOT NULL
 UNION SELECT target->'binding'->>'currency' FROM paddle_checkout_reservations WHERE project_id=c.project_id AND billing_account_id=c.billing_account_id AND closed_at IS NULL
 UNION SELECT upper(request->>'purchaseCurrency') FROM provider_operations WHERE project_id=c.project_id AND billing_account_id=c.billing_account_id AND status NOT IN ('failed','succeeded') AND request->>'purchaseCurrency' IS NOT NULL ORDER BY 1) pending,
 (SELECT currency FROM pricing_reviews WHERE project_id=c.project_id AND customer_id=c.id ORDER BY created_at DESC,id DESC LIMIT 1) decision
 FROM customers c WHERE c.project_id=${projectId} AND c.erased_at IS NULL AND (${account ?? null}::text IS NULL OR c.billing_account_id=${account ?? null}) ORDER BY c.id`,
	);
}
export async function pricingEnabled(tx: QueryExecutor, id: string) {
	return !!(await executeOne(
		tx,
		sql`SELECT 1 FROM pricing_reviews WHERE project_id=${id} AND customer_id IS NULL LIMIT 1`,
	));
}
export async function selectWebCurrency(
	tx: QueryExecutor,
	id: string,
	account: string,
	requested?: string,
	claim = false,
) {
	if (claim) {
		await executeRows(
			tx,
			sql`SELECT pg_advisory_xact_lock_shared(hashtextextended('pricing:'||${id}::text,0))`,
		);
		await executeRows(
			tx,
			sql`SELECT pg_advisory_xact_lock(hashtextextended('currency:'||${id}::text||':'||${account},0))`,
		);
	}
	const active = await pricingEnabled(tx, id);
	if (!active && claim) return;
	const row = active ? (await accounts(tx, id, account))[0] : undefined;
	const selected = assertSelection(active, state(row), requested);
	if (row && selected) {
		const missing = await executeOne(
			tx,
			sql`SELECT 1 FROM control_policies p WHERE p.project_id=${id} AND p.customer_id=${row.id} AND p.control_kind='spend_limit' AND p.active AND (p.expires_at IS NULL OR p.expires_at>now()) AND NOT EXISTS(SELECT 1 FROM control_policies s WHERE s.project_id=p.project_id AND s.customer_id=p.customer_id AND s.control_kind=p.control_kind AND s.source_type=p.source_type AND s.entity_id IS NOT DISTINCT FROM p.entity_id AND s.contract_id IS NOT DISTINCT FROM p.contract_id AND s.currency=${selected} AND s.active AND (s.expires_at IS NULL OR s.expires_at>now())) LIMIT 1`,
		);
		if (missing)
			throw new BillingError(
				"No matching spend cap for this currency",
				"CURRENCY_CAP_MISSING",
				409,
			);
	}
	return selected;
}
async function report(tx: QueryExecutor, id: string, query: CurrencyReview, actor: string) {
	const rows = await accounts(tx, id, query.billingAccountId);
	if (query.billingAccountId && !rows.length)
		throw new NotFoundBillingError("Account not found", "BILLING_ACCOUNT_NOT_FOUND");
	const health = await executeOne<{
		revision: number | null;
		missingBindings: number;
		missingCaps: number;
	}>(
		tx,
		sql`
 WITH active AS (SELECT pc.* FROM price_components pc JOIN plans p ON p.project_id=pc.project_id AND p.active_version_id=pc.plan_version_id AND p.active WHERE pc.project_id=${id} AND EXISTS (SELECT 1 FROM provider_price_bindings web WHERE web.project_id=pc.project_id AND web.price_component_id=pc.id AND web.channel='web')),
 prices AS (SELECT a.id,a.project_id,a.plan_version_id,a.currency FROM active a UNION ALL SELECT a.id,a.project_id,a.plan_version_id,b->>'currency' FROM active a CROSS JOIN LATERAL jsonb_array_elements(a.price_book) b)
 SELECT cr.revision::integer revision,
 (SELECT count(*)::integer FROM prices p WHERE NOT EXISTS (SELECT 1 FROM provider_price_bindings b JOIN store_products s ON s.project_id=b.project_id AND s.id=b.store_product_id WHERE b.project_id=p.project_id AND b.price_component_id=p.id AND b.channel='web' AND b.status='published' AND s.active AND upper(s.currency)=p.currency AND s.external_price_id IS NOT NULL)) "missingBindings",
 (SELECT count(*)::integer FROM prices p WHERE EXISTS(SELECT 1 FROM control_policies cp WHERE cp.project_id=p.project_id AND cp.plan_version_id=p.plan_version_id AND cp.control_kind='spend_limit' AND cp.active) AND NOT EXISTS(SELECT 1 FROM control_policies cp WHERE cp.project_id=p.project_id AND cp.plan_version_id=p.plan_version_id AND cp.control_kind='spend_limit' AND cp.active AND cp.currency=p.currency)) "missingCaps"
 FROM projects project LEFT JOIN catalog_revisions cr ON cr.project_id=project.id AND cr.id=project.published_catalog_revision_id WHERE project.id=${id}`,
	);
	if (!health) throw new Error("Unknown project");
	const data = {
		...health,
		enabled: await pricingEnabled(tx, id),
		paidAccounts: rows.filter((r) => r.history.length).length,
		conflicts: rows.filter((r) => state(r).reviewRequired).length,
		pendingAccounts: rows.filter((r) => r.pending.length).length,
		...state(query.billingAccountId ? rows[0] : undefined),
	};
	return {
		customerId: query.billingAccountId ? rows[0]?.id : null,
		data: { ...data, reviewHash: sha256Hex(stableJson({ id, query, actor, data, rows })) },
	};
}
export async function reviewCurrency(
	tx: QueryExecutor,
	id: string,
	actor: string,
	query: CurrencyReview,
	execute?: { key: string; reviewHash: string },
) {
	if (!execute) return (await report(tx, id, query, actor)).data;
	await executeRows(
		tx,
		sql`SELECT pg_advisory_xact_lock(hashtextextended('pricing:'||${id}::text,0))`,
	);
	const key = sha256Hex(execute.key),
		request = sha256Hex(stableJson({ query, actor, reviewHash: execute.reviewHash }));
	const prior = await executeOne<{
		request_hash: string;
		receipt: Awaited<ReturnType<typeof report>>["data"];
	}>(
		tx,
		sql`SELECT request_hash,receipt FROM pricing_reviews WHERE project_id=${id} AND idempotency_hash=${key}`,
	);
	if (prior) {
		if (prior.request_hash !== request)
			throw new BillingError("Pricing request changed", "IDEMPOTENCY_CONFLICT", 409);
		return prior.receipt;
	}
	const { data, customerId } = await report(tx, id, query, actor);
	if (data.reviewHash !== execute.reviewHash)
		throw new BillingError("Review pricing again", "PRICING_REVIEW_STALE", 409);
	const currency = query.currency?.toUpperCase();
	if (
		customerId
			? !data.enabled ||
				!currency ||
				!data.reviewRequired ||
				!data.history.includes(currency) ||
				[...data.obligations, ...data.pending].some((c) => c !== currency)
			: currency || data.enabled || data.missingCaps || data.missingBindings
	)
		throw new BillingError(
			"Pricing decision conflicts with the current configuration or obligations",
			"CURRENCY_REVIEW_REQUIRED",
			409,
		);
	const receipt = {
		...data,
		enabled: true,
		...(currency ? { locked: currency, reviewRequired: false, conflicts: 0 } : {}),
	};
	await executeRows(
		tx,
		sql`INSERT INTO pricing_reviews(project_id,customer_id,actor,request_hash,idempotency_hash,currency,receipt) VALUES(${id},${customerId ?? null},${actor},${request},${key},${currency ?? null},${jsonb(receipt)})`,
	);
	return receipt;
}
