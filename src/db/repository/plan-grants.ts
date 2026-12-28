import { type SQL as DrizzleSQL, sql as drizzleSql } from "drizzle-orm";
import { decodeAdminCursor, encodeAdminCursor } from "../../admin/query";
import { NotFoundBillingError, PersistenceConflictError } from "../../billing/errors";
import {
	normalizeTrialEndInput,
	normalizeTrialStartInput,
	type PlanGrantStatus,
	type TrialEligibility,
	type TrialEndInput,
	type TrialIneligibility,
	type TrialListResult,
	type TrialMutationResult,
	type TrialRecord,
	type TrialServiceLike,
	type TrialStartInput,
	trialEndRequestHash,
	trialError,
	trialStartRequestHash,
} from "../../billing/plan-grants";
import { trialEndingNoticeLeadMs } from "../../billing/trials";
import type {
	BillingProvider,
	ProjectionPayload,
	ProjectionTrialPayload,
} from "../../billing/types";
import type { ProjectInstanceContext } from "../../projects/context";
import { sqlstateOf } from "../postgres-errors";
import { RepositoryModule } from "./base";
import { supersedeDefaultPlanGrant } from "./default-plan-grants";
import { defaultPlanOutOfDateSql } from "./default-plan-sql";
import { enqueueProjectionSyncJob, recomputeCustomerEntitlements } from "./entitlements";
import { applyDefaultPlan, ensureCustomer } from "./identities";
import { clampPlanGrantAllocations } from "./plan-grant-windows";
import { executeOne, executeRows, jsonb } from "./query";
import type {
	PlanGrantReconciliationOptions,
	PlanGrantReconciliationResult,
	QueryExecutor,
} from "./types";
import { formatUtcTimestamp, requirePositiveLimit } from "./validation";

interface PlanGrantRow {
	id: string;
	project_id: string;
	customer_id: string;
	billing_account_id: string;
	plan_key: string;
	plan_version: number | string;
	origin: "trial" | "default" | "promotion";
	status: PlanGrantStatus;
	/** Null only on a default-plan grant, which has no end. */
	duration_count: number | null;
	starts_at: Date | string;
	ends_at: Date | string | null;
	ended_at: Date | string | null;
	entitlement_keys: string[];
	superseded_provider: BillingProvider | null;
	superseded_external_id: string | null;
	/** Set only on a promotional grant. */
	promotion_redemption_id: string | null;
	end_reason: string | null;
	actor: string;
	metadata: Record<string, unknown>;
	created_at: Date | string;
	cursor_created_at: string;
	request_hash: string | null;
	end_idempotency_key: string | null;
	end_request_hash: string | null;
	elapsed: boolean;
}

/** A plan's active published public version, with what decides whether it can be granted. */
export interface GrantablePlanRow {
	plan_id: string | number | bigint;
	plan_version_id: string | number | bigint;
	plan_kind: "base" | "addon";
	trial_days: number | null;
	unsupported_items: boolean;
	default_plan: boolean;
}

/** Statuses of a subscription that still funds its plan. */
const fundingStatuses = drizzleSql`('active', 'grace_period', 'billing_retry', 'cancelled')`;

interface DefaultPlanJob {
	id: string | number;
	project_id: string;
}

interface DefaultPlanSlice {
	changed: number;
	skipped: number;
	/** The slice failed as a whole and its pass backs off. */
	failed: boolean;
}

/** Transactions one worker pass spends on default-plan slices. */
const maxWorkerBatches = 10;

/** Customers a default-plan slice scans for accounts whose grant must change. */
const defaultPlanScanSize = 1000;

