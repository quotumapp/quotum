import { hasUnstorableText } from "../../shared/input-bounds";
import { previewExpiry } from "../../shared/preview-lifetime";
import type {
	BillingChangeInput,
	BillingChangePreview,
	BillingChangeResult,
	BillingChangesPort,
} from "../application/billing-changes";
import type { MerchantSql } from "../database";
import { digest, MerchantError } from "../security";
import {
	canonicalJson,
	consumeStepUpGrant,
	mcpChangeApprovalTarget,
	mutationTarget,
} from "../step-up";
import {
	lockValidSession,
	type McpAutoActor,
	type MerchantIdentity,
	type MerchantStore,
} from "../store";
import { environmentUsable, type McpTarget } from "./authorization";
import {
	type ActionAuthority,
	type ChangeScopeView,
	changeScopeView,
	McpChangeAccess,
	type ResolvedActionTarget,
	type ResolvedChange,
	type ResolvedTarget,
	type ValidatedGrant,
} from "./change-access";
import {
	type ChangeDisclosure,
	disclosureMatchesApproval,
	parseApprovalDisclosure,
} from "./change-disclosure";
import type { McpActionPolicy, ResolvedActionDescriptor } from "./change-policy";
import { coversPreview, McpPreferences, needsPickup, preferenceKeys } from "./preferences";

export type { ChangeDisclosure, ChangeDisclosureKind } from "./change-disclosure";

import {
	assertChangeBinding,
	type ChangeListRow,
	type ChangeRow,
	changeResultStatus,
	changeScope,
	changeTargetKey,
	effectiveChangeStatus,
	listChangeSummaries,
	lockChangeRow,
	lockProposal,
	type McpChangeScope,
	markChangeNeedsReview,
	parseChangeScope,
	readChange,
	readChangeByRequestKey,
	readChangeCoordinates,
	sameChangeScope,
	updateChangeResult,
	withoutDisclosure,
} from "./change-records";
import type { McpManagement } from "./management";
import { isDirectExecutionPermission } from "./permissions";
import {
	boundedChangeResult,
	jsonBytes,
	MCP_RESULT_BYTES,
	proposalLimits,
	proposalTtlSeconds,
} from "./proposal-limits";
import { reserveProposal } from "./proposal-quota";

type PreparedAccess = ResolvedActionTarget & { readonly entry: ResolvedActionDescriptor };

const replacementRejected = () =>
	new MerchantError("ACTION_REJECTED", "Only your pending proposal can be replaced.", 409);
const proposalChanged = () => new MerchantError("ACTION_MISMATCH", "The proposal changed.", 409);
const notEligibleDirectly = () =>
	new MerchantError("ACTION_REJECTED", "This proposal is not eligible for direct execution.", 409);

function isStepUpFailure(error: unknown): boolean {
	return (
		error instanceof MerchantError &&
		(error.code === "STEP_UP_REQUIRED" ||
			error.code === "STEP_UP_EXPIRED" ||
			error.code === "STEP_UP_USED")
	);
}

function proposalHash(
	input: {
		action: string;
		parameters: string[];
		body: unknown;
		requestKey: string;
		reason: string;
		replacesChangeId?: string;
	},
	target: ResolvedActionTarget,
): string {
	const targetIdentity =
		target.target === "merchant"
			? {
					kind: "merchant",
					organizationSlug: target.scope.organizationSlug,
					projectKey: target.scope.projectKey,
					environment: target.scope.environment,
					projectInstanceId: target.projectInstanceId,
				}
			: {
					kind: "organization",
					organizationSlug: target.scope.organizationSlug,
				};
	return digest(
		canonicalJson({
			action: input.action,
			parameters: input.parameters,
			body: input.body,
			requestKey: input.requestKey,
			reason: input.reason,
			replacesChangeId: input.replacesChangeId ?? null,
			target: targetIdentity,
			projectInstanceId: target.projectInstanceId,
		}),
	);
}

type ChangeMode = "browser" | "direct" | "agent";

interface ChangeView {
	readonly id: string;
	readonly action: string;
	readonly parameters: string[];
	readonly reason: string;
	readonly scope: ChangeScopeView;
	readonly requestHash: string;
	readonly status: string;
	readonly before: unknown;
	readonly after: unknown;
	readonly body?: unknown;
	readonly result: unknown;
	readonly expiresAt: string;
	readonly createdAt: string;
	readonly approvalUrl: string;
	readonly stepUp: { readonly action: string; readonly target: string } | null;
	readonly directEligible: boolean;
	readonly pickupRequired?: boolean;
	readonly disclosure?: ChangeDisclosure;
}

function withRow(resolved: ResolvedActionTarget, row: ChangeRow): ResolvedChange {
	return resolved.target === "merchant" ? { ...resolved, row } : { ...resolved, row };
}

export class McpChanges {
	private readonly access: McpChangeAccess;
	readonly preferences: McpPreferences;

	constructor(
		readonly store: MerchantStore,
		readonly port: BillingChangesPort,
		tokenScopes?: readonly string[],
		readonly management?: McpManagement,
	) {
		this.access = new McpChangeAccess(
			store,
			port.actions,
			tokenScopes === undefined ? undefined : [...tokenScopes],
			management?.actions,
		);
		this.preferences = new McpPreferences(store, this.access);
	}

	private ensureManagement(): McpManagement {
		if (!this.management)
			throw new MerchantError("ACTION_REJECTED", "Unsupported change action.", 409);
		return this.management;
	}

	private safeResult(
		result: { status: number; body: unknown },
		changeId: string,
	): { status: number; body: unknown } {
		// Destructure explicitly: adapter results may carry a transient top-level disclosure.
		const { status, body } = result;
		return boundedChangeResult(withoutDisclosure({ status, body }), changeId);
	}

	private withAction<T extends ResolvedTarget>(
		target: T,
		entry: ResolvedActionDescriptor,
		policy: McpActionPolicy,
	): T & { action: ActionAuthority } {
		return { ...target, action: this.access.authorityFor(entry, policy) };
	}

	private async initialTarget(
		authorizationId: string,
		target: McpTarget | undefined,
		action: string,
		body: unknown,
	): Promise<PreparedAccess> {
		const grant = await this.access.authorizeGrant(authorizationId);
		const entry = this.access.requireEntry(action, 400);
		if (this.access.entryTarget(entry) === "organization") {
			if (target !== undefined)
				throw new MerchantError(
					"ACTION_REJECTED",
					"This management change requires an organization target.",
					400,
				);
			const resolved = await this.access.organizationTarget(authorizationId, grant);
			const policy = this.access.policyFor(entry, undefined, body, 400);
			this.access.requirePolicyAuthority(resolved.grant, resolved.member.role, policy);
			return { ...this.withAction(resolved, entry, policy), entry };
		}
		if (target === undefined)
			throw new MerchantError(
				"INVALID_REQUEST",
				"An environment target is required for this action.",
				400,
			);
		const resolved = await this.access.environmentTarget(authorizationId, target, grant);
		const policy = this.access.policyFor(entry, resolved.scope.environment, body, 400);
		this.access.requirePolicyAuthority(resolved.grant, resolved.member.role, policy);
		return { ...this.withAction(resolved, entry, policy), entry };
	}

