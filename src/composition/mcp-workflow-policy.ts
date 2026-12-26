import type { MerchantConfig } from "../platform/config";
import type {
	MerchantCapability,
	MerchantEnvironment,
	MerchantRole,
	MerchantScope,
} from "../platform/contracts";
import type { McpActionPolicy } from "../platform/mcp/change-policy";
import {
	effectiveGrantScopes,
	effectivePermissionsForToken,
	effectiveSandboxExecutionForToken,
	MCP_AUTO_SCOPE,
	MCP_READ_SCOPE,
	type McpPermission,
} from "../platform/mcp/permissions";
import { autoSettings, preferenceKeys } from "../platform/mcp/preferences";
import { capabilitiesFor } from "../platform/security";
import type { McpWorkflowActionDefinition } from "./mcp-workflow-metadata";

/** The fresh validated grant fields the workflow registry needs; structural with McpAuthorizations. */
export interface McpWorkflowGrant {
	readonly id: string;
	readonly principal_id: string;
	readonly organization_id: string;
	readonly organizationSlug: string;
	readonly scopes: unknown;
	readonly permissions?: unknown;
	readonly sandbox_execution?: unknown;
	readonly auto_settings?: unknown;
	readonly member: { readonly role: MerchantRole };
}

export interface McpWorkflowEnvironmentAccess {
	readonly grant: McpWorkflowGrant;
	readonly member?: { readonly role: MerchantRole };
	readonly scope: MerchantScope;
	readonly context?: {
		readonly projectInstanceId: string;
		readonly actor: string;
		readonly environment?: MerchantEnvironment;
	};
}

/** The narrow subset of McpAuthorizations used to reload fresh authority on every call. */
export interface McpWorkflowAuthorizationSource {
	byId(id: string): Promise<McpWorkflowGrant>;
	target(
		id: string,
		target: { readonly projectKey: string; readonly environment: MerchantEnvironment },
	): Promise<McpWorkflowEnvironmentAccess>;
}

export interface McpWorkflowPermissionSnapshot {
	readonly role: MerchantRole;
	readonly capabilities: readonly MerchantCapability[];
	readonly permissions: readonly McpPermission[];
	readonly writesEnabled: boolean;
	readonly managementEnabled: boolean;
	readonly sandboxExecution: boolean;
	readonly auto?: ReturnType<typeof autoSettings>;
	readonly instanceId?: string;
	readonly targetEnvironment?: MerchantEnvironment;
	readonly readAllowed: boolean;
}

export const workflowEnvironments: readonly MerchantEnvironment[] = ["sandbox", "production"];

/**
 * Evaluates live deployment, scope, token, grant selection and current role separately for every
 * call through the shared permission helpers. A legacy write grant has no saved permissions and
 * yields no mutation permissions, so it can never regain writes through refresh or role growth.
 */
export function workflowPermissionSnapshot(input: {
	readonly grant: McpWorkflowGrant;
	readonly tokenScopes: readonly string[];
	readonly config: MerchantConfig;
	readonly managementEnabled: boolean;
}): McpWorkflowPermissionSnapshot {
	const role = input.grant.member.role;
	const writesEnabled = input.config.mcp?.writesEnabled === true;
	const readAllowed =
		input.tokenScopes.includes(MCP_READ_SCOPE) &&
		effectiveGrantScopes(input.grant, input.config).includes(MCP_READ_SCOPE);
	const permissions =
		readAllowed && writesEnabled
			? effectivePermissionsForToken(input.grant, input.tokenScopes, role, input.config)
			: [];
	const sandboxExecution =
		readAllowed &&
		writesEnabled &&
		effectiveSandboxExecutionForToken(input.grant, input.tokenScopes, role, input.config);
	return {
		role,
		capabilities: capabilitiesFor(role),
		permissions,
		writesEnabled,
		managementEnabled: input.managementEnabled,
		sandboxExecution,
		...(readAllowed &&
		writesEnabled &&
		input.tokenScopes.includes(MCP_AUTO_SCOPE) &&
		effectiveGrantScopes(input.grant, input.config).includes(MCP_AUTO_SCOPE)
			? { auto: autoSettings(input.grant.auto_settings) }
			: {}),
		readAllowed,
	};
}

