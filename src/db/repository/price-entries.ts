import { sql } from "drizzle-orm";
import type { PriceState, RatedEntry } from "../../billing/dimensional-overage";
import type { RatingTrace } from "../../billing/dimensions";
import { executeRows, jsonb } from "./query";
import type { QueryExecutor } from "./types";

export function readPriceEntries(
	executor: QueryExecutor,
	projectId: string,
	subscriptionId: string,
	planItemId: string,
	start: Date | string,
	end: Date | string,
) {
	const iso = (value: string | Date) => (typeof value === "string" ? value : value.toISOString());
	return executeRows<RatedEntry>(
		executor,
		sql`SELECT e.event_id::text AS "eventId",e.remaining::text AS quantity,e.pricing
 FROM usage_price_entries e JOIN usage_windows w ON w.project_id=e.project_id AND w.id=e.window_id
 WHERE e.project_id=${projectId} AND w.subscription_id=${subscriptionId} AND w.anchor_plan_item_id=${planItemId}::bigint
 AND w.window_start_at=${iso(start)}::timestamptz AND w.window_end_at=${iso(end)}::timestamptz AND e.remaining>0 ORDER BY e.id`,
	);
}

export async function appendPriceEntry(
	executor: QueryExecutor,
	projectId: string,
	windowId: string,
	eventId: string,
	qty: string,
	pricing?: RatingTrace,
	state?: PriceState,
) {
	if (pricing)
		await executeRows(
			executor,
			sql`INSERT INTO usage_price_entries (project_id,window_id,event_id,remaining,pricing,closing_state)
 VALUES (${projectId},${windowId}::bigint,${eventId},${qty}::numeric,${jsonb(pricing)},${state ? jsonb(state) : null})`,
		);
}