	private async lockTarget(
		tx: MerchantSql,
		authorizationId: string,
		initial: ResolvedActionTarget,
		target: McpTarget | undefined,
		entry: ResolvedActionDescriptor,
		body: unknown,
	): Promise<PreparedAccess> {
		if (initial.target === "organization") {
			if (target !== undefined)
				throw new MerchantError(
					"ACTION_REJECTED",
					"This management change requires an organization target.",
					400,
				);
			const resolved = await this.access.lockedOrganizationTarget(tx, {
				authorizationId,
				principalId: initial.grant.principal_id,
				organizationSlug: initial.scope.organizationSlug,
			});
			const policy = this.access.policyFor(entry, undefined, body, 400);
			this.access.requirePolicyAuthority(resolved.grant, resolved.member.role, policy);
			return { ...this.withAction(resolved, entry, policy), entry };
		}
		if (target === undefined)
			throw new MerchantError(
				"INVALID_REQUEST",
				"An environment target is required for this action.",
				400,
			);
		const resolved = await this.access.lockedTarget(tx, {
			authorizationId,
			principalId: initial.grant.principal_id,
			organizationSlug: initial.scope.organizationSlug,
			target,
			expectedInstanceId: initial.projectInstanceId,
		});
		const policy = this.access.policyFor(entry, resolved.scope.environment, body, 400);
		this.access.requirePolicyAuthority(resolved.grant, resolved.member.role, policy);
		return { ...this.withAction(resolved, entry, policy), entry };
	}

	private view(
		row: ChangeRow,
		action: ActionAuthority,
		options: { body?: boolean; directEligible: boolean },
	): ChangeView {
		const scope = changeScope(row);
		const status = effectiveChangeStatus(row, this.store.now());
		return {
			id: row.id,
			action: row.action,
			parameters: row.parameters,
			reason: row.reason,
			scope: changeScopeView(scope),
			requestHash: row.request_hash,
			status,
			before: row.preview.before,
			after: row.preview.after,
			...(options.body ? { body: row.body } : {}),
			result: withoutDisclosure(row.result),
			expiresAt: row.expires_at.toISOString(),
			createdAt: row.created_at.toISOString(),
			approvalUrl: `${this.store.config.origin}/mcp/changes/${row.id}`,
			stepUp:
				!(row.auto_revision && options.directEligible && (!options.body || row.pickup_required)) &&
				action.sensitive &&
				action.stepUpAction !== null
					? {
							action: action.stepUpAction,
							target: mutationTarget("POST", `/api/platform/mcp/changes/${row.id}/approve`, {
								requestHash: row.request_hash,
							}),
						}
					: null,
			directEligible: options.directEligible && !row.pickup_required,
			...(options.directEligible && row.pickup_required ? { pickupRequired: true } : {}),
		};
	}

	private viewResolved(
		resolved: ResolvedChange,
		options: { body?: boolean; directEligible?: boolean } = {},
	) {
		const directEligible =
			options.directEligible ??
			this.access.isDirectEligible(
				resolved.row,
				resolved.grant,
				resolved.member,
				resolved.action.policy,
				resolved.scope,
			);
		return this.view(resolved.row, resolved.action, {
			...(options.body === undefined ? {} : { body: options.body }),
			directEligible,
		});
	}

	private nextSteps(status: string, sensitive: boolean, directEligible: boolean): string[] {
		switch (status) {
			case "pending":
				return [
					"Share approvalUrl with the user to review and approve or reject this proposal in Quotum.",
					...(sensitive ? ["Approval requires step-up authentication."] : []),
					...(directEligible
						? ["This proposal is eligible for direct sandbox execution with execute_quotum_change."]
						: []),
					"Or withdraw it with cancel_quotum_change.",
				];
			case "applying":
				return ["The change is applying. Read get_quotum_change for its result."];
			case "needs_review":
				return [
					"The outcome needs review. Inspect the affected resource before preparing another change.",
				];
			case "completed":
				return ["The change completed. Read get_quotum_change for the recorded result."];
			case "stale":
				return ["The reviewed state changed before apply. Prepare a new proposal if still needed."];
			case "failed":
				return [
					"The change failed. Read get_quotum_change for details, then prepare a new proposal if needed.",
				];
			case "rejected":
			case "cancelled":
			case "expired":
				return ["This proposal was not applied. Prepare a new proposal if still needed."];
			default:
				return [];
		}
	}

	/** List entries stay bounded; full previews and results are only returned by `get`. */
	private summary(
		row: ChangeListRow,
		scope: McpChangeScope,
		action: ActionAuthority,
		directEligible: boolean,
	) {
		const status = effectiveChangeStatus(row, this.store.now());
		const stepUpAction = action.stepUpAction;
		return {
			id: row.id,
			action: row.action,
			parameters: row.parameters,
			reason: row.reason,
			scope: changeScopeView(scope),
			requestHash: row.request_hash,
			status,
			expiresAt: row.expires_at.toISOString(),
			createdAt: row.created_at.toISOString(),
			...(status === "pending"
				? { approvalUrl: `${this.store.config.origin}/mcp/changes/${row.id}` }
				: {}),
			stepUp:
				status === "pending" &&
				!(directEligible && row.auto_revision) &&
				action.sensitive &&
				stepUpAction !== null
					? {
							action: stepUpAction,
							target: mutationTarget("POST", `/api/platform/mcp/changes/${row.id}/approve`, {
								requestHash: row.request_hash,
							}),
						}
					: null,
			directEligible: directEligible && !row.pickup_required,
			...(directEligible && row.pickup_required ? { pickupRequired: true } : {}),
			nextSteps:
				directEligible && row.auto_revision
					? [
							row.pickup_required
								? "Open approvalUrl to collect the one-time result in Quotum."
								: "Run execute_quotum_change with this id and request hash.",
						]
					: this.nextSteps(status, action.sensitive, directEligible),
		};
	}

	private async row(id: string, tx: MerchantSql = this.store.sql) {
		const row = await readChange(tx, id);
		if (!row) throw new MerchantError("NOT_FOUND", "Change not found.", 404);
		return row;
	}

	async inspect(
		authorizationId: string,
		target: McpTarget,
		input: { resource: string; parameters: string[]; query: Record<string, string> },
	) {
		const grant = await this.access.authorizeGrant(authorizationId);
		const access = await this.access.environmentTarget(authorizationId, target, grant);
		this.access.requirePermission(grant, access.member.role, "operations.write");
		return this.port.inspect(access.context, input);
	}

