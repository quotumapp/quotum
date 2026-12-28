import { sql as drizzleSql } from "drizzle-orm";
import {
	databaseDecimal,
	decimalToUnits,
	signedDecimalToUnits,
	unitsToDecimal,
} from "../../billing/decimal";
import { lineDelta, priceEntries, type RatedLine } from "../../billing/dimensional-overage";
import { calculateTieredUsageCharge, calculateUsageCharge } from "../../billing/pricing";
import type { BillingProvider } from "../../billing/types";
import { readPriceEntries } from "./price-entries";
import { executeOne, executeRows, jsonb } from "./query";
import type { QueryExecutor } from "./types";

/** One usage invoice period: every filter and entity window of a plan item in one billing window. */
export interface UsageInvoicePeriodKey {
	projectId: string;
	subscriptionId: string;
	planItemId: string;
	/** The window bounds exactly as stored, so a text rendering keeps sub-millisecond precision. */
	periodStartAt: Date | string;
	periodEndAt: Date | string;
}

export interface UsageInvoicePeriodRow {
	id: string;
	subscription_id?: string;
	plan_item_id?: string;
	period_start_at?: Date | string;
	period_end_at?: Date | string;
	priced_lines?: RatedLine[] | null;
	customer_id: string;
	price_component_id: string | number | bigint;
	usage_quantity: unknown;
	included_quantity: unknown;
	billing_units: unknown;
	unit_amount_minor: string | number;
	amount_minor: string | number;
	currency: string;
	status: string;
}

export interface MaterializedUsageInvoicePeriod {
	/** False when the period already existed; its stored quantities are then the invoiced facts. */
	inserted: boolean;
	pricingModel: "flat" | "graduated" | "volume";
	period: UsageInvoicePeriodRow;
}

/**
 * Materializes one closed usage period from every window that shares its identity. The windows are
 * locked in id order before the aggregate is read, so a concurrent confirmation or correction
 * either lands in the invoiced quantity or sees the period afterwards. The recurring worker and
 * closed-period corrections both go through here, which keeps a correction from creating a period
 * out of a single filter window that the worker could never complete.
 *
 * Returns null when the period is not invoiceable: the window is still open, the plan item does
 * not allow overage, or it has no metered overage price.
 */
