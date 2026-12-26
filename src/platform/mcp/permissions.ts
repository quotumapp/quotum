import { z } from "zod";
import type { MerchantConfig } from "../config";
import type { MerchantCapability, MerchantRole } from "../contracts";
import { canProposeBillingChanges, capabilitiesFor, MerchantError } from "../security";

export const MCP_AUTO_SCOPE = "quotum.auto";
export const MCP_READ_SCOPE = "quotum.read";
export const MCP_OFFLINE_SCOPE = "offline_access";
export const MCP_WRITE_SCOPE = "quotum.billing.write";
export const MCP_MANAGEMENT_SCOPE = "quotum.management";
export const MCP_SANDBOX_EXECUTE_SCOPE = "quotum.sandbox.execute";

export const MCP_SCOPES = [MCP_READ_SCOPE, MCP_OFFLINE_SCOPE];
export const MCP_OPTIONAL_SCOPES = [
	MCP_WRITE_SCOPE,
	MCP_MANAGEMENT_SCOPE,
	MCP_SANDBOX_EXECUTE_SCOPE,
	MCP_AUTO_SCOPE,
] as const;
export const MCP_SUPPORTED_SCOPES = [
	MCP_READ_SCOPE,
	MCP_OFFLINE_SCOPE,
	...MCP_OPTIONAL_SCOPES,
] as const;

export const MCP_BILLING_PERMISSIONS = [
	"catalog.publish.sandbox",
	"catalog.publish.production",
	"operations.write",
	"operations.recover",
] as const;

export const MCP_MANAGEMENT_PERMISSIONS = [
	"project.create",
	"integrations.sandbox",
	"integrations.production",
	"webhooks.sandbox",
	"webhooks.production",
	"credentials.sandbox",
	"credentials.production",
	"team.manage",
] as const;

export const MCP_PERMISSIONS = [...MCP_BILLING_PERMISSIONS, ...MCP_MANAGEMENT_PERMISSIONS] as const;

export type McpPermission = (typeof MCP_PERMISSIONS)[number];
export type McpPermissionScope = typeof MCP_WRITE_SCOPE | typeof MCP_MANAGEMENT_SCOPE;
export const McpPermissionSchema = z.enum(MCP_PERMISSIONS);

type McpDeploymentConfig = Pick<MerchantConfig, "mcp">;

interface McpPermissionDefinition {
	readonly scope: McpPermissionScope;
	readonly capabilities: readonly MerchantCapability[];
}

const MCP_PERMISSION_DEFINITIONS: Record<McpPermission, McpPermissionDefinition> = {
	"catalog.publish.sandbox": {
		scope: MCP_WRITE_SCOPE,
		capabilities: ["catalog.publish.sandbox"],
	},
	"catalog.publish.production": {
		scope: MCP_WRITE_SCOPE,
		capabilities: ["catalog.publish.production"],
	},
	"operations.write": { scope: MCP_WRITE_SCOPE, capabilities: ["operations.write"] },
	"operations.recover": { scope: MCP_WRITE_SCOPE, capabilities: ["operations.recover"] },
	"project.create": { scope: MCP_MANAGEMENT_SCOPE, capabilities: ["project.create"] },
	"integrations.sandbox": {
		scope: MCP_MANAGEMENT_SCOPE,
		capabilities: ["sandbox.configure"],
	},
	"integrations.production": {
		scope: MCP_MANAGEMENT_SCOPE,
		capabilities: ["production.connections.manage"],
	},
	"webhooks.sandbox": {
		scope: MCP_MANAGEMENT_SCOPE,
		capabilities: ["sandbox.configure"],
	},
	"webhooks.production": {
		scope: MCP_MANAGEMENT_SCOPE,
		capabilities: ["production.connections.manage"],
	},
	"credentials.sandbox": {
		scope: MCP_MANAGEMENT_SCOPE,
		capabilities: ["sandbox.credentials.rotate"],
	},
	"credentials.production": {
		scope: MCP_MANAGEMENT_SCOPE,
		capabilities: ["production.credentials.rotate"],
	},
	"team.manage": { scope: MCP_MANAGEMENT_SCOPE, capabilities: ["team.manage"] },
};

