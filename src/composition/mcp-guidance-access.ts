import { z } from "zod";
import { isKnownRemoteErrorCode } from "../mcp/results";
import { mcpTargetSchema } from "../mcp/target";
import type { MerchantBillingPort } from "../platform/application/billing-port";
import type { MerchantConfig } from "../platform/config";
import type { MerchantEnvironment, MerchantRole } from "../platform/contracts";
import { McpAuthorizations } from "../platform/mcp/authorization";
import type {
	McpEnvironmentContext,
	McpManagement,
	McpOrganizationContext,
} from "../platform/mcp/management";
import {
	effectiveGrantScopes,
	effectivePermissionsForToken,
	MCP_READ_SCOPE,
	type McpGrantPermissionState,
	type McpPermission,
} from "../platform/mcp/permissions";
import { capabilitiesFor, MerchantError } from "../platform/security";
import type { MerchantStore } from "../platform/store";
import { BillingApiError } from "../sdk/client";
import {
	normalizePublishedCatalogSnapshot,
	type PublishedCatalogSnapshot,
} from "./mcp-catalog-tools";

export type McpGuidanceGrant = Pick<
	Awaited<ReturnType<McpAuthorizations["byId"]>>,
	| "id"
	| "principal_id"
	| "organization_id"
	| "organizationSlug"
	| "scopes"
	| "permissions"
	| "sandbox_execution"
	| "auto_settings"
	| "member"
>;
export type McpGuidanceGrantMember = McpGuidanceGrant["member"];
export type McpGuidanceEnvironmentAccess = {
	readonly grant: McpGuidanceGrant;
	readonly member: McpGuidanceGrantMember;
	readonly scope: Awaited<ReturnType<McpAuthorizations["target"]>>["scope"];
	readonly context: Awaited<ReturnType<McpAuthorizations["target"]>>["context"];
};

/** The subset of McpAuthorizations each invocation uses to reload fresh authority. */
export interface McpGuidanceAuthorizationSource {
	byId(id: string): Promise<McpGuidanceGrant>;
	target(
		id: string,
		target: { readonly projectKey: string; readonly environment: MerchantEnvironment },
	): Promise<McpGuidanceEnvironmentAccess>;
}

/** Only the safe read/preview methods of the native management service. */
export type McpGuidanceManagement = Pick<
	McpManagement,
	| "listTeam"
	| "getProvisioning"
	| "listConnections"
	| "readiness"
	| "credentialStatus"
	| "preparePromotion"
>;

export interface McpGuidanceRuntimeOptions {
	readonly store: MerchantStore;
	readonly port: MerchantBillingPort;
	readonly management: McpGuidanceManagement;
	readonly authorizations?: McpGuidanceAuthorizationSource;
	readonly authorizationId: string;
	readonly tokenScopes: readonly string[];
}

export interface McpGuidanceRuntime {
	readonly store: MerchantStore;
	readonly port: MerchantBillingPort;
	readonly management: McpGuidanceManagement;
	readonly tokenScopes: readonly string[];
	freshOrganizationGrant(): Promise<McpGuidanceGrant>;
	freshEnvironmentAccess(target: {
		readonly projectKey: string;
		readonly environment: MerchantEnvironment;
	}): Promise<McpGuidanceEnvironmentAccess>;
	organizationContext(grant: McpGuidanceGrant): McpOrganizationContext;
	environmentContext(access: McpGuidanceEnvironmentAccess): McpEnvironmentContext;
	effectivePermissions(grant: McpGrantPermissionState, role: MerchantRole): McpPermission[];
	requireReadGrant(grant: McpGrantPermissionState): void;
	requireCatalogAuthor(role: MerchantRole): void;
	requireEffectivePermission(
		grant: McpGrantPermissionState,
		role: MerchantRole,
		permission: McpPermission,
	): void;
	readPublishedCatalog(access: McpGuidanceEnvironmentAccess): Promise<PublishedCatalogSnapshot>;
}

