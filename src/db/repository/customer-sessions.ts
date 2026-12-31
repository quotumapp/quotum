import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { sha256Hex } from "../../billing/decimal";
import { BillingError, NotFoundBillingError } from "../../billing/errors";
import type { ProjectInstanceContext } from "../../projects/context";
import { RepositoryModule } from "./base";
import { executeOne } from "./query";

function secrets() {
	const accessToken = `qsa_${randomBytes(32).toString("base64url")}`;
	const refreshToken = `qsr_${randomBytes(32).toString("base64url")}`;
	return { accessToken, refreshToken };
}
interface Dates {
	accessExpiresAt: Date | string;
	expiresAt: Date | string;
}
function grant(sessionId: string, tokens: ReturnType<typeof secrets>, dates: Dates) {
	return {
		sessionId,
		...tokens,
		accessExpiresAt: new Date(dates.accessExpiresAt).toISOString(),
		expiresAt: new Date(dates.expiresAt).toISOString(),
	};
}
export function unauthorized() {
	return new BillingError("Invalid or expired customer session", "CUSTOMER_SESSION_INVALID", 401);
}
export class CustomerSessionRepository extends RepositoryModule {
	async create(
		project: ProjectInstanceContext,
		account: string,
		input: { origin: string; entityId?: string; includePrivatePlans?: boolean },
	) {
		const pid = project.projectInstanceId;
		return this.transaction(async (tx) => {
			// Same lock order as archive and erasure. Never mint against an implicit default plan.
			const customer = await executeOne<{ id: string }>(
				tx,
				sql`SELECT id FROM customers WHERE project_id=${pid} AND billing_account_id=${account} AND erased_at IS NULL FOR SHARE`,
			);
			if (!customer)
				throw new NotFoundBillingError("Account not found", "BILLING_ACCOUNT_NOT_FOUND");
			const entity =
				input.entityId === undefined
					? null
					: await executeOne<{ id: string }>(
							tx,
							sql`SELECT id FROM entities WHERE project_id=${pid} AND customer_id=${customer.id} AND external_id=${input.entityId} AND archived_at IS NULL FOR SHARE`,
						);
			if (input.entityId !== undefined && !entity)
				throw new NotFoundBillingError("Entity not found", "ENTITY_NOT_FOUND");
			const id = randomUUID(),
				tokens = secrets();
			const row = await executeOne<Dates>(
				tx,
				sql`INSERT INTO customer_sessions(id,project_id,customer_id,entity_id,origin,include_private_plans,access_digest,refresh_digest,access_expires_at,expires_at)
 VALUES (${id},${pid},${customer.id},${entity?.id ?? null},${input.origin},${input.includePrivatePlans ?? false},${sha256Hex(tokens.accessToken)},${sha256Hex(tokens.refreshToken)},clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '24 hours')
 RETURNING access_expires_at AS "accessExpiresAt",expires_at AS "expiresAt"`,
			);
			if (!row) throw new Error("Could not create customer session");
			return grant(id, tokens, row);
		});
	}

	async refresh(project: ProjectInstanceContext, account: string, id: string, token: string) {
		const pid = project.projectInstanceId,
			digest = sha256Hex(token);
		const result = await this.transaction(async (tx) => {
			const session = await executeOne<{ refresh_digest: string }>(
				tx,
				sql`SELECT s.refresh_digest FROM customer_sessions s
 JOIN customers c ON c.project_id=s.project_id AND c.id=s.customer_id
 WHERE s.project_id=${pid} AND s.id=${id} AND c.billing_account_id=${account} AND c.erased_at IS NULL
 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
 AND (s.entity_id IS NULL OR EXISTS(SELECT 1 FROM entities e WHERE e.project_id=s.project_id AND e.customer_id=s.customer_id AND e.id=s.entity_id AND e.archived_at IS NULL))
 FOR UPDATE OF s`,
			);
			if (!session) return null;
			if (session.refresh_digest !== digest) {
				// A proven replay revokes the family. Commit this even though the caller gets a 401.
				await tx.execute(sql`UPDATE customer_sessions SET revoked_at=clock_timestamp() WHERE project_id=${pid} AND id=${id}
 AND EXISTS(SELECT 1 FROM customer_session_rotations WHERE project_id=${pid} AND session_id=${id} AND digest=${digest})`);
				return null;
			}
			const tokens = secrets();
			const dates = await executeOne<Dates>(
				tx,
				sql`UPDATE customer_sessions SET access_digest=${sha256Hex(tokens.accessToken)},refresh_digest=${sha256Hex(tokens.refreshToken)},access_expires_at=least(clock_timestamp()+interval '5 minutes',expires_at)
 WHERE project_id=${pid} AND id=${id} AND expires_at>clock_timestamp() RETURNING access_expires_at AS "accessExpiresAt",expires_at AS "expiresAt"`,
			);
			if (!dates) return null;
			await tx.execute(
				sql`INSERT INTO customer_session_rotations(project_id,session_id,digest) VALUES(${pid},${id},${digest})`,
			);
			return grant(id, tokens, dates);
		});
		if (!result) throw unauthorized();
		return result;
	}

	async revoke(project: ProjectInstanceContext, account: string, id: string) {
		await this.database.execute(sql`UPDATE customer_sessions s SET revoked_at=clock_timestamp() FROM customers c
 WHERE s.project_id=${project.projectInstanceId} AND s.id=${id} AND s.revoked_at IS NULL
 AND c.project_id=s.project_id AND c.id=s.customer_id AND c.billing_account_id=${account}`);
	}

	// OPTIONS carries no bearer. This lookup can only route a public random handle and exact origin.
	async locate(id: string, origin: string) {
		return await executeOne<{ project_id: string }>(
			this.database,
			sql`SELECT project_id FROM customer_sessions WHERE id=${id} AND origin=${origin} AND revoked_at IS NULL AND expires_at>clock_timestamp()`,
		);
	}

	async authorize(project: ProjectInstanceContext, id: string, origin: string, token: string) {
		const row = await executeOne<{
			billingAccountId: string;
			entityId: string | null;
			includePrivatePlans: boolean;
		}>(
			this.database,
			sql`SELECT c.billing_account_id AS "billingAccountId", e.external_id AS "entityId", s.include_private_plans AS "includePrivatePlans"
 FROM customer_sessions s JOIN customers c ON c.project_id=s.project_id AND c.id=s.customer_id
 LEFT JOIN entities e ON e.project_id=s.project_id AND e.customer_id=c.id AND e.id=s.entity_id
 WHERE s.project_id=${project.projectInstanceId} AND s.id=${id} AND s.origin=${origin}
 AND s.access_digest=${sha256Hex(token)} AND s.revoked_at IS NULL AND s.access_expires_at>clock_timestamp()
 AND c.erased_at IS NULL AND (s.entity_id IS NULL OR (e.id IS NOT NULL AND e.archived_at IS NULL))`,
		);
		if (!row) throw unauthorized();
		return {
			billingAccountId: row.billingAccountId,
			entityId: row.entityId ?? undefined,
			includePrivatePlans: row.includePrivatePlans,
		};
	}

	async purge(limit: number) {
		await this.database.execute(sql`DELETE FROM customer_sessions s USING
 (SELECT project_id,id FROM customer_sessions WHERE expires_at<=now() ORDER BY expires_at LIMIT ${limit} FOR UPDATE SKIP LOCKED) old
 WHERE s.project_id=old.project_id AND s.id=old.id`);
	}
}