export class PlanGrantRepository extends RepositoryModule implements TrialServiceLike {
	async startTrial(
		project: ProjectInstanceContext,
		rawInput: TrialStartInput,
	): Promise<TrialMutationResult> {
		const input = normalizeTrialStartInput(rawInput);
		const requestHash = trialStartRequestHash(input);
		// Namespaced so a caller's key can never collide with a grant another origin creates.
		const idempotencyKey = `trial_start:${input.idempotencyKey}`;
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			// The upsert locks the customer for the rest of the transaction, serializing trial starts
			// with provider events that supersede grants.
			const customer = await ensureCustomer(tx, projectId, input.billingAccountId);
			const replay = await readPlanGrant(
				tx,
				projectId,
				drizzleSql`g.customer_id = ${customer.id} AND g.idempotency_key = ${idempotencyKey}`,
			);
			if (replay !== null) {
				if (replay.request_hash !== requestHash) {
					throw new PersistenceConflictError(
						"Idempotency key was reused with a different trial start",
						"IDEMPOTENCY_CONFLICT",
					);
				}
				return { duplicate: true, trial: toTrialRecord(replay) };
			}
			// An elapsed grant the worker has not recorded yet must not block this start.
			await expireCustomerPlanGrants(tx, projectId, customer.id);
			const plan = await resolveTrialPlan(tx, projectId, input.planKey);
			const ineligible =
				trialPlanIneligibility(plan) ??
				(await customerTrialIneligibility(tx, projectId, customer.id, plan));
			if (ineligible !== null) {
				throw trialError(ineligible, { planKey: input.planKey });
			}
			const durationDays = input.durationDays ?? positiveOrNull(plan.trial_days);
			if (durationDays === null) {
				throw trialError("TRIAL_DURATION_REQUIRED", { planKey: input.planKey });
			}
			// The trial takes the account's one active base grant from the default plan, which returns
			// when the trial ends. The foreign key to the trial is checked at commit.
			if (input.conversion && String(plan.plan_version_id) !== input.conversion.planVersionId)
				throw new PersistenceConflictError("Trial plan changed", "INVOICE_PREVIEW_STALE");
			const trialId = crypto.randomUUID();
			await supersedeDefaultPlanGrant(tx, projectId, customer.id, trialId);
			const inserted = await executeOne<{ id: string }>(
				tx,
				drizzleSql`
					INSERT INTO plan_grants (
						id, project_id, customer_id, plan_id, plan_version_id, plan_kind, origin, status,
						duration_unit, duration_count, starts_at, ends_at, entitlement_keys, actor, metadata,
						idempotency_key, request_hash, invoice_conversion
					)
					SELECT
						${trialId}::uuid, ${projectId}, ${customer.id}, ${String(plan.plan_id)}::bigint,
						${String(plan.plan_version_id)}::bigint, ${plan.plan_kind}, 'trial', 'active', 'day',
						${durationDays}, now(), now() + ${durationDays} * interval '24 hours',
						${publishedEntitlementKeysSql(projectId, String(plan.plan_version_id))},
						${input.actor ?? `billing-account:${input.billingAccountId}`},
						${jsonb(input.metadata)}, ${idempotencyKey}, ${requestHash},${input.conversion ? jsonb({ ...input.conversion, status: "pending" }) : null}
					RETURNING id
				`,
			);
			if (inserted === null) throw new Error("Trial could not be recorded");
			const snapshot = await recomputeCustomerEntitlements(
				tx,
				projectId,
				customer.billing_account_id,
			);
			// A stored job, so a receiver that turned usage deliveries off still learns about it.
			await enqueueProjectionSyncJob(tx, {
				customerId: customer.id,
				idempotencyKey: `plan_grant:${inserted.id}:started`,
				reason: "usage_changed",
				payload: {
					billingAccountId: customer.billing_account_id,
					reason: "usage_changed",
					entitlements: snapshot,
				},
			});
			return { duplicate: false, trial: await requireTrialRecord(tx, projectId, inserted.id) };
		});
	}

	async endTrial(
		project: ProjectInstanceContext,
		rawInput: TrialEndInput,
	): Promise<TrialMutationResult> {
		const input = normalizeTrialEndInput(rawInput);
		const requestHash = trialEndRequestHash(input);
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const customer = await executeOne<{ id: string; billing_account_id: string }>(
				tx,
				drizzleSql`
					SELECT id, billing_account_id FROM customers
					WHERE project_id = ${projectId} AND billing_account_id = ${input.billingAccountId}
					FOR NO KEY UPDATE
				`,
			);
			if (customer === null) throw trialError("TRIAL_NOT_FOUND");
			const grant = await readPlanGrant(
				tx,
				projectId,
				drizzleSql`g.id = ${input.trialId}::uuid AND g.customer_id = ${customer.id} AND g.origin = 'trial'`,
			);
			if (grant === null) throw trialError("TRIAL_NOT_FOUND");
			if (grant.end_idempotency_key === input.idempotencyKey) {
				if (grant.end_request_hash !== requestHash) {
					throw new PersistenceConflictError(
						"Idempotency key was reused with a different trial end",
						"IDEMPOTENCY_CONFLICT",
					);
				}
				return { duplicate: true, trial: toTrialRecord(grant) };
			}
			const endedAt = await endPlanGrantInTx(tx, {
				projectId,
				grantId: grant.id,
				actor: input.actor ?? `billing-account:${input.billingAccountId}`,
				reason: input.reason,
				idempotencyKey: input.idempotencyKey,
				requestHash,
			});
			if (endedAt === null) {
				throw trialError("TRIAL_NOT_ACTIVE", { status: toTrialRecord(grant).status });
			}
			const snapshot = await recomputeCustomerEntitlements(
				tx,
				projectId,
				customer.billing_account_id,
			);
			await enqueueProjectionSyncJob(tx, {
				customerId: customer.id,
				idempotencyKey: `plan_grant:${grant.id}:ended`,
				reason: "usage_changed",
				payload: {
					billingAccountId: customer.billing_account_id,
					reason: "usage_changed",
					entitlements: snapshot,
					trial: planGrantTrialFact(grant, "ended", endedAt),
				},
			});
			return { duplicate: false, trial: await requireTrialRecord(tx, projectId, grant.id) };
		});
	}

	async listTrials(
		project: ProjectInstanceContext,
		billingAccountId: string,
		options: { limit: number; cursor: string | null },
	): Promise<TrialListResult> {
		const limit = requirePositiveLimit(options.limit);
		const projectId = project.projectInstanceId;
		const keyset =
			options.cursor === null
				? drizzleSql`true`
				: (() => {
						const cursor = decodeAdminCursor(options.cursor);
						return drizzleSql`(g.created_at, g.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`;
					})();
		const rows = await readPlanGrants(
			this.database,
			projectId,
			drizzleSql`c.billing_account_id = ${billingAccountId} AND g.origin = 'trial' AND ${keyset}`,
			limit + 1,
		);
		const last = rows[limit - 1];
		return {
			items: rows.slice(0, limit).map(toTrialRecord),
			nextCursor:
				rows.length > limit && last !== undefined
					? encodeAdminCursor({ createdAt: last.cursor_created_at, id: last.id })
					: null,
		};
	}

	async getTrial(
		project: ProjectInstanceContext,
		billingAccountId: string,
		trialId: string,
	): Promise<TrialRecord> {
		const grant = await readPlanGrant(
			this.database,
			project.projectInstanceId,
			drizzleSql`g.id = ${trialId}::uuid AND c.billing_account_id = ${billingAccountId} AND g.origin = 'trial'`,
		);
		if (grant === null) throw trialError("TRIAL_NOT_FOUND");
		return toTrialRecord(grant);
	}

	async trialEligibility(
		project: ProjectInstanceContext,
		billingAccountId: string,
		planKey: string,
	): Promise<TrialEligibility> {
		const projectId = project.projectInstanceId;
		const plan = await resolveTrialPlan(this.database, projectId, planKey.trim());
		const customer = await executeOne<{ id: string }>(
			this.database,
			drizzleSql`
				SELECT id FROM customers
				WHERE project_id = ${projectId} AND billing_account_id = ${billingAccountId}
			`,
		);
		const reason =
			trialPlanIneligibility(plan) ??
			(customer === null
				? null
				: await customerTrialIneligibility(this.database, projectId, customer.id, plan));
		return {
			planKey: planKey.trim(),
			eligible: reason === null,
			reason,
			defaultDurationDays: positiveOrNull(plan.trial_days),
		};
	}

	/**
	 * Worker pass: expires elapsed grants, which lets their accounts fall back to the default plan,
	 * then applies a changed default plan to the accounts of projects that published one, over
	 * several transactions. Allowances need no pass: a write creates its window's allowance.
	 */
	async reconcilePlanGrants(
		limit: number,
		options: PlanGrantReconciliationOptions = {},
	): Promise<PlanGrantReconciliationResult> {
		const cappedLimit = requirePositiveLimit(limit);
		const scanSize = options.scanSize ?? defaultPlanScanSize;
		const maxBatches = options.maxBatches ?? maxWorkerBatches;
		if (
			!Number.isSafeInteger(scanSize) ||
			scanSize < 1 ||
			!Number.isSafeInteger(maxBatches) ||
			maxBatches < 1
		)
			throw new Error("Default-plan scan size and batch count must be positive integers");
		const expired = await this.transaction((tx) =>
			expirePlanGrantsWhere(tx, drizzleSql`true`, cappedLimit),
		);
		const result: PlanGrantReconciliationResult = {
			expiredPlanGrants: expired,
			defaultPlanGrants: 0,
			defaultPlanSkipped: 0,
			defaultPlanFailedSlices: 0,
		};
		for (let batch = 0; batch < maxBatches; batch += 1) {
			const slice = await this.reconcileDefaultPlanBatch(cappedLimit, scanSize);
			if (slice === null) break;
			result.defaultPlanGrants += slice.changed;
			result.defaultPlanSkipped += slice.skipped;
			if (slice.failed) result.defaultPlanFailedSlices += 1;
		}
		return result;
	}

	/**
	 * Advances the oldest due default-plan pass by one slice of customers, or returns null when none
	 * is due. A slice that fails as a whole rolls back and its pass retries with backoff from where
	 * it stood, while this run moves on to the next due pass.
	 */
	private async reconcileDefaultPlanBatch(
		limit: number,
		scanSize: number,
	): Promise<DefaultPlanSlice | null> {
		const due = await executeOne<DefaultPlanJob>(
			this.database,
			drizzleSql`
				SELECT id, project_id
				FROM default_plan_reconciliations
				WHERE status = 'pending' AND next_attempt_at <= now()
				ORDER BY next_attempt_at, id
				LIMIT 1
			`,
		);
		if (due === null) return null;
		try {
			return await this.transaction((tx) => reconcileDefaultPlanSlice(tx, due, limit, scanSize));
		} catch (error) {
			await this.transaction((tx) => recordDefaultPlanFailure(tx, due, error));
			return { changed: 0, skipped: 0, failed: true };
		}
	}

	/**
	 * Worker pass: one `ending` fact per trial or promotional grant within the notice lead of its
	 * end.
	 */
	async enqueuePlanGrantEndingNotices(
		limit: number,
	): Promise<{ noticedTrials: number; affectedCustomers: number; projectionJobs: number }> {
		const cappedLimit = requirePositiveLimit(limit);
		const leadSeconds = trialEndingNoticeLeadMs / 1000;
		return await this.transaction(async (tx) => {
			const rows = await executeRows<PlanGrantRow>(
				tx,
				drizzleSql`
				WITH candidates AS MATERIALIZED (
					SELECT g.id, g.customer_id
					FROM plan_grants g
					WHERE g.status = 'active'
						AND g.origin IN ('trial', 'promotion')
						AND g.ending_notified_at IS NULL
						AND g.ends_at > now()
						AND g.ends_at <= now() + make_interval(secs => ${leadSeconds})
					ORDER BY g.ends_at ASC, g.id ASC
					LIMIT ${cappedLimit}
				),
				locked_customers AS MATERIALIZED (
					SELECT c.id
					FROM customers c
					JOIN (SELECT DISTINCT customer_id FROM candidates) candidate_customers
						ON candidate_customers.customer_id = c.id
					ORDER BY c.id
					FOR NO KEY UPDATE OF c
				),
				due AS MATERIALIZED (
					SELECT g.id
					FROM plan_grants g
					JOIN candidates candidate ON candidate.id = g.id
					JOIN locked_customers locked_customer ON locked_customer.id = g.customer_id
					WHERE g.status = 'active'
						AND g.ending_notified_at IS NULL
						AND g.ends_at > now()
					ORDER BY g.ends_at ASC, g.id ASC
					FOR UPDATE OF g SKIP LOCKED
				)
				UPDATE plan_grants g
				SET ending_notified_at = now()
				FROM due
				WHERE g.id = due.id
				RETURNING g.id, g.project_id
			`,
			);
			const customers = new Set<string>();
			let projectionJobs = 0;
			for (const claimed of rows) {
				const grant = await requirePlanGrantRow(tx, claimed.project_id, claimed.id);
				customers.add(grant.customer_id);
				const snapshot = await recomputeCustomerEntitlements(
					tx,
					grant.project_id,
					grant.billing_account_id,
				);
				const enqueued = await enqueueProjectionSyncJob(tx, {
					customerId: grant.customer_id,
					idempotencyKey:
						grant.origin === "trial"
							? `trial_ending:plan_grant:${grant.id}:${formatUtcTimestamp(grant.ends_at)}`
							: `plan_grant_ending:${grant.id}:${formatUtcTimestamp(grant.ends_at)}`,
					reason: "expiry_reconciliation",
					payload: {
						billingAccountId: grant.billing_account_id,
						reason: "expiry_reconciliation",
						entitlements: snapshot,
						...planGrantFacts(grant, "ending"),
					},
				});
				if (enqueued) projectionJobs += 1;
			}
			return { noticedTrials: rows.length, affectedCustomers: customers.size, projectionJobs };
		});
	}
}

