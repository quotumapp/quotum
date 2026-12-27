import type { BillingChangeContext, BillingChangeDescriptor } from "../application/billing-changes";
import type { PlatformProjectWithInstancesRecord } from "../application/ports";
import type {
	MerchantCapability,
	MerchantEnvironment,
	MerchantRole,
	MerchantScope,
} from "../contracts";
import type { MerchantSql } from "../database";
import { MerchantError } from "../security";
import type { MembershipRecord, MerchantStore } from "../store";
import { environmentUsable, McpAuthorizations, type McpTarget } from "./authorization";
import {
	actionTargetKind,
	billingActionPolicy,
	type McpActionPolicy,
	managementActionPolicy,
	type ResolvedActionDescriptor,
} from "./change-policy";
import {
	assertChangeBinding,
	type ChangeEnvironment,
	type ChangeListRow,
	type ChangeListTuple,
	type ChangeRow,
	changeListRowBound,
	changeScope,
	changeTargetKey,
	lockChangeRow,
	type McpChangeScope,
	type OrganizationChangeScope,
	parseChangeScope,
} from "./change-records";
import type { McpManagementActionDescriptor } from "./management-actions";
import type { McpEnvironmentContext, McpOrganizationContext } from "./management-types";
import {
	effectiveGrantScopes,
	effectivePermissionsForGrant,
	effectivePermissionsForToken,
	effectiveSandboxExecutionForGrant,
	effectiveSandboxExecutionForToken,
	grantScopes,
	isDirectExecutionPermission,
	MCP_AUTO_SCOPE,
	MCP_MANAGEMENT_SCOPE,
	MCP_READ_SCOPE,
	MCP_WRITE_SCOPE,
	type McpGrantPermissionState,
	type McpPermission,
	permissionScope,
} from "./permissions";
import { autoSettings } from "./preferences";

export type ValidatedGrant = Awaited<ReturnType<McpAuthorizations["validate"]>>;

export interface ActionAuthority {
	readonly registry: "billing" | "management";
	readonly descriptor: BillingChangeDescriptor | McpManagementActionDescriptor;
	readonly policy: McpActionPolicy;
	readonly permission: McpPermission;
	readonly capability: MerchantCapability;
	readonly sensitive: boolean;
	readonly stepUpAction: string | null;
	readonly nativeStepUp: boolean;
	readonly target: "organization" | "environment";
	readonly alwaysSensitive: boolean;
}

export interface MerchantResolvedTarget {
	readonly target: "merchant";
	readonly grant: ValidatedGrant;
	readonly member: MembershipRecord;
	readonly scope: MerchantScope;
	readonly context: BillingChangeContext & { environment: ChangeEnvironment };
	readonly managementContext: McpEnvironmentContext;
	readonly projectInstanceId: string;
}

export interface OrganizationResolvedTarget {
	readonly target: "organization";
	readonly grant: ValidatedGrant;
	readonly member: MembershipRecord;
	readonly scope: OrganizationChangeScope;
	readonly managementContext: McpOrganizationContext;
	readonly projectInstanceId: null;
}

export type ResolvedTarget = MerchantResolvedTarget | OrganizationResolvedTarget;
export type ResolvedChange =
	| (MerchantResolvedTarget & { readonly row: ChangeRow; readonly action: ActionAuthority })
	| (OrganizationResolvedTarget & { readonly row: ChangeRow; readonly action: ActionAuthority });
export type ResolvedActionTarget =
	| (MerchantResolvedTarget & { readonly action: ActionAuthority })
	| (OrganizationResolvedTarget & { readonly action: ActionAuthority });

export interface ChangeListResolution {
	readonly scope: McpChangeScope;
	readonly action: ActionAuthority;
	readonly directEligible: boolean;
}

/** Wire view of either scope kind; organization scopes carry no project or environment. */
export interface ChangeScopeView {
	readonly kind: "merchant" | "organization";
	readonly organizationSlug: string;
	readonly projectKey?: string;
	readonly environment?: ChangeEnvironment;
}

export function changeScopeView(scope: McpChangeScope): ChangeScopeView {
	return scope;
}

const contextUnavailable = (status: number) =>
	new MerchantError("CONTEXT_UNAVAILABLE", "The proposal environment is unavailable.", status);

export class McpChangeAccess {
	private readonly authorizations: McpAuthorizations;
	private readonly registry: readonly ResolvedActionDescriptor[];