export async function materializeUsageInvoicePeriod(
	executor: QueryExecutor,
	key: UsageInvoicePeriodKey,
	interim = false,
): Promise<MaterializedUsageInvoicePeriod | null> {
	const pricing = await executeOne<{
		customer_id: string;
		threshold_amount_minor: string | null;
		rating_policy: unknown;
		invoice_terms: Record<string, unknown> | null;
		provider: BillingProvider;
		provider_account_id: string | null;
		price_component_id: string | number | bigint;
		included_quantity: unknown;
		billing_units: unknown;
		unit_amount_minor: string | number;
		currency: string;
		pricing_model: "flat" | "graduated" | "volume";
	}>(
		executor,
		drizzleSql`
			SELECT
				subscription.customer_id, subscription.provider, subscription.provider_account_id,
				price.id AS price_component_id, item.quantity::text AS included_quantity,
				price.billing_units::text AS billing_units, coalesce((book->>'unitAmountMinor')::bigint,price.unit_amount_minor) unit_amount_minor,coalesce(book->>'currency',price.currency) currency,price.pricing_model,coalesce((book->'thresholdBilling'->>'amountMinor')::bigint,price.threshold_amount_minor) threshold_amount_minor,price.rating_policy,
				coalesce((
					SELECT o.request->'terms' FROM provider_operations o
					JOIN customers c ON c.project_id=o.project_id AND c.billing_account_id=o.billing_account_id
					WHERE o.project_id=subscription.project_id AND c.id=subscription.customer_id
						AND o.provider=subscription.provider AND o.provider='stripe'
						AND (subscription.provider_account_id IS NULL OR o.provider_account_id=subscription.provider_account_id)
						AND o.checkpoint->>'subscription'=subscription.external_subscription_id
						AND o.operation IN ('invoice.subscribe','invoice.change') AND o.status='succeeded'
					ORDER BY o.created_at DESC,o.id DESC LIMIT 1
				), (SELECT terms->'terms'->'collection' FROM enterprise_contracts
 WHERE project_id=subscription.project_id AND customer_id=subscription.customer_id AND plan_version_id=item.plan_version_id
 AND terms->'collectionApproved'='true'::jsonb AND status='published' AND effective_at<=now() AND (expires_at IS NULL OR expires_at>now())
 ORDER BY effective_at DESC,version DESC,id DESC LIMIT 1)) invoice_terms
 FROM subscriptions subscription
			JOIN plan_items item
				ON item.project_id = subscription.project_id
				AND item.id = ${key.planItemId}::bigint
			JOIN price_components price
				ON price.project_id = item.project_id AND price.plan_item_id = item.id
				AND price.component_kind = 'metered_overage'
 JOIN store_products sp ON sp.project_id=subscription.project_id AND sp.id=subscription.store_product_id
 LEFT JOIN LATERAL jsonb_array_elements(price.price_book) book ON book->>'currency'=upper(sp.currency)
 WHERE subscription.project_id = ${key.projectId}
				AND subscription.id = ${key.subscriptionId}
				AND item.overage_policy = 'allowed'
		`,
	);
	if (pricing === null) return null;
	const periodStartAt = timestamptz(key.periodStartAt);
	const periodEndAt = timestamptz(key.periodEndAt);
	const windows = await executeRows<{ usage: unknown }>(
		executor,
		drizzleSql`
			SELECT usage::text AS usage
			FROM usage_windows
			WHERE project_id = ${key.projectId}
				AND subscription_id = ${key.subscriptionId}
				AND anchor_plan_item_id = ${key.planItemId}::bigint
				AND window_start_at = ${periodStartAt}::timestamptz
				AND window_end_at = ${periodEndAt}::timestamptz
				AND ${interim ? drizzleSql`window_end_at > clock_timestamp()` : drizzleSql`window_end_at <= now()`}
			ORDER BY id
			FOR UPDATE
		`,
	);
	if (windows.length === 0) return null;
	const usageUnits = windows.reduce(
		(total, window) => total + decimalToUnits(String(window.usage), 9),
		0n,
	);
	const commonCharge = {
		usageQuantity: unitsToDecimal(usageUnits, 9),
		includedQuantity: String(pricing.included_quantity),
		billingUnits: String(pricing.billing_units),
	};
	const dimensional = pricing.rating_policy
		? priceEntries(
				{
					billingUnits: commonCharge.billingUnits,
					unitAmountMinor: BigInt(pricing.unit_amount_minor),
					pricingModel: pricing.pricing_model,
					tiers: await readPriceTiers(
						executor,
						key.projectId,
						String(pricing.price_component_id),
						pricing.currency,
					),
				},
				commonCharge.includedQuantity,
				await readPriceEntries(
					executor,
					key.projectId,
					key.subscriptionId,
					key.planItemId,
					periodStartAt,
					periodEndAt,
				),
			)
		: null;
	if (dimensional && decimalToUnits(dimensional.usageQuantity, 9) !== usageUnits)
		throw new Error("Priced usage does not reconcile with the locked windows");
	const charge = dimensional
		? { ...commonCharge, ...dimensional }
		: pricing.pricing_model === "flat"
			? calculateUsageCharge({
					...commonCharge,
					unitAmountMinor: BigInt(pricing.unit_amount_minor),
				})
			: calculateTieredUsageCharge({
					...commonCharge,
					pricingModel: pricing.pricing_model,
					tiers: await readPriceTiers(
						executor,
						key.projectId,
						String(pricing.price_component_id),
						pricing.currency,
					),
				});
	// The locked windows serialize threshold and closing claims. Segment zero is the sole closed-period basis for later corrections.
	const settled = pricing.threshold_amount_minor
		? await executeOne<{ billed: string; last: number; closed: boolean }>(
				executor,
				drizzleSql`SELECT coalesce(sum(amount_minor) FILTER (WHERE segment>0),0)::text billed,coalesce(max(segment),0) last,bool_or(segment=0) closed FROM usage_invoice_periods
 WHERE project_id=${key.projectId} AND subscription_id=${key.subscriptionId} AND plan_item_id=${key.planItemId}::bigint AND period_start_at=${periodStartAt}::timestamptz AND period_end_at=${periodEndAt}::timestamptz`,
			)
		: null;
	const amount = charge.amountMinor - BigInt(settled?.billed ?? 0);
	if (
		interim &&
		(!pricing.threshold_amount_minor ||
			settled?.closed ||
			amount < BigInt(pricing.threshold_amount_minor))
	)
		return null;
	const lines = dimensional ? await dimensionDelta(executor, key, dimensional.lines) : null;
	const segment = interim ? (settled?.last ?? 0) + 1 : 0;
	const inserted = await executeOne<{ id: string }>(
		executor,
		drizzleSql`
			INSERT INTO usage_invoice_periods (
				project_id, customer_id, subscription_id, provider, provider_account_id,
				plan_item_id, price_component_id, period_start_at, period_end_at, usage_quantity,
				included_quantity, billable_quantity, billing_units, unit_amount_minor,
				amount_minor, currency, status, invoiced_at,segment,priced_lines,invoice_terms
			)
			VALUES (
				${key.projectId}, ${pricing.customer_id}, ${key.subscriptionId},
				${pricing.provider}, ${pricing.provider_account_id},
				${key.planItemId}::bigint, ${String(pricing.price_component_id)}::bigint,
				${periodStartAt}::timestamptz, ${periodEndAt}::timestamptz,
				${charge.usageQuantity}::numeric, ${charge.includedQuantity}::numeric,
				${charge.billableQuantity}::numeric, ${String(pricing.billing_units)}::numeric,
				${pricing.unit_amount_minor}, ${amount.toString()}, ${pricing.currency},
				${amount === 0n ? "credited" : "pending"},
				${amount === 0n ? drizzleSql`now()` : null},${segment},${lines ? jsonb(lines) : null},${pricing.provider === "stripe" && pricing.invoice_terms?.collectionMethod === "send_invoice" ? jsonb(pricing.invoice_terms) : null}
			)
			ON CONFLICT (project_id, subscription_id, plan_item_id, period_start_at, period_end_at,segment)
			DO NOTHING
			RETURNING id
		`,
	);
	const period = await executeOne<UsageInvoicePeriodRow>(
		executor,
		drizzleSql`
			SELECT id,customer_id,priced_lines,subscription_id,plan_item_id,period_start_at::text,period_end_at::text,price_component_id,usage_quantity,included_quantity,
				billing_units, unit_amount_minor, amount_minor, currency, status
			FROM usage_invoice_periods
			WHERE project_id = ${key.projectId} AND segment=${segment}
				AND subscription_id = ${key.subscriptionId}
				AND plan_item_id = ${key.planItemId}::bigint
				AND period_start_at = ${periodStartAt}::timestamptz
				AND period_end_at = ${periodEndAt}::timestamptz
			FOR UPDATE
		`,
	);
	if (period === null) throw new Error("Closed usage period could not be materialized");
	return { inserted: inserted !== null, pricingModel: pricing.pricing_model, period };
}

