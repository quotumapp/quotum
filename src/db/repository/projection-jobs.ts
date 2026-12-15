import { sql as drizzleSql } from "drizzle-orm";
import { NotFoundBillingError, PersistenceConflictError } from "../../billing/errors";
import type { ProjectionJobPayload, ProjectionSyncStatus } from "../../billing/types";
import { usageKeySqlPrefix } from "../../billing/usage-projection-key";
import type { ProjectInstanceContext } from "../../projects/context";
import { RepositoryModule } from "./base";
import {
	nextProjectionSequence,
	readEntitlementRows,
	readProjectionBalances,
} from "./entitlements";
import { parseProjectionSyncJobRow } from "./parsers";
import { assertUpdated, executeOne, executeRows, jsonb, readAccountingClock } from "./query";
import type { ProjectionSyncJobRow } from "./types";
import { requireNonBlank, requirePositiveLimit } from "./validation";
import { workerRetryAtSql } from "./worker-clock";

/** The coalescing usage job of a customer: its payload is materialized per delivery, then cleared. */
const usageJob = drizzleSql`(jobs.idempotency_key = ${drizzleSql.raw(usageKeySqlPrefix)} || jobs.customer_id::text)`;
/** A flagged follow-up restarts a non-usage job at once; a usage job keeps its payload and backoff. */
const restartsAtOnce = drizzleSql`(jobs.reprojection_requested AND NOT ${usageJob})`;

/** Filter before bounding candidates so erased accounts cannot hide another project's work. */
const activeCustomer = drizzleSql`EXISTS (
	SELECT 1 FROM customers customer
	WHERE customer.project_id = jobs.project_id AND customer.id = jobs.customer_id
		AND customer.erased_at IS NULL
)`;

export class ProjectionJobBillingRepository extends RepositoryModule {
	async claimProjectionSyncJobs(workerId: string, limit: number): Promise<ProjectionSyncJobRow[]> {
		requireNonBlank(workerId, "p_worker_id");
		const cappedLimit = requirePositiveLimit(limit);
		// Fairness is ranked inside a candidate set bounded by the batch size, read through the
		// partial indexes on due and stale jobs, so claim cost follows the batch, not the backlog.
		const candidateLimit = cappedLimit * 10;
		const rows = await executeRows(
			this.database,
			drizzleSql`
			-- The due predicate is repeated on the locking select and the update: a predicate that
			-- lives only in the ranking CTE is not rechecked when a competing worker commits first,
			-- and the row would be claimed twice.
			WITH candidates AS (
				(
					SELECT jobs.id, jobs.project_id, jobs.next_attempt_at AS due_at, jobs.created_at
					FROM projection_sync_jobs jobs
					WHERE jobs.status = 'pending' AND jobs.next_attempt_at <= now()
						AND ${activeCustomer}
					ORDER BY jobs.next_attempt_at ASC, jobs.created_at ASC
					LIMIT ${candidateLimit}
				)
				UNION ALL
				(
					SELECT jobs.id, jobs.project_id, jobs.locked_at AS due_at, jobs.created_at
					FROM projection_sync_jobs jobs
					WHERE jobs.status = 'processing' AND jobs.locked_at <= now() - INTERVAL '5 minutes'
						AND ${activeCustomer}
					ORDER BY jobs.locked_at ASC, jobs.created_at ASC
					LIMIT ${candidateLimit}
				)
			),
			ranked_jobs AS (
				SELECT
					candidates.id,
					ROW_NUMBER() OVER (
						PARTITION BY candidates.project_id
						ORDER BY candidates.due_at ASC, candidates.created_at ASC
					) AS project_rank,
					candidates.due_at,
					candidates.created_at
				FROM candidates
			),
			due_jobs AS (
				SELECT jobs.id
				FROM projection_sync_jobs jobs
				JOIN ranked_jobs ranked ON ranked.id = jobs.id
				WHERE ((
						jobs.status = 'pending'
						AND jobs.next_attempt_at <= now()
					)
					OR (
						jobs.status = 'processing'
						AND jobs.locked_at <= now() - INTERVAL '5 minutes'
					))
					AND ${activeCustomer}
				ORDER BY ranked.project_rank ASC, ranked.due_at ASC, ranked.created_at ASC
				LIMIT ${cappedLimit}
				FOR UPDATE OF jobs SKIP LOCKED
			)
			UPDATE projection_sync_jobs jobs
			SET
				status = 'processing',
				locked_at = now(),
				locked_by = ${workerId},
				updated_at = now()
			FROM due_jobs
			WHERE jobs.id = due_jobs.id
				AND ${activeCustomer}
				AND (
					(jobs.status = 'pending' AND jobs.next_attempt_at <= now())
					OR (jobs.status = 'processing' AND jobs.locked_at <= now() - INTERVAL '5 minutes')
				)
			RETURNING
				jobs.*,
				(SELECT projects.key FROM projects projects WHERE projects.id = jobs.project_id) AS project_key
		`,
		);
		return rows.map(parseProjectionSyncJobRow);
	}

