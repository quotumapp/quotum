import { sql } from "drizzle-orm";
import { stableJson } from "../../billing/decimal";
import { BillingError } from "../../billing/errors";
import type { ProjectInstanceContext } from "../../projects/context";
import { RepositoryModule } from "./base";
import { recordBillingEvent } from "./domain-event-facts";
import { executeOne, executeRows, jsonb } from "./query";
import {
	lockSubscriptions,
	type PlanPermission,
	planPermissions,
	renewalInProgress,
} from "./self-service";
import { enqueueStoreEventForReplay, renewalTask } from "./store-events";
import type { QueryExecutor } from "./types";

export type RenewalAction = "cancel" | "resume";
export interface RenewalInput {
	subscriptionId: string;
	action: RenewalAction;
}
interface Subscription {
	id: string;
	customerId: string;
	external: string;
	identity: string | null;
	customer: string | null;
	kind: "base" | "addon";
	planKey: string;
	version: number;
	permission: string | null;
	previous: string;
	web: boolean;
	active: boolean;
	cancelling: boolean;
	end: Date | string | null;
	settles: Date | string | null;
	pending: boolean;
	items: { id: string; quantity: number; price: string | null }[];
}
export const renewalStates = [
	"quoted",
	"processing",
	"applied",
	"failed",
	"requires_review",
] as const;
export type Renewal = {
	id: string;
	account: string;
	actor: string;
	customer_id: string;
	terms: RenewalTerms;
	status: (typeof renewalStates)[number];
	expires_at: Date | string;
	updated_at: Date | string;
	confirm_key: string | null;
	reason: string | null;
};
export type RenewalStore = ReturnType<RenewalRepository["scope"]>;
const iso = (d: string | Date | null) => (d === null ? null : new Date(d).toISOString());

export function unavailable(): never {
	throw new BillingError(
		"Refresh the subscription before changing renewal",
		"RENEWAL_CHANGE_UNAVAILABLE",
		409,
	);
}
export function missing(): never {
	throw new BillingError("Renewal change not found", "RENEWAL_CHANGE_NOT_FOUND", 404);
}
export function conflict(): never {
	throw new BillingError("Renewal confirmation already bound", "IDEMPOTENCY_CONFLICT", 409);
}

async function snapshot(db: QueryExecutor, pid: string, account: string) {
	return executeRows<Subscription>(
		db,
		sql`
			SELECT s.id, c.id AS "customerId",s.external_subscription_id AS external,s.provider_account_id AS identity,
			  (SELECT pc.external_customer_id FROM provider_customers pc
			   WHERE pc.project_id=s.project_id AND pc.customer_id=s.customer_id AND pc.provider='stripe'
			     AND pc.provider_account_id IS NOT DISTINCT FROM s.provider_account_id ORDER BY pc.created_at LIMIT 1) AS customer,
			  v.plan_kind AS kind,p.key AS "planKey",v.version,
			  (SELECT CASE WHEN enabled THEN id::text END FROM self_service_plan_permissions
			   WHERE project_id=s.project_id AND plan_version_id=s.plan_version_id AND operation='renewal'
			   ORDER BY id DESC LIMIT 1) AS permission,
			  (SELECT count(*)::text FROM renewal_changes r WHERE r.project_id=s.project_id
			    AND r.customer_id=s.customer_id AND r.confirm_key IS NOT NULL) AS previous,
			  (s.provider='stripe' AND s.channel='web' AND s.entity_id IS NULL) AS web,
			  (s.status='active' AND coalesce(s.provider_status,'active') IN ('active','trialing')
			   AND s.current_period_end>now()) AS active,
			  s.cancel_at_period_end AS cancelling,s.current_period_end AS "end",
			  (SELECT max(w.window_end_at) FROM usage_windows w JOIN plan_items i
			    ON i.project_id=w.project_id AND i.id=w.anchor_plan_item_id WHERE w.project_id=s.project_id
			    AND w.subscription_id=s.id AND i.overage_policy='allowed' AND w.window_end_at>now()) AS settles,
			  coalesce((SELECT jsonb_agg(jsonb_build_object('id',i.provider_subscription_item_id,'quantity',i.quantity,
			    'price',(SELECT sp.external_price_id FROM provider_price_bindings b
			      JOIN store_products sp ON sp.project_id=b.project_id AND sp.id=b.store_product_id
			      WHERE b.project_id=i.project_id AND b.price_component_id=i.price_component_id AND b.provider='stripe'
			        AND upper(sp.currency)=upper(i.currency) ORDER BY b.id DESC LIMIT 1)) ORDER BY i.id)
			    FROM subscription_items i WHERE i.project_id=s.project_id AND i.subscription_id=s.id AND i.active),'[]') AS items,
			  (s.provider_schedule_id IS NOT NULL OR EXISTS(
			     SELECT 1 FROM subscription_changes WHERE project_id=s.project_id AND subscription_id=s.id AND status IN ('pending','processing')
			     UNION ALL SELECT 1 FROM catalog_migration_jobs WHERE project_id=s.project_id AND subscription_id=s.id AND status IN ('pending','processing','waiting_provider')
			     UNION ALL SELECT 1 FROM plan_changes WHERE project_id=s.project_id AND customer_id=c.id AND status IN ('processing','payment_required','scheduled','requires_review')
			     UNION ALL SELECT 1 FROM plan_checkouts WHERE project_id=s.project_id AND customer_id=c.id AND status IN ('creating','open','processing','requires_review')
			     UNION ALL SELECT 1 FROM checkout_requests WHERE project_id=s.project_id AND customer_id=c.id AND status='creating'
			     UNION ALL SELECT 1 FROM commercial_action_previews WHERE project_id=s.project_id AND billing_account_id=c.billing_account_id AND status='executing'
			     UNION ALL SELECT 1 FROM provider_operations WHERE project_id=s.project_id AND billing_account_id=c.billing_account_id
			      AND provider='stripe' AND status IN ('prepared','in_flight','reconciling','requires_review')
			     UNION ALL SELECT 1 FROM subscription_schedule_steps st WHERE st.project_id=s.project_id AND st.billing_account_id=c.billing_account_id
			       AND st.status NOT IN ('completed','released','cancelled') AND NOT EXISTS(
			        SELECT 1 FROM subscription_schedule_steps n WHERE n.project_id=st.project_id AND n.schedule_id=st.schedule_id AND n.id>st.id)
			     UNION ALL ${renewalInProgress(pid, account)}
			  )) AS pending
			FROM customers c JOIN subscriptions s ON s.project_id=c.project_id AND s.customer_id=c.id
			JOIN plan_versions v ON v.project_id=s.project_id AND v.id=s.plan_version_id
			JOIN plans p ON p.project_id=v.project_id AND p.id=v.plan_id
			WHERE c.project_id=${pid} AND c.billing_account_id=${account} AND c.erased_at IS NULL
			  AND (s.status IN ('active','grace_period','billing_retry') OR
			       (s.status='cancelled' AND coalesce(s.expires_at,s.current_period_end)>now()))
			ORDER BY s.id
		`,
	);
}