export interface McpGrantPermissionState {
	readonly scopes: unknown;
	readonly permissions?: unknown;
	readonly sandbox_execution?: unknown;
}

export interface McpConsentSelection {
	readonly permissions: readonly McpPermission[];
	readonly sandboxExecution: boolean;
	readonly autoExecution?: boolean;
}

export interface McpConsentDecision {
	scopes: string[];
	permissions: McpPermission[];
	sandboxExecution: boolean;
}

export function isMcpPermission(value: unknown): value is McpPermission {
	return typeof value === "string" && (MCP_PERMISSIONS as readonly string[]).includes(value);
}

export function permissionScope(permission: McpPermission): McpPermissionScope {
	return MCP_PERMISSION_DEFINITIONS[permission].scope;
}

export function mcpPermissionsForRole(role: MerchantRole): McpPermission[] {
	const held = new Set(capabilitiesFor(role));
	return MCP_PERMISSIONS.filter((permission) =>
		MCP_PERMISSION_DEFINITIONS[permission].capabilities.every((capability) => held.has(capability)),
	);
}

export function isDirectExecutionPermission(permission: McpPermission): boolean {
	return permission === "catalog.publish.sandbox" || permission === "operations.write";
}

function scopeEnabled(scope: string, config: McpDeploymentConfig): boolean {
	if (scope === MCP_READ_SCOPE || scope === MCP_OFFLINE_SCOPE) return true;
	const mcp = config.mcp;
	if (mcp?.writesEnabled !== true) return false;
	if (scope === MCP_WRITE_SCOPE || scope === MCP_MANAGEMENT_SCOPE) return true;
	if (scope === MCP_AUTO_SCOPE) return mcp.autoExecutionEnabled === true;
	return scope === MCP_SANDBOX_EXECUTE_SCOPE && mcp.sandboxExecutionEnabled === true;
}

export function validateMcpRequestedScopes(
	scopes: readonly string[],
	config: McpDeploymentConfig,
): void {
	for (const scope of scopes)
		if (!(MCP_SUPPORTED_SCOPES as readonly string[]).includes(scope))
			throw new MerchantError("INVALID_REQUEST", "Unsupported scope in authorization request.");
	if (!scopes.includes(MCP_READ_SCOPE))
		throw new MerchantError("INVALID_REQUEST", "quotum.read is required.", 400);
	for (const scope of scopes) {
		if (scopeEnabled(scope, config)) continue;
		if (scope === MCP_AUTO_SCOPE)
			throw new MerchantError("FORBIDDEN", "MCP Auto is disabled.", 403);
		if (scope === MCP_SANDBOX_EXECUTE_SCOPE && config.mcp?.writesEnabled === true)
			throw new MerchantError("FORBIDDEN", "MCP sandbox execution is disabled.", 403);
		if (scope === MCP_WRITE_SCOPE || scope === MCP_MANAGEMENT_SCOPE)
			throw new MerchantError("FORBIDDEN", "MCP writes are disabled.", 403);
		if (scope === MCP_SANDBOX_EXECUTE_SCOPE)
			throw new MerchantError("FORBIDDEN", "MCP writes are disabled.", 403);
	}
}