	/**
	 * Serializes delivery admission with the erasure request's account lock and in-flight check.
	 * If admission wins, the request sees this processing job and refuses to freeze; if erasure
	 * wins, this check sees the frozen account. No account lock is held during HTTP delivery.
	 */
	async prepareProjectionSyncJobDelivery(
		projectId: string,
		jobId: string,
		workerId: string,
	): Promise<"ready" | "skipped"> {
		return await this.transaction(async (tx) => {
			const customer = await executeOne<{ id: string; erased_at: Date | string | null }>(
				tx,
				drizzleSql`
					SELECT customer.id, customer.erased_at
					FROM customers customer
					JOIN projection_sync_jobs jobs
						ON jobs.project_id = customer.project_id AND jobs.customer_id = customer.id
					WHERE jobs.project_id = ${projectId} AND jobs.id = ${jobId}
					FOR SHARE OF customer
				`,
			);
			if (customer === null) return "skipped";
			// Read ownership after the account lock: the lock may have waited for a freeze, while
			// another worker reclaimed the job or the erasure deleted it in the meantime.
			const owned = await executeOne<{ id: string }>(
				tx,
				drizzleSql`
					SELECT id FROM projection_sync_jobs
					WHERE project_id = ${projectId} AND customer_id = ${customer.id} AND id = ${jobId}
						AND status = 'processing' AND locked_by = ${workerId}
					FOR UPDATE
				`,
			);
			if (owned === null) return "skipped";
			if (customer.erased_at === null) return "ready";
			await tx.execute(drizzleSql`
				UPDATE projection_sync_jobs
				SET status = 'pending', next_attempt_at = 'infinity', locked_at = NULL,
					locked_by = NULL, updated_at = now()
				WHERE project_id = ${projectId} AND customer_id = ${customer.id} AND id = ${jobId}
					AND status = 'processing' AND locked_by = ${workerId}
			`);
			return "skipped";
		});
	}

	/** Builds a usage-driven projection at delivery time and advances the customer's sequence. */
	async buildUsageProjection(
		projectId: string,
		customerId: string,
		claim?: { jobId: string; workerId: string },
	): Promise<ProjectionJobPayload> {
		return await this.transaction(async (tx) => {
			// The sequence advance is issued first; the reads behind it are pipelined in order.
			const [customer, entitlements, balances, generatedAtInstant] = await Promise.all([
				nextProjectionSequence(tx, projectId, customerId),
				readEntitlementRows(tx, projectId, customerId),
				readProjectionBalances(tx, projectId, customerId),
				readAccountingClock(tx),
			]);
			const generatedAt = generatedAtInstant.toISOString();
			const payload: ProjectionJobPayload = {
				billingAccountId: customer.billingAccountId,
				generatedAt,
				entitlements: { billingAccountId: customer.billingAccountId, generatedAt, entitlements },
				balances,
				reason: "usage_changed",
				sequence: customer.sequence,
			};
			if (claim) {
				await assertUpdated(
					tx,
					drizzleSql`
					UPDATE projection_sync_jobs SET payload = ${jsonb(payload)}, reprojection_requested = false, updated_at = now()
					WHERE project_id = ${projectId} AND customer_id = ${customerId} AND id = ${claim.jobId}
					AND status = 'processing' AND locked_by = ${claim.workerId} AND payload IS NULL
					RETURNING id
				`,
					`projection sync job ${claim.jobId} is not available to materialize`,
				);
			}
			return payload;
		});
	}

