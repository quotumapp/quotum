import { sql as drizzleSql } from "drizzle-orm";
import type {
	CommercialActionExecutionResult,
	CommercialActionIntent,
	CommercialActionPreview,
	CommercialPreviewDraft,
	StoredCommercialActionExecutionResult,
	StoredCommercialActionPreview,
} from "../../billing/commercial";
import { InvalidRequestError, PersistenceConflictError } from "../../billing/errors";
import { isSchedule } from "../../billing/schedules";
import type { ProjectInstanceContext } from "../../projects/context";
import { parsePaddleCommercialContext } from "../../providers/paddle/plan";
import { type PreviewOptions, previewExpiry } from "../../shared/preview-lifetime";
import { RepositoryModule } from "./base";
import { reservePaddleCheckoutInTx } from "./paddle-checkouts";
import { executeOne, jsonb } from "./query";
import { supersedePendingSubscriptionChangeInTx } from "./recurring-pricing";
import { queueSchedules, type ScheduleContext } from "./schedules";
import { guardCommercialWrite } from "./self-service";
import type { QueryExecutor } from "./types";

type SubscriptionCancellationResult = Extract<
	CommercialActionExecutionResult,
	{ kind: "subscription_cancellation" }
>;

interface PreviewRow {
	provider_context: Record<string, unknown>;
	intent: CommercialActionIntent;
	preview: CommercialActionPreview;
	intent_hash: string;
	state_fingerprint: string;
	status: "previewed" | "executing" | "executed";
	execution_idempotency_key: string | null;
	execution_result: StoredCommercialActionExecutionResult | null;
	expires_at: Date | string;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class CommercialActionRepository extends RepositoryModule {
	async createCommercialActionPreview(
		project: ProjectInstanceContext,
		draft: CommercialPreviewDraft,
		options?: PreviewOptions,
	): Promise<CommercialActionPreview> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const previewToken = crypto.randomUUID();
			const expiresAt = previewExpiry(options?.ttlSeconds ?? 900);
			const preview: CommercialActionPreview = {
				...draft.preview,
				previewToken,
				expiresAt: expiresAt.toISOString(),
			};
			await executeOne(
				tx,
				drizzleSql`
					INSERT INTO commercial_action_previews (
						project_id, billing_account_id, preview_token, intent_kind,
						intent_hash, state_fingerprint, intent, preview, provider_context, expires_at
					) VALUES (
						${projectId}, ${draft.billingAccountId}, ${previewToken}, ${draft.intent.kind},
						${draft.intentHash}, ${draft.stateFingerprint}, ${jsonb(draft.intent)},
						${jsonb(preview)}, ${jsonb(draft.providerContext ?? {})}, ${expiresAt.toISOString()}
					)
					RETURNING id
				`,
			);
			return preview;
		});
	}

	async getCommercialActionPreview(
		project: ProjectInstanceContext,
		billingAccountId: string,
		previewToken: string,
	): Promise<StoredCommercialActionPreview> {
		const projectId = project.projectInstanceId;
		const row = await previewRow(this.database, projectId, billingAccountId, previewToken, false);
		return storedPreview(row);
	}

	async beginCommercialActionExecution(
		project: ProjectInstanceContext,
		input: {
			billingAccountId: string;
			previewToken: string;
			intentHash: string;
			stateFingerprint: string;
			idempotencyKey: string;
		},
	): Promise<StoredCommercialActionPreview> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const row = await previewRow(tx, projectId, input.billingAccountId, input.previewToken, true);
			if (row.intent_hash !== input.intentHash) {
				throw new PersistenceConflictError(
					"Commercial action intent differs from its preview",
					"COMMERCIAL_PREVIEW_MISMATCH",
				);
			}
			if (row.state_fingerprint !== input.stateFingerprint) {
				throw new PersistenceConflictError(
					"Customer or catalog state changed after preview",
					"COMMERCIAL_PREVIEW_STALE",
				);
			}
			if (
				row.execution_idempotency_key !== null &&
				row.execution_idempotency_key !== input.idempotencyKey
			) {
				throw new PersistenceConflictError(
					"Commercial action execution is already bound to another idempotency key",
					"IDEMPOTENCY_CONFLICT",
				);
			}
			if (row.status === "executed") return storedPreview(row);
			if (row.status === "previewed" && new Date(row.expires_at).getTime() <= Date.now()) {
				throw new PersistenceConflictError(
					"Commercial action preview has expired",
					"COMMERCIAL_PREVIEW_EXPIRED",
				);
			}
			if (row.status === "previewed")
				await guardCommercialWrite(tx, projectId, input.billingAccountId);
			if (row.preview.provider === "paddle") {
				const context = parsePaddleCommercialContext(row.provider_context);
				await reservePaddleCheckoutInTx(tx, projectId, {
					billingAccountId: input.billingAccountId,
					idempotencyKey: `commercial:${input.previewToken}`,
					previewToken: input.previewToken,
					providerAccountId: context.providerAccountId,
					connectionVersionId: context.connectionVersionId,
					target: { binding: context.target.binding, plan: context.target.plan },
				});
			}
			const updated = await executeOne<PreviewRow>(
				tx,
				drizzleSql`
					UPDATE commercial_action_previews
					SET status = 'executing', execution_idempotency_key = ${input.idempotencyKey},
						updated_at = now()
						WHERE project_id = ${projectId} AND preview_token = ${input.previewToken}
							AND billing_account_id = ${input.billingAccountId}
					RETURNING intent, preview, provider_context, intent_hash, state_fingerprint, status,
						execution_idempotency_key, execution_result, expires_at
				`,
			);
			if (updated === null) throw new Error("Commercial action preview could not be claimed");
			if (isSchedule(updated.intent)) {
				const result = await queueSchedules(
					tx,
					projectId,
					input.billingAccountId,
					updated.provider_context as unknown as ScheduleContext,
				);
				await completeExecutionInTx(tx, projectId, { ...input, result });
				return storedPreview({ ...updated, status: "executed", execution_result: result });
			}
			return storedPreview(updated);
		});
	}

	async completeCommercialActionExecution(
		project: ProjectInstanceContext,
		input: {
			billingAccountId: string;
			previewToken: string;
			idempotencyKey: string;
			result: StoredCommercialActionExecutionResult;
		},
	): Promise<StoredCommercialActionExecutionResult> {
		return await this.transaction(
			async (tx) => await completeExecutionInTx(tx, project.projectInstanceId, input),
		);
	}

	/**
	 * Records a cancellation that the provider already performed, and in the same transaction marks
	 * the subscription's queued change `cancelled` because the cancellation superseded it. Both
	 * commit together, so a recorded cancellation never leaves a change that would undo it.
	 */
	async completeSubscriptionCancellation(
		project: ProjectInstanceContext,
		input: {
			billingAccountId: string;
			previewToken: string;
			idempotencyKey: string;
			externalSubscriptionId: string;
			supersedeReason: string;
			supersedesPendingChange: boolean;
			result: Omit<SubscriptionCancellationResult, "supersededChangeId">;
			/** Stores a larger execution the cancellation is part of instead of the cancellation. */
			finalize?: (
				cancellation: SubscriptionCancellationResult,
			) => StoredCommercialActionExecutionResult;
		},
	): Promise<StoredCommercialActionExecutionResult> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const supersededChangeId = input.supersedesPendingChange
				? await supersedePendingSubscriptionChangeInTx(
						tx,
						projectId,
						{
							billingAccountId: input.billingAccountId,
							externalSubscriptionId: input.externalSubscriptionId,
						},
						input.supersedeReason,
					)
				: null;
			const cancellation: SubscriptionCancellationResult = { ...input.result, supersededChangeId };
			return await completeExecutionInTx(tx, projectId, {
				...input,
				result: input.finalize === undefined ? cancellation : input.finalize(cancellation),
			});
		});
	}
}