/** One evaluation of deployment, role, grant and token scope limits for permissions. */
function permittedPermissions(input: {
	candidates: readonly McpPermission[];
	role: MerchantRole | null;
	scopes: ReadonlySet<string>;
	tokenScopes?: ReadonlySet<string>;
	config: McpDeploymentConfig;
}): McpPermission[] {
	if (input.config.mcp?.writesEnabled !== true) return [];
	if (!input.scopes.has(MCP_READ_SCOPE)) return [];
	if (input.tokenScopes && !input.tokenScopes.has(MCP_READ_SCOPE)) return [];
	const rolePermissions = new Set(input.role ? mcpPermissionsForRole(input.role) : []);
	const candidates = new Set(input.candidates);
	return MCP_PERMISSIONS.filter((permission) => {
		if (!candidates.has(permission) || !rolePermissions.has(permission)) return false;
		const { scope } = MCP_PERMISSION_DEFINITIONS[permission];
		if (!input.scopes.has(scope)) return false;
		if (input.tokenScopes && !input.tokenScopes.has(scope)) return false;
		return true;
	});
}

export function availableMcpPermissions(input: {
	role: MerchantRole | null;
	requestedScopes: readonly string[];
	config: McpDeploymentConfig;
}): McpPermission[] {
	if (!input.role) return [];
	return permittedPermissions({
		candidates: MCP_PERMISSIONS,
		role: input.role,
		scopes: new Set(input.requestedScopes),
		config: input.config,
	});
}

/** Scopes advertised by the authorization server discovery metadata. */
export function mcpEnabledScopes(config: McpDeploymentConfig): string[] {
	return MCP_SUPPORTED_SCOPES.filter((scope) => scopeEnabled(scope, config));
}

/** Scopes advertised by the protected resource metadata. */
export function mcpResourceScopes(config: McpDeploymentConfig): string[] {
	return mcpEnabledScopes(config).filter((scope) => scope !== MCP_OFFLINE_SCOPE);
}

/**
 * Scopes the current member can request for this deployment: mandatory read/offline plus only
 * groups backed by the member's live role and enabled by the deployment flags.
 */
export function availableMcpScopes(input: {
	role: MerchantRole;
	config: McpDeploymentConfig;
}): string[] {
	if (!input.config.mcp) return [];
	const enabled = mcpEnabledScopes(input.config);
	if (input.config.mcp.writesEnabled !== true) return enabled;
	const permissions = availableMcpPermissions({
		role: input.role,
		requestedScopes: enabled,
		config: input.config,
	});
	const groups = new Set(permissions.map(permissionScope));
	const direct = permissions.some(isDirectExecutionPermission);
	return enabled.filter((scope) => {
		if (scope === MCP_READ_SCOPE || scope === MCP_OFFLINE_SCOPE) return true;
		if (scope === MCP_WRITE_SCOPE || scope === MCP_MANAGEMENT_SCOPE) return groups.has(scope);
		if (scope === MCP_AUTO_SCOPE) return permissions.length > 0;
		if (scope === MCP_SANDBOX_EXECUTE_SCOPE) return direct;
		return false;
	});
}

/**
 * A grant's scopes as a list. Grants written before the JSON was bound as text hold them as a JSON
 * string, because the driver encoded the bound text again; malformed storage grants nothing.
 */
export function grantScopes(stored: unknown): string[] {
	let scopes = stored;
	if (typeof stored === "string") {
		try {
			scopes = JSON.parse(stored);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === "string")) return [];
	return scopes;
}

/**
 * Stored permission selections, or null for a grant created before selections were saved. Any
 * unknown or malformed stored value fails closed instead of partially trusting valid entries.
 */
export function grantPermissions(stored: unknown): McpPermission[] | null {
	if (stored === null || stored === undefined) return null;
	let value = stored;
	if (typeof stored === "string") {
		try {
			value = JSON.parse(stored);
		} catch {
			return [];
		}
		if (value === null || value === undefined) return [];
	}
	if (!Array.isArray(value)) return [];
	const selected = new Set<McpPermission>();
	for (const item of value) {
		if (!isMcpPermission(item)) return [];
		selected.add(item);
	}
	return MCP_PERMISSIONS.filter((permission) => selected.has(permission));
}

