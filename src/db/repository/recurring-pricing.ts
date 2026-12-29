import { sql as drizzleSql } from "drizzle-orm";
import type { CommercialCarryOver, CommercialPreviewCarryOver } from "../../billing/commercial";
import { unavailable } from "../../billing/currency";
import {
	databaseDecimal,
	decimalToUnits,
	sha256Hex,
	stableJson,
	unitsToDecimal,
} from "../../billing/decimal";
import {
	InvalidRequestError,
	NotFoundBillingError,
	PersistenceConflictError,
} from "../../billing/errors";
import { invalidQuantityError, maxLicensedQuantity } from "../../billing/licensed-quantity";
import {
	classifySubscriptionChange,
	defaultChangeTiming,
	stripeProrationForChange,
} from "../../billing/pricing";
import {
	type RecurringJobKind,
	type SubscriptionCancellationContext,
	type SubscriptionChangeInput,
	type SubscriptionChangeOperation,
	type SubscriptionChangePreview,
	USAGE_INVOICE_IDEMPOTENCY_RETENTION_MS,
	type UsageInvoiceJob,
} from "../../billing/recurring";
import type { BillingChannel, BillingProvider, SubscriptionStatus } from "../../billing/types";
import type { ProjectInstanceContext } from "../../projects/context";
import type { BillingCadenceUnit } from "../../shared/cadence";
import { RepositoryModule } from "./base";
import { usageHeldByIncomingAllowances } from "./carry-over";
import { meterLimitScopeConflictError, meterLimitScopeConflicts } from "./meter-limit-scope-guards";
import {
	applyPromotionRedemptionInTx,
	releasePromotionRedemptionInTx,
	reservePromotionRedemptionInTx,
} from "./promotions";
import { executeOne, executeRows, jsonb } from "./query";
import { RECURRING_JOB_MAX_ATTEMPTS, recurringRetryDue } from "./recurring-retry";
import { planNotPurchasableViaStripe } from "./stripe-purchasability";
import type { QueryExecutor } from "./types";
import { materializeUsageInvoicePeriod } from "./usage-invoice-periods";
import { selectWebCurrency } from "./web-currency";

interface ChangeContextRow {
	project_key: string;
	project_id: string;
	customer_id: string;
	subscription_id: string;
	provider: BillingProvider;
	provider_account_id: string | null;
	external_subscription_id: string;
	from_plan_version_id: string | number | bigint;
	from_tier_rank: number;
	from_plan_kind: "base" | "addon";
	to_plan_version_id: string | number | bigint;
	to_tier_rank: number;
	to_plan_kind: "base" | "addon";
	current_period_end: Date | string | null;
	upgrade_proration_behavior: "always_invoice" | "create_prorations" | "none";
	downgrade_proration_behavior: "always_invoice" | "create_prorations" | "none";
	subscription_status: string;
	subscription_updated_at: Date | string;
	database_now: Date | string;
}

interface ChangePriceRow {
	component_count: number;
	price_key: string;
	component_kind: "base" | "licensed";
	feature_key: string | null;
	external_price_id: string;
	minimum_quantity: number;
	maximum_quantity: number | null;
	unit_amount_minor: string | number;
	currency: string;
	billing_interval: BillingCadenceUnit;
	billing_interval_count: number;
	pricing_model: "flat" | "graduated" | "volume";
}

interface ResolvedSubscriptionChange {
	context: ChangeContextRow;
	quantities: Record<string, number>;
	changeKind: "upgrade" | "downgrade" | "quantity";
	effectiveMode: "immediate" | "period_end";
	effectiveAt: Date;
	prorationBehavior: "always_invoice" | "create_prorations" | "none";
	stateFingerprint: string;
	prices: ChangePriceRow[];
}

interface ChangeRow {
	selected_currency: string | null;
	id: string;
	project_id: string;
	project_key: string;
	provider: BillingProvider;
	provider_account_id: string | null;
	subscription_channel: BillingChannel;
	subscription_status: SubscriptionStatus;
	source_superseded: boolean;
	status: "pending" | "processing" | "applied" | "failed" | "cancelled";
	change_kind: "upgrade" | "downgrade" | "quantity";
	effective_mode: "immediate" | "period_end";
	effective_at: Date | string;
	proration_behavior: "always_invoice" | "create_prorations" | "none";
	external_subscription_id: string;
	to_plan_version_id: string | number | bigint;
	requested_quantities: Record<string, number>;
	redemption_id: string | null;
	redemption_status: "reserved" | "applied" | null;
	stripe_coupon_id: string | null;
}

interface UsageInvoicePeriodCandidateRow {
	project_id: string;
	customer_id: string;
	subscription_id: string;
	provider: BillingProvider;
	provider_account_id: string | null;
	plan_item_id: string | number | bigint;
	price_component_id: string | number | bigint;
	period_start_at: Date | string;
	period_end_at: Date | string;
	usage_quantity: unknown;
	included_quantity: unknown;
	billing_units: unknown;
	unit_amount_minor: string | number;
	currency: string;
	pricing_model: "flat" | "graduated" | "volume";
}

/** What a claim knows about a subscription change before the job is loaded. */
export interface ClaimedSubscriptionChange {
	projectInstanceId: string;
	projectKey: string;
	changeId: string;
}

/** What a claim knows about a usage invoice job before the job is loaded. */
export interface ClaimedUsageInvoiceJob {
	projectInstanceId: string;
	projectKey: string;
	jobKind: UsageInvoiceJob["jobKind"];
	jobId: string;
	/** The invoiced period; an adjustment carries the period it closes. */
	periodId: string;
}

export interface SubscriptionChangeClaimOptions {
	/** Catalog-migration staging failed. The claim still runs; the caller logs the failure. */
	onStagingError?(error: unknown): void;
}

export interface UsageInvoiceClaimOptions {
	/** One candidate could not be materialized. The other candidates and the claim still run. */
	onMaterializationError?(
		error: unknown,
		context: { projectInstanceId: string; subscriptionId: string },
	): void;
}

