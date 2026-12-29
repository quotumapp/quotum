import { type SQL as DrizzleSQL, sql as drizzleSql } from "drizzle-orm";
import {
	databaseDecimal,
	decimalToUnits,
	sha256Hex,
	stableJson,
	unitsToDecimal,
} from "../../billing/decimal";
import {
	monetaryDelta,
	type PriceState,
	priceEntries,
	type RatedEntry,
} from "../../billing/dimensional-overage";
import {
	type Dimensions,
	type RatingPolicy,
	type RatingTrace,
	selectRating,
} from "../../billing/dimensions";
import { BillingError, InvalidRequestError, NotFoundBillingError } from "../../billing/errors";
import type {
	AllocationDeduction,
	ConsumeUsageResult,
	FinalizeReservationResult,
	FiniteMeteringBalance,
	MeteringBalance,
	MeteringDecision,
	RateCardPath,
	RateCardReceipt,
	ReservationResult,
} from "../../billing/metering";
import type { RateCardTier } from "../../billing/pricing";
import {
	calculateRateCardQuantity,
	calculateTieredUsageCharge,
	calculateUsageCharge,
} from "../../billing/pricing";
import type { BillingProvider } from "../../billing/types";
import { purchaseActionFor } from "../../providers/capabilities";
import { addUtcMonths } from "../../shared/cadence";
import { toIso } from "../../shared/date";
import { allocationSpendOrderSql } from "./allocation-order";
import type { AutoTopupPolicyRow, ControlDenial } from "./controls-runtime";
import {
	confirmControlHolds,
	holdControls,
	recordUsageControlEntries,
	releaseControlHolds,
} from "./controls-runtime";
import { defaultPlanAllowanceEndingSql } from "./default-plan-sql";
import { enqueueUsageProjection } from "./entitlements";
import { featureNotMetered } from "./feature-errors";
import { shrinkKeptLevels } from "./kept-levels";
import {
	governingMeterLimitScope,
	type MeterLimitScopeSelector,
	type MeterLimitWindowBounds,
	meterLimitScopeSelector,
	readScopeSetExposure,
} from "./meter-limit-scope";
import {
	combineMeterLimits,
	type MeterLimitRow,
	type MeterLimitScope,
	meterLimitBounds,
	mixedScopeSources,
	queryMeterLimitRows,
	unlimitedLiftsCap,
} from "./meter-limit-sources";
import { startOfUtcMonth } from "./meter-limit-windows";
import {
	type PendingAllowance,
	readPendingAllowances,
	type WindowAllocation,
} from "./plan-grant-windows";
import { appendPriceEntry, readPriceEntries } from "./price-entries";
import { executeOne, executeRows, jsonb, readAccountingClock } from "./query";
import type { QueryExecutor } from "./types";
import {
	lockUsageInvoicePeriod,
	readPriceTiers,
	recordUsageInvoicePeriodAdjustment,
} from "./usage-invoice-periods";

export interface FeatureRow {
	id: string | number | bigint;
	key: string;
	unit: string;
	credit_scale: number;
	kind: "boolean" | "metered";
	meter_kind: "consumable" | "non_consumable" | null;
	filter_dimensions: string[];
}

export interface RateDecision {
	meter: FeatureRow;
	wallet: FeatureRow;
	path: RateCardPath;
	revision: number | null;
	revisionId: string | null;
	entryId: string | null;
	pricingModel: "flat" | "graduated" | "volume";
	ratingPolicy?: RatingPolicy | null;
	pricing?: RatingTrace;
	ratePerUnit: string;
	tiers: RateCardTier[];
}

export interface MeterLimitDecision {
	pricing?: RatingTrace;
	feature: FeatureRow;
	subscriptionId: string | null;
	planItemId: string | null;
	limit: string;
	overagePolicy: "blocked" | "allowed";
	overagePrice: MeteredOveragePrice | null;
	/**
	 * An active unlimited usage source lifts the hard cap: usage is allowed and still counted in the
	 * window, so the finite `limit` applies to it again once the source ends.
	 */
	unlimited: boolean;
	windowStartAt: Date;
	windowEndAt: Date;
	/** The declared scope the limit counts usage in (PC-04): the anchor source's. */
	scope: MeterLimitScope;
	/**
	 * Paying sources that cap the feature with different declared scopes, or null. Metering refuses
	 * check, consume, reserve and confirm on such a feature; reads use the anchor's scope.
	 */
	mixedScope: MixedScopeSource[] | null;
}

/** One source of a mixed-scope combination, named for the refusal and the log. */
export interface MixedScopeSource {
	plan: string;
	version: number;
	scope: MeterLimitScope;
	subscriptionId: string | null;
}

type SpendBalance = MeteringBalance & {
	entries?: RatedEntry[];
	prior?: PriceState;
	holds?: RatedEntry[];
};
export function rateMeterLimit(limit: MeterLimitDecision, dimensions?: Dimensions) {
	const price = limit.overagePrice;
	limit.pricing = selectRating(
		price?.policy,
		dimensions,
		String(price?.unitAmountMinor ?? 0),
		price?.revision ?? null,
	);
}
interface MeteredOveragePrice {
	policy?: RatingPolicy | null;
	revision?: number;
	priceComponentId: string;
	pricingModel: "flat" | "graduated" | "volume";
	billingUnits: string;
	unitAmountMinor: bigint;
	currency: string;
	tiers: Array<{
		upToQuantity: string | null;
		unitAmountMinor: bigint;
		flatAmountMinor: bigint;
	}>;
}

interface UsageWindowRow {
	subscription_id: string | null;
	anchor_plan_item_id: string | number | bigint | null;
	id: string | number | bigint;
	window_start_at: Date | string;
	window_end_at: Date | string;
	usage: unknown;
}

export interface AllocationRow {
	id: string | number | bigint;
	quantity: unknown;
	reversed_quantity: unknown;
	consumed_quantity: unknown;
	held_quantity: unknown;
	source_kind: string;
	source_key: string;
	expires_at: Date | string | null;
	created_at: Date | string;
	reversed_at: Date | string | null;
	entity_external_id: string | null;
	rollover_origin_allocation_id: string | number | bigint | null;
	carry_over_origin_allocation_id: string | number | bigint | null;
	rollover_policy_revision: number | null;
	period_start_at: Date | string | null;
	period_end_at: Date | string | null;
	/**
	 * Set by balance reads on an allocation that no longer funds usage (reversed, expired, or a
	 * default-plan allowance the next write ends) but still holds an open reservation's quantity.
	 */
	closed?: boolean;
}

export interface ReservationRow {
	/** The database clock when the row was locked; every expiry decision uses it. */
	db_now: Date | string;
	id: string;
	project_id: string;
	customer_id: string;
	billing_account_id: string;
	entity_id: string | number | bigint | null;
	usage_window_id: string | number | bigint | null;
	usage_window_start_at: Date | string | null;
	usage_window_end_at: Date | string | null;
	/** The caller's canonical filter on a meter-limit hold; null on older holds and wallets. */
	filter_key: string | null;
	meter_feature_id: string | number | bigint;
	wallet_feature_id: string | number | bigint;
	meter_feature_key: string;
	meter_unit: string;
	meter_scale: number;
	wallet_feature_key: string;
	wallet_unit: string;
	wallet_scale: number;
	rate_card_entry_id: string | number | bigint | null;
	rate_card_revision_id: string | number | bigint | null;
	revision: number | null;
	rate_card_path: RateCardPath;
	rating_trace?: RatingTrace | null;
	pricing_model: "flat" | "graduated" | "volume";
	rating_policy?: RatingPolicy | null;
	rate_per_unit: unknown;
	requested_quantity: unknown;
	held_quantity: unknown;
	confirmed_quantity: unknown | null;
	status: "active" | "confirmed" | "released" | "expired";
	expires_at: Date | string;
}

interface ReservationAllocationRow {
	allocation_id: string | number | bigint;
	held_quantity: unknown;
	consumed_quantity: unknown;
}

export async function requireMeteredFeature(
	executor: QueryExecutor,
	projectId: string,
	key: string,
): Promise<FeatureRow> {
	const row = await requireActiveFeature(executor, projectId, key);
	if (row.kind !== "metered") throw featureNotMetered(row.key);
	return row;
}

/** An active feature of any kind; callers that need a meter check `kind` themselves. */
export async function requireActiveFeature(
	executor: QueryExecutor,
	projectId: string,
	key: string,
): Promise<FeatureRow> {
	const normalizedKey = key.trim();
	if (normalizedKey === "") {
		throw new InvalidRequestError("featureKey is required");
	}
	const row = await executeOne<FeatureRow>(
		executor,
		drizzleSql`
			SELECT id, key, unit, credit_scale, kind, meter_kind, filter_dimensions
			FROM features
			WHERE project_id = ${projectId}
				AND key = ${normalizedKey}
				AND active = true
			LIMIT 1
		`,
	);
	if (row === null) throw meteredFeatureNotFound(normalizedKey);
	return row;
}

function meteredFeatureNotFound(key: string): NotFoundBillingError {
	return new NotFoundBillingError(`Metered feature ${key} was not found`, "FEATURE_NOT_FOUND");
}

export function queryMeterLimitConfigured(
	executor: QueryExecutor,
	projectId: string,
	feature: FeatureRow,
): Promise<boolean> {
	return executeOne<{ configured: boolean }>(
		executor,
		drizzleSql`
			SELECT EXISTS (
				SELECT 1
				FROM plan_items pi
				JOIN plan_versions pv
					ON pv.project_id = pi.project_id AND pv.id = pi.plan_version_id
				WHERE pi.project_id = ${projectId}
					AND pi.feature_id = ${featureId(feature)}
					AND pi.item_kind IN ('meter_limit', 'unlimited_usage')
					AND pv.status = 'published'
			) AS configured
		`,
	).then((row) => row?.configured === true);
}

export async function resolveMeterLimit(
	executor: QueryExecutor,
	projectId: string,
	customerId: string | null,
	feature: FeatureRow,
): Promise<MeterLimitDecision | null> {
	const rows = await queryMeterLimitRows(executor, projectId, customerId, feature);
	return await meterLimitDecision(executor, projectId, feature, rows, () =>
		queryMeterLimitConfigured(executor, projectId, feature),
	);
}

export async function meterLimitDecision(
	executor: QueryExecutor,
	projectId: string,
	feature: FeatureRow,
	candidates: readonly MeterLimitRow[],
	configured: boolean | (() => Promise<boolean>),
): Promise<MeterLimitDecision | null> {
	const combined = combineMeterLimits(candidates, feature.credit_scale);
	const unlimited = unlimitedLiftsCap(candidates, combined?.anchor ?? null);
	if (combined !== null) {
		const { anchor } = combined;
		const bounds = meterLimitBounds(anchor, await readAccountingClock(executor));
		const overagePrice =
			anchor.overage_policy === "allowed"
				? await resolveMeteredOveragePrice(
						executor,
						projectId,
						String(anchor.plan_item_id),
						anchor.subscription_id,
					)
				: null;
		const mixed = mixedScopeSources(candidates, anchor);
		return {
			feature,
			subscriptionId: anchor.subscription_id,
			planItemId: String(anchor.plan_item_id),
			limit: combined.quantity,
			overagePolicy: anchor.overage_policy,
			overagePrice,
			unlimited,
			windowStartAt: bounds.start,
			windowEndAt: bounds.end,
			scope: anchor.allocation_scope,
			mixedScope:
				mixed.length === 0
					? null
					: mixed.map((row) => ({
							plan: row.plan_key,
							version: Number(row.plan_version),
							scope: row.allocation_scope,
							subscriptionId: row.subscription_id,
						})),
		};
	}

	// No finite limit applies: the feature is capped at nothing when the catalog limits it at all,
	// unless an unlimited source lifts that cap. Usage still counts in a calendar-month window.
	const isConfigured =
		unlimited || (typeof configured === "function" ? await configured() : configured);
	if (!isConfigured) return null;
	const start = startOfUtcMonth(await readAccountingClock(executor));
	return {
		feature,
		subscriptionId: null,
		planItemId: null,
		limit: "0",
		overagePolicy: "blocked",
		overagePrice: null,
		unlimited,
		windowStartAt: start,
		windowEndAt: addUtcMonths(start, 1),
		scope: "account",
		mixedScope: null,
	};
}

/**
 * Refuses metering a feature whose paying sources cap it with different declared scopes. Nothing
 * defines how an account cap and an entity cap would combine, so neither is silently picked; the
 * operator migrates or cancels one of the subscriptions. Releases and corrections do not call this,
 * so recovery stays possible.
 */
export function assertMeterLimitScopeResolved(meterLimit: MeterLimitDecision): void {
	if (meterLimit.mixedScope === null) return;
	const named = meterLimit.mixedScope
		.map((source) => `${source.plan} v${source.version} (${source.scope})`)
		.join(", ");
	throw new BillingError(
		`Meter limits on ${meterLimit.feature.key} mix account and entity scopes: ${named}`,
		"METERING_CONFIGURATION_ERROR",
		409,
		{
			classification: "persistence_conflict",
			details: {
				reason: "mixed_scope",
				featureKey: meterLimit.feature.key,
				sources: meterLimit.mixedScope,
			},
		},
	);
}

/** The window and scope set a limit counts in for usage of `entityId`. */
async function meterLimitScope(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
	entityId: string | null,
	meterLimit: MeterLimitDecision,
): Promise<{ window: MeterLimitWindowBounds; selector: MeterLimitScopeSelector }> {
	const window = {
		projectId,
		customerId,
		featureId: featureId(meterLimit.feature),
		windowStartAt: meterLimit.windowStartAt,
		windowEndAt: meterLimit.windowEndAt,
	};
	const scope = await governingMeterLimitScope(executor, window, meterLimit.scope);
	return { window, selector: meterLimitScopeSelector(scope, entityId) };
}