export function isLegacyWriteGrant(grant: McpGrantPermissionState): boolean {
	return (
		grantPermissions(grant.permissions) === null &&
		grantScopes(grant.scopes).includes(MCP_WRITE_SCOPE)
	);
}

/**
 * The scopes a stored grant still carries. Grants without saved permissions predate permission
 * consent and keep reads only; valid selections retain only their groups and deployment rights.
 */
export function effectiveGrantScopes(
	grant: McpGrantPermissionState,
	config?: McpDeploymentConfig,
): string[] {
	const scopes = grantScopes(grant.scopes);
	if (!scopes.includes(MCP_READ_SCOPE)) return [];
	const permissions = grantPermissions(grant.permissions);
	if (permissions === null)
		return scopes.filter((scope) => scope === MCP_READ_SCOPE || scope === MCP_OFFLINE_SCOPE);
	const allowed = new Set<string>([MCP_READ_SCOPE, MCP_OFFLINE_SCOPE]);
	const groups = new Set(permissions.map(permissionScope));
	for (const scope of [MCP_WRITE_SCOPE, MCP_MANAGEMENT_SCOPE] as const)
		if (groups.has(scope) && (!config || scopeEnabled(scope, config))) allowed.add(scope);
	if (
		grant.sandbox_execution === true &&
		permissions.some(isDirectExecutionPermission) &&
		(!config || scopeEnabled(MCP_SANDBOX_EXECUTE_SCOPE, config))
	)
		allowed.add(MCP_SANDBOX_EXECUTE_SCOPE);
	if (
		permissions.length &&
		grant.sandbox_execution !== true &&
		(!config || scopeEnabled(MCP_AUTO_SCOPE, config))
	)
		allowed.add(MCP_AUTO_SCOPE);
	return scopes.filter((scope) => allowed.has(scope));
}

export function effectivePermissionsForGrant(
	grant: McpGrantPermissionState,
	role: MerchantRole,
	config: McpDeploymentConfig,
): McpPermission[] {
	return permittedPermissions({
		candidates: grantPermissions(grant.permissions) ?? [],
		role,
		scopes: new Set(effectiveGrantScopes(grant, config)),
		config,
	});
}

export function effectivePermissionsForToken(
	grant: McpGrantPermissionState,
	tokenScopes: readonly string[],
	role: MerchantRole,
	config: McpDeploymentConfig,
): McpPermission[] {
	return permittedPermissions({
		candidates: grantPermissions(grant.permissions) ?? [],
		role,
		scopes: new Set(effectiveGrantScopes(grant, config)),
		tokenScopes: new Set(tokenScopes),
		config,
	});
}

function effectiveSandboxExecution(
	grant: McpGrantPermissionState,
	role: MerchantRole,
	config: McpDeploymentConfig,
	tokenScopes?: readonly string[],
): boolean {
	if (grant.sandbox_execution !== true) return false;
	const mcp = config.mcp;
	if (mcp?.writesEnabled !== true || mcp.sandboxExecutionEnabled !== true) return false;
	const scopes = new Set(effectiveGrantScopes(grant, config));
	if (
		!scopes.has(MCP_READ_SCOPE) ||
		!scopes.has(MCP_WRITE_SCOPE) ||
		!scopes.has(MCP_SANDBOX_EXECUTE_SCOPE)
	)
		return false;
	const token = tokenScopes ? new Set(tokenScopes) : null;
	if (
		token &&
		(!token.has(MCP_READ_SCOPE) ||
			!token.has(MCP_WRITE_SCOPE) ||
			!token.has(MCP_SANDBOX_EXECUTE_SCOPE))
	)
		return false;
	const permissions = token
		? effectivePermissionsForToken(grant, tokenScopes ?? [], role, config)
		: effectivePermissionsForGrant(grant, role, config);
	return permissions.some(isDirectExecutionPermission);
}