export class RecurringPricingRepository extends RepositoryModule {
	async previewSubscriptionChange(
		project: ProjectInstanceContext,
		input: Omit<SubscriptionChangeInput, "idempotencyKey" | "expectedStateFingerprint">,
	): Promise<SubscriptionChangePreview> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const resolved = await resolveSubscriptionChange(tx, projectId, input);
			return subscriptionChangePreview(resolved);
		});
	}

	/**
	 * Reads what a cancel or uncancel would act on. It locks the subscription like a change preview
	 * does, so the pending change and add-ons it reports cannot move while the fingerprint is taken.
	 */
	async previewSubscriptionCancellation(
		project: ProjectInstanceContext,
		input: { billingAccountId: string; externalSubscriptionId: string },
	): Promise<SubscriptionCancellationContext> {
		return await this.transaction(async (tx) =>
			subscriptionCancellationContext(tx, project.projectInstanceId, input),
		);
	}

	/**
	 * The live figures an immediate change would carry per named feature. Each must be a consumable
	 * meter the outgoing version allocates, and one whose usage carries must be allocated by the
	 * incoming version too, since usage carries onto its allowance; the switch carries what the
	 * allowances hold then.
	 */
	async previewSubscriptionCarryOver(
		project: ProjectInstanceContext,
		input: {
			billingAccountId: string;
			externalSubscriptionId: string;
			fromPlanVersionId: string;
			toPlanVersionId: string;
			carryOver: Required<CommercialCarryOver>;
		},
	): Promise<CommercialPreviewCarryOver> {
		const projectId = project.projectInstanceId;
		const keys = [...new Set([...input.carryOver.balances, ...input.carryOver.usages])].sort();
		const rows = await executeRows<{
			key: string;
			feature_id: string | number;
			subscription_id: string | null;
			consumable: boolean;
			allocated: boolean;
			allocated_after: boolean;
			unused: string;
			used: string;
		}>(
			this.database,
			drizzleSql`
				WITH subscription AS (
					SELECT s.id
					FROM subscriptions s
					JOIN customers c ON c.project_id = s.project_id AND c.id = s.customer_id
					WHERE s.project_id = ${projectId}
						AND c.billing_account_id = ${input.billingAccountId}
						AND s.provider = 'stripe'
						AND s.external_subscription_id = ${input.externalSubscriptionId}
				),
				outgoing AS (
					SELECT a.feature_id,
						a.quantity - a.reversed_quantity - a.consumed_quantity - a.held_quantity AS unused,
						CASE
							WHEN (a.period_start_at IS NULL OR a.period_start_at <= now())
								AND (a.period_end_at IS NULL OR a.period_end_at > now())
								THEN a.consumed_quantity
							ELSE 0
						END AS used
					FROM balance_allocations a
					JOIN subscription ON subscription.id = a.subscription_id
					JOIN plan_items item
						ON item.project_id = a.project_id
						AND item.id = a.plan_item_id
						AND item.plan_version_id = ${input.fromPlanVersionId}::bigint
					WHERE a.project_id = ${projectId}
						AND a.source_kind = 'subscription'
						AND a.reversed_at IS NULL
						AND (a.expires_at IS NULL OR a.expires_at > now())
				)
				SELECT
					f.key,
					f.id AS feature_id,
					(SELECT id::text FROM subscription) AS subscription_id,
					f.kind = 'metered' AND f.meter_kind = 'consumable' AS consumable,
					EXISTS (
						SELECT 1 FROM plan_items item
						WHERE item.project_id = f.project_id
							AND item.plan_version_id = ${input.fromPlanVersionId}::bigint
							AND item.feature_id = f.id
							AND item.item_kind = 'allocation'
					) AS allocated,
					EXISTS (
						SELECT 1 FROM plan_items item
						WHERE item.project_id = f.project_id
							AND item.plan_version_id = ${input.toPlanVersionId}::bigint
							AND item.feature_id = f.id
							AND item.item_kind = 'allocation'
					) AS allocated_after,
					COALESCE((SELECT sum(unused) FROM outgoing WHERE outgoing.feature_id = f.id), 0)::text
						AS unused,
					COALESCE((SELECT sum(used) FROM outgoing WHERE outgoing.feature_id = f.id), 0)::text
						AS used
				FROM features f
				WHERE f.project_id = ${projectId}
					AND f.key IN (SELECT jsonb_array_elements_text(${jsonb(keys)}))
					AND f.active
			`,
		);
		const byKey = new Map(rows.map((row) => [row.key, row]));
		const subscriptionId = rows.find((row) => row.subscription_id !== null)?.subscription_id;
		// Usage the allowance a return resumes already holds is not carried again.
		const held =
			subscriptionId === undefined || subscriptionId === null || input.carryOver.usages.length === 0
				? new Map<string, bigint>()
				: await usageHeldByIncomingAllowances(this.database, {
						projectId,
						subscriptionId,
						outgoingPlanVersionId: input.fromPlanVersionId,
						incomingPlanVersionId: input.toPlanVersionId,
					});
		return {
			features: keys.map((featureKey) => {
				const row = byKey.get(featureKey);
				const usageCarried = input.carryOver.usages.includes(featureKey);
				if (row !== undefined && !row.consumable) {
					throw new InvalidRequestError(
						`Feature ${featureKey} is not a consumable meter, so it cannot carry over`,
					);
				}
				if (row === undefined || !row.allocated) {
					throw new InvalidRequestError(
						`Feature ${featureKey} has no allowance in the current plan to carry over`,
					);
				}
				if (usageCarried && !row.allocated_after) {
					throw new InvalidRequestError(
						`Feature ${featureKey} has no allowance in the new plan to carry its usage into`,
					);
				}
				return {
					featureKey,
					balance: {
						carried: input.carryOver.balances.includes(featureKey),
						quantity: databaseDecimal(row.unused, "carried balance"),
					},
					usage: {
						carried: usageCarried,
						quantity: carriedUsageQuantity(row.used, held.get(String(row.feature_id)) ?? 0n),
					},
				};
			}),
		};
	}

	async prepareSubscriptionChange(
		project: ProjectInstanceContext,
		input: SubscriptionChangeInput,
	): Promise<SubscriptionChangeOperation> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const resolved = await resolveSubscriptionChange(tx, projectId, input);
			const { context, quantities, changeKind, effectiveMode, effectiveAt, prorationBehavior } =
				resolved;
			if (
				input.expectedStateFingerprint !== undefined &&
				input.expectedStateFingerprint !== resolved.stateFingerprint
			) {
				throw new PersistenceConflictError(
					"Customer or catalog state changed after preview",
					"COMMERCIAL_PREVIEW_STALE",
				);
			}
			const requestHash = sha256Hex(
				stableJson({
					billingAccountId: input.billingAccountId,
					externalSubscriptionId: input.externalSubscriptionId,
					targetPlanKey: input.targetPlanKey,
					quantities,
					effectiveMode,
					prorationBehavior,
					...(input.promotion === undefined
						? {}
						: { promotionCodeId: input.promotion.promotionCodeId }),
					...(input.carryOver === undefined ? {} : { carryOver: input.carryOver }),
				}),
			);
			const reservePromotion = async (changeId: string) => {
				if (input.promotion === undefined) return;
				await reservePromotionRedemptionInTx(tx, projectId, {
					customerId: context.customer_id,
					billingAccountId: input.billingAccountId,
					promotionCodeId: input.promotion.promotionCodeId,
					channel: "web",
					provider: "stripe",
					source: "commercial_action",
					idempotencyKey: input.promotion.idempotencyKey,
					requestHash,
					reservedUntil: new Date(effectiveAt.getTime() + 24 * 60 * 60_000),
					effectSnapshot: input.promotion.effectSnapshot,
					actor: "commercial-action",
					subscriptionChangeId: changeId,
					externalSubscriptionId: input.externalSubscriptionId,
					stripeCouponId: input.promotion.stripeCouponId,
				});
			};
			const existing = await executeOne<{ id: string; request_hash: string }>(
				tx,
				drizzleSql`
					SELECT id, request_hash
					FROM subscription_changes
					WHERE project_id = ${projectId}
						AND customer_id = ${context.customer_id}
						AND idempotency_key = ${input.idempotencyKey}
				`,
			);
			if (existing !== null) {
				if (existing.request_hash !== requestHash) {
					throw new PersistenceConflictError(
						"Idempotency key was reused with a different subscription change",
						"IDEMPOTENCY_CONFLICT",
					);
				}
				await reservePromotion(existing.id);
				return await buildChangeOperation(tx, existing.id, false);
			}
			const pending = await executeOne<{ id: string }>(
				tx,
				drizzleSql`
					SELECT id
					FROM subscription_changes
					WHERE project_id = ${projectId}
						AND subscription_id = ${context.subscription_id}
						AND status IN ('pending', 'processing')
					LIMIT 1
				`,
			);
			if (pending !== null) {
				throw new PersistenceConflictError(
					"Another subscription change is already pending",
					"SUBSCRIPTION_CHANGE_PENDING",
				);
			}
			await executeRows(
				tx,
				drizzleSql`
					INSERT INTO subscription_changes (
						project_id, customer_id, subscription_id, provider, provider_account_id,
						from_plan_version_id, to_plan_version_id, requested_quantities, carry_over,
						change_kind, effective_mode, effective_at, proration_behavior, idempotency_key,
						request_hash
					)
					VALUES (
						${projectId}, ${context.customer_id}, ${context.subscription_id},
						${context.provider}, ${context.provider_account_id},
						${String(context.from_plan_version_id)}::bigint,
						${String(context.to_plan_version_id)}::bigint, ${jsonb(quantities)},
						${jsonb(input.carryOver ?? {})}, ${changeKind}, ${effectiveMode},
						${effectiveAt.toISOString()}, ${prorationBehavior}, ${input.idempotencyKey},
						${requestHash}
					)
					ON CONFLICT (project_id, customer_id, idempotency_key) DO NOTHING
				`,
			);
			const row = await executeOne<{ id: string; request_hash: string }>(
				tx,
				drizzleSql`
					SELECT id, request_hash
					FROM subscription_changes
					WHERE project_id = ${projectId}
						AND customer_id = ${context.customer_id}
						AND idempotency_key = ${input.idempotencyKey}
				`,
			);
			if (row === null || row.request_hash !== requestHash) {
				throw new PersistenceConflictError(
					"Idempotency key was reused with a different subscription change",
					"IDEMPOTENCY_CONFLICT",
				);
			}
			await reservePromotion(row.id);
			return await buildChangeOperation(tx, row.id, false);
		});
	}

	/**
	 * Claims due changes as ids. Staging runs in its own transaction first, so a staging failure is
	 * reported to the caller and the claim still runs, and the claimed attempt is committed before
	 * any job is built.
	 */
	async claimSubscriptionChanges(
		workerId: string,
		limit: number,
		options: SubscriptionChangeClaimOptions = {},
	): Promise<ClaimedSubscriptionChange[]> {
		try {
			await this.transaction(async (tx) => {
				await stageCatalogMigrationChanges(tx, workerId, limit);
			});
		} catch (error) {
			options.onStagingError?.(error);
		}
		const rows = await executeRows<{ id: string; project_id: string; project_key: string }>(
			this.database,
			drizzleSql`
				WITH due AS (
					SELECT id
					FROM subscription_changes
					WHERE (
						status = 'pending' AND effective_at <= now()
						AND ${recurringRetryDue("subscription_changes")}
					)
						OR (status = 'processing' AND locked_at < now() - interval '5 minutes')
					ORDER BY effective_at, created_at
					LIMIT ${limit}
					FOR UPDATE SKIP LOCKED
				)
				UPDATE subscription_changes changes
				SET status = 'processing', locked_at = now(), locked_by = ${workerId},
					attempts = attempts + 1, updated_at = now()
				FROM due
				WHERE changes.id = due.id
				RETURNING changes.id, changes.project_id,
					(SELECT projects.key FROM projects projects WHERE projects.id = changes.project_id)
						AS project_key
			`,
		);
		return rows.map((row) => ({
			projectInstanceId: row.project_id,
			projectKey: row.project_key,
			changeId: row.id,
		}));
	}

	async renewSubscriptionChangeLease(
		projectId: string,
		changeId: string,
		workerId: string,
	): Promise<boolean> {
		const row = await executeOne(
			this.database,
			drizzleSql`
			UPDATE subscription_changes SET locked_at = now(), updated_at = now()
			WHERE project_id = ${projectId} AND id = ${changeId}::uuid
				AND status = 'processing' AND locked_by = ${workerId}
			RETURNING id
		`,
		);
		return row !== null;
	}

	async renewUsageInvoiceJobLease(
		projectId: string,
		jobKind: UsageInvoiceJob["jobKind"],
		jobId: string,
		workerId: string,
	): Promise<boolean> {
		const row = await executeOne(
			this.database,
			jobKind === "period"
				? drizzleSql`
			UPDATE usage_invoice_periods SET locked_at = now(), updated_at = now()
			WHERE project_id = ${projectId} AND id = ${jobId}::uuid
				AND status = 'processing' AND locked_by = ${workerId}
			RETURNING id
		`
				: drizzleSql`
			UPDATE usage_invoice_adjustments SET locked_at = now(), updated_at = now()
			WHERE project_id = ${projectId} AND id = ${jobId}::bigint
				AND status = 'processing' AND locked_by = ${workerId}
			RETURNING id
		`,
		);
		return row !== null;
	}

	/**
	 * Builds a claimed change after re-checking the lease. A lost lease returns null, which is not
	 * the same as a job that cannot be built: only the latter reaches the failure path.
	 */
	async loadClaimedSubscriptionChange(
		projectInstanceId: string,
		changeId: string,
		workerId: string,
	): Promise<SubscriptionChangeOperation | null> {
		return await this.transaction(async (tx) => {
			const owned = await executeOne<{ id: string }>(
				tx,
				drizzleSql`
					SELECT id
					FROM subscription_changes
					WHERE project_id = ${projectInstanceId} AND id = ${changeId}
						AND status = 'processing' AND locked_by = ${workerId}
				`,
			);
			if (owned === null) return null;
			return await buildChangeOperation(tx, changeId, true);
		});
	}

	async markSubscriptionChangeApplied(
		projectInstanceId: string,
		changeId: string,
		providerRequestId: string,
		workerId: string,
	): Promise<void> {
		await this.transaction(async (tx) => {
			const row = await executeOne(
				tx,
				drizzleSql`
					UPDATE subscription_changes changes
					SET status = 'applied', provider_request_id = ${providerRequestId}, applied_at = now(),
						last_error = NULL, locked_at = NULL, locked_by = NULL, updated_at = now()
					FROM subscriptions subscriptions
					WHERE changes.project_id = ${projectInstanceId} AND changes.id = ${changeId}
						AND changes.subscription_id = subscriptions.id
						AND changes.status = 'processing' AND changes.locked_by = ${workerId}
					RETURNING changes.id
				`,
			);
			if (row === null) throw new Error(`Subscription change ${changeId} was not owned by worker`);
			const redemption = await changeRedemption(tx, projectInstanceId, changeId);
			if (redemption !== null) {
				await applyPromotionRedemptionInTx(tx, projectInstanceId, {
					redemptionId: redemption.id,
					externalSubscriptionId: redemption.external_subscription_id,
				});
			}
			await executeRows(
				tx,
				drizzleSql`
					UPDATE catalog_migration_jobs
					SET status = 'applied', applied_at = now(), last_error = NULL,
						locked_at = NULL, locked_by = NULL, updated_at = now()
					WHERE project_id = ${projectInstanceId}
						AND subscription_change_id = ${changeId}
						AND status = 'waiting_provider'
				`,
			);
		});
	}

	async markSubscriptionChangeFailed(
		projectInstanceId: string,
		changeId: string,
		error: string,
		workerId: string,
	): Promise<void> {
		await this.transaction(async (tx) => {
			const row = await executeOne<{ status: "pending" | "failed" }>(
				tx,
				drizzleSql`
					UPDATE subscription_changes
					SET status = CASE WHEN attempts >= ${RECURRING_JOB_MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END,
						last_error = ${error},
						locked_at = NULL, locked_by = NULL, updated_at = now()
					WHERE project_id = ${projectInstanceId} AND id = ${changeId}
						AND status = 'processing' AND locked_by = ${workerId}
					RETURNING status
				`,
			);
			if (row === null) throw new Error(`Subscription change ${changeId} was not owned by worker`);
			if (row?.status === "failed") {
				const redemption = await changeRedemption(tx, projectInstanceId, changeId);
				if (redemption !== null) {
					await releasePromotionRedemptionInTx(tx, projectInstanceId, redemption.id);
				}
				await executeRows(
					tx,
					drizzleSql`
						UPDATE catalog_migration_jobs
						SET status = 'failed', last_error = ${error}, locked_at = NULL,
							locked_by = NULL, updated_at = now()
						WHERE project_id = ${projectInstanceId}
							AND subscription_change_id = ${changeId}
							AND status = 'waiting_provider'
					`,
				);
			}
		});
	}

	/**
	 * Puts a parked job back in the queue with a fresh attempt budget. `last_error` stays, so the
	 * reason it was parked remains visible until the job succeeds. A subscription change that carried
	 * a promotion redemption or came from a catalog migration is refused: parking released that
	 * redemption and failed that migration job, so applying the change again would skip the discount
	 * or leave the migration marked failed. A usage invoice job without a confirmed provider invoice
	 * is refused once Stripe's idempotency window has passed, because retrying could create a second
	 * invoice for the same usage.
	 */
	async retryRecurringJob(
		project: ProjectInstanceContext,
		jobKind: RecurringJobKind,
		jobId: string,
	): Promise<{ jobKind: RecurringJobKind; jobId: string; status: "pending" }> {
		const projectId = project.projectInstanceId;
		return await this.transaction(async (tx) => {
			const current = await executeOne<{
				status: string;
				external_invoice_id?: string | null;
				idempotency_window_expired?: boolean;
			}>(
				tx,
				jobKind === "subscription-change"
					? drizzleSql`
						SELECT status FROM subscription_changes
						WHERE project_id = ${projectId} AND id = ${jobId}::uuid
						FOR UPDATE
					`
					: jobKind === "usage-invoice-period"
						? drizzleSql`
							SELECT status, external_invoice_id,
								(external_invoice_id IS NULL AND
									COALESCE(invoice_attempted_at, LEAST(created_at, updated_at))
									<= clock_timestamp() - ${USAGE_INVOICE_IDEMPOTENCY_RETENTION_MS} * interval '1 millisecond') AS idempotency_window_expired
							FROM usage_invoice_periods
							WHERE project_id = ${projectId} AND id = ${jobId}::uuid
							FOR UPDATE
						`
						: drizzleSql`
							SELECT status, external_invoice_id,
								(external_invoice_id IS NULL AND
									COALESCE(invoice_attempted_at, LEAST(created_at, updated_at))
									<= clock_timestamp() - ${USAGE_INVOICE_IDEMPOTENCY_RETENTION_MS} * interval '1 millisecond') AS idempotency_window_expired
							FROM usage_invoice_adjustments
							WHERE project_id = ${projectId} AND id = ${jobId}::bigint
							FOR UPDATE
						`,
			);
			if (current === null) {
				throw new NotFoundBillingError(
					`Recurring billing job ${jobKind} ${jobId} was not found`,
					"RECURRING_JOB_NOT_FOUND",
				);
			}
			if (current.status !== "failed") {
				throw new PersistenceConflictError(
					`Recurring billing job ${jobKind} ${jobId} is ${current.status}; only failed jobs can be retried`,
					"RECURRING_JOB_NOT_FAILED",
				);
			}
			if (jobKind !== "subscription-change" && current.idempotency_window_expired === true) {
				throw new PersistenceConflictError(
					`Usage invoice job ${jobKind} ${jobId} has no confirmed invoice and Stripe has expired its idempotency window; reconcile it in Stripe before retrying`,
				);
			}
			if (jobKind === "subscription-change") {
				const sideEffects = await executeOne(
					tx,
					drizzleSql`
						SELECT 1 AS found
						WHERE EXISTS (
							SELECT 1 FROM promotion_redemptions
							WHERE project_id = ${projectId} AND subscription_change_id = ${jobId}::uuid
						) OR EXISTS (
							SELECT 1 FROM catalog_migration_jobs
							WHERE project_id = ${projectId} AND subscription_change_id = ${jobId}::uuid
						)
					`,
				);
				if (sideEffects !== null) {
					throw new PersistenceConflictError(
						`Subscription change ${jobId} carried a promotion or a catalog migration that its failure ended; request the change again instead`,
						"SUBSCRIPTION_CHANGE_NOT_RETRYABLE",
					);
				}
				// At most one change per subscription may wait or run; a newer one takes the place.
				const newer = await executeOne(
					tx,
					drizzleSql`
						SELECT 1 AS found
						FROM subscription_changes parked
						JOIN subscription_changes other
							ON other.project_id = parked.project_id
							AND other.subscription_id = parked.subscription_id
							AND other.id <> parked.id
							AND other.status IN ('pending', 'processing')
						WHERE parked.project_id = ${projectId} AND parked.id = ${jobId}::uuid
						LIMIT 1
					`,
				);
				if (newer !== null) {
					throw new PersistenceConflictError(
						`Subscription change ${jobId} cannot be retried while a newer change for its subscription is pending`,
						"SUBSCRIPTION_CHANGE_NOT_RETRYABLE",
					);
				}
			}
			await executeRows(
				tx,
				jobKind === "subscription-change"
					? drizzleSql`
						UPDATE subscription_changes
						SET status = 'pending', attempts = 0, locked_at = NULL, locked_by = NULL,
							updated_at = now()
						WHERE project_id = ${projectId} AND id = ${jobId}::uuid
					`
					: jobKind === "usage-invoice-period"
						? drizzleSql`
							UPDATE usage_invoice_periods
							SET status = 'pending', attempts = 0, locked_at = NULL, locked_by = NULL,
								updated_at = now()
							WHERE project_id = ${projectId} AND id = ${jobId}::uuid
						`
						: drizzleSql`
							UPDATE usage_invoice_adjustments
							SET status = 'pending', attempts = 0, locked_at = NULL, locked_by = NULL,
								updated_at = now()
							WHERE project_id = ${projectId} AND id = ${jobId}::bigint
						`,
			);
			return { jobKind, jobId, status: "pending" };
		});
	}

	/**
	 * Ends a claimed change that can no longer be applied, because its subscription is gone or a
	 * cancellation superseded it. Unlike a failure this is terminal on the first attempt: the
	 * redemption is released and a waiting catalog migration job fails exactly as it would after
	 * the last retry, because no later attempt can succeed.
	 */
	async markSubscriptionChangeCancelled(
		projectInstanceId: string,
		changeId: string,
		reason: string,
		workerId: string,
	): Promise<void> {
		await this.transaction(async (tx) => {
			const row = await executeOne(
				tx,
				drizzleSql`
					UPDATE subscription_changes
					SET status = 'cancelled', last_error = ${reason},
						locked_at = NULL, locked_by = NULL, updated_at = now()
					WHERE project_id = ${projectInstanceId} AND id = ${changeId}
						AND status = 'processing' AND locked_by = ${workerId}
					RETURNING id
				`,
			);
			if (row === null) throw new Error(`Subscription change ${changeId} was not owned by worker`);
			const redemption = await changeRedemption(tx, projectInstanceId, changeId);
			if (redemption !== null) {
				await releasePromotionRedemptionInTx(tx, projectInstanceId, redemption.id);
			}
			await executeRows(
				tx,
				drizzleSql`
					UPDATE catalog_migration_jobs
					SET status = 'failed', last_error = ${reason}, locked_at = NULL,
						locked_by = NULL, updated_at = now()
					WHERE project_id = ${projectInstanceId}
						AND subscription_change_id = ${changeId}
						AND status = 'waiting_provider'
				`,
			);
		});
	}

	/**
	 * Materializes due periods one transaction at a time and claims the queued work as ids. A
	 * candidate that cannot be priced is skipped, so the claim and the other candidates still run.
	 * A period with an active reservation on any of its windows is not due yet: the reservation was
	 * taken while the window was open and either confirms into it or expires within its TTL, so
	 * waiting invoices the final usage instead of an adjustment.
	 */
	async materializeAndClaimUsageInvoicePeriods(
		workerId: string,
		limit: number,
		options: UsageInvoiceClaimOptions = {},
	): Promise<{ materialized: number; jobs: ClaimedUsageInvoiceJob[] }> {
		const candidates = await executeRows<UsageInvoicePeriodCandidateRow>(
			this.database,
			drizzleSql`
				SELECT
					uw.project_id, uw.customer_id, uw.subscription_id, s.provider, s.provider_account_id,
					uw.anchor_plan_item_id AS plan_item_id,
					pc.id AS price_component_id, uw.window_start_at::text AS period_start_at,
					uw.window_end_at::text AS period_end_at, sum(uw.usage)::text AS usage_quantity,
					pi.quantity::text AS included_quantity, pc.billing_units::text AS billing_units,
					pc.unit_amount_minor, pc.currency, pc.pricing_model
				FROM usage_windows uw
				JOIN subscriptions s ON s.project_id = uw.project_id AND s.id = uw.subscription_id
				JOIN plan_items pi
					ON pi.project_id = uw.project_id AND pi.id = uw.anchor_plan_item_id
				JOIN price_components pc
					ON pc.project_id = pi.project_id AND pc.plan_item_id = pi.id
					AND pc.component_kind = 'metered_overage'
				WHERE uw.window_end_at <= now()
					AND uw.subscription_id IS NOT NULL
					AND pi.overage_policy = 'allowed'
					AND NOT EXISTS (
						SELECT 1 FROM usage_invoice_periods period
						WHERE period.segment=0 AND period.project_id = uw.project_id
							AND period.subscription_id = uw.subscription_id
							AND period.plan_item_id = uw.anchor_plan_item_id
							AND period.period_start_at = uw.window_start_at
							AND period.period_end_at = uw.window_end_at
					)
				GROUP BY uw.project_id, uw.customer_id, uw.subscription_id, s.provider,
					s.provider_account_id, uw.anchor_plan_item_id, pc.id, uw.window_start_at,
					uw.window_end_at, pi.quantity, pc.billing_units, pc.unit_amount_minor, pc.currency,
					pc.pricing_model
				HAVING NOT bool_or(EXISTS (
					SELECT 1 FROM reservations reservation
					WHERE reservation.project_id = uw.project_id
						AND reservation.usage_window_id = uw.id
						AND reservation.status = 'active'
						AND reservation.expires_at > now()
				))
				ORDER BY uw.window_end_at
				LIMIT ${limit}
			`,
		);
		let materialized = 0;
		for (const candidate of candidates) {
			try {
				const inserted = await this.transaction((tx) => materializeUsagePeriod(tx, candidate));
				if (inserted) materialized += 1;
			} catch (error) {
				options.onMaterializationError?.(error, {
					projectInstanceId: candidate.project_id,
					subscriptionId: candidate.subscription_id,
				});
			}
		}
		// Both claim statements share one transaction, so a failing adjustment claim cannot strand
		// the periods it leased moments earlier.
		return await this.transaction(async (tx) => {
			const claimed = await executeRows<{ id: string; project_id: string; project_key: string }>(
				tx,
				drizzleSql`
					WITH due AS (
						SELECT id FROM usage_invoice_periods
						WHERE (status = 'pending' AND ${recurringRetryDue("usage_invoice_periods")})
							OR (status = 'processing' AND locked_at < now() - interval '5 minutes')
						ORDER BY period_end_at, created_at
						LIMIT ${limit}
						FOR UPDATE SKIP LOCKED
					)
					UPDATE usage_invoice_periods periods
					SET status = 'processing', locked_at = now(), locked_by = ${workerId},
						attempts = attempts + 1,
						invoice_attempted_at = COALESCE(
							periods.invoice_attempted_at,
							-- An upgraded job may already have reached Stripe before a long outage.
							-- Retry counters can be reset and heartbeats move updated_at forward.
							CASE WHEN periods.status = 'processing' OR periods.attempts > 0 OR periods.last_error IS NOT NULL
								THEN LEAST(periods.created_at, periods.updated_at) ELSE now() END
						),
						updated_at = now()
					FROM due WHERE periods.id = due.id
					RETURNING periods.id, periods.project_id,
						(SELECT projects.key FROM projects projects WHERE projects.id = periods.project_id)
							AS project_key
				`,
			);
			const jobs: ClaimedUsageInvoiceJob[] = claimed.map((row) => ({
				projectInstanceId: row.project_id,
				projectKey: row.project_key,
				jobKind: "period",
				jobId: row.id,
				periodId: row.id,
			}));
			const adjustmentClaims = await executeRows<{
				id: string | number | bigint;
				project_id: string;
				project_key: string;
				closed_period_id: string;
			}>(
				tx,
				drizzleSql`
					WITH due AS (
						SELECT adjustment.id
						FROM usage_invoice_adjustments adjustment
						JOIN usage_invoice_periods period
							ON period.project_id = adjustment.project_id
							AND period.id = adjustment.closed_period_id
						WHERE (
							(adjustment.status = 'pending' AND ${recurringRetryDue("adjustment")})
							OR (
								adjustment.status = 'processing'
								AND adjustment.locked_at < now() - interval '5 minutes'
							)
						)
							AND period.status IN ('invoiced', 'credited')
						ORDER BY adjustment.created_at, adjustment.id
						LIMIT ${limit}
						FOR UPDATE OF adjustment SKIP LOCKED
					)
					UPDATE usage_invoice_adjustments adjustment
					SET status = 'processing', locked_at = now(), locked_by = ${workerId},
						attempts = attempts + 1,
						invoice_attempted_at = COALESCE(
							adjustment.invoice_attempted_at,
							-- An upgraded job may already have reached Stripe before a long outage.
							-- Retry counters can be reset and heartbeats move updated_at forward.
							CASE WHEN adjustment.status = 'processing' OR adjustment.attempts > 0 OR adjustment.last_error IS NOT NULL
								THEN LEAST(adjustment.created_at, adjustment.updated_at) ELSE now() END
						),
						updated_at = now()
					FROM due WHERE adjustment.id = due.id
					RETURNING adjustment.id, adjustment.project_id, adjustment.closed_period_id,
						(SELECT projects.key FROM projects projects WHERE projects.id = adjustment.project_id)
							AS project_key
				`,
			);
			for (const row of adjustmentClaims) {
				jobs.push({
					projectInstanceId: row.project_id,
					projectKey: row.project_key,
					jobKind: "adjustment",
					jobId: String(row.id),
					periodId: row.closed_period_id,
				});
			}
			return { materialized, jobs };
		});
	}

	/**
	 * Builds a claimed usage invoice job after re-checking the lease. A lost lease returns null and
	 * is skipped; only a job that cannot be built reaches the failure path.
	 */
	async loadClaimedUsageInvoiceJob(
		projectInstanceId: string,
		jobKind: UsageInvoiceJob["jobKind"],
		jobId: string,
		workerId: string,
	): Promise<UsageInvoiceJob | null> {
		return await this.transaction(async (tx) => {
			const owned = await executeOne<{ id: string | number | bigint }>(
				tx,
				jobKind === "period"
					? drizzleSql`
						SELECT id FROM usage_invoice_periods
						WHERE project_id = ${projectInstanceId} AND id = ${jobId}::uuid
							AND status = 'processing' AND locked_by = ${workerId}
					`
					: drizzleSql`
						SELECT id FROM usage_invoice_adjustments
						WHERE project_id = ${projectInstanceId} AND id = ${jobId}::bigint
							AND status = 'processing' AND locked_by = ${workerId}
					`,
			);
			if (owned === null) return null;
			return jobKind === "period"
				? await usageInvoicePeriodJob(tx, jobId)
				: await usageInvoiceAdjustmentJob(tx, jobId);
		});
	}

	/**
	 * Persists the invoice id right after the provider creates it, fenced by the worker's lease.
	 * A lost lease or an already different confirmed invoice leaves the row untouched and throws,
	 * so the provider workflow stops before adding lines, finalizing or paying.
	 */
	async checkpointUsageInvoice(
		projectInstanceId: string,
		jobKind: UsageInvoiceJob["jobKind"],
		jobId: string,
		externalInvoiceId: string,
		workerId: string,
	): Promise<void> {
		if (externalInvoiceId.trim() === "") throw new Error("Invalid usage invoice checkpoint");
		const row = await executeOne(
			this.database,
			jobKind === "period"
				? drizzleSql`
					UPDATE usage_invoice_periods
					SET external_invoice_id = ${externalInvoiceId}, updated_at = now()
					WHERE project_id = ${projectInstanceId} AND id = ${jobId}::uuid
						AND status = 'processing' AND locked_by = ${workerId}
						AND (external_invoice_id IS NULL OR external_invoice_id = ${externalInvoiceId})
					RETURNING id
				`
				: drizzleSql`
					UPDATE usage_invoice_adjustments
					SET external_invoice_id = ${externalInvoiceId}, updated_at = now()
					WHERE project_id = ${projectInstanceId} AND id = ${jobId}::bigint
						AND status = 'processing' AND locked_by = ${workerId}
						AND (external_invoice_id IS NULL OR external_invoice_id = ${externalInvoiceId})
					RETURNING id
				`,
		);
		if (row === null) {
			throw new Error("Usage invoice checkpoint lost ownership or changed identity");
		}
	}

	async markUsageInvoiceSucceeded(
		projectInstanceId: string,
		jobKind: UsageInvoiceJob["jobKind"],
		jobId: string,
		externalInvoiceId: string,
		workerId: string,
	): Promise<void> {
		const row = await executeOne(
			this.database,
			jobKind === "period"
				? drizzleSql`
					UPDATE usage_invoice_periods
					SET status = 'invoiced', external_invoice_id = ${externalInvoiceId}, invoiced_at = now(),
						last_error = NULL, locked_at = NULL, locked_by = NULL, updated_at = now()
					WHERE project_id = ${projectInstanceId} AND id = ${jobId}::uuid
						AND status = 'processing' AND locked_by = ${workerId}
						AND (external_invoice_id IS NULL OR external_invoice_id = ${externalInvoiceId})
					RETURNING id
				`
				: drizzleSql`
					UPDATE usage_invoice_adjustments
					SET status = 'invoiced', external_invoice_id = ${externalInvoiceId}, invoiced_at = now(),
						last_error = NULL, locked_at = NULL, locked_by = NULL, updated_at = now()
					WHERE project_id = ${projectInstanceId} AND id = ${jobId}::bigint
						AND status = 'processing' AND locked_by = ${workerId}
						AND (external_invoice_id IS NULL OR external_invoice_id = ${externalInvoiceId})
					RETURNING id
				`,
		);
		if (row === null) throw new Error(`Usage invoice ${jobKind} ${jobId} was not owned by worker`);
	}

	async markUsageInvoiceFailed(
		projectInstanceId: string,
		jobKind: UsageInvoiceJob["jobKind"],
		jobId: string,
		error: string,
		workerId: string,
	): Promise<void> {
		const row = await executeOne(
			this.database,
			jobKind === "period"
				? drizzleSql`
					UPDATE usage_invoice_periods
					SET status = CASE WHEN attempts >= ${RECURRING_JOB_MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END,
						last_error = ${error},
						locked_at = NULL, locked_by = NULL, updated_at = now()
					WHERE project_id = ${projectInstanceId} AND id = ${jobId}::uuid
						AND status = 'processing' AND locked_by = ${workerId}
					RETURNING id
				`
				: drizzleSql`
					UPDATE usage_invoice_adjustments
					SET status = CASE WHEN attempts >= ${RECURRING_JOB_MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END,
						last_error = ${error},
						locked_at = NULL, locked_by = NULL, updated_at = now()
					WHERE project_id = ${projectInstanceId} AND id = ${jobId}::bigint
						AND status = 'processing' AND locked_by = ${workerId}
					RETURNING id
				`,
		);
		if (row === null) throw new Error(`Usage invoice ${jobKind} ${jobId} was not owned by worker`);
	}
}