export function autoForAction(
	snapshot: McpWorkflowPermissionSnapshot,
	definition: McpWorkflowActionDefinition,
) {
	const keys = preferenceKeys(definition.action);
	return (
		snapshot.auto?.some(
			(setting) =>
				(definition.scope === "organization"
					? setting.instanceId === null
					: setting.instanceId !== null &&
						(snapshot.instanceId === setting.instanceId ||
							(!snapshot.instanceId && !snapshot.targetEnvironment))) &&
				keys.some((key) => setting.auto.includes(key)),
		) === true
	);
}
export interface McpWorkflowActionDecision {
	readonly allowed: boolean;
	readonly environment?: MerchantEnvironment;
	readonly policy: McpActionPolicy | null;
	readonly permission: McpPermission | null;
	readonly directExecutionAllowed: boolean;
}

function requiredPolicy(
	definition: McpWorkflowActionDefinition,
	environment?: MerchantEnvironment,
	body?: unknown,
): McpActionPolicy | null {
	if (definition.scope === "organization") {
		if (environment !== undefined) return null;
		try {
			return definition.resolvePolicy(undefined, body);
		} catch {
			return null;
		}
	}
	if (environment !== "sandbox" && environment !== "production") return null;
	try {
		return definition.resolvePolicy(environment, body);
	} catch {
		return null;
	}
}

function policyAllowed(
	policy: McpActionPolicy | null,
	snapshot: McpWorkflowPermissionSnapshot,
): boolean {
	if (policy === null) return false;
	if (!snapshot.writesEnabled || !snapshot.readAllowed) return false;
	if (!snapshot.capabilities.includes(policy.capability)) return false;
	return snapshot.permissions.includes(policy.permission);
}

export function evaluateWorkflowAction(input: {
	readonly definition: McpWorkflowActionDefinition;
	readonly snapshot: McpWorkflowPermissionSnapshot;
	readonly environment?: MerchantEnvironment;
	readonly body?: unknown;
}): McpWorkflowActionDecision {
	const { definition, snapshot } = input;
	const policy = requiredPolicy(definition, input.environment, input.body);
	if (policy === null || !policyAllowed(policy, snapshot))
		return {
			allowed: false,
			...(input.environment === undefined ? {} : { environment: input.environment }),
			policy,
			permission: policy?.permission ?? null,
			directExecutionAllowed: false,
		};
	const directExecutionAllowed =
		definition.directExecutable &&
		definition.scope === "environment" &&
		input.environment === "sandbox" &&
		snapshot.sandboxExecution;
	return {
		allowed: true,
		...(input.environment === undefined ? {} : { environment: input.environment }),
		policy,
		permission: policy.permission,
		directExecutionAllowed,
	};
}

export function workflowActionAllowedEnvironments(
	definition: McpWorkflowActionDefinition,
	snapshot: McpWorkflowPermissionSnapshot,
): MerchantEnvironment[] {
	if (definition.scope !== "environment") return [];
	return workflowEnvironments.filter(
		(environment) => evaluateWorkflowAction({ definition, snapshot, environment }).allowed,
	);
}

export function workflowOrganizationActionAllowed(
	definition: McpWorkflowActionDefinition,
	snapshot: McpWorkflowPermissionSnapshot,
): boolean {
	if (definition.scope !== "organization") return false;
	return evaluateWorkflowAction({ definition, snapshot }).allowed;
}

export interface McpWorkflowMutationAvailability {
	readonly definition: McpWorkflowActionDefinition;
	readonly environments: readonly MerchantEnvironment[];
	readonly organization: boolean;
}

export function workflowMutationAvailability(
	definitions: readonly McpWorkflowActionDefinition[],
	snapshot: McpWorkflowPermissionSnapshot,
): McpWorkflowMutationAvailability[] {
	const result: McpWorkflowMutationAvailability[] = [];
	for (const definition of definitions) {
		if (definition.scope === "organization") {
			if (workflowOrganizationActionAllowed(definition, snapshot))
				result.push({ definition, environments: [], organization: true });
			continue;
		}
		const allowed = workflowActionAllowedEnvironments(definition, snapshot);
		if (allowed.length > 0) result.push({ definition, environments: allowed, organization: false });
	}
	return result;
}