	constructor(
		private readonly store: MerchantStore,
		actions: readonly BillingChangeDescriptor[],
		private readonly tokenScopes?: readonly string[],
		managementActions?: readonly McpManagementActionDescriptor[],
	) {
		this.authorizations = new McpAuthorizations(store);
		const registry: ResolvedActionDescriptor[] = [
			...actions.map((descriptor) => ({ registry: "billing" as const, descriptor })),
			...(managementActions ?? []).map((descriptor) => ({
				registry: "management" as const,
				descriptor,
			})),
		];
		const names = new Set<string>();
		for (const entry of registry) {
			if (names.has(entry.descriptor.action))
				throw new Error(`Duplicate MCP change action descriptor: ${entry.descriptor.action}`);
			names.add(entry.descriptor.action);
		}
		this.registry = registry;
	}

	hasVerifiedTokenScopes(): boolean {
		return this.tokenScopes !== undefined;
	}

	permissionsFor(grant: McpGrantPermissionState, role: MerchantRole): McpPermission[] {
		return this.tokenScopes === undefined
			? effectivePermissionsForGrant(grant, role, this.store.config)
			: effectivePermissionsForToken(grant, this.tokenScopes, role, this.store.config);
	}

	entries(): readonly ResolvedActionDescriptor[] {
		return this.registry;
	}

	requireEntry(action: string, status = 400): ResolvedActionDescriptor {
		const found = this.registry.find((entry) => entry.descriptor.action === action);
		if (!found) throw new MerchantError("ACTION_REJECTED", "Unsupported change action.", status);
		return found;
	}

	entryTarget(entry: ResolvedActionDescriptor): "organization" | "environment" {
		return actionTargetKind(entry);
	}

	policyFor(
		entry: ResolvedActionDescriptor,
		environment: MerchantEnvironment | undefined,
		body: unknown,
		status = 400,
	): McpActionPolicy {
		try {
			const target = environment === undefined ? undefined : { environment };
			return entry.registry === "billing"
				? billingActionPolicy(entry.descriptor, target)
				: managementActionPolicy(entry.descriptor, target, body);
		} catch (error) {
			if (error instanceof MerchantError) {
				if (error.status === status) throw error;
				throw new MerchantError("ACTION_REJECTED", error.message, status);
			}
			throw error;
		}
	}

	authorityFor(entry: ResolvedActionDescriptor, policy: McpActionPolicy): ActionAuthority {
		return {
			registry: entry.registry,
			descriptor: entry.descriptor,
			policy,
			permission: policy.permission,
			capability: policy.capability,
			sensitive: policy.sensitive,
			stepUpAction: policy.stepUpAction,
			nativeStepUp: policy.nativeStepUp,
			target: policy.target,
			alwaysSensitive: policy.alwaysSensitive,
		};
	}

	private requireGrantBase(grant: McpGrantPermissionState): void {
		const scopes = grantScopes(grant.scopes);
		if (
			!scopes.includes(MCP_READ_SCOPE) ||
			(this.tokenScopes !== undefined && !this.tokenScopes.includes(MCP_READ_SCOPE))
		)
			throw new MerchantError(
				"FORBIDDEN",
				"This connection is not authorized for that action.",
				403,
			);
		if (this.store.config.mcp?.writesEnabled !== true)
			throw new MerchantError("MCP_WRITES_DISABLED", "MCP writes are disabled.", 403);
	}

	private hasScope(grant: McpGrantPermissionState, scope: string): boolean {
		return (
			effectiveGrantScopes(grant, this.store.config).includes(scope) &&
			(this.tokenScopes === undefined || this.tokenScopes.includes(scope))
		);
	}

	requireScope(grant: McpGrantPermissionState, scope: string): void {
		this.requireGrantBase(grant);
		if (
			!effectiveGrantScopes(grant, this.store.config).includes(MCP_READ_SCOPE) ||
			(this.tokenScopes !== undefined && !this.tokenScopes.includes(MCP_READ_SCOPE))
		)
			throw new MerchantError(
				"FORBIDDEN",
				"This connection is not authorized for that action.",
				403,
			);
		if (this.hasScope(grant, scope)) return;
		throw new MerchantError(
			"FORBIDDEN",
			scope === MCP_MANAGEMENT_SCOPE
				? "Reconnect with management consent."
				: "Reconnect with billing write consent.",
			403,
		);
	}

