import { type SQL as DrizzleSQL, sql as drizzleSql } from "drizzle-orm";
import { trialEndingNoticeLeadMs } from "../../billing/trials";
import type { SubscriptionStatus } from "../../billing/types";
import { providersComposing } from "../../providers/capabilities";
import { RepositoryModule } from "./base";
import { recordSubscriptionChange } from "./domain-event-facts";
import { enqueueProjectionSyncJob, recomputeCustomerEntitlements } from "./entitlements";
import { subscriptionEventState } from "./mutations";
import { parseProviderSubscriptionReconciliationRow } from "./parsers";
import { assertUpdated, executeRows } from "./query";
import { readSubscriptionProjection } from "./subscription-projection";
import { type SubscriptionTrialRow, subscriptionTrialFact } from "./trials";
import type {
	ExpiredSubscriptionReconciliationResult,
	ProviderSubscriptionReconciliationRow,
	TrialEndingNoticeResult,
} from "./types";
import { formatUtcTimestamp, requireNonBlank, requirePositiveLimit } from "./validation";
import { workerRetryAtSql, workerStaleBeforeSql } from "./worker-clock";

/** Providers whose trial-ending notice Quotum composes from recorded bounds, per their declarations. */
const composedTrialNoticeProviders = providersComposing("trial.ending_notice");

/**
 * The subscriptions one reconciliation poll claims, oldest attempt first. It is a function of its
 * own so a test can plan the statement the worker runs. Its status list has to stay inside the
 * predicate of `idx_billing_subscriptions_provider_reconciliation_due`: Postgres uses a partial
 * index only when the query implies the predicate, and otherwise every poll scans the table.
 */
export function dueProviderReconciliationsSql(limit: number, staleAfterMs: number): DrizzleSQL {
	return drizzleSql`
		SELECT s.id
		FROM subscriptions s
		WHERE s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled', 'expired')
			AND s.provider IN ('apple', 'google', 'stripe', 'paddle')
			AND (
				s.provider_reconciliation_next_attempt_at <= now()
				OR s.provider_reconciliation_next_attempt_at = 'infinity'::timestamptz
			)
			AND (
				s.provider_reconciled_at IS NULL
				OR s.provider_reconciled_at <= ${workerStaleBeforeSql(staleAfterMs)}
				OR s.expires_at <= now() + INTERVAL '1 hour'
			)
			AND (
				s.provider_reconciliation_locked_at IS NULL
				OR s.provider_reconciliation_locked_at <= now() - INTERVAL '5 minutes'
			)
		ORDER BY s.provider_reconciliation_next_attempt_at ASC, s.created_at ASC
		LIMIT ${limit}
		FOR UPDATE SKIP LOCKED
	`;
}

/**
 * The live subscriptions whose recorded expiry has passed, oldest first. Like the claim above it
 * is planned by a test: its filter has to stay inside `idx_billing_subscriptions_expiry_due`.
 */
export function expiredSubscriptionCandidatesSql(limit: number): DrizzleSQL {
	return drizzleSql`
		SELECT s.id, s.customer_id
		FROM subscriptions s
		WHERE s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
			AND s.expires_at IS NOT NULL
			AND s.expires_at <= now()
		ORDER BY s.expires_at ASC, s.created_at ASC
		LIMIT ${limit}
	`;
}