async function resolveMeteredOveragePrice(
	executor: QueryExecutor,
	projectId: string,
	planItemId: string,
	subscriptionId: string | null,
): Promise<MeteredOveragePrice> {
	const row = await executeOne<{
		id: string | number | bigint;
		pricing_model: "flat" | "graduated" | "volume";
		rating_policy: RatingPolicy | null;
		revision: number;
		billing_units: unknown;
		unit_amount_minor: string | number | bigint;
		currency: string;
	}>(
		executor,
		drizzleSql`
			SELECT id, pricing_model, rating_policy, (SELECT cr.revision FROM catalog_revisions cr JOIN plan_versions pv ON pv.project_id=cr.project_id AND pv.catalog_revision_id=cr.id WHERE pv.project_id=price_components.project_id AND pv.id=price_components.plan_version_id) revision, billing_units::text AS billing_units,
				coalesce((book->>'unitAmountMinor')::bigint,unit_amount_minor) unit_amount_minor,coalesce(book->>'currency',currency) currency
 FROM price_components LEFT JOIN LATERAL jsonb_array_elements(price_book) book ON book->>'currency'=(SELECT upper(sp.currency) FROM subscriptions s JOIN store_products sp ON sp.project_id=s.project_id AND s.store_product_id=sp.id WHERE s.project_id=${projectId} AND s.id=${subscriptionId})
			WHERE project_id = ${projectId}
				AND plan_item_id = ${planItemId}::bigint
				AND component_kind = 'metered_overage'
			LIMIT 1
		`,
	);
	if (row === null) {
		throw new BillingError(
			"Allowed overage has no published metered price",
			"METERING_CONFIGURATION_ERROR",
			409,
			{ classification: "persistence_conflict" },
		);
	}
	const priceComponentId = String(row.id);
	return {
		priceComponentId,
		policy: row.rating_policy,
		revision: row.revision,
		pricingModel: row.pricing_model,
		billingUnits: databaseDecimal(row.billing_units, "overage billing units", 9),
		unitAmountMinor: BigInt(row.unit_amount_minor),
		currency: row.currency.toUpperCase(),
		tiers:
			row.pricing_model === "flat"
				? []
				: await readPriceTiers(executor, projectId, priceComponentId, row.currency),
	};
}

export function meterLimitSpendDelta(
	meterLimit: MeterLimitDecision,
	balance: SpendBalance,
	quantity: string,
): { spendMinorDelta: string; currency: string | null } {
	if (meterLimit.overagePrice === null) {
		return { spendMinorDelta: "0", currency: null };
	}
	const scale = meterLimit.feature.credit_scale;
	if (meterLimit.pricing && balance.prior) {
		const closing = priceEntries(
			meterLimit.overagePrice,
			meterLimit.limit,
			[{ eventId: "", quantity, pricing: meterLimit.pricing }],
			balance.prior,
		);
		const spendMinorDelta = String(closing.amountMinor - BigInt(balance.prior.amountMinor));
		const currency = meterLimit.overagePrice.currency;
		Object.assign(meterLimit.pricing, { currency, amountMinor: spendMinorDelta });
		return { currency, spendMinorDelta };
	}
	// Only committed usage earns a volume discount. Monetary holds are separate budget quotes.
	const currentUnits = decimalToUnits(balance.consumed, scale);
	const nextUnits = currentUnits + decimalToUnits(quantity, scale);
	const current = calculateMeteredOverageCharge(meterLimit, unitsToDecimal(currentUnits, scale));
	const next = calculateMeteredOverageCharge(meterLimit, unitsToDecimal(nextUnits, scale));
	return {
		spendMinorDelta: String(next.amountMinor - current.amountMinor),
		currency: meterLimit.overagePrice.currency,
	};
}

/**
 * Quotes a nonnegative budget for a reservation. A volume quote covers the most expensive partial
 * confirmation at the current committed quantity, including the charge just before a tier drops.
 * Quotes stay fixed until finalization; confirmation rerates actual usage and rechecks controls.
 */
export function meterLimitReservationSpend(
	meterLimit: MeterLimitDecision,
	balance: SpendBalance,
	quantity: string,
): { spendMinorDelta: string; currency: string | null } {
	const price = meterLimit.overagePrice;
	const scale = meterLimit.feature.credit_scale;
	if (price && meterLimit.pricing && balance.prior) {
		const pricing = meterLimit.pricing;
		const quote = (holds: RatedEntry[]) =>
			monetaryDelta(price, meterLimit.limit, holds, pricing, quantity, true, balance.prior);
		const afterHolds = quote(balance.holds ?? []);
		// A provisional hold cannot earn a volume discount. Cover the peak with and without it.
		const standalone = price.pricingModel === "volume" && balance.holds?.length ? quote([]) : 0n;
		return {
			currency: price.currency,
			spendMinorDelta: String(afterHolds > standalone ? afterHolds : standalone),
		};
	}
	if (price?.pricingModel !== "volume") {
		// Monotone prices can quote the next hold after the quantities already reserved.
		return meterLimitSpendDelta(
			meterLimit,
			{
				...balance,
				consumed: unitsToDecimal(
					decimalToUnits(balance.consumed, scale) + decimalToUnits(balance.held, scale),
					scale,
				),
			},
			quantity,
		);
	}
	const currentUnits = decimalToUnits(balance.consumed, scale);
	const lastUnits = currentUnits + decimalToUnits(quantity, scale);
	const includedUnits = decimalToUnits(meterLimit.limit, scale);
	const current = calculateMeteredOverageCharge(meterLimit, balance.consumed).amountMinor;
	let maximum = current;
	const candidates = [lastUnits];
	for (const tier of price.tiers) {
		if (tier.upToQuantity === null) continue;
		const boundary = includedUnits + decimalToUnits(tier.upToQuantity, scale);
		if (boundary > currentUnits && boundary < lastUnits) candidates.push(boundary);
	}
	// Charges and rounding are monotone within each tier, so interval endpoints contain the peak.
	for (const candidate of candidates) {
		const charge = calculateMeteredOverageCharge(
			meterLimit,
			unitsToDecimal(candidate, scale),
		).amountMinor;
		if (charge > maximum) maximum = charge;
	}
	return { spendMinorDelta: (maximum - current).toString(), currency: price.currency };
}

export function calculateMeteredOverageCharge(
	meterLimit: MeterLimitDecision,
	usageQuantity: string,
) {
	const price = meterLimit.overagePrice;
	if (price === null) {
		return calculateUsageCharge({
			usageQuantity,
			includedQuantity: meterLimit.limit,
			billingUnits: "1",
			unitAmountMinor: 0n,
			scale: meterLimit.feature.credit_scale,
		});
	}
	return price.pricingModel === "flat"
		? calculateUsageCharge({
				usageQuantity,
				includedQuantity: meterLimit.limit,
				billingUnits: price.billingUnits,
				unitAmountMinor: price.unitAmountMinor,
				scale: meterLimit.feature.credit_scale,
			})
		: calculateTieredUsageCharge({
				usageQuantity,
				includedQuantity: meterLimit.limit,
				billingUnits: price.billingUnits,
				pricingModel: price.pricingModel,
				tiers: price.tiers,
				scale: meterLimit.feature.credit_scale,
			});
}

export async function checkMeterLimit(
	executor: QueryExecutor,
	projectId: string,
	customerId: string | null,
	entityId: string | null,
	meterLimit: MeterLimitDecision,
	quantity: string,
): Promise<MeteringDecision> {
	assertMeterLimitScopeResolved(meterLimit);
	const balance = await readMeterLimitBalance(
		executor,
		projectId,
		customerId,
		entityId,
		meterLimit,
	);
	const allowed = meterLimitAllows(meterLimit, balance, quantity);
	return {
		allowed,
		reason: allowed ? "allowed" : "insufficient_balance",
		requestedQuantity: quantity,
		walletQuantity: quantity,
		balance,
		rateCard: rateReceipt({ ...directRate(meterLimit.feature), pricing: meterLimit.pricing }),
		eligiblePurchaseActions: allowed ? [] : await purchaseActions(executor, projectId),
		control: null,
	};
}

export interface LockedMeterLimitWindow {
	/** The scope set's write row, which this write increments or reserves on. */
	window: UsageWindowRow;
	/** The usage and active holds the whole scope set counts, and the scope it counts them in. */
	usage: string;
	held: string;
	scope: MeterLimitScope;
	balance: MeteringBalance;
	spendBalance: SpendBalance;
	decision: MeteringDecision;
}

interface MeterLimitWindowInput {
	projectId: string;
	customerId: string;
	entityId: string | null;
	filterKey: string | null;
	meterLimit: MeterLimitDecision;
	quantity: string;
}

/**
 * Serializes the account's spend on the feature, then finds or creates the write row of the scope
 * set the declared scope gives this write. The spend lock covers every row of the feature, so the
 * scope set's sum read under it stays exact until the write commits.
 */
export async function lockMeterLimitWindow(
	executor: QueryExecutor,
	input: MeterLimitWindowInput,
): Promise<LockedMeterLimitWindow> {
	assertMeterLimitScopeResolved(input.meterLimit);
	await lockMeterLimitSpend(
		executor,
		input.projectId,
		input.customerId,
		featureId(input.meterLimit.feature),
	);
	const scoped = await meterLimitScope(
		executor,
		input.projectId,
		input.customerId,
		input.entityId,
		input.meterLimit,
	);
	const window = await upsertUsageWindow(executor, { ...input, selector: scoped.selector });
	const { usage, held } = await readScopeSetExposure(executor, scoped.window, scoped.selector);
	const balance = meterLimitBalance(input.meterLimit, usage, held, scoped.selector.scope);
	const decision = await checkMeterLimitFromBalance(
		executor,
		input.projectId,
		input.meterLimit,
		input.quantity,
		balance,
	);
	const spendBalance = await readMeterLimitSpendBalance(
		executor,
		input.projectId,
		input.customerId,
		input.meterLimit,
	);
	return { window, usage, held, scope: scoped.selector.scope, balance, spendBalance, decision };
}

/** Applies an allowed, control-cleared consume to the window locked by `lockMeterLimitWindow`. */
export async function applyMeterLimitConsumption(
	executor: QueryExecutor,
	locked: LockedMeterLimitWindow,
	input: MeterLimitWindowInput & {
		operation: "consume" | "track";
		occurredAt: Date | null;
		metadata: Record<string, unknown>;
		projectionKey: string;
	},
): Promise<ConsumeUsageResult> {
	if (!locked.decision.allowed) {
		return { ...locked.decision, usageEventId: null, recordedAt: null, deductions: [] };
	}
	const { window } = locked;
	const updated = await executeOne<{ usage: unknown }>(
		executor,
		drizzleSql`
			UPDATE usage_windows
			SET usage = usage + ${input.quantity}::numeric, updated_at = now()
			WHERE project_id = ${input.projectId}
				AND id = ${String(window.id)}::bigint
				AND (
					${input.meterLimit.overagePolicy} = 'allowed'
					OR ${input.meterLimit.unlimited}::boolean
					OR usage + ${input.quantity}::numeric <= ${input.meterLimit.limit}::numeric
				)
			RETURNING usage
		`,
	);
	if (updated === null) {
		throw new Error("Usage-window deduction lost its scope lock");
	}
	const scale = input.meterLimit.feature.credit_scale;
	const usageAfter = unitsToDecimal(
		decimalToUnits(locked.usage, scale) + decimalToUnits(input.quantity, scale),
		scale,
	);
	const rate = { ...directRate(input.meterLimit.feature), pricing: input.meterLimit.pricing };
	const event = await insertUsageEvent(executor, {
		projectId: input.projectId,
		customerId: input.customerId,
		entityId: input.entityId,
		rate,
		operation: input.operation,
		quantity: input.quantity,
		walletQuantity: input.quantity,
		occurredAt: input.occurredAt,
		reservationId: null,
		filterKey: input.filterKey,
		deductions: [],
		metadata: {
			...input.metadata,
			usageWindowId: String(window.id),
			usageWindowStartAt: toIso(window.window_start_at),
			usageWindowEndAt: toIso(window.window_end_at),
		},
	});
	await appendPriceEntry(
		executor,
		input.projectId,
		String(window.id),
		event.id,
		input.quantity,
		rate.pricing,
		closingState(locked.spendBalance, input.meterLimit, input.quantity),
	);
	await recordLateUsageAdjustment(executor, {
		projectId: input.projectId,
		window,
		usageEventId: event.id,
		usageEventRecordedAtExact: event.recorded_at_exact,
		quantity: input.quantity,
		now: await readAccountingClock(executor),
	});
	await incrementRollup(executor, {
		projectId: input.projectId,
		customerId: input.customerId,
		entityId: input.entityId,
		meterFeatureId: featureId(input.meterLimit.feature),
		quantity: input.quantity,
		walletQuantity: input.quantity,
		recordedAt: event.recorded_at,
	});
	await enqueueMeteringProjection(executor, input.projectId, input.customerId, input.projectionKey);
	return {
		...locked.decision,
		balance: meterLimitBalance(input.meterLimit, usageAfter, locked.held, locked.scope),
		usageEventId: event.id,
		recordedAt: toIso(event.recorded_at),
		recordedAtExact: event.recorded_at_exact,
		deductions: [],
	};
}