export function effectiveSandboxExecutionForGrant(
	grant: McpGrantPermissionState,
	role: MerchantRole,
	config: McpDeploymentConfig,
): boolean {
	return effectiveSandboxExecution(grant, role, config);
}

export function effectiveSandboxExecutionForToken(
	grant: McpGrantPermissionState,
	tokenScopes: readonly string[],
	role: MerchantRole,
	config: McpDeploymentConfig,
): boolean {
	return effectiveSandboxExecution(grant, role, config, tokenScopes);
}

/** A space-separated OAuth `scope` value as a list, or null when it is absent. */
export function scopeList(value: unknown): string[] | null {
	return typeof value === "string" ? value.split(" ").filter(Boolean) : null;
}

/**
 * What a consent may grant: everything the client requested, or that minus any optional scope.
 * `quotum.read` stays because every tool needs it; `offline_access` stays because refreshing needs
 * it. `granted` is the final scope list; null accepts the request as made.
 */
export function consentedScopes(
	requested: readonly string[],
	granted: readonly string[] | null,
): string[] {
	if (!requested.includes(MCP_READ_SCOPE))
		throw new MerchantError("INVALID_REQUEST", "quotum.read is required.", 400);
	if (granted === null) return [...requested];
	const kept = new Set(granted);
	if (
		granted.some((scope) => !requested.includes(scope)) ||
		requested.some(
			(scope) => !(MCP_OPTIONAL_SCOPES as readonly string[]).includes(scope) && !kept.has(scope),
		)
	)
		throw new MerchantError(
			"INVALID_REQUEST",
			"Only optional scopes can be left out of a consent.",
		);
	return requested.filter((scope) => kept.has(scope));
}

function normalizePermissionSelection(values: readonly unknown[]): McpPermission[] {
	const selected = new Set<McpPermission>();
	for (const value of values) {
		if (!isMcpPermission(value))
			throw new MerchantError("INVALID_REQUEST", "Unknown MCP permission.");
		if (selected.has(value))
			throw new MerchantError("INVALID_REQUEST", "Duplicate MCP permission.");
		selected.add(value);
	}
	return MCP_PERMISSIONS.filter((permission) => selected.has(permission));
}

/** Parse the extra consent fields Better Auth strips from its request body. */
export function parseMcpConsentSelection(input: {
	permissions?: unknown;
	sandboxExecution?: unknown;
	autoExecution?: unknown;
}): McpConsentSelection {
	let permissions: McpPermission[] = [];
	if (input.permissions !== undefined) {
		if (!Array.isArray(input.permissions))
			throw new MerchantError("INVALID_REQUEST", "permissions must be an array.");
		permissions = normalizePermissionSelection(input.permissions);
	}
	if (input.sandboxExecution !== undefined && typeof input.sandboxExecution !== "boolean")
		throw new MerchantError("INVALID_REQUEST", "sandboxExecution must be a boolean.");
	if (input.autoExecution !== undefined && typeof input.autoExecution !== "boolean")
		throw new MerchantError("INVALID_REQUEST", "autoExecution must be a boolean.");
	return {
		permissions,
		sandboxExecution: input.sandboxExecution === true,
		...(input.autoExecution === true ? { autoExecution: true } : {}),
	};
}

/**
 * Resolve the consent's final scopes and saved selections. Selected permissions must match the
 * requested and retained scope groups, the live role and the deployment flags. Optional scopes
 * without an explicit selection are dropped, so an older consent body cannot keep write rights.
 */