export class SubscriptionReconciliationBillingRepository extends RepositoryModule {
	async reconcileExpiredSubscriptions(
		limit: number,
	): Promise<ExpiredSubscriptionReconciliationResult> {
		const cappedLimit = requirePositiveLimit(limit);
		return await this.transaction(async (tx) => {
			const rows = await executeRows<{
				id: string;
				project_id: string;
				customer_id: string;
				billing_account_id: string;
				expires_at: unknown;
				provider: string;
				previous_status: SubscriptionStatus;
				previous_auto_renew: boolean;
				product_id: string;
				current_period_end: Date | string | null;
				cancel_at_period_end: boolean;
			}>(
				tx,
				drizzleSql`
				WITH candidates AS MATERIALIZED (${expiredSubscriptionCandidatesSql(cappedLimit)}),
				locked_customers AS MATERIALIZED (
					SELECT c.id
					FROM customers c
					JOIN (SELECT DISTINCT customer_id FROM candidates) candidate_customers
						ON candidate_customers.customer_id = c.id
					ORDER BY c.id
					FOR NO KEY UPDATE OF c
				),
				due_subscriptions AS MATERIALIZED (
					SELECT s.id, s.customer_id, s.status AS previous_status,
						s.auto_renew AS previous_auto_renew
					FROM subscriptions s
					JOIN candidates candidate ON candidate.id = s.id
					JOIN locked_customers locked_customer ON locked_customer.id = s.customer_id
					WHERE s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
						AND s.expires_at IS NOT NULL
						AND s.expires_at <= now()
					ORDER BY s.expires_at ASC, s.created_at ASC
					FOR UPDATE OF s SKIP LOCKED
				)
				UPDATE subscriptions s
				SET
					status = 'expired',
					auto_renew = false,
					updated_at = now()
				FROM due_subscriptions due
				JOIN customers c ON c.id = due.customer_id
				WHERE s.id = due.id
				RETURNING s.id, s.project_id, s.customer_id, c.billing_account_id, s.expires_at, s.provider,
					due.previous_status, due.previous_auto_renew, s.product_id, s.current_period_end,
					s.cancel_at_period_end
			`,
			);

			const customerIds = new Set<string>();
			let projectionJobs = 0;

			for (const row of rows) {
				customerIds.add(row.customer_id);
				const after = subscriptionEventState({
					status: "expired",
					product_id: row.product_id,
					expires_at: row.expires_at as Date | string,
					current_period_end: row.current_period_end,
					cancel_at_period_end: row.cancel_at_period_end,
					auto_renew: false,
				});
				await recordSubscriptionChange(tx, row.project_id, {
					subscriptionId: row.id,
					customerId: row.customer_id,
					before: { ...after, status: row.previous_status, autoRenew: row.previous_auto_renew },
					after,
					changeKey: `expiry:${formatUtcTimestamp(row.expires_at)}`,
				});
				const snapshot = await recomputeCustomerEntitlements(
					tx,
					row.project_id,
					row.billing_account_id,
				);
				const enqueued = await enqueueProjectionSyncJob(tx, {
					customerId: row.customer_id,
					idempotencyKey: `expiry_reconciliation:${row.id}:${formatUtcTimestamp(row.expires_at)}`,
					reason: "expiry_reconciliation",
					payload: {
						billingAccountId: row.billing_account_id,
						reason: "expiry_reconciliation",
						entitlements: snapshot,
						...(row.provider === "stripe"
							? { subscription: await readSubscriptionProjection(tx, row.project_id, row.id) }
							: {}),
					},
				});
				if (enqueued) {
					projectionJobs += 1;
				}
			}

			return {
				expiredSubscriptions: rows.length,
				affectedCustomers: customerIds.size,
				projectionJobs,
			};
		});
	}

	/**
	 * Sends one `ending` fact per trial that no provider notification announces, once its recorded
	 * end is within the notice lead. The marker is set with the enqueue, so a later pass skips the
	 * trial without touching the customer's projection sequence.
	 */
	async enqueueTrialEndingNotices(limit: number): Promise<TrialEndingNoticeResult> {
		const cappedLimit = requirePositiveLimit(limit);
		if (composedTrialNoticeProviders.length === 0) {
			return { noticedTrials: 0, affectedCustomers: 0, projectionJobs: 0 };
		}
		const providers = drizzleSql.join(
			composedTrialNoticeProviders.map((provider) => drizzleSql`${provider}`),
			drizzleSql`, `,
		);
		const leadSeconds = trialEndingNoticeLeadMs / 1000;
		return await this.transaction(async (tx) => {
			const rows = await executeRows<
				SubscriptionTrialRow & {
					id: string;
					project_id: string;
					customer_id: string;
					billing_account_id: string;
				}
			>(
				tx,
				drizzleSql`
				WITH candidates AS MATERIALIZED (
					SELECT s.id, s.customer_id
					FROM subscriptions s
					WHERE s.trial_ending_notified_at IS NULL
						AND s.trial_end_at IS NOT NULL
						AND s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
						AND s.trial_end_at > now()
						AND s.trial_end_at <= now() + make_interval(secs => ${leadSeconds})
						AND s.expires_at > now()
						AND s.provider IN (${providers})
					ORDER BY s.trial_end_at ASC, s.id ASC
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
				due_trials AS MATERIALIZED (
					SELECT s.id, s.customer_id, p.key AS product_key, pl.key AS plan_key
					FROM subscriptions s
					JOIN candidates candidate ON candidate.id = s.id
					JOIN locked_customers locked_customer ON locked_customer.id = s.customer_id
					JOIN products p ON p.project_id = s.project_id AND p.id = s.product_id
					LEFT JOIN plan_versions pv ON pv.project_id = s.project_id AND pv.id = s.plan_version_id
					LEFT JOIN plans pl ON pl.project_id = pv.project_id AND pl.id = pv.plan_id
					WHERE s.trial_ending_notified_at IS NULL
						AND s.trial_end_at IS NOT NULL
						AND s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
						AND s.trial_end_at > now()
						AND s.trial_end_at <= now() + make_interval(secs => ${leadSeconds})
						AND s.expires_at > now()
					ORDER BY s.trial_end_at ASC, s.id ASC
					FOR UPDATE OF s SKIP LOCKED
				)
				UPDATE subscriptions s
				SET trial_ending_notified_at = now()
				FROM due_trials due
				JOIN customers c ON c.id = due.customer_id
				WHERE s.id = due.id
				RETURNING
					s.id,
					s.project_id,
					s.customer_id,
					c.billing_account_id,
					s.provider,
					s.channel,
					s.external_subscription_id,
					due.product_key,
					due.plan_key,
					s.trial_start_at,
					s.trial_end_at,
					s.auto_renew
			`,
			);

			const customerIds = new Set<string>();
			let projectionJobs = 0;
			for (const row of rows) {
				customerIds.add(row.customer_id);
				const snapshot = await recomputeCustomerEntitlements(
					tx,
					row.project_id,
					row.billing_account_id,
				);
				const enqueued = await enqueueProjectionSyncJob(tx, {
					customerId: row.customer_id,
					idempotencyKey: `trial_ending:subscription:${row.id}:${formatUtcTimestamp(row.trial_end_at)}`,
					reason: "expiry_reconciliation",
					payload: {
						billingAccountId: row.billing_account_id,
						reason: "expiry_reconciliation",
						entitlements: snapshot,
						trial: subscriptionTrialFact(row, "ending"),
					},
				});
				if (enqueued) {
					projectionJobs += 1;
				}
			}

			return {
				noticedTrials: rows.length,
				affectedCustomers: customerIds.size,
				projectionJobs,
			};
		});
	}

