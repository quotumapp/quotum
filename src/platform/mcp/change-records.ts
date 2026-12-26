import type { BillingChangePreview } from "../application/billing-changes";
import type { MerchantScope } from "../contracts";
import type { MerchantSql } from "../database";
import { MerchantError } from "../security";
import { canonicalJson } from "../step-up";

export type ChangeEnvironment = "sandbox" | "production";

/** An organization-level management proposal has no project or environment target. */
export interface OrganizationChangeScope {
	readonly kind: "organization";
	readonly organizationSlug: string;
}

export type McpChangeScope = MerchantScope | OrganizationChangeScope;

export interface ChangeRow {
	id: string;
	organization_id: string;
	storage_bytes: number | string;
	authorization_id: string;
	principal_id: string;
	project_instance_id: string | null;
	request_key: string;
	request_hash: string;
	action: string;
	parameters: string[];
	body: unknown;
	reason: string;
	preview: BillingChangePreview;
	capability: string;
	step_up_action: string | null;
	sensitive: boolean;
	scope: unknown;
	direct_eligible: boolean;
	auto_revision?: string | null;
	pickup_required?: boolean;
	status: string;
	result: unknown;
	created_at: Date;
	expires_at: Date;
}

export interface ChangeCoordinates {
	authorization_id: string;
	principal_id: string;
	scope: unknown;
}

export interface ChangeListRow {
	id: string;
	authorization_id: string;
	principal_id: string;
	project_instance_id: string | null;
	action: string;
	parameters: string[];
	reason: string;
	scope: unknown;
	request_hash: string;
	status: string;
	expires_at: Date;
	created_at: Date;
	direct_eligible: boolean;
	auto_revision?: string | null;
	pickup_required?: boolean;
	sensitive: boolean;
	step_up_action: string | null;
	preview_action: string | null;
	input_matches: boolean;
}

export type ChangeListTuple =
	| {
			action: string;
			scopeKind: "merchant";
			organizationSlug: string;
			projectKey: string;
			environment: ChangeEnvironment;
			projectInstanceId: string;
	  }
	| {
			action: string;
			scopeKind: "organization";
			organizationSlug: string;
	  };

export function changeTargetKey(
	organizationSlug: string,
	projectKey: string,
	environment: ChangeEnvironment,
): string {
	return `${organizationSlug}\0${projectKey}\0${environment}`;
}

const invalidBinding = () =>
	new MerchantError("ACTION_REJECTED", "The proposal does not match its recorded change.", 409);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseChangeScope(value: unknown): McpChangeScope | null {
	if (!isRecord(value)) return null;
	const scope = value;
	if (scope.kind === "organization") {
		if (
			typeof scope.organizationSlug !== "string" ||
			scope.organizationSlug.trim().length === 0 ||
			Object.hasOwn(scope, "projectKey") ||
			Object.hasOwn(scope, "environment") ||
			Object.keys(scope).some((key) => key !== "kind" && key !== "organizationSlug")
		)
			return null;
		return { kind: "organization", organizationSlug: scope.organizationSlug };
	}
	if (
		scope.kind !== "merchant" ||
		typeof scope.organizationSlug !== "string" ||
		scope.organizationSlug.trim().length === 0 ||
		typeof scope.projectKey !== "string" ||
		scope.projectKey.trim().length === 0 ||
		(scope.environment !== "sandbox" && scope.environment !== "production") ||
		Object.keys(scope).some(
			(key) =>
				key !== "kind" &&
				key !== "organizationSlug" &&
				key !== "projectKey" &&
				key !== "environment",
		)
	)
		return null;
	return {
		kind: "merchant",
		organizationSlug: scope.organizationSlug,
		projectKey: scope.projectKey,
		environment: scope.environment,
	};
}

export function sameChangeScope(left: McpChangeScope, right: McpChangeScope): boolean {
	if (left.kind !== right.kind || left.organizationSlug !== right.organizationSlug) return false;
	if (left.kind === "organization" || right.kind === "organization") return true;
	return left.projectKey === right.projectKey && left.environment === right.environment;
}

export function changeScope(row: Pick<ChangeRow, "scope">): McpChangeScope {
	const scope = parseChangeScope(row.scope);
	if (!scope)
		throw new MerchantError("CONTEXT_UNAVAILABLE", "The proposal environment is unavailable.", 403);
	return scope;
}