/**
 * Whether a write must first bring the account's plan grants up to date: a grant whose end passed
 * that the worker has not recorded yet, or a default-plan grant that differs from what the catalog
 * asks for, including one the account has not started. One statement, cheap enough to issue with
 * every usage write.
 */
export async function planGrantsNeedCatchUp(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
): Promise<boolean> {
	const row = await executeOne<{ needed: boolean }>(
		executor,
		drizzleSql`
			SELECT (
				EXISTS (
					SELECT 1 FROM plan_grants g
					WHERE g.project_id = ${projectId}
						AND g.customer_id = ${customerId}::uuid
						AND g.status = 'active'
						AND g.ends_at <= now()
				)
				OR ${defaultPlanOutOfDateSql(projectId, drizzleSql`${customerId}::uuid`)}
			) AS needed
		`,
	);
	return row?.needed === true;
}

/**
 * Brings the account's plan grants up to date before a write, under the customer lock: records
 * elapsed grants as expired, which falls back to the default plan, and applies the default plan
 * the catalog asks for. What a read counted for the account then holds for its write, without
 * waiting for the worker.
 */
export async function catchUpPlanGrants(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
): Promise<void> {
	const customer = await executeOne<{ id: string; billing_account_id: string }>(
		executor,
		drizzleSql`
			SELECT id, billing_account_id FROM customers
			WHERE project_id = ${projectId} AND id = ${customerId}
			FOR NO KEY UPDATE
		`,
	);
	if (customer === null) return;
	await expirePlanGrantsWhere(
		executor,
		drizzleSql`g.project_id = ${projectId} AND g.customer_id = ${customerId}::uuid`,
		100,
	);
	await applyDefaultPlan(executor, projectId, customer);
}