async function scheduleControlsSubscription(
	executor: QueryExecutor,
	projectId: string,
	subscriptionId: string,
) {
	return Boolean(
		await executeOne(
			executor,
			drizzleSql`
 SELECT 1 FROM subscriptions sub JOIN customers c ON c.project_id=sub.project_id AND c.id=sub.customer_id
 JOIN subscription_schedule_steps st ON st.project_id=c.project_id AND st.billing_account_id=c.billing_account_id AND (st.external_subscription_id=sub.external_subscription_id OR (st.external_subscription_id IS NULL AND st.provider_schedule_id=sub.provider_schedule_id))
 WHERE sub.project_id=${projectId} AND sub.id=${subscriptionId} AND sub.provider='stripe' AND st.status NOT IN ('completed','released','cancelled') AND NOT EXISTS(SELECT 1 FROM subscription_schedule_steps n WHERE n.project_id=st.project_id AND n.schedule_id=st.schedule_id AND n.id>st.id) LIMIT 1`,
		),
	);
}
interface CatalogMigrationJobContext {
	id: string | number | bigint;
	project_id: string;
	customer_id: string;
	subscription_id: string;
	provider: BillingProvider;
	provider_account_id: string | null;
	subscription_status: string;
	current_plan_version_id: string | number | bigint;
	from_plan_version_id: string | number | bigint;
	to_plan_version_id: string | number | bigint;
	from_tier_rank: number;
	to_tier_rank: number;
	current_period_end: Date | string | null;
	effective_mode: "immediate" | "period_end";
	upgrade_proration_behavior: "always_invoice" | "create_prorations" | "none";
	downgrade_proration_behavior: "always_invoice" | "create_prorations" | "none";
}