	requireRegistryConsent(grant: McpGrantPermissionState, includeManagement: boolean): void {
		this.requireGrantBase(grant);
		const billing = this.hasScope(grant, MCP_WRITE_SCOPE);
		const management = includeManagement && this.hasScope(grant, MCP_MANAGEMENT_SCOPE);
		if (billing || management) return;
		throw new MerchantError(
			"FORBIDDEN",
			"Reconnect with billing write consent or management consent.",
			403,
		);
	}

	requirePermission(
		grant: McpGrantPermissionState,
		role: MerchantRole,
		permission: McpPermission,
	): void {
		this.requireGrantBase(grant);
		this.requireScope(grant, permissionScope(permission));
		if (this.permissionsFor(grant, role).includes(permission)) return;
		throw new MerchantError("FORBIDDEN", "This connection is not authorized for that action.", 403);
	}

	requirePolicyAuthority(
		grant: McpGrantPermissionState,
		role: MerchantRole,
		policy: McpActionPolicy,
	): void {
		this.requireGrantBase(grant);
		this.requireScope(grant, policy.permissionScope);
		if (this.permissionsFor(grant, role).includes(policy.permission)) return;
		throw new MerchantError("FORBIDDEN", "This connection is not authorized for that action.", 403);
	}

	allowsPolicy(
		grant: McpGrantPermissionState,
		role: MerchantRole,
		policy: McpActionPolicy,
	): boolean {
		if (this.store.config.mcp?.writesEnabled !== true) return false;
		if (!this.hasScope(grant, policy.permissionScope)) return false;
		return this.permissionsFor(grant, role).includes(policy.permission);
	}

	/** The billing adapter context for one resolved target, or an error for an organization target. */
	billingContext(
		target: ResolvedTarget,
	): BillingChangeContext & { environment: ChangeEnvironment } {
		if (target.target !== "merchant") throw contextUnavailable(403);
		return target.context;
	}

	async authorizeGrant(authorizationId: string): Promise<ValidatedGrant> {
		const grant = await this.authorizations.byId(authorizationId);
		this.requireGrantBase(grant);
		return grant;
	}

	private toMerchantTarget(
		access: Awaited<ReturnType<McpAuthorizations["target"]>>,
		expectedInstanceId?: string,
	): MerchantResolvedTarget {
		if (expectedInstanceId !== undefined && access.context.projectInstanceId !== expectedInstanceId)
			throw contextUnavailable(403);
		const scope: MerchantScope = {
			kind: "merchant",
			organizationSlug: access.scope.organizationSlug,
			projectKey: access.scope.projectKey,
			environment: access.scope.environment,
		};
		const projectInstanceId = access.context.projectInstanceId;
		return {
			target: "merchant",
			grant: access.grant,
			member: access.member,
			scope,
			context: {
				projectInstanceId,
				actor: access.context.actor,
				environment: scope.environment,
			},
			managementContext: {
				target: "environment",
				principalId: access.grant.principal_id,
				organizationSlug: scope.organizationSlug,
				scope,
				projectInstanceId,
			},
			projectInstanceId,
		};
	}

	private toOrganizationTarget(grant: ValidatedGrant): OrganizationResolvedTarget {
		const scope: OrganizationChangeScope = {
			kind: "organization",
			organizationSlug: grant.organizationSlug,
		};
		const member = grant.member;
		if (
			!member ||
			member.principal_id !== grant.principal_id ||
			member.slug !== grant.organizationSlug
		)
			throw contextUnavailable(403);
		return {
			target: "organization",
			grant,
			member,
			scope,
			managementContext: {
				target: "organization",
				principalId: grant.principal_id,
				organizationSlug: grant.organizationSlug,
			},
			projectInstanceId: null,
		};
	}

	async environmentTarget(
		authorizationId: string,
		target: McpTarget,
		verified?: ValidatedGrant,
	): Promise<MerchantResolvedTarget> {
		if (verified !== undefined && verified.id !== authorizationId) throw contextUnavailable(403);
		const access = await this.authorizations.target(authorizationId, target, verified);
		this.requireGrantBase(access.grant);
		return this.toMerchantTarget(access);
	}

	async organizationTarget(
		authorizationId: string,
		verified?: ValidatedGrant,
	): Promise<OrganizationResolvedTarget> {
		if (verified !== undefined && verified.id !== authorizationId) throw contextUnavailable(403);
		const grant = verified ?? (await this.authorizeGrant(authorizationId));
		this.requireGrantBase(grant);
		return this.toOrganizationTarget(grant);
	}

