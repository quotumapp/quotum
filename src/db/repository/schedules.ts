import { sql } from "drizzle-orm";
import { sha256Hex, stableJson } from "../../billing/decimal";
import { BillingError } from "../../billing/errors";
import {
	receipt,
	type ScheduleQuote,
	type ScheduleRecord,
	scheduleConflict,
} from "../../billing/schedules";
import type { ProjectInstanceContext } from "../../projects/context";
import { RepositoryModule } from "./base";
import { executeOne, executeRows, jsonb } from "./query";
import type { QueryExecutor } from "./types";
import { selectWebCurrency } from "./web-currency";

export interface StepRequest {
	quote: ScheduleQuote;
	customer: string;
	identity: string | null;
	providerScheduleId: string | null;
	phases: { items: { price: string; quantity: number }[]; start: number; end: number | null }[];
	snapshot: string | null;
	scheduleSnapshot: string | null;
}
export interface ScheduleContext {
	reference: number;
	revision: string;
	requests: StepRequest[];
}
type Step = {
	id: string;
	project_id: string;
	billing_account_id: string;
	operation_id: string;
	schedule_id: string;
	position: number;
	status: ScheduleRecord["status"];
	external_subscription_id: string | null;
	provider_schedule_id: string | null;
	request: StepRequest;
	started_at: string | Date | null;
	updated_at: string | Date;
	issue: string | null;
	lease: string | null;
};
export type ScheduleJob = Step;
function record(row: Step): ScheduleRecord {
	return {
		...row.request.quote,
		scheduleId: row.schedule_id,
		operationId: row.operation_id,
		step: row.position,
		status: row.status,
		providerScheduleId: row.provider_schedule_id,
		externalSubscriptionId: row.external_subscription_id,
		issue: row.issue,
		updatedAt: new Date(row.updated_at).toISOString(),
	};
}

const current = sql`NOT EXISTS (SELECT 1 FROM subscription_schedule_steps n WHERE n.project_id=s.project_id AND n.schedule_id=s.schedule_id AND n.id>s.id)`;
async function latest(tx: QueryExecutor, p: string, a: string, limit?: number, cursor?: string) {
	return executeRows<Step>(
		tx,
		sql`SELECT s.* FROM subscription_schedule_steps s WHERE s.project_id=${p} AND s.billing_account_id=${a} AND ${current} ${cursor ? sql`AND s.id < ${cursor}::uuid` : sql``} ORDER BY s.id DESC ${limit ? sql`LIMIT ${limit + 1}` : sql``}`,
	);
}
async function facts(tx: QueryExecutor, p: string, a: string) {
	const rows = await latest(tx, p, a);
	const subscriptions = await executeRows<{
		subscription: string;
		kind: "base" | "addon";
		provider: string;
		currency: string;
		price: string;
		pending: boolean;
	}>(
		tx,
		sql`SELECT s.external_subscription_id AS subscription,s.provider,v.plan_kind AS kind,upper(sp.currency) AS currency,s.external_price_id AS price,
 EXISTS(SELECT 1 FROM subscription_changes sc WHERE sc.project_id=s.project_id AND sc.subscription_id=s.id AND sc.status IN ('pending','processing')) AS pending
 FROM customers c JOIN subscriptions s ON s.project_id=c.project_id AND s.customer_id=c.id
 JOIN store_products sp ON sp.project_id=s.project_id AND sp.id=s.store_product_id
 JOIN plan_versions v ON v.project_id=s.project_id AND v.id=s.plan_version_id
 WHERE c.project_id=${p} AND c.billing_account_id=${a} AND (s.status IN ('active','billing_retry','grace_period') OR (s.status='cancelled' AND s.expires_at>now())) ORDER BY s.id`,
	);
	const state = await executeOne<{ customer: string | null; revision: string | null }>(
		tx,
		sql`SELECT pc.external_customer_id customer,p.published_catalog_revision_id::text revision FROM projects p JOIN customers c ON c.project_id=p.id LEFT JOIN provider_customers pc ON pc.project_id=p.id AND pc.customer_id=c.id AND pc.provider='stripe' WHERE p.id=${p} AND c.billing_account_id=${a} ORDER BY pc.created_at LIMIT 1`,
	);
	const schedules = rows.map(record);
	return {
		subscriptions,
		schedules,
		customer: state?.customer,
		revision: sha256Hex(
			stableJson({
				state,
				subscriptions,
				schedules: schedules.map(({ updatedAt: _time, ...schedule }) => schedule),
			}),
		),
	};
}

