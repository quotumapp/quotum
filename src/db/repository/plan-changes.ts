import { sql } from "drizzle-orm";
import { quoteRequest } from "../../billing/customer-plans";
import { BillingError } from "../../billing/errors";
import { type SeatInput, seatOptions, seatQuote } from "../../billing/seat-changes";
import type { ProjectInstanceContext } from "../../projects/context";
import { joinTransaction, RepositoryModule } from "./base";
import { CustomerPlanRepository } from "./customer-plans";
import { recordBillingEvent } from "./domain-event-facts";
import { meterLimitScopeConflictQuery } from "./meter-limit-scope-guards";
import type { CheckoutTerms, Selection } from "./plan-checkouts";
import { executeOne, executeRows, jsonb } from "./query";
import { queueSchedules, type ScheduleContext } from "./schedules";
import { type PlanPermission, planPermissions } from "./self-service";
import { changeTask, enqueueStoreEventForReplay } from "./store-events";
import type { QueryExecutor, RecordStripeSubscriptionProjectionInput } from "./types";

export const changeStates = [
	"processing",
	"payment_required",
	"scheduled",
	"applied",
	"expired",
	"cancelled",
	"failed",
	"requires_review",
] as const;
export type ChangeSelection = Omit<Selection, "reviewFingerprint">;
export interface ChangeTerms {
	seat?: ReturnType<typeof seatQuote>["seat"];
	input: ChangeSelection;
	fingerprint: string;
	source: string;
	target: string;
	external: string;
	subscription: string;
	customer: string;
	identity: string | null;
	previousInvoice: string;
	sourceKey: string;
	sourceVersion: number;
	action: "upgrade" | "downgrade";
	currency: string;
	renewal: number;
	at: number;
	dueNowMinor: number;
	prorationMinor: number;
	recurringMinor: number;
	lines: CheckoutTerms["lines"];
	original: { price: string; quantity: number; id: string }[];
	scheduleHash: string | null;
}
export interface Change {
	id: string;
	account: string;
	actor: string;
	customer_id: string;
	status: (typeof changeStates)[number] | "quoted";
	terms: ChangeTerms;
	expires_at: string | Date;
	confirm_key: string | null;
	undo_key: string | null;
	undo_actor: string | null;
	invoice_id: string | null;
	schedule_id: string | null;
	reason: string | null;
	revision: number;
	dispatched_at: Date | string | null;
}
export function staleChange(): never {
	throw new BillingError("Refresh the plan change quote", "PLAN_CHANGE_UNAVAILABLE", 409);
}
export function conflict(): never {
	throw new BillingError("A different plan change was requested", "IDEMPOTENCY_CONFLICT", 409);
}
function missing(seats = false): never {
	if (seats) throw new BillingError("Seat change not found", "SEAT_CHANGE_NOT_FOUND", 404);
	throw new BillingError("Plan change not found", "PLAN_CHANGE_NOT_FOUND", 404);
}
const unresolved = sql`status IN ('processing','payment_required','scheduled','requires_review')`;
const allowed = sql`
 v.plan_kind='base' AND (
   (p.active AND v.id=p.active_version_id AND v.status='published') OR EXISTS(
     SELECT 1 FROM subscriptions s
     WHERE s.project_id=p.project_id AND s.plan_version_id=v.id AND s.provider='stripe' AND s.status='active'
   )
 )
`;
function enqueue(tx: QueryExecutor, pid: string, id: string, revision: number) {
	return enqueueStoreEventForReplay(tx, pid, {
		provider: "stripe",
		channel: "web",
		externalEventId: null,
		eventType: changeTask,
		transactionId: id,
		rawPayload: { changeId: id, revision },
		retryDelayMs: 10000,
	});
}
export type ChangeStore = ReturnType<PlanChangeRepository["scope"]>;
export class PlanChangeRepository extends RepositoryModule {
	scope(project: ProjectInstanceContext) {
		const pid = project.projectInstanceId;
		const seats = planPermissions("seat", pid);
		const seatState = (account: string, db = this.database) =>
			new CustomerPlanRepository(db).snapshot(project, account, true, undefined, undefined, true);
		const select = sql`
			SELECT o.*,c.billing_account_id AS account
			FROM plan_changes o JOIN customers c ON c.project_id=o.project_id AND c.id=o.customer_id
			WHERE o.project_id=${pid} AND c.erased_at IS NULL
		`;
		const get = async (id: string, account?: string, quote = false, seat = false) =>
			(await executeOne<Change>(
				this.database,
				sql`
					${select} AND o.id=${id}
					AND (${account === undefined} OR (o.terms->'seat' IS NOT NULL)=${seat})
					AND (${account ?? null}::text IS NULL OR c.billing_account_id=${account ?? null}) AND (${quote} OR o.status<>'quoted')
				`,
			)) ?? missing(seat);
		const snapshot = async (
			account: string,
			input: ChangeSelection | SeatInput,
			db = this.database,
		) => {
			if ("featureKey" in input) return seatQuote(await seatState(account, db), account, input);
			const state = await new CustomerPlanRepository(db).snapshot(
				project,
				account,
				input.includePrivatePlans ?? false,
				input.currency,
				input.planKey,
			);
			const q = quoteRequest(state, account, input);
			const sub = state.current,
				plan = state.plans[0];
			if (!sub || !plan || !q.offer.changeEligible) staleChange();
			return { ...q, sub, plan, items: state.items, input, seat: undefined };
		};
		return {
			get,
			snapshot,
			seatOptions: async (account: string) => seatOptions(await seatState(account)),
			seatPermissions: () => seats.list(this.database),
			seatPermission: (input: PlanPermission, actor: string) =>
				this.transaction((tx) => seats.set(tx, input, actor)),
			current: (account: string, seat = false) =>
				executeOne<Change>(
					this.database,
					sql`${select} AND c.billing_account_id=${account} AND o.${unresolved} AND (o.terms->'seat' IS NOT NULL)=${seat}`,
				),
			expiredInvoice: async (subscription: string, invoice: string) =>
				!!(await executeOne(
					this.database,
					sql`
						SELECT 1
						FROM plan_changes
						WHERE project_id=${pid} AND subscription_id=${subscription} AND invoice_id=${invoice} AND status='expired'
					`,
				)),
			pending: (external: string) =>
				executeOne<Change>(
					this.database,
					sql`${select} AND o.terms->>'external'=${external} AND o.${unresolved}`,
				),
			permissions: () =>
				executeRows<{ planKey: string; version: number; enabled: boolean; sourceOnly: boolean }>(
					this.database,
					sql`
						SELECT p.key AS "planKey",v.version,coalesce((SELECT enabled
						FROM plan_change_permissions
						WHERE project_id=p.project_id AND plan_version_id=v.id
						ORDER BY id DESC LIMIT 1),false) AS enabled,
						(NOT p.active OR v.id IS DISTINCT FROM p.active_version_id OR v.status<>'published') AS "sourceOnly"
						FROM plans p
						JOIN plan_versions v ON v.project_id=p.project_id AND v.plan_id=p.id
						WHERE p.project_id=${pid} AND ${allowed}
						ORDER BY p.key,v.version DESC
					`,
				),
			permission: (input: { planKey: string; version: number; enabled: boolean }, actor: string) =>
				this.transaction(async (tx) => {
					const v = await executeOne<{ id: string }>(
						tx,
						sql`
							SELECT v.id
							FROM plans p
							JOIN plan_versions v ON v.project_id=p.project_id AND v.plan_id=p.id
							WHERE p.project_id=${pid} AND p.key=${input.planKey} AND v.version=${input.version} AND ${allowed}
							FOR UPDATE OF p
						`,
					);
					if (!v) staleChange();
					await executeRows(
						tx,
						sql`
							INSERT INTO plan_change_permissions(project_id,plan_version_id,enabled,actor)
							VALUES(${pid},${v.id},${input.enabled},${actor})
						`,
					);
					return input;
				}),
			quote: async (account: string, actor: string, terms: ChangeTerms) => {
				const q = await executeOne<{ id: string }>(
					this.database,
					sql`
						INSERT INTO plan_changes(project_id,customer_id,subscription_id,plan_version_id,actor,terms,expires_at)
						SELECT ${pid},id,${terms.subscription},${terms.target},${actor},${jsonb(terms)},
						    to_timestamp(${Math.min(terms.at + 900, terms.renewal)})
						FROM customers
						WHERE project_id=${pid} AND billing_account_id=${account} AND erased_at IS NULL
						FOR SHARE
						RETURNING id
					`,
				);
				if (!q) staleChange();
				return get(q.id, account, true, !!terms.seat);
			},
			accept: async (row: Change, key: string, schedule?: ScheduleContext) =>
				this.transaction(async (tx) => {
					const t = row.terms;
					await executeRows(
						tx,
						sql`SELECT id FROM customers WHERE project_id=${pid} AND id=${row.customer_id} FOR UPDATE`,
					);
					const taken = await executeOne<Change>(
						tx,
						sql`${select} AND o.customer_id=${row.customer_id} AND o.confirm_key=${key}`,
					);
					if (taken) {
						if (taken.id !== row.id) conflict();
						return false;
					}
					await executeRows(
						tx,
						sql`SELECT id FROM plans WHERE project_id=${pid} AND key IN (${t.sourceKey},${t.input.planKey}) ORDER BY id FOR SHARE`,
					);
					await executeRows(
						tx,
						sql`SELECT id FROM subscriptions WHERE project_id=${pid} AND customer_id=${row.customer_id} ORDER BY id FOR UPDATE`,
					);
					// A reserved referral can still modify Stripe after the live price
					// check. Refuse a new quote if the discount was applied during review.
					if (
						await executeOne(
							tx,
							sql`
								SELECT 1 FROM promotion_redemptions r
								JOIN promotions p ON p.project_id=r.project_id AND p.id=r.promotion_id
								WHERE r.project_id=${pid} AND r.customer_id=${row.customer_id}
								  AND r.external_subscription_id=${t.external} AND p.effect_kind='discount'
								  AND (r.status='reserved' OR (r.status='applied' AND r.applied_at>=to_timestamp(${t.at})))
								LIMIT 1
							`,
						)
					)
						staleChange();
					if (
						(await snapshot(row.account, t.seat ?? t.input, joinTransaction(tx)))
							.reviewFingerprint !== t.fingerprint
					)
						staleChange();
					const scheduleId = schedule
						? (await queueSchedules(tx, pid, row.account, schedule)).scheduleIds[0]
						: null;
					if (!!scheduleId !== (t.action === "downgrade")) staleChange();
					const result = await executeOne(
						tx,
						sql`
							UPDATE plan_changes
							SET status='processing',confirm_key=${key},schedule_id=${scheduleId ?? null},
							    dispatched_at=clock_timestamp(),revision=revision+1,updated_at=now()
							WHERE project_id=${pid} AND id=${row.id} AND status='quoted' AND expires_at>clock_timestamp()
							RETURNING id
						`,
					);
					if (!result) staleChange();
					await enqueue(tx, pid, row.id, 1);
					return true;
				}),
			undo: async (row: Change, key: string, actor: string) => {
				await this.transaction(async (tx) => {
					await executeRows(
						tx,
						sql`SELECT id FROM customers WHERE project_id=${pid} AND id=${row.customer_id} FOR UPDATE`,
					);
					const existing = await executeOne<Change>(
						tx,
						sql`${select} AND o.customer_id=${row.customer_id} AND o.undo_key=${key}`,
					);
					if (existing) {
						if (existing.id !== row.id || existing.undo_actor !== actor) conflict();
						return;
					}
					if (
						!(await executeOne(
							tx,
							sql`
								UPDATE plan_changes
								SET undo_key=${key},undo_actor=${actor},status='processing',revision=revision+1,updated_at=now()
								WHERE project_id=${pid} AND id=${row.id} AND status='scheduled' AND revision=${row.revision}
								    AND undo_key IS NULL AND clock_timestamp()<to_timestamp(${row.terms.renewal})
								RETURNING id
							`,
						))
					)
						staleChange();
					await enqueue(tx, pid, row.id, row.revision + 1);
				});
				return get(row.id);
			},
			audit: async (row: Change, actor: string) => {
				await executeRows(
					this.database,
					sql`
						UPDATE plan_changes
						SET reviews=reviews||jsonb_build_object('actor',${actor}::text,'at',now())
						WHERE project_id=${pid} AND id=${row.id}
					`,
				);
			},
			update: async (
				row: Change,
				status: Exclude<Change["status"], "quoted" | "applied">,
				reason: string | null = null,
				invoice?: string,
			) => {
				if (
					status === row.status &&
					reason === row.reason &&
					(!invoice || invoice === row.invoice_id)
				)
					return get(row.id);
				await this.transaction(async (tx) => {
					const changed = await executeOne(
						tx,
						sql`
							UPDATE plan_changes
							SET status=${status},reason=${reason},invoice_id=coalesce(invoice_id,${invoice ?? null}),
							    revision=revision+1,updated_at=now()
							WHERE project_id=${pid} AND id=${row.id} AND revision=${row.revision} AND ${unresolved}
							RETURNING id
						`,
					);
					if (!changed) return;
					if (status === "requires_review" && row.status !== status)
						await recordBillingEvent(tx, pid, {
							type: row.terms.seat ? "seat_change.requires_review" : "plan_change.requires_review",
							sourceKey: `${row.terms.seat ? "seat_change" : "plan_change"}:${row.id}:${row.revision}`,
							customerId: row.customer_id,
							data: {
								changeId: row.id,
								planKey: row.terms.input.planKey,
								reason: reason ?? "unverified",
							},
						});
					if (row.status === "requires_review" && status !== "requires_review")
						await enqueue(tx, pid, row.id, row.revision + 1);
				});
				return get(row.id);
			},
		};
	}
}

