import { z } from "zod";
import { mcpTargetSchema } from "../mcp/target";
import type { MerchantConfig } from "../platform/config";
import type { MerchantEnvironment, MerchantRole } from "../platform/contracts";
import {
	MCP_MANAGEMENT_SCOPE,
	MCP_READ_SCOPE,
	MCP_WRITE_SCOPE,
	type McpGrantPermissionState,
	type McpPermission,
} from "../platform/mcp/permissions";
import {
	effectiveMcpPermissions,
	guidanceError,
	guidanceRead,
	hasMandatoryReadScope,
	type McpGuidanceGrant,
	type McpGuidanceRuntime,
} from "./mcp-guidance-access";

export const MCP_BROWSER_HANDOFF_IDS = Object.freeze([
	"account.sign_in",
	"account.organization",
	"account.mcp_connections",
	"team.manage",
	"integrations.setup",
	"projection.setup",
	"webhooks.manage",
	"credentials.manage",
	"provisioning.credential",
	"payment_setup.open",
] as const);

export type McpBrowserHandoffId = (typeof MCP_BROWSER_HANDOFF_IDS)[number];
export type McpBrowserHandoffTarget = "public" | "organization" | "environment" | "provisioning";
export type McpBrowserHandoffScope =
	| typeof MCP_READ_SCOPE
	| typeof MCP_MANAGEMENT_SCOPE
	| typeof MCP_WRITE_SCOPE;
export type McpBrowserHandoffPermission =
	| McpPermission
	| Readonly<Record<MerchantEnvironment, McpPermission>>;

export interface McpBrowserHandoffDefinition {
	readonly id: McpBrowserHandoffId;
	readonly title: string;
	readonly description: string;
	readonly target: McpBrowserHandoffTarget;
	/** MCP permission ID required by the browser action; null for reads/account management. */
	readonly permission: McpBrowserHandoffPermission | null;
	/** MCP scope that must be requested and granted for the action. */
	readonly scope: McpBrowserHandoffScope;
	readonly routeTemplate: string;
	readonly humanSteps: readonly string[];
	readonly resumeWith: readonly string[];
}

function defineHandoff(
	definition: Omit<McpBrowserHandoffDefinition, "humanSteps" | "resumeWith"> & {
		readonly humanSteps: readonly string[];
		readonly resumeWith: readonly string[];
	},
): McpBrowserHandoffDefinition {
	return Object.freeze({
		...definition,
		humanSteps: Object.freeze([...definition.humanSteps]),
		resumeWith: Object.freeze([...definition.resumeWith]),
	});
}

const integrationPermissions = {
	sandbox: "integrations.sandbox",
	production: "integrations.production",
} as const satisfies Record<MerchantEnvironment, McpPermission>;
const webhookPermissions = {
	sandbox: "webhooks.sandbox",
	production: "webhooks.production",
} as const satisfies Record<MerchantEnvironment, McpPermission>;
const credentialPermissions = {
	sandbox: "credentials.sandbox",
	production: "credentials.production",
} as const satisfies Record<MerchantEnvironment, McpPermission>;

/**
 * Static handoff registry for later discovery integration and the browser-link tool. Every entry
 * names an existing merchant-console route and the exact permission/scope requirement enforced
 * by the tool.
 */
export const MCP_BROWSER_HANDOFFS: Readonly<
	Record<McpBrowserHandoffId, McpBrowserHandoffDefinition>
