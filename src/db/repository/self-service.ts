import { sql } from "drizzle-orm";
import { BillingError } from "../../billing/errors";
import { executeOne, executeRows } from "./query";
import type { QueryExecutor } from "./types";

export type PlanPermission = { planKey: string; version: number; enabled: boolean };
type Operation = "renewal" | "seat";

// Publishers can manage already sold versions without putting them back on sale.
export function planPermissions(operation: Operation, pid: string) {
	const eligible = sql`
		FROM plans p JOIN plan_versions v ON v.project_id=p.project_id AND v.plan_id=p.id
		WHERE p.project_id=${pid} AND v.plan_kind IN ('base','addon')
			${
				operation === "seat"
					? sql`AND v.plan_kind='base' AND EXISTS (
				SELECT 1 FROM price_components pc JOIN plan_items pi ON pi.project_id=pc.project_id AND pi.id=pc.plan_item_id
				WHERE pc.project_id=v.project_id AND pc.plan_version_id=v.id AND pc.component_kind='licensed'
					AND pi.allocation_scope='license_pool'
			)`
					: sql``
			} AND (
		 (p.active AND v.id=p.active_version_id AND v.status='published') OR EXISTS(
		  SELECT 1 FROM subscriptions s WHERE s.project_id=p.project_id AND s.plan_version_id=v.id
		  AND s.provider='stripe' AND s.channel='web' AND s.status='active'
		 )
		)
	`;
	return {
		list: (db: QueryExecutor) =>
			executeRows<PlanPermission & { sourceOnly: boolean; kind: "base" | "addon" }>(
				db,
				sql`
					SELECT p.key AS "planKey",v.version,v.plan_kind AS kind, coalesce((
					  SELECT enabled FROM self_service_plan_permissions
					  WHERE project_id=p.project_id AND plan_version_id=v.id AND operation=${operation} ORDER BY id DESC LIMIT 1
					),false) AS enabled,
					(NOT p.active OR v.id IS DISTINCT FROM p.active_version_id OR v.status<>'published') AS "sourceOnly"
					${eligible} ORDER BY p.key,v.version DESC
				`,
			),
		set: async (tx: QueryExecutor, input: PlanPermission, actor: string) => {
			const version = await executeOne<{ id: string }>(
				tx,
				sql`
					SELECT v.id ${eligible} AND p.key=${input.planKey} AND v.version=${input.version} FOR UPDATE OF p
				`,
			);
			if (!version) throw new BillingError("Plan version unavailable", "PLAN_NOT_AVAILABLE", 409);
			await executeRows(
				tx,
				sql`
					INSERT INTO self_service_plan_permissions(project_id,plan_version_id,operation,enabled,actor)
					VALUES(${pid},${version.id},${operation},${input.enabled},${actor})
				`,
			);
			return input;
		},
	};
}

export function purchaseInProgress(pid: string, account: string) {
	return sql`
        SELECT 1 FROM plan_checkouts o JOIN customers c ON c.project_id=o.project_id AND c.id=o.customer_id
        WHERE o.project_id=${pid} AND c.billing_account_id=${account}
          AND o.terms ? 'purchase' AND o.status IN ('creating','open','processing','requires_review')
    `;
}

export function renewalInProgress(pid: string, account: string) {
	return sql`
		SELECT 1 FROM renewal_changes r JOIN customers c ON c.project_id=r.project_id AND c.id=r.customer_id
		WHERE r.project_id=${pid} AND c.billing_account_id=${account} AND r.status IN ('processing','requires_review')
	`;
}

// Lock the customer first, then the subscription set in stable order. This also
// serializes acceptance with the first subscription, erasure and commercial actions.
export async function lockSubscriptions(tx: QueryExecutor, pid: string, account: string) {
	const owner = await executeOne<{ id: string }>(
		tx,
		sql`
			SELECT id FROM customers WHERE project_id=${pid} AND billing_account_id=${account} AND erased_at IS NULL FOR UPDATE
		`,
	);
	if (!owner) throw new BillingError("Account not found", "BILLING_ACCOUNT_NOT_FOUND", 404);
	await executeRows(
		tx,
		sql`
			SELECT id FROM subscriptions WHERE project_id=${pid} AND customer_id=${owner.id} ORDER BY id FOR UPDATE
		`,
	);
	return owner.id;
}

// Both entry points take the customer lock. Whichever one wins is visible
// to the other before it can dispatch a provider mutation.
export async function guardCommercialWrite(tx: QueryExecutor, pid: string, account: string) {
	await executeRows(
		tx,
		sql`SELECT id FROM customers WHERE project_id=${pid} AND billing_account_id=${account} FOR UPDATE`,
	);
	if (await executeOne(tx, purchaseInProgress(pid, account)))
		throw new BillingError(
			"Resolve the pending purchase first",
			"COMMERCIAL_EXECUTION_CONFLICT",
			409,
		);
	if (await executeOne(tx, renewalInProgress(pid, account)))
		throw new BillingError(
			"Resolve the pending renewal change first",
			"COMMERCIAL_EXECUTION_CONFLICT",
			409,
		);
}