	async capabilities(authorizationId: string, target?: McpTarget) {
		const grant = await this.access.authorizeGrant(authorizationId);
		const resolved =
			target === undefined
				? undefined
				: await this.access.environmentTarget(authorizationId, target, grant);
		this.access.requireRegistryConsent(grant, this.management !== undefined);
		const actions: {
			action: string;
			capability: string;
			permission: McpActionPolicy["permission"];
			scope: McpActionPolicy["permissionScope"];
			target: McpActionPolicy["target"];
			stepUpAction: string | null;
			alwaysSensitive: boolean;
			nativeStepUp: boolean;
			available: boolean;
			approvalRequired: boolean | null;
		}[] = [];
		for (const entry of this.access.entries()) {
			const targetKind = this.access.entryTarget(entry);
			if (targetKind === "environment" && resolved === undefined) continue;
			let policy: McpActionPolicy;
			try {
				policy = this.access.policyFor(
					entry,
					targetKind === "environment" ? resolved?.scope.environment : undefined,
					undefined,
					400,
				);
			} catch {
				continue;
			}
			const available = this.access.allowsPolicy(grant, grant.member.role, policy);
			const setting = this.access.autoSetting(
				grant,
				targetKind === "organization" ? null : (resolved?.projectInstanceId ?? null),
			);
			actions.push({
				action: policy.action,
				capability: policy.capability,
				permission: policy.permission,
				scope: policy.permissionScope,
				target: policy.target,
				stepUpAction: policy.stepUpAction,
				alwaysSensitive: policy.alwaysSensitive,
				nativeStepUp: policy.nativeStepUp,
				available,
				approvalRequired:
					available && preferenceKeys(policy.action).some((key) => setting?.auto.includes(key))
						? null
						: true,
			});
		}
		return actions;
	}

	private async replayExisting(row: ChangeRow, hash: string, target?: ResolvedActionTarget) {
		if (row.request_hash !== hash)
			throw new MerchantError(
				"IDEMPOTENCY_CONFLICT",
				"Use a new request key when a proposal changes.",
				409,
			);
		const scope = parseChangeScope(row.scope);
		if (!scope || (target !== undefined && !sameChangeScope(scope, target.scope)))
			throw new MerchantError(
				"IDEMPOTENCY_CONFLICT",
				"Use a new request key when a proposal changes.",
				409,
			);
		const resolved = await this.access.row(row);
		return this.viewResolved(resolved);
	}

	private async precheckReplacement(
		changeId: string,
		authorizationId: string,
		access: ResolvedActionTarget,
	): Promise<void> {
		const old = await readChange(this.store.sql, changeId);
		if (
			!old ||
			old.authorization_id !== authorizationId ||
			old.principal_id !== access.grant.principal_id ||
			old.project_instance_id !== access.projectInstanceId ||
			old.status !== "pending" ||
			old.expires_at <= this.store.now()
		)
			throw replacementRejected();
		const scope = parseChangeScope(old.scope);
		if (!scope || !sameChangeScope(scope, access.scope)) throw replacementRejected();
		await this.access.row(old);
	}

	private async lockReplacement(
		tx: MerchantSql,
		input: {
			changeId: string;
			authorizationId: string;
			principalId: string;
			organizationSlug: string;
			projectInstanceId: string | null;
			scope: McpChangeScope;
			grant: ValidatedGrant;
		},
	): Promise<ResolvedChange> {
		const row = await lockChangeRow(tx, input.changeId);
		if (
			!row ||
			row.authorization_id !== input.authorizationId ||
			row.principal_id !== input.principalId ||
			row.project_instance_id !== input.projectInstanceId ||
			row.status !== "pending" ||
			row.expires_at <= this.store.now()
		)
			throw replacementRejected();
		const scope = parseChangeScope(row.scope);
		if (!scope || !sameChangeScope(scope, input.scope)) throw replacementRejected();
		return await this.access.lockedRow(
			tx,
			{
				authorizationId: input.authorizationId,
				changeId: input.changeId,
				principalId: input.principalId,
				organizationSlug: input.organizationSlug,
			},
			{ row, grant: input.grant },
		);
	}