export async function reserveMeterLimit(
	executor: QueryExecutor,
	input: {
		projectId: string;
		customerId: string;
		entityId: string | null;
		filterKey: string | null;
		meterLimit: MeterLimitDecision;
		quantity: string;
		expiresInSeconds: number;
		projectionKey: string;
	},
): Promise<ReservationResult> {
	const { window, usage, held, scope, spendBalance, decision } = await lockMeterLimitWindow(
		executor,
		input,
	);
	if (!decision.allowed) {
		return {
			...decision,
			reservationId: null,
			status: null,
			expiresAt: null,
			deductions: [],
		};
	}
	// These provisional timestamps remain private until admission and all its writes finish.
	const reservation = await executeOne<{ id: string }>(
		executor,
		drizzleSql`
			INSERT INTO reservations (
				project_id,
				customer_id,
				entity_id,
				usage_window_id,
				usage_window_start_at,
				usage_window_end_at,
				filter_key,
				meter_feature_id,
				wallet_feature_id,
				rate_card_path,rating_trace,
				requested_quantity,
				held_quantity,
				effective_at,
				expires_at
			)
			SELECT
				${input.projectId},
				${input.customerId},
				${input.entityId}::bigint,
				${String(window.id)}::bigint,
				${toIso(window.window_start_at)},
				${toIso(window.window_end_at)},
				${input.filterKey},
				${featureId(input.meterLimit.feature)},
				${featureId(input.meterLimit.feature)},
				'direct',${input.meterLimit.pricing ? jsonb(input.meterLimit.pricing) : null},
				${input.quantity}::numeric,
				${input.quantity}::numeric,
				now(),
				now() + (${input.expiresInSeconds}::integer * interval '1 second')
			RETURNING id
		`,
	);
	if (reservation === null) throw new Error("Meter-limit reservation could not be persisted");
	const spend = meterLimitReservationSpend(input.meterLimit, spendBalance, input.quantity);
	const controlDenial = await holdControls(
		executor,
		{
			projectId: input.projectId,
			customerId: input.customerId,
			entityId: input.entityId,
			featureId: featureId(input.meterLimit.feature),
			featureKey: input.meterLimit.feature.key,
			usageDelta: input.quantity,
			...spend,
		},
		reservation.id,
	);
	if (controlDenial !== null) {
		await executeOne(
			executor,
			drizzleSql`
				DELETE FROM reservations
				WHERE project_id = ${input.projectId} AND id = ${reservation.id}
				RETURNING id
			`,
		);
		return {
			...controlDeniedDecision(decision, controlDenial),
			reservationId: null,
			status: null,
			expiresAt: null,
			deductions: [],
		};
	}
	await enqueueMeteringProjection(executor, input.projectId, input.customerId, input.projectionKey);
	const expiresAt = await startReservationLifetime(
		executor,
		input.projectId,
		reservation.id,
		input.expiresInSeconds,
	);
	return {
		...decision,
		balance: meterLimitBalance(
			input.meterLimit,
			usage,
			unitsToDecimal(
				decimalToUnits(held, input.meterLimit.feature.credit_scale) +
					decimalToUnits(input.quantity, input.meterLimit.feature.credit_scale),
				input.meterLimit.feature.credit_scale,
			),
			scope,
		),
		reservationId: reservation.id,
		status: "active",
		expiresAt: expiresAt.toISOString(),
		deductions: [],
	};
}

/** Start the lifetime only after every admission, hold and projection lock has been acquired. */
export async function startReservationLifetime(
	executor: QueryExecutor,
	projectId: string,
	reservationId: string,
	expiresInSeconds: number,
): Promise<Date> {
	const effectiveAt = await readAccountingClock(executor);
	const expiresAt = new Date(effectiveAt.getTime() + expiresInSeconds * 1000);
	const reservation = await executeOne<{ id: string }>(
		executor,
		drizzleSql`
			UPDATE reservations
			SET effective_at = ${effectiveAt.toISOString()}::timestamptz,
				expires_at = ${expiresAt.toISOString()}::timestamptz
			WHERE project_id = ${projectId} AND id = ${reservationId} AND status = 'active'
			RETURNING id
		`,
	);
	if (reservation === null) throw new Error("Admitted reservation could not be timestamped");
	return expiresAt;
}

async function checkMeterLimitFromBalance(
	executor: QueryExecutor,
	projectId: string,
	meterLimit: MeterLimitDecision,
	quantity: string,
	balance: MeteringBalance,
): Promise<MeteringDecision> {
	const allowed = meterLimitAllows(meterLimit, balance, quantity);
	return {
		allowed,
		reason: allowed ? "allowed" : "insufficient_balance",
		requestedQuantity: quantity,
		walletQuantity: quantity,
		balance,
		rateCard: rateReceipt({ ...directRate(meterLimit.feature), pricing: meterLimit.pricing }),
		eligiblePurchaseActions: allowed ? [] : await purchaseActions(executor, projectId),
		control: null,
	};
}

/**
 * The limit's balance for usage of `entityId`: what its scope set counts, whatever filters callers
 * send. Filters never create capacity; they stay on usage events for reporting.
 */
export async function readMeterLimitBalance(
	executor: QueryExecutor,
	projectId: string,
	customerId: string | null,
	entityId: string | null,
	meterLimit: MeterLimitDecision,
): Promise<MeteringBalance> {
	if (customerId === null) return meterLimitBalance(meterLimit, "0");
	const scoped = await meterLimitScope(executor, projectId, customerId, entityId, meterLimit);
	const { usage, held } = await readScopeSetExposure(executor, scoped.window, scoped.selector);
	return meterLimitBalance(meterLimit, usage, held, scoped.selector.scope);
}

/** Matches invoice rating: one allowance across every entity/filter in the purchased period. */
export async function readMeterLimitSpendBalance(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
	meterLimit: MeterLimitDecision,
	excludeReservationId: string | null = null,
	correction = false,
): Promise<SpendBalance> {
	if (meterLimit.overagePrice === null) return meterLimitBalance(meterLimit, "0");
	if (meterLimit.subscriptionId === null || meterLimit.planItemId === null) {
		throw new Error("Meter-limit spend balance requires a subscription and plan item");
	}
	const row = await executeOne<{ usage: unknown; held: unknown; prior: PriceState | null }>(
		executor,
		drizzleSql`
		SELECT COALESCE(sum(w.usage), 0)::text AS usage,
 (array_agg(last_entry.closing_state ORDER BY last_entry.id DESC NULLS LAST))[1] AS prior,
			COALESCE(sum(h.held), 0)::text AS held
		FROM usage_windows w
 LEFT JOIN LATERAL (SELECT e.id,e.closing_state FROM usage_price_entries e WHERE e.project_id=w.project_id AND e.window_id=w.id AND ${!!meterLimit.overagePrice.policy} ORDER BY e.id DESC LIMIT 1) last_entry ON true
		LEFT JOIN LATERAL (
			SELECT sum(r.held_quantity) AS held FROM reservations r
			WHERE r.project_id = w.project_id AND r.usage_window_id = w.id
				AND r.status = 'active' AND r.expires_at > now()
				AND (${excludeReservationId}::uuid IS NULL OR r.id <> ${excludeReservationId}::uuid)
		) h ON true
		WHERE w.project_id = ${projectId} AND w.customer_id = ${customerId}
			AND w.subscription_id = ${meterLimit.subscriptionId}::uuid
			AND w.anchor_plan_item_id = ${meterLimit.planItemId}::bigint
			AND w.window_start_at = ${meterLimit.windowStartAt.toISOString()}::timestamptz
			AND w.window_end_at = ${meterLimit.windowEndAt.toISOString()}::timestamptz
	`,
	);
	const balance = meterLimitBalance(meterLimit, row?.usage ?? "0", row?.held ?? "0");
	if (!meterLimit.overagePrice.policy) return balance;
	// The feature lock serializes commits across all scopes. A correction reduces usage,
	// invalidating the last checkpoint until the next append reconstructs it.
	const previous = row?.prior;
	const valid =
		previous && decimalToUnits(previous.usageQuantity, 9) === decimalToUnits(balance.consumed, 9);
	const entries =
		!correction && (valid || balance.consumed === "0")
			? []
			: await readPriceEntries(
					executor,
					projectId,
					meterLimit.subscriptionId,
					meterLimit.planItemId,
					meterLimit.windowStartAt,
					meterLimit.windowEndAt,
				);
	if (correction) return { ...balance, entries };
	const prior = valid
		? previous
		: priceEntries(meterLimit.overagePrice, meterLimit.limit, entries).state;
	const holds =
		balance.held === "0" || excludeReservationId
			? []
			: await executeRows<RatedEntry>(
					executor,
					drizzleSql`
 SELECT r.id AS "eventId",r.held_quantity::text AS quantity,r.rating_trace AS pricing
 FROM usage_windows w JOIN reservations r ON r.project_id=w.project_id AND r.usage_window_id=w.id
 WHERE w.project_id=${projectId} AND w.subscription_id=${meterLimit.subscriptionId}::uuid AND w.anchor_plan_item_id=${meterLimit.planItemId}::bigint
 AND w.window_start_at=${meterLimit.windowStartAt.toISOString()}::timestamptz AND w.window_end_at=${meterLimit.windowEndAt.toISOString()}::timestamptz
 AND r.status='active' AND r.expires_at>now() ORDER BY r.created_at,r.id`,
				);
	return { ...balance, prior, holds };
}
function closingState(balance: SpendBalance, limit: MeterLimitDecision, quantity: string) {
	if (!limit.overagePrice || !limit.pricing || !balance.prior) return;
	return priceEntries(
		limit.overagePrice,
		limit.limit,
		[{ eventId: "", quantity, pricing: limit.pricing }],
		balance.prior,
	).state;
}

/** Also protects windows that do not exist yet when another filter/entity starts consuming. */
export async function lockMeterLimitSpend(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
	meterFeatureId: string,
): Promise<void> {
	await executeRows(
		executor,
		drizzleSql`
		SELECT pg_advisory_xact_lock(hashtextextended(${`meter-spend:${projectId}:${customerId}:${meterFeatureId}`}, 0))
	`,
	);
}

/**
 * Finds or creates the scope set's write row: the account row, the entity's row or the no-entity
 * bucket, written with no filter and the scope it counts for.
 */
async function upsertUsageWindow(
	executor: QueryExecutor,
	input: {
		projectId: string;
		customerId: string;
		meterLimit: MeterLimitDecision;
		selector: MeterLimitScopeSelector;
	},
): Promise<UsageWindowRow> {
	const row = await executeOne<UsageWindowRow>(
		executor,
		drizzleSql`
			INSERT INTO usage_windows (
				project_id,
				customer_id,
				entity_id,
				feature_id,
				filter_key,
				scope,
				subscription_id,
				anchor_plan_item_id,
				window_start_at,
				window_end_at,
				usage
			)
			VALUES (
				${input.projectId},
				${input.customerId},
				${input.selector.entityId}::bigint,
				${featureId(input.meterLimit.feature)},
				NULL,
				${input.selector.scope},
				${input.meterLimit.subscriptionId}::uuid,
				${input.meterLimit.planItemId}::bigint,
				${input.meterLimit.windowStartAt.toISOString()},
				${input.meterLimit.windowEndAt.toISOString()},
				0
			)
			ON CONFLICT (
				project_id,
				customer_id,
				feature_id,
				(COALESCE(entity_id, 0::bigint)),
				(COALESCE(filter_key, '' COLLATE "C")),
				(COALESCE(scope, '')),
				window_start_at,
				window_end_at
			)
			DO UPDATE SET updated_at = now()
			RETURNING id, window_start_at, window_end_at, usage, subscription_id, anchor_plan_item_id
		`,
	);
	if (row === null) throw new Error("Usage window could not be persisted");
	return row;
}

function meterLimitBalance(
	meterLimit: MeterLimitDecision,
	rawUsage: unknown,
	rawHeld: unknown = "0",
	scope: MeterLimitScope = meterLimit.scope,
): MeteringBalance {
	const scale = meterLimit.feature.credit_scale;
	const limit = decimalToUnits(meterLimit.limit, scale);
	const usage = decimalToUnits(databaseDecimal(rawUsage, "window usage", scale), scale);
	const held = decimalToUnits(databaseDecimal(rawHeld, "window holds", scale), scale);
	if (meterLimit.unlimited) {
		return {
			featureKey: meterLimit.feature.key,
			unit: meterLimit.feature.unit,
			scale,
			granted: null,
			consumed: unitsToDecimal(usage, scale),
			held: unitsToDecimal(held, scale),
			available: null,
			unlimited: true,
			breakdown: [],
			// An unlimited quota never resets, so it reports the scope its source covers but no
			// window: there is no point at which capacity returns.
			scope,
		};
	}
	const balance: MeteringBalance = {
		featureKey: meterLimit.feature.key,
		unit: meterLimit.feature.unit,
		scale,
		granted: unitsToDecimal(limit, scale),
		consumed: unitsToDecimal(usage, scale),
		held: unitsToDecimal(held, scale),
		available: unitsToDecimal(limit > usage + held ? limit - usage - held : 0n, scale),
		breakdown: [],
	};
	// An account no limit applies to holds none of the feature: there is no scope or window to
	// report, only the placeholder month a capped-at-nothing decision counts in.
	if (meterLimit.planItemId === null) return balance;
	return {
		...balance,
		scope,
		windowStartAt: meterLimit.windowStartAt.toISOString(),
		windowEndAt: meterLimit.windowEndAt.toISOString(),
	};
}