async function stageCatalogMigrationChanges(
	executor: QueryExecutor,
	workerId: string,
	limit: number,
): Promise<void> {
	const claimed = await executeRows<{ id: string | number | bigint }>(
		executor,
		drizzleSql`
			WITH due AS (
				SELECT job.id
				FROM catalog_migration_jobs job
				JOIN subscriptions subscription
					ON subscription.project_id = job.project_id
					AND subscription.id = job.subscription_id
				WHERE (
					job.status = 'pending'
					AND job.next_attempt_at <= now()
					AND (
						job.effective_mode = 'immediate'
						OR subscription.current_period_end IS NULL
						OR subscription.current_period_end <= now()
					)
				) OR (
					job.status = 'processing'
					AND job.locked_at < now() - interval '5 minutes'
				)
				ORDER BY job.subscription_id, job.created_at, job.id
				LIMIT ${limit}
				FOR UPDATE OF job SKIP LOCKED
			)
			UPDATE catalog_migration_jobs job
			SET status = 'processing', attempts = attempts + 1, locked_at = now(),
				locked_by = ${workerId}, last_error = NULL, updated_at = now()
			FROM due
			WHERE job.id = due.id
			RETURNING job.id
		`,
	);

	for (const claimedJob of claimed) {
		const job = await executeOne<CatalogMigrationJobContext>(
			executor,
			drizzleSql`
				SELECT job.id, job.project_id, subscription.customer_id, job.subscription_id,
					subscription.provider, subscription.provider_account_id,
					subscription.status AS subscription_status,
					subscription.plan_version_id AS current_plan_version_id,
					draft.from_plan_version_id, draft.to_plan_version_id,
					current_version.tier_rank AS from_tier_rank,
					target_version.tier_rank AS to_tier_rank,
					subscription.current_period_end, job.effective_mode,
					target_version.upgrade_proration_behavior,
					target_version.downgrade_proration_behavior
				FROM catalog_migration_jobs job
				JOIN catalog_migration_drafts draft
					ON draft.project_id = job.project_id AND draft.id = job.draft_id
				JOIN subscriptions subscription
					ON subscription.project_id = job.project_id AND subscription.id = job.subscription_id
				JOIN plan_versions current_version
					ON current_version.project_id = subscription.project_id
					AND current_version.id = subscription.plan_version_id
				JOIN plan_versions target_version
					ON target_version.project_id = draft.project_id
					AND target_version.id = draft.to_plan_version_id
				WHERE job.id = ${String(claimedJob.id)}::bigint
					AND job.status = 'processing' AND job.locked_by = ${workerId}
				FOR UPDATE OF subscription
			`,
		);
		if (job === null) continue;
		const jobId = String(job.id);
		if (await scheduleControlsSubscription(executor, job.project_id, job.subscription_id)) {
			await finishCatalogMigrationJob(
				executor,
				jobId,
				workerId,
				"skipped",
				"Subscription is controlled by a schedule",
			);
			continue;
		}
		const currentPlanVersionId = String(job.current_plan_version_id);
		const fromPlanVersionId = String(job.from_plan_version_id);
		const toPlanVersionId = String(job.to_plan_version_id);
		if (currentPlanVersionId === toPlanVersionId) {
			await finishCatalogMigrationJob(executor, jobId, workerId, "applied", null);
			continue;
		}
		if (currentPlanVersionId !== fromPlanVersionId) {
			await finishCatalogMigrationJob(
				executor,
				jobId,
				workerId,
				"skipped",
				"Subscription no longer uses the previewed source plan version",
			);
			continue;
		}
		if (job.effective_mode === "period_end" && job.current_period_end === null) {
			await finishCatalogMigrationJob(
				executor,
				jobId,
				workerId,
				"failed",
				"Period-end migration requires a current subscription period end",
			);
			continue;
		}
		if (job.provider !== "stripe") {
			await finishCatalogMigrationJob(
				executor,
				jobId,
				workerId,
				"skipped",
				`Provider action required: ${job.provider} subscriptions cannot be silently migrated`,
			);
			continue;
		}
		if (
			!["active", "grace_period", "billing_retry", "cancelled"].includes(job.subscription_status)
		) {
			await finishCatalogMigrationJob(
				executor,
				jobId,
				workerId,
				"skipped",
				`Subscription status ${job.subscription_status} is not migratable`,
			);
			continue;
		}

		const scopeConflicts = await meterLimitScopeConflicts(executor, {
			projectId: String(job.project_id),
			customer: { customerId: String(job.customer_id) },
			planVersionId: toPlanVersionId,
			excludeSubscriptionId: String(job.subscription_id),
		});
		if (scopeConflicts.length > 0) {
			await finishCatalogMigrationJob(
				executor,
				jobId,
				workerId,
				"failed",
				`Target plan's meter limits on ${scopeConflicts.join(", ")} declare a different scope than the account's other subscriptions`,
			);
			continue;
		}

		const recurring = await executeOne<{ total: string; published: string }>(
			executor,
			drizzleSql`
				SELECT count(*)::text AS total, count(binding.id)::text AS published
				FROM price_components price
				LEFT JOIN provider_price_bindings binding
					ON binding.project_id = price.project_id
					AND binding.price_component_id = price.id
					AND binding.provider = 'stripe' AND binding.channel = 'web'
					AND binding.status = 'published'
				WHERE price.project_id = ${job.project_id}
					AND price.plan_version_id = ${toPlanVersionId}::bigint
					AND price.component_kind IN ('base', 'licensed')
			`,
		);
		if (
			recurring === null ||
			Number(recurring.total) === 0 ||
			Number(recurring.published) !== Number(recurring.total)
		) {
			await finishCatalogMigrationJob(
				executor,
				jobId,
				workerId,
				"failed",
				"Target plan does not have a complete published Stripe recurring-price mapping",
			);
			continue;
		}

		const currentQuantities = await executeRows<{ feature_key: string; quantity: number }>(
			executor,
			drizzleSql`
				SELECT feature.key AS feature_key, item.quantity
				FROM subscription_items item
				JOIN price_components price
					ON price.project_id = item.project_id AND price.id = item.price_component_id
				JOIN plan_items plan_item
					ON plan_item.project_id = price.project_id AND plan_item.id = price.plan_item_id
				JOIN features feature
					ON feature.project_id = plan_item.project_id AND feature.id = plan_item.feature_id
				WHERE item.project_id = ${job.project_id}
					AND item.subscription_id = ${job.subscription_id}
					AND item.active = true AND price.component_kind = 'licensed'
			`,
		);
		const currentByFeature = new Map(
			currentQuantities.map((quantity) => [quantity.feature_key, quantity.quantity]),
		);
		const targetLicensed = await executeRows<{
			feature_key: string;
			minimum_quantity: number;
			maximum_quantity: number | null;
		}>(
			executor,
			drizzleSql`
				SELECT feature.key AS feature_key, price.minimum_quantity, price.maximum_quantity
				FROM price_components price
				JOIN plan_items plan_item
					ON plan_item.project_id = price.project_id AND plan_item.id = price.plan_item_id
				JOIN features feature
					ON feature.project_id = plan_item.project_id AND feature.id = plan_item.feature_id
				WHERE price.project_id = ${job.project_id}
					AND price.plan_version_id = ${toPlanVersionId}::bigint
					AND price.component_kind = 'licensed'
				ORDER BY feature.key
			`,
		);
		const quantities: Record<string, number> = {};
		let invalidQuantity: string | null = null;
		for (const target of targetLicensed) {
			const quantity = currentByFeature.get(target.feature_key) ?? target.minimum_quantity;
			if (
				!Number.isSafeInteger(quantity) ||
				quantity < target.minimum_quantity ||
				(target.maximum_quantity !== null && quantity > target.maximum_quantity)
			) {
				invalidQuantity = target.feature_key;
				break;
			}
			quantities[target.feature_key] = quantity;
		}
		if (invalidQuantity !== null) {
			await finishCatalogMigrationJob(
				executor,
				jobId,
				workerId,
				"failed",
				`Current quantity is outside the target range for ${invalidQuantity}`,
			);
			continue;
		}

		const changeKind = classifySubscriptionChange({
			fromPlanVersionId,
			toPlanVersionId,
			fromTierRank: job.from_tier_rank,
			toTierRank: job.to_tier_rank,
			quantitiesChanged: true,
		});
		const prorationBehavior =
			job.effective_mode === "period_end"
				? "none"
				: stripeProrationForChange({
						kind: changeKind,
						upgrade: job.upgrade_proration_behavior,
						downgrade: job.downgrade_proration_behavior,
					});
		const idempotencyKey = `catalog-migration:${jobId}`;
		const requestHash = sha256Hex(
			stableJson({
				catalogMigrationJobId: jobId,
				fromPlanVersionId,
				toPlanVersionId,
				quantities,
				effectiveMode: job.effective_mode,
				prorationBehavior,
			}),
		);
		await executeRows(
			executor,
			drizzleSql`
				INSERT INTO subscription_changes (
					project_id, customer_id, subscription_id, provider, provider_account_id,
					from_plan_version_id, to_plan_version_id, requested_quantities, change_kind,
					effective_mode, effective_at, proration_behavior, idempotency_key, request_hash
				) VALUES (
					${job.project_id}, ${job.customer_id}, ${job.subscription_id},
					${job.provider}, ${job.provider_account_id},
					${fromPlanVersionId}::bigint, ${toPlanVersionId}::bigint, ${jsonb(quantities)},
					${changeKind}, ${job.effective_mode}, now(), ${prorationBehavior},
					${idempotencyKey}, ${requestHash}
				)
				ON CONFLICT DO NOTHING
			`,
		);
		const change = await executeOne<{
			id: string;
			status: "pending" | "processing" | "applied" | "failed" | "cancelled";
			request_hash: string;
			last_error: string | null;
		}>(
			executor,
			drizzleSql`
				SELECT id, status, request_hash, last_error
				FROM subscription_changes
				WHERE project_id = ${job.project_id} AND customer_id = ${job.customer_id}
					AND idempotency_key = ${idempotencyKey}
			`,
		);
		if (change === null) {
			await executeRows(
				executor,
				drizzleSql`
					UPDATE catalog_migration_jobs
					SET status = 'pending', next_attempt_at = now() + interval '1 minute',
						locked_at = NULL, locked_by = NULL,
						last_error = 'Another subscription change is pending', updated_at = now()
					WHERE id = ${jobId}::bigint AND status = 'processing' AND locked_by = ${workerId}
				`,
			);
			continue;
		}
		if (change.request_hash !== requestHash) {
			await finishCatalogMigrationJob(
				executor,
				jobId,
				workerId,
				"failed",
				"Catalog migration idempotency identity has conflicting intent",
			);
			continue;
		}
		if (change.status === "applied") {
			await finishCatalogMigrationJob(executor, jobId, workerId, "applied", null);
			continue;
		}
		if (change.status === "failed" || change.status === "cancelled") {
			await finishCatalogMigrationJob(
				executor,
				jobId,
				workerId,
				"failed",
				change.last_error ?? `Subscription change is ${change.status}`,
			);
			continue;
		}
		await executeRows(
			executor,
			drizzleSql`
				UPDATE catalog_migration_jobs
				SET status = 'waiting_provider', subscription_change_id = ${change.id},
					last_error = NULL, locked_at = NULL, locked_by = NULL, updated_at = now()
				WHERE id = ${jobId}::bigint AND status = 'processing' AND locked_by = ${workerId}
			`,
		);
	}
}