export class ScheduleRepository extends RepositoryModule {
	scope(project: ProjectInstanceContext) {
		const p = project.projectInstanceId,
			db = this.database;
		const operation = async (a: string, op: string) => {
			const steps = (
				await executeRows<Step>(
					db,
					sql`SELECT * FROM subscription_schedule_steps WHERE project_id=${p} AND billing_account_id=${a} AND operation_id=${op} ORDER BY position`,
				)
			).map(record);
			return { ...receipt(steps), steps };
		};
		return {
			facts: (a: string) => facts(db, p, a),
			list: async (a: string, limit?: number, cursor?: string) => {
				const size = limit ?? (cursor ? 10 : undefined);
				const rows = await latest(db, p, a, size, cursor);
				if (!size) return { schedules: rows.map(record) };
				return {
					schedules: rows.slice(0, size).map(record),
					nextCursor: rows.length > size ? (rows[size - 1]?.id ?? null) : null,
				};
			},
			detail: async (a: string, id: string) => {
				const row = await executeOne<Step>(
					db,
					sql`SELECT * FROM subscription_schedule_steps WHERE project_id=${p} AND billing_account_id=${a} AND schedule_id=${id} ORDER BY id DESC LIMIT 1`,
				);
				if (!row)
					throw new BillingError("Schedule not found", "SUBSCRIPTION_SCHEDULE_NOT_FOUND", 404);
				return record(row);
			},
			operation,
			async retry(a: string, op: string, actor: string, key: string) {
				const digest = sha256Hex(key);
				await executeRows(
					db,
					sql`UPDATE subscription_schedule_steps s SET status='pending',issue=NULL,updated_at=now(), recovery_log=recovery_log||jsonb_build_object(${digest}::text,jsonb_build_object('actor',${actor}::text,'at',now(),'previous',status)) WHERE NOT (s.recovery_log ? ${digest}) AND s.project_id=${p} AND s.billing_account_id=${a} AND s.operation_id=${op} AND s.status IN ('failed','requires_review') AND ${current}`,
				);
				return operation(a, op);
			},
			async notify(id: string) {
				await executeRows(
					db,
					sql`UPDATE subscription_schedule_steps s SET updated_at=now(), next_sync=now() WHERE project_id=${p} AND provider_schedule_id=${id} AND status IN ('active','scheduled') AND ${current}`,
				);
			},
			async markReleased(account: string, scheduleId: string, providerScheduleId: string) {
				await executeRows(
					db,
					sql`UPDATE subscription_schedule_steps s
 SET status='released', lease=NULL, issue=NULL, updated_at=now()
 WHERE s.project_id=${p} AND s.billing_account_id=${account}
   AND s.schedule_id=${scheduleId} AND s.provider_schedule_id=${providerScheduleId}
   AND s.status IN ('active','scheduled') AND ${current}`,
				);
			},
			async dismissStep(account: string, scheduleId: string, actor: string) {
				const entryKey = `dismiss:${Date.now()}`;
				await executeRows(
					db,
					sql`UPDATE subscription_schedule_steps s
 SET status='cancelled', lease=NULL, updated_at=now(),
   recovery_log=recovery_log||jsonb_build_object(${entryKey}::text, jsonb_build_object('actor',${actor}::text,'at',now(),'previous',status))
 WHERE s.project_id=${p} AND s.billing_account_id=${account}
   AND s.schedule_id=${scheduleId} AND s.status NOT IN ('completed','released','cancelled') AND ${current}`,
				);
			},
			async checkpoint(job: Step, providerId: string) {
				const held = await executeOne(
					db,
					sql`UPDATE subscription_schedule_steps SET provider_schedule_id=${providerId},updated_at=now() WHERE project_id=${p} AND id=${job.id} AND lease=${job.lease} RETURNING id`,
				);
				if (!held) scheduleConflict("Schedule lease lost");
			},
			async finish(
				job: Step,
				status: Step["status"],
				providerId: string | null,
				external: string | null,
				issue: string | null,
			) {
				const held = await executeOne(
					db,
					sql`UPDATE subscription_schedule_steps SET status=${status},provider_schedule_id=COALESCE(${providerId},provider_schedule_id),external_subscription_id=COALESCE(${external},external_subscription_id),issue=${issue},lease=NULL,updated_at=now(),next_sync=now()+interval '15 minutes' WHERE project_id=${p} AND id=${job.id} AND lease=${job.lease} RETURNING id`,
				);
				return !!held;
			},
		};
	}