/**
 * Ends the account's active base grants when a paid base subscription funds a plan. The customer
 * lock comes first, so a trial start either finishes before this and is superseded, or waits and
 * then finds the paid subscription. No trial fact is sent: the customer converted.
 */
export async function supersedeBasePlanGrants(
	executor: QueryExecutor,
	input: {
		projectId: string;
		customerId: string;
		subscriptionId: string;
		planVersionId: string;
	},
): Promise<void> {
	await executeRows(
		executor,
		drizzleSql`
			SELECT id FROM customers
			WHERE project_id = ${input.projectId} AND id = ${input.customerId}
			FOR NO KEY UPDATE
		`,
	);
	await executeRows(
		executor,
		drizzleSql`
			WITH superseded AS (
				UPDATE plan_grants g
				SET
					status = 'superseded',
					ended_at = now(),
					superseded_by_subscription_id = ${input.subscriptionId},
					updated_at = now()
				WHERE g.project_id = ${input.projectId}
					AND g.customer_id = ${input.customerId}
					AND g.status = 'active'
					AND g.plan_kind = 'base'
					AND (g.ends_at IS NULL OR g.ends_at > now())
					AND EXISTS (
						SELECT 1 FROM plan_versions version
						WHERE version.project_id = ${input.projectId}
							AND version.id = ${input.planVersionId}::bigint
							AND version.plan_kind = 'base'
					)
				RETURNING g.id
			)
			UPDATE balance_allocations allocation
			SET expires_at = now(), updated_at = now()
			FROM superseded
			WHERE allocation.project_id = ${input.projectId}
				AND allocation.plan_grant_id = superseded.id
				AND (allocation.expires_at IS NULL OR allocation.expires_at > now())
		`,
	);
}

/**
 * Whether the account has had a trial of the plan: a Quotum trial of it, or a provider
 * subscription on it that recorded trial bounds.
 */