	async prepare(
		authorizationId: string,
		target: McpTarget | undefined,
		input: BillingChangeInput & { requestKey: string; reason: string; replacesChangeId?: string },
	) {
		const requested = {
			action: input.action,
			parameters: input.parameters,
			body: input.body,
			requestKey: input.requestKey,
			reason: input.reason,
			...(input.replacesChangeId === undefined ? {} : { replacesChangeId: input.replacesChangeId }),
		};
		// Text Postgres cannot store would fail the insert below as a 503, so the proposal is
		// refused up front whatever caller built it. Extra caller fields are never read or stored.
		if (hasUnstorableText(requested))
			throw new MerchantError(
				"INVALID_REQUEST",
				"Proposal text cannot contain NUL or unpaired surrogate characters.",
			);
		const initial = await this.initialTarget(
			authorizationId,
			target,
			requested.action,
			requested.body,
		);
		const hash = proposalHash(requested, initial);
		const existing = await readChangeByRequestKey(
			this.store.sql,
			authorizationId,
			requested.requestKey,
		);
		if (existing) return this.replayExisting(existing, hash, initial);
		if (requested.replacesChangeId)
			await this.precheckReplacement(requested.replacesChangeId, authorizationId, initial);
		const ttlSeconds = proposalTtlSeconds(this.store.config.mcp?.proposalTtlSeconds);
		const limits = proposalLimits(this.store.config.mcp?.proposalLimits);
		type Admission = { resolved: ResolvedChange } | { ticket: string };
		const admission = await this.store.sql.begin<Admission>(async (tx) => {
			await lockProposal(tx, {
				principalId: initial.grant.principal_id,
				organizationSlug: initial.scope.organizationSlug,
				authorizationId,
			});
			const locked = await this.lockTarget(
				tx,
				authorizationId,
				initial,
				target,
				initial.entry,
				requested.body,
			);
			const replayed = await readChangeByRequestKey(tx, authorizationId, requested.requestKey);
			if (replayed) {
				if (replayed.request_hash !== hash)
					throw new MerchantError("IDEMPOTENCY_CONFLICT", "Use a new request key.", 409);
				const resolved = await this.access.lockedRow(
					tx,
					{
						authorizationId,
						changeId: replayed.id,
						principalId: locked.grant.principal_id,
						organizationSlug: locked.scope.organizationSlug,
					},
					{ row: replayed, grant: locked.grant },
				);
				return { resolved };
			}
			return {
				ticket: await reserveProposal(tx, {
					organizationId: locked.grant.organization_id,
					authorizationId,
					requestKey: requested.requestKey,
					hash,
					limits,
				}),
			};
		});
		if ("resolved" in admission) return this.viewResolved(admission.resolved);
		const ticket = admission.ticket;
		try {
			const preview = await this.preparePreview(initial, requested, ttlSeconds);
			if (
				!preview ||
				typeof preview !== "object" ||
				!preview.input ||
				typeof preview.input !== "object" ||
				preview.input === null ||
				preview.input.action !== requested.action
			)
				throw new MerchantError(
					"ACTION_REJECTED",
					"The preview does not match the requested change.",
					400,
				);
			assertChangeBinding({
				action: requested.action,
				parameters: preview.input.parameters,
				body: preview.input.body,
				preview,
			});
			if (
				jsonBytes({ input: requested, preview, scope: initial.scope }) + MCP_RESULT_BYTES >
				limits.maxProposalBytes
			)
				throw new MerchantError(
					"MCP_PROPOSAL_TOO_LARGE",
					"The complete proposal snapshot exceeds its size limit.",
					413,
				);
			const now = this.store.now();
			let deadline = previewExpiry(ttlSeconds, now.getTime()).getTime();
			if (preview.expiresAt !== undefined) {
				const candidate = new Date(preview.expiresAt).getTime();
				if (!Number.isFinite(candidate))
					throw new MerchantError("ACTION_REJECTED", "The preview expiry is invalid.", 400);
				deadline = Math.min(deadline, candidate);
			}
			const expiry = new Date(deadline);
			return await this.store.sql.begin(async (tx) => {
				await lockProposal(tx, {
					principalId: initial.grant.principal_id,
					organizationSlug: initial.scope.organizationSlug,
					authorizationId,
					changeId: requested.replacesChangeId,
				});
				const locked = await this.lockTarget(
					tx,
					authorizationId,
					initial,
					target,
					initial.entry,
					preview.input.body,
				);
				const replayed = await readChangeByRequestKey(tx, authorizationId, requested.requestKey);
				if (replayed) {
					if (replayed.request_hash !== hash)
						throw new MerchantError("IDEMPOTENCY_CONFLICT", "Use a new request key.", 409);
					const resolved = await this.access.lockedRow(
						tx,
						{
							authorizationId,
							changeId: replayed.id,
							principalId: locked.grant.principal_id,
							organizationSlug: locked.scope.organizationSlug,
						},
						{ row: replayed, grant: locked.grant },
					);
					return this.viewResolved(resolved);
				}
				const [held] =
					await tx`SELECT id FROM platform_mcp_proposal_admissions WHERE id=${ticket} AND organization_id=${locked.grant.organization_id} AND expires_at>clock_timestamp() FOR UPDATE`;
				if (!held)
					throw new MerchantError(
						"OPERATION_IN_PROGRESS",
						"Preparation admission expired; retry with the same request key.",
						409,
					);
				if (requested.replacesChangeId) {
					await this.lockReplacement(tx, {
						changeId: requested.replacesChangeId,
						authorizationId,
						principalId: locked.grant.principal_id,
						organizationSlug: locked.scope.organizationSlug,
						projectInstanceId: locked.projectInstanceId,
						scope: locked.scope,
						grant: locked.grant,
					});
					const changed =
						await tx`UPDATE platform_mcp_changes SET status='cancelled' WHERE id=${requested.replacesChangeId} AND authorization_id=${authorizationId} AND project_instance_id IS NOT DISTINCT FROM ${locked.projectInstanceId} AND status='pending' RETURNING id`;
					if (!changed.length)
						throw new MerchantError(
							"ACTION_REJECTED",
							"Only your pending proposal can be replaced.",
							409,
						);
				}
				const additive = this.port.canExecuteDirectly?.(preview) === true;
				const setting = this.access.hasVerifiedTokenScopes()
					? this.access.autoSetting(locked.grant, locked.projectInstanceId)
					: undefined;
				const revision =
					setting &&
					setting.revision ===
						this.access.autoSetting(initial.grant, initial.projectInstanceId)?.revision &&
					coversPreview(setting.auto, preview, additive)
						? setting.revision
						: null;
				const pickup = revision !== null && needsPickup(preview);
				const directEligible =
					revision !== null ||
					(this.access.verifiedBearerDirectEligible(
						locked.grant,
						locked.member,
						locked.action.policy,
						locked.scope,
					) &&
						additive);
				await tx`INSERT INTO platform_mcp_changes(authorization_id,principal_id,project_instance_id,request_key,request_hash,action,parameters,body,reason,preview,capability,step_up_action,sensitive,scope,direct_eligible,auto_revision,pickup_required,expires_at) VALUES(${authorizationId},${locked.grant.principal_id},${locked.projectInstanceId},${requested.requestKey},${hash},${requested.action},${JSON.stringify(preview.input.parameters)}::text::jsonb,${JSON.stringify(preview.input.body)}::text::jsonb,${requested.reason},${JSON.stringify(preview)}::text::jsonb,${locked.action.capability},${locked.action.stepUpAction},${locked.action.sensitive},${JSON.stringify(locked.scope)}::text::jsonb,${directEligible},${revision},${pickup},${expiry}) ON CONFLICT(authorization_id,request_key) DO NOTHING`;
				const row = await readChangeByRequestKey(tx, authorizationId, requested.requestKey);
				if (
					!row ||
					row.request_hash !== hash ||
					row.project_instance_id !== locked.projectInstanceId ||
					row.direct_eligible !== directEligible
				)
					throw new MerchantError("IDEMPOTENCY_CONFLICT", "Use a new request key.", 409);
				const storedScope = parseChangeScope(row.scope);
				if (!storedScope || !sameChangeScope(storedScope, locked.scope))
					throw new MerchantError(
						"ACTION_REJECTED",
						"The proposal does not match its recorded change.",
						409,
					);
				assertChangeBinding(row);
				if (Number(row.storage_bytes) > limits.maxProposalBytes)
					throw new MerchantError(
						"MCP_PROPOSAL_TOO_LARGE",
						"The complete stored proposal exceeds its size limit.",
						413,
					);
				await tx`DELETE FROM platform_mcp_proposal_admissions WHERE id=${ticket}`;
				const [total] = await tx<
					{ bytes: string }[]
				>`SELECT (COALESCE((SELECT sum(storage_bytes) FROM platform_mcp_changes WHERE organization_id=${locked.grant.organization_id}),0)+COALESCE((SELECT sum(reserved_bytes) FROM platform_mcp_proposal_admissions WHERE organization_id=${locked.grant.organization_id}),0))::text AS bytes`;
				if (Number(total?.bytes ?? 0) > limits.maxRetainedBytes)
					throw new MerchantError("MCP_QUOTA_EXCEEDED", "Retained proposal quota exceeded.", 429);
				await this.store.audit(
					tx,
					locked.grant.principal_id,
					locked.grant.organization_id,
					"mcp.change_prepared",
					row.id,
					{
						action: requested.action,
						authorizationId,
						mode: pickup ? "auto_pickup" : revision ? "auto" : directEligible ? "direct" : "ask",
					},
				);
				const resolved = withRow(locked, row);
				return this.viewResolved(resolved);
			});
		} finally {
			await this.store.sql`DELETE FROM platform_mcp_proposal_admissions WHERE id=${ticket}`;
		}
	}