	async lockedTarget(
		tx: MerchantSql,
		input: {
			authorizationId: string;
			principalId: string;
			organizationSlug: string;
			target: McpTarget;
			expectedInstanceId?: string;
		},
	): Promise<MerchantResolvedTarget> {
		const grant = await this.authorizations.byId(input.authorizationId, tx);
		if (grant.principal_id !== input.principalId)
			throw new MerchantError(
				"FORBIDDEN",
				"This connection is not authorized for that action.",
				403,
			);
		if (grant.organizationSlug !== input.organizationSlug)
			throw new MerchantError("FORBIDDEN", "The organization is unavailable.", 403);
		this.requireGrantBase(grant);
		const access = await this.authorizations.target(input.authorizationId, input.target, grant, tx);
		return this.toMerchantTarget(access, input.expectedInstanceId);
	}

	async lockedOrganizationTarget(
		tx: MerchantSql,
		input: { authorizationId: string; principalId: string; organizationSlug: string },
	): Promise<OrganizationResolvedTarget> {
		const grant = await this.authorizations.byId(input.authorizationId, tx);
		if (grant.principal_id !== input.principalId)
			throw new MerchantError(
				"FORBIDDEN",
				"This connection is not authorized for that action.",
				403,
			);
		if (grant.organizationSlug !== input.organizationSlug)
			throw new MerchantError("FORBIDDEN", "The organization is unavailable.", 403);
		this.requireGrantBase(grant);
		return this.toOrganizationTarget(grant);
	}

	private authorityForRow(row: ChangeRow, environment?: ChangeEnvironment): ActionAuthority {
		assertChangeBinding(row);
		const entry = this.requireEntry(row.action, 409);
		const target = this.entryTarget(entry);
		if (environment === undefined) {
			if (target !== "organization")
				throw new MerchantError(
					"ACTION_REJECTED",
					"The proposal does not match its recorded change.",
					409,
				);
			const policy = this.policyFor(entry, undefined, row.body, 409);
			return this.authorityFor(entry, policy);
		}
		if (target !== "environment")
			throw new MerchantError(
				"ACTION_REJECTED",
				"The proposal does not match its recorded change.",
				409,
			);
		const policy = this.policyFor(entry, environment, row.body, 409);
		return this.authorityFor(entry, policy);
	}

	private resolveMerchantRow(
		row: ChangeRow,
		scope: MerchantScope,
		access: Awaited<ReturnType<McpAuthorizations["target"]>>,
		options: { browserPrincipalId?: string },
	): ResolvedChange {
		const grant = access.grant;
		if (
			grant.id !== row.authorization_id ||
			grant.organization_id !== row.organization_id ||
			row.principal_id !== grant.principal_id ||
			(options.browserPrincipalId !== undefined && row.principal_id !== options.browserPrincipalId)
		)
			throw contextUnavailable(403);
		if (
			scope.organizationSlug !== access.scope.organizationSlug ||
			scope.projectKey !== access.scope.projectKey ||
			scope.environment !== access.scope.environment ||
			row.project_instance_id !== access.context.projectInstanceId
		)
			throw contextUnavailable(403);
		this.requireGrantBase(grant);
		const action = this.authorityForRow(row, scope.environment);
		this.requirePolicyAuthority(grant, access.member.role, action.policy);
		return {
			...this.toMerchantTarget(access),
			row,
			action,
		};
	}

	private resolveOrganizationRow(
		row: ChangeRow,
		scope: OrganizationChangeScope,
		grant: ValidatedGrant,
		options: { browserPrincipalId?: string },
	): ResolvedChange {
		if (
			grant.id !== row.authorization_id ||
			grant.organization_id !== row.organization_id ||
			row.principal_id !== grant.principal_id ||
			(options.browserPrincipalId !== undefined && row.principal_id !== options.browserPrincipalId)
		)
			throw contextUnavailable(403);
		if (scope.organizationSlug !== grant.organizationSlug || row.project_instance_id !== null)
			throw contextUnavailable(403);
		this.requireGrantBase(grant);
		const action = this.authorityForRow(row, undefined);
		this.requirePolicyAuthority(grant, grant.member.role, action.policy);
		return {
			...this.toOrganizationTarget(grant),
			row,
			action,
		};
	}