/** The immutable request columns must agree with the stored preview input. */
export function assertChangeBinding(
	row: Pick<ChangeRow, "action" | "parameters" | "body" | "preview">,
): void {
	const preview: unknown = row.preview;
	if (!isRecord(preview)) throw invalidBinding();
	const input = preview.input;
	if (!isRecord(input)) throw invalidBinding();
	if (
		typeof row.action !== "string" ||
		!Array.isArray(row.parameters) ||
		!row.parameters.every((parameter) => typeof parameter === "string") ||
		typeof input.action !== "string" ||
		input.action !== row.action ||
		!Array.isArray(input.parameters) ||
		!input.parameters.every((parameter) => typeof parameter === "string") ||
		!Object.hasOwn(input, "body") ||
		canonicalJson(input.parameters) !== canonicalJson(row.parameters) ||
		canonicalJson(input.body) !== canonicalJson(row.body)
	)
		throw invalidBinding();
}

export function changeListRowBound(row: ChangeListRow): boolean {
	return row.preview_action === row.action && row.input_matches === true;
}

/** Shared outcome mapping for apply and recovery receipts. */
export function changeResultStatus(result: { status: number }): string {
	if (result.status < 400) return "completed";
	if (result.status === 409) return "stale";
	if (result.status >= 500) return "needs_review";
	return "failed";
}

export function effectiveChangeStatus(
	row: Pick<ChangeRow, "status" | "expires_at">,
	now: Date,
): string {
	return row.status === "pending" && row.expires_at <= now ? "expired" : row.status;
}

/**
 * Remove every transient `disclosure` property from a result before it is stored, audited or
 * returned by any path that is not a fresh browser approval. Plain JSON only; iterative so a
 * deeply nested provider result cannot overflow the stack.
 */
export function withoutDisclosure<T>(value: T): T {
	if (!isRecord(value) && !Array.isArray(value)) return value;
	type CleanNode = Record<string, unknown> | unknown[];
	const root: CleanNode = Array.isArray(value) ? [] : {};
	const stack: { source: CleanNode; target: CleanNode }[] = [{ source: value, target: root }];
	const assign = (
		source: unknown,
		write: (clean: unknown) => void,
		parent: { source: CleanNode; target: CleanNode }[],
	) => {
		if (isRecord(source)) {
			const child: Record<string, unknown> = {};
			write(child);
			parent.push({ source, target: child });
		} else if (Array.isArray(source)) {
			const child: unknown[] = [];
			write(child);
			parent.push({ source, target: child });
		} else write(source);
	};
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current) break;
		if (Array.isArray(current.source)) {
			let target: unknown[] | null = null;
			if (Array.isArray(current.target)) target = current.target;
			if (!target) continue;
			for (const item of current.source) assign(item, (clean) => target.push(clean), stack);
			continue;
		}
		if (Array.isArray(current.target)) continue;
		const target = current.target;
		for (const [key, item] of Object.entries(current.source)) {
			if (key === "disclosure") continue;
			assign(
				item,
				(clean) => {
					Object.defineProperty(target, key, {
						value: clean,
						enumerable: true,
						writable: true,
						configurable: true,
					});
				},
				stack,
			);
		}
	}
	return root as T;
}

/**
 * Row locks in the one order every writer of these rows uses: session, organization, membership,
 * authorization, then the change. Member administration locks organization and membership and,
 * through its revoke trigger, the authorization; credential resets lock sessions before grants.
 * Any other order deadlocks with those paths or with a concurrent proposal, replacement,
 * cancellation or approval on the same grant. These are blind locks: the checks that follow keep
 * their error precedence.
 */
export async function lockProposal(
	tx: MerchantSql,
	input: {
		sessionId?: string;
		principalId: string;
		organizationSlug: string;
		authorizationId: string;
		changeId?: string;
	},
): Promise<void> {
	if (input.sessionId !== undefined)
		await tx`SELECT id FROM platform_merchant_sessions WHERE id=${input.sessionId} FOR UPDATE`;
	await tx`SELECT id FROM platform_organizations WHERE slug=${input.organizationSlug} FOR UPDATE`;
	await tx`SELECT m.id FROM platform_memberships m JOIN platform_organizations o ON o.id=m.organization_id WHERE m.principal_id=${input.principalId} AND o.slug=${input.organizationSlug} FOR UPDATE OF m`;
	await tx`SELECT id FROM platform_mcp_authorizations WHERE id=${input.authorizationId} FOR UPDATE`;
	if (input.changeId !== undefined)
		await tx`SELECT id FROM platform_mcp_changes WHERE id=${input.changeId} FOR UPDATE`;
}

export async function readChange(
	executor: MerchantSql,
	id: string,
): Promise<ChangeRow | undefined> {
	const [row] = await executor<ChangeRow[]>`SELECT * FROM platform_mcp_changes WHERE id=${id}`;
	return row;
}