	private async preparePreview(
		initial: ResolvedActionTarget & { readonly entry: ResolvedActionDescriptor },
		input: BillingChangeInput & { requestKey: string; reason: string; replacesChangeId?: string },
		ttlSeconds: number,
	): Promise<BillingChangePreview> {
		if (initial.entry.registry === "billing")
			return await this.port.prepare(this.access.billingContext(initial), input, { ttlSeconds });
		return await this.ensureManagement().prepare(initial.managementContext, input);
	}

	async get(authorizationId: string, id: string) {
		const grant = await this.access.authorizeGrant(authorizationId);
		const row = await this.row(id);
		if (row.authorization_id !== authorizationId)
			throw new MerchantError("NOT_FOUND", "Change not found.", 404);
		let resolved = await this.access.row(row, { grant });
		if (resolved.row.status === "applying" || resolved.row.status === "needs_review")
			resolved = await this.recover(resolved, "agent");
		return this.viewResolved(resolved);
	}

	async list(authorizationId: string) {
		const grant = await this.access.authorizeGrant(authorizationId);
		this.access.requireRegistryConsent(grant, this.management !== undefined);
		const projects = await this.store.sql.instances.forPrincipal(grant.principal_id);
		const liveInstances = new Map<string, string>();
		for (const project of projects) {
			if (project.organizationSlug !== grant.organizationSlug) continue;
			for (const instance of project.instances) {
				if (!environmentUsable(instance)) continue;
				if (instance.environment !== "sandbox" && instance.environment !== "production") continue;
				liveInstances.set(
					changeTargetKey(grant.organizationSlug, project.key, instance.environment),
					instance.id,
				);
			}
		}
		const allowed = this.access.listTuples(grant, projects);
		const rows = await listChangeSummaries(this.store.sql, {
			authorizationId,
			principalId: grant.principal_id,
			allowed,
		});
		const changes: ReturnType<McpChanges["summary"]>[] = [];
		for (const row of rows) {
			const resolved = this.access.listRow(row, grant, liveInstances);
			if (!resolved) continue;
			changes.push(this.summary(row, resolved.scope, resolved.action, resolved.directEligible));
		}
		return changes;
	}

	async cancel(authorizationId: string, id: string) {
		const coordinates = await readChangeCoordinates(this.store.sql, id);
		if (!coordinates || coordinates.authorization_id !== authorizationId) {
			await this.access.authorizeGrant(authorizationId);
			throw new MerchantError("NOT_FOUND", "Change not found.", 404);
		}
		const scope = parseChangeScope(coordinates.scope);
		if (!scope)
			throw new MerchantError(
				"CONTEXT_UNAVAILABLE",
				"The proposal environment is unavailable.",
				403,
			);
		const outcome = await this.store.sql.begin<ResolvedChange | null>(async (tx) => {
			await lockProposal(tx, {
				principalId: coordinates.principal_id,
				organizationSlug: scope.organizationSlug,
				authorizationId,
				changeId: id,
			});
			const locked = await this.access.lockedRow(tx, {
				authorizationId,
				changeId: id,
				principalId: coordinates.principal_id,
				organizationSlug: scope.organizationSlug,
			});
			if (locked.row.status !== "pending") return null;
			const [row] = await tx<
				ChangeRow[]
			>`UPDATE platform_mcp_changes SET status='cancelled' WHERE id=${locked.row.id} AND authorization_id=${authorizationId} AND request_hash=${locked.row.request_hash} AND status='pending' RETURNING *`;
			if (!row) return null;
			await this.store.audit(
				tx,
				locked.grant.principal_id,
				locked.grant.organization_id,
				"mcp.change_cancelled",
				row.id,
			);
			return withRow(locked, row);
		});
		if (!outcome) return this.get(authorizationId, id);
		return this.viewResolved(outcome);
	}

	async browserGet(identity: MerchantIdentity, id: string) {
		await this.requireCurrentSession(identity);
		const row = await this.row(id);
		if (row.principal_id !== identity.principalId)
			throw new MerchantError("NOT_FOUND", "Change not found.", 404);
		let resolved = await this.access.row(row, {
			browserPrincipalId: identity.principalId,
		});
		if (resolved.row.status === "applying" || resolved.row.status === "needs_review")
			resolved = await this.recover(resolved, "browser");
		return this.viewResolved(resolved, { body: true });
	}

	private async persistResult(
		resolved: ResolvedChange,
		result: { status: number; body: unknown },
		options: { markApplied: boolean; sessionId?: string; mode: ChangeMode },
	): Promise<ChangeRow | undefined> {
		const status = changeResultStatus(result);
		return await this.store.sql.begin(async (tx) => {
			await lockProposal(tx, {
				...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
				principalId: resolved.grant.principal_id,
				organizationSlug: resolved.scope.organizationSlug,
				authorizationId: resolved.row.authorization_id,
				changeId: resolved.row.id,
			});
			const updated = await updateChangeResult(tx, {
				changeId: resolved.row.id,
				requestHash: resolved.row.request_hash,
				status,
				result,
				markApplied: options.markApplied,
			});
			if (updated)
				await this.store.audit(
					tx,
					updated.principal_id,
					updated.organization_id,
					"mcp.change_result",
					updated.id,
					{ action: updated.action, status: updated.status, mode: options.mode },
				);
			return updated;
		});
	}

	private async markUncertain(
		resolved: ResolvedChange,
		mode: ChangeMode,
		sessionId?: string,
	): Promise<void> {
		await this.store.sql.begin(async (tx) => {
			await lockProposal(tx, {
				...(sessionId === undefined ? {} : { sessionId }),
				principalId: resolved.grant.principal_id,
				organizationSlug: resolved.scope.organizationSlug,
				authorizationId: resolved.row.authorization_id,
				changeId: resolved.row.id,
			});
			const updated = await markChangeNeedsReview(tx, {
				changeId: resolved.row.id,
				requestHash: resolved.row.request_hash,
			});
			if (updated)
				await this.store.audit(
					tx,
					updated.principal_id,
					updated.organization_id,
					"mcp.change_result",
					updated.id,
					{ action: updated.action, status: "needs_review", mode },
				);
		});
	}