	async row(
		row: ChangeRow,
		options: { browserPrincipalId?: string; grant?: ValidatedGrant } = {},
	): Promise<ResolvedChange> {
		const scope = changeScope(row);
		if (options.grant !== undefined && options.grant.id !== row.authorization_id)
			throw contextUnavailable(403);
		if (scope.kind === "organization") {
			const grant = options.grant ?? (await this.authorizations.byId(row.authorization_id));
			return this.resolveOrganizationRow(row, scope, grant, options);
		}
		const access = await this.authorizations.target(
			row.authorization_id,
			{ projectKey: scope.projectKey, environment: scope.environment },
			options.grant,
		);
		return this.resolveMerchantRow(row, scope, access, options);
	}

	async lockedRow(
		tx: MerchantSql,
		input: {
			authorizationId: string;
			changeId: string;
			principalId: string;
			organizationSlug: string;
			browserPrincipalId?: string;
		},
		options: { row?: ChangeRow; grant?: ValidatedGrant } = {},
	): Promise<ResolvedChange> {
		const row = options.row ?? (await lockChangeRow(tx, input.changeId));
		if (
			!row ||
			row.authorization_id !== input.authorizationId ||
			row.principal_id !== input.principalId ||
			(input.browserPrincipalId !== undefined && row.principal_id !== input.browserPrincipalId)
		)
			throw new MerchantError("NOT_FOUND", "Change not found.", 404);
		const scope = changeScope(row);
		if (scope.organizationSlug !== input.organizationSlug) throw contextUnavailable(403);
		const grant = options.grant ?? (await this.authorizations.byId(row.authorization_id, tx));
		if (
			grant.id !== row.authorization_id ||
			grant.principal_id !== row.principal_id ||
			grant.organizationSlug !== input.organizationSlug
		)
			throw contextUnavailable(403);
		if (scope.kind === "organization")
			return this.resolveOrganizationRow(row, scope, grant, {
				...(input.browserPrincipalId === undefined
					? {}
					: { browserPrincipalId: input.browserPrincipalId }),
			});
		this.requireGrantBase(grant);
		const access = await this.authorizations.target(
			row.authorization_id,
			{ projectKey: scope.projectKey, environment: scope.environment },
			grant,
			tx,
		);
		return this.resolveMerchantRow(row, scope, access, {
			...(input.browserPrincipalId === undefined
				? {}
				: { browserPrincipalId: input.browserPrincipalId }),
		});
	}

	private policyForList(
		entry: ResolvedActionDescriptor,
		environment?: ChangeEnvironment,
	): McpActionPolicy | null {
		try {
			if (entry.registry === "management" && entry.descriptor.target === "organization")
				return this.policyFor(entry, undefined, undefined, 409);
			if (environment === undefined) return null;
			return this.policyFor(entry, environment, undefined, 409);
		} catch {
			return null;
		}
	}

	private directPolicyEligible(policy: McpActionPolicy, scope: McpChangeScope): boolean {
		if (scope.kind !== "merchant" || scope.environment !== "sandbox") return false;
		if (policy.registry !== "billing" || policy.target !== "environment") return false;
		if (!isDirectExecutionPermission(policy.permission) || policy.sensitive) return false;
		const mcp = this.store.config.mcp;
		return mcp?.writesEnabled === true && mcp?.sandboxExecutionEnabled === true;
	}

	/** Informational and browser display eligibility; never enough for the direct execute method. */
	liveDirectEligible(
		grant: ValidatedGrant,
		member: MembershipRecord,
		policy: McpActionPolicy,
		scope: McpChangeScope,
	): boolean {
		if (!this.directPolicyEligible(policy, scope)) return false;
		return this.tokenScopes === undefined
			? effectiveSandboxExecutionForGrant(grant, member.role, this.store.config)
			: effectiveSandboxExecutionForToken(grant, this.tokenScopes, member.role, this.store.config);
	}

	/** An active direct opt-in for a verified bearer token, used to prepare and execute. */
	verifiedBearerDirectEligible(
		grant: ValidatedGrant,
		member: MembershipRecord,
		policy: McpActionPolicy,
		scope: McpChangeScope,
	): boolean {
		if (this.tokenScopes === undefined || !this.directPolicyEligible(policy, scope)) return false;
		return effectiveSandboxExecutionForToken(
			grant,
			this.tokenScopes,
			member.role,
			this.store.config,
		);
	}

