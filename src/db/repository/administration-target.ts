import { type SQL, sql } from "drizzle-orm";
import { jsonb } from "./query";
import type { QueryExecutor } from "./types";

/** Fixed target reads supplement list previews; no caller-controlled SQL identifiers. */
export async function administrationTarget(
	database: QueryExecutor,
	projectId: string,
	action: string,
	parameters: string[],
	body: unknown,
): Promise<unknown> {
	const [account = "", id = ""] = parameters;
	const customer = sql`SELECT id FROM customers WHERE project_id=${projectId} AND billing_account_id=${account}`;
	let query: SQL;
	switch (action) {
		case "debits.create": {
			const ids = (body as { allocations: { allocationId: string }[] }).allocations.map(
				(a) => a.allocationId,
			);
			query = sql`SELECT to_jsonb(a) - 'metadata' AS target FROM balance_allocations a WHERE a.project_id=${projectId} AND a.customer_id IN (${customer}) AND a.id IN (SELECT value::bigint FROM jsonb_array_elements_text(${jsonb(ids)})) ORDER BY a.id`;
			break;
		}
		case "topups.reset":
			query = sql`SELECT to_jsonb(p) - 'metadata' AS target FROM auto_topup_policies p WHERE p.project_id=${projectId} AND p.customer_id IN (${customer}) AND p.id=${id}::bigint`;
			break;
		case "licenses.release":
			query = sql`SELECT to_jsonb(a) AS target FROM license_assignments a JOIN license_pools p ON p.project_id=a.project_id AND p.id=a.license_pool_id WHERE a.project_id=${projectId} AND p.customer_id IN (${customer}) AND a.id=${id}::bigint`;
			break;
		case "promotions.redemptions.revoke":
			query = sql`SELECT to_jsonb(r) - 'metadata' AS target FROM promotion_redemptions r WHERE r.project_id=${projectId} AND r.id=${account}::uuid`;
			break;
		case "promotions.codes.deactivate":
			query = sql`SELECT to_jsonb(c) - 'code' - 'normalized_code' - 'code_hash' AS target FROM promotion_codes c WHERE c.project_id=${projectId} AND c.id=${id}::uuid`;
			break;
		case "usage.correct":
			query = sql`SELECT to_jsonb(e) - 'metadata' AS target FROM usage_events e WHERE e.project_id=${projectId} AND e.customer_id IN (${customer}) AND (e.id=${id}::uuid OR e.original_event_id=${id}::uuid) ORDER BY e.recorded_at,e.id`;
			break;
		case "projections.retry":
			query = sql`SELECT to_jsonb(j) - 'payload' AS target FROM projection_sync_jobs j WHERE j.project_id=${projectId} AND j.id=${account}::uuid`;
			break;
		case "pricing.execute":
		case "catalog.publish":
			query = sql`SELECT jsonb_build_object(
				'features', COALESCE((
					SELECT jsonb_agg(jsonb_build_object('key', feature.key, 'active', feature.active) ORDER BY feature.key)
					FROM features feature WHERE feature.project_id = project.id
				), '[]'::jsonb),
				'plans', COALESCE((
					SELECT jsonb_agg(jsonb_build_object('key', plan.key, 'active', plan.active) ORDER BY plan.key)
					FROM plans plan WHERE plan.project_id = project.id
				), '[]'::jsonb)
			) AS target FROM projects project WHERE project.id = ${projectId}`;
			break;
		case "webhooks.deliveries.retry":
			query = sql`SELECT jsonb_build_object(
				'projectId', delivery.project_id,
				'id', delivery.id,
				'endpointId', delivery.endpoint_id,
				'eventId', delivery.event_id,
				'eventType', event.type,
				'billingAccountId', customer.billing_account_id,
				'status', delivery.status,
				'attempts', delivery.attempts,
				'nextAttemptAt', delivery.next_attempt_at,
				'lastStatusCode', delivery.last_status_code,
				'lastAttemptAt', delivery.last_attempt_at,
				'deliveredAt', delivery.delivered_at,
				'occurredAt', event.occurred_at,
				'createdAt', delivery.created_at,
				'endpoint', jsonb_build_object(
					'id', endpoint.id,
					'enabled', endpoint.enabled,
					'disabledReason', endpoint.disabled_reason,
					'secretGeneration', endpoint.secret_generation,
					'previousSecretExpiresAt', endpoint.previous_secret_expires_at,
					'failingSince', endpoint.failing_since,
					'createdAt', endpoint.created_at,
					'updatedAt', endpoint.updated_at
				)
			) AS target
			FROM webhook_deliveries delivery
			JOIN domain_events event
				ON event.project_id = delivery.project_id AND event.id = delivery.event_id
			JOIN webhook_endpoints endpoint
				ON endpoint.project_id = delivery.project_id AND endpoint.id = delivery.endpoint_id
			LEFT JOIN customers customer
				ON customer.project_id = event.project_id AND customer.id = event.customer_id
			WHERE delivery.project_id = ${projectId} AND delivery.id = ${account}::uuid`;
			break;
		default:
			return null;
	}
	return Array.from(await database.execute<{ target: unknown }>(query), (row) => row.target);
}