/**
 * Whether a meter limit lets `quantity` through: postpaid overage and an unlimited source never
 * deny, and a hard cap allows what its window still has available.
 */
function meterLimitAllows(
	meterLimit: MeterLimitDecision,
	balance: MeteringBalance,
	quantity: string,
): boolean {
	return (
		meterLimit.overagePolicy === "allowed" ||
		meterLimit.unlimited ||
		decimalToUnits(balance.available ?? "0", balance.scale) >=
			decimalToUnits(quantity, balance.scale)
	);
}

function directRate(feature: FeatureRow): RateDecision {
	return {
		meter: feature,
		wallet: feature,
		path: "direct",
		revision: null,
		revisionId: null,
		entryId: null,
		pricingModel: "flat",
		ratePerUnit: "1",
		tiers: [],
	};
}

interface RateCardRow {
	entry_id: string | number | bigint;
	revision_id: string | number | bigint;
	revision: number;
	pricing_model: "flat" | "graduated" | "volume";
	rating_policy?: RatingPolicy | null;
	rate_per_unit: unknown;
	wallet_id: string | number | bigint;
	wallet_key: string;
	wallet_unit: string;
	wallet_scale: number;
}

/**
 * The rate card the account's pinned catalog revisions price the meter with. Each subscription pins
 * the revision it was bought from, so an account can hold several: the base plan's revision prices
 * usage and an add-on bought from a later revision never re-prices it. Without a base plan whose
 * revision prices the meter, the newest add-on revision that does applies, and of several base
 * plans the newest.
 */
export function queryPinnedRateCard(
	executor: QueryExecutor,
	projectId: string,
	customerId: string | null,
	meter: FeatureRow,
): Promise<RateCardRow | null> {
	if (customerId === null) return Promise.resolve(null);
	return executeOne<RateCardRow>(
		executor,
		drizzleSql`
			SELECT
				rce.id AS entry_id,
				cr.id AS revision_id,
				cr.revision,
				rce.pricing_model,rce.rating_policy,
				rce.rate_per_unit,
				wallet.id AS wallet_id,
				wallet.key AS wallet_key,
				wallet.unit AS wallet_unit,
				wallet.credit_scale AS wallet_scale
			FROM subscriptions s
			LEFT JOIN plan_versions version
				ON version.project_id = s.project_id
				AND version.id = s.plan_version_id
			JOIN catalog_revisions cr
				ON cr.project_id = s.project_id
				AND cr.id = s.catalog_revision_id
			JOIN rate_card_entries rce
				ON rce.project_id = s.project_id
				AND rce.catalog_revision_id = s.catalog_revision_id
				AND rce.meter_feature_id = ${featureId(meter)}
			JOIN features wallet
				ON wallet.project_id = rce.project_id
				AND wallet.id = rce.wallet_feature_id
			WHERE s.project_id = ${projectId}
				AND s.customer_id = ${customerId}
				AND s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
				AND (s.expires_at IS NULL OR s.expires_at > now())
			-- A subscription without a plan version is a base purchase, as everywhere else.
			ORDER BY COALESCE(version.plan_kind, 'base') = 'base' DESC, cr.revision DESC
			LIMIT 1
		`,
	);
}

export function queryAdditiveRateCard(
	executor: QueryExecutor,
	projectId: string,
	meter: FeatureRow,
): Promise<RateCardRow | null> {
	return executeOne<RateCardRow>(
		executor,
		drizzleSql`
			SELECT
				rce.id AS entry_id,
				cr.id AS revision_id,
				cr.revision,
				rce.pricing_model,rce.rating_policy,
				rce.rate_per_unit,
				wallet.id AS wallet_id,
				wallet.key AS wallet_key,
				wallet.unit AS wallet_unit,
				wallet.credit_scale AS wallet_scale
			FROM projects p
			JOIN catalog_revisions cr
				ON cr.project_id = p.id
				AND cr.id = p.published_catalog_revision_id
			JOIN rate_card_entries rce
				ON rce.project_id = cr.project_id
				AND rce.catalog_revision_id = cr.id
				AND rce.meter_feature_id = ${featureId(meter)}
			JOIN features wallet
				ON wallet.project_id = rce.project_id
				AND wallet.id = rce.wallet_feature_id
			WHERE p.id = ${projectId}
			LIMIT 1
		`,
	);
}

export function queryPurchasedRevision(
	executor: QueryExecutor,
	projectId: string,
	customerId: string | null,
): Promise<boolean> {
	if (customerId === null) return Promise.resolve(false);
	return executeOne<{ id: string }>(
		executor,
		drizzleSql`
            SELECT id FROM subscriptions WHERE project_id=${projectId} AND customer_id=${customerId}
            AND catalog_revision_id IS NOT NULL AND status IN ('active','grace_period','billing_retry','cancelled')
            AND (expires_at IS NULL OR expires_at>clock_timestamp()) LIMIT 1
        `,
	).then((row) => row !== null);
}

function queryDirectPricing(
	executor: QueryExecutor,
	projectId: string,
	meter: FeatureRow,
): Promise<boolean> {
	return executeOne<{ direct: boolean }>(
		executor,
		drizzleSql`
			SELECT EXISTS (
				SELECT 1
				FROM plan_items pi
				WHERE pi.project_id = ${projectId}
					AND pi.feature_id = ${featureId(meter)}
					AND pi.item_kind = 'allocation'
				UNION ALL
				SELECT 1
				FROM rate_card_entries rce
				WHERE rce.project_id = ${projectId}
					AND rce.wallet_feature_id = ${featureId(meter)}
			) AS direct
		`,
	).then((row) => row?.direct === true);
}

/**
 * Whether usage ever spends allocations of this feature, as rate resolution decides: a rate card's
 * wallet is spent by the meters it prices, and a feature a plan allocates is spent directly unless
 * the published catalog prices it as a meter, whose usage then charges the card's wallet instead.
 */
export async function featureSpentByUsage(
	executor: QueryExecutor,
	projectId: string,
	feature: FeatureRow,
): Promise<boolean> {
	const row = await executeOne<{ wallet: boolean; allocated: boolean; priced: boolean }>(
		executor,
		drizzleSql`
			SELECT
				EXISTS (
					SELECT 1 FROM rate_card_entries rce
					WHERE rce.project_id = ${projectId} AND rce.wallet_feature_id = ${featureId(feature)}
				) AS wallet,
				EXISTS (
					SELECT 1 FROM plan_items pi
					WHERE pi.project_id = ${projectId}
						AND pi.feature_id = ${featureId(feature)}
						AND pi.item_kind = 'allocation'
				) AS allocated,
				EXISTS (
					SELECT 1
					FROM projects p
					JOIN rate_card_entries rce
						ON rce.project_id = p.id
						AND rce.catalog_revision_id = p.published_catalog_revision_id
						AND rce.meter_feature_id = ${featureId(feature)}
					WHERE p.id = ${projectId}
				) AS priced
		`,
	);
	return row !== null && (row.wallet || (row.allocated && !row.priced));
}

export async function resolveRateDecision(
	executor: QueryExecutor,
	projectId: string,
	customerId: string | null,
	featureKey: string,
	meter?: FeatureRow,
): Promise<RateDecision> {
	const feature = meter ?? (await requireMeteredFeature(executor, projectId, featureKey));
	return await rateDecision(executor, projectId, feature, {
		pinned: await queryPinnedRateCard(executor, projectId, customerId, feature),
		additive: () => queryAdditiveRateCard(executor, projectId, feature),
		purchased: () => queryPurchasedRevision(executor, projectId, customerId),
	});
}

/** Rate resolution from prefetched rows; lazy members are read only when the path needs them. */
export async function rateDecision(
	executor: QueryExecutor,
	projectId: string,
	meter: FeatureRow,
	prefetched: {
		pinned: RateCardRow | null;
		additive: RateCardRow | null | (() => Promise<RateCardRow | null>);
		purchased: boolean | (() => Promise<boolean>);
	},
): Promise<RateDecision> {
	if (prefetched.pinned !== null) {
		return await rateDecisionFromRow(executor, projectId, meter, prefetched.pinned, "pinned");
	}
	const additive =
		typeof prefetched.additive === "function" ? await prefetched.additive() : prefetched.additive;
	if (additive !== null) {
		const purchased =
			typeof prefetched.purchased === "function"
				? await prefetched.purchased()
				: prefetched.purchased;
		if (purchased)
			throw new BillingError(
				"The purchased revision does not price this meter; activate a fixed rate revision before use",
				"METER_RATE_NOT_ACTIVATED",
				409,
			);
		return await rateDecisionFromRow(executor, projectId, meter, additive, "additive");
	}
	if (!(await queryDirectPricing(executor, projectId, meter))) {
		throw new BillingError(
			`No published rate card or wallet allocation prices feature ${meter.key}`,
			"METERING_CONFIGURATION_ERROR",
			409,
			{ classification: "persistence_conflict" },
		);
	}
	return {
		meter,
		wallet: meter,
		path: "direct",
		revision: null,
		revisionId: null,
		entryId: null,
		pricingModel: "flat",
		ratePerUnit: "1",
		tiers: [],
	};
}

async function rateDecisionFromRow(
	executor: QueryExecutor,
	projectId: string,
	meter: FeatureRow,
	row: {
		entry_id: string | number | bigint;
		revision_id: string | number | bigint;
		revision: number;
		pricing_model: "flat" | "graduated" | "volume";
		rating_policy?: RatingPolicy | null;
		rate_per_unit: unknown;
		wallet_id: string | number | bigint;
		wallet_key: string;
		wallet_unit: string;
		wallet_scale: number;
	},
	path: "pinned" | "additive",
): Promise<RateDecision> {
	const entryId = String(row.entry_id);
	return {
		meter,
		wallet: {
			id: row.wallet_id,
			key: row.wallet_key,
			unit: row.wallet_unit,
			credit_scale: row.wallet_scale,
			kind: "metered",
			meter_kind: "consumable",
			filter_dimensions: [],
		},
		path,
		revision: row.revision,
		revisionId: String(row.revision_id),
		entryId,
		ratingPolicy: row.rating_policy,
		pricingModel: row.pricing_model,
		ratePerUnit: databaseDecimal(row.rate_per_unit, "rate per unit", 18),
		tiers:
			row.pricing_model !== "flat" ? await readRateCardTiers(executor, projectId, entryId) : [],
	};
}

async function readRateCardTiers(
	executor: QueryExecutor,
	projectId: string,
	entryId: string,
): Promise<RateCardTier[]> {
	const rows = await executeRows<{ up_to_quantity: unknown; rate_per_unit: unknown }>(
		executor,
		drizzleSql`
			SELECT up_to_quantity::text AS up_to_quantity, rate_per_unit::text AS rate_per_unit
			FROM rate_card_tiers
			WHERE project_id = ${projectId} AND rate_card_entry_id = ${entryId}::bigint
			ORDER BY ordinal
		`,
	);
	return rows.map((row) => ({
		upToQuantity: row.up_to_quantity === null ? null : String(row.up_to_quantity),
		ratePerUnit: databaseDecimal(row.rate_per_unit, "tier rate per unit", 18),
	}));
}

export async function calculateWalletQuantity(
	_executor: QueryExecutor,
	rate: RateDecision,
	quantity: string,
	hold = false,
): Promise<string> {
	return calculateRateCardQuantity({
		rating: rate.path === "direct" ? undefined : rate.pricing,
		hold,
		quantity,
		pricingModel: rate.pricingModel,
		ratePerUnit: rate.ratePerUnit,
		tiers: rate.tiers,
		meterScale: rate.meter.credit_scale,
		walletScale: rate.wallet.credit_scale,
	});
}

export function validateFilters(
	feature: FeatureRow,
	filters: Record<string, string | number | boolean> | undefined,
): void {
	if (filters === undefined) {
		return;
	}
	const allowed = new Set(feature.filter_dimensions);
	for (const key of Object.keys(filters)) {
		if (!allowed.has(key)) {
			throw new InvalidRequestError(`Filter dimension ${key} is not declared for ${feature.key}`);
		}
	}
}

/**
 * The usage window key for a set of filter values. Values are compared as text, so `{ model: 1 }`
 * and `{ model: "1" }`, or `true` and `"true"`, count in the same window.
 */
export function canonicalFilterKey(
	filters: Record<string, string | number | boolean> | undefined,
): string | null {
	if (filters === undefined || Object.keys(filters).length === 0) return null;
	return sha256Hex(
		stableJson(
			Object.fromEntries(Object.entries(filters).map(([key, value]) => [key, String(value)])),
		),
	);
}

export async function findCustomer(
	executor: QueryExecutor,
	projectId: string,
	billingAccountId: string,
): Promise<{ id: string } | null> {
	const normalized = billingAccountId.trim();
	if (normalized === "") {
		throw new InvalidRequestError("billingAccountId is required");
	}
	return await executeOne<{ id: string }>(
		executor,
		drizzleSql`
			SELECT id
			FROM customers
			WHERE project_id = ${projectId}
				AND billing_account_id = ${normalized}
			LIMIT 1
		`,
	);
}