	async claim(limit: number) {
		return executeRows<Step>(
			this.database,
			sql`WITH eligible AS (
 SELECT s.id FROM subscription_schedule_steps s WHERE ${current} AND
 ((s.status IN ('pending','processing') AND NOT EXISTS(SELECT 1 FROM subscription_schedule_steps before_step WHERE before_step.project_id=s.project_id AND before_step.operation_id=s.operation_id AND before_step.position<s.position AND before_step.status IN ('pending','processing','failed','requires_review')))
 OR (s.status IN ('active','scheduled') AND s.next_sync<=now()))
 AND (s.lease IS NULL OR s.updated_at<now()-interval '3 minutes')
 ORDER BY s.next_sync,s.id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
 UPDATE subscription_schedule_steps s SET lease=uuidv7(),updated_at=now(),started_at=COALESCE(started_at,now()), status=CASE WHEN status='pending' THEN 'processing' ELSE status END FROM eligible WHERE eligible.id=s.id RETURNING s.*`,
		);
	}
}
export type ScheduleStore = ReturnType<ScheduleRepository["scope"]>;

/** The reviewed request and all child jobs commit in one transaction, before any provider writes. */
export async function queueSchedules(
	tx: QueryExecutor,
	p: string,
	a: string,
	context: ScheduleContext,
) {
	const first = context.requests[0];
	if (!first) scheduleConflict("Empty change set");
	const currency = first.quote.currency;
	const selected = await selectWebCurrency(tx, p, a, currency, true);
	if (selected && selected !== currency) scheduleConflict("Currency selection changed");
	// Serialize a first schedule with subscription creation, even when there is no subscription to lock.
	await executeRows(
		tx,
		sql`SELECT id FROM customers WHERE project_id=${p} AND billing_account_id=${a} FOR UPDATE`,
	);
	await executeRows(
		tx,
		sql`SELECT s.id FROM subscriptions s JOIN customers c ON s.project_id=c.project_id AND s.customer_id=c.id WHERE c.project_id=${p} AND c.billing_account_id=${a} ORDER BY s.id FOR UPDATE OF s`,
	);
	if (
		await executeOne(
			tx,
			sql`SELECT 1 FROM plan_changes r JOIN customers c ON c.project_id=r.project_id AND c.id=r.customer_id WHERE c.project_id=${p} AND c.billing_account_id=${a} AND r.status IN ('processing','payment_required','scheduled','requires_review')`,
		)
	)
		scheduleConflict("Resolve the active plan change first");
	const currentFacts = await facts(tx, p, a);
	if (currentFacts.revision !== context.revision)
		throw new BillingError("Schedule state changed", "COMMERCIAL_PREVIEW_STALE", 409);
	const steps: ScheduleRecord[] = [];
	const op = crypto.randomUUID();
	for (const [index, request] of context.requests.entries()) {
		const q = request.quote;
		const row = await executeOne<Step>(
			tx,
			sql`INSERT INTO subscription_schedule_steps(project_id,billing_account_id,operation_id,schedule_id,position,status,external_subscription_id,provider_schedule_id,request)
 VALUES(${p},${a},${op},${q.scheduleId ?? crypto.randomUUID()},${index},'pending',${q.externalSubscriptionId},${request.providerScheduleId},${jsonb(request)}) RETURNING *`,
		);
		if (!row) throw new Error("Schedule was not recorded");
		steps.push(record(row));
	}
	return receipt(steps);
}