async function completeExecutionInTx(
	executor: QueryExecutor,
	projectId: string,
	input: {
		billingAccountId: string;
		previewToken: string;
		idempotencyKey: string;
		result: StoredCommercialActionExecutionResult;
	},
): Promise<StoredCommercialActionExecutionResult> {
	const row = await executeOne<{ execution_result: StoredCommercialActionExecutionResult }>(
		executor,
		drizzleSql`
			UPDATE commercial_action_previews
			SET status = 'executed', execution_result = COALESCE(execution_result, ${jsonb(input.result)}),
				executed_at = COALESCE(executed_at, now()), updated_at = now()
			WHERE project_id = ${projectId}
				AND billing_account_id = ${input.billingAccountId}
				AND preview_token = ${input.previewToken}
				AND status IN ('executing', 'executed')
				AND execution_idempotency_key = ${input.idempotencyKey}
			RETURNING execution_result
		`,
	);
	if (row === null) {
		throw new PersistenceConflictError(
			"Commercial action execution ownership was lost",
			"COMMERCIAL_EXECUTION_CONFLICT",
		);
	}
	return row.execution_result;
}

async function previewRow(
	executor: QueryExecutor,
	projectId: string,
	billingAccountId: string,
	previewToken: string,
	lock: boolean,
): Promise<PreviewRow> {
	if (!uuidPattern.test(previewToken)) {
		throw new InvalidRequestError("previewToken must be a UUID");
	}
	const row = await executeOne<PreviewRow>(
		executor,
		drizzleSql`
			SELECT intent, preview, provider_context, intent_hash, state_fingerprint, status,
				execution_idempotency_key, execution_result, expires_at
			FROM commercial_action_previews
			WHERE project_id = ${projectId}
				AND billing_account_id = ${billingAccountId}
				AND preview_token = ${previewToken}
			${lock ? drizzleSql`FOR UPDATE` : drizzleSql``}
		`,
	);
	if (row === null) {
		throw new PersistenceConflictError(
			"Commercial action preview was not found",
			"COMMERCIAL_PREVIEW_NOT_FOUND",
		);
	}
	return row;
}

function storedPreview(row: PreviewRow): StoredCommercialActionPreview {
	return {
		providerContext: row.provider_context,
		intent: row.intent,
		preview: row.preview,
		status: row.status,
		executionIdempotencyKey: row.execution_idempotency_key,
		executionResult: row.execution_result,
	};
}