async function finishCatalogMigrationJob(
	executor: QueryExecutor,
	jobId: string,
	workerId: string,
	status: "applied" | "failed" | "skipped",
	error: string | null,
): Promise<void> {
	await executeRows(
		executor,
		drizzleSql`
			UPDATE catalog_migration_jobs
			SET status = ${status}, applied_at = ${status === "applied" ? drizzleSql`now()` : null},
				last_error = ${error}, locked_at = NULL, locked_by = NULL, updated_at = now()
			WHERE id = ${jobId}::bigint AND status = 'processing' AND locked_by = ${workerId}
		`,
	);
}

async function changeContext(
	executor: QueryExecutor,
	projectId: string,
	input: SubscriptionChangeInput,
): Promise<ChangeContextRow> {
	const row = await executeOne<ChangeContextRow>(
		executor,
		drizzleSql`
			SELECT
				project.key AS project_key, project.id AS project_id, customer.id AS customer_id,
				subscription.id AS subscription_id,
				subscription.provider, subscription.provider_account_id,
				subscription.external_subscription_id,
				current_version.id AS from_plan_version_id,
				current_version.tier_rank AS from_tier_rank,
				current_version.plan_kind AS from_plan_kind,
				target_version.id AS to_plan_version_id,
				target_version.tier_rank AS to_tier_rank,
				target_version.plan_kind AS to_plan_kind,
				subscription.current_period_end,
				subscription.status AS subscription_status,
				subscription.updated_at AS subscription_updated_at,
				now() AS database_now,
				target_version.upgrade_proration_behavior,
				target_version.downgrade_proration_behavior
			FROM projects project
			JOIN customers customer ON customer.project_id = project.id
			JOIN subscriptions subscription
				ON subscription.project_id = customer.project_id AND subscription.customer_id = customer.id
			JOIN plan_versions current_version
				ON current_version.project_id = subscription.project_id
				AND current_version.id = subscription.plan_version_id
			JOIN plans target ON target.project_id = project.id AND target.key = ${input.targetPlanKey}
			JOIN plan_versions target_version
				ON target_version.project_id = target.project_id
				AND target_version.id = target.active_version_id
			WHERE project.id = ${projectId}
				AND customer.billing_account_id = ${input.billingAccountId}
				AND subscription.external_subscription_id = ${input.externalSubscriptionId}
				AND subscription.provider = 'stripe'
				AND subscription.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
				AND (
					subscription.status <> 'cancelled'
					OR COALESCE(subscription.expires_at, subscription.current_period_end) > now()
				)
				AND target.active = true AND target_version.status = 'published'
			LIMIT 1
			FOR UPDATE OF subscription
		`,
	);
	if (row === null) {
		throw new NotFoundBillingError(
			"Stripe subscription or target plan was not found",
			"SUBSCRIPTION_CHANGE_TARGET_NOT_FOUND",
		);
	}
	if (await scheduleControlsSubscription(executor, projectId, row.subscription_id))
		throw new PersistenceConflictError(
			"Release the subscription schedule first",
			"COMMERCIAL_EXECUTION_CONFLICT",
		);
	// Both exist: a base plan and an add-on are different subscriptions, not versions of one.
	if (row.from_plan_kind !== row.to_plan_kind) {
		throw new PersistenceConflictError(
			`Plan ${input.targetPlanKey} is ${planKindName(row.to_plan_kind)}; a subscription to ${planKindName(row.from_plan_kind)} cannot change to it`,
			"SUBSCRIPTION_CHANGE_PLAN_KIND_MISMATCH",
		);
	}
	return row;
}