	private async markApplyingExpired(resolved: ResolvedChange): Promise<void> {
		await this.store.sql.begin(async (tx) => {
			await lockProposal(tx, {
				principalId: resolved.grant.principal_id,
				organizationSlug: resolved.scope.organizationSlug,
				authorizationId: resolved.row.authorization_id,
				changeId: resolved.row.id,
			});
			const locked = await this.access.lockedRow(tx, {
				authorizationId: resolved.row.authorization_id,
				changeId: resolved.row.id,
				principalId: resolved.grant.principal_id,
				organizationSlug: resolved.scope.organizationSlug,
			});
			if (locked.row.status === "applying" && locked.row.expires_at <= this.store.now())
				await tx`UPDATE platform_mcp_changes SET status='needs_review' WHERE id=${locked.row.id} AND request_hash=${locked.row.request_hash} AND status='applying'`;
		});
	}

	private async recover(resolved: ResolvedChange, mode: ChangeMode): Promise<ResolvedChange> {
		const row = resolved.row;
		if (row.status !== "applying" && row.status !== "needs_review") return resolved;
		let recovered: { status: number; body: unknown } | null;
		if (resolved.action.registry === "billing") {
			const result = await this.port.recover(this.access.billingContext(resolved), `mcp:${row.id}`);
			if (result === null) recovered = null;
			else {
				const { status, body } = result;
				recovered = { status, body };
			}
		} else {
			const result = await this.ensureManagement().recover(
				resolved.managementContext,
				row.preview,
				`mcp:${row.id}`,
			);
			if (result === null) recovered = null;
			else {
				const { status, body } = result;
				recovered = { status, body };
			}
		}
		if (recovered) {
			const result = this.safeResult(recovered, row.id);
			const updated = await this.persistResult(resolved, result, {
				markApplied: false,
				mode,
			});
			const fresh = updated ?? (await this.row(row.id));
			return await this.access.row(fresh);
		}
		if (row.status === "applying" && row.expires_at <= this.store.now()) {
			await this.markApplyingExpired(resolved);
			return await this.access.row(await this.row(row.id));
		}
		return await this.access.row(row);
	}

	private async requireActiveSession(tx: MerchantSql, identity: MerchantIdentity) {
		if (!(await lockValidSession(tx, identity, this.store.now())))
			throw new MerchantError("UNAUTHORIZED", "Sign in again.", 401);
	}

	private async requireCurrentSession(identity: MerchantIdentity) {
		const valid = await this.store.sql.begin((tx) =>
			lockValidSession(tx, identity, this.store.now()),
		);
		if (!valid) throw new MerchantError("UNAUTHORIZED", "Sign in again.", 401);
	}

	private async requireNativeStepUp(
		tx: MerchantSql,
		identity: MerchantIdentity,
		locked: ResolvedChange,
		token: string | null,
	): Promise<void> {
		if (!token)
			throw new MerchantError(
				"STEP_UP_REQUIRED",
				"Confirm your identity before performing this action.",
				403,
			);
		if (locked.target !== "merchant" || locked.action.stepUpAction === null)
			throw new MerchantError("ACTION_REJECTED", "This action requires confirmation.", 409);
		const rows = await tx`
			SELECT id FROM platform_step_up_grants
			WHERE token_hash=${this.store.hash(token)}
				AND session_id=${identity.sessionId}
				AND scope=${JSON.stringify(locked.scope)}::text::jsonb
				AND action=${locked.action.stepUpAction}
				AND target=${mcpChangeApprovalTarget({
					changeId: locked.row.id,
					requestHash: locked.row.request_hash,
				})}
				AND verified_at IS NOT NULL AND consumed_at IS NULL AND expires_at>${this.store.now()}`;
		if (!rows.length)
			throw new MerchantError(
				"STEP_UP_EXPIRED",
				"This confirmation expired or does not match the action. Review it and confirm again.",
				409,
			);
	}

	/**
	 * Bind one transient disclosure to the exact claimed row, persisted result and fresh browser
	 * view. Unsupported disclosures and ordinary approvals return before any JSON serialization.
	 */
	private confirmedDisclosure(input: {
		readonly locked: ResolvedChange;
		readonly raw: unknown;
		readonly result: { readonly status: number; readonly body: unknown };
		readonly persisted: ChangeRow | undefined;
		readonly view: ChangeView;
	}): ChangeDisclosure | undefined {
		const { locked, raw, result, persisted, view } = input;
		const disclosure = parseApprovalDisclosure(raw);
		if (disclosure === undefined || persisted === undefined) return undefined;
		const row = locked.row;
		if (
			persisted.id !== row.id ||
			persisted.authorization_id !== row.authorization_id ||
			persisted.principal_id !== row.principal_id ||
			persisted.project_instance_id !== row.project_instance_id ||
			persisted.request_hash !== row.request_hash ||
			persisted.action !== row.action ||
			persisted.status !== "completed" ||
			view.id !== row.id ||
			view.action !== row.action ||
			view.requestHash !== row.request_hash ||
			view.status !== "completed"
		)
			return undefined;
		const target = changeScope(row);
		const persistedTarget = parseChangeScope(persisted.scope);
		const viewTarget = parseChangeScope(view.scope);
		if (
			persistedTarget === null ||
			viewTarget === null ||
			!sameChangeScope(target, persistedTarget) ||
			!sameChangeScope(target, viewTarget)
		)
			return undefined;
		if (
			!disclosureMatchesApproval({
				registry: locked.action.registry,
				action: row.action,
				previewBody: row.preview.input.body,
				result,
				disclosure,
			})
		)
			return undefined;
		const canonicalResult = canonicalJson(result);
		if (
			canonicalJson([persisted.body, persisted.preview]) !==
				canonicalJson([row.body, row.preview]) ||
			canonicalJson(persisted.result) !== canonicalResult ||
			canonicalJson(view.result) !== canonicalResult
		)
			return undefined;
		return disclosure;
	}

	private async restorePendingAfterStepUp(
		resolved: ResolvedChange,
		identity: MerchantIdentity,
	): Promise<void> {
		await this.store.sql.begin(async (tx) => {
			await lockProposal(tx, {
				sessionId: identity.sessionId,
				principalId: resolved.grant.principal_id,
				organizationSlug: resolved.scope.organizationSlug,
				authorizationId: resolved.row.authorization_id,
				changeId: resolved.row.id,
			});
			await tx`UPDATE platform_mcp_changes SET status='pending' WHERE id=${resolved.row.id} AND authorization_id=${resolved.row.authorization_id} AND request_hash=${resolved.row.request_hash} AND status='applying' RETURNING id`;
		});
	}