/**
 * Locks an already materialized period without creating one. A confirmation that lands on a closed
 * window records its usage against the period only when the period exists; otherwise the recurring
 * worker invoices the window's final usage once no reservation is outstanding.
 */
export async function lockUsageInvoicePeriod(
	executor: QueryExecutor,
	key: UsageInvoicePeriodKey,
): Promise<{
	pricingModel: "flat" | "graduated" | "volume";
	period: UsageInvoicePeriodRow;
} | null> {
	const row = await executeOne<
		UsageInvoicePeriodRow & { pricing_model: "flat" | "graduated" | "volume" }
	>(
		executor,
		drizzleSql`
			SELECT period.id, period.customer_id, period.price_component_id, period.usage_quantity,period.priced_lines,period.subscription_id,period.plan_item_id,period.period_start_at::text,period.period_end_at::text,
				period.included_quantity, period.billing_units, period.unit_amount_minor,
				period.amount_minor, period.currency, period.status, price.pricing_model
			FROM usage_invoice_periods period
			JOIN price_components price
				ON price.project_id = period.project_id AND price.id = period.price_component_id
			WHERE period.segment=0 AND period.project_id = ${key.projectId}
				AND period.subscription_id = ${key.subscriptionId}
				AND period.plan_item_id = ${key.planItemId}::bigint
				AND period.period_start_at = ${timestamptz(key.periodStartAt)}::timestamptz
				AND period.period_end_at = ${timestamptz(key.periodEndAt)}::timestamptz
			FOR UPDATE OF period
		`,
	);
	if (row === null) return null;
	const { pricing_model: pricingModel, ...period } = row;
	return { pricingModel, period };
}

