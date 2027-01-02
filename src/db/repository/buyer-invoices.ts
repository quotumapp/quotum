import { sql } from "drizzle-orm";
import type { InvoiceCursor } from "../../billing/insights";
import { executeRows } from "./query";
import type { QueryExecutor } from "./types";

export const issuedStates = ["paid", "open", "void", "uncollectible"] as const;
export type IssuedStatus = (typeof issuedStates)[number];
export type InvoiceSelection =
	| { id: string }
	| { limit: number; cursor: InvoiceCursor | null; status?: IssuedStatus | undefined };
export interface StoredBuyerInvoice {
	id: string;
	external: string;
	status: IssuedStatus;
	currency: string;
	payload: Record<string, unknown>;
	paid: string;
	reversed: string;
	created: string;
	paidAt: Date | null;
	updated: string;
	sent: boolean;
	attempt: number | null;
	managed: boolean;
}

// Only the account's own issued documents. Stripe references remain internal.
// Older top-up receipts have no provider payload. Their verified local amounts remain readable.
export async function issuedInvoices(
	db: QueryExecutor,
	project: string,
	owner: { id: string; external: string | null },
	live: boolean,
	selection: InvoiceSelection,
) {
	if (!owner.external) return [];
	const one = "id" in selection;
	const cursor = !one ? selection.cursor : null;
	return executeRows<StoredBuyerInvoice>(
		db,
		sql`
 SELECT i.id,i.external_invoice_id AS external,i.status,i.currency,doc.payload,
    i.amount_paid::text AS paid,i.reversed_amount::text AS reversed,i.paid_at AS "paidAt",
    i.updated_at::text AS updated,coalesce(signal.sent,false) AS sent,signal.attempt,
    EXISTS(SELECT 1 FROM plan_changes p WHERE p.project_id=i.project_id AND p.customer_id=i.customer_id
     AND (p.invoice_id=i.external_invoice_id OR (p.subscription_id=i.subscription_id AND p.status IN ('processing','payment_required','requires_review')))) AS managed,
    to_char(i.provider_created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created
 FROM billing_invoices i
 -- A paid receipt can be backed by a Checkout Session or a reconciled Subscription.
 -- Keep its ledger amounts and verify its original scope. Only project Invoice fields.
 CROSS JOIN LATERAL (SELECT CASE
   WHEN i.raw_payload->>'object'='invoice' THEN i.raw_payload
   WHEN NOT i.raw_payload?'object' AND coalesce(i.raw_payload->>'id','') !~ '^(cs|sub)_'
    AND i.external_invoice_id !~ '^cs_' THEN i.raw_payload
   ELSE '{}'::jsonb END AS payload) doc
 LEFT JOIN provider_customers pc ON pc.project_id=i.project_id AND pc.customer_id=i.customer_id AND pc.provider='stripe' AND pc.external_customer_id=${owner.external}
 LEFT JOIN buyer_invoice_payment_signals signal ON signal.project_id=i.project_id AND signal.invoice_id=i.id AND signal.provider_customer_id=pc.id
 WHERE i.project_id=${project} AND i.customer_id=${owner.id}
   AND i.status IN ('open','paid','void','uncollectible')
   AND (NOT doc.payload?'currency' OR doc.payload->>'currency'=i.currency)
   AND (NOT doc.payload?'status' OR doc.payload->>'status'=i.status)
   AND (NOT doc.payload?'id' OR doc.payload->>'id'=i.external_invoice_id)
   AND (NOT i.raw_payload?'customer' OR COALESCE(i.raw_payload->'customer'->>'id',i.raw_payload->>'customer')=${owner.external})
   AND (NOT i.raw_payload?'livemode' OR i.raw_payload->'livemode'=to_jsonb(${live}::boolean))
   ${one ? sql`AND i.id=${selection.id}` : sql``}
   ${!one && selection.status ? sql`AND i.status=${selection.status}` : sql``}
   ${cursor ? sql`AND (i.provider_created_at,i.id)<(${cursor.createdAt}::timestamptz,${cursor.id}::uuid)` : sql``}
 ORDER BY i.provider_created_at DESC,i.id DESC
 LIMIT ${one ? 1 : selection.limit + 1}`,
	);
}