export function resolveMcpConsentSelection(input: {
	role: MerchantRole | null;
	requestedScopes: readonly string[];
	grantedScopes: readonly string[] | null;
	selection: McpConsentSelection;
	config: McpDeploymentConfig;
}): McpConsentDecision {
	validateMcpRequestedScopes(input.requestedScopes, input.config);
	const retained = consentedScopes(input.requestedScopes, input.grantedScopes);
	if (!Array.isArray(input.selection.permissions))
		throw new MerchantError("INVALID_REQUEST", "permissions must be an array.");
	const selected = normalizePermissionSelection(input.selection.permissions);
	if (typeof input.selection.sandboxExecution !== "boolean")
		throw new MerchantError("INVALID_REQUEST", "sandboxExecution must be a boolean.");
	const sandboxExecution = input.selection.sandboxExecution;
	const mcp = input.config.mcp;
	const writesEnabled = mcp?.writesEnabled === true;
	const sandboxExecutionEnabled = writesEnabled && mcp?.sandboxExecutionEnabled === true;
	if (selected.length > 0 && !writesEnabled)
		throw new MerchantError("FORBIDDEN", "MCP writes are disabled.", 403);
	const requested = new Set(input.requestedScopes);
	const kept = new Set(retained);
	const held = new Set(input.role ? mcpPermissionsForRole(input.role) : []);
	let hasBilling = false;
	let hasManagement = false;
	for (const permission of selected) {
		const scope = permissionScope(permission);
		if (!requested.has(scope) || !kept.has(scope))
			throw new MerchantError(
				"INVALID_REQUEST",
				`Permission ${permission} requires the ${scope} scope.`,
			);
		if (!held.has(permission)) {
			if (scope === MCP_WRITE_SCOPE && (!input.role || !canProposeBillingChanges(input.role)))
				throw new MerchantError(
					"FORBIDDEN",
					"Your role cannot connect with change proposals. Connect with read-only access.",
					403,
				);
			throw new MerchantError("FORBIDDEN", "Your role cannot grant that permission.", 403);
		}
		if (scope === MCP_WRITE_SCOPE) hasBilling = true;
		else hasManagement = true;
	}
	if (sandboxExecution) {
		if (!writesEnabled) throw new MerchantError("FORBIDDEN", "MCP writes are disabled.", 403);
		if (!sandboxExecutionEnabled)
			throw new MerchantError("FORBIDDEN", "MCP sandbox execution is disabled.", 403);
		if (!requested.has(MCP_WRITE_SCOPE) || !kept.has(MCP_WRITE_SCOPE))
			throw new MerchantError(
				"INVALID_REQUEST",
				`Direct sandbox execution requires the ${MCP_WRITE_SCOPE} scope.`,
			);
		if (!requested.has(MCP_SANDBOX_EXECUTE_SCOPE) || !kept.has(MCP_SANDBOX_EXECUTE_SCOPE))
			throw new MerchantError(
				"INVALID_REQUEST",
				`Direct sandbox execution requires the ${MCP_SANDBOX_EXECUTE_SCOPE} scope.`,
			);
		if (!selected.some(isDirectExecutionPermission))
			throw new MerchantError(
				"FORBIDDEN",
				"Direct sandbox execution requires catalog.publish.sandbox or operations.write.",
				403,
			);
	}
	const auto = input.selection.autoExecution === true;
	if (
		auto &&
		(sandboxExecution ||
			!selected.length ||
			!kept.has(MCP_AUTO_SCOPE) ||
			!requested.has(MCP_AUTO_SCOPE) ||
			!mcp?.autoExecutionEnabled)
	)
		throw new MerchantError(
			"INVALID_REQUEST",
			"Auto requires separate consent, a write permission and the quotum.auto scope.",
		);
	const scopes = retained.filter((scope) => {
		if (scope === MCP_READ_SCOPE || scope === MCP_OFFLINE_SCOPE) return true;
		if (scope === MCP_WRITE_SCOPE) return hasBilling;
		if (scope === MCP_MANAGEMENT_SCOPE) return hasManagement;
		if (scope === MCP_AUTO_SCOPE) return auto;
		if (scope === MCP_SANDBOX_EXECUTE_SCOPE) return sandboxExecution;
		return false;
	});
	return { scopes, permissions: selected, sandboxExecution };
}