export interface UsageInvoicePeriodAdjustmentInput {
	projectId: string;
	period: UsageInvoicePeriodRow;
	pricingModel: "flat" | "graduated" | "volume";
	usageEventId: string;
	/** The event's recorded_at exactly as stored, so the adjustment's event reference matches. */
	usageEventRecordedAtExact: string;
	/** Signed: negative for a correction, positive for a confirmation after the period closed. */
	quantityDelta: string;
}

/**
 * Appends a rated adjustment to a materialized period. The period's stored usage plus every prior
 * adjustment is the invoiced usage; the delta is priced as the difference between the charge for
 * that usage and the charge after the change, so tiered prices settle exactly.
 */
export async function recordUsageInvoicePeriodAdjustment(
	executor: QueryExecutor,
	input: UsageInvoicePeriodAdjustmentInput,
): Promise<{ amountDelta: bigint; currency: string }> {
	const { period } = input;
	const prior = await executeOne<{ quantity: unknown }>(
		executor,
		drizzleSql`
			SELECT COALESCE(sum(quantity), 0)::text AS quantity
			FROM usage_invoice_adjustments
			WHERE project_id = ${input.projectId} AND closed_period_id = ${period.id}
		`,
	);
	const effectiveUsageUnits =
		decimalToUnits(databaseDecimal(period.usage_quantity, "closed period usage", 9), 9) +
		signedDecimalToUnits(String(prior?.quantity ?? "0"), 9);
	const adjustedUsageUnits = effectiveUsageUnits + signedDecimalToUnits(input.quantityDelta, 9);
	if (adjustedUsageUnits < 0n) {
		throw new Error("Closed-period correction exceeds invoiceable usage");
	}
	const commonPrice = {
		projectId: input.projectId,
		priceComponentId: String(period.price_component_id),
		pricingModel: input.pricingModel,
		includedQuantity: String(period.included_quantity),
		billingUnits: String(period.billing_units),
		currency: period.currency,
		unitAmountMinor: BigInt(period.unit_amount_minor),
	};
	const before = await calculatePersistedPriceCharge(executor, {
		...commonPrice,
		usageQuantity: unitsToDecimal(effectiveUsageUnits, 9),
	});
	const after = await calculatePersistedPriceCharge(executor, {
		...commonPrice,
		usageQuantity: unitsToDecimal(adjustedUsageUnits, 9),
	});
	let lines: RatedLine[] | null = null;
	if (
		period.priced_lines &&
		period.subscription_id &&
		period.plan_item_id &&
		period.period_start_at &&
		period.period_end_at
	) {
		const key = {
			projectId: input.projectId,
			subscriptionId: period.subscription_id,
			planItemId: String(period.plan_item_id),
			periodStartAt: period.period_start_at,
			periodEndAt: period.period_end_at,
		};
		const charge = priceEntries(
			{
				...commonPrice,
				tiers: await readPriceTiers(
					executor,
					input.projectId,
					commonPrice.priceComponentId,
					period.currency,
				),
			},
			commonPrice.includedQuantity,
			await readPriceEntries(
				executor,
				key.projectId,
				key.subscriptionId,
				key.planItemId,
				key.periodStartAt,
				key.periodEndAt,
			),
		);
		lines = await dimensionDelta(executor, key, charge.lines);
	}
	const amountDelta = lines
		? lines.reduce((n, l) => n + BigInt(l.amountMinor), 0n)
		: after.amountMinor - before.amountMinor;
	await executeRows(
		executor,
		drizzleSql`
			INSERT INTO usage_invoice_adjustments (
				project_id, closed_period_id, usage_event_id, usage_event_recorded_at,
				quantity, amount_minor, currency, status, invoiced_at,priced_lines
			)
			VALUES (
				${input.projectId}, ${period.id}, ${input.usageEventId},
				${input.usageEventRecordedAtExact}::timestamptz,
				${input.quantityDelta}::numeric, ${amountDelta.toString()},
				${period.currency}, ${amountDelta === 0n ? "credited" : "pending"},
				${amountDelta === 0n ? drizzleSql`now()` : null},${lines ? jsonb(lines) : null}
			)
			ON CONFLICT (project_id, usage_event_recorded_at, usage_event_id) DO NOTHING
		`,
	);
	return { amountDelta, currency: period.currency };
}