	autoSetting(grant: ValidatedGrant, instanceId: string | null) {
		return this.hasScope(grant, MCP_AUTO_SCOPE)
			? autoSettings(grant.auto_settings).find((s) => s.instanceId === instanceId)
			: undefined;
	}
	isDirectEligible(
		row: Pick<
			ChangeRow,
			"direct_eligible" | "project_instance_id" | "auto_revision" | "status" | "expires_at"
		>,
		grant: ValidatedGrant,
		member: MembershipRecord,
		policy: McpActionPolicy,
		scope: McpChangeScope,
	): boolean {
		if (
			row.direct_eligible !== true ||
			row.status !== "pending" ||
			row.expires_at <= this.store.now()
		)
			return false;
		if (row.auto_revision)
			return this.autoSetting(grant, row.project_instance_id)?.revision === row.auto_revision;
		return this.liveDirectEligible(grant, member, policy, scope);
	}

	listTuples(
		grant: ValidatedGrant,
		projects: readonly PlatformProjectWithInstancesRecord[],
	): ChangeListTuple[] {
		const tuples = new Map<string, ChangeListTuple>();
		const role = grant.member.role;
		for (const entry of this.registry) {
			const action = entry.descriptor.action;
			if (this.entryTarget(entry) === "organization") {
				const policy = this.policyForList(entry);
				if (!policy || !this.allowsPolicy(grant, role, policy)) continue;
				const key = `${action}\0organization\0${grant.organizationSlug}`;
				if (!tuples.has(key))
					tuples.set(key, {
						action,
						scopeKind: "organization",
						organizationSlug: grant.organizationSlug,
					});
				continue;
			}
			for (const project of projects) {
				if (project.organizationSlug !== grant.organizationSlug) continue;
				for (const instance of project.instances) {
					if (!environmentUsable(instance)) continue;
					if (instance.environment !== "sandbox" && instance.environment !== "production") continue;
					const environment = instance.environment;
					const policy = this.policyForList(entry, environment);
					if (!policy || !this.allowsPolicy(grant, role, policy)) continue;
					const key = `${action}\0merchant\0${grant.organizationSlug}\0${project.key}\0${environment}\0${instance.id}`;
					if (!tuples.has(key))
						tuples.set(key, {
							action,
							scopeKind: "merchant",
							organizationSlug: grant.organizationSlug,
							projectKey: project.key,
							environment,
							projectInstanceId: instance.id,
						});
				}
			}
		}
		return [...tuples.values()];
	}

	listRow(
		row: ChangeListRow,
		grant: ValidatedGrant,
		liveInstances: ReadonlyMap<string, string>,
	): ChangeListResolution | null {
		if (
			row.authorization_id !== grant.id ||
			row.principal_id !== grant.principal_id ||
			!changeListRowBound(row)
		)
			return null;
		const scope = parseChangeScope(row.scope);
		if (!scope || scope.organizationSlug !== grant.organizationSlug) return null;
		const found = this.registry.find((entry) => entry.descriptor.action === row.action);
		if (!found) return null;
		if (scope.kind === "organization") {
			if (row.project_instance_id !== null || this.entryTarget(found) !== "organization")
				return null;
			const policy = this.policyForList(found);
			if (!policy || !this.allowsPolicy(grant, grant.member.role, policy)) return null;
			const action = this.authorityWithStoredStepUp(found, policy, row.step_up_action);
			return {
				scope,
				action,
				directEligible: this.isDirectEligible(row, grant, grant.member, policy, scope),
			};
		}
		if (
			liveInstances.get(
				changeTargetKey(scope.organizationSlug, scope.projectKey, scope.environment),
			) !== row.project_instance_id
		)
			return null;
		if (this.entryTarget(found) !== "environment") return null;
		const policy = this.policyForList(found, scope.environment);
		if (!policy || !this.allowsPolicy(grant, grant.member.role, policy)) return null;
		const action = this.authorityWithStoredStepUp(found, policy, row.step_up_action);
		return {
			scope,
			action,
			directEligible: this.isDirectEligible(row, grant, grant.member, policy, scope),
		};
	}

	private authorityWithStoredStepUp(
		entry: ResolvedActionDescriptor,
		policy: McpActionPolicy,
		stored: string | null,
	): ActionAuthority {
		const action = this.authorityFor(entry, policy);
		return stored === null ? action : { ...action, stepUpAction: stored };
	}
}