function planKindName(kind: "base" | "addon"): string {
	return kind === "base" ? "a base plan" : "an add-on";
}

/**
 * The local state a cancellation acts on. Every ended status is returned rather than filtered out,
 * so the caller can answer "this subscription can no longer be cancelled" instead of "not found".
 */
async function subscriptionCancellationContext(
	executor: QueryExecutor,
	projectId: string,
	input: { billingAccountId: string; externalSubscriptionId: string },
): Promise<SubscriptionCancellationContext> {
	const row = await executeOne<{
		subscription_id: string;
		customer_id: string;
		external_subscription_id: string;
		status: SubscriptionStatus;
		plan_kind: "base" | "addon" | null;
		plan_version_id: string | number | bigint | null;
		cancel_at_period_end: boolean;
		current_period_end: Date | string | null;
		subscription_updated_at: Date | string;
	}>(
		executor,
		drizzleSql`
			SELECT
				subscription.id AS subscription_id, customer.id AS customer_id,
				subscription.external_subscription_id, subscription.status,
				version.plan_kind, subscription.plan_version_id,
				subscription.cancel_at_period_end, subscription.current_period_end,
				subscription.updated_at AS subscription_updated_at
			FROM projects project
			JOIN customers customer ON customer.project_id = project.id
			JOIN subscriptions subscription
				ON subscription.project_id = customer.project_id AND subscription.customer_id = customer.id
			LEFT JOIN plan_versions version
				ON version.project_id = subscription.project_id
				AND version.id = subscription.plan_version_id
			WHERE project.id = ${projectId}
				AND customer.billing_account_id = ${input.billingAccountId}
				AND subscription.external_subscription_id = ${input.externalSubscriptionId}
				AND subscription.provider = 'stripe'
			LIMIT 1
			FOR UPDATE OF subscription
		`,
	);
	if (row === null) {
		throw new NotFoundBillingError(
			"Stripe subscription was not found",
			"SUBSCRIPTION_CHANGE_TARGET_NOT_FOUND",
		);
	}
	if (await scheduleControlsSubscription(executor, projectId, row.subscription_id))
		throw new PersistenceConflictError(
			"Release the subscription schedule first",
			"COMMERCIAL_EXECUTION_CONFLICT",
		);
	const pending = await executeOne<{ id: string; status: "pending" | "processing" }>(
		executor,
		drizzleSql`
			SELECT id, status
			FROM subscription_changes
			WHERE project_id = ${projectId} AND subscription_id = ${row.subscription_id}
				AND status IN ('pending', 'processing')
			ORDER BY CASE status WHEN 'processing' THEN 0 ELSE 1 END, created_at
			LIMIT 1
		`,
	);
	const addOns = await executeRows<{ external_subscription_id: string }>(
		executor,
		drizzleSql`
			SELECT addon.external_subscription_id
			FROM subscriptions addon
			JOIN plan_versions version
				ON version.project_id = addon.project_id AND version.id = addon.plan_version_id
			WHERE addon.project_id = ${projectId} AND addon.customer_id = ${row.customer_id}
				AND addon.id <> ${row.subscription_id}
				AND version.plan_kind = 'addon'
				AND addon.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
				AND (
					addon.status <> 'cancelled'
					OR COALESCE(addon.expires_at, addon.current_period_end) > now()
				)
			ORDER BY addon.external_subscription_id
		`,
	);
	const settlement = await executeOne<{ settles_at: Date | string | null }>(
		executor,
		drizzleSql`
			SELECT max(usage_window.window_end_at) AS settles_at
			FROM usage_windows usage_window
			JOIN plan_items plan_item
				ON plan_item.project_id = usage_window.project_id
				AND plan_item.id = usage_window.anchor_plan_item_id
			WHERE usage_window.project_id = ${projectId}
				AND usage_window.subscription_id = ${row.subscription_id}
				AND plan_item.overage_policy = 'allowed'
				AND usage_window.window_end_at > now()
		`,
	);
	const currentPeriodEnd =
		row.current_period_end === null ? null : new Date(row.current_period_end).toISOString();
	return {
		customerId: row.customer_id,
		externalSubscriptionId: row.external_subscription_id,
		status: row.status,
		planKind: row.plan_kind ?? "base",
		planVersionId: row.plan_version_id === null ? null : String(row.plan_version_id),
		cancelAtPeriodEnd: row.cancel_at_period_end,
		currentPeriodEnd,
		pendingChange: pending,
		activeAddOnSubscriptionIds: addOns.map((addOn) => addOn.external_subscription_id),
		postpaidUsageSettlesAt:
			settlement?.settles_at == null ? null : new Date(settlement.settles_at).toISOString(),
		// Only what a cancellation acts on: the plan-price fingerprint of a change would make an
		// unrelated catalog publication invalidate a preview that never reads a price.
		stateFingerprint: sha256Hex(
			stableJson({
				subscriptionId: row.subscription_id,
				subscriptionStatus: row.status,
				subscriptionUpdatedAt: new Date(row.subscription_updated_at).toISOString(),
				cancelAtPeriodEnd: row.cancel_at_period_end,
				currentPeriodEnd,
				pendingChange: pending,
			}),
		),
	};
}

/**
 * Marks the subscription's queued change `cancelled` because a cancellation superseded it, and
 * releases the promotion use it reserved. A change a worker already holds is left alone: the
 * caller refuses the cancellation instead, so the worker's own lease decides that change's fate.
 */
export async function supersedePendingSubscriptionChangeInTx(
	executor: QueryExecutor,
	projectId: string,
	input: { billingAccountId: string; externalSubscriptionId: string },
	reason: string,
): Promise<string | null> {
	const change = await executeOne<{ id: string }>(
		executor,
		drizzleSql`
			UPDATE subscription_changes changes
			SET status = 'cancelled', last_error = ${reason},
				locked_at = NULL, locked_by = NULL, updated_at = now()
			FROM subscriptions subscription
			JOIN customers customer
				ON customer.project_id = subscription.project_id AND customer.id = subscription.customer_id
			WHERE changes.project_id = ${projectId}
				AND changes.subscription_id = subscription.id
				AND subscription.project_id = ${projectId}
				AND subscription.external_subscription_id = ${input.externalSubscriptionId}
				AND customer.billing_account_id = ${input.billingAccountId}
				AND changes.status = 'pending'
			RETURNING changes.id
		`,
	);
	if (change === null) return null;
	const redemption = await changeRedemption(executor, projectId, change.id);
	if (redemption !== null) {
		await releasePromotionRedemptionInTx(executor, projectId, redemption.id);
	}
	await executeRows(
		executor,
		drizzleSql`
			UPDATE catalog_migration_jobs
			SET status = 'failed', last_error = ${reason}, locked_at = NULL,
				locked_by = NULL, updated_at = now()
			WHERE project_id = ${projectId}
				AND subscription_change_id = ${change.id}
				AND status = 'waiting_provider'
		`,
	);
	return change.id;
}

/**
 * Cancels the subscription's queued changes that a provider-side switch left behind: staged from a
 * version the subscription no longer holds, towards another one. Each releases its promotion use
 * and fails its waiting catalog migration job, as a cancellation does. A change a worker holds is
 * left to that worker, which ends it before calling the provider (`sourceSuperseded`).
 */
export async function cancelSupersededSubscriptionChanges(
	executor: QueryExecutor,
	input: { projectId: string; subscriptionId: string; planVersionId: string; reason: string },
): Promise<void> {
	const cancelled = await executeRows<{ id: string }>(
		executor,
		drizzleSql`
			UPDATE subscription_changes
			SET status = 'cancelled', last_error = ${input.reason},
				locked_at = NULL, locked_by = NULL, updated_at = now()
			WHERE project_id = ${input.projectId}
				AND subscription_id = ${input.subscriptionId}
				AND status = 'pending'
				AND from_plan_version_id <> ${input.planVersionId}::bigint
				AND to_plan_version_id <> ${input.planVersionId}::bigint
			RETURNING id
		`,
	);
	for (const change of cancelled) {
		const redemption = await changeRedemption(executor, input.projectId, change.id);
		if (redemption !== null) {
			await releasePromotionRedemptionInTx(executor, input.projectId, redemption.id);
		}
		await executeRows(
			executor,
			drizzleSql`
				UPDATE catalog_migration_jobs
				SET status = 'failed', last_error = ${input.reason}, locked_at = NULL,
					locked_by = NULL, updated_at = now()
				WHERE project_id = ${input.projectId}
					AND subscription_change_id = ${change.id}
					AND status = 'waiting_provider'
			`,
		);
	}
}

async function resolveSubscriptionChange(
	executor: QueryExecutor,
	projectId: string,
	input: Omit<SubscriptionChangeInput, "idempotencyKey" | "expectedStateFingerprint">,
): Promise<ResolvedSubscriptionChange> {
	const context = await changeContext(executor, projectId, input as SubscriptionChangeInput);
	if (String(context.to_plan_version_id) !== String(context.from_plan_version_id)) {
		// A target whose meter limits declare another scope than the account's add-ons (or base)
		// would leave it holding an account cap and an entity cap on one feature (PC-04).
		const conflicts = await meterLimitScopeConflicts(executor, {
			projectId,
			customer: { customerId: String(context.customer_id) },
			planVersionId: String(context.to_plan_version_id),
			excludeSubscriptionId: String(context.subscription_id),
		});
		if (conflicts.length > 0) throw meterLimitScopeConflictError(conflicts);
	}
	const quantities = normalizeQuantities(input.quantities);
	const currentQuantities = await currentLicensedQuantities(executor, context.subscription_id);
	const changeKind = classifySubscriptionChange({
		fromPlanVersionId: String(context.from_plan_version_id),
		toPlanVersionId: String(context.to_plan_version_id),
		fromTierRank: context.from_tier_rank,
		toTierRank: context.to_tier_rank,
		quantitiesChanged: stableJson(currentQuantities) !== stableJson(quantities),
	});
	const effectiveMode = input.effectiveMode ?? defaultChangeTiming(changeKind);
	const effectiveAt =
		effectiveMode === "immediate"
			? new Date(context.database_now)
			: context.current_period_end === null
				? null
				: new Date(context.current_period_end);
	if (effectiveAt === null) {
		throw new PersistenceConflictError(
			"Period-end changes require a current subscription period end",
			"SUBSCRIPTION_PERIOD_MISSING",
		);
	}
	const prorationBehavior =
		input.prorationBehavior ??
		stripeProrationForChange({
			kind: changeKind,
			upgrade: context.upgrade_proration_behavior,
			downgrade: context.downgrade_proration_behavior,
		});
	const selected = await selectWebCurrency(
		executor,
		projectId,
		input.billingAccountId,
		input.currency,
	);
	const prices = await changePrices(
		executor,
		input.targetPlanKey,
		context.to_plan_version_id,
		quantities,
		selected,
	);
	const stateFingerprint = sha256Hex(
		stableJson({
			subscriptionId: context.subscription_id,
			subscriptionStatus: context.subscription_status,
			subscriptionUpdatedAt: new Date(context.subscription_updated_at).toISOString(),
			currentPeriodEnd:
				context.current_period_end === null
					? null
					: new Date(context.current_period_end).toISOString(),
			fromPlanVersionId: String(context.from_plan_version_id),
			toPlanVersionId: String(context.to_plan_version_id),
			currentQuantities,
			prices,
		}),
	);
	return {
		context,
		quantities,
		changeKind,
		effectiveMode,
		effectiveAt,
		prorationBehavior,
		stateFingerprint,
		prices,
	};
}