> = Object.freeze({
	"account.sign_in": defineHandoff({
		id: "account.sign_in",
		title: "Sign in to Quotum",
		description:
			"Open Quotum's browser sign-in page to authenticate or re-authenticate the connected merchant account.",
		target: "public",
		permission: null,
		scope: MCP_READ_SCOPE,
		routeTemplate: "/sign-in",
		humanSteps: [
			"Open the link in a browser.",
			"Sign in with your verified Quotum account and complete any required second factor.",
			"Return to the MCP client without pasting passwords, codes, or tokens into the conversation.",
		],
		resumeWith: ["get_organization", "list_projects", "list_team"],
	}),
	"account.organization": defineHandoff({
		id: "account.organization",
		title: "Open organization account overview",
		description:
			"Open the authorized organization's account overview in the browser for account settings and organization context.",
		target: "organization",
		permission: null,
		scope: MCP_READ_SCOPE,
		routeTemplate: "/organization?organization={organizationSlug}",
		humanSteps: [
			"Open the link in a browser and sign in if prompted.",
			"View or adjust your organization account context in the browser.",
			"Return to MCP and verify current state with a read tool.",
		],
		resumeWith: ["get_organization", "list_projects", "list_team"],
	}),
	"account.mcp_connections": defineHandoff({
		id: "account.mcp_connections",
		title: "Manage MCP connections",
		description:
			"Open MCP connection management for your own organization in the browser to review or revoke connected apps.",
		target: "organization",
		permission: null,
		scope: MCP_READ_SCOPE,
		routeTemplate: "/mcp?organization={organizationSlug}",
		humanSteps: [
			"Open the link in a browser and sign in if prompted.",
			"Review connected apps and revoke only connections you intend to disconnect.",
			"If you revoke this connection, reconnect from your coding client and authorize again.",
		],
		resumeWith: ["get_organization", "list_projects"],
	}),
	"team.manage": defineHandoff({
		id: "team.manage",
		title: "Manage team and roles",
		description:
			"Open the organization's Team page in the browser to invite members or change roles and status.",
		target: "organization",
		permission: "team.manage",
		scope: MCP_MANAGEMENT_SCOPE,
		routeTemplate: "/team?organization={organizationSlug}",
		humanSteps: [
			"Open the link in a browser and sign in if prompted.",
			"Invite members or update roles/status for this organization using the browser controls.",
			"Complete any required confirmation or step-up in the browser.",
		],
		resumeWith: ["list_team", "get_organization"],
	}),
	"integrations.setup": defineHandoff({
		id: "integrations.setup",
		title: "Configure provider integration or Stripe OAuth",
		description:
			"Open the environment's Integrations page in a secure browser to draft, validate, and commit a provider connection, including Stripe OAuth and provider secret entry.",
		target: "environment",
		permission: integrationPermissions,
		scope: MCP_MANAGEMENT_SCOPE,
		routeTemplate: "/orgs/{organizationSlug}/projects/{projectKey}/{environment}/integrations",
		humanSteps: [
			"Open the link in a browser and sign in if prompted.",
			"Choose a provider, enter provider credentials only in the browser, or use Authorize with Stripe and finish Stripe's OAuth callback in the browser.",
			"Validate and commit the connection in the browser. Never paste provider credentials or OAuth codes into MCP.",
		],
		resumeWith: ["list_connections", "get_environment_readiness"],
	}),
	"projection.setup": defineHandoff({
		id: "projection.setup",
		title: "Configure projection receiver",
		description:
			"Open the environment's API credentials screen in a secure browser to configure, validate, and commit the projection receiver and its secret.",
		target: "environment",
		permission: integrationPermissions,
		scope: MCP_MANAGEMENT_SCOPE,
		routeTemplate: "/orgs/{organizationSlug}/projects/{projectKey}/{environment}/credentials",
		humanSteps: [
			"Open the link in a browser and sign in if prompted.",
			"Configure the projection receiver card, install the one-time projection signing value at your receiver, and never paste it or the receiver URL into MCP.",
			"Verify and commit the projection connection in the browser.",
		],
		resumeWith: ["list_connections", "get_environment_readiness"],
	}),
	"webhooks.manage": defineHandoff({
		id: "webhooks.manage",
		title: "Manage webhook endpoints",
		description:
			"Open the environment's API credentials screen in a secure browser to manage webhook endpoints and rotate signing secrets.",
		target: "environment",
		permission: webhookPermissions,
		scope: MCP_MANAGEMENT_SCOPE,
		routeTemplate: "/orgs/{organizationSlug}/projects/{projectKey}/{environment}/credentials",
		humanSteps: [
			"Open the link in a browser and sign in if prompted.",
			"Create, edit, disable, or rotate webhook endpoints in the browser.",
			"Copy signing secrets only in the browser. Never paste them into MCP.",
		],
		resumeWith: ["list_connections", "get_environment_readiness"],
	}),
	"credentials.manage": defineHandoff({
		id: "credentials.manage",
		title: "Manage API credentials",
		description:
			"Open the environment's API credentials screen in a secure browser to issue, rotate, or revoke API keys.",
		target: "environment",
		permission: credentialPermissions,
		scope: MCP_MANAGEMENT_SCOPE,
		routeTemplate: "/orgs/{organizationSlug}/projects/{projectKey}/{environment}/credentials",
		humanSteps: [
			"Open the link in a browser and sign in if prompted.",
			"Issue, rotate, or revoke the full or read-only API key in the browser. A new key is shown once there.",
			"Store the credential in your backend secret store and never paste it into MCP.",
		],
		resumeWith: ["get_credential_status", "get_environment_readiness"],
	}),
	"provisioning.credential": defineHandoff({
		id: "provisioning.credential",
		title: "Receive or rotate initial provisioning credential",
		description:
			"Open the validated provisioning operation or the sandbox credentials screen in a secure browser to receive the initial credential once or rotate it.",
		target: "provisioning",
		permission: "credentials.sandbox",
		scope: MCP_MANAGEMENT_SCOPE,
		routeTemplate: "/onboarding/ready?operation={operationId}",
		humanSteps: [
			"Open the link in a browser and sign in if prompted.",
			"Resume provisioning if needed, receive the sandbox API key once, or rotate it from the sandbox credentials screen.",
			"Store the credential securely. Never paste a credential or rotation result into MCP.",
		],
		resumeWith: [
			"get_provisioning_operation",
			"get_credential_status",
			"get_environment_readiness",
		],
	}),
	"payment_setup.open": defineHandoff({
		id: "payment_setup.open",
		title: "Open payment setup operations",
		description:
			"Open the environment's operations screen in the browser to use an existing private payment-setup session/hosted link without passing hosted URLs through MCP.",
		target: "environment",
		permission: "operations.write",
		scope: MCP_WRITE_SCOPE,
		routeTemplate: "/orgs/{organizationSlug}/projects/{projectKey}/{environment}/operations",
		humanSteps: [
			"Open the link in a browser and sign in if prompted.",
			"Use the existing private payment-setup session or hosted link from the browser. Hosted URLs and session values are never accepted or returned by MCP.",
			"Complete any payment-method setup and confirmations only in the browser.",
		],
		resumeWith: ["get_environment_readiness", "list_connections"],
	}),
});