export async function resolveEntityId(
	executor: QueryExecutor,
	projectId: string,
	customerId: string | null,
	externalEntityId: string | null | undefined,
	forWrite = false,
): Promise<string | null> {
	const normalized = externalEntityId?.trim();
	if (normalized === undefined || normalized === "") return null;
	if (customerId === null) {
		throw new NotFoundBillingError(
			`Entity ${normalized} was not found for the billing account`,
			"ENTITY_NOT_FOUND",
		);
	}
	const row = await executeOne<{ id: string | number | bigint }>(
		executor,
		drizzleSql`
			SELECT id
			FROM entities
			WHERE project_id = ${projectId}
				AND customer_id = ${customerId}
				AND external_id = ${normalized} AND archived_at IS NULL
			LIMIT 1 ${forWrite ? drizzleSql`FOR SHARE` : drizzleSql``}
		`,
	);
	if (row === null) {
		throw new NotFoundBillingError(
			`Entity ${normalized} was not found for the billing account`,
			"ENTITY_NOT_FOUND",
		);
	}
	return String(row.id);
}

export async function enqueueMeteringProjection(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
	_projectionKey: string,
): Promise<void> {
	await enqueueUsageProjection(executor, { projectId, customerId });
}

export async function validateOccurredAt(
	executor: QueryExecutor,
	projectId: string,
	occurredAt: Date | null,
): Promise<void> {
	if (occurredAt === null) return;
	if (Number.isNaN(occurredAt.getTime())) {
		throw new InvalidRequestError("occurredAt must be a valid timestamp");
	}
	const row = await executeOne<{ allowed: boolean; max_skew_seconds: number }>(
		executor,
		drizzleSql`
			SELECT
				abs(extract(epoch FROM (${occurredAt.toISOString()}::timestamptz - now())))
					<= COALESCE(settings.occurred_at_max_skew_seconds, 300) AS allowed,
				COALESCE(settings.occurred_at_max_skew_seconds, 300) AS max_skew_seconds
			FROM (SELECT 1) singleton
			LEFT JOIN metering_settings settings ON settings.project_id = ${projectId}
		`,
	);
	if (row?.allowed !== true) {
		throw new InvalidRequestError(
			`occurredAt exceeds the configured ${row?.max_skew_seconds ?? 300} second clock skew`,
		);
	}
}

/**
 * The account's balance of a feature: its live allocations, plus what its plan grants give in
 * windows no write has created yet (see `readPendingAllowances`), as the account's next write will
 * leave them: a default-plan allowance that write ends is left out. A null account is one Quotum
 * has not recorded yet, which holds only the default plan it would start on its first write. The
 * breakdown lists allocations; a pending allowance counts in the totals only.
 */
export async function readBalance(
	executor: QueryExecutor,
	projectId: string,
	customerId: string | null,
	feature: FeatureRow,
	entityId: string | null = null,
): Promise<FiniteMeteringBalance> {
	const [listed, pending] = await Promise.all([
		customerId === null
			? Promise.resolve<AllocationRow[]>([])
			: readAllocationRows(executor, projectId, customerId, feature, entityId),
		readPendingAllowances(executor, projectId, customerId, featureId(feature)),
	]);
	const { rows, remaining } = reopenListedAllowances(listed, pending);
	const balance = rows.length === 0 ? emptyBalance(feature) : balanceFromRows(feature, rows);
	return withPendingAllowances(balance, feature.credit_scale, remaining);
}

/**
 * Counts an ended allowance the account's next write reopens (see `PendingAllowance.reopens`) as
 * that write leaves it: when the row is listed because it still backs an open hold, it reads as
 * open again, with its use and hold kept and its window's expiry, instead of a second allowance
 * beside it. The pending allowances left over still add to the totals.
 */
export function reopenListedAllowances(
	listed: readonly AllocationRow[],
	pending: readonly PendingAllowance[],
): { rows: AllocationRow[]; remaining: PendingAllowance[] } {
	const reopening = new Map(
		pending.flatMap((allowance) =>
			allowance.reopens === null ? [] : [[allowance.reopens, allowance] as const],
		),
	);
	const reopened = new Set<string>();
	const rows = listed.map((row) => {
		const allowance = reopening.get(String(row.id));
		if (allowance === undefined) return row;
		reopened.add(String(row.id));
		return { ...row, closed: false, expires_at: allowance.expiresAt };
	});
	return {
		rows,
		remaining: pending.filter(
			(allowance) => allowance.reopens === null || !reopened.has(allowance.reopens),
		),
	};
}

/** Adds allowances no write has created yet to a balance's totals. */
export function withPendingAllowances(
	balance: FiniteMeteringBalance,
	scale: number,
	pending: readonly WindowAllocation[],
): FiniteMeteringBalance {
	if (pending.length === 0) return balance;
	const units = (value: string, label: string) =>
		decimalToUnits(databaseDecimal(value, label, scale), scale);
	let granted = units(balance.granted, "balance granted");
	let consumed = units(balance.consumed, "balance consumed");
	let held = units(balance.held, "balance held");
	for (const allowance of pending) {
		granted +=
			units(allowance.quantity, "pending allowance") -
			units(allowance.reversed, "pending allowance reversed");
		consumed += units(allowance.consumed, "pending allowance consumed");
		held += units(allowance.held, "pending allowance held");
	}
	return {
		...balance,
		granted: unitsToDecimal(granted, scale),
		consumed: unitsToDecimal(consumed, scale),
		held: unitsToDecimal(held, scale),
		available: unitsToDecimal(granted > consumed + held ? granted - consumed - held : 0n, scale),
	};
}

async function readAllocationRows(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
	feature: FeatureRow,
	entityId: string | null,
): Promise<AllocationRow[]> {
	return await executeRows<AllocationRow>(
		executor,
		allocationRowsSql(projectId, customerId, featureId(feature), entityId),
	);
}

/**
 * The allocations of a customer's wallet feature with the quantity open reservations hold from
 * each. It is a function of its own so a test can plan the statement every balance read runs.
 */
export function allocationRowsSql(
	projectId: string,
	customerId: string,
	walletFeatureId: string,
	entityId: string | null,
): DrizzleSQL {
	// A closed allocation (reversed, expired, or a default-plan allowance the next write ends) is
	// listed only while an open reservation still holds part of it: the hold settles from it, so it
	// stays visible until then, though none of the allocation is available.
	//
	// The open holds are summed from the customer's active reservations, which the partial
	// `idx_billing_reservations_customer_active` reaches directly, probing each one's hold rows by
	// primary key. Reading `reservation_allocations` by allocation instead visits every hold the
	// allocation ever had, settled ones included. The lateral's `OFFSET 0` keeps the planner from
	// turning that probe into a hash join: a customer whose reservations are mostly settled looks
	// like one with thousands open, and the hash join would read every hold in the project.
	return drizzleSql`
			SELECT allocation.id, allocation.quantity, allocation.reversed_quantity,
				allocation.consumed_quantity, COALESCE(open_holds.held_quantity, 0) AS held_quantity,
				state.closed,
				allocation.source_kind,
				allocation.source_key, allocation.expires_at, allocation.created_at,
				allocation.reversed_at, entity.external_id AS entity_external_id,
				allocation.rollover_origin_allocation_id, allocation.carry_over_origin_allocation_id,
				allocation.rollover_policy_revision,
				allocation.period_start_at, allocation.period_end_at
			FROM balance_allocations allocation
			LEFT JOIN entities entity
				ON entity.project_id = allocation.project_id AND entity.id = allocation.entity_id
			LEFT JOIN (
				SELECT held.allocation_id, sum(held.held_quantity - held.consumed_quantity) AS held_quantity
				FROM reservations r
				CROSS JOIN LATERAL (
					SELECT hold.allocation_id, hold.held_quantity, hold.consumed_quantity
					FROM reservation_allocations hold
					WHERE hold.project_id = r.project_id AND hold.reservation_id = r.id
					OFFSET 0
				) held
				WHERE r.project_id = ${projectId}
					AND r.customer_id = ${customerId}
					AND r.status = 'active'
					AND r.expires_at > clock_timestamp()
				GROUP BY held.allocation_id
			) open_holds ON open_holds.allocation_id = allocation.id
			CROSS JOIN LATERAL (
				SELECT (
					allocation.reversed_at IS NOT NULL
					OR (allocation.expires_at IS NOT NULL AND allocation.expires_at <= now())
					OR ${defaultPlanAllowanceEndingSql(projectId, drizzleSql`allocation`)}
				) AS closed
			) state
			WHERE allocation.project_id = ${projectId}
				AND allocation.customer_id = ${customerId}
				AND allocation.feature_id = ${walletFeatureId}
				AND (allocation.entity_id IS NULL OR allocation.entity_id = ${entityId}::bigint)
				AND (NOT state.closed OR COALESCE(open_holds.held_quantity, 0) > 0)
			ORDER BY ${allocationSpendOrderSql(drizzleSql`allocation`)}
		`;
}

export function emptyBalance(feature: FeatureRow): FiniteMeteringBalance {
	return {
		featureKey: feature.key,
		unit: feature.unit,
		scale: feature.credit_scale,
		granted: "0",
		consumed: "0",
		held: "0",
		available: "0",
		breakdown: [],
	};
}

export async function lockAllocations(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
	feature: FeatureRow,
	entityId: string | null,
): Promise<AllocationRow[]> {
	return await executeRows<AllocationRow>(
		executor,
		drizzleSql`
			SELECT
					allocation.id,
					allocation.quantity,
					allocation.reversed_quantity,
					allocation.consumed_quantity,
					allocation.held_quantity,
					allocation.source_kind,
					allocation.source_key,
					allocation.expires_at,
					allocation.created_at,
					allocation.reversed_at,
					entity.external_id AS entity_external_id,
					allocation.rollover_origin_allocation_id,
					allocation.carry_over_origin_allocation_id,
					allocation.rollover_policy_revision,
					allocation.period_start_at,
					allocation.period_end_at
				FROM balance_allocations allocation
				LEFT JOIN entities entity
					ON entity.project_id = allocation.project_id AND entity.id = allocation.entity_id
				WHERE allocation.project_id = ${projectId}
					AND allocation.customer_id = ${customerId}
					AND allocation.feature_id = ${featureId(feature)}
					AND (allocation.entity_id IS NULL OR allocation.entity_id = ${entityId}::bigint)
					AND allocation.reversed_at IS NULL
					AND (allocation.expires_at IS NULL OR allocation.expires_at > now())
				ORDER BY ${allocationSpendOrderSql(drizzleSql`allocation`)}
				FOR UPDATE OF allocation
		`,
	);
}

export async function lockAllAllocationRows(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
	feature: FeatureRow,
	entityId: string | null,
): Promise<AllocationRow[]> {
	return await executeRows<AllocationRow>(
		executor,
		drizzleSql`
			SELECT
					allocation.id,
					allocation.quantity,
					allocation.reversed_quantity,
					allocation.consumed_quantity,
					allocation.held_quantity,
					allocation.source_kind,
					allocation.source_key,
					allocation.expires_at,
					allocation.created_at,
					allocation.reversed_at,
					entity.external_id AS entity_external_id,
					allocation.rollover_origin_allocation_id,
					allocation.carry_over_origin_allocation_id,
					allocation.rollover_policy_revision,
					allocation.period_start_at,
					allocation.period_end_at
				FROM balance_allocations allocation
				LEFT JOIN entities entity
					ON entity.project_id = allocation.project_id AND entity.id = allocation.entity_id
				WHERE allocation.project_id = ${projectId}
					AND allocation.customer_id = ${customerId}
					AND allocation.feature_id = ${featureId(feature)}
					AND (allocation.entity_id IS NULL OR allocation.entity_id = ${entityId}::bigint)
				ORDER BY ${allocationSpendOrderSql(drizzleSql`allocation`)}
				FOR UPDATE OF allocation
		`,
	);
}

export function balanceFromRows(feature: FeatureRow, rows: AllocationRow[]): FiniteMeteringBalance {
	const scale = feature.credit_scale;
	let granted = 0n;
	let consumed = 0n;
	let held = 0n;
	for (const row of rows) {
		const rowHeld = decimalToUnits(
			databaseDecimal(row.held_quantity, "allocation held", scale),
			scale,
		);
		held += rowHeld;
		// A closed allocation still backs its open holds and nothing else.
		if (row.closed === true) {
			granted += rowHeld;
			continue;
		}
		granted +=
			decimalToUnits(databaseDecimal(row.quantity, "allocation quantity", scale), scale) -
			decimalToUnits(databaseDecimal(row.reversed_quantity, "allocation reversed", scale), scale);
		consumed += decimalToUnits(
			databaseDecimal(row.consumed_quantity, "allocation consumed", scale),
			scale,
		);
	}
	return {
		featureKey: feature.key,
		unit: feature.unit,
		scale,
		granted: unitsToDecimal(granted, scale),
		consumed: unitsToDecimal(consumed, scale),
		held: unitsToDecimal(held, scale),
		available: unitsToDecimal(granted > consumed + held ? granted - consumed - held : 0n, scale),
		breakdown: rows.map((row) => {
			const quantity = decimalToUnits(
				databaseDecimal(row.quantity, "allocation quantity", scale),
				scale,
			);
			const reversed = decimalToUnits(
				databaseDecimal(row.reversed_quantity, "allocation reversed", scale),
				scale,
			);
			const rowConsumed = decimalToUnits(
				databaseDecimal(row.consumed_quantity, "allocation consumed", scale),
				scale,
			);
			const rowHeld = decimalToUnits(
				databaseDecimal(row.held_quantity, "allocation held", scale),
				scale,
			);
			const available = row.closed === true ? 0n : quantity - reversed - rowConsumed - rowHeld;
			return {
				allocationId: String(row.id),
				entityId: row.entity_external_id,
				sourceKind: row.source_kind,
				sourceKey: row.source_key,
				rolloverOriginAllocationId:
					row.rollover_origin_allocation_id === null
						? null
						: String(row.rollover_origin_allocation_id),
				carryOverOriginAllocationId:
					row.carry_over_origin_allocation_id === null
						? null
						: String(row.carry_over_origin_allocation_id),
				rolloverPolicyRevision: row.rollover_policy_revision,
				quantity: unitsToDecimal(quantity, scale),
				reversed: unitsToDecimal(reversed, scale),
				consumed: unitsToDecimal(rowConsumed, scale),
				held: unitsToDecimal(rowHeld, scale),
				available: unitsToDecimal(available > 0n ? available : 0n, scale),
				periodStartAt: row.period_start_at === null ? null : toIso(row.period_start_at),
				periodEndAt: row.period_end_at === null ? null : toIso(row.period_end_at),
				expiresAt: row.expires_at === null ? null : toIso(row.expires_at),
				createdAt: toIso(row.created_at),
			};
		}),
	};
}