export async function lockChangeRow(tx: MerchantSql, id: string): Promise<ChangeRow | undefined> {
	const [row] = await tx<ChangeRow[]>`SELECT * FROM platform_mcp_changes WHERE id=${id} FOR UPDATE`;
	return row;
}

export async function readChangeCoordinates(
	executor: MerchantSql,
	id: string,
): Promise<ChangeCoordinates | undefined> {
	const [row] = await executor<
		ChangeCoordinates[]
	>`SELECT authorization_id,principal_id,scope FROM platform_mcp_changes WHERE id=${id}`;
	return row;
}

export async function readChangeByRequestKey(
	executor: MerchantSql,
	authorizationId: string,
	requestKey: string,
): Promise<ChangeRow | undefined> {
	const [row] = await executor<ChangeRow[]>`
		SELECT * FROM platform_mcp_changes
		WHERE authorization_id=${authorizationId} AND request_key=${requestKey}`;
	return row;
}

/**
 * Bound the SQL result after applying every ownership, binding, target and live-instance filter:
 * ineligible or newer proposals must not consume the limit of 25. Only bounded summary columns
 * are selected; previews, bodies and results stay out of list responses.
 */
export async function listChangeSummaries(
	executor: MerchantSql,
	input: {
		authorizationId: string;
		principalId: string;
		allowed: readonly ChangeListTuple[];
	},
): Promise<ChangeListRow[]> {
	if (input.allowed.length === 0) return [];
	const allowed = JSON.stringify(input.allowed);
	return await executor<ChangeListRow[]>`
		SELECT c.id,c.authorization_id,c.principal_id,c.project_instance_id,c.action,
			c.parameters,c.reason,c.scope,c.request_hash,c.status,c.expires_at,c.created_at,
			c.direct_eligible,c.auto_revision,c.pickup_required,c.sensitive,c.step_up_action,
			c.preview->'input'->>'action' AS preview_action,
			(c.preview->'input'->'parameters' = c.parameters
				AND c.preview->'input'->'body' = c.body
				AND c.preview->'input'->>'action' = c.action) AS input_matches
		FROM platform_mcp_changes c
		WHERE c.authorization_id=${input.authorizationId}
			AND c.principal_id=${input.principalId}
			AND c.preview->'input'->>'action' = c.action
			AND c.preview->'input'->'parameters' = c.parameters
			AND c.preview->'input'->'body' = c.body
			AND EXISTS (
				SELECT 1 FROM jsonb_array_elements(${allowed}::text::jsonb) AS allowed
				WHERE allowed->>'action' = c.action
					AND allowed->>'organizationSlug' = c.scope->>'organizationSlug'
					AND (
						(c.scope->>'kind' = 'merchant'
							AND allowed->>'scopeKind' = 'merchant'
							AND allowed->>'projectKey' = c.scope->>'projectKey'
							AND allowed->>'environment' = c.scope->>'environment'
							AND allowed->>'projectInstanceId' = c.project_instance_id::text)
						OR
						(c.scope->>'kind' = 'organization'
							AND allowed->>'scopeKind' = 'organization'
							AND c.project_instance_id IS NULL)
					)
			)
		ORDER BY c.created_at DESC,c.id DESC
		LIMIT 25`;
}

export async function updateChangeResult(
	tx: MerchantSql,
	input: {
		changeId: string;
		requestHash: string;
		status: string;
		result: unknown;
		markApplied: boolean;
	},
): Promise<ChangeRow | undefined> {
	const payload = JSON.stringify(input.result);
	if (input.markApplied) {
		const [row] = await tx<ChangeRow[]>`
			UPDATE platform_mcp_changes
			SET status=${input.status},result=${payload}::text::jsonb,applied_at=now()
			WHERE id=${input.changeId} AND request_hash=${input.requestHash}
				AND status IN ('applying','needs_review')
				AND (status <> ${input.status} OR result IS DISTINCT FROM ${payload}::text::jsonb)
			RETURNING *`;
		return row;
	}
	const [row] = await tx<ChangeRow[]>`
		UPDATE platform_mcp_changes
		SET status=${input.status},result=${payload}::text::jsonb
		WHERE id=${input.changeId} AND request_hash=${input.requestHash}
			AND status IN ('applying','needs_review')
			AND (status <> ${input.status} OR result IS DISTINCT FROM ${payload}::text::jsonb)
		RETURNING *`;
	return row;
}

export async function markChangeNeedsReview(
	tx: MerchantSql,
	input: { changeId: string; requestHash: string },
): Promise<ChangeRow | undefined> {
	const [row] = await tx<ChangeRow[]>`
		UPDATE platform_mcp_changes SET status='needs_review'
		WHERE id=${input.changeId} AND request_hash=${input.requestHash}
			AND status='applying'
		RETURNING *`;
	return row;
}