export const MCP_BROWSER_HANDOFF_DEFINITIONS: readonly McpBrowserHandoffDefinition[] =
	Object.freeze(MCP_BROWSER_HANDOFF_IDS.map((id) => MCP_BROWSER_HANDOFFS[id]));

const allEnvironments: readonly MerchantEnvironment[] = ["sandbox", "production"];

function handoffPermissionFor(
	definition: McpBrowserHandoffDefinition,
	environment: MerchantEnvironment | undefined,
): McpPermission | null {
	if (definition.permission === null) return null;
	if (typeof definition.permission === "string") return definition.permission;
	if (environment === undefined) return null;
	return definition.permission[environment];
}

export interface McpBrowserHandoffAvailabilityInput {
	readonly grant: McpGrantPermissionState;
	readonly role: MerchantRole | null;
	readonly tokenScopes: readonly string[];
	readonly config: MerchantConfig;
	/** When supplied, environment handoffs are limited to this environment. */
	readonly environment?: MerchantEnvironment;
}

export interface McpBrowserHandoffAvailability {
	readonly definitions: readonly McpBrowserHandoffDefinition[];
	readonly actionIds: readonly McpBrowserHandoffId[];
	readonly environments: readonly MerchantEnvironment[];
	readonly inputSchema: z.ZodType;
}

function browserInputShape(input: {
	readonly actionIds: readonly McpBrowserHandoffId[];
	readonly environments: readonly MerchantEnvironment[];
	readonly hasEnvironmentTargets: boolean;
	readonly hasProvisioningTarget: boolean;
}): z.ZodRawShape {
	const shape: Record<string, z.ZodType> = {};
	if (input.actionIds.length > 0) {
		const actions = input.actionIds as [McpBrowserHandoffId, ...McpBrowserHandoffId[]];
		shape.action = z.enum(actions);
	}
	if (input.hasEnvironmentTargets) {
		const environments = input.environments as [MerchantEnvironment, ...MerchantEnvironment[]];
		shape.projectKey = mcpTargetSchema.shape.projectKey.optional();
		shape.environment = z.enum(environments).optional();
	}
	if (input.hasProvisioningTarget) shape.operationId = z.uuid().optional();
	return shape;
}