	async decide(
		identity: MerchantIdentity,
		id: string,
		approve: boolean,
		stepUpToken: string | null,
		expectedHash?: string,
		pickup = false,
	) {
		const coordinates = await readChangeCoordinates(this.store.sql, id);
		if (!coordinates || coordinates.principal_id !== identity.principalId)
			throw new MerchantError("NOT_FOUND", "Change not found.", 404);
		const scope = parseChangeScope(coordinates.scope);
		if (!scope)
			throw new MerchantError(
				"CONTEXT_UNAVAILABLE",
				"The proposal environment is unavailable.",
				403,
			);
		const claim = await this.store.sql.begin<
			| {
					claimed: false;
					outcome?: ResolvedChange;
			  }
			| {
					claimed: true;
					locked: ResolvedChange;
			  }
		>(async (tx) => {
			await lockProposal(tx, {
				sessionId: identity.sessionId,
				principalId: identity.principalId,
				organizationSlug: scope.organizationSlug,
				authorizationId: coordinates.authorization_id,
				changeId: id,
			});
			const locked = await this.access.lockedRow(tx, {
				authorizationId: coordinates.authorization_id,
				changeId: id,
				principalId: identity.principalId,
				organizationSlug: scope.organizationSlug,
				browserPrincipalId: identity.principalId,
			});
			if (expectedHash !== undefined && locked.row.request_hash !== expectedHash)
				throw proposalChanged();
			if (locked.row.status !== "pending") return { claimed: false as const };
			if (locked.row.expires_at <= this.store.now()) {
				const [expired] = await tx<
					ChangeRow[]
				>`UPDATE platform_mcp_changes SET status='expired' WHERE id=${id} AND request_hash=${locked.row.request_hash} AND status='pending' RETURNING *`;
				return expired
					? {
							claimed: false as const,
							outcome: withRow(locked, expired),
						}
					: { claimed: false as const };
			}
			await this.requireActiveSession(tx, identity);
			if (approve || pickup) {
				if (pickup) this.requireAuto(locked, true);
				if (locked.action.sensitive && locked.action.stepUpAction === null)
					throw new MerchantError("ACTION_REJECTED", "This action requires confirmation.", 409);
				const started = await tx<{ id: string }[]>`
					UPDATE platform_mcp_changes SET status='applying'
					WHERE id=${id} AND authorization_id=${coordinates.authorization_id}
						AND principal_id=${identity.principalId}
						AND request_hash=${locked.row.request_hash} AND status='pending'
					RETURNING id`;
				if (!started.length) return { claimed: false as const };
				if (locked.action.sensitive && !pickup) {
					if (locked.action.nativeStepUp) {
						await this.requireNativeStepUp(tx, identity, locked, stepUpToken);
					} else {
						if (locked.target !== "merchant" || locked.action.stepUpAction === null)
							throw new MerchantError("ACTION_REJECTED", "This action requires confirmation.", 409);
						await consumeStepUpGrant(
							this.store,
							tx,
							identity,
							locked.scope,
							locked.action.stepUpAction,
							mcpChangeApprovalTarget({
								changeId: id,
								requestHash: locked.row.request_hash,
							}),
							stepUpToken,
						);
					}
				}
				await this.store.audit(
					tx,
					identity.principalId,
					locked.grant.organization_id,
					pickup ? "mcp.change_auto_collected" : "mcp.change_approved",
					id,
					{
						action: locked.row.action,
						mode: pickup ? "auto_pickup" : "browser",
						authorizationId: locked.grant.id,
					},
				);
				return { claimed: true as const, locked };
			}
			const [rejected] = await tx<
				ChangeRow[]
			>`UPDATE platform_mcp_changes SET status='rejected' WHERE id=${id} AND authorization_id=${coordinates.authorization_id} AND principal_id=${identity.principalId} AND request_hash=${locked.row.request_hash} AND status='pending' RETURNING *`;
			if (!rejected) return { claimed: false as const };
			await this.store.audit(
				tx,
				identity.principalId,
				locked.grant.organization_id,
				"mcp.change_rejected",
				id,
				{ action: locked.row.action },
			);
			return {
				claimed: false as const,
				outcome: withRow(locked, rejected),
			};
		});
		if (!claim.claimed) {
			if (claim.outcome) return this.viewResolved(claim.outcome, { body: true });
			return this.browserGet(identity, id);
		}
		const locked = claim.locked;
		const approval = {
			changeId: id,
			requestHash: locked.row.request_hash,
			token: stepUpToken,
		};
		let applied: { status: number; body: unknown };
		let rawDisclosure: unknown;
		try {
			if (locked.action.registry === "management") {
				const result = await this.ensureManagement().apply(
					locked.managementContext,
					locked.row.preview,
					`mcp:${id}`,
					pickup ? this.autoActor(locked, identity) : identity,
					approval,
				);
				rawDisclosure = result.disclosure;
				const { status, body } = result;
				applied = { status, body };
			} else {
				const result = await this.port.apply(
					this.access.billingContext(locked),
					locked.row.preview,
					`mcp:${id}`,
					pickup ? { auto: this.autoActor(locked, identity) } : undefined,
				);
				rawDisclosure = result.disclosure;
				const { status, body } = result;
				applied = { status, body };
			}
		} catch (error) {
			if (isStepUpFailure(error)) {
				await this.restorePendingAfterStepUp(locked, identity);
				throw error;
			}
			await this.markUncertain(locked, "browser", identity.sessionId);
			throw error;
		}
		const result = this.safeResult(applied, id);
		const persisted = await this.persistResult(locked, result, {
			markApplied: true,
			sessionId: identity.sessionId,
			mode: "browser",
		});
		await this.requireCurrentSession(identity);
		const current = await this.browserGet(identity, id);
		// A withdrawn Auto setting can send the same proposal through ordinary approval.
		// Match the confirmation method used for this response, even on a former pickup.
		const view = pickup ? { ...current, stepUp: null } : current;
		const disclosure =
			rawDisclosure === undefined
				? undefined
				: this.confirmedDisclosure({
						locked,
						raw: rawDisclosure,
						result,
						persisted,
						view,
					});
		return disclosure === undefined ? view : { ...view, disclosure };
	}