// Both webhook delivery and periodic reconciliation use this gate. An unpaid update
// must neither provision the target nor put the existing subscription into retry.
export async function changeGate(
	tx: QueryExecutor,
	pid: string,
	customer: string,
	input: RecordStripeSubscriptionProjectionInput,
) {
	// Late failed-payment notifications cannot revoke a verified upgrade or
	// convert an expired attempt into an unpaid renewal.
	if (
		input.eventType === "invoice.payment_failed" &&
		input.invoiceId &&
		(await executeOne(
			tx,
			sql`
				SELECT 1
				FROM plan_changes
				WHERE project_id=${pid} AND customer_id=${customer} AND invoice_id=${input.invoiceId}
				    AND terms->>'external'=${input.stripeSubscriptionId}
				AND terms->>'action'='upgrade' AND status IN ('applied','expired')
			`,
		))
	)
		return "hold";
	const row = await executeOne<Change & { source: string; local_status: string }>(
		tx,
		sql`
			SELECT o.*,s.plan_version_id::text AS source,s.status AS local_status
			FROM plan_changes o
			JOIN subscriptions s ON s.project_id=o.project_id AND s.id=o.subscription_id
			WHERE o.project_id=${pid} AND o.customer_id=${customer}
			    AND s.external_subscription_id=${input.stripeSubscriptionId} AND o.${unresolved}
			FOR UPDATE OF o
		`,
	);
	if (!input.verifiedPlanChangeId) {
		if (
			row &&
			input.eventType !== "customer.subscription.deleted" &&
			input.subscriptionStatus !== "expired" &&
			input.subscriptionStatus !== "cancelled" &&
			((row.terms.seat
				? // Seat changes keep the same prices. A renewal at the original quantity
					// must continue through the ordinary lifecycle while verification runs.
					(input.items?.length &&
						(input.items.length !== row.terms.original.length ||
							input.items.some(
								(i) =>
									!row.terms.original.some(
										(o) =>
											o.id === i.providerSubscriptionItemId &&
											o.price === i.externalPriceId &&
											o.quantity === i.quantity,
									),
							))) ||
					(row.terms.action === "downgrade" &&
						(input.currentPeriodStart?.getTime() ?? 0) >= row.terms.renewal * 1000) ||
					(input.rawPayload.pending_update != null &&
						(input.rawPayload.metadata as { quotum_plan_change?: string } | undefined)
							?.quotum_plan_change === row.id)
				: row.terms.lines.some((l) => l.price === input.externalPriceId)) ||
				(row.terms.action === "upgrade" &&
					input.invoiceId &&
					(row.invoice_id === input.invoiceId ||
						(!row.invoice_id &&
							row.terms.previousInvoice !== input.invoiceId &&
							(input.rawPayload.billing_reason === "subscription_update" ||
								input.rawPayload.pending_update != null)))))
		)
			return "hold";
		return null;
	}
	const line = row?.terms.lines.find(
		(l) => l.price === input.externalPriceId && l.product === input.externalProductId,
	);
	if (
		!row ||
		row.id !== input.verifiedPlanChangeId ||
		row.source !== row.terms.source ||
		row.local_status !== "active" ||
		!line ||
		row.terms.identity !== (input.providerAccountId ?? null) ||
		row.terms.customer !== input.stripeCustomerId ||
		!row.invoice_id ||
		row.invoice_id !== input.invoiceId ||
		input.subscriptionStatus !== "active" ||
		input.invoiceStatus !== "paid" ||
		(await executeOne(
			tx,
			sql`
				SELECT 1
				FROM plan_grants g
				WHERE g.project_id=${pid} AND g.customer_id=${customer} AND g.plan_kind='base' AND g.origin<>'default'
				    AND g.status='active' AND g.starts_at<=now() AND (g.ends_at IS NULL OR g.ends_at>now())
				UNION ALL SELECT 1
				FROM subscriptions s
				LEFT
				JOIN plan_versions v ON s.project_id=v.project_id AND s.plan_version_id=v.id
				WHERE s.project_id=${pid} AND s.customer_id=${customer} AND s.entity_id IS NULL
				    AND s.id<>${row.terms.subscription} AND s.status IN ('active','grace_period','billing_retry')
				    AND (v.plan_kind='base' OR v.id IS NULL) LIMIT 1
			`,
		)) ||
		(await executeOne(
			tx,
			meterLimitScopeConflictQuery({
				projectId: pid,
				customer: { customerId: customer },
				planVersionId: sql`${row.terms.target}::bigint`,
				excludeSubscriptionId: row.terms.subscription,
			}),
		))
	)
		throw new Error("Unverified plan change");
	return { id: row.id, store: line.store };
}
export async function applyChange(
	tx: QueryExecutor,
	pid: string,
	subscription: string,
	id: string,
) {
	// Keep the source version on the subscription until the allocator retires
	// its allowances. Use the validated target even if product bindings moved.
	const transition = await executeOne<{
		planVersionId: string;
		catalogRevisionId: string;
		previousPlanVersionId: string;
		preserveAllowances: boolean;
	}>(
		tx,
		sql`
			UPDATE plan_changes o SET status='applied',reason=NULL,revision=o.revision+1,updated_at=now()
			FROM plan_versions v, subscriptions s
			WHERE o.project_id=${pid} AND o.id=${id} AND o.subscription_id=${subscription}
			  AND v.project_id=o.project_id AND v.id=o.plan_version_id
			  AND s.project_id=o.project_id AND s.id=o.subscription_id AND s.customer_id=o.customer_id
			  AND s.plan_version_id=(o.terms->>'source')::bigint
			RETURNING v.id::text AS "planVersionId",v.catalog_revision_id::text AS "catalogRevisionId",
			  s.plan_version_id::text AS "previousPlanVersionId",
			  (o.terms->'seat' IS NOT NULL AND o.terms->>'action'='upgrade') AS "preserveAllowances"
		`,
	);
	if (!transition) throw new Error("Missing plan change");
	await executeRows(
		tx,
		sql`
			INSERT INTO subscription_changes(id,project_id,customer_id,subscription_id,provider,provider_account_id,
			    from_plan_version_id,to_plan_version_id,requested_quantities,change_kind,effective_mode,effective_at,
			    proration_behavior,status,idempotency_key,request_hash,applied_at)
			SELECT id,project_id,customer_id,subscription_id,'stripe',terms->>'identity',(terms->>'source')::bigint,
			    plan_version_id,coalesce(terms->'input'->'quantities','{}'::jsonb),
			    CASE WHEN terms->'seat' IS NOT NULL THEN 'quantity' ELSE terms->>'action' END,
			    CASE WHEN schedule_id IS NULL THEN 'immediate' ELSE 'period_end' END,
			    CASE WHEN schedule_id IS NULL THEN now() ELSE to_timestamp((terms->>'renewal')::bigint) END,
			    CASE WHEN schedule_id IS NULL THEN 'always_invoice' ELSE 'none' END,'applied','plan-change:'||id,
			    terms->>'fingerprint',now()
			FROM plan_changes
			WHERE project_id=${pid} AND id=${id}
		`,
	);
	return { ...transition, changeId: id, changed: true, providerSwitch: false, carryOver: null };
}
