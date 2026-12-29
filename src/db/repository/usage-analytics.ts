import { sql } from "drizzle-orm";
import { databaseDecimal } from "../../billing/decimal";
import { InvalidRequestError } from "../../billing/errors";
import type {
	AnalyticsFilters,
	UsageDimensionValue,
	UsageSeriesInput,
	UsageSeriesPage,
	UsageSeriesPoint,
} from "../../billing/insights";
import { decodeSeriesCursor, nextSeriesCursor, seriesScope } from "../../billing/series-cursor";
import { executeRows, jsonb } from "./query";
import type { QueryExecutor } from "./types";

// Read only pricing keys saved by the rating engine. A later catalog can retire
// values and entire dimensions, so include the meter's historical price policies.
export async function validateAnalyticsDimensions(
	db: QueryExecutor,
	projectId: string,
	input: AnalyticsFilters & { featureKey?: string; groupBy?: string },
) {
	const keys = new Set(Object.keys(input.dimensions ?? {}));
	if (input.groupBy?.startsWith("dimension.")) keys.add(input.groupBy.slice(10));
	if (!keys.size) return;
	const declared = await executeRows<{ key: string }>(
		db,
		sql`
			WITH policies AS (
				SELECT r.rating_policy
				FROM rate_card_entries r
				JOIN features f ON f.project_id = r.project_id AND f.id = r.meter_feature_id
				WHERE r.project_id = ${projectId} AND f.key = ${input.featureKey}
				UNION ALL
				SELECT p.rating_policy
				FROM price_components p
				JOIN plan_items i ON i.project_id = p.project_id AND i.id = p.plan_item_id
				JOIN features f ON f.project_id = i.project_id AND f.id = i.feature_id
				WHERE p.project_id = ${projectId} AND f.key = ${input.featureKey}
			)
			SELECT DISTINCT dimension->>'key' AS key
			FROM policies, jsonb_array_elements(rating_policy->'dimensions') dimension
		`,
	);
	for (const row of declared) keys.delete(row.key);
	if (keys.size) throw new InvalidRequestError("Unknown pricing dimension for this feature");
}

export function analyticsWhere(input: AnalyticsFilters) {
	const conditions = sql``;
	if (input.entityId !== undefined)
		conditions.append(sql` AND entity.external_id = ${input.entityId}`);
	if (input.accountOnly) conditions.append(sql` AND event.entity_id IS NULL`);
	if (input.walletFeatureKey) conditions.append(sql` AND wallet.key = ${input.walletFeatureKey}`);
	for (const [key, value] of Object.entries(input.dimensions ?? {})) {
		const field = sql`event.rate_inputs->'pricing'->'dimensions'->${key}::text`;
		conditions.append(
			value === null ? sql` AND (${field}) IS NULL` : sql` AND (${field}) = ${jsonb(value)}`,
		);
	}
	return conditions;
}

interface SeriesRow {
	period_start: Date | string;
	feature_key: string;
	feature_unit: string;
	wallet_key: string;
	wallet_unit: string;
	group_value: UsageDimensionValue;
	quantity: string;
	wallet_quantity: string;
	event_count: string;
}
function signed(value: string) {
	return value.startsWith("-")
		? `-${databaseDecimal(value.slice(1), "usage series")}`
		: databaseDecimal(value, "usage series");
}

export function seriesQuery(
	projectId: string,
	customerId: string,
	input: UsageSeriesInput,
	scope: string,
) {
	const cursor = input.cursor ? decodeSeriesCursor(input.cursor) : null;
	if (cursor && cursor.scope !== scope)
		throw new InvalidRequestError("Usage series cursor does not match this query");
	const group =
		input.groupBy === "entity"
			? sql`to_jsonb(entity.external_id)`
			: input.groupBy
				? sql`event.rate_inputs->'pricing'->'dimensions'->${input.groupBy.slice(10)}::text`
				: sql`NULL::jsonb`;
	// Legacy requests aggregate by meter. Paged clients also separate different
	// wallets so changing the wallet never combines incompatible units.
	const split = input.limit !== undefined;
	return sql`
		WITH points AS (
			SELECT date_trunc(${input.interval}, event.recorded_at, 'UTC') AS period_start,
				feature.key COLLATE "C" AS feature_key, feature.unit AS feature_unit,
				${split ? sql`wallet.key COLLATE "C"` : sql`''::text`} AS wallet_key,
				${split ? sql`wallet.unit` : sql`''::text`} AS wallet_unit,
				COALESCE(${group}, 'null'::jsonb) AS group_value,
				sum(event.quantity)::text AS quantity,
				sum(event.wallet_quantity)::text AS wallet_quantity,
				count(*)::text AS event_count
			FROM usage_events event
			JOIN features feature
				ON feature.project_id = event.project_id AND feature.id = event.meter_feature_id
			JOIN features wallet
				ON wallet.project_id = event.project_id AND wallet.id = event.wallet_feature_id
			LEFT JOIN entities entity
				ON entity.project_id = event.project_id AND entity.id = event.entity_id
				AND entity.customer_id = event.customer_id
			WHERE event.project_id = ${projectId} AND event.customer_id = ${customerId}
				AND event.recorded_at >= ${input.from.toISOString()}
				AND event.recorded_at < ${input.to.toISOString()}
				${input.featureKey === undefined ? sql`` : sql`AND feature.key = ${input.featureKey}`}
				${analyticsWhere(input)}
			GROUP BY 1, 2, 3, 4, 5, 6
		)
		SELECT * FROM points
		${
			cursor
				? sql`WHERE (period_start, feature_key, wallet_key, group_value) >
			(${cursor.period}::timestamptz, ${cursor.feature}::text, ${cursor.wallet}::text, ${jsonb(cursor.group)})`
				: sql``
		}
		ORDER BY period_start, feature_key, wallet_key, group_value
		${input.limit === undefined ? sql`` : sql`LIMIT ${input.limit + 1}`}
	`;
}

export async function readSeries(
	db: QueryExecutor,
	projectId: string,
	customerId: string,
	input: UsageSeriesInput,
	cutoff: Date,
): Promise<UsageSeriesPage> {
	await validateAnalyticsDimensions(db, projectId, input);
	const scope = seriesScope(projectId, input);
	const rows = await executeRows<SeriesRow>(db, seriesQuery(projectId, customerId, input, scope));
	const items: UsageSeriesPoint[] = rows.slice(0, input.limit).map((row) => ({
		periodStart: new Date(row.period_start).toISOString(),
		featureKey: row.feature_key,
		featureUnit: row.feature_unit,
		...(input.limit === undefined
			? {}
			: { walletFeatureKey: row.wallet_key, walletUnit: row.wallet_unit }),
		...(input.groupBy ? { groupValue: row.group_value } : {}),
		quantity: signed(row.quantity),
		walletQuantity: signed(row.wallet_quantity),
		eventCount: Number(row.event_count),
	}));
	const last = items.at(-1);
	return {
		items,
		...(input.limit === undefined
			? {}
			: {
					nextCursor:
						last && rows.length > items.length ? nextSeriesCursor(scope, input, last) : null,
				}),
		...(input.from < cutoff ? { retainedFrom: cutoff.toISOString() } : {}),
	};
}
