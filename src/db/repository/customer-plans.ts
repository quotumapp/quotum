import { sql } from "drizzle-orm";
import { NotFoundBillingError } from "../../billing/errors";
import type { ScheduleQuote } from "../../billing/schedules";
import type { ProjectInstanceContext } from "../../projects/context";
import { isJoinedTransactionExecutor, RepositoryModule } from "./base";
import { meterLimitScopeConflictQuery } from "./meter-limit-scope-guards";
import { planTrialUsedSql } from "./plan-grants";
import { executeOne, executeRows } from "./query";
import { renewalInProgress } from "./self-service";
import { selectWebCurrency } from "./web-currency";

interface Subscription {
	sourceKey: string;
	sourceVersion: number;
	identity: string | null;
	permission: string | null;
	eligible: boolean;
	id: string;
	external: string;
	customer: string | null;
	provider: string;
	version: string | null;
	privatePlan: boolean;
	updated: string;
	rank: number | null;
	state: string;
	cancelling: boolean;
	renewal: string | null;
	pending: string | null;
	pendingAt: string | Date | null;
}
interface Plan {
	seatPermission?: string | null;
	assigned?: Record<string, number>;
	changePermission: string | null;
	upgrade: string;
	downgrade: string;
	key: string;
	name: string;
	id: string;
	version: number;
	rank: number;
	days: number | null;
	card: boolean;
	trialEnd: "pause" | "cancel";
	enabled: boolean;
	eligible: boolean;
	permission: string | null;

