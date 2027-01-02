import { sql } from "drizzle-orm";
import { BillingError } from "../../billing/errors";
import type { ProjectInstanceContext } from "../../projects/context";
import { RepositoryModule } from "./base";
import { type InvoiceSelection, issuedInvoices } from "./buyer-invoices";
import { executeOne, executeRows } from "./query";
import type { QueryExecutor } from "./types";

export const buyerActions = ["payment_methods", "invoice_history", "invoice_payments"] as const;
export type BuyerAction = (typeof buyerActions)[number];
export type BuyerStore = ReturnType<BuyerBillingRepository["scope"]>;

async function latest(db: QueryExecutor, pid: string) {
	return executeRows<{ id: string; action: BuyerAction; enabled: boolean }>(
		db,
		sql`
 SELECT DISTINCT ON (action) id::text AS id,action,enabled FROM buyer_billing_permissions
 WHERE project_id=${pid} ORDER BY action,buyer_billing_permissions.id DESC`,
	);
}

function listing(rows: Awaited<ReturnType<typeof latest>>, mirror: boolean) {
	return buyerActions.map((action) => ({
		action,
		enabled: rows.find((row) => row.action === action)?.enabled ?? false,
		...(action === "invoice_payments" ? { available: mirror } : {}),
	}));
}

export async function buyerPermission(db: QueryExecutor, pid: string, action: BuyerAction) {
	const row = (await latest(db, pid)).find((p) => p.action === action);
	if (!row?.enabled)
		throw new BillingError("Customer billing action is disabled", "BUYER_BILLING_DISABLED", 403);
	return row.id;
}

export function changedSetup(): never {
	throw new BillingError(
		"Payment method details changed. Review again before continuing.",
		"PAYMENT_METHOD_REVIEW_STALE",
		409,
	);
}

export function setupKeyConflict(): never {
	throw new BillingError("Payment setup key already used", "IDEMPOTENCY_CONFLICT", 409);
}

export async function billingOwner(
	db: QueryExecutor,
	pid: string,
	account: string,
	identity: string | null,
) {
	const owner = await executeOne<{ id: string; external: string | null; identity: string | null }>(
		db,
		sql`
 SELECT c.id,pc.external_customer_id AS external,pc.provider_account_id AS identity
 FROM customers c LEFT JOIN provider_customers pc ON pc.project_id=c.project_id
 AND pc.customer_id=c.id AND pc.provider='stripe'
 WHERE c.project_id=${pid} AND c.billing_account_id=${account} AND c.erased_at IS NULL`,
	);
	if (!owner) throw new BillingError("Billing account not found", "BILLING_ACCOUNT_NOT_FOUND", 404);
	if (owner.external !== null && owner.identity !== identity)
		throw new BillingError(
			"Stripe customer unavailable on this connection",
			"BUYER_CUSTOMER_MISMATCH",
			409,
		);
	return owner;
}

export class BuyerBillingRepository extends RepositoryModule {
	scope(project: ProjectInstanceContext) {
		const db = this.database,
			pid = project.projectInstanceId;
		return {
			livemode: project.environment === "production",
			permissions: async (mirror = false) => listing(await latest(db, pid), mirror),
			paymentPermission: async () =>
				(await latest(db, pid)).find((p) => p.action === "invoice_payments" && p.enabled)?.id,
			setPermission: (
				change: { action: BuyerAction; enabled: boolean },
				actor: string,
				mirror = false,
			) =>
				this.transaction(async (tx) => {
					// Serialize decisions across publisher identities. Never reinstate an earlier review on re-enable.
					await tx.execute(sql`SELECT id FROM projects WHERE id=${pid} FOR NO KEY UPDATE`);
					if (change.action === "invoice_payments" && change.enabled) {
						if (!mirror)
							throw new BillingError(
								"Enable the Stripe invoice mirror first",
								"INVOICE_MIRROR_REQUIRED",
								409,
							);
						if (!(await latest(tx, pid)).some((p) => p.action === "invoice_history" && p.enabled))
							throw new BillingError(
								"Enable invoice history before invoice payments",
								"INVOICE_HISTORY_REQUIRED",
								409,
							);
					}
					if (
						change.action === "invoice_history" &&
						!change.enabled &&
						(await latest(tx, pid)).some((p) => p.action === "invoice_payments" && p.enabled)
					)
						await tx.execute(
							sql`INSERT INTO buyer_billing_permissions(project_id,action,enabled,actor) VALUES(${pid},'invoice_payments',false,${actor})`,
						);
					await tx.execute(sql`INSERT INTO buyer_billing_permissions(project_id,action,enabled,actor)
 VALUES(${pid},${change.action},${change.enabled},${actor})`);
					return listing(await latest(tx, pid), mirror);
				}),
			permission: (action: BuyerAction) => buyerPermission(db, pid, action),
			owner: (account: string, identity: string | null) => billingOwner(db, pid, account, identity),
			issued: (owner: { id: string; external: string | null }, selection: InvoiceSelection) =>
				issuedInvoices(db, pid, owner, project.environment === "production", selection),
			setup: async (
				customerId: string,
				selector: { id: string } | { key: string } | { current: true },
				actor: string,
			) => {
				const row = await executeOne<{
					id: string;
					buyer_actor: string;
					buyer_review: string;
					currency: string;
					provider_customer_id: string;
					provider_account_id: string | null;
					status: import("../../billing/payment-setup").PaymentSetupStatus;
					expires_at: Date;
					link: string | null;
					card: import("../../billing/payment-setup").PaymentSetupCard | null;
				}>(
					db,
					sql`
 SELECT id,buyer_actor,buyer_review,currency,provider_customer_id,provider_account_id,status,expires_at,
 CASE WHEN status='awaiting_customer' AND expires_at>clock_timestamp() THEN session_url END AS link,
 CASE WHEN default_payment_method_id IS NOT NULL THEN jsonb_build_object(
 'brand',card_brand,'last4',card_last4,'expMonth',card_exp_month,'expYear',card_exp_year) END AS card
 FROM payment_setup_sessions
 WHERE project_id=${pid} AND customer_id=${customerId} AND buyer_actor IS NOT NULL AND
 ${"key" in selector ? sql`buyer_key=${selector.key}` : sql`buyer_actor=${actor} AND ${"id" in selector ? sql`id=${selector.id}` : sql`status NOT IN ('completed','expired')`}`}
 ORDER BY created_at DESC LIMIT 1`,
				);
				if (row && row.buyer_actor !== actor) setupKeyConflict();
				return row;
			},

			subscriptions: (customerId: string, identity: string | null) =>
				executeRows<{ subscriptionId: string; external: string; planKey: string }>(
					db,
					sql`
 SELECT s.id AS "subscriptionId",s.external_subscription_id AS external,p.key AS "planKey"
 FROM subscriptions s JOIN plan_versions v ON v.project_id=s.project_id AND v.id=s.plan_version_id
 JOIN plans p ON p.project_id=v.project_id AND p.id=v.plan_id
 WHERE s.project_id=${pid} AND s.customer_id=${customerId} AND s.provider='stripe'
 AND s.provider_account_id IS NOT DISTINCT FROM ${identity} ORDER BY s.id`,
				),
		};
	}
}
