import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { CurrencyReview } from "../../billing/currency";
import type {
	Contact,
	DirectoryItem,
	DirectoryQuery,
	EntityEdit,
	InvoicePreferences,
	ManagedEntity,
	Profile,
	ProfileEdit,
} from "../../billing/customer-management";
import {
	InvalidRequestError,
	NotFoundBillingError,
	PersistenceConflictError,
} from "../../billing/errors";
import type { ProjectInstanceContext } from "../../projects/context";
import { RepositoryModule } from "./base";
import { applyDefaultPlan, assertBillingAccountNotErased } from "./identities";
import { executeOne, executeRows, jsonb } from "./query";
import type { QueryExecutor } from "./types";
import { pricingEnabled, reviewCurrency } from "./web-currency";

type Project = ProjectInstanceContext;
const profileFields = sql`c.id,c.billing_account_id AS "billingAccountId",c.name,c.email,c.profile_version AS version,
 to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
 to_char(c.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "updatedAt"`;
const entityFields = sql`external_id AS "externalId",kind,metadata,version,created_at AS "createdAt",updated_at AS "updatedAt",archived_at AS "archivedAt"`;
const cursor = z.tuple([z.iso.datetime(), z.uuid(), z.enum(["newest", "oldest"])]);
function pageKey(input: DirectoryQuery) {
	if (input.from && input.to && Date.parse(input.from) >= Date.parse(input.to))
		throw new InvalidRequestError("Invalid creation range");
	if (!input.cursor) return null;
	try {
		const [date, id, sort] = cursor.parse(
			JSON.parse(Buffer.from(input.cursor, "base64url").toString()),
		);
		if (sort === input.sort) return { date, id };
	} catch {}
	throw new InvalidRequestError("Invalid customer cursor");
}
function nextMetadata(previous: Record<string, unknown>, input: Contact & Partial<ProfileEdit>) {
	const data = { ...(input.replaceMetadata ? {} : previous), ...input.metadata };
	for (const key of input.removeMetadata ?? []) delete data[key];
	if (Buffer.byteLength(JSON.stringify(data)) > 16384)
		throw new InvalidRequestError("Metadata exceeds 16 KiB");
	return data;
}
function stale(): never {
	throw new PersistenceConflictError(
		"The record changed. Reload before editing.",
		"CUSTOMER_VERSION_CONFLICT",
	);
}
async function audit(
	tx: QueryExecutor,
	pid: string,
	id: string,
	action: string,
	actor: string,
	version: number,
) {
	await tx.execute(
		sql`INSERT INTO customer_changes(project_id,customer_id,action,actor,version) VALUES(${pid},${id},${action},${actor},${version})`,
	);
}
async function read(tx: QueryExecutor, pid: string, account: string, lock = false) {
	const row = await executeOne<Profile>(
		tx,
		sql`SELECT ${profileFields},c.metadata FROM customers c WHERE c.project_id=${pid} AND c.billing_account_id=${account} AND c.erased_at IS NULL ${lock ? sql`FOR UPDATE` : sql``}`,
	);
	if (!row)
		throw new NotFoundBillingError("Billing account was not found", "BILLING_ACCOUNT_NOT_FOUND");
	return row;
}
export class CustomerManagement extends RepositoryModule {
	pricingEnabled(p: Project) {
		return pricingEnabled(this.database, p.projectInstanceId);
	}
	async finishCurrency(p: Project, account: string, session: string, paidCurrency: string | null) {
		await executeRows(
			this.database,
			sql`UPDATE checkout_requests r SET currency_released_at=coalesce(r.currency_released_at,now()),paid_currency=coalesce(r.paid_currency,upper(${paidCurrency}::text)) FROM customers c WHERE r.project_id=${p.projectInstanceId} AND r.customer_id=c.id AND c.project_id=r.project_id AND c.billing_account_id=${account} AND r.external_session_id=${session}`,
		);
	}
	async releaseCurrency(p: Project, account: string, key: string) {
		await executeRows(
			this.database,
			sql`UPDATE checkout_requests r SET currency_released_at=now() FROM customers c WHERE r.project_id=${p.projectInstanceId} AND r.customer_id=c.id AND c.project_id=r.project_id AND c.billing_account_id=${account} AND r.idempotency_key=${key} AND r.status='creating'`,
		);
	}
	pricing(
		p: Project,
		actor: string,
		query: CurrencyReview,
		execute?: { key: string; reviewHash: string },
	) {
		return this.transaction((tx) => reviewCurrency(tx, p.projectInstanceId, actor, query, execute));
	}

