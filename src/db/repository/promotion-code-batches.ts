import { sql } from "drizzle-orm";
import { sha256Hex, stableJson } from "../../billing/decimal";
import { BillingError } from "../../billing/errors";
import { generateGiftCode } from "../../billing/gift-codes";
import {
	type GeneratePromotionCodesInput,
	normalizePromotionCodeBatch,
	type PromotionCodeBatch,
	promotionError,
} from "../../billing/promotions";
import { toIso } from "../../shared/date";
import { executeOne, jsonb, readAccountingClock } from "./query";
import type { QueryExecutor } from "./types";

export interface BatchRow {
	id: string;
	quantity: number;
	prefix: string;
	starts_at: Date | string | null;
	expires_at: Date | string | null;
	first_purchase_only: boolean;
	hosted_checkout_enabled: boolean;
	created_by: string;
	created_at: Date | string;
}

export function codeBatch(row: BatchRow, promotionKey: string): PromotionCodeBatch {
	return {
		batchId: row.id,
		promotionKey,
		quantity: row.quantity,
		prefix: row.prefix,
		startsAt: row.starts_at === null ? null : toIso(row.starts_at),
		expiresAt: row.expires_at === null ? null : toIso(row.expires_at),
		firstPurchaseOnly: row.first_purchase_only,
		hostedCheckoutEnabled: row.hosted_checkout_enabled,
		createdBy: row.created_by,
		createdAt: toIso(row.created_at),
	};
}

export async function checkBatchExpiry(executor: QueryExecutor, expiresAt: string | null) {
	if (
		expiresAt !== null &&
		Date.parse(expiresAt) <= (await readAccountingClock(executor)).getTime()
	)
		throw promotionError("PROMOTION_TERMS_INVALID", "The code expiry must be in the future");
}

/** Serialize retries before looking up or creating the offer, including retries after archival. */
export async function generateCodeBatchInTx(
	tx: QueryExecutor,
	{
		projectId,
		key,
		input,
		actor,
		idempotencyKey,
		resolvePromotion,
		audit,
	}: {
		projectId: string;
		key: string;
		input: GeneratePromotionCodesInput;
		actor: string;
		idempotencyKey: string;
		resolvePromotion: () => Promise<string>;
		audit: (promotionId: string, batchId: string) => Promise<void>;
	},
): Promise<PromotionCodeBatch> {
	const settings = normalizePromotionCodeBatch(input);
	const keyHash = sha256Hex(idempotencyKey);
	const requestHash = sha256Hex(
		stableJson({ key, actor, settings, createPromotion: input.createPromotion ?? null }),
	);
	await executeOne(
		tx,
		sql`SELECT pg_advisory_xact_lock(hashtextextended(${`promotion-batch:${projectId}:${keyHash}`}, 0))`,
	);
	const previous = await executeOne<BatchRow & { request_hash: string }>(
		tx,
		sql`
		SELECT * FROM promotion_code_batches WHERE project_id = ${projectId} AND request_key_hash = ${keyHash}
	`,
	);
	if (previous !== null) {
		if (previous.request_hash !== requestHash)
			throw new BillingError("Code generation input changed", "IDEMPOTENCY_CONFLICT", 409);
		return codeBatch(previous, key);
	}
	await checkBatchExpiry(tx, settings.expiresAt);
	const promotionId = await resolvePromotion();
	const row = await executeOne<BatchRow>(
		tx,
		sql`
		INSERT INTO promotion_code_batches (
			project_id, promotion_id, request_key_hash, request_hash, quantity, prefix, starts_at, expires_at,
			first_purchase_only, hosted_checkout_enabled, created_by
		) VALUES (
			${projectId}, ${promotionId}, ${keyHash}, ${requestHash}, ${settings.quantity}, ${settings.prefix},
			${settings.startsAt}, ${settings.expiresAt}, ${settings.firstPurchaseOnly}, ${settings.hostedCheckoutEnabled}, ${actor}
		) RETURNING *
	`,
	);
	if (!row) throw new Error("Promotion code batch was not created");
	const batch = codeBatch(row, key);
	await mintPromotionCodes(tx, projectId, promotionId, batch);
	// Locks and large inserts can take time. A replay still returns its original receipt.
	await checkBatchExpiry(tx, batch.expiresAt);
	await audit(promotionId, batch.batchId);
	return batch;
}

/** Never adopt a matching existing code. Retry just the shortfall, then roll back the entire batch. */
async function mintPromotionCodes(
	tx: QueryExecutor,
	projectId: string,
	promotionId: string,
	batch: PromotionCodeBatch,
) {
	let remaining = batch.quantity;
	for (let attempt = 0; attempt < 5; attempt++) {
		const candidates = Array.from({ length: remaining }, () => batch.prefix + generateGiftCode());
		const inserted = await executeOne<{ count: number }>(
			tx,
			sql`
			WITH inserted AS (
				INSERT INTO promotion_codes (
					project_id, promotion_id, batch_id, code, normalized_code, starts_at, expires_at,
					max_redemptions, max_redemptions_per_customer, first_purchase_only,
					hosted_checkout_enabled, created_by
				)
				SELECT ${projectId}, ${promotionId}, ${batch.batchId}, candidate, candidate,
					${batch.startsAt}, ${batch.expiresAt}, 1, ${batch.hostedCheckoutEnabled ? null : 1}::integer,
					${batch.firstPurchaseOnly}, ${batch.hostedCheckoutEnabled}, ${batch.createdBy}
				FROM jsonb_array_elements_text(${jsonb(candidates)}) AS candidate
				ON CONFLICT (project_id, normalized_code) DO NOTHING
				RETURNING 1
			)
			SELECT count(*)::int AS count FROM inserted
		`,
		);
		remaining -= inserted?.count ?? 0;
		if (remaining === 0) return;
	}
	throw promotionError(
		"PROMOTION_CODE_CONFLICT",
		"Could not generate enough unique codes. Retry this batch.",
	);
}