export const guidanceEnvironmentTargetSchema = z.strictObject({
	projectKey: mcpTargetSchema.shape.projectKey,
	environment: mcpTargetSchema.shape.environment,
});

interface SafeErrorDefinition {
	readonly status: number;
	readonly message: string;
}

const safeErrors = {
	INVALID_REQUEST: { status: 400, message: "The request is invalid." },
	FORBIDDEN: { status: 403, message: "This connection is not authorized for that action." },
	UNAUTHORIZED: { status: 401, message: "Authentication is required." },
	MCP_AUTHORIZATION_REVOKED: { status: 401, message: "Reconnect Quotum to authorize access." },
	MCP_WRITES_DISABLED: { status: 403, message: "MCP writes are disabled." },
	CONTEXT_UNAVAILABLE: { status: 404, message: "The selected environment is unavailable." },
	NOT_FOUND: { status: 404, message: "The requested resource was not found." },
	CONNECTION_NOT_FOUND: { status: 404, message: "The connection is unavailable." },
	RATE_LIMITED: { status: 429, message: "Too many requests. Try again later." },
	INVALID_PROMOTION: { status: 400, message: "Promotion must stay within the same project." },
	CATALOG_REQUIRED: { status: 409, message: "Publish a sandbox catalog first." },
	BILLING_CHANGE_PREVIEW_FAILED: { status: 409, message: "Publish a sandbox catalog first." },
	PAYMENT_SETUP_NOT_FOUND: { status: 404, message: "Payment setup session was not found." },
	BILLING_CONFIGURATION_UNAVAILABLE: { status: 503, message: "This read is unavailable." },
	INTERNAL_ERROR: { status: 503, message: "This read is unavailable." },
} as const satisfies Record<string, SafeErrorDefinition>;
export type SafeErrorCode = keyof typeof safeErrors;

function isSafeErrorCode(value: string): value is SafeErrorCode {
	return Object.hasOwn(safeErrors, value);
}

export function guidanceError(code: SafeErrorCode): BillingApiError {
	const entry = safeErrors[code];
	return new BillingApiError(entry.message, code, entry.status);
}

function errorCode(error: unknown): string | null {
	if (error instanceof BillingApiError || error instanceof MerchantError) return error.code;
	return null;
}

/**
 * Codes kept from outside the remote allowlist still map onto one safe remote error code so the
 * MCP error formatter can return the bounded diagnostic instead of a generic upstream failure.
 */
const errorAliases: Readonly<Record<string, SafeErrorCode>> = Object.freeze({
	CATALOG_REQUIRED: "BILLING_CHANGE_PREVIEW_FAILED",
	CONNECTION_NOT_FOUND: "NOT_FOUND",
	INVALID_PROMOTION: "INVALID_REQUEST",
	PAYMENT_SETUP_NOT_FOUND: "NOT_FOUND",
	INTERNAL_ERROR: "BILLING_CONFIGURATION_UNAVAILABLE",
});

function mappedGuidanceError(code: string | null): BillingApiError {
	if (code !== null) {
		const mapped = errorAliases[code] ?? code;
		if (isSafeErrorCode(mapped) && isKnownRemoteErrorCode(mapped)) return guidanceError(mapped);
	}
	return guidanceError("BILLING_CONFIGURATION_UNAVAILABLE");
}

/** Converts every failure to a bounded safe code; raw messages and causes never leave here. */
export function normalizeGuidanceError(error: unknown): BillingApiError {
	return mappedGuidanceError(errorCode(error));
}

export function guidanceRead<Input>(
	schema: z.ZodType<Input>,
	handler: (input: Input) => Promise<unknown>,
): (raw: unknown) => Promise<unknown> {
	return async (raw: unknown): Promise<unknown> => {
		const parsed = schema.safeParse(raw);
		if (!parsed.success) throw guidanceError("INVALID_REQUEST");
		try {
			return await handler(parsed.data);
		} catch (error) {
			throw normalizeGuidanceError(error);
		}
	};
}