/**
 * The automatic top-up policies a usage write triggers, each with the balance it compares with its
 * threshold. `rows` are the wallet rows the write could spend (the shared pool and, for entity
 * usage, the entity's own allocations) as they stand after it. An entity's policy covers that
 * entity's usage against everything the entity can spend. The account's policy covers the shared
 * pool: account usage, and entity usage only when some of it was spent from the pool, compared with
 * the pool alone.
 */
export function autoTopupTriggers(input: {
	policies: readonly AutoTopupPolicyRow[];
	entityId: string | null;
	wallet: FeatureRow;
	rows: readonly AllocationRow[];
	deductions: readonly AllocationDeduction[];
}): Array<{ policy: AutoTopupPolicyRow; availableQuantity: string }> {
	const pool = input.rows.filter((row) => row.entity_external_id === null);
	const poolIds = new Set(pool.map((row) => String(row.id)));
	const spentFromPool =
		input.entityId === null ||
		input.deductions.some((deduction) => poolIds.has(deduction.allocationId));
	return input.policies.flatMap((policy) => {
		if (policy.entity_id !== null) {
			return [
				{ policy, availableQuantity: balanceFromRows(input.wallet, [...input.rows]).available },
			];
		}
		return spentFromPool
			? [{ policy, availableQuantity: balanceFromRows(input.wallet, pool).available }]
			: [];
	});
}

/** Chooses which allocations cover the quantity, oldest expiry first, without writing. */
export function planDeductions(
	rows: readonly AllocationRow[],
	scale: number,
	quantity: string,
): AllocationDeduction[] {
	let remaining = decimalToUnits(quantity, scale);
	const deductions: AllocationDeduction[] = [];
	for (const row of rows) {
		if (remaining === 0n) break;
		const available =
			decimalToUnits(databaseDecimal(row.quantity, "allocation quantity", scale), scale) -
			decimalToUnits(databaseDecimal(row.reversed_quantity, "allocation reversed", scale), scale) -
			decimalToUnits(databaseDecimal(row.consumed_quantity, "allocation consumed", scale), scale) -
			decimalToUnits(databaseDecimal(row.held_quantity, "allocation held", scale), scale);
		const taken = available < remaining ? available : remaining;
		if (taken <= 0n) continue;
		deductions.push(allocationDeduction(row, unitsToDecimal(taken, scale)));
		remaining -= taken;
	}
	if (remaining !== 0n) {
		throw new Error("Allocation deduction did not cover the approved quantity");
	}
	return deductions;
}

/** Applies planned deductions; the rows are distinct, so the updates are issued together. */
export async function applyDeductions(
	executor: QueryExecutor,
	deductions: readonly AllocationDeduction[],
	column: "consumed_quantity" | "held_quantity",
): Promise<void> {
	await Promise.all(
		deductions.map((deduction) =>
			executeOne(
				executor,
				drizzleSql`
				UPDATE balance_allocations
				SET
					${drizzleSql.raw(column)} = ${drizzleSql.raw(column)} + ${deduction.quantity}::numeric,
					updated_at = now()
				WHERE id = ${deduction.allocationId}::bigint
				RETURNING id
			`,
			),
		),
	);
}

/** The locked rows as they stand after the deductions, for an exact post-write balance. */
export function deductedRows(
	rows: readonly AllocationRow[],
	deductions: readonly AllocationDeduction[],
	scale: number,
	column: "consumed_quantity" | "held_quantity",
): AllocationRow[] {
	const taken = new Map(
		deductions.map((deduction) => [deduction.allocationId, deduction.quantity]),
	);
	return rows.map((row) => {
		const quantity = taken.get(String(row.id));
		if (quantity === undefined) return row;
		const current = decimalToUnits(
			databaseDecimal(row[column], `allocation ${column}`, scale),
			scale,
		);
		return { ...row, [column]: unitsToDecimal(current + decimalToUnits(quantity, scale), scale) };
	});
}

function allocationDeduction(row: AllocationRow, quantity: string): AllocationDeduction {
	return {
		allocationId: String(row.id),
		quantity,
		sourceKind: row.source_kind,
		sourceKey: row.source_key,
		expiresAt: row.expires_at === null ? null : toIso(row.expires_at),
	};
}

export async function buildDecision(
	executor: QueryExecutor,
	projectId: string,
	rate: RateDecision,
	requestedQuantity: string,
	walletQuantity: string,
	balance: FiniteMeteringBalance,
): Promise<MeteringDecision> {
	const allowed =
		decimalToUnits(balance.available, balance.scale) >=
		decimalToUnits(walletQuantity, balance.scale);
	return {
		allowed,
		reason: allowed ? "allowed" : "insufficient_balance",
		requestedQuantity,
		walletQuantity,
		balance,
		rateCard: rateReceipt(rate),
		eligiblePurchaseActions: allowed ? [] : await purchaseActions(executor, projectId),
		control: null,
	};
}

export function controlDeniedDecision(
	decision: MeteringDecision,
	denial: ControlDenial,
): MeteringDecision {
	return {
		...decision,
		allowed: false,
		reason: "control_limit_exceeded",
		eligiblePurchaseActions: [],
		control: denial,
	};
}

function rateReceipt(rate: RateDecision): RateCardReceipt {
	return {
		path: rate.path,
		revision: rate.revision,
		revisionId: rate.revisionId,
		entryId: rate.entryId,
		...(rate.pricing ? { pricing: rate.pricing } : {}),
		meterFeatureKey: rate.meter.key,
		walletFeatureKey: rate.wallet.key,
		pricingModel: rate.pricingModel,
		ratePerUnit: rate.ratePerUnit,
		tiers: rate.tiers,
	};
}

async function purchaseActions(
	executor: QueryExecutor,
	projectId: string,
): Promise<MeteringDecision["eligiblePurchaseActions"]> {
	const rows = await executeRows<{ provider: BillingProvider }>(
		executor,
		drizzleSql`
			SELECT DISTINCT sp.provider
			FROM store_products sp
			JOIN products p ON p.project_id = sp.project_id AND p.id = sp.product_id
			WHERE sp.project_id = ${projectId}
				AND sp.active = true
				AND p.active = true
				AND p.credit_amount > 0
			ORDER BY sp.provider
		`,
	);
	return rows.map((row) => ({ provider: row.provider, action: purchaseActionFor(row.provider) }));
}

export async function claimWorkerDelivery(
	executor: QueryExecutor,
	projectId: string,
	deliveryId: string,
	requestContextId: string,
): Promise<boolean> {
	const delivery = deliveryId.trim();
	const context = requestContextId.trim();
	if (delivery.length < 1 || delivery.length > 200) {
		throw new InvalidRequestError("Worker delivery id must contain between 1 and 200 characters");
	}
	if (context.length < 1 || context.length > 200) {
		throw new InvalidRequestError(
			"Worker request context id must contain between 1 and 200 characters",
		);
	}
	await executeRows(
		executor,
		drizzleSql`
			DELETE FROM worker_delivery_claims
			WHERE project_id = ${projectId}
				AND delivery_id = ${delivery}
				AND expires_at <= now()
		`,
	);
	const row = await executeOne<{ id: string | number | bigint }>(
		executor,
		drizzleSql`
			INSERT INTO worker_delivery_claims (
				project_id,
				delivery_id,
				request_context_id,
				expires_at
			)
			VALUES (
				${projectId},
				${delivery},
				${context},
				now() + make_interval(
					secs => COALESCE(
						(SELECT worker_delivery_ttl_seconds FROM metering_settings WHERE project_id = ${projectId}),
						86400
					)
				)
			)
			ON CONFLICT (project_id, delivery_id) DO NOTHING
			RETURNING id
		`,
	);
	return row !== null;
}

export async function insertUsageEvent(
	executor: QueryExecutor,
	input: {
		projectId: string;
		customerId: string;
		entityId: string | null;
		rate: RateDecision;
		operation: "consume" | "track" | "confirm";
		quantity: string;
		walletQuantity: string;
		occurredAt: Date | null;
		reservationId: string | null;
		filterKey: string | null;
		deductions: AllocationDeduction[];
		metadata: Record<string, unknown>;
		recordedAt?: Date;
	},
): Promise<{ id: string; recorded_at: Date | string; recorded_at_exact: string }> {
	const recordedAt = input.recordedAt ?? (await readAccountingClock(executor));
	const row = await executeOne<{
		id: string;
		recorded_at: Date | string;
		recorded_at_exact: string;
	}>(
		executor,
		drizzleSql`
			INSERT INTO usage_events (
				recorded_at,
				project_id,
				customer_id,
				entity_id,
				meter_feature_id,
				wallet_feature_id,
				reservation_id,
				operation,
				quantity,
				wallet_quantity,
				occurred_at,
				effective_at,
				rate_card_entry_id,
				rate_card_revision_id,
				rate_card_path,
				rate_inputs,
				filter_key,
				deductions,
				metadata
			)
			VALUES (
				${recordedAt.toISOString()},
				${input.projectId},
				${input.customerId},
				${input.entityId},
				${featureId(input.rate.meter)},
				${featureId(input.rate.wallet)},
				${input.reservationId},
				${input.operation},
				${input.quantity}::numeric,
				${input.walletQuantity}::numeric,
				${input.occurredAt?.toISOString() ?? null},
				${recordedAt.toISOString()},
				${input.rate.entryId},
				${input.rate.revisionId},
				${input.rate.path},
					${jsonb({
						quantity: input.quantity,
						pricingModel: input.rate.pricingModel,
						ratePerUnit: input.rate.ratePerUnit,
						...(input.rate.pricing ? { pricing: input.rate.pricing } : {}),
						tiers: input.rate.tiers,
						walletQuantity: input.walletQuantity,
						walletScale: input.rate.wallet.credit_scale,
					})},
				${input.filterKey},
				${jsonb(input.deductions)},
				${jsonb(input.metadata)}
			)
			RETURNING id, recorded_at, recorded_at::text AS recorded_at_exact
		`,
	);
	if (row === null) {
		throw new Error("Usage event could not be persisted");
	}
	return row;
}

export async function incrementRollup(
	executor: QueryExecutor,
	input: {
		projectId: string;
		customerId: string;
		entityId: string | null;
		meterFeatureId: string;
		quantity: string;
		walletQuantity: string;
		recordedAt: Date | string;
	},
): Promise<void> {
	// Maintenance closure does not seal accounting: an already recorded event can arrive later.
	const row = await executeOne(
		executor,
		drizzleSql`
			INSERT INTO usage_event_rollups (
				project_id,
				customer_id,
				entity_id,
				meter_feature_id,
				period_start_at,
				period_end_at,
				quantity,
				wallet_quantity,
				event_count
			)
			VALUES (
				${input.projectId},
				${input.customerId},
				${input.entityId},
				${input.meterFeatureId},
				date_trunc('month', ${toIso(input.recordedAt)}::timestamptz),
				date_trunc('month', ${toIso(input.recordedAt)}::timestamptz) + interval '1 month',
				${input.quantity}::numeric,
				${input.walletQuantity}::numeric,
				1
			)
			ON CONFLICT (
				project_id,
				customer_id,
				meter_feature_id,
				(COALESCE(entity_id, 0::bigint)),
				period_start_at
			)
			DO UPDATE SET
				quantity = usage_event_rollups.quantity + EXCLUDED.quantity,
				wallet_quantity = usage_event_rollups.wallet_quantity + EXCLUDED.wallet_quantity,
				event_count = usage_event_rollups.event_count + 1,
				updated_at = now()
			RETURNING id
		`,
	);
	if (row === null) throw new Error("Usage rollup increment was not persisted");
}

export async function lockReservation(
	executor: QueryExecutor,
	projectId: string,
	customerId: string,
	reservationId: string,
): Promise<ReservationRow> {
	const row = await executeOne<ReservationRow>(
		executor,
		drizzleSql`
			SELECT
				r.*,
				clock_timestamp() AS db_now,
				c.billing_account_id,
				meter.key AS meter_feature_key,
				meter.unit AS meter_unit,
				meter.credit_scale AS meter_scale,
				wallet.key AS wallet_feature_key,
				wallet.unit AS wallet_unit,
				wallet.credit_scale AS wallet_scale,
				cr.revision,
				COALESCE(rce.pricing_model, 'flat') AS pricing_model,
				COALESCE(rce.rate_per_unit, 1)::text AS rate_per_unit
			FROM reservations r
			JOIN customers c ON c.project_id = r.project_id AND c.id = r.customer_id
			JOIN features meter ON meter.project_id = r.project_id AND meter.id = r.meter_feature_id
			JOIN features wallet ON wallet.project_id = r.project_id AND wallet.id = r.wallet_feature_id
			LEFT JOIN rate_card_entries rce
				ON rce.project_id = r.project_id AND rce.id = r.rate_card_entry_id
			LEFT JOIN catalog_revisions cr
				ON cr.project_id = r.project_id AND cr.id = r.rate_card_revision_id
			WHERE r.project_id = ${projectId}
				AND r.customer_id = ${customerId}
				AND r.id = ${reservationId}
			FOR UPDATE OF r
		`,
	);
	if (row === null) {
		throw new NotFoundBillingError(
			`Reservation ${reservationId} was not found`,
			"RESERVATION_NOT_FOUND",
		);
	}
	return row;
}

