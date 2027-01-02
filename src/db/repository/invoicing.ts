import { sql } from "drizzle-orm";
import type Stripe from "stripe";
import { BillingError } from "../../billing/errors";
import {
	ageReceivables,
	type InvoiceAction,
	type PricedLine,
	refuse,
} from "../../billing/invoicing";
import type { DomainEventType } from "../../events/types";
import { stripeInvoiceView } from "../../providers/stripe/invoice-view";
import { RepositoryModule } from "./base";
import { recordBillingEvent } from "./domain-event-facts";
import { executeOne, executeRows, jsonb } from "./query";
import { calculatePersistedPriceCharge } from "./usage-invoice-periods";

export type ReceivableQuery = {
	billingAccountId?: string;
	status?: string;
	subscriptionId?: string;
	from?: string;
	to?: string;
	overdue?: string;
	cursor?: string;
	limit: number;
};
export interface InvoiceOwner {
	id: string;
	external: string | null;
	account: string;
}
export type DocumentKind = "standalone" | "usage" | "subscription" | "threshold" | "auto_topup";
interface Receivable {
	id: string;
	account: string;
	external: string;
	status: string;
	currency: string;
	paid: string;
	subscription: string | null;
	payload: Record<string, unknown>;
	ar: Record<string, unknown>;
	created: Date | string;
	history: unknown[];
}
export class InvoiceRepository extends RepositoryModule {
	async list(project: string, query: ReceivableQuery) {
		const filter = sql`i.project_id=${project} AND c.erased_at IS NULL
 ${query.billingAccountId ? sql`AND c.billing_account_id=${query.billingAccountId}` : sql``}
 ${query.status ? sql`AND i.status=${query.status}` : sql``}
 ${query.subscriptionId ? sql`AND i.external_subscription_id=${query.subscriptionId}` : sql``}
 ${query.from ? sql`AND i.provider_created_at>=${query.from}::timestamptz` : sql``}
 ${query.to ? sql`AND i.provider_created_at<${query.to}::timestamptz` : sql``}
 ${query.overdue ? sql`AND coalesce(i.status in ('open','uncollectible') AND (i.ar->>'due')::bigint<extract(epoch from now()) AND (i.ar->>'remaining')::bigint>0,false)=${query.overdue === "true"}` : sql``}`;
		const rows = await executeRows<Receivable>(
			this.database,
			sql`SELECT i.id,c.billing_account_id account,i.external_invoice_id external,i.status,i.currency,i.amount_paid paid,i.external_subscription_id subscription,i.raw_payload payload,i.ar,i.provider_created_at created,
 (SELECT coalesce(jsonb_agg(jsonb_build_object('operation',o.operation,'actor',o.request->>'actor','status',o.status,'at',o.created_at,'reason',o.request->>'reason','reference',o.request->>'reference','errorCode',o.error_code,'id',o.id) ORDER BY o.created_at DESC),'[]') FROM provider_operations o WHERE o.project_id=i.project_id AND o.billing_account_id=c.billing_account_id AND o.provider='stripe' AND (o.provider_object_id=i.external_invoice_id OR o.checkpoint->>'draft'=i.external_invoice_id OR o.request->>'invoiceId'=i.id::text)) history
 FROM billing_invoices i JOIN customers c ON c.id=i.customer_id AND c.project_id=i.project_id
 WHERE ${filter}
 ${query.cursor ? sql`AND (i.provider_created_at,i.id)<(SELECT provider_created_at,id FROM billing_invoices WHERE project_id=${project} AND id=${query.cursor})` : sql``}
 ORDER BY i.provider_created_at DESC,i.id DESC LIMIT ${query.limit + 1}`,
		);
		const aging = await executeRows<{ currency: string; remaining: string; due: string | null }>(
			this.database,
			sql`SELECT i.currency, SUM(coalesce((i.ar->>'remaining')::bigint,(i.raw_payload->>'amount_remaining')::bigint,0)) remaining,i.ar->>'due' due FROM billing_invoices i JOIN customers c ON c.id=i.customer_id AND c.project_id=i.project_id WHERE ${filter} AND i.status IN ('open','uncollectible') GROUP BY i.currency,i.ar->>'due'`,
		);
		return {
			items: rows.slice(0, query.limit).map((r) => {
				const { lines, number, totalMinor, amountDueMinor } = stripeInvoiceView(r.payload);
				return {
					id: r.id,
					billingAccountId: r.account,
					externalInvoiceId: r.external,
					subscriptionId: r.subscription,
					number,
					status: r.status,
					currency: r.currency,
					amountPaidMinor: Number(r.paid),
					totalMinor,
					amountDueMinor,
					createdAt: new Date(r.created).toISOString(),
					lines,
					history: r.history,
					details: {
						collectionMethod: r.payload?.collection_method,
						due: r.payload?.due_date,
						remaining: r.payload?.amount_remaining,
						...r.ar,
					} as Record<string, unknown>,
				};
			}),
			nextCursor: rows.length > query.limit ? (rows[query.limit - 1]?.id ?? null) : null,
			summary: ageReceivables(
				aging.map((a) => ({
					currency: a.currency,
					remaining: Number(a.remaining),
					due: a.due === null ? null : Number(a.due),
				})),
				Date.now() / 1000,
			),
		};
	}
	async owner(project: string, account: string, identity: string) {
		const owner = await executeOne<InvoiceOwner>(
			this.database,
			sql`SELECT c.id,c.billing_account_id account,p.external_customer_id external,p.provider_account_id identity FROM customers c LEFT JOIN provider_customers p ON p.project_id=c.project_id AND p.customer_id=c.id AND p.provider='stripe' WHERE c.project_id=${project} AND c.billing_account_id=${account} AND c.erased_at is null AND (p.provider_account_id IS NULL OR p.provider_account_id=${identity})`,
		);
		if (!owner)
			throw new BillingError("Billing account not found", "BILLING_ACCOUNT_NOT_FOUND", 404);
		return owner;
	}
	async link(project: string, owner: InvoiceOwner, identity: string, external: string) {
		await this.database.execute(sql`INSERT INTO provider_customers(project_id,customer_id,provider,provider_account_id,external_customer_id)
 SELECT project_id,id,'stripe',${identity},${external} FROM customers WHERE id=${owner.id} AND project_id=${project} AND erased_at IS NULL ON CONFLICT DO NOTHING`);
		if ((await this.owner(project, owner.account, identity)).external !== external)
			refuse("Stripe customer mapping changed");
	}
	async externalId(project: string, customer: string, id: string) {
		const row = await executeOne<{ external_invoice_id: string }>(
			this.database,
			sql`SELECT external_invoice_id FROM billing_invoices WHERE project_id=${project} AND customer_id=${customer} AND id=${id}`,
		);
		if (!row) throw new BillingError("Invoice not found", "INVOICE_NOT_FOUND", 404);
		return row.external_invoice_id;
	}
	async catalog(project: string, action: InvoiceAction, customer: string) {
		const lines: PricedLine[] = [];
		if (action.kind !== "create") return lines;
		for (const item of action.catalogLines ?? []) {
			const price = await executeOne<{
				id: string;
				currency: string;
				pricing_model: "flat" | "graduated" | "volume";
				billing_units: string;
				unit_amount_minor: string;
			}>(
				this.database,
				sql`SELECT p.id::text,coalesce(book->>'currency',p.currency) currency,p.pricing_model,p.billing_units::text,coalesce(book->>'unitAmountMinor',p.unit_amount_minor::text) unit_amount_minor FROM price_components p LEFT JOIN LATERAL jsonb_array_elements(p.price_book) book ON book->>'currency'=${action.currency.toUpperCase()} AND EXISTS(SELECT 1 FROM pricing_reviews WHERE project_id=p.project_id AND customer_id IS NULL) JOIN plan_versions v ON v.id=p.plan_version_id AND v.project_id=p.project_id JOIN plans b ON b.id=v.plan_id AND b.project_id=p.project_id WHERE p.project_id=${project} AND b.key=${item.planKey} AND v.version=${item.version} AND v.status='published' AND (v.visibility='public' OR v.customer_id=${customer}) AND p.key=${item.priceKey}`,
			);
			if (
				!price ||
				price.currency.toLowerCase() !== action.currency.toLowerCase() ||
				Number(item.quantity) <= 0
			)
				refuse("Catalog price unavailable for quantity or currency");
			const charge = await calculatePersistedPriceCharge(this.database, {
				projectId: project,
				priceComponentId: price.id,
				currency: price.currency,
				pricingModel: price.pricing_model,
				usageQuantity: item.quantity,
				includedQuantity: "0",
				billingUnits: price.billing_units,
				unitAmountMinor: BigInt(price.unit_amount_minor),
			});
			lines.push({
				id: `catalog:${lines.length}`,
				description: `${item.planKey} · ${item.priceKey} × ${item.quantity}`,
				amountMinor: Number(charge.amountMinor),
			});
		}
		return lines;
	}
	async checkpoint(project: string, id: string, step: string, object: string) {
		const row = await executeOne(
			this.database,
			sql`UPDATE provider_operations SET checkpoint=checkpoint||jsonb_build_object(${step}::text,${object}::text) WHERE project_id=${project} AND id=${id} AND status='in_flight' AND lease_until>clock_timestamp() RETURNING id`,
		);
		if (!row) throw new Error("Invoice operation lease expired");
	}
	// Only called from the verified Stripe observer after retrieving the current document.
	// Keep evidence on the live customer link. Replaying a signed event is idempotent.
	async recordBuyerSignal(
		project: string,
		customer: string,
		external: string,
		identity: string | null,
		invoice: string,
		sent: boolean,
		attempt: number | null,
	) {
		await this.database.execute(sql`INSERT INTO buyer_invoice_payment_signals(project_id,invoice_id,provider_customer_id,sent,attempt)
 SELECT i.project_id,i.id,p.id,${sent},${attempt} FROM billing_invoices i
 JOIN provider_customers p ON p.project_id=i.project_id AND p.customer_id=i.customer_id AND p.provider='stripe'
 JOIN customers c ON c.project_id=i.project_id AND c.id=i.customer_id AND c.erased_at IS NULL
 WHERE i.project_id=${project} AND i.customer_id=${customer} AND i.external_invoice_id=${invoice} AND i.status='open'
 AND p.external_customer_id=${external} AND p.provider_account_id IS NOT DISTINCT FROM ${identity}
 ON CONFLICT(project_id,invoice_id,provider_customer_id) DO UPDATE SET
 sent=buyer_invoice_payment_signals.sent OR EXCLUDED.sent,
 attempt=greatest(buyer_invoice_payment_signals.attempt,EXCLUDED.attempt)`);
	}
	async mirror(
		project: string,
		owner: InvoiceOwner,
		i: Stripe.Invoice,
		credits: Stripe.CreditNote[],
		observed: number,
		kind?: DocumentKind,
		failed = false,
	) {
		if (!i.id || !owner.external || owner.external !== i.customer || !i.status)
			refuse("Unexpected Stripe invoice identity");
		const sub = i.parent?.subscription_details?.subscription;
		let subscription = typeof sub === "string" ? sub : (sub?.id ?? null);
		let replaces: string | null = null;
		// A corrected or prorated invoice is created outside Stripe's subscription cycle.
		// Only link it to a subscription through a local, scoped operation receipt.
		if (!subscription && i.metadata?.quotum_operation) {
			const reference = await executeOne<{ external: string | null; replaced: string | null }>(
				this.database,
				sql`SELECT coalesce(o.request->>'subscriptionId',prior.external_subscription_id) external,
 CASE WHEN o.operation='invoice.reissue' AND o.checkpoint->>'replaced'=prior.external_invoice_id THEN prior.external_invoice_id END replaced FROM provider_operations o
 LEFT JOIN billing_invoices prior ON prior.project_id=o.project_id AND prior.customer_id=${owner.id} AND prior.id::text=o.request->>'invoiceId'
 WHERE o.project_id=${project} AND o.provider='stripe' AND o.id::text=${i.metadata.quotum_operation} AND o.billing_account_id=${owner.account} AND o.checkpoint->>'draft'=${i.id} AND o.operation IN ('invoice.change','invoice.reissue')`,
			);
			subscription = reference?.external ?? null;
			replaces = reference?.replaced ?? null;
		}
		const ar = {
			kind: kind ?? (subscription ? "subscription" : "standalone"),
			remaining: i.amount_remaining,
			due: i.due_date,
			collectionMethod: i.collection_method,
			failed: failed && i.collection_method === "charge_automatically" && i.status === "open",
			template: i.rendering?.template,
			observed,
			subtotal: i.subtotal,
			taxes: i.total_taxes,
			discounts: i.total_discount_amounts,
			replaces,
			payments: i.payments?.data.map((p) => ({
				id: p.id,
				status: p.status,
				amountPaid: p.amount_paid,
				currency: p.currency,
			})),
			credits: credits.map((n) => ({
				id: n.id,
				number: n.number,
				status: n.status,
				amount: n.amount,
				balanceTransaction:
					typeof n.customer_balance_transaction === "string"
						? n.customer_balance_transaction
						: n.customer_balance_transaction?.id,
				external: n.out_of_band_amount,
				refunds: n.refunds?.map((r) => (typeof r.refund === "string" ? r.refund : r.refund.id)),
			})),
		};
		const paid = i.status_transitions.paid_at
			? new Date(i.status_transitions.paid_at * 1000).toISOString()
			: null;
		return this.transaction(async (tx) => {
			const row = await executeOne<{ id: string; subscription_id: string | null }>(
				tx,
				sql`INSERT INTO billing_invoices(project_id,customer_id,external_invoice_id,external_subscription_id,subscription_id,status,amount_paid,currency,paid_at,provider_created_at,raw_payload,ar)
 SELECT c.project_id,c.id,${i.id},${subscription},s.id,${i.status},${i.amount_paid},${i.currency},${paid},to_timestamp(${i.created}),${jsonb(i)},${jsonb(ar)}
 FROM customers c JOIN provider_customers p ON p.customer_id=c.id AND p.project_id=c.project_id AND p.provider='stripe' AND p.external_customer_id=${owner.external}
 LEFT JOIN subscriptions s ON s.project_id=c.project_id AND s.customer_id=c.id AND s.provider='stripe' AND s.external_subscription_id=${subscription}
 WHERE c.project_id=${project} AND c.id=${owner.id} AND c.erased_at IS NULL
 ON CONFLICT(project_id,external_invoice_id) DO UPDATE SET
 ar=EXCLUDED.ar||CASE WHEN billing_invoices.ar?'kind' THEN jsonb_build_object('kind',billing_invoices.ar->>'kind') ELSE '{}'::jsonb END,
 raw_payload=EXCLUDED.raw_payload,amount_paid=EXCLUDED.amount_paid,paid_at=EXCLUDED.paid_at,status=EXCLUDED.status,external_subscription_id=coalesce(EXCLUDED.external_subscription_id,billing_invoices.external_subscription_id),subscription_id=coalesce(EXCLUDED.subscription_id,billing_invoices.subscription_id),updated_at=now()
 WHERE billing_invoices.customer_id=EXCLUDED.customer_id AND coalesce((billing_invoices.ar->>'observed')::bigint,0)<=${observed} AND (billing_invoices.status NOT IN ('paid','void') OR billing_invoices.status=EXCLUDED.status)
 RETURNING id,subscription_id`,
			);
			if (!row) return;
			const invoice = {
				id: row.id,
				externalInvoiceId: i.id,
				provider: "stripe" as const,
				status: i.status ?? "draft",
				amountPaidMinor: i.amount_paid,
				currency: i.currency,
				paidAt: paid,
				subscriptionId: row.subscription_id,
				externalSubscriptionId: subscription,
			};
			const emit = (type: Extract<DomainEventType, `invoice.${string}`>, key = i.id) =>
				recordBillingEvent(tx, project, {
					type,
					sourceKey: `${type}:${key}`,
					customerId: owner.id,
					data: { invoice },
				});
			await emit("invoice.created");
			if (i.status_transitions.finalized_at) await emit("invoice.finalized");
			if (i.status === "void") await emit("invoice.voided");
			// Only a Stripe subscription parent also goes through the subscription event path.
			if (i.status === "paid" && !sub) await emit("invoice.paid");
			if (failed && !sub) await emit("invoice.payment_failed", `${i.id}:${i.attempt_count}`);
			if (ar.replaces) await emit("invoice.replaced");
			if (
				i.status === "open" &&
				i.due_date &&
				i.due_date < observed / 1000 &&
				i.amount_remaining > 0
			)
				await emit("invoice.overdue");
			for (const credit of credits)
				if (credit.status === "issued") await emit("invoice.credit_note_issued", credit.id);
			return row.id;
		});
	}
}