/** Allocation quantities are NUMERIC(28, 9). */
const carriedUsageScale = 9;

/** The usage a carry would write: the outgoing usage less what the target already holds. */
export function carriedUsageQuantity(used: string, held: bigint): string {
	const units = decimalToUnits(databaseDecimal(used, "carried usage"), carriedUsageScale);
	return unitsToDecimal(units > held ? units - held : 0n, carriedUsageScale);
}

function normalizeQuantities(value: Record<string, number>): Record<string, number> {
	const normalized: Record<string, number> = {};
	for (const [key, quantity] of Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) {
		if (key.trim() === "" || !Number.isSafeInteger(quantity) || quantity < 1) {
			throw new InvalidRequestError("Licensed quantities must be positive integers");
		}
		if (quantity > maxLicensedQuantity) {
			throw invalidQuantityError(`Quantity for ${key.trim()} cannot exceed ${maxLicensedQuantity}`);
		}
		normalized[key.trim()] = quantity;
	}
	return normalized;
}

async function currentLicensedQuantities(
	executor: QueryExecutor,
	subscriptionId: string,
): Promise<Record<string, number>> {
	const rows = await executeRows<{ feature_key: string; quantity: number }>(
		executor,
		drizzleSql`
			SELECT feature.key AS feature_key, item.quantity
			FROM subscription_items item
			JOIN price_components price ON price.project_id = item.project_id AND price.id = item.price_component_id
			JOIN plan_items plan_item ON plan_item.project_id = price.project_id AND plan_item.id = price.plan_item_id
			JOIN features feature ON feature.project_id = plan_item.project_id AND feature.id = plan_item.feature_id
			WHERE item.subscription_id = ${subscriptionId} AND item.active = true
				AND price.component_kind = 'licensed'
		`,
	);
	return Object.fromEntries(rows.map((row) => [row.feature_key, row.quantity]));
}

async function changePrices(
	executor: QueryExecutor,
	targetPlanKey: string,
	toPlanVersionId: string | number | bigint,
	quantities: Record<string, number>,
	selected?: string,
): Promise<ChangePriceRow[]> {
	const rows = await executeRows<ChangePriceRow>(
		executor,
		drizzleSql`
			SELECT (SELECT count(*)::integer FROM price_components all_pc WHERE all_pc.project_id=price.project_id AND all_pc.plan_version_id=price.plan_version_id AND all_pc.component_kind IN ('base','licensed')) AS component_count, price.key AS price_key, price.component_kind, feature.key AS feature_key,
				store.external_price_id, price.minimum_quantity, price.maximum_quantity,
				coalesce((book->>'unitAmountMinor')::bigint,price.unit_amount_minor) unit_amount_minor,coalesce(book->>'currency',price.currency) currency,price.billing_interval,
				price.billing_interval_count, price.pricing_model
			FROM price_components price
			JOIN provider_price_bindings binding
				ON binding.project_id = price.project_id AND binding.price_component_id = price.id
				AND binding.provider = 'stripe' AND binding.channel = 'web'
				AND binding.status = 'published'
			JOIN store_products store
				ON store.project_id = binding.project_id AND store.id = binding.store_product_id
			LEFT JOIN plan_items plan_item
				ON plan_item.project_id = price.project_id AND plan_item.id = price.plan_item_id
			LEFT JOIN features feature
				ON feature.project_id = plan_item.project_id AND feature.id = plan_item.feature_id
			LEFT JOIN LATERAL jsonb_array_elements(price.price_book) book ON book->>'currency'=binding.book_currency
 WHERE coalesce(nullif(binding.book_currency,''),price.currency)=coalesce(${selected ?? null}::text,price.currency) AND price.plan_version_id = ${String(toPlanVersionId)}::bigint
				AND price.component_kind IN ('base', 'licensed')
			ORDER BY CASE price.component_kind WHEN 'base' THEN 0 ELSE 1 END, price.id
		`,
	);
	if ((selected && !rows.length) || (rows[0] && rows[0].component_count !== rows.length))
		unavailable();
	if (rows.length === 0) throw planNotPurchasableViaStripe(targetPlanKey);
	for (const row of rows) {
		const quantity = row.component_kind === "base" ? 1 : quantities[row.feature_key ?? ""];
		if (
			quantity === undefined ||
			quantity < row.minimum_quantity ||
			(row.maximum_quantity !== null && quantity > row.maximum_quantity)
		) {
			throw new InvalidRequestError(
				`Explicit licensed quantity is missing or outside range for ${row.feature_key ?? "base"}`,
			);
		}
	}
	return rows;
}

function subscriptionChangePreview(
	resolved: ResolvedSubscriptionChange,
): SubscriptionChangePreview {
	return {
		stateFingerprint: resolved.stateFingerprint,
		changeKind: resolved.changeKind,
		effectiveMode: resolved.effectiveMode,
		effectiveAt: resolved.effectiveAt.toISOString(),
		prorationBehavior: resolved.prorationBehavior,
		fromPlanVersionId: String(resolved.context.from_plan_version_id),
		toPlanVersionId: String(resolved.context.to_plan_version_id),
		lineItems: resolved.prices.map((price) => ({
			key: price.price_key,
			label: price.feature_key ?? "Base plan",
			quantity:
				price.component_kind === "base" ? 1 : (resolved.quantities[price.feature_key ?? ""] ?? 0),
			unitAmountMinor: Number(price.unit_amount_minor),
			currency: price.currency,
			interval: price.billing_interval,
			intervalCount: price.billing_interval_count,
			pricingModel: price.pricing_model,
		})),
	};
}

async function changeRedemption(
	executor: QueryExecutor,
	projectId: string,
	changeId: string,
): Promise<{ id: string; external_subscription_id: string | null } | null> {
	return await executeOne<{ id: string; external_subscription_id: string | null }>(
		executor,
		drizzleSql`
			SELECT id, external_subscription_id
			FROM promotion_redemptions
			WHERE project_id = ${projectId}
				AND subscription_change_id = ${changeId}
				AND status = 'reserved'
		`,
	);
}

async function buildChangeOperation(
	executor: QueryExecutor,
	changeId: string,
	requireProcessing: boolean,
): Promise<SubscriptionChangeOperation> {
	const change = await executeOne<ChangeRow>(
		executor,
		drizzleSql`
			SELECT
				changes.id, changes.project_id, project.key AS project_key, changes.provider,
				changes.provider_account_id, subscription.channel AS subscription_channel,
 (SELECT upper(currency) FROM store_products sp WHERE sp.project_id=subscription.project_id AND sp.id=subscription.store_product_id) selected_currency,
				subscription.status AS subscription_status,
				(
					subscription.plan_version_id IS DISTINCT FROM changes.from_plan_version_id
					AND subscription.plan_version_id IS DISTINCT FROM changes.to_plan_version_id
				) AS source_superseded,
				changes.status, changes.change_kind,
				changes.effective_mode, changes.effective_at, changes.proration_behavior,
				subscription.external_subscription_id, changes.to_plan_version_id,
				changes.requested_quantities, redemption.id AS redemption_id,
				redemption.status AS redemption_status, redemption.stripe_coupon_id
			FROM subscription_changes changes
			JOIN projects project ON project.id = changes.project_id
			JOIN subscriptions subscription
				ON subscription.project_id = changes.project_id AND subscription.id = changes.subscription_id
			LEFT JOIN promotion_redemptions redemption
				ON redemption.project_id = changes.project_id
				AND redemption.subscription_change_id = changes.id
				AND redemption.status IN ('reserved', 'applied')
			WHERE changes.id = ${changeId}
				${requireProcessing ? drizzleSql`AND changes.status = 'processing'` : drizzleSql``}
		`,
	);
	if (change === null) throw new Error(`Subscription change ${changeId} was not found`);
	const current = await executeRows<{
		provider_subscription_item_id: string;
		component_kind: "base" | "licensed";
		feature_key: string | null;
	}>(
		executor,
		drizzleSql`
			SELECT item.provider_subscription_item_id, price.component_kind, feature.key AS feature_key
			FROM subscription_changes changes
			JOIN subscription_items item
				ON item.project_id = changes.project_id AND item.subscription_id = changes.subscription_id
			JOIN price_components price ON price.project_id = item.project_id AND price.id = item.price_component_id
			LEFT JOIN plan_items plan_item ON plan_item.project_id = price.project_id AND plan_item.id = price.plan_item_id
			LEFT JOIN features feature ON feature.project_id = plan_item.project_id AND feature.id = plan_item.feature_id
			WHERE changes.id = ${changeId} AND item.active = true
				AND item.provider_subscription_item_id IS NOT NULL
				AND price.component_kind IN ('base', 'licensed')
		`,
	);
	const target = await executeRows<{
		component_count: number;
		external_price_id: string;
		component_kind: "base" | "licensed";
		feature_key: string | null;
		minimum_quantity: number;
		maximum_quantity: number | null;
	}>(
		executor,
		drizzleSql`
			SELECT (SELECT count(*)::integer FROM price_components all_pc WHERE all_pc.project_id=price.project_id AND all_pc.plan_version_id=price.plan_version_id AND all_pc.component_kind IN ('base','licensed')) AS component_count, sp.external_price_id, price.component_kind, feature.key AS feature_key,
				price.minimum_quantity, price.maximum_quantity
			FROM price_components price
			JOIN provider_price_bindings binding
				ON binding.project_id = price.project_id AND binding.price_component_id = price.id
				AND binding.provider = ${change.provider} AND binding.channel = ${change.subscription_channel}
				AND binding.status = 'published'
			JOIN store_products sp ON sp.project_id = binding.project_id AND sp.id = binding.store_product_id
			LEFT JOIN plan_items plan_item ON plan_item.project_id = price.project_id AND plan_item.id = price.plan_item_id
			LEFT JOIN features feature ON feature.project_id = plan_item.project_id AND feature.id = plan_item.feature_id
			WHERE coalesce(nullif(binding.book_currency,''),price.currency)=coalesce(${change.selected_currency}::text,price.currency) AND price.plan_version_id = ${String(change.to_plan_version_id)}::bigint
				AND price.component_kind IN ('base', 'licensed')
			ORDER BY CASE price.component_kind WHEN 'base' THEN 0 ELSE 1 END, price.id
		`,
	);
	if (target.length === 0) throw new Error("Target plan has no Stripe recurring prices");
	if (target[0]?.component_count !== target.length) unavailable();
	const usedProviderItems = new Set<string>();
	const items: SubscriptionChangeOperation["items"] = target.map((targetItem) => {
		const slot = current.find(
			(item) =>
				item.component_kind === targetItem.component_kind &&
				item.feature_key === targetItem.feature_key,
		);
		if (slot !== undefined) usedProviderItems.add(slot.provider_subscription_item_id);
		const quantity =
			targetItem.component_kind === "base"
				? 1
				: targetItem.feature_key === null
					? undefined
					: change.requested_quantities[targetItem.feature_key];
		if (
			quantity === undefined ||
			quantity < targetItem.minimum_quantity ||
			(targetItem.maximum_quantity !== null && quantity > targetItem.maximum_quantity)
		) {
			throw new InvalidRequestError(
				`Explicit licensed quantity is missing or outside range for ${targetItem.feature_key ?? "base"}`,
			);
		}
		return {
			providerSubscriptionItemId: slot?.provider_subscription_item_id,
			externalPriceId: targetItem.external_price_id,
			quantity,
		};
	});
	for (const item of current) {
		if (!usedProviderItems.has(item.provider_subscription_item_id)) {
			items.push({ providerSubscriptionItemId: item.provider_subscription_item_id, deleted: true });
		}
	}
	return {
		changeId: change.id,
		projectInstanceId: change.project_id,
		projectKey: change.project_key,
		provider: change.provider,
		providerAccountId: change.provider_account_id,
		status: change.status,
		subscriptionStatus: change.subscription_status,
		sourceSuperseded: change.source_superseded,
		changeKind: change.change_kind,
		effectiveMode: change.effective_mode,
		effectiveAt: new Date(change.effective_at).toISOString(),
		prorationBehavior: change.proration_behavior,
		externalSubscriptionId: change.external_subscription_id,
		targetPlanVersionId: String(change.to_plan_version_id),
		discountCouponId: change.stripe_coupon_id,
		promotionRedemption:
			change.redemption_id === null || change.redemption_status === null
				? null
				: { id: change.redemption_id, status: change.redemption_status },
		items,
	};
}