export async function lockReservationById(
	executor: QueryExecutor,
	projectId: string,
	reservationId: string,
): Promise<ReservationRow> {
	const owner = await executeOne<{ customer_id: string }>(
		executor,
		drizzleSql`
			SELECT customer_id FROM reservations
			WHERE project_id = ${projectId} AND id = ${reservationId}
		`,
	);
	if (owner === null) {
		throw new NotFoundBillingError(
			`Reservation ${reservationId} was not found`,
			"RESERVATION_NOT_FOUND",
		);
	}
	return await lockReservation(executor, projectId, owner.customer_id, reservationId);
}

export async function rateFromReservation(
	executor: QueryExecutor,
	reservation: ReservationRow,
): Promise<RateDecision> {
	const entryId =
		reservation.rate_card_entry_id === null ? null : String(reservation.rate_card_entry_id);
	return {
		meter: {
			id: reservation.meter_feature_id,
			key: reservation.meter_feature_key,
			unit: reservation.meter_unit,
			credit_scale: reservation.meter_scale,
			kind: "metered",
			meter_kind: "consumable",
			filter_dimensions: [],
		},
		wallet: {
			id: reservation.wallet_feature_id,
			key: reservation.wallet_feature_key,
			unit: reservation.wallet_unit,
			credit_scale: reservation.wallet_scale,
			kind: "metered",
			meter_kind: "consumable",
			filter_dimensions: [],
		},
		path: reservation.rate_card_path,
		revision: reservation.revision,
		revisionId:
			reservation.rate_card_revision_id === null ? null : String(reservation.rate_card_revision_id),
		entryId,
		pricing: reservation.rating_trace ?? undefined,
		pricingModel: reservation.pricing_model,
		ratePerUnit: databaseDecimal(reservation.rate_per_unit, "reservation rate", 18),
		tiers:
			entryId !== null && reservation.pricing_model !== "flat"
				? await readRateCardTiers(executor, reservation.project_id, entryId)
				: [],
	};
}

export async function lockReservationAllocations(
	executor: QueryExecutor,
	projectId: string,
	reservationId: string,
): Promise<ReservationAllocationRow[]> {
	return await executeRows<ReservationAllocationRow>(
		executor,
		drizzleSql`
			SELECT allocation_id, held_quantity, consumed_quantity
			FROM reservation_allocations
			WHERE project_id = ${projectId}
				AND reservation_id = ${reservationId}
			ORDER BY allocation_id
			FOR UPDATE
		`,
	);
}

export interface ConfirmationPlan {
	changes: Array<{
		allocationId: string;
		consume: bigint;
		release: bigint;
		hasHold: boolean;
	}>;
	deductions: AllocationDeduction[];
}

/** Decides how a confirmation settles against held and free allocation quantity, without writing. */
export function planConfirmation(
	allocations: readonly AllocationRow[],
	reservationAllocations: readonly ReservationAllocationRow[],
	scale: number,
	walletQuantity: string,
	now: Date,
): ConfirmationPlan {
	const holds = new Map(
		reservationAllocations.map((row) => [
			String(row.allocation_id),
			decimalToUnits(databaseDecimal(row.held_quantity, "reservation hold", scale), scale),
		]),
	);
	let remaining = decimalToUnits(walletQuantity, scale);
	const changes = new Map<string, { consume: bigint; release: bigint; row: AllocationRow }>();

	for (const row of allocations) {
		const held = holds.get(String(row.id)) ?? 0n;
		const consumed = held < remaining ? held : remaining;
		changes.set(String(row.id), { consume: consumed, release: held, row });
		remaining -= consumed;
	}

	if (remaining > 0n) {
		for (const row of allocations) {
			if (remaining === 0n) break;
			if (
				row.reversed_at !== null ||
				(row.expires_at !== null && new Date(row.expires_at).getTime() <= now.getTime())
			) {
				continue;
			}
			const free =
				decimalToUnits(databaseDecimal(row.quantity, "allocation quantity", scale), scale) -
				decimalToUnits(
					databaseDecimal(row.reversed_quantity, "allocation reversed", scale),
					scale,
				) -
				decimalToUnits(
					databaseDecimal(row.consumed_quantity, "allocation consumed", scale),
					scale,
				) -
				decimalToUnits(databaseDecimal(row.held_quantity, "allocation held", scale), scale);
			const extra = free < remaining ? free : remaining;
			if (extra <= 0n) continue;
			const change = changes.get(String(row.id)) ?? { consume: 0n, release: 0n, row };
			change.consume += extra;
			changes.set(String(row.id), change);
			remaining -= extra;
		}
	}

	if (remaining > 0n) {
		throw new BillingError(
			"Insufficient balance to confirm reservation",
			"INSUFFICIENT_BALANCE",
			409,
			{
				classification: "persistence_conflict",
			},
		);
	}

	const plan: ConfirmationPlan = { changes: [], deductions: [] };
	for (const [allocationId, { consume, release, row }] of changes) {
		if (consume === 0n && release === 0n) continue;
		plan.changes.push({ allocationId, consume, release, hasHold: holds.has(allocationId) });
		if (consume > 0n)
			plan.deductions.push(allocationDeduction(row, unitsToDecimal(consume, scale)));
	}
	return plan;
}

/**
 * Settles held quantity of one allocation: `release` leaves the hold and `consume` is added to
 * consumed (on a live allocation it may exceed the hold). What leaves the hold unconsumed is freed.
 * Quantity freed on a revoked operator grant is revoked as well, onto the allocation's reversed
 * quantity and the grant's revoked quantity, so it never becomes spendable; freed quantity of an
 * expired allocation stays expired. A hold on a carry allocation that a return to its origin's
 * version ended was already charged to the resumed origin's reversed quantity when the carry
 * ended, so its unconsumed released quantity is taken back from that origin while the origin is
 * live; otherwise releasing the hold would strand the quantity on both rows. The allocation row
 * (and, for a returned carry, its origin row) is already locked by the caller.
 */
export function settleHeldQuantitySql(input: {
	projectId: string;
	allocationId: string;
	consume: string;
	release: string;
}): DrizzleSQL {
	return drizzleSql`
		WITH settled AS (
			UPDATE balance_allocations
			SET
				consumed_quantity = consumed_quantity + ${input.consume}::numeric,
				held_quantity = held_quantity - ${input.release}::numeric,
				reversed_quantity = reversed_quantity + CASE
					WHEN source_kind = 'operator' AND reversed_at IS NOT NULL
						THEN GREATEST(${input.release}::numeric - ${input.consume}::numeric, 0)
					ELSE 0
				END,
				updated_at = now()
			WHERE project_id = ${input.projectId} AND id = ${input.allocationId}::bigint
			RETURNING id, source_kind, reversed_at, operator_grant_id,
				carry_over_origin_allocation_id, rollover_processed_at
		),
		revoked AS (
			UPDATE operator_grants grants
			SET revoked_quantity = grants.revoked_quantity
					+ GREATEST(${input.release}::numeric - ${input.consume}::numeric, 0),
				updated_at = now()
			FROM settled
			WHERE settled.source_kind = 'operator'
				AND settled.reversed_at IS NOT NULL
				AND ${input.release}::numeric > ${input.consume}::numeric
				AND grants.project_id = ${input.projectId}
				AND grants.id = settled.operator_grant_id
				AND grants.revoked_at IS NOT NULL
			RETURNING grants.id
		),
		returned AS (
			UPDATE balance_allocations origin
			SET
				reversed_quantity = GREATEST(
					origin.reversed_quantity
						- (${input.release}::numeric - ${input.consume}::numeric),
					0
				),
				updated_at = now()
			FROM settled
			WHERE settled.source_kind = 'carry_over'
				AND settled.rollover_processed_at IS NOT NULL
				AND settled.carry_over_origin_allocation_id IS NOT NULL
				AND ${input.release}::numeric > ${input.consume}::numeric
				AND origin.project_id = ${input.projectId}
				AND origin.id = settled.carry_over_origin_allocation_id
				AND origin.reversed_at IS NULL
				AND (origin.expires_at IS NULL OR origin.expires_at > now())
				AND origin.rollover_processed_at IS NULL
			RETURNING origin.id
		)
		SELECT id FROM settled
	`;
}

/** Writes a confirmation plan; rows are distinct, so the updates are issued together. */
export async function applyConfirmation(
	executor: QueryExecutor,
	projectId: string,
	reservationId: string,
	plan: ConfirmationPlan,
	scale: number,
): Promise<void> {
	await Promise.all(
		plan.changes.flatMap(({ allocationId, consume, release, hasHold }) => {
			const statements = [
				executeOne(
					executor,
					settleHeldQuantitySql({
						projectId,
						allocationId,
						consume: unitsToDecimal(consume, scale),
						release: unitsToDecimal(release, scale),
					}),
				),
			];
			if (hasHold) {
				// Scoped to this reservation: other reservations may hold the same allocation.
				statements.push(
					executeOne(
						executor,
						drizzleSql`
					UPDATE reservation_allocations
					SET consumed_quantity = ${unitsToDecimal(consume > release ? release : consume, scale)}::numeric
					WHERE project_id = ${projectId}
						AND reservation_id = ${reservationId}
						AND allocation_id = ${allocationId}::bigint
					RETURNING allocation_id
				`,
					),
				);
			}
			return statements;
		}),
	);
	// Releasing more than it consumes lowers a level, which a kept allowance follows down.
	await shrinkKeptLevels(
		executor,
		projectId,
		plan.changes
			.filter(({ consume, release }) => release > consume)
			.map(({ allocationId }) => allocationId),
	);
}