	private requireAuto(resolved: ResolvedChange, pickup: boolean) {
		const { row, grant } = resolved;
		const setting = this.access.autoSetting(grant, row.project_instance_id);
		if (
			!setting ||
			!row.auto_revision ||
			setting.revision !== row.auto_revision ||
			!row.direct_eligible ||
			(!pickup && !this.access.hasVerifiedTokenScopes()) ||
			row.pickup_required !== pickup ||
			needsPickup(row.preview) !== pickup ||
			!coversPreview(
				setting.auto,
				row.preview,
				this.port.canExecuteDirectly?.(row.preview) === true,
			)
		)
			throw notEligibleDirectly();
	}
	private autoActor(resolved: ResolvedChange, browser?: MerchantIdentity): McpAutoActor {
		const { row, scope } = resolved;
		return {
			principalId: row.principal_id,
			authorizeAuto: async (tx) => {
				const binding = {
					principalId: row.principal_id,
					organizationSlug: scope.organizationSlug,
					authorizationId: row.authorization_id,
					changeId: row.id,
				};
				await lockProposal(tx, {
					...binding,
					...(browser ? { sessionId: browser.sessionId } : {}),
				});
				if (browser) await this.requireActiveSession(tx, browser);
				const current = await this.access.lockedRow(tx, binding);
				if (
					current.row.status !== "applying" ||
					current.row.request_hash !== row.request_hash ||
					current.row.project_instance_id !== row.project_instance_id ||
					current.row.auto_revision !== row.auto_revision ||
					current.row.action !== row.action
				)
					throw proposalChanged();
				this.requireAuto(current, !!browser);
			},
		};
	}
	private requireDirectAuthority(resolved: ResolvedChange): void {
		if (resolved.row.auto_revision) {
			this.requireAuto(resolved, false);
			return;
		}
		if (!this.access.hasVerifiedTokenScopes())
			throw new MerchantError(
				"FORBIDDEN",
				"Direct execution requires a verified bearer scope.",
				403,
			);
		const mcp = this.store.config.mcp;
		if (mcp?.writesEnabled !== true)
			throw new MerchantError("MCP_WRITES_DISABLED", "MCP writes are disabled.", 403);
		if (mcp.sandboxExecutionEnabled !== true && mcp.autoExecutionEnabled !== true)
			throw new MerchantError("FORBIDDEN", "MCP sandbox execution is disabled.", 403);
		if (
			resolved.target !== "merchant" ||
			resolved.scope.environment !== "sandbox" ||
			resolved.action.registry !== "billing" ||
			resolved.action.target !== "environment" ||
			!isDirectExecutionPermission(resolved.action.permission)
		)
			throw notEligibleDirectly();
		if (
			!this.access.verifiedBearerDirectEligible(
				resolved.grant,
				resolved.member,
				resolved.action.policy,
				resolved.scope,
			)
		)
			throw new MerchantError(
				"FORBIDDEN",
				"This connection is not authorized for direct sandbox execution.",
				403,
			);
		if (resolved.row.direct_eligible !== true) throw notEligibleDirectly();
	}

	async execute(authorizationId: string, id: string, requestHash: string) {
		if (!this.access.hasVerifiedTokenScopes())
			throw new MerchantError(
				"FORBIDDEN",
				"Direct execution requires a verified bearer scope.",
				403,
			);
		if (typeof requestHash !== "string" || !/^[a-f0-9]{64}$/.test(requestHash))
			throw new MerchantError("INVALID_REQUEST", "A full proposal request hash is required.", 400);
		const coordinates = await readChangeCoordinates(this.store.sql, id);
		if (!coordinates || coordinates.authorization_id !== authorizationId)
			throw new MerchantError("NOT_FOUND", "Change not found.", 404);
		const scope = parseChangeScope(coordinates.scope);
		if (!scope)
			throw new MerchantError(
				"CONTEXT_UNAVAILABLE",
				"The proposal environment is unavailable.",
				403,
			);
		const grant = await this.access.authorizeGrant(authorizationId);
		const mcp = this.store.config.mcp;
		if (mcp?.writesEnabled !== true)
			throw new MerchantError("MCP_WRITES_DISABLED", "MCP writes are disabled.", 403);
		if (mcp.sandboxExecutionEnabled !== true && mcp.autoExecutionEnabled !== true)
			throw new MerchantError("FORBIDDEN", "MCP sandbox execution is disabled.", 403);
		const claim = await this.store.sql.begin<
			{ claimed: false; resolved: ResolvedChange } | { claimed: true; resolved: ResolvedChange }
		>(async (tx) => {
			await lockProposal(tx, {
				principalId: grant.principal_id,
				organizationSlug: scope.organizationSlug,
				authorizationId,
				changeId: id,
			});
			const resolved = await this.access.lockedRow(tx, {
				authorizationId,
				changeId: id,
				principalId: grant.principal_id,
				organizationSlug: scope.organizationSlug,
			});
			if (resolved.row.request_hash !== requestHash) throw proposalChanged();
			this.requireDirectAuthority(resolved);
			if (resolved.row.status !== "pending") return { claimed: false as const, resolved };
			if (resolved.row.expires_at <= this.store.now()) {
				const [expired] = await tx<
					ChangeRow[]
				>`UPDATE platform_mcp_changes SET status='expired' WHERE id=${id} AND authorization_id=${authorizationId} AND request_hash=${requestHash} AND status='pending' RETURNING *`;
				if (!expired) return { claimed: false as const, resolved };
				return {
					claimed: false as const,
					resolved: withRow(resolved, expired),
				};
			}
			if (
				!resolved.row.auto_revision &&
				this.port.canExecuteDirectly?.(resolved.row.preview) !== true
			)
				throw notEligibleDirectly();
			const started = await tx<{ id: string }[]>`
				UPDATE platform_mcp_changes SET status='applying'
				WHERE id=${id} AND authorization_id=${authorizationId}
					AND principal_id=${grant.principal_id}
					AND request_hash=${requestHash} AND status='pending'
				RETURNING id`;
			if (!started.length) return { claimed: false as const, resolved };
			await this.store.audit(
				tx,
				resolved.grant.principal_id,
				resolved.grant.organization_id,
				"mcp.change_direct_executed",
				id,
				{
					action: resolved.row.action,
					mode: resolved.row.auto_revision ? "auto" : "direct",
					authorizationId,
				},
			);
			return { claimed: true as const, resolved };
		});
		if (!claim.claimed) {
			let resolved = claim.resolved;
			if (resolved.row.status === "applying" || resolved.row.status === "needs_review")
				resolved = await this.recover(resolved, "direct");
			this.requireDirectAuthority(resolved);
			return this.viewResolved(resolved);
		}
		const locked = claim.resolved;
		let applied: Pick<BillingChangeResult, "status" | "body">;
		try {
			applied =
				locked.action.registry === "management"
					? await this.ensureManagement().apply(
							locked.managementContext,
							locked.row.preview,
							`mcp:${id}`,
							this.autoActor(locked),
							{ changeId: id, requestHash, token: null },
						)
					: await this.port.apply(
							this.access.billingContext(locked),
							locked.row.preview,
							`mcp:${id}`,
							locked.row.auto_revision ? { auto: this.autoActor(locked) } : { direct: true },
						);
		} catch (error) {
			await this.markUncertain(locked, "direct");
			throw error;
		}
		const result = this.safeResult({ status: applied.status, body: applied.body }, id);
		const updated = await this.persistResult(locked, result, {
			markApplied: true,
			mode: "direct",
		});
		const fresh = updated ?? (await this.row(id));
		const resolved = await this.access.row(fresh);
		this.requireDirectAuthority(resolved);
		return this.viewResolved(resolved);
	}
}