export function hasMandatoryReadScope(input: {
	readonly grant: McpGrantPermissionState;
	readonly tokenScopes: readonly string[];
	readonly config: MerchantConfig;
}): boolean {
	return (
		input.tokenScopes.includes(MCP_READ_SCOPE) &&
		effectiveGrantScopes(input.grant, input.config).includes(MCP_READ_SCOPE)
	);
}

export function effectiveMcpPermissions(
	grant: McpGrantPermissionState,
	role: MerchantRole | null,
	tokenScopes: readonly string[],
	config: MerchantConfig,
): McpPermission[] {
	return role === null ? [] : effectivePermissionsForToken(grant, tokenScopes, role, config);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function portFailureCode(body: unknown): string | null {
	if (!isRecord(body) || !isRecord(body.error) || typeof body.error.code !== "string") return null;
	return body.error.code;
}

function portGuidanceError(body: unknown): BillingApiError {
	return mappedGuidanceError(portFailureCode(body));
}

export function createMcpGuidanceRuntime(options: McpGuidanceRuntimeOptions): McpGuidanceRuntime {
	const { store, port, management, authorizationId, tokenScopes } = options;
	const authorizations: McpGuidanceAuthorizationSource =
		options.authorizations ?? new McpAuthorizations(store);
	const effectivePermissions: McpGuidanceRuntime["effectivePermissions"] = (grant, role) =>
		effectiveMcpPermissions(grant, role, tokenScopes, store.config);
	const requireReadGrant: McpGuidanceRuntime["requireReadGrant"] = (grant) => {
		if (!hasMandatoryReadScope({ grant, tokenScopes, config: store.config }))
			throw guidanceError("FORBIDDEN");
	};
	const requireCatalogAuthor: McpGuidanceRuntime["requireCatalogAuthor"] = (role) => {
		if (!capabilitiesFor(role).includes("catalog.author")) throw guidanceError("FORBIDDEN");
	};
	const requireEffectivePermission: McpGuidanceRuntime["requireEffectivePermission"] = (
		grant,
		role,
		permission,
	) => {
		if (store.config.mcp?.writesEnabled !== true) throw guidanceError("MCP_WRITES_DISABLED");
		if (!effectivePermissions(grant, role).includes(permission)) throw guidanceError("FORBIDDEN");
	};
	const readPublishedCatalog: McpGuidanceRuntime["readPublishedCatalog"] = async (access) => {
		const result = await port.dispatch({
			operation: "catalog",
			parameters: [],
			projectInstanceId: access.context.projectInstanceId,
			actor: access.context.actor,
			query: {},
			body: undefined,
			idempotencyKey: null,
		});
		if (result.status < 200 || result.status >= 300) throw portGuidanceError(result.body);
		const body = result.body;
		if (!isRecord(body) || body.success !== true || !isRecord(body.data))
			throw guidanceError("BILLING_CONFIGURATION_UNAVAILABLE");
		const snapshot = normalizePublishedCatalogSnapshot(body.data);
		if (snapshot === null) throw guidanceError("BILLING_CONFIGURATION_UNAVAILABLE");
		return snapshot;
	};
	return {
		store,
		port,
		management,
		tokenScopes,
		async freshOrganizationGrant() {
			const grant = await authorizations.byId(authorizationId);
			requireReadGrant(grant);
			return grant;
		},
		async freshEnvironmentAccess(target) {
			const access = await authorizations.target(authorizationId, target);
			requireReadGrant(access.grant);
			return access;
		},
		organizationContext(grant) {
			return {
				target: "organization",
				principalId: grant.principal_id,
				organizationSlug: grant.organizationSlug,
			};
		},
		environmentContext(access) {
			return {
				target: "environment",
				principalId: access.grant.principal_id,
				organizationSlug: access.scope.organizationSlug,
				scope: access.scope,
				projectInstanceId: access.context.projectInstanceId,
			};
		},
		effectivePermissions,
		requireReadGrant,
		requireCatalogAuthor,
		requireEffectivePermission,
		readPublishedCatalog,
	};
}