/**
 * Returns only the handoff definitions and root input schema available for this token, role,
 * grant, deployment and optionally one environment. Tool schemas never advertise unconsented
 * actions or environments.
 */
export function availableMcpBrowserHandoffs(
	input: McpBrowserHandoffAvailabilityInput,
): McpBrowserHandoffAvailability {
	const readable =
		input.role !== null &&
		hasMandatoryReadScope({
			grant: input.grant,
			tokenScopes: input.tokenScopes,
			config: input.config,
		});
	const permissions = new Set(
		readable && input.role !== null
			? effectiveMcpPermissions(input.grant, input.role, input.tokenScopes, input.config)
			: [],
	);
	const candidateEnvironments =
		input.environment === undefined ? allEnvironments : [input.environment];
	const definitions = readable
		? MCP_BROWSER_HANDOFF_DEFINITIONS.filter((definition) => {
				if (definition.permission === null) return true;
				if (definition.target === "environment") {
					return candidateEnvironments.some((environment) => {
						const permission = handoffPermissionFor(definition, environment);
						return permission !== null && permissions.has(permission);
					});
				}
				return typeof definition.permission === "string" && permissions.has(definition.permission);
			})
		: [];
	const environmentDefinitions = definitions.filter(
		(definition) => definition.target === "environment",
	);
	const environments: readonly MerchantEnvironment[] =
		input.environment !== undefined
			? environmentDefinitions.length > 0
				? [input.environment]
				: []
			: allEnvironments.filter((environment) =>
					environmentDefinitions.some((definition) => {
						const permission = handoffPermissionFor(definition, environment);
						return permission !== null && permissions.has(permission);
					}),
				);
	const actionIds = definitions.map((definition) => definition.id);
	return {
		definitions: Object.freeze([...definitions]),
		actionIds: Object.freeze(actionIds),
		environments: Object.freeze([...environments]),
		inputSchema: z.strictObject(
			browserInputShape({
				actionIds,
				environments,
				hasEnvironmentTargets: environmentDefinitions.length > 0,
				hasProvisioningTarget: definitions.some(
					(definition) => definition.id === "provisioning.credential",
				),
			}),
		),
	};
}

const actionLiteralSchema = <Action extends McpBrowserHandoffId>(action: Action) =>
	z.strictObject({ action: z.literal(action) });
const environmentActionSchema = <
	Action extends
		| "integrations.setup"
		| "projection.setup"
		| "webhooks.manage"
		| "credentials.manage"
		| "payment_setup.open",
>(
	action: Action,
) =>
	z.strictObject({
		action: z.literal(action),
		...mcpTargetSchema.shape,
	});

export const browserHandoffActionSchemas = {
	"account.sign_in": actionLiteralSchema("account.sign_in"),
	"account.organization": actionLiteralSchema("account.organization"),
	"account.mcp_connections": actionLiteralSchema("account.mcp_connections"),
	"team.manage": actionLiteralSchema("team.manage"),
	"integrations.setup": environmentActionSchema("integrations.setup"),
	"projection.setup": environmentActionSchema("projection.setup"),
	"webhooks.manage": environmentActionSchema("webhooks.manage"),
	"credentials.manage": environmentActionSchema("credentials.manage"),
	"provisioning.credential": z.strictObject({
		action: z.literal("provisioning.credential"),
		operationId: z.uuid(),
	}),
	"payment_setup.open": environmentActionSchema("payment_setup.open"),
} satisfies Record<McpBrowserHandoffId, z.ZodObject>;
export type McpBrowserLinkInput = z.output<
	(typeof browserHandoffActionSchemas)[McpBrowserHandoffId]
>;