export function planTrialUsedSql(
	projectId: string,
	customerId: DrizzleSQL,
	planId: DrizzleSQL,
): DrizzleSQL {
	return drizzleSql`(
		EXISTS (
			SELECT 1 FROM plan_grants used_grant
			WHERE used_grant.project_id = ${projectId}
				AND used_grant.customer_id = ${customerId}
				AND used_grant.plan_id = ${planId}
				AND used_grant.origin = 'trial'
		)
		OR EXISTS (
			SELECT 1 FROM subscriptions used_subscription
			JOIN plan_versions used_version
				ON used_version.project_id = used_subscription.project_id
				AND used_version.id = used_subscription.plan_version_id
			WHERE used_subscription.project_id = ${projectId}
				AND used_subscription.customer_id = ${customerId}
				AND used_version.plan_id = ${planId}
				AND used_subscription.trial_start_at IS NOT NULL
		)
	)`;
}

async function resolveTrialPlan(
	executor: QueryExecutor,
	projectId: string,
	planKey: string,
): Promise<GrantablePlanRow> {
	const plan = await readGrantablePlan(executor, projectId, planKey);
	if (plan === null) {
		throw new NotFoundBillingError(
			`Active plan ${planKey} was not found`,
			"BILLING_PLAN_NOT_FOUND",
		);
	}
	return plan;
}

/** The plan's active, published, public version, or null when the plan has none. */
export async function readGrantablePlan(
	executor: QueryExecutor,
	projectId: string,
	planKey: string,
): Promise<GrantablePlanRow | null> {
	return await executeOne<GrantablePlanRow>(
		executor,
		drizzleSql`
			SELECT
				p.id AS plan_id,
				version.id AS plan_version_id,
				version.plan_kind,
				version.trial_days,
				EXISTS (
					SELECT 1 FROM plan_items item
					WHERE item.project_id = version.project_id
						AND item.plan_version_id = version.id
						AND (
							item.item_kind = 'licensed_quantity'
							OR (item.item_kind = 'allocation' AND item.allocation_scope <> 'account')
						)
				) AS unsupported_items,
				-- Every account without a base plan already holds the default plan.
				EXISTS (
					SELECT 1
					FROM projects project
					JOIN catalog_default_plans marker
						ON marker.project_id = project.id
						AND marker.catalog_revision_id = project.published_catalog_revision_id
					WHERE project.id = p.project_id AND marker.plan_id = p.id
				) AS default_plan
			FROM plans p
			JOIN plan_versions version
				ON version.project_id = p.project_id AND version.id = p.active_version_id
			WHERE p.project_id = ${projectId}
				AND p.key = ${planKey}
				AND p.active
				AND version.status = 'published'
				AND version.visibility = 'public'
		`,
	);
}

/**
 * Whether a grant cannot hold the plan: only a base plan without licensed quantities or
 * entity-scoped allocations, other than the catalog's default plan, can be granted.
 */
export function planCannotBeGranted(plan: GrantablePlanRow): boolean {
	return plan.plan_kind !== "base" || plan.unsupported_items || plan.default_plan;
}

function trialPlanIneligibility(plan: GrantablePlanRow): TrialIneligibility | null {
	return planCannotBeGranted(plan) ? "TRIAL_PLAN_NOT_ELIGIBLE" : null;
}

/** Whether the account holds a base plan through a grant with an end: a trial or a promotion. */
export function activeBaseGrantSql(projectId: string, customerId: DrizzleSQL): DrizzleSQL {
	return drizzleSql`EXISTS (
		SELECT 1 FROM plan_grants g
		WHERE g.project_id = ${projectId}
			AND g.customer_id = ${customerId}
			AND g.status = 'active'
			AND g.plan_kind = 'base'
			AND g.ends_at > now()
	)`;
}

/** Whether a paid base subscription funds the account's plan. */
export function paidBasePlanSql(projectId: string, customerId: DrizzleSQL): DrizzleSQL {
	return drizzleSql`EXISTS (
		SELECT 1 FROM subscriptions s
		JOIN plan_versions version
			ON version.project_id = s.project_id AND version.id = s.plan_version_id
		WHERE s.project_id = ${projectId}
			AND s.customer_id = ${customerId}
			AND version.plan_kind = 'base'
			AND s.status IN ${fundingStatuses}
			AND (s.expires_at IS NULL OR s.expires_at > now())
	)`;
}

/** The entitlement keys of a plan version's published provider bindings, as a grant copies them. */
export function publishedEntitlementKeysSql(projectId: string, planVersionId: string): DrizzleSQL {
	return drizzleSql`COALESCE(
		(
			SELECT array_agg(DISTINCT product.entitlement_key)
			FROM provider_plan_bindings binding
			JOIN store_products store_product
				ON store_product.project_id = binding.project_id
				AND store_product.id = binding.store_product_id
			JOIN products product
				ON product.project_id = store_product.project_id
				AND product.id = store_product.product_id
			WHERE binding.project_id = ${projectId}
				AND binding.plan_version_id = ${planVersionId}::bigint
				AND binding.status = 'published'
		),
		ARRAY[]::text[]
	)`;
}

/**
 * Records the account's elapsed grants as expired, under the caller's lock on the customer, so one
 * the worker has not reached cannot block a new grant.
 */