	/**
	 * Claims due subscriptions. A failure always schedules a finite next attempt, so `'infinity'`
	 * only marks a row an earlier release parked after its last attempt; it is claimed like a due
	 * row, and its next success or failure writes a finite time.
	 */
	async claimProviderSubscriptionReconciliations(
		workerId: string,
		limit: number,
		staleAfterMs: number,
	): Promise<ProviderSubscriptionReconciliationRow[]> {
		requireNonBlank(workerId, "p_worker_id");
		const cappedLimit = requirePositiveLimit(limit);
		const rows = await executeRows(
			this.database,
			drizzleSql`
			WITH due_subscriptions AS (${dueProviderReconciliationsSql(cappedLimit, staleAfterMs)})
			UPDATE subscriptions s
			SET
				provider_reconciliation_locked_at = now(),
				provider_reconciliation_locked_by = ${workerId},
				updated_at = now()
			FROM due_subscriptions due
			WHERE s.id = due.id
			RETURNING
				s.*,
				(SELECT projects.key FROM projects projects WHERE projects.id = s.project_id) AS project_key
		`,
		);
		return rows.map(parseProviderSubscriptionReconciliationRow);
	}

	async markProviderSubscriptionReconciliationSucceeded(
		projectId: string,
		subscriptionId: string,
		workerId: string,
	): Promise<void> {
		await assertUpdated(
			this.database,
			drizzleSql`
			UPDATE subscriptions s
			SET
				provider_reconciliation_attempts = CASE
					WHEN s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled', 'expired') THEN 0
					ELSE s.provider_reconciliation_attempts
				END,
				provider_reconciliation_next_attempt_at = CASE
					WHEN s.status = 'expired' THEN now() + INTERVAL '24 hours'
					WHEN s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled') THEN now() + INTERVAL '15 minutes'
					ELSE s.provider_reconciliation_next_attempt_at
				END,
				provider_reconciliation_error = CASE
					WHEN s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled', 'expired') THEN NULL
					ELSE s.provider_reconciliation_error
				END,
				provider_reconciliation_locked_at = NULL,
				provider_reconciliation_locked_by = NULL,
				provider_reconciled_at = CASE
					WHEN s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled', 'expired') THEN now()
					ELSE s.provider_reconciled_at
				END,
				updated_at = now()
			WHERE s.id = ${subscriptionId}
				AND s.project_id = ${projectId}
				AND s.provider_reconciliation_locked_by = ${workerId}
			RETURNING s.id
		`,
			`provider subscription reconciliation ${subscriptionId} is not locked by worker ${workerId}`,
		);
	}

	async renewProviderSubscriptionReconciliationLease(
		projectId: string,
		subscriptionId: string,
		workerId: string,
	): Promise<void> {
		await executeRows(
			this.database,
			drizzleSql`
				UPDATE subscriptions s
				SET provider_reconciliation_locked_at = now(), updated_at = now()
				WHERE s.id = ${subscriptionId}
					AND s.project_id = ${projectId}
					AND s.provider_reconciliation_locked_by = ${workerId}
			`,
		);
	}

	async markProviderSubscriptionReconciliationFailed(
		projectId: string,
		subscriptionId: string,
		errorMessage: string,
		retryDelayMs: number,
		workerId: string,
	): Promise<void> {
		requireNonBlank(errorMessage, "p_error");
		// Bind as ISO: Bun SQL serializes a raw Date via toString (a locale string) that
		// Postgres rejects for ::timestamptz; the record* paths already do the same.
		const retryAt = workerRetryAtSql(retryDelayMs);
		await assertUpdated(
			this.database,
			drizzleSql`
			UPDATE subscriptions s
			SET
				provider_reconciliation_attempts = s.provider_reconciliation_attempts + 1,
				provider_reconciliation_error = ${errorMessage},
				provider_reconciliation_next_attempt_at = ${retryAt},
				provider_reconciliation_locked_at = NULL,
				provider_reconciliation_locked_by = NULL,
				updated_at = now()
			WHERE s.id = ${subscriptionId}
				AND s.project_id = ${projectId}
				AND s.provider_reconciliation_locked_by = ${workerId}
			RETURNING s.id
		`,
			`provider subscription reconciliation ${subscriptionId} is not locked by worker ${workerId}`,
		);
	}
}