const allowedConsolePaths = [
	/^\/sign-in$/u,
	/^\/organization$/u,
	/^\/mcp$/u,
	/^\/team$/u,
	/^\/onboarding\/(?:provisioning|ready)$/u,
	/^\/orgs\/[a-z0-9][a-z0-9-]*\/projects\/[a-z0-9][a-z0-9_-]*\/(?:sandbox|production)\/(?:integrations|credentials|operations)$/u,
] as const;
const queryOrganizationPattern = /^[a-z0-9][a-z0-9_-]*$/u;
const queryOperationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function absoluteConsoleLink(origin: string, path: string): string {
	if (!path.startsWith("/") || path.startsWith("//")) throw guidanceError("INVALID_REQUEST");
	const base = new URL(origin);
	const url = new URL(path, origin);
	if (
		base.origin !== origin ||
		url.origin !== base.origin ||
		url.username !== "" ||
		url.password !== "" ||
		url.pathname.includes("%") ||
		!allowedConsolePaths.some((pattern) => pattern.test(url.pathname))
	)
		throw guidanceError("INVALID_REQUEST");
	const keys = [...url.searchParams.keys()];
	if (url.pathname === "/organization" || url.pathname === "/mcp" || url.pathname === "/team") {
		const organization = url.searchParams.get("organization");
		if (
			keys.length !== 1 ||
			keys[0] !== "organization" ||
			organization === null ||
			!queryOrganizationPattern.test(organization)
		)
			throw guidanceError("INVALID_REQUEST");
	} else if (url.pathname === "/onboarding/provisioning" || url.pathname === "/onboarding/ready") {
		const operation = url.searchParams.get("operation");
		if (
			keys.length !== 1 ||
			keys[0] !== "operation" ||
			operation === null ||
			!queryOperationPattern.test(operation)
		)
			throw guidanceError("INVALID_REQUEST");
	} else if (url.search.length > 0) {
		throw guidanceError("INVALID_REQUEST");
	}
	return url.toString();
}

function parseAction<Schema extends z.ZodType>(schema: Schema, raw: unknown): z.output<Schema> {
	const parsed = schema.safeParse(raw);
	if (!parsed.success) throw guidanceError("INVALID_REQUEST");
	return parsed.data;
}

function buildHandoff(input: {
	readonly origin: string;
	readonly definition: McpBrowserHandoffDefinition;
	readonly grant: McpGuidanceGrant;
	readonly permission: McpPermission | null;
	readonly path: string;
	readonly target?: {
		readonly projectKey: string;
		readonly environment?: MerchantEnvironment;
	};
	readonly operationId?: string;
}): unknown {
	const { definition, grant } = input;
	return {
		handoff: {
			id: definition.id,
			title: definition.title,
			description: definition.description,
			target: definition.target,
			completed: false,
			browserActionRequired: true,
			organizationSlug: grant.organizationSlug,
			role: grant.member.role,
			requirements: {
				permission: input.permission,
				scope: definition.scope,
			},
			...(input.target === undefined ? {} : { projectKey: input.target.projectKey }),
			...(input.target?.environment === undefined ? {} : { environment: input.target.environment }),
			...(input.operationId === undefined ? {} : { operationId: input.operationId }),
			link: absoluteConsoleLink(input.origin, input.path),
			humanSteps: [...definition.humanSteps],
			resumeWith: [...definition.resumeWith],
		},
		nextSteps: [
			"Open the link in a browser and complete the human steps there. This tool did not perform them.",
			...definition.resumeWith.map(
				(tool) =>
					`After the browser work finishes, call ${tool} from MCP to verify the current state.`,
			),
		],
		note: "Browser handoff only. No change was applied, no code, secret or hosted URL is accepted or returned, and secrets must be entered only in the browser.",
	};
}

/**
 * Builds the invocation reader for one registered schema. The schema is fixed at registration,
 * while every call reloads fresh authority and enforces current permissions/target availability.
 */