export async function expireCustomerPlanGrants(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
): Promise<void> {
	await expirePlanGrantsWhere(
		executor,
		drizzleSql`g.project_id = ${projectId} AND g.customer_id = ${customerId}`,
		100,
	);
}

/**
 * Ends an active grant before its end and expires its allowances. Returns when it ended, or null
 * when the grant is no longer active.
 */
export async function endPlanGrantInTx(
	executor: QueryExecutor,
	input: {
		projectId: string;
		grantId: string;
		actor: string;
		reason: string | null;
		idempotencyKey: string;
		requestHash: string;
	},
): Promise<Date | string | null> {
	const ended = await executeOne<{ ended_at: Date | string }>(
		executor,
		drizzleSql`
			UPDATE plan_grants
			SET
				status = 'ended',
				ended_at = now(),
				end_actor = ${input.actor},
				end_reason = ${input.reason},
				end_idempotency_key = ${input.idempotencyKey},
				end_request_hash = ${input.requestHash},
				updated_at = now()
			WHERE project_id = ${input.projectId}
				AND id = ${input.grantId}
				AND status = 'active'
				AND ends_at > now()
			RETURNING ended_at
		`,
	);
	if (ended === null) return null;
	await clampPlanGrantAllocations(executor, input.projectId, input.grantId);
	return ended.ended_at;
}

async function customerTrialIneligibility(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
	plan: GrantablePlanRow,
): Promise<TrialIneligibility | null> {
	const row = await executeOne<{
		active_grant: boolean;
		paid_base: boolean;
		trial_used: boolean;
	}>(
		executor,
		drizzleSql`
			SELECT
				${activeBaseGrantSql(projectId, drizzleSql`${customerId}::uuid`)} AS active_grant,
				${paidBasePlanSql(projectId, drizzleSql`${customerId}::uuid`)} AS paid_base,
				${planTrialUsedSql(projectId, drizzleSql`${customerId}::uuid`, drizzleSql`${String(plan.plan_id)}::bigint`)} AS trial_used
		`,
	);
	if (row?.active_grant === true) return "TRIAL_ALREADY_ACTIVE";
	if (row?.paid_base === true) return "TRIAL_BASE_PLAN_ACTIVE";
	if (row?.trial_used === true) return "TRIAL_ALREADY_USED";
	return null;
}

/**
 * Records elapsed grants as expired, recomputes each account and delivers an
 * `expiry_reconciliation` projection; a trial's or a promotional grant's carries its `ended` fact.
 * Readers already stop a grant at its end, so this only makes the state explicit.
 */
async function expirePlanGrantsWhere(
	executor: QueryExecutor,
	scope: DrizzleSQL,
	limit: number,
): Promise<number> {
	const rows = await executeRows<{ id: string; project_id: string }>(
		executor,
		drizzleSql`
		WITH candidates AS MATERIALIZED (
			SELECT g.id, g.customer_id
			FROM plan_grants g
			WHERE g.status = 'active' AND g.ends_at <= now() AND ${scope}
			ORDER BY g.ends_at ASC, g.id ASC
			LIMIT ${limit}
		),
		locked_customers AS MATERIALIZED (
			SELECT c.id
			FROM customers c
			JOIN (SELECT DISTINCT customer_id FROM candidates) candidate_customers
				ON candidate_customers.customer_id = c.id
			ORDER BY c.id
			FOR NO KEY UPDATE OF c
		),
		due AS MATERIALIZED (
			SELECT g.id
			FROM plan_grants g
			JOIN candidates candidate ON candidate.id = g.id
			JOIN locked_customers locked_customer ON locked_customer.id = g.customer_id
			WHERE g.status = 'active' AND g.ends_at <= now()
			ORDER BY g.ends_at ASC, g.id ASC
			FOR UPDATE OF g SKIP LOCKED
		)
		UPDATE plan_grants g
		SET status = 'expired', ended_at = g.ends_at, updated_at = now()
		FROM due
		WHERE g.id = due.id
		RETURNING g.id, g.project_id
	`,
	);
	for (const expired of rows) {
		const grant = await requirePlanGrantRow(executor, expired.project_id, expired.id);
		const snapshot = await recomputeCustomerEntitlements(
			executor,
			grant.project_id,
			grant.billing_account_id,
		);
		await enqueueProjectionSyncJob(executor, {
			customerId: grant.customer_id,
			idempotencyKey: `expiry_reconciliation:plan_grant:${grant.id}:${formatUtcTimestamp(grant.ends_at)}`,
			reason: "expiry_reconciliation",
			payload: {
				billingAccountId: grant.billing_account_id,
				reason: "expiry_reconciliation",
				entitlements: snapshot,
				...planGrantFacts(grant, "ended"),
			},
		});
	}
	return rows.length;
}

/**
 * One slice of a default-plan pass: the next customers by id whose default-plan grant must start,
 * move, end or give way, each under its own lock and savepoint, with a stored projection per
 * change. An account whose change fails is rolled back to its savepoint, recorded on the pass and
 * left behind, so it cannot hold the rest of the project back; its next write, or the next pass,
 * applies the change instead.
 */