export async function confirmMeterLimitReservation(
	executor: QueryExecutor,
	reservation: ReservationRow,
	quantity: string,
	context: { occurredAt: Date | null; metadata: Record<string, unknown> },
): Promise<FinalizeReservationResult> {
	if (
		reservation.usage_window_id === null ||
		reservation.usage_window_start_at === null ||
		reservation.usage_window_end_at === null
	) {
		throw new Error("Meter-limit reservation lost its window identity");
	}
	await lockMeterLimitSpend(
		executor,
		reservation.project_id,
		reservation.customer_id,
		String(reservation.meter_feature_id),
	);
	const window = await executeOne<
		UsageWindowRow & {
			filter_key: string | null;
			subscription_id: string | null;
			anchor_plan_item_id: string | number | bigint | null;
		}
	>(
		executor,
		drizzleSql`
			SELECT id, window_start_at, window_end_at, usage, filter_key, subscription_id,
				anchor_plan_item_id
			FROM usage_windows
			WHERE project_id = ${reservation.project_id}
				AND id = ${String(reservation.usage_window_id)}::bigint
			FOR UPDATE
		`,
	);
	if (window === null) throw new Error("Meter-limit reservation window was not found");
	const feature: FeatureRow = {
		id: reservation.meter_feature_id,
		key: reservation.meter_feature_key,
		unit: reservation.meter_unit,
		credit_scale: reservation.meter_scale,
		kind: "metered",
		meter_kind: "consumable",
		filter_dimensions: [],
	};
	const meterLimit = (await resolveMeterLimit(
		executor,
		reservation.project_id,
		reservation.customer_id,
		feature,
	)) ?? {
		feature,
		subscriptionId: null,
		planItemId: null,
		limit: "0",
		overagePolicy: "blocked" as const,
		overagePrice: null,
		unlimited: false,
		windowStartAt: new Date(window.window_start_at),
		windowEndAt: new Date(window.window_end_at),
		scope: "account" as const,
		mixedScope: null,
	};
	// A denied confirmation keeps its reservation active, as any refused confirmation does.
	assertMeterLimitScopeResolved(meterLimit);
	const scale = feature.credit_scale;
	const reservationEntityId = reservation.entity_id === null ? null : String(reservation.entity_id);
	const reserved = decimalToUnits(
		databaseDecimal(reservation.held_quantity, "reservation held", scale),
		scale,
	);
	const confirmed = decimalToUnits(quantity, scale);
	// The reservation's usage_window_id names this window row, whose bounds are immutable; the row
	// is the source of truth for the exposure check, the increment and any late invoice adjustment.
	// Keeping a fallback that skipped those writes when the stored reservation bounds differed from
	// the row would silently drop billable usage.
	// A confirmation up to its hold always settles: that capacity was reserved when the hold was
	// admitted, even if the scope's aggregate has since gone over the cap. Only a confirmation
	// beyond the hold is checked against everything else the scope set counts.
	const scoped = await meterLimitScope(
		executor,
		reservation.project_id,
		reservation.customer_id,
		reservationEntityId,
		{
			...meterLimit,
			windowStartAt: new Date(window.window_start_at),
			windowEndAt: new Date(window.window_end_at),
		},
	);
	const otherExposure = await readScopeSetExposure(
		executor,
		scoped.window,
		scoped.selector,
		reservation.id,
	);
	const otherHolds = otherExposure.held;
	if (confirmed > reserved) {
		const used = decimalToUnits(otherExposure.usage, scale);
		const held = decimalToUnits(otherHolds, scale);
		const limit = decimalToUnits(meterLimit.limit, scale);
		if (
			meterLimit.overagePolicy === "blocked" &&
			!meterLimit.unlimited &&
			used + held + confirmed > limit
		) {
			return await insufficientMeterLimitConfirmation(executor, reservation, meterLimit);
		}
	}
	const spendBalance =
		window.subscription_id === null || window.anchor_plan_item_id === null
			? meterLimitBalance(meterLimit, window.usage, otherHolds)
			: await readMeterLimitSpendBalance(
					executor,
					reservation.project_id,
					reservation.customer_id,
					{
						...meterLimit,
						subscriptionId: window.subscription_id,
						planItemId: String(window.anchor_plan_item_id),
						windowStartAt: new Date(window.window_start_at),
						windowEndAt: new Date(window.window_end_at),
					},
					reservation.id,
				);
	meterLimit.pricing = reservation.rating_trace ?? undefined;
	const spend = meterLimitSpendDelta(meterLimit, spendBalance, quantity);
	const controls = await confirmControlHolds(executor, {
		projectId: reservation.project_id,
		customerId: reservation.customer_id,
		entityId: reservation.entity_id === null ? null : String(reservation.entity_id),
		featureId: featureId(feature),
		featureKey: feature.key,
		usageDelta: quantity,
		...spend,
		reservationId: reservation.id,
	});
	if (controls.denial !== null) {
		return {
			allowed: false,
			reason: "control_limit_exceeded",
			reservationId: reservation.id,
			status: "active",
			usageEventId: null,
			recordedAt: null,
			balance: await readMeterLimitBalance(
				executor,
				reservation.project_id,
				reservation.customer_id,
				reservation.entity_id === null ? null : String(reservation.entity_id),
				meterLimit,
			),
			deductions: [],
			control: controls.denial,
		};
	}
	await executeOne(
		executor,
		drizzleSql`
			UPDATE usage_windows
			SET usage = usage + ${quantity}::numeric, updated_at = now()
			WHERE project_id = ${reservation.project_id}
				AND id = ${String(window.id)}::bigint
			RETURNING id
		`,
	);
	const rate = { ...directRate(feature), pricing: reservation.rating_trace ?? undefined };
	const event = await insertUsageEvent(executor, {
		projectId: reservation.project_id,
		customerId: reservation.customer_id,
		entityId: reservation.entity_id === null ? null : String(reservation.entity_id),
		rate,
		operation: "confirm",
		quantity,
		walletQuantity: quantity,
		occurredAt: context.occurredAt,
		reservationId: reservation.id,
		// A hold taken before declared scopes kept its filter on its window row.
		filterKey: reservation.filter_key ?? window.filter_key,
		deductions: [],
		metadata: {
			...context.metadata,
			usageWindowId: String(window.id),
			usageWindowStartAt: toIso(window.window_start_at),
			usageWindowEndAt: toIso(window.window_end_at),
			lateAdjustment: false,
		},
	});
	await recordUsageControlEntries(executor, {
		projectId: reservation.project_id,
		usageEventId: event.id,
		usageEventRecordedAt: event.recorded_at,
		entries: controls.entries,
	});
	await appendPriceEntry(
		executor,
		reservation.project_id,
		String(window.id),
		event.id,
		quantity,
		rate.pricing,
		closingState(spendBalance, meterLimit, quantity),
	);
	await recordLateUsageAdjustment(executor, {
		projectId: reservation.project_id,
		window,
		usageEventId: event.id,
		usageEventRecordedAtExact: event.recorded_at_exact,
		quantity,
		now: await readAccountingClock(executor),
	});
	await executeOne(
		executor,
		drizzleSql`
			UPDATE reservations
			SET
				status = 'confirmed',
				confirmed_quantity = ${quantity}::numeric,
				finalized_at = now(),
				updated_at = now()
			WHERE project_id = ${reservation.project_id}
				AND id = ${reservation.id}
				AND status = 'active'
			RETURNING id
		`,
	);
	await incrementRollup(executor, {
		projectId: reservation.project_id,
		customerId: reservation.customer_id,
		entityId: reservation.entity_id === null ? null : String(reservation.entity_id),
		meterFeatureId: featureId(feature),
		quantity,
		walletQuantity: quantity,
		recordedAt: event.recorded_at,
	});
	return {
		allowed: true,
		reason: "allowed",
		reservationId: reservation.id,
		status: "confirmed",
		usageEventId: event.id,
		recordedAt: toIso(event.recorded_at),
		balance: await readMeterLimitBalance(
			executor,
			reservation.project_id,
			reservation.customer_id,
			reservation.entity_id === null ? null : String(reservation.entity_id),
			meterLimit,
		),
		deductions: [],
	};
}

/**
 * A pinned usage decision or reservation can outlive its usage window. The recurring worker waits for outstanding
 * reservations before it invoices a period, so a confirmation normally lands in the window before
 * the period exists. When a closed-period correction has already materialized the period, the
 * late usage is billed as a positive adjustment against it instead of being lost.
 */
async function recordLateUsageAdjustment(
	executor: QueryExecutor,
	input: {
		projectId: string;
		window: UsageWindowRow & {
			subscription_id: string | null;
			anchor_plan_item_id: string | number | bigint | null;
		};
		usageEventId: string;
		usageEventRecordedAtExact: string;
		quantity: string;
		now: Date;
	},
): Promise<void> {
	const { window } = input;
	if (
		window.subscription_id === null ||
		window.anchor_plan_item_id === null ||
		new Date(window.window_end_at).getTime() > input.now.getTime()
	) {
		return;
	}
	const locked = await lockUsageInvoicePeriod(executor, {
		projectId: input.projectId,
		subscriptionId: window.subscription_id,
		planItemId: String(window.anchor_plan_item_id),
		periodStartAt: window.window_start_at,
		periodEndAt: window.window_end_at,
	});
	if (locked === null) return;
	await recordUsageInvoicePeriodAdjustment(executor, {
		projectId: input.projectId,
		period: locked.period,
		pricingModel: locked.pricingModel,
		usageEventId: input.usageEventId,
		usageEventRecordedAtExact: input.usageEventRecordedAtExact,
		quantityDelta: input.quantity,
	});
}

async function insufficientMeterLimitConfirmation(
	executor: QueryExecutor,
	reservation: ReservationRow,
	meterLimit: MeterLimitDecision,
): Promise<FinalizeReservationResult> {
	return {
		allowed: false,
		reason: "insufficient_balance",
		reservationId: reservation.id,
		status: "active",
		usageEventId: null,
		recordedAt: null,
		balance: await readMeterLimitBalance(
			executor,
			reservation.project_id,
			reservation.customer_id,
			reservation.entity_id === null ? null : String(reservation.entity_id),
			meterLimit,
		),
		deductions: [],
	};
}

/**
 * The active reservations of a billing account that have run out, locked for release. It is a
 * function of its own so a test can plan it: with `idx_billing_reservations_customer_active` it
 * reads the account's open reservations, not its whole history.
 */
export function expiredSubjectReservationsSql(
	projectId: string,
	billingAccountId: string,
): DrizzleSQL {
	return drizzleSql`
		SELECT r.id, r.customer_id
		FROM reservations r
		JOIN customers c ON c.project_id = r.project_id AND c.id = r.customer_id
		WHERE r.project_id = ${projectId}
			AND c.billing_account_id = ${billingAccountId}
			AND r.status = 'active'
			AND r.expires_at <= clock_timestamp()
		ORDER BY r.id
		FOR UPDATE OF r
	`;
}

/** Reclaim a subject's expired holds before authorization, independent of worker timing. */
export async function expireSubjectReservations(
	executor: QueryExecutor,
	projectId: string,
	billingAccountId: string,
): Promise<void> {
	const rows = await executeRows<{ id: string; customer_id: string }>(
		executor,
		expiredSubjectReservationsSql(projectId, billingAccountId),
	);
	for (const row of rows) {
		const reservation = await lockReservation(executor, projectId, row.customer_id, row.id);
		if (reservation.status === "active")
			await releaseReservationHolds(executor, reservation, "expired");
	}
}

export async function releaseReservationHolds(
	executor: QueryExecutor,
	reservation: ReservationRow,
	status: "released" | "expired",
): Promise<void> {
	// Lock order matches consume, reserve and confirm: allocation rows first, in spend order, then
	// the customer's controls lock. Taking the controls lock first deadlocks against them.
	// Start at this reservation's holds. Include their origins even if a concurrent return to
	// the original plan has yet to commit when this statement starts waiting on the carry.
	await executeRows(
		executor,
		drizzleSql`
			SELECT allocation.id
			FROM balance_allocations allocation
			WHERE allocation.project_id = ${reservation.project_id}
				AND allocation.id IN (
					SELECT held.allocation_id
					FROM reservation_allocations held
					WHERE held.project_id = ${reservation.project_id}
						AND held.reservation_id = ${reservation.id}
					UNION ALL
					SELECT carry.carry_over_origin_allocation_id
					FROM reservation_allocations held
					JOIN balance_allocations carry
						ON carry.project_id = held.project_id AND carry.id = held.allocation_id
					WHERE held.project_id = ${reservation.project_id}
						AND held.reservation_id = ${reservation.id}
						AND carry.source_kind = 'carry_over'
						AND carry.carry_over_origin_allocation_id IS NOT NULL
				)
			ORDER BY ${allocationSpendOrderSql(drizzleSql`allocation`)}
			FOR UPDATE OF allocation
		`,
	);
	await releaseControlHolds(executor, reservation.project_id, reservation.id);
	const reservationRows = await lockReservationAllocations(
		executor,
		reservation.project_id,
		reservation.id,
	);
	const released: string[] = [];
	for (const row of reservationRows) {
		const remaining =
			decimalToUnits(
				databaseDecimal(row.held_quantity, "reservation held", reservation.wallet_scale),
				reservation.wallet_scale,
			) -
			decimalToUnits(
				databaseDecimal(row.consumed_quantity, "reservation consumed", reservation.wallet_scale),
				reservation.wallet_scale,
			);
		if (remaining <= 0n) continue;
		await executeOne(
			executor,
			settleHeldQuantitySql({
				projectId: reservation.project_id,
				allocationId: String(row.allocation_id),
				consume: "0",
				release: unitsToDecimal(remaining, reservation.wallet_scale),
			}),
		);
		released.push(String(row.allocation_id));
	}
	await shrinkKeptLevels(executor, reservation.project_id, released);
	await executeOne(
		executor,
		drizzleSql`
			UPDATE reservations
			SET status = ${status}, finalized_at = CASE WHEN ${status}='expired' THEN expires_at ELSE clock_timestamp() END, updated_at = now()
			WHERE project_id = ${reservation.project_id}
				AND id = ${reservation.id}
				AND status = 'active'
			RETURNING id
		`,
	);
}

export async function finalizedReservationResult(
	executor: QueryExecutor,
	reservation: ReservationRow,
): Promise<FinalizeReservationResult> {
	const wallet: FeatureRow = {
		id: reservation.wallet_feature_id,
		key: reservation.wallet_feature_key,
		unit: reservation.wallet_unit,
		credit_scale: reservation.wallet_scale,
		kind: "metered",
		meter_kind: "consumable",
		filter_dimensions: [],
	};
	const event =
		reservation.status === "confirmed"
			? await executeOne<{
					id: string;
					recorded_at: Date | string;
					deductions: AllocationDeduction[];
				}>(
					executor,
					drizzleSql`
					SELECT id, recorded_at, deductions
					FROM usage_events
					WHERE project_id = ${reservation.project_id}
						AND reservation_id = ${reservation.id}
						AND operation = 'confirm'
					ORDER BY recorded_at DESC
					LIMIT 1
				`,
				)
			: null;
	let balance: MeteringBalance;
	if (reservation.usage_window_id !== null) {
		const feature: FeatureRow = {
			id: reservation.meter_feature_id,
			key: reservation.meter_feature_key,
			unit: reservation.meter_unit,
			credit_scale: reservation.meter_scale,
			kind: "metered",
			meter_kind: "consumable",
			filter_dimensions: [],
		};
		const meterLimit = (await resolveMeterLimit(
			executor,
			reservation.project_id,
			reservation.customer_id,
			feature,
		)) ?? {
			feature,
			subscriptionId: null,
			planItemId: null,
			limit: "0",
			overagePolicy: "blocked" as const,
			overagePrice: null,
			unlimited: false,
			windowStartAt: new Date(reservation.usage_window_start_at ?? reservation.expires_at),
			windowEndAt: new Date(reservation.usage_window_end_at ?? reservation.expires_at),
			scope: "account" as const,
			mixedScope: null,
		};
		balance = await readMeterLimitBalance(
			executor,
			reservation.project_id,
			reservation.customer_id,
			reservation.entity_id === null ? null : String(reservation.entity_id),
			meterLimit,
		);
	} else {
		balance = await readBalance(
			executor,
			reservation.project_id,
			reservation.customer_id,
			wallet,
			reservation.entity_id === null ? null : String(reservation.entity_id),
		);
	}
	return {
		allowed: reservation.status !== "expired",
		reason: reservation.status === "expired" ? "reservation_expired" : "allowed",
		reservationId: reservation.id,
		status: reservation.status,
		usageEventId: event?.id ?? null,
		recordedAt: event === null ? null : toIso(event.recorded_at),
		balance,
		deductions: event?.deductions ?? [],
	};
}

export function featureId(feature: FeatureRow): string {
	return String(feature.id);
}

export function toTimestamp(value: Date | string | null): number | undefined {
	return value === null ? undefined : new Date(value).getTime();
}
