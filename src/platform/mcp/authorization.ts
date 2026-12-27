import { insertPlatformAuditEvent } from "../audit";
import type { MerchantRole, MerchantScope } from "../contracts";
import type { MerchantSql } from "../database";
import { canProposeBillingChanges, digest, MerchantError, requireCapability } from "../security";
import type { MerchantStore } from "../store";
import { EMPTY_MCP_CONSENT_SELECTION } from "./consent-context";
import {
	availableMcpPermissions,
	availableMcpScopes,
	effectiveGrantScopes,
	effectivePermissionsForGrant,
	effectiveSandboxExecutionForGrant,
	grantPermissions,
	grantScopes,
	isLegacyWriteGrant,
	MCP_READ_SCOPE,
	type McpConsentDecision,
	type McpConsentSelection,
	resolveMcpConsentSelection,
	scopeList,
	validateMcpRequestedScopes,
} from "./permissions";

export { MCP_WRITE_SCOPE } from "./permissions";

export const MCP_ORGANIZATION_CLAIM = "https://quotum.dev/organization";
export const MCP_GRANT_CLAIM = "https://quotum.dev/mcp_authorization";
export const MCP_GRANT_MS = 30 * 24 * 60 * 60_000;

/** Why a grant ended; recorded in the metadata of its `mcp.revoked` audit event. */
export type McpRevokeReason =
	| "scope_changed"
	| "user"
	| "client"
	| "code_replay"
	| "refresh_replay"
	| "issuance_failed"
	| "password_reset"
	| "second_factor_reset";

export interface McpOrganizationScope {
	organizationSlug: string;
}

export interface McpTarget {
	projectKey: string;
	environment: "sandbox" | "production";
}

export interface McpGrant {
	id: string;
	principal_id: string;
	organization_id: string;
	client_id: string;
	client_name: string;
	scopes: string[];
	permissions: unknown;
	sandbox_execution: boolean;
	auto_settings?: unknown;
	proof_session_id: string | null;
	code_hash: string | null;
	created_at: Date;
	expires_at: Date;
	approved_at: Date | null;
	revoked_at: Date | null;
}

/** Remote tools target active environments only; setup completeness does not affect access. */
export function environmentUsable(instance: {
	lifecycleStatus: string;
	environment: string;
	internalProject: boolean;
}): boolean {
	return (
		instance.lifecycleStatus === "active" &&
		!instance.internalProject &&
		instance.environment !== "internal"
	);
}

export type McpEnvironmentStatus = "active";

/** The status of an environment `environmentUsable` accepted. */
export function environmentStatus(): McpEnvironmentStatus {
	return "active";
}

/**
 * Continuation signatures/timestamps change between steps; authorization parameters do not. The
 * scope is left out: a consent may narrow it, and the grant row holds what was requested.
 */
export function authorizationFingerprint(query: string | URLSearchParams): string {
	const params = typeof query === "string" ? new URLSearchParams(query) : query;
	return digest(
		JSON.stringify(
			[
				"client_id",
				"redirect_uri",
				"state",
				"code_challenge",
				"code_challenge_method",
				"resource",
			].map((key) => [key, params.getAll(key).sort()]),
		),
	);
}

/**
 * Which provider reference binds this grant. New consents bind the provider record to the
 * immutable grant id; a stored legacy grant (no explicit permission selection) may keep its
 * existing organization reference as read-only.
 */