export function createMcpBrowserHandoffReader(
	runtime: McpGuidanceRuntime,
	availability: McpBrowserHandoffAvailability,
): (raw: unknown) => Promise<unknown> {
	return guidanceRead(availability.inputSchema, async (parsed) => {
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
			throw guidanceError("INVALID_REQUEST");
		const action = (parsed as Record<string, unknown>).action;
		if (typeof action !== "string") throw guidanceError("INVALID_REQUEST");
		if (!(MCP_BROWSER_HANDOFF_IDS as readonly string[]).includes(action))
			throw guidanceError("INVALID_REQUEST");
		const actionId = action as McpBrowserHandoffId;
		if (!availability.actionIds.includes(actionId)) throw guidanceError("FORBIDDEN");
		switch (actionId) {
			case "account.sign_in":
			case "account.organization":
			case "account.mcp_connections": {
				parseAction(browserHandoffActionSchemas[actionId], parsed);
				const grant = await runtime.freshOrganizationGrant();
				const definition = MCP_BROWSER_HANDOFFS[actionId];
				const path =
					actionId === "account.sign_in"
						? "/sign-in"
						: actionId === "account.organization"
							? `/organization?organization=${encodeURIComponent(grant.organizationSlug)}`
							: `/mcp?organization=${encodeURIComponent(grant.organizationSlug)}`;
				return buildHandoff({
					origin: runtime.store.config.origin,
					definition,
					grant,
					permission: null,
					path,
				});
			}
			case "team.manage": {
				parseAction(browserHandoffActionSchemas["team.manage"], parsed);
				const grant = await runtime.freshOrganizationGrant();
				const definition = MCP_BROWSER_HANDOFFS["team.manage"];
				runtime.requireEffectivePermission(grant, grant.member.role, "team.manage");
				return buildHandoff({
					origin: runtime.store.config.origin,
					definition,
					grant,
					permission: "team.manage",
					path: `/team?organization=${encodeURIComponent(grant.organizationSlug)}`,
				});
			}
			case "integrations.setup":
			case "projection.setup":
			case "webhooks.manage":
			case "credentials.manage":
			case "payment_setup.open": {
				const input = parseAction(browserHandoffActionSchemas[actionId], parsed);
				const access = await runtime.freshEnvironmentAccess({
					projectKey: input.projectKey,
					environment: input.environment,
				});
				const definition = MCP_BROWSER_HANDOFFS[input.action];
				const permission = handoffPermissionFor(definition, input.environment);
				if (permission === null) throw guidanceError("INVALID_REQUEST");
				runtime.requireEffectivePermission(access.grant, access.member.role, permission);
				const page =
					input.action === "integrations.setup"
						? "integrations"
						: input.action === "payment_setup.open"
							? "operations"
							: "credentials";
				const path = `/orgs/${encodeURIComponent(access.scope.organizationSlug)}/projects/${encodeURIComponent(access.scope.projectKey)}/${access.scope.environment}/${page}`;
				return buildHandoff({
					origin: runtime.store.config.origin,
					definition,
					grant: access.grant,
					permission,
					path,
					target: {
						projectKey: access.scope.projectKey,
						environment: access.scope.environment,
					},
				});
			}
			case "provisioning.credential": {
				const input = parseAction(browserHandoffActionSchemas["provisioning.credential"], parsed);
				const grant = await runtime.freshOrganizationGrant();
				runtime.requireEffectivePermission(grant, grant.member.role, "credentials.sandbox");
				const operation = await runtime.management.getProvisioning(
					runtime.organizationContext(grant),
					input.operationId,
				);
				if (operation.organizationSlug !== grant.organizationSlug) throw guidanceError("NOT_FOUND");
				const projectKey = mcpTargetSchema.shape.projectKey.safeParse(operation.projectKey);
				if (!projectKey.success) throw guidanceError("BILLING_CONFIGURATION_UNAVAILABLE");
				const definition = MCP_BROWSER_HANDOFFS["provisioning.credential"];
				if (operation.status !== "succeeded") {
					return buildHandoff({
						origin: runtime.store.config.origin,
						definition,
						grant,
						permission: "credentials.sandbox",
						path: `/onboarding/provisioning?operation=${encodeURIComponent(operation.id)}`,
						target: { projectKey: operation.projectKey },
						operationId: operation.id,
					});
				}
				const sandbox = await runtime.freshEnvironmentAccess({
					projectKey: operation.projectKey,
					environment: "sandbox",
				});
				const path =
					operation.credentialDelivery === "available"
						? `/onboarding/ready?operation=${encodeURIComponent(operation.id)}`
						: `/orgs/${encodeURIComponent(sandbox.scope.organizationSlug)}/projects/${encodeURIComponent(sandbox.scope.projectKey)}/sandbox/credentials`;
				return buildHandoff({
					origin: runtime.store.config.origin,
					definition,
					grant,
					permission: "credentials.sandbox",
					path,
					target: { projectKey: operation.projectKey, environment: "sandbox" },
					operationId: operation.id,
				});
			}
		}
	});
}