function blocked(s: Subscription, all: Subscription[]) {
	if (!s.active || !s.end || !s.customer || !s.items.length) return "unavailable";
	if (s.pending) return "pending_change";
	if (s.kind === "base" && !s.cancelling) {
		const addons = all.filter((a) => a.kind === "addon");
		if (
			addons.some(
				(a) =>
					!a.web || !a.active || !a.cancelling || !a.end || a.pending || a.identity !== s.identity,
			)
		)
			return "cancel_addons_first";
		if (addons.some((a) => Number(new Date(a.end ?? 0)) > Number(new Date(s.end ?? 0))))
			return "addon_ends_later";
	}
	if (
		s.kind === "addon" &&
		s.cancelling &&
		!all.some(
			(b) =>
				b.kind === "base" &&
				b.web &&
				b.active &&
				!b.pending &&
				!b.cancelling &&
				b.identity === s.identity,
		)
	)
		return "resume_base_first";
	return null;
}

function offer(s: Subscription, all: Subscription[]) {
	return {
		subscriptionId: s.id,
		planKey: s.planKey,
		version: s.version,
		kind: s.kind,
		action: s.cancelling ? ("resume" as const) : ("cancel" as const),
		periodEnd: iso(s.end),
		blockedReason: blocked(s, all),
		postpaidUsageSettlesAt: iso(s.settles),
	};
}

function selection(all: Subscription[], input: RenewalInput) {
	const s = all.find((r) => r.id === input.subscriptionId);
	if (!s?.web || !s.permission || !s.end || !s.customer) unavailable();
	const visible = offer(s, all);
	if (visible.blockedReason || visible.action !== input.action) unavailable();
	// Freeze dependencies too. An add-on that stopped renewing after the
	// preview, or a new add-on, requires a fresh confirmation.
	const related = all
		.filter(
			(a) =>
				a.kind !== s.kind &&
				((s.kind === "base" && !s.cancelling) ||
					(s.kind === "addon" &&
						s.cancelling &&
						a.web &&
						a.active &&
						!a.cancelling &&
						a.identity === s.identity)),
		)
		.map((a) => ({ external: a.external, periodEnd: iso(a.end) }));
	return {
		visible,
		customerId: s.customerId,
		customer: s.customer,
		external: s.external,
		identity: s.identity,
		items: s.items,
		permission: s.permission,
		previous: s.previous,
		related,
		periodEnd: iso(s.end) as string,
	};
}
export type RenewalTerms = ReturnType<typeof selection>;