export function grantMatchesProviderReference(
	grant: Pick<McpGrant, "id" | "organization_id" | "permissions">,
	referenceId: string | undefined,
): boolean {
	if (typeof referenceId !== "string" || referenceId.length === 0) return false;
	if (referenceId === grant.id) return true;
	return grantPermissions(grant.permissions) === null && referenceId === grant.organization_id;
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

export class McpAuthorizations {
	constructor(readonly store: MerchantStore) {}

	tokenHash(token: string): string {
		return this.store.hash(`mcp:${token}`);
	}

	async proof(sessionId: string, query: string, tx: MerchantSql = this.store.sql) {
		const hash = authorizationFingerprint(query);
		const [proof] = await tx<
			{ user_id: string; mcp_request_hash: string | null }[]
		>`SELECT user_id,mcp_request_hash FROM platform_auth_sessions WHERE id=${sessionId} AND expires_at>${this.store.now()} AND proof_at>${new Date(this.store.now().getTime() - 300_000)} AND auth_method IS NOT NULL FOR UPDATE`;
		if (!proof)
			throw new MerchantError(
				"AUTHENTICATION_INCOMPLETE",
				"Sign in again to authorize access.",
				401,
			);
		if (proof.mcp_request_hash !== null && proof.mcp_request_hash !== hash)
			throw new MerchantError(
				"AUTHORIZATION_IN_PROGRESS",
				"This sign-in belongs to another authorization. Start again.",
				409,
			);
		await tx`UPDATE platform_auth_sessions SET mcp_request_hash=${hash} WHERE id=${sessionId}`;
		return this.principal(proof.user_id, tx);
	}

	async principal(userId: string, tx: MerchantSql = this.store.sql) {
		const [row] = await tx<
			{ id: string; name: string; email: string }[]
		>`SELECT p.id,u.name,u.email FROM platform_principals p JOIN platform_auth_users u ON u.id=p.auth_user_id WHERE p.auth_user_id=${userId} AND p.status='active' AND u.email_verified=true`;
		if (!row) throw new MerchantError("FORBIDDEN", "This account cannot authorize access.", 403);
		return row;
	}

	async context(sessionId: string, query: string) {
		const principal = await this.store.sql.begin((tx) => this.proof(sessionId, query, tx));
		const clientId = new URLSearchParams(query).get("client_id") ?? "";
		const [client] = await this.store.sql<
			{ id: string; name: string }[]
		>`SELECT client_id AS id,COALESCE(name,client_id) AS name FROM platform_auth_oauth_clients WHERE client_id=${clientId} AND disabled IS NOT TRUE`;
		if (!client)
			throw new MerchantError("INVALID_REQUEST", "Restart authorization in your AI client.");
		const memberships = await this.store.memberships(principal.id);
		const scopes = this.requestedScopes(query);
		const organizations = memberships
			.filter((membership) => membership.capabilities.includes("billing.read"))
			.map((membership) => ({
				scope: { organizationSlug: membership.organizationSlug },
				organizationName: membership.organizationName,
				role: membership.role,
				availablePermissions: availableMcpPermissions({
					role: membership.role,
					requestedScopes: scopes,
					config: this.store.config,
				}),
				canPropose: canProposeBillingChanges(membership.role),
			}));
		const selected = await this.selection(sessionId);
		const organization = memberships.find(
			(membership) => membership.organizationId === selected?.organization_id,
		);
		return {
			principal,
			client,
			scopes,
			organizations,
			selection:
				organizations.find((item) => item.scope.organizationSlug === organization?.organizationSlug)
					?.scope ?? null,
		};
	}

	async selection(sessionId: string) {
		const [grant] = await this.store.sql<
			McpGrant[]
		>`SELECT * FROM platform_mcp_authorizations WHERE proof_session_id=${sessionId}`;
		return grant ?? null;
	}

	requestedScopes(query: string): string[] {
		const scopes = [
			...new Set(
				(new URLSearchParams(query).get("scope") ?? MCP_READ_SCOPE).split(" ").filter(Boolean),
			),
		];
		validateMcpRequestedScopes(scopes, this.store.config);
		return scopes;
	}

	async select(sessionId: string, query: string, scope: McpOrganizationScope) {
		return this.store.sql.begin(async (tx) => {
			const principal = await this.proof(sessionId, query, tx);
			const access = await this.authorizeOrganization(principal.id, scope);
			const clientId = new URLSearchParams(query).get("client_id") ?? "";
			const [client] = await tx<
				{ name: string }[]
			>`SELECT COALESCE(name,client_id) AS name FROM platform_auth_oauth_clients WHERE client_id=${clientId} AND disabled IS NOT TRUE`;
			if (!client)
				throw new MerchantError("INVALID_REQUEST", "Restart authorization in your AI client.");
			await tx`INSERT INTO platform_mcp_authorizations(principal_id,organization_id,client_id,client_name,scopes,proof_session_id,created_at,expires_at) VALUES(${principal.id},${access.organizationId},${clientId},${client.name},${JSON.stringify(this.requestedScopes(query))}::text::jsonb,${sessionId},${this.store.now()},${new Date(this.store.now().getTime() + MCP_GRANT_MS)}) ON CONFLICT(proof_session_id) DO NOTHING`;
			const [grant] = await tx<
				McpGrant[]
			>`SELECT * FROM platform_mcp_authorizations WHERE proof_session_id=${sessionId}`;
			if (!grant || grant.organization_id !== access.organizationId || grant.client_id !== clientId)
				throw new MerchantError(
					"AUTHORIZATION_IN_PROGRESS",
					"This sign-in already selected an organization. Start again.",
					409,
				);
			return { organizationId: grant.organization_id };
		});
	}

	async authorizeOrganization(principalId: string, scope: McpOrganizationScope) {
		const member = await this.store.membership(this.store.sql, principalId, scope.organizationSlug);
		requireCapability(member.role, "billing.read");
		return { principalId, organizationId: member.organization_id, member };
	}

	/** Resolve a call's explicit target only inside its browser-authorized organization. */
	async target(
		authorizationId: string,
		target: McpTarget,
		verified?: Awaited<ReturnType<McpAuthorizations["validate"]>>,
		executor: MerchantSql = this.store.sql,
	) {
		const grant = verified ?? (await this.byId(authorizationId, executor));
		const projects = await executor.instances.forPrincipal(grant.principal_id);
		const project = projects.find(
			(item) => item.organizationSlug === grant.organizationSlug && item.key === target.projectKey,
		);
		const instance = project?.instances.find(
			(item) => item.environment === target.environment && environmentUsable(item),
		);
		if (!project || !instance)
			throw new MerchantError(
				"CONTEXT_UNAVAILABLE",
				"The selected environment is unavailable.",
				404,
			);
		const scope: MerchantScope = {
			kind: "merchant",
			organizationSlug: grant.organizationSlug,
			projectKey: project.key,
			environment: target.environment,
		};
		return {
			grant,
			member: grant.member,
			scope,
			environmentStatus: environmentStatus(),
			context: { projectInstanceId: instance.id, actor: `merchant:${grant.principal_id}` },
		};
	}

	async projects(authorizationId: string) {
		const grant = await this.byId(authorizationId);
		const projects = await this.store.sql.instances.forPrincipal(grant.principal_id);
		return {
			organizationSlug: grant.organizationSlug,
			projects: projects
				.filter((item) => item.organizationSlug === grant.organizationSlug)
				.map((project) => ({
					projectKey: project.key,
					name: project.name,
					environments: project.instances.filter(environmentUsable).map((instance) => ({
						environment: instance.environment,
						status: environmentStatus(),
					})),
				})),
		};
	}

	async validate(
		grant: McpGrant | undefined,
		approved = true,
		executor: MerchantSql = this.store.sql,
	) {
		if (
			!grant ||
			grant.revoked_at ||
			grant.expires_at <= this.store.now() ||
			(approved && !grant.approved_at)
		)
			throw new MerchantError(
				"MCP_AUTHORIZATION_REVOKED",
				"Reconnect Quotum to authorize access.",
				401,
			);
		const [principal] = await executor<
			{ auth_user_id: string }[]
		>`SELECT p.auth_user_id FROM platform_principals p JOIN platform_auth_oauth_clients c ON c.client_id=${grant.client_id} WHERE p.id=${grant.principal_id} AND p.status='active' AND c.disabled IS NOT TRUE`;
		if (!principal) throw new MerchantError("FORBIDDEN", "This account cannot access Quotum.", 403);
		const [organization] = await executor<
			{ slug: string }[]
		>`SELECT slug FROM platform_organizations WHERE id=${grant.organization_id} AND status='active'`;
		if (!organization)
			throw new MerchantError("FORBIDDEN", "The organization is unavailable.", 403);
		const member = await this.store.membership(executor, grant.principal_id, organization.slug);
		requireCapability(member.role, "billing.read");
		const scopes = effectiveGrantScopes(grant, this.store.config);
		if (!scopes.includes(MCP_READ_SCOPE))
			throw new MerchantError(
				"MCP_AUTHORIZATION_REVOKED",
				"Reconnect Quotum to authorize access.",
				401,
			);
		const permissions = grantPermissions(grant.permissions);
		return {
			...grant,
			scopes,
			permissions,
			legacyWrite: isLegacyWriteGrant(grant),
			userId: principal.auth_user_id,
			organizationSlug: organization.slug,
			member,
		};
	}

	async byId(id: string, executor: MerchantSql = this.store.sql) {
		const [grant] = await executor<McpGrant[]>`
			SELECT * FROM platform_mcp_authorizations WHERE id=${id}`;
		return this.validate(grant, true, executor);
	}

	async revokeCode(code: string, clientId: string) {
		const [grant] = await this.store.sql<
			McpGrant[]
		>`SELECT * FROM platform_mcp_authorizations WHERE code_hash=${this.tokenHash(code)} AND client_id=${clientId}`;
		if (grant) await this.revoke(grant.id, grant.principal_id, "code_replay");
	}

	private async consentRow(sessionId: string, tx: MerchantSql = this.store.sql) {
		const [row] = await tx<
			{
				scopes: unknown;
				permissions: unknown;
				sandbox_execution: boolean;
				code_hash: string | null;
				role: MerchantRole | null;
			}[]
		>`SELECT g.scopes,g.permissions,g.sandbox_execution,g.code_hash,m.role FROM platform_mcp_authorizations g LEFT JOIN platform_memberships m ON m.principal_id=g.principal_id AND m.organization_id=g.organization_id AND m.status='active' WHERE g.proof_session_id=${sessionId} FOR UPDATE OF g`;
		if (!row)
			throw new MerchantError("INVALID_REQUEST", "Restart authorization in your AI client.");
		return row;
	}

	/**
	 * Resolve and validate the consent's saved selections against this sign-in's selected
	 * organization, its original requested scopes and the member's live role.
	 */
	async consentDecision(
		sessionId: string,
		granted: string[] | null,
		selection: McpConsentSelection = EMPTY_MCP_CONSENT_SELECTION,
		tx: MerchantSql = this.store.sql,
	): Promise<McpConsentDecision> {
		const row = await this.consentRow(sessionId, tx);
		return resolveMcpConsentSelection({
			role: row.role,
			requestedScopes: grantScopes(row.scopes),
			grantedScopes: granted,
			selection,
			config: this.store.config,
		});
	}

	/** Seal consent while the browser proof is fresh; the code then owns its own lifetime. */
	async issueCode(
		code: string,
		sessionId: string,
		query: string,
		expiresAt: Date,
		selection: McpConsentSelection = EMPTY_MCP_CONSENT_SELECTION,
	) {
		await this.store.sql.begin(async (tx) => {
			await this.proof(sessionId, query, tx);
			const queryScopes = scopeList(new URLSearchParams(query).get("scope"));
			const row = await this.consentRow(sessionId, tx);
			const decision = resolveMcpConsentSelection({
				role: row.role,
				requestedScopes: grantScopes(row.scopes),
				grantedScopes: queryScopes,
				selection,
				config: this.store.config,
			});
			if (queryScopes !== null && !sameStringList(queryScopes, decision.scopes))
				throw new MerchantError("INVALID_REQUEST", "Restart authorization in your AI client.");
			const hash = this.tokenHash(code);
			if (row.code_hash !== null) {
				if (row.code_hash !== hash)
					throw new MerchantError("INVALID_REQUEST", "Restart authorization in your AI client.");
				const storedPermissions = grantPermissions(row.permissions);
				if (
					!sameStringList(grantScopes(row.scopes), decision.scopes) ||
					storedPermissions === null ||
					!sameStringList(storedPermissions, decision.permissions) ||
					(row.sandbox_execution === true) !== decision.sandboxExecution
				)
					throw new MerchantError(
						"INVALID_REQUEST",
						"Consent was already recorded. Restart authorization in your AI client.",
					);
				// The provider requires the session row during code redemption. Its browser
				// proof still expires through proof_at; this extends only code redemption.
				await tx`UPDATE platform_auth_sessions SET expires_at=${expiresAt} WHERE id=${sessionId}`;
				return;
			}
			const rows =
				await tx`UPDATE platform_mcp_authorizations SET code_hash=${hash},scopes=${JSON.stringify(decision.scopes)}::text::jsonb,permissions=${JSON.stringify(decision.permissions)}::text::jsonb,sandbox_execution=${decision.sandboxExecution} WHERE proof_session_id=${sessionId} AND code_hash IS NULL RETURNING id`;
			if (!rows.length)
				throw new MerchantError("INVALID_REQUEST", "Restart authorization in your AI client.");
			// The provider requires the session row during code redemption. Its browser proof
			// still expires through proof_at; this extends only code redemption, never consent.
			await tx`UPDATE platform_auth_sessions SET expires_at=${expiresAt} WHERE id=${sessionId}`;
		});
	}

	async forCode(code: string) {
		const hash = this.tokenHash(code);
		const [grant] = await this.store.sql<
			McpGrant[]
		>`SELECT * FROM platform_mcp_authorizations WHERE code_hash=${hash}`;
		return this.validate(grant, false);
	}

	/** Approval races must revoke only this issuance and always discard its transient proof. */
	async completeCode(code: string, issued = true) {
		const [grant] = await this.store.sql<
			McpGrant[]
		>`SELECT * FROM platform_mcp_authorizations WHERE code_hash=${this.tokenHash(code)}`;
		if (!grant) return this.validate(undefined);
		try {
			if (!issued) {
				await this.revoke(grant.id, grant.principal_id, "issuance_failed");
				return;
			}
			await this.validate(grant, false);
			await this.approve(grant);
		} catch (error) {
			await this.revoke(grant.id, grant.principal_id, "issuance_failed");
			throw error;
		} finally {
			await this.store.sql.begin(async (tx) => {
				const [session] = await tx<
					{ user_id: string }[]
				>`DELETE FROM platform_auth_sessions WHERE id=${grant.proof_session_id} RETURNING user_id`;
				if (session)
					await tx`UPDATE platform_auth_accounts SET access_token=NULL,refresh_token=NULL,id_token=NULL WHERE user_id=${session.user_id} AND provider_id='google'`;
			});
		}
	}

	async forRefresh(token: string) {
		const [grant] = await this.store.sql<
			McpGrant[]
		>`SELECT g.* FROM platform_mcp_authorizations g JOIN platform_auth_oauth_refresh_tokens t ON t.authorization_code_id=g.code_hash WHERE t.token=${this.tokenHash(token)}`;
		return this.validate(grant);
	}

	/** Check before the provider's replay shortcut; never revoke a sibling authorization. */
	async checkRefresh(token: string, clientId: string) {
		const grant = await this.forRefresh(token);
		if (grant.client_id !== clientId)
			throw new MerchantError("INVALID_REQUEST", "Invalid refresh token.");
		const [row] = await this.store.sql<
			{
				revoked: Date | null;
				rotated_at: Date | null;
				rotation_replay_expires_at: Date | null;
				expires_at: Date;
				scopes: string[];
			}[]
		>`SELECT revoked,rotated_at,rotation_replay_expires_at,expires_at,scopes FROM platform_auth_oauth_refresh_tokens WHERE token=${this.tokenHash(token)}`;
		if (!row || row.expires_at <= this.store.now())
			throw new MerchantError("INVALID_REQUEST", "Invalid refresh token.");
		if (
			row.revoked &&
			(!row.rotated_at ||
				!row.rotation_replay_expires_at ||
				row.rotation_replay_expires_at < this.store.now())
		) {
			await this.revoke(grant.id, grant.principal_id, "refresh_replay");
			throw new MerchantError(
				"MCP_AUTHORIZATION_REVOKED",
				"Reconnect Quotum to authorize access.",
				401,
			);
		}
		const liveScopes = new Set(grant.scopes);
		return {
			...grant,
			scopes: (Array.isArray(row.scopes) ? row.scopes : []).filter((scope) =>
				liveScopes.has(scope),
			),
		};
	}

	/** RFC 7009: unknown tokens are a non-enumerating no-op, including expired grants. */
	async revokeToken(token: string, clientId: string) {
		const [grant] = await this.store.sql<
			McpGrant[]
		>`SELECT g.* FROM platform_mcp_authorizations g JOIN platform_auth_oauth_refresh_tokens t ON t.authorization_code_id=g.code_hash WHERE t.token=${this.tokenHash(token)} AND g.client_id=${clientId}`;
		if (grant) await this.revoke(grant.id, grant.principal_id, "client");
	}

	async approve(grant: McpGrant) {
		await this.store.sql.begin(async (tx) => {
			const rows =
				await tx`UPDATE platform_mcp_authorizations SET approved_at=${this.store.now()} WHERE id=${grant.id} AND approved_at IS NULL AND revoked_at IS NULL AND expires_at>${this.store.now()} RETURNING id`;
			if (rows.length)
				await this.store.audit(
					tx,
					grant.principal_id,
					grant.organization_id,
					"mcp.authorized",
					grant.id,
					{
						clientId: grant.client_id,
						organizationId: grant.organization_id,
						scopes: grantScopes(grant.scopes),
						permissions: grantPermissions(grant.permissions) ?? [],
						sandboxExecution: grant.sandbox_execution === true,
					},
				);
		});
		return this.byId(grant.id);
	}

	async list(principalId: string, scope: McpOrganizationScope) {
		const access = await this.authorizeOrganization(principalId, scope);
		const role = access.member.role;
		const rows = await this.store.sql<
			McpGrant[]
		>`SELECT * FROM platform_mcp_authorizations WHERE principal_id=${principalId} AND organization_id=${access.organizationId} AND approved_at IS NOT NULL AND revoked_at IS NULL AND expires_at>${this.store.now()} ORDER BY created_at DESC`;
		const connections = rows.flatMap((r) => {
			if (!effectiveGrantScopes(r, this.store.config).includes(MCP_READ_SCOPE)) return [];
			return [
				{
					id: r.id,
					clientId: r.client_id,
					clientName: r.client_name,
					role,
					scopes: grantScopes(r.scopes),
					grantedPermissions: grantPermissions(r.permissions) ?? [],
					effectivePermissions: effectivePermissionsForGrant(r, role, this.store.config),
					sandboxExecution: effectiveSandboxExecutionForGrant(r, role, this.store.config),
					legacyWrite: isLegacyWriteGrant(r),
					createdAt: r.created_at.toISOString(),
					expiresAt: r.expires_at.toISOString(),
				},
			];
		});
		return {
			connections,
			mcpUrl: this.store.config.mcp ? `${this.store.config.mcp.origin}/mcp` : null,
			availableScopes: availableMcpScopes({ role, config: this.store.config }),
		};
	}

	async revoke(id: string, principalId: string, reason: McpRevokeReason, organizationId?: string) {
		return this.store.sql.begin(async (tx) => {
			const [row] = await tx<
				McpGrant[]
			>`SELECT * FROM platform_mcp_authorizations WHERE id=${id} AND principal_id=${principalId} FOR UPDATE`;
			if (!row || (organizationId && row.organization_id !== organizationId))
				throw new MerchantError("NOT_FOUND", "Connection not found.", 404);
			if (row.revoked_at) return { revoked: false };
			await tx`UPDATE platform_mcp_authorizations SET revoked_at=${this.store.now()} WHERE id=${id}`;
			await tx`UPDATE platform_auth_oauth_refresh_tokens SET revoked=${this.store.now()},rotation_replay_response=NULL,rotation_replay_expires_at=NULL WHERE authorization_code_id=${row.code_hash}`;
			await this.store.audit(tx, principalId, row.organization_id, "mcp.revoked", id, {
				clientId: row.client_id,
				organizationId: row.organization_id,
				reason,
			});
			return { revoked: true };
		});
	}

	/** Every live grant of one person, for a password reset; each leaves its own audit event. */
	async revokeUser(userId: string) {
		await this.store.sql.begin((tx) =>
			revokeMcpAuthorizationsForUser(tx, userId, this.store.now(), "password_reset"),
		);
	}
}

/**
 * Revokes every grant a person holds for a coding client, and the refresh tokens behind them. Each
 * grant that ends writes an `mcp.revoked` audit event that says why.
 */
export async function revokeMcpAuthorizationsForUser(
	tx: MerchantSql,
	userId: string,
	now: Date,
	reason: McpRevokeReason,
): Promise<void> {
	const revoked = await tx<
		Pick<McpGrant, "id" | "principal_id" | "organization_id" | "client_id">[]
	>`UPDATE platform_mcp_authorizations SET revoked_at=${now} WHERE principal_id IN (SELECT id FROM platform_principals WHERE auth_user_id=${userId}) AND revoked_at IS NULL RETURNING id,principal_id,organization_id,client_id`;
	await tx`UPDATE platform_auth_oauth_refresh_tokens SET revoked=${now},rotation_replay_response=NULL,rotation_replay_expires_at=NULL WHERE user_id=${userId}`;
	for (const grant of revoked)
		await insertPlatformAuditEvent(tx, {
			principalId: grant.principal_id,
			organizationId: grant.organization_id,
			action: "mcp.revoked",
			target: grant.id,
			metadata: {
				clientId: grant.client_id,
				organizationId: grant.organization_id,
				reason,
			},
		});
}