/**
 * The customer and price joins stay on Stripe web. Joining on the period's provider would make a
 * non-Stripe period whose customer also has a Stripe customer throw here. The load runs after the
 * claim commits, so the worker fails that job on its own through the normal retry path.
 */
async function usageInvoicePeriodJob(
	executor: QueryExecutor,
	periodId: string,
): Promise<UsageInvoiceJob> {
	const row = await executeOne<{
		period_id: string;
		project_id: string;
		project_key: string;
		provider: BillingProvider;
		provider_account_id: string | null;
		billing_account_id: string;
		external_customer_id: string;
		priced_lines: UsageInvoiceJob["pricedLines"];
		invoice_terms: UsageInvoiceJob["invoiceTerms"];
		segment: number;
		external_subscription_id: string;
		subscription_status: SubscriptionStatus;
		external_product_id: string;
		feature_key: string;
		period_start_at: Date | string;
		period_end_at: Date | string;
		usage_quantity: unknown;
		included_quantity: unknown;
		billable_quantity: unknown;
		amount_minor: number | string;
		currency: string;
		external_invoice_id: string | null;
		invoice_attempted_at: Date | string | null;
	}>(
		executor,
		drizzleSql`
			SELECT
				period.id AS period_id, period.project_id, project.key AS project_key,
				period.provider, period.provider_account_id,
				period.priced_lines,period.invoice_terms,period.segment, customer.billing_account_id, provider_customer.external_customer_id,
				subscription.external_subscription_id, subscription.status AS subscription_status,
				store.external_product_id,
				feature.key AS feature_key, period.period_start_at, period.period_end_at,
				period.usage_quantity, period.included_quantity, period.billable_quantity,
				period.amount_minor, period.currency,
				period.external_invoice_id, period.invoice_attempted_at
			FROM usage_invoice_periods period
			JOIN projects project ON project.id = period.project_id
			JOIN customers customer ON customer.project_id = period.project_id AND customer.id = period.customer_id
			JOIN provider_customers provider_customer
				ON provider_customer.project_id = customer.project_id
				AND provider_customer.customer_id = customer.id AND provider_customer.provider = 'stripe'
			JOIN subscriptions subscription
				ON subscription.project_id = period.project_id AND subscription.id = period.subscription_id
			JOIN plan_items plan_item ON plan_item.project_id = period.project_id AND plan_item.id = period.plan_item_id
			JOIN features feature ON feature.project_id = plan_item.project_id AND feature.id = plan_item.feature_id
			JOIN provider_price_bindings binding
				ON binding.project_id = period.project_id AND binding.price_component_id = period.price_component_id
				AND binding.provider = 'stripe' AND binding.channel = 'web' AND binding.status = 'published'
			JOIN store_products store ON store.project_id = binding.project_id AND store.id = binding.store_product_id
			WHERE upper(store.currency)=upper(period.currency) AND period.id = ${periodId} AND period.status = 'processing'
			LIMIT 1
		`,
	);
	if (row === null) throw new Error(`Usage invoice period ${periodId} cannot be invoiced`);
	const amountMinor = Number(row.amount_minor);
	if (!Number.isSafeInteger(amountMinor) || amountMinor === 0) {
		throw new Error(`Usage invoice period ${periodId} has an invalid amount`);
	}
	return {
		jobKind: "period",
		jobId: row.period_id,
		periodId: row.period_id,
		adjustmentId: null,
		projectInstanceId: row.project_id,
		projectKey: row.project_key,
		provider: row.provider,
		providerAccountId: row.provider_account_id,
		billingAccountId: row.billing_account_id,
		externalCustomerId: row.external_customer_id,
		...(row.priced_lines ? { pricedLines: row.priced_lines } : {}),
		...(row.invoice_terms ? { invoiceTerms: row.invoice_terms } : {}),
		...(row.segment ? { threshold: true } : {}),
		externalSubscriptionId: row.external_subscription_id,
		subscriptionStatus: row.subscription_status,
		externalProductId: row.external_product_id,
		featureKey: row.feature_key,
		periodStartAt: new Date(row.period_start_at).toISOString(),
		periodEndAt: new Date(row.period_end_at).toISOString(),
		usageQuantity: String(row.usage_quantity),
		adjustmentQuantity: null,
		includedQuantity: String(row.included_quantity),
		billableQuantity: String(row.billable_quantity),
		amountMinor,
		currency: row.currency.toLowerCase(),
		externalInvoiceId: row.external_invoice_id ?? null,
		attemptedAt:
			row.invoice_attempted_at == null ? null : new Date(row.invoice_attempted_at).toISOString(),
	};
}

/**
 * Prices and stores one due period. The insert is idempotent, so a candidate that throws is
 * retried on the next poll instead of rolling back the periods that were already materialized.
 */
async function materializeUsagePeriod(
	executor: QueryExecutor,
	candidate: UsageInvoicePeriodCandidateRow,
): Promise<boolean> {
	// The candidate query only selects due periods; the priced quantity is re-read under the
	// shared window lock so every window of the period is invoiced, whoever materializes it.
	const materialized = await materializeUsageInvoicePeriod(executor, {
		projectId: candidate.project_id,
		subscriptionId: candidate.subscription_id,
		planItemId: String(candidate.plan_item_id),
		periodStartAt: candidate.period_start_at,
		periodEndAt: candidate.period_end_at,
	});
	return materialized?.inserted === true;
}

async function usageInvoiceAdjustmentJob(
	executor: QueryExecutor,
	adjustmentId: string,
): Promise<UsageInvoiceJob> {
	const row = await executeOne<{
		job_id: string | number | bigint;
		period_id: string;
		project_id: string;
		project_key: string;
		provider: BillingProvider;
		provider_account_id: string | null;
		billing_account_id: string;
		external_customer_id: string;
		priced_lines: UsageInvoiceJob["pricedLines"];
		invoice_terms: UsageInvoiceJob["invoiceTerms"];
		segment: number;
		external_subscription_id: string;
		subscription_status: SubscriptionStatus;
		external_product_id: string;
		feature_key: string;
		period_start_at: Date | string;
		period_end_at: Date | string;
		usage_quantity: unknown;
		adjustment_quantity: unknown;
		included_quantity: unknown;
		billable_quantity: unknown;
		amount_minor: number | string;
		currency: string;
		external_invoice_id: string | null;
		invoice_attempted_at: Date | string | null;
	}>(
		executor,
		drizzleSql`
			SELECT
				adjustment.id AS job_id, period.id AS period_id, adjustment.project_id,adjustment.priced_lines,
				project.key AS project_key, period.provider, period.provider_account_id,
				period.invoice_terms,period.segment, customer.billing_account_id, provider_customer.external_customer_id,
				subscription.external_subscription_id, subscription.status AS subscription_status,
				store.external_product_id,
				feature.key AS feature_key, period.period_start_at, period.period_end_at,
				period.usage_quantity, adjustment.quantity AS adjustment_quantity,
				period.included_quantity, period.billable_quantity,
				adjustment.amount_minor, adjustment.currency,
				adjustment.external_invoice_id, adjustment.invoice_attempted_at
			FROM usage_invoice_adjustments adjustment
			JOIN usage_invoice_periods period
				ON period.project_id = adjustment.project_id AND period.id = adjustment.closed_period_id
			JOIN projects project ON project.id = adjustment.project_id
			JOIN customers customer
				ON customer.project_id = adjustment.project_id AND customer.id = period.customer_id
			JOIN provider_customers provider_customer
				ON provider_customer.project_id = customer.project_id
				AND provider_customer.customer_id = customer.id AND provider_customer.provider = 'stripe'
			JOIN subscriptions subscription
				ON subscription.project_id = period.project_id AND subscription.id = period.subscription_id
			JOIN plan_items plan_item
				ON plan_item.project_id = period.project_id AND plan_item.id = period.plan_item_id
			JOIN features feature
				ON feature.project_id = plan_item.project_id AND feature.id = plan_item.feature_id
			JOIN provider_price_bindings binding
				ON binding.project_id = period.project_id AND binding.price_component_id = period.price_component_id
				AND binding.provider = 'stripe' AND binding.channel = 'web' AND binding.status = 'published'
			JOIN store_products store
				ON store.project_id = binding.project_id AND store.id = binding.store_product_id
			WHERE upper(store.currency)=upper(adjustment.currency) AND adjustment.id = ${adjustmentId}::bigint AND adjustment.status = 'processing'
			LIMIT 1
		`,
	);
	if (row === null) throw new Error(`Usage invoice adjustment ${adjustmentId} cannot be invoiced`);
	// The amount carries the sign of the rated difference: a correction usually credits, but volume
	// pricing can move the corrected usage into a dearer tier and owe more. Zero differences are
	// stored as credited and never claimed, so only a zero or unsafe amount is unbuildable here.
	const amountMinor = Number(row.amount_minor);
	if (!Number.isSafeInteger(amountMinor) || amountMinor === 0) {
		throw new Error(`Usage invoice adjustment ${adjustmentId} has an invalid amount`);
	}
	return {
		jobKind: "adjustment",
		jobId: String(row.job_id),
		periodId: row.period_id,
		adjustmentId: String(row.job_id),
		projectInstanceId: row.project_id,
		projectKey: row.project_key,
		provider: row.provider,
		providerAccountId: row.provider_account_id,
		billingAccountId: row.billing_account_id,
		externalCustomerId: row.external_customer_id,
		...(row.priced_lines ? { pricedLines: row.priced_lines } : {}),
		...(row.invoice_terms ? { invoiceTerms: row.invoice_terms } : {}),
		...(row.segment ? { threshold: true } : {}),
		externalSubscriptionId: row.external_subscription_id,
		subscriptionStatus: row.subscription_status,
		externalProductId: row.external_product_id,
		featureKey: row.feature_key,
		periodStartAt: new Date(row.period_start_at).toISOString(),
		periodEndAt: new Date(row.period_end_at).toISOString(),
		usageQuantity: String(row.usage_quantity),
		adjustmentQuantity: String(row.adjustment_quantity),
		includedQuantity: String(row.included_quantity),
		billableQuantity: String(row.billable_quantity),
		amountMinor,
		currency: row.currency.toLowerCase(),
		externalInvoiceId: row.external_invoice_id ?? null,
		attemptedAt:
			row.invoice_attempted_at == null ? null : new Date(row.invoice_attempted_at).toISOString(),
	};
}