async function reconcileDefaultPlanSlice(
	executor: QueryExecutor,
	due: DefaultPlanJob,
	limit: number,
	scanSize: number,
): Promise<DefaultPlanSlice> {
	// Another worker holding the pass, or a publish that superseded it, leaves nothing to do here.
	const job = await executeOne<DefaultPlanJob & { after_customer_id: string | null }>(
		executor,
		drizzleSql`
			SELECT id, project_id, after_customer_id
			FROM default_plan_reconciliations
			WHERE project_id = ${due.project_id}
				AND id = ${String(due.id)}::bigint
				AND status = 'pending'
			FOR UPDATE SKIP LOCKED
		`,
	);
	if (job === null) return { changed: 0, skipped: 0, failed: false };
	const projectId = job.project_id;
	const scanned = await executeRows<{ id: string }>(
		executor,
		drizzleSql`
			SELECT c.id
			FROM customers c
			WHERE c.project_id = ${projectId}
				AND (${job.after_customer_id}::uuid IS NULL OR c.id > ${job.after_customer_id}::uuid)
			ORDER BY c.id
			LIMIT ${scanSize}
		`,
	);
	const candidates =
		scanned.length === 0
			? []
			: await executeRows<{ id: string; billing_account_id: string }>(
					executor,
					drizzleSql`
						SELECT c.id, c.billing_account_id
						FROM customers c
						WHERE c.project_id = ${projectId}
							AND c.erased_at IS NULL
							AND c.id IN (
								SELECT jsonb_array_elements_text(${jsonb(scanned.map((row) => row.id))})::uuid
							)
							AND ${defaultPlanOutOfDateSql(projectId, drizzleSql`c.id`)}
						ORDER BY c.id
						LIMIT ${limit + 1}
					`,
				);
	const handled = candidates.slice(0, limit);
	let changed = 0;
	const skipped: Array<{ customerId: string; error: unknown }> = [];
	for (const customer of handled) {
		await executeRows(executor, drizzleSql`SAVEPOINT default_plan_account`);
		try {
			await executeOne(
				executor,
				drizzleSql`
					SELECT id FROM customers WHERE project_id = ${projectId} AND id = ${customer.id} FOR NO KEY UPDATE
				`,
			);
			if ((await applyDefaultPlan(executor, projectId, customer)) !== null) changed += 1;
			await executeRows(executor, drizzleSql`RELEASE SAVEPOINT default_plan_account`);
		} catch (error) {
			await executeRows(executor, drizzleSql`ROLLBACK TO SAVEPOINT default_plan_account`);
			skipped.push({ customerId: customer.id, error });
		}
	}
	const lastSkip = skipped.at(-1);
	// More candidates than one slice takes: resume after the last one handled, not the scan end.
	const cursor =
		candidates.length > limit ? (handled.at(-1)?.id ?? null) : (scanned.at(-1)?.id ?? null);
	const completed = candidates.length <= limit && scanned.length < scanSize;
	await executeOne(
		executor,
		drizzleSql`
			UPDATE default_plan_reconciliations
			SET after_customer_id = COALESCE(${cursor}::uuid, after_customer_id),
				customers_checked = customers_checked + ${
					candidates.length > limit
						? scanned.filter((row) => row.id <= (cursor ?? "")).length
						: scanned.length
				},
				grants_changed = grants_changed + ${changed},
				customers_skipped = customers_skipped + ${skipped.length},
				last_skipped_customer_id = COALESCE(${lastSkip?.customerId ?? null}::uuid, last_skipped_customer_id),
				last_skip_error = COALESCE(${lastSkip === undefined ? null : errorText(lastSkip.error)}, last_skip_error),
				status = CASE WHEN ${completed} THEN 'completed' ELSE status END,
				completed_at = CASE WHEN ${completed} THEN now() ELSE NULL END,
				attempts = 0,
				last_error = NULL,
				next_attempt_at = now(),
				updated_at = now()
			WHERE project_id = ${projectId} AND id = ${String(job.id)}::bigint
			RETURNING id
		`,
	);
	return { changed, skipped: skipped.length, failed: false };
}

/**
 * What a pass records about a failure: the innermost cause's message, which for a failed query is
 * PostgreSQL's rather than the query text, after its SQLSTATE.
 */
function errorText(error: unknown): string {
	let message = "failed";
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
		message = current.message;
		current = current.cause;
	}
	const sqlstate = sqlstateOf(error);
	return (sqlstate === null ? message : `${sqlstate}: ${message}`).slice(0, 500);
}

/** Backs off a default-plan pass after one of its slices failed. */
async function recordDefaultPlanFailure(
	executor: QueryExecutor,
	job: DefaultPlanJob,
	error: unknown,
): Promise<void> {
	await executeOne(
		executor,
		drizzleSql`
			UPDATE default_plan_reconciliations
			SET attempts = attempts + 1,
				last_error = ${errorText(error)},
				next_attempt_at = now() + LEAST(power(2, attempts) * interval '30 seconds', interval '1 hour'),
				updated_at = now()
			WHERE project_id = ${job.project_id}
				AND id = ${String(job.id)}::bigint
				AND status = 'pending'
			RETURNING id
		`,
	);
}