	async directory(project: Project, input: DirectoryQuery) {
		const pid = project.projectInstanceId;
		const asc = input.sort === "oldest";
		const pos = pageKey(input);
		const dir = asc ? sql`ASC` : sql`DESC`;
		// Prefix-only case-insensitive search (`q%`); backed by tenant-scoped
		// `(project_id, lower(col) text_pattern_ops)` B-tree indexes (no pg_trgm).
		const prefix = input.q ? `${input.q.replace(/[\\%_]/g, "\\$&")}%` : null;
		const rows = await executeRows<DirectoryItem>(
			this.database,
			sql`
 SELECT ${profileFields},
 coalesce((SELECT jsonb_agg(jsonb_build_object('planKey',m.key,'provider',m.provider,'status',m.status) ORDER BY m.priority,m.key,m.provider)
 FROM (
 SELECT p.key,s.provider,s.status,CASE WHEN s.status IN ('active','grace_period','billing_retry','cancelled') AND (s.expires_at IS NULL OR s.expires_at>now()) THEN 0 ELSE 2 END priority
 FROM subscriptions s LEFT JOIN plan_versions pv ON pv.project_id=s.project_id AND pv.id=s.plan_version_id LEFT JOIN plans p ON p.project_id=s.project_id AND p.id=pv.plan_id
 WHERE s.project_id=c.project_id AND s.customer_id=c.id
 UNION ALL SELECT p.key,NULL,'active',1 FROM plan_grants g JOIN plans p ON p.project_id=g.project_id AND p.id=g.plan_id
 WHERE g.project_id=c.project_id AND g.customer_id=c.id AND g.status='active' AND g.starts_at<=now() AND (g.ends_at IS NULL OR g.ends_at>now())
 ) m WHERE m.priority<2),'[]') plans,
 ARRAY(SELECT DISTINCT provider FROM provider_customers pc WHERE pc.project_id=c.project_id AND pc.customer_id=c.id UNION SELECT provider FROM subscriptions s WHERE s.project_id=c.project_id AND s.customer_id=c.id ORDER BY 1) providers
 FROM customers c WHERE c.project_id=${pid} AND c.erased_at IS NULL
 ${pos ? sql`AND (c.created_at,c.id) ${asc ? sql`>` : sql`<`} (${pos.date}::timestamptz,${pos.id}::uuid)` : sql``}
 ${input.from ? sql`AND c.created_at>=${input.from}::timestamptz` : sql``}
 ${input.to ? sql`AND c.created_at<${input.to}::timestamptz` : sql``}
 ${
		prefix
			? sql`AND (lower(c.billing_account_id) LIKE lower(${prefix}) OR lower(c.name) LIKE lower(${prefix}) OR c.email ILIKE ${prefix} OR c.id::text LIKE ${prefix}
 OR EXISTS (SELECT 1 FROM provider_customers pc WHERE pc.project_id=c.project_id AND pc.customer_id=c.id AND lower(pc.external_customer_id) LIKE lower(${prefix})))`
			: sql``
 }
 ${
		input.planKey || input.status || input.provider
			? sql`AND (
 EXISTS (SELECT 1 FROM subscriptions s LEFT JOIN plan_versions v ON v.project_id=s.project_id AND v.id=s.plan_version_id LEFT JOIN plans p ON p.project_id=s.project_id AND p.id=v.plan_id
 WHERE s.project_id=c.project_id AND s.customer_id=c.id
 ${input.planKey ? sql`AND p.key=${input.planKey}` : sql``}
 ${input.provider ? sql`AND s.provider=${input.provider}` : sql``}
 ${input.status ? sql`AND s.status=${input.status}` : input.planKey ? sql`AND s.status IN ('active','grace_period','billing_retry','cancelled') AND (s.expires_at IS NULL OR s.expires_at>now())` : sql``})
 ${input.provider && !input.planKey && !input.status ? sql`OR EXISTS(SELECT 1 FROM provider_customers pc WHERE pc.project_id=c.project_id AND pc.customer_id=c.id AND pc.provider=${input.provider})` : sql``}
 ${input.planKey && !input.provider && !input.status ? sql`OR EXISTS(SELECT 1 FROM plan_grants g JOIN plans p ON p.project_id=g.project_id AND p.id=g.plan_id WHERE g.project_id=c.project_id AND g.customer_id=c.id AND g.status='active' AND g.starts_at<=now() AND (g.ends_at IS NULL OR g.ends_at>now()) AND p.key=${input.planKey})` : sql``})`
			: sql``
 }
 ORDER BY c.created_at ${dir},c.id ${dir} LIMIT ${input.limit + 1}`,
		);
		const items = rows.slice(0, input.limit);
		const last = items.at(-1);
		return {
			items,
			nextCursor:
				rows.length > items.length && last
					? Buffer.from(JSON.stringify([last.createdAt, last.id, input.sort])).toString("base64url")
					: null,
		};
	}
	profile(project: Project, account: string) {
		return read(this.database, project.projectInstanceId, account);
	}
	async create(project: Project, account: string, contact: Contact, actor: string) {
		const pid = project.projectInstanceId;
		return this.transaction(async (tx) => {
			await assertBillingAccountNotErased(tx, pid, account);
			const created = await executeOne<{ id: string; billing_account_id: string }>(
				tx,
				sql`INSERT INTO customers(project_id,billing_account_id,name,email,email_managed,metadata)
 VALUES(${pid},${account},${contact.name ?? null},${contact.email ?? null},${contact.email !== undefined},${jsonb(nextMetadata({}, contact))})
 ON CONFLICT(project_id,billing_account_id) DO NOTHING RETURNING id,billing_account_id`,
			);
			if (created) {
				await assertBillingAccountNotErased(tx, pid, account);
				await applyDefaultPlan(tx, pid, created);
				await audit(tx, pid, created.id, "profile.create", actor, 1);
			}
			const row = await read(tx, pid, account, !created);
			if (
				!created &&
				((contact.name !== undefined && contact.name !== row.name) ||
					(contact.email !== undefined && contact.email !== row.email) ||
					Object.entries(contact.metadata ?? {}).some(
						([key, value]) => !isDeepStrictEqual(row.metadata[key], value),
					))
			)
				stale();
			if (!created && contact.email !== undefined) {
				const claimed = await executeOne<{ version: number }>(
					tx,
					sql`UPDATE customers SET email_managed=true,profile_version=profile_version+1,updated_at=clock_timestamp()
 WHERE project_id=${pid} AND id=${row.id} AND NOT email_managed RETURNING profile_version AS version`,
				);
				if (claimed) await audit(tx, pid, row.id, "profile.update", actor, claimed.version);
			}
			return { id: account, createdAt: row.createdAt };
		});
	}
	async update(project: Project, account: string, edit: ProfileEdit, actor: string) {
		const pid = project.projectInstanceId;
		return this.transaction(async (tx) => {
			const old = await read(tx, pid, account, true);
			if (old.version !== edit.version) stale();
			await tx.execute(sql`UPDATE customers SET name=${edit.name === undefined ? old.name : edit.name},email=${edit.email === undefined ? old.email : edit.email},email_managed=email_managed OR ${edit.email !== undefined},
 metadata=${jsonb(nextMetadata(old.metadata, edit))},profile_version=profile_version+1,updated_at=clock_timestamp()
 WHERE project_id=${pid} AND id=${old.id}`);
			await audit(tx, pid, old.id, "profile.update", actor, old.version + 1);
			return read(tx, pid, account);
		});
	}
	async savePreferences(
		project: Project,
		account: string,
		version: number,
		preferences: InvoicePreferences,
		actor: string,
	) {
		const pid = project.projectInstanceId;
		return this.transaction(async (tx) => {
			const old = await read(tx, pid, account, true);
			if (old.version !== version) stale();
			await tx.execute(
				sql`UPDATE customers SET invoice_preferences=${jsonb(preferences)}, profile_version=profile_version+1,updated_at=clock_timestamp() WHERE project_id=${pid} AND id=${old.id}`,
			);
			await audit(tx, pid, old.id, "invoice.preferences", actor, version + 1);
			return { version: version + 1, preferences };
		});
	}