	used: boolean;
	scopeConflict: boolean;
	prices: Array<{
		component_kind: "base" | "licensed" | "metered_overage";
		feature_key: string | null;
		minimum_quantity: number;
		maximum_quantity: number | null;
		external_price_id: string | null;
		external_product_id: string | null;
		store_id: string | null;
		component_id: string;

		currency: string;
		amount: number;
		interval: string;
		count: number;
		model: "flat" | "graduated" | "volume";
	}>;
}
interface ActiveItem {
	price: string;
	amount: number;
	currency: string;
	interval: string;
	count: number;
	model: string;
	component_kind: string;
	feature_key: string | null;
	provider_subscription_item_id: string;
	quantity: number;
}
export class CustomerPlanRepository extends RepositoryModule {
	async snapshot(
		project: ProjectInstanceContext,
		account: string,
		includePrivate: boolean,
		currency?: string,
		target?: string,
		heldSeats = false,
	) {
		const pid = project.projectInstanceId;
		return this.transaction(async (tx) => {
			// Read a consistent catalog, grant and schedule snapshot. Never hold a transaction across Stripe I/O.
			if (!isJoinedTransactionExecutor(this.database))
				await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
			const owner = await executeOne<{
				id: string;
				grant: string | null;
				protectedGrant: boolean;
				pendingCheckout: boolean;
				pendingChange: boolean;
			}>(
				tx,
				sql`
					SELECT c.id,
						EXISTS(${renewalInProgress(pid, account)} UNION ALL SELECT 1
						FROM plan_changes r
						WHERE r.project_id=c.project_id AND r.customer_id=c.id
						    AND r.status IN ('processing','payment_required','scheduled','requires_review')) AS "pendingChange",
						EXISTS (
							SELECT 1 FROM plan_grants g
							WHERE g.project_id = c.project_id AND g.customer_id = c.id
								AND g.plan_kind = 'base' AND g.origin <> 'default' AND g.status = 'active'
								AND g.starts_at <= now() AND (g.ends_at IS NULL OR g.ends_at > now())
						) AS "protectedGrant",
						EXISTS (
							SELECT 1 FROM plan_checkouts o WHERE o.project_id = c.project_id AND o.customer_id = c.id
								AND o.status IN ('creating', 'open', 'processing', 'requires_review')
						) AS "pendingCheckout",
						coalesce(
						(SELECT pg.plan_version_id::text FROM plan_grants pg
						 WHERE pg.project_id = c.project_id AND pg.customer_id = c.id AND pg.plan_kind = 'base'
							 AND pg.status = 'active' AND pg.starts_at <= now() AND (pg.ends_at IS NULL OR pg.ends_at > now())
						 ORDER BY pg.starts_at DESC LIMIT 1),
						(SELECT plan.active_version_id::text FROM catalog_default_plans d
						 JOIN plans plan ON plan.project_id = d.project_id AND plan.id = d.plan_id
						 WHERE d.project_id = c.project_id AND d.catalog_revision_id = p.published_catalog_revision_id)
					) AS grant
					FROM customers c JOIN projects p ON p.id = c.project_id
					WHERE c.project_id = ${pid} AND c.billing_account_id = ${account} AND c.erased_at IS NULL
				`,
			);
			if (!owner) throw new NotFoundBillingError("Account not found", "BILLING_ACCOUNT_NOT_FOUND");
			const selected = await selectWebCurrency(tx, pid, account, currency);
			const subscriptions = await executeRows<Subscription>(
				tx,
				sql`
						SELECT s.id, s.provider_account_id AS identity, v.version AS "sourceVersion", (SELECT key
						FROM plans
						WHERE project_id=s.project_id AND id=v.plan_id) AS "sourceKey",
						(SELECT CASE WHEN enabled THEN id::text END
						FROM plan_change_permissions
						WHERE project_id=s.project_id AND plan_version_id=v.id
						ORDER BY id DESC LIMIT 1) AS permission,
						(coalesce(s.provider_status,'active')='active' AND s.channel='web' AND s.auto_renew
						    AND s.current_period_end>now() AND (s.trial_end_at IS NULL OR s.trial_end_at<=now())
						    AND s.provider_schedule_id IS NULL
						  AND NOT EXISTS(SELECT 1 FROM billing_invoices inv
						    WHERE inv.project_id=s.project_id
						      AND inv.customer_id=s.customer_id
						      AND inv.status IN ('open','uncollectible','payment_failed'))
						  AND NOT EXISTS(SELECT 1 FROM payment_setup_sessions setup
						    WHERE setup.project_id=s.project_id
						      AND setup.customer_id=s.customer_id
						      AND setup.status IN ('creating','awaiting_customer','applying_default','needs_attention'))
						  AND NOT EXISTS(SELECT 1 FROM provider_operations op
						    WHERE op.project_id=s.project_id
						      AND op.billing_account_id=${account}
						      AND op.provider='stripe' AND op.status IN ('prepared','in_flight','reconciling','requires_review'))
						  AND NOT EXISTS(SELECT 1 FROM plan_items pi
						    WHERE pi.project_id=s.project_id
						      AND pi.plan_version_id=v.id
						      AND (pi.allocation_scope='entity' OR pi.overage_policy='allowed'))
						  AND NOT EXISTS(SELECT 1 FROM price_components pc
						    WHERE pc.project_id=s.project_id
						      AND pc.plan_version_id=v.id
						      AND pc.component_kind='metered_overage')
						  AND NOT EXISTS(SELECT 1 FROM catalog_migration_jobs j
						    WHERE j.project_id=s.project_id
						      AND j.subscription_id=s.id
						      AND j.status IN ('pending','processing','waiting_provider'))) AS eligible,
						s.external_subscription_id AS external, s.provider, s.status AS state,
						s.cancel_at_period_end AS cancelling, s.current_period_end::text AS renewal,
						s.plan_version_id::text AS version, v.tier_rank AS rank, s.updated_at::text AS updated,
						v.visibility = 'customer_specific' AS "privatePlan",
						sc.to_plan_version_id::text AS pending, sc.effective_at AS "pendingAt",
						(SELECT pc.external_customer_id FROM provider_customers pc
						 WHERE pc.project_id = s.project_id AND pc.customer_id = s.customer_id
							 AND pc.provider = 'stripe' AND pc.provider_account_id IS NOT DISTINCT FROM s.provider_account_id
						 ORDER BY pc.created_at LIMIT 1) AS customer
					FROM subscriptions s
					LEFT JOIN plan_versions v ON v.project_id = s.project_id AND v.id = s.plan_version_id
					LEFT JOIN subscription_changes sc ON sc.project_id = s.project_id AND sc.subscription_id = s.id
						AND sc.status IN ('pending', 'processing')
					WHERE s.project_id = ${pid} AND s.customer_id = ${owner.id} AND s.entity_id IS NULL
						AND (v.plan_kind = 'base' OR v.id IS NULL)
						AND (s.provider_status='paused' OR s.status IN ('active', 'grace_period', 'billing_retry') OR
								 (s.status = 'cancelled' AND coalesce(s.expires_at, s.current_period_end) > now()))
					ORDER BY s.id
				`,
			);
			const schedules = await executeRows<{ quote: ScheduleQuote; status: string; instant: Date }>(
				tx,
				sql`
					SELECT s.request->'quote' AS quote,s.status,now() AS instant FROM subscription_schedule_steps s
					WHERE s.project_id=${pid} AND s.billing_account_id=${account}
					AND s.request->'quote'->>'planKind'='base' AND s.status NOT IN ('completed','released','cancelled')
					AND NOT EXISTS (SELECT 1 FROM subscription_schedule_steps n
					    WHERE n.project_id=s.project_id AND n.schedule_id=s.schedule_id AND n.id>s.id)
				`,
			);
			const scheduled = new Map<string, string>();
			for (const sub of subscriptions)
				if (sub.pending && sub.pendingAt)
					scheduled.set(sub.pending, new Date(sub.pendingAt).toISOString());
			for (const s of schedules)
				if (s.status === "scheduled" || s.status === "active") {
					for (const phase of s.quote.phases)
						if (
							new Date(phase.startsAt) > new Date(s.instant) &&
							!scheduled.has(phase.planVersionId)
						)
							scheduled.set(phase.planVersionId, phase.startsAt);
				}
			// Keep unbound components in the list. An incomplete price book blocks the
			// entire offer instead of presenting a partial price as a purchasable plan.
			const plans = await executeRows<Plan>(
				tx,
				sql`
						SELECT p.key, p.name, v.id::text AS id, v.version, v.tier_rank AS rank,
						    ${
									heldSeats
										? sql`
							(SELECT CASE WHEN enabled THEN id::text END FROM self_service_plan_permissions
							 WHERE project_id=v.project_id AND plan_version_id=v.id AND operation='seat' ORDER BY id DESC LIMIT 1) AS "seatPermission",
							(SELECT jsonb_object_agg(f.key, (SELECT coalesce(sum(a.quantity),0)
								FROM license_assignments a WHERE a.project_id=lp.project_id AND a.license_pool_id=lp.id AND a.revoked_at IS NULL))
							 FROM license_pools lp JOIN features f ON f.project_id=lp.project_id AND f.id=lp.feature_id
							 WHERE lp.project_id=v.project_id AND lp.customer_id=${owner.id}
								AND lp.subscription_id=${subscriptions[0]?.id ?? null} AND lp.active) AS assigned,
							`
										: sql``
								}
						    v.upgrade_proration_behavior AS upgrade,v.downgrade_proration_behavior AS downgrade,
						(SELECT CASE WHEN enabled THEN id::text END
						FROM plan_change_permissions
						WHERE project_id=p.project_id AND plan_version_id=v.id
						ORDER BY id DESC LIMIT 1) AS "changePermission",
						v.trial_days AS days, v.trial_requires_payment_method AS card,
						v.trial_end_behavior AS "trialEnd",
						coalesce(perm.enabled, false) AS enabled, perm.id::text AS permission,
						NOT EXISTS (
							SELECT 1 FROM plan_items it WHERE it.project_id = v.project_id AND it.plan_version_id = v.id
								AND (it.allocation_scope = 'entity' OR it.overage_policy = 'allowed')
						) AS eligible,
						${planTrialUsedSql(pid, sql`${owner.id}::uuid`, sql`p.id`)} AS used,
						EXISTS (${meterLimitScopeConflictQuery({
							projectId: pid,
							customer: { customerId: owner.id },
							planVersionId: sql`v.id`,
							excludeSubscriptionId: subscriptions[0]?.id,
						})}) AS "scopeConflict",
						coalesce((
							SELECT jsonb_agg(jsonb_build_object(
								'component_kind', pc.component_kind, 'feature_key', f.key,
								'minimum_quantity', pc.minimum_quantity, 'maximum_quantity', pc.maximum_quantity,
								'external_price_id', sp.external_price_id, 'external_product_id', sp.external_product_id,
								'component_id', pc.id::text, 'store_id', sp.id,
								'currency', coalesce(nullif(b.book_currency, ''), pc.currency),
								'amount', coalesce((book->>'unitAmountMinor')::bigint, pc.unit_amount_minor),
								'interval', pc.billing_interval, 'count', pc.billing_interval_count, 'model', pc.pricing_model
							) ORDER BY pc.id)
							FROM price_components pc
							LEFT JOIN plan_items pi ON pi.project_id = pc.project_id AND pi.id = pc.plan_item_id
							LEFT JOIN features f ON f.project_id = pi.project_id AND f.id = pi.feature_id
							LEFT JOIN provider_price_bindings b ON b.project_id = pc.project_id AND b.price_component_id = pc.id
								AND b.provider = 'stripe' AND b.channel = 'web' AND b.status = 'published'
								AND coalesce(nullif(b.book_currency, ''), pc.currency) = coalesce(${selected ?? null}::text, pc.currency)
							LEFT JOIN LATERAL jsonb_array_elements(pc.price_book) book ON book->>'currency' = b.book_currency
							LEFT JOIN store_products sp ON sp.project_id = pc.project_id AND sp.id = b.store_product_id AND sp.active
								AND (pc.price_book IS NULL OR (
									upper(sp.currency) = coalesce(nullif(b.book_currency, ''), pc.currency)
									AND (pc.pricing_model <> 'flat' OR sp.price_amount = coalesce((book->>'unitAmountMinor')::bigint, pc.unit_amount_minor))))
							WHERE pc.project_id = v.project_id AND pc.plan_version_id = v.id
						), '[]'::jsonb) AS prices
					FROM plans p JOIN plan_versions v ON v.project_id = p.project_id AND v.id = ${heldSeats ? sql`${subscriptions[0]?.version ?? null}::bigint AND v.plan_id=p.id` : sql`p.active_version_id`}
					LEFT JOIN LATERAL (
						SELECT id, enabled FROM plan_checkout_permissions
						WHERE project_id = v.project_id AND plan_version_id = v.id ORDER BY id DESC LIMIT 1
					) perm ON true
					WHERE p.project_id = ${pid} AND v.plan_kind = 'base'
						${
							heldSeats
								? sql`AND (v.visibility='public' OR v.customer_id=${owner.id})`
								: sql`AND p.active AND v.status='published'
						AND (v.visibility = 'public' OR (${includePrivate} AND v.customer_id = ${owner.id}))`
						}
						${target === undefined ? sql`` : sql`AND p.key = ${target}`}
					ORDER BY v.tier_rank,p.key
				`,
			);
			const current = subscriptions[0];
			const items = current
				? await executeRows<ActiveItem>(
						tx,
						sql`
								SELECT i.provider_subscription_item_id, i.currency, i.unit_amount_minor::float8 AS amount,
								    pc.billing_interval AS interval,pc.billing_interval_count AS count,pc.pricing_model AS model,
								(SELECT sp.external_price_id
								FROM provider_price_bindings b
								JOIN store_products sp ON sp.project_id=b.project_id AND sp.id=b.store_product_id
								WHERE b.project_id=i.project_id AND b.price_component_id=pc.id AND b.provider='stripe'
								    AND b.channel='web' AND b.status='published' AND upper(sp.currency)=upper(i.currency)
								ORDER BY b.id DESC LIMIT 1) AS price,
								pc.component_kind,f.key AS feature_key,i.quantity
								FROM subscription_items i JOIN price_components pc ON pc.project_id=i.project_id AND pc.id=i.price_component_id
								LEFT JOIN plan_items pi ON pi.project_id=pc.project_id AND pi.id=pc.plan_item_id
								LEFT JOIN features f ON f.project_id=pi.project_id AND f.id=pi.feature_id
								WHERE i.project_id=${pid} AND i.subscription_id=${current.id} AND i.active
									AND i.provider_subscription_item_id IS NOT NULL AND pc.component_kind IN ('base','licensed')
								ORDER BY i.id
							`,
					)
				: [];
			return {
				current,
				items,
				subscriptions,
				plans,
				scheduled,
				controlled: schedules.length > 0,
				grant: owner.grant,
				protectedGrant: owner.protectedGrant,
				pendingCheckout: owner.pendingCheckout,
				pendingChange: owner.pendingChange,
				includePrivate,
				selected,
			};
		});
	}
}
export type PlanSnapshot = Awaited<ReturnType<CustomerPlanRepository["snapshot"]>>;