function planGrantSelect(projectId: string, condition: DrizzleSQL): DrizzleSQL {
	return drizzleSql`
		SELECT
			g.id,
			g.project_id,
			g.customer_id,
			c.billing_account_id,
			pl.key AS plan_key,
			version.version AS plan_version,
			g.origin,
			g.status,
			g.duration_count,
			g.starts_at,
			g.ends_at,
			g.ended_at,
			g.entitlement_keys,
			superseding.provider AS superseded_provider,
			superseding.external_subscription_id AS superseded_external_id,
			g.promotion_redemption_id,
			g.end_reason,
			g.actor,
			g.metadata,
			g.created_at,
			to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
			g.request_hash,
			g.end_idempotency_key,
			g.end_request_hash,
			g.ends_at <= now() AS elapsed
		FROM plan_grants g
		JOIN customers c ON c.project_id = g.project_id AND c.id = g.customer_id
		JOIN plans pl ON pl.project_id = g.project_id AND pl.id = g.plan_id
		JOIN plan_versions version ON version.project_id = g.project_id AND version.id = g.plan_version_id
		LEFT JOIN subscriptions superseding
			ON superseding.project_id = g.project_id
			AND superseding.id = g.superseded_by_subscription_id
		WHERE g.project_id = ${projectId} AND ${condition}
	`;
}

async function readPlanGrant(
	executor: QueryExecutor,
	projectId: string,
	condition: DrizzleSQL,
): Promise<PlanGrantRow | null> {
	return await executeOne<PlanGrantRow>(
		executor,
		drizzleSql`${planGrantSelect(projectId, condition)} LIMIT 1`,
	);
}

async function readPlanGrants(
	executor: QueryExecutor,
	projectId: string,
	condition: DrizzleSQL,
	limit: number,
): Promise<PlanGrantRow[]> {
	return await executeRows<PlanGrantRow>(
		executor,
		drizzleSql`${planGrantSelect(projectId, condition)} ORDER BY g.created_at DESC, g.id DESC LIMIT ${limit}`,
	);
}

async function requirePlanGrantRow(
	executor: QueryExecutor,
	projectId: string,
	grantId: string,
): Promise<PlanGrantRow> {
	const grant = await readPlanGrant(executor, projectId, drizzleSql`g.id = ${grantId}::uuid`);
	if (grant === null) throw new Error(`plan grant ${grantId} was not found`);
	return grant;
}

async function requireTrialRecord(
	executor: QueryExecutor,
	projectId: string,
	grantId: string,
): Promise<TrialRecord> {
	return toTrialRecord(await requirePlanGrantRow(executor, projectId, grantId));
}

function toTrialRecord(row: PlanGrantRow): TrialRecord {
	// Every read that reaches here filters on the trial origin; a default-plan grant has no term.
	if (row.origin !== "trial" || row.ends_at === null || row.duration_count === null) {
		throw new Error(`plan grant ${row.id} is not a trial`);
	}
	return {
		id: row.id,
		billingAccountId: row.billing_account_id,
		planKey: row.plan_key,
		planVersion: Number(row.plan_version),
		status: row.status === "active" && row.elapsed ? "expired" : row.status,
		startsAt: formatUtcTimestamp(row.starts_at),
		endsAt: formatUtcTimestamp(row.ends_at),
		endedAt:
			row.ended_at === null
				? row.status === "active" && row.elapsed
					? formatUtcTimestamp(row.ends_at)
					: null
				: formatUtcTimestamp(row.ended_at),
		durationDays: row.duration_count,
		entitlementKeys: [...row.entitlement_keys].sort(),
		supersededBy:
			row.superseded_provider === null || row.superseded_external_id === null
				? null
				: { provider: row.superseded_provider, externalSubscriptionId: row.superseded_external_id },
		endReason: row.end_reason,
		actor: row.actor,
		metadata: row.metadata,
		createdAt: formatUtcTimestamp(row.created_at),
	};
}

/** The `ended` fact of a grant that was just ended before its end, for the caller's delivery. */
export async function endedPlanGrantFacts(
	executor: QueryExecutor,
	projectId: string,
	grantId: string,
	endedAt: Date | string,
): Promise<PlanGrantFacts> {
	return planGrantFacts(await requirePlanGrantRow(executor, projectId, grantId), "ended", endedAt);
}

type PlanGrantFacts = Pick<ProjectionPayload, "trial" | "planGrant">;

/**
 * What a grant's ending or end tells a receiver: a trial's as the `trial` fact, a promotional
 * grant's as `planGrant`. The default plan has no end to report.
 */
function planGrantFacts(
	grant: PlanGrantRow,
	event: "ending" | "ended",
	endedAt: Date | string | null = null,
): PlanGrantFacts {
	if (grant.origin === "trial") return { trial: planGrantTrialFact(grant, event, endedAt) };
	if (grant.promotion_redemption_id === null || grant.ends_at === null) return {};
	return {
		planGrant: {
			event,
			origin: "promotion",
			planGrantId: grant.id,
			planKey: grant.plan_key,
			promotionRedemptionId: grant.promotion_redemption_id,
			startsAt: formatUtcTimestamp(grant.starts_at),
			endsAt: formatUtcTimestamp(endedAt ?? grant.ends_at),
		},
	};
}

function planGrantTrialFact(
	grant: PlanGrantRow,
	event: "ending" | "ended",
	endedAt: Date | string | null = null,
): ProjectionTrialPayload {
	return {
		event,
		source: "plan_grant",
		planGrantId: grant.id,
		planKey: grant.plan_key,
		trialStartsAt: formatUtcTimestamp(grant.starts_at),
		trialEndsAt: formatUtcTimestamp(endedAt ?? grant.ends_at),
		autoRenew: false,
	};
}

function positiveOrNull(value: number | null): number | null {
	return value !== null && value > 0 ? value : null;
}