export async function calculatePersistedPriceCharge(
	executor: QueryExecutor,
	input: {
		projectId: string;
		priceComponentId: string;
		pricingModel: "flat" | "graduated" | "volume";
		usageQuantity: string;
		includedQuantity: string;
		billingUnits: string;
		unitAmountMinor: bigint;
		currency?: string;
	},
) {
	if (input.pricingModel === "flat") return calculateUsageCharge(input);
	return calculateTieredUsageCharge({
		usageQuantity: input.usageQuantity,
		includedQuantity: input.includedQuantity,
		billingUnits: input.billingUnits,
		pricingModel: input.pricingModel,
		tiers: await readPriceTiers(executor, input.projectId, input.priceComponentId, input.currency),
	});
}

function timestamptz(value: Date | string): string {
	return value instanceof Date ? value.toISOString() : value;
}

export async function readPriceTiers(
	executor: QueryExecutor,
	projectId: string,
	priceComponentId: string,
	currency?: string,
): Promise<
	Array<{ upToQuantity: string | null; unitAmountMinor: bigint; flatAmountMinor: bigint }>
> {
	const rows = await executeRows<{
		up_to_quantity: unknown;
		unit_amount_minor: string | number;
		flat_amount_minor: string | number;
	}>(
		executor,
		drizzleSql`
			SELECT t.up_to_quantity::text AS up_to_quantity, coalesce((book->'tiers'->t.ordinal->>'unitAmountMinor')::bigint,t.unit_amount_minor) unit_amount_minor,
 CASE WHEN book IS NULL THEN t.flat_amount_minor ELSE coalesce((book->'tiers'->t.ordinal->>'flatAmountMinor')::bigint,0) END flat_amount_minor
 FROM price_tiers t JOIN price_components pc ON pc.project_id=t.project_id AND pc.id=t.price_component_id LEFT JOIN LATERAL jsonb_array_elements(pc.price_book) book ON book->>'currency'=${currency ?? null}
 WHERE t.project_id = ${projectId} AND t.price_component_id = ${priceComponentId}::bigint
			ORDER BY ordinal
		`,
	);
	return rows.map((row) => ({
		upToQuantity: row.up_to_quantity === null ? null : String(row.up_to_quantity),
		unitAmountMinor: BigInt(row.unit_amount_minor),
		flatAmountMinor: BigInt(row.flat_amount_minor),
	}));
}

async function dimensionDelta(
	executor: QueryExecutor,
	key: UsageInvoicePeriodKey,
	current: RatedLine[],
) {
	const prior = await executeRows<{ lines: RatedLine[] }>(
		executor,
		drizzleSql`
 SELECT COALESCE(a.priced_lines,p.priced_lines) lines FROM usage_invoice_periods p
 LEFT JOIN LATERAL (
 SELECT p.priced_lines UNION ALL
 SELECT adj.priced_lines FROM usage_invoice_adjustments adj WHERE adj.project_id=p.project_id AND adj.closed_period_id=p.id
 ) a ON true
 WHERE p.project_id=${key.projectId} AND p.subscription_id=${key.subscriptionId} AND p.plan_item_id=${key.planItemId}::bigint
 AND p.period_start_at=${timestamptz(key.periodStartAt)}::timestamptz AND p.period_end_at=${timestamptz(key.periodEndAt)}::timestamptz ORDER BY p.segment`,
	);
	return lineDelta(
		current,
		prior.flatMap((p) => p.lines ?? []),
	);
}