export class RenewalRepository extends RepositoryModule {
	scope(project: ProjectInstanceContext) {
		const pid = project.projectInstanceId;
		const permissions = planPermissions("renewal", pid);
		const select = sql`
			SELECT r.*,c.billing_account_id AS account FROM renewal_changes r
			JOIN customers c ON c.project_id=r.project_id AND c.id=r.customer_id
			WHERE r.project_id=${pid} AND c.erased_at IS NULL
		`;
		const get = async (id: string, account?: string, quote = false) =>
			(await executeOne<Renewal>(
				this.database,
				sql`
					${select} AND r.id=${id}
					AND (${account ?? null}::text IS NULL OR c.billing_account_id=${account ?? null})
					AND (${quote} OR r.status<>'quoted')
				`,
			)) ?? missing();
		const locked = async (tx: QueryExecutor, account: string, terms: RenewalTerms) => {
			await executeRows(
				tx,
				sql`SELECT id FROM plans WHERE project_id=${pid} AND key=${terms.visible.planKey} FOR SHARE`,
			);
			const current = selection(await snapshot(tx, pid, account), terms.visible);
			if (stableJson(terms) !== stableJson(current)) unavailable();
		};
		return {
			permissions: () => permissions.list(this.database),
			permission: (input: PlanPermission, actor: string) =>
				this.transaction((tx) => permissions.set(tx, input, actor)),
			list: async (account: string) => {
				const rows = await snapshot(this.database, pid, account);
				return rows.filter((r) => r.web && r.permission).map((s) => offer(s, rows));
			},
			prepare: async (account: string, input: RenewalInput) =>
				selection(await snapshot(this.database, pid, account), input),
			get,
			current: (account: string) =>
				executeOne<Renewal>(
					this.database,
					sql`${select} AND c.billing_account_id=${account} AND r.status IN ('processing','requires_review')`,
				),
			quote: async (account: string, actor: string, terms: RenewalTerms) => {
				const row = await this.transaction(async (tx) => {
					const owner = await lockSubscriptions(tx, pid, account);
					await locked(tx, account, terms);
					return executeOne<{ id: string }>(
						tx,
						sql`
							INSERT INTO renewal_changes(project_id,customer_id,subscription_id,actor,terms,expires_at)
							VALUES(${pid},${owner},${terms.visible.subscriptionId},${actor},${jsonb(terms)},least(now()+interval '15 minutes',${terms.periodEnd}::timestamptz))
							RETURNING id
						`,
					);
				});
				return get(row?.id ?? missing(), account, true);
			},
			accept: (row: Renewal, key: string) =>
				this.transaction(async (tx) => {
					const owner = await lockSubscriptions(tx, pid, row.account);
					const prior = await executeOne<{ id: string }>(
						tx,
						sql`
							SELECT id FROM renewal_changes
							WHERE project_id=${pid} AND customer_id=${owner} AND confirm_key=${key}
						`,
					);
					if (prior) {
						if (prior.id !== row.id) conflict();
						return false;
					}
					await locked(tx, row.account, row.terms);
					if (
						!(await executeOne(
							tx,
							sql`
								UPDATE renewal_changes SET status='processing',confirm_key=${key},updated_at=now()
								WHERE project_id=${pid} AND id=${row.id} AND status='quoted' AND expires_at>clock_timestamp() RETURNING id
							`,
						))
					)
						unavailable();
					await enqueueStoreEventForReplay(tx, pid, {
						provider: "stripe",
						channel: "web",
						externalEventId: null,
						eventType: renewalTask,
						transactionId: row.id,
						rawPayload: { renewalId: row.id },
						retryDelayMs: 10000,
					});
					return true;
				}),
			expired: async (row: Renewal, live: null | { end: string; cancelling: boolean }) =>
				!!(await executeOne(
					this.database,
					sql`
					SELECT 1 FROM subscriptions s
					WHERE s.project_id=${pid} AND s.customer_id=${row.customer_id} AND s.id=${row.terms.visible.subscriptionId}
						AND s.external_subscription_id=${row.terms.external} AND s.provider='stripe'
						AND s.provider_account_id IS NOT DISTINCT FROM ${row.terms.identity}
						AND ${row.terms.periodEnd}::timestamptz<=now()
						AND ${
							live
								? sql`s.status='active' AND s.current_period_end=${live.end}::timestamptz
							AND s.cancel_at_period_end=${live.cancelling}`
								: sql`s.status IN ('cancelled','expired')
							AND coalesce(s.expires_at,s.current_period_end)<=now()`
						}`,
				)),
			audit: (row: Renewal, actor: string) =>
				executeRows(
					this.database,
					sql`
						UPDATE renewal_changes SET reviews=reviews||jsonb_build_object('actor',${actor}::text,'at',now())
						WHERE project_id=${pid} AND id=${row.id}
					`,
				),
			update: async (
				row: Renewal,
				status: "failed" | "requires_review",
				reason: string | null = null,
			) => {
				await this.transaction(async (tx) => {
					const changed = await executeOne(
						tx,
						sql`
							UPDATE renewal_changes SET status=${status},reason=${reason},updated_at=now()
							WHERE project_id=${pid} AND id=${row.id} AND status=${row.status} AND status IN ('processing','requires_review')
							 AND status<>${status} RETURNING id
						`,
					);
					if (changed && status === "requires_review")
						await recordBillingEvent(tx, pid, {
							type: "renewal_change.requires_review",
							sourceKey: `renewal:${row.id}`,
							customerId: row.customer_id,
							data: {
								changeId: row.id,
								planKey: row.terms.visible.planKey,
								reason: reason ?? "unverified",
							},
						});
				});
				return get(row.id);
			},
		};
	}
}