	async markProjectionSyncJobSucceeded(
		projectId: string,
		jobId: string,
		workerId: string,
	): Promise<void> {
		await assertUpdated(
			this.database,
			drizzleSql`
			UPDATE projection_sync_jobs jobs
			SET
				status = CASE
					WHEN jobs.reprojection_requested THEN 'pending'
					ELSE 'succeeded'
				END,
				locked_at = NULL,
				locked_by = NULL,
				last_error = NULL,
				payload = CASE WHEN ${usageJob} THEN NULL ELSE jobs.payload END,
				reprojection_requested = false,
				attempts = CASE
					WHEN jobs.reprojection_requested THEN 0
					ELSE jobs.attempts
				END,
				next_attempt_at = CASE
					WHEN jobs.reprojection_requested THEN now()
					ELSE jobs.next_attempt_at
				END,
				updated_at = now()
			WHERE jobs.id = ${jobId}
				AND jobs.project_id = ${projectId}
				AND jobs.status = 'processing'
				AND jobs.locked_by = ${workerId}
			RETURNING jobs.id
		`,
			`projection sync job ${jobId} is not locked by worker ${workerId}`,
		);
	}

	async markProjectionSyncJobFailed(
		projectId: string,
		jobId: string,
		lastError: string,
		retryDelayMs: number | null,
		workerId: string,
	): Promise<void> {
		// Bind as ISO: Bun SQL serializes a raw Date via toString (a locale string) that
		// Postgres rejects for ::timestamptz; the record* paths already do the same.
		const retryAt = workerRetryAtSql(retryDelayMs);
		await assertUpdated(
			this.database,
			drizzleSql`
			UPDATE projection_sync_jobs jobs
			SET
				status = CASE
					WHEN ${restartsAtOnce} THEN 'pending'
					WHEN ${retryAt} IS NULL THEN 'failed'
					ELSE 'pending'
				END,
				attempts = CASE
					WHEN ${restartsAtOnce} THEN 0
					ELSE LEAST(jobs.attempts::bigint + 1, 2147483647)::integer
				END,
				last_error = CASE
					WHEN ${restartsAtOnce} THEN NULL
					ELSE ${lastError}
				END,
				reprojection_requested = CASE
					WHEN ${usageJob} THEN jobs.reprojection_requested
					ELSE false
				END,
				next_attempt_at = CASE
					WHEN ${restartsAtOnce} THEN now()
					ELSE COALESCE(${retryAt}, jobs.next_attempt_at)
				END,
				locked_at = NULL,
				locked_by = NULL,
				updated_at = now()
			WHERE jobs.id = ${jobId}
				AND jobs.project_id = ${projectId}
				AND jobs.status = 'processing'
				AND jobs.locked_by = ${workerId}
			RETURNING jobs.id
		`,
			`projection sync job ${jobId} is not locked by worker ${workerId}`,
		);
	}

	async retryProjectionSyncJob(
		project: ProjectInstanceContext,
		jobId: string,
	): Promise<{ jobId: string; status: "pending" }> {
		const projectId = project.projectInstanceId;
		const retried = await executeOne<{ id: string }>(
			this.database,
			drizzleSql`
				UPDATE projection_sync_jobs jobs
				SET
					status = 'pending',
					attempts = 0,
					last_error = NULL,
					reprojection_requested = CASE WHEN ${usageJob} THEN jobs.reprojection_requested ELSE false END,
					next_attempt_at = now(),
					locked_at = NULL,
					locked_by = NULL,
					updated_at = now()
				WHERE jobs.id = ${jobId}
					AND jobs.project_id = ${projectId}
					AND jobs.status = 'failed'
				RETURNING jobs.id
			`,
		);
		if (retried !== null) {
			return { jobId: retried.id, status: "pending" };
		}

		const existing = await executeOne<{ status: ProjectionSyncStatus }>(
			this.database,
			drizzleSql`
				SELECT jobs.status
				FROM projection_sync_jobs jobs
				WHERE jobs.id = ${jobId}
					AND jobs.project_id = ${projectId}
				LIMIT 1
			`,
		);
		if (existing === null) {
			throw new NotFoundBillingError(`Projection sync job ${jobId} was not found`);
		}

		throw new PersistenceConflictError(
			`Projection sync job ${jobId} is ${existing.status}; only failed jobs can be retried`,
			"PROJECTION_JOB_NOT_FAILED",
		);
	}
}