	async entity(
		project: Project,
		account: string,
		externalId: string,
		edit: EntityEdit,
		actor: string,
	) {
		const pid = project.projectInstanceId;
		return this.transaction(async (tx) => {
			const owner = await read(tx, pid, account, true);
			const entity = await executeOne<ManagedEntity>(
				tx,
				sql`SELECT id::text, ${entityFields} FROM entities WHERE project_id=${pid} AND customer_id=${owner.id} AND external_id=${externalId} FOR UPDATE`,
			);
			if (!entity) throw new NotFoundBillingError("Entity was not found", "ENTITY_NOT_FOUND");
			if (entity.version !== edit.version) stale();
			if (Boolean(entity.archivedAt) !== (edit.action === "restore"))
				throw new PersistenceConflictError(
					"Reload the entity and check its archive state",
					"ENTITY_STATE_CONFLICT",
				);
			if (edit.action === "archive") {
				const busy = await executeOne(
					tx,
					sql`SELECT 1 WHERE
 EXISTS (SELECT 1 FROM reservations WHERE project_id=${pid} AND entity_id=${entity.id} AND status='active')
 OR EXISTS(SELECT 1 FROM subscriptions WHERE project_id=${pid} AND entity_id=${entity.id} AND status IN ('active','billing_retry','grace_period','cancelled') AND (expires_at IS NULL OR expires_at>now()))
 OR EXISTS(SELECT 1 FROM license_assignments WHERE project_id=${pid} AND entity_id=${entity.id} AND revoked_at IS NULL)
 OR EXISTS(SELECT 1 FROM balance_allocations WHERE project_id=${pid} AND entity_id=${entity.id} AND reversed_at IS NULL AND (expires_at IS NULL OR expires_at>now()) AND (held_quantity>0 OR quantity>consumed_quantity+reversed_quantity))
 OR EXISTS(SELECT 1 FROM auto_topup_policies p LEFT JOIN auto_topup_jobs j ON j.project_id=p.project_id AND j.policy_id=p.id
 WHERE p.project_id=${pid} AND p.entity_id=${entity.id} AND (p.active OR j.status IN ('pending','processing','provider_action_required','requires_review')))
 OR EXISTS(SELECT 1 FROM usage_invoice_periods u JOIN subscriptions s ON u.project_id=s.project_id AND u.subscription_id=s.id WHERE u.project_id=${pid} AND s.entity_id=${entity.id} AND (u.status IN ('pending','processing','failed') OR EXISTS(SELECT 1 FROM usage_invoice_adjustments a WHERE a.project_id=u.project_id AND a.closed_period_id=u.id AND a.status IN ('pending','processing','failed'))))
 OR EXISTS(
  SELECT 1 FROM usage_windows w
  JOIN subscriptions s ON s.project_id=w.project_id AND s.id=w.subscription_id
  JOIN plan_items pi ON pi.project_id=w.project_id AND pi.id=w.anchor_plan_item_id
  JOIN price_components pc ON pc.project_id=pi.project_id AND pc.plan_item_id=pi.id AND pc.component_kind='metered_overage'
  WHERE w.project_id=${pid} AND s.entity_id=${entity.id} AND pi.overage_policy='allowed'
   AND w.window_end_at<=now() AND NOT EXISTS (
    SELECT 1 FROM usage_invoice_periods p WHERE p.project_id=w.project_id AND p.subscription_id=w.subscription_id
     AND p.plan_item_id=w.anchor_plan_item_id AND p.period_start_at=w.window_start_at AND p.period_end_at=w.window_end_at AND p.segment=0))
 OR EXISTS(SELECT 1 FROM subscription_changes sc JOIN subscriptions s ON sc.project_id=s.project_id AND sc.subscription_id=s.id WHERE sc.project_id=${pid} AND s.entity_id=${entity.id} AND sc.status IN ('pending','processing'))
 `,
				);
				if (busy)
					throw new PersistenceConflictError(
						"Resolve outstanding usage, balances, licenses, subscriptions or billing jobs first",
						"ENTITY_IN_USE",
					);
			}
			const row = await executeOne<ManagedEntity>(
				tx,
				sql`UPDATE entities SET
 kind=${edit.action === "update" ? (edit.kind ?? entity.kind) : entity.kind},
 metadata=${jsonb(edit.action === "update" ? nextMetadata(entity.metadata, edit) : entity.metadata)},
 archived_at=CASE WHEN ${edit.action === "archive"} THEN clock_timestamp() ELSE NULL END,
 version=version+1,updated_at=clock_timestamp()
 WHERE project_id=${pid} AND customer_id=${owner.id} AND id=${entity.id} RETURNING id::text,${entityFields}`,
			);
			if (!row) stale();
			if (edit.action === "archive")
				await tx.execute(
					sql`UPDATE customer_sessions SET revoked_at=clock_timestamp() WHERE project_id=${pid} AND customer_id=${owner.id} AND entity_id=${entity.id} AND revoked_at IS NULL`,
				);
			await audit(tx, pid, owner.id, `entity.${edit.action}:${entity.id}`, actor, row.version);
			return row;
		});
	}
}
