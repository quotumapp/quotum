import {
	createMcpGuidanceToolSet,
	type McpGuidanceApprovalGuidance,
	type McpGuidanceToolDescriptor,
	type McpGuidanceTools,
} from "../mcp/guidance-tools";
import { MCP_READ_SCOPE } from "../platform/mcp/permissions";
import { capabilitiesFor } from "../platform/security";
import {
	createMcpGuidanceRuntime,
	guidanceRead,
	hasMandatoryReadScope,
	type McpGuidanceGrant,
	type McpGuidanceRuntimeOptions,
} from "./mcp-guidance-access";
import {
	compareCatalogInputSchema,
	createCatalogGuidanceHandlers,
	promotionInputSchema,
	validateCatalogInputSchema,
} from "./mcp-guidance-catalog";
import {
	availableMcpBrowserHandoffs,
	createMcpBrowserHandoffReader,
} from "./mcp-guidance-handoffs";
import {
	createGuidanceReadHandlers,
	environmentInputSchema,
	organizationInputSchema,
	provisioningInputSchema,
} from "./mcp-guidance-reads";

export type {
	McpGuidanceAuthorizationSource,
	McpGuidanceEnvironmentAccess,
	McpGuidanceGrant,
	McpGuidanceGrantMember,
	McpGuidanceManagement,
	McpGuidanceRuntimeOptions,
} from "./mcp-guidance-access";
export {
	availableMcpBrowserHandoffs,
	browserHandoffActionSchemas,
	MCP_BROWSER_HANDOFF_DEFINITIONS,
	MCP_BROWSER_HANDOFF_IDS,
	MCP_BROWSER_HANDOFFS,
	type McpBrowserHandoffAvailability,
	type McpBrowserHandoffAvailabilityInput,
	type McpBrowserHandoffDefinition,
	type McpBrowserHandoffId,
	type McpBrowserHandoffPermission,
	type McpBrowserHandoffScope,
	type McpBrowserHandoffTarget,
	type McpBrowserLinkInput,
} from "./mcp-guidance-handoffs";

export interface CreateMcpGuidanceToolsOptions extends McpGuidanceRuntimeOptions {
	/**
	 * Fresh validated grant from remote auth. Required for role/consent-filtered catalog-authoring
	 * and browser handoff tool schemas; every invocation still reloads the live grant and member.
	 */
	readonly grant?: McpGuidanceGrant;
}

const readApproval: McpGuidanceApprovalGuidance = Object.freeze({
	browserApprovalRequired: false,
	summary: "Read-only remote guidance. It changes no billing state and creates no proposals.",
});

const validateApproval: McpGuidanceApprovalGuidance = Object.freeze({
	browserApprovalRequired: false,
	summary:
		"Local read-only catalog validation. This tool needs no approval and creates no draft, proposal or publication. Publication approval belongs to a separate prepared catalog.publish change. Production always needs browser confirmation and step-up. Sandbox publication needs browser approval unless the prepared proposal explicitly reports directEligible: true.",
});

const compareApproval: McpGuidanceApprovalGuidance = Object.freeze({
	browserApprovalRequired: false,
	summary:
		"Paired read-only comparison of the same project's sandbox and production published catalogs. It writes no catalog state and prepares no proposal.",
});

const promotionApproval: McpGuidanceApprovalGuidance = Object.freeze({
	browserApprovalRequired: true,
	requiredPermission: "catalog.publish.production",
	requiredCapability: "catalog.publish.production",
	summary:
		"Non-binding promotion preview only. Nothing is published or prepared. Remap provider bindings in the browser, then prepare a catalog.publish change for production. Production publication always requires catalog.publish.production plus browser confirmation and step-up.",
});

const browserLinkApproval: McpGuidanceApprovalGuidance = Object.freeze({
	browserApprovalRequired: true,
	summary:
		"Browser handoff only. Any change is performed and confirmed by the connected user in the browser, never by this tool.",
});

/**
 * Builds the fixed remote guidance tools. Every call reloads the fresh grant/member through
 * McpAuthorizations byId/target, enforces the mandatory read scope plus role/capability and
 * effective token-scoped permissions, and uses only read-only management and catalog operations.
 */
export function createMcpGuidanceTools(options: CreateMcpGuidanceToolsOptions): McpGuidanceTools {
	const { store, tokenScopes } = options;
	const initialGrant = options.grant;
	if (
		!tokenScopes.includes(MCP_READ_SCOPE) ||
		(initialGrant !== undefined &&
			!hasMandatoryReadScope({ grant: initialGrant, tokenScopes, config: store.config }))
	)
		return createMcpGuidanceToolSet([]);

	const runtime = createMcpGuidanceRuntime(options);
	const reads = createGuidanceReadHandlers(runtime);
	const catalog = createCatalogGuidanceHandlers(runtime);
	const canCatalogAuthor =
		initialGrant !== undefined &&
		capabilitiesFor(initialGrant.member.role).includes("catalog.author");
	const handoffAvailability =
		initialGrant === undefined
			? undefined
			: availableMcpBrowserHandoffs({
					grant: initialGrant,
					role: initialGrant.member.role,
					tokenScopes,
					config: store.config,
				});
	const allowedHandoffTitles =
		handoffAvailability === undefined
			? ""
			: handoffAvailability.definitions.map((definition) => definition.title).join(", ");

	const descriptors: McpGuidanceToolDescriptor[] = [
		{
			name: "get_organization",
			title: "Authorized organization summary",
			description:
				"Summarizes the authorized organization only: current role, scoped MCP permissions, limits, project/member/invitation counts and available project environments. Takes no organization argument.",
			inputSchema: organizationInputSchema,
			operation: "organization.get",
			approval: readApproval,
			read: guidanceRead(organizationInputSchema, reads.getOrganization),
		},
		{
			name: "get_environment_readiness",
			title: "Environment readiness findings",
			description:
				"Reports informational setup findings for one explicit projectKey and environment, with connections and catalog revision identifiers. Findings do not gate access or credential issuance.",
			inputSchema: environmentInputSchema,
			operation: "environment.readiness",
			approval: readApproval,
			read: guidanceRead(environmentInputSchema, reads.getEnvironmentReadiness),
		},
		{
			name: "list_connections",
			title: "Environment connections",
			description:
				"Lists connections, revisions, active versions and open draft metadata for one explicit projectKey and environment. Settings and secrets are never returned.",
			inputSchema: environmentInputSchema,
			operation: "environment.connections.list",
			approval: readApproval,
			read: guidanceRead(environmentInputSchema, reads.listConnections),
		},
		{
			name: "get_credential_status",
			title: "Credential status",
			description:
				"Reports whether each environment API credential kind is live and when it was issued for one explicit projectKey and environment. Never returns key material.",
			inputSchema: environmentInputSchema,
			operation: "environment.credentials.status",
			approval: readApproval,
			read: guidanceRead(environmentInputSchema, reads.getCredentialStatus),
		},
		{
			name: "list_team",
			title: "Organization team",
			description:
				"Lists the authorized organization's members, invitations, roles, capabilities and console idleTimeoutMinutes setting with native role-based email masking. Takes no organization argument and returns no session identifiers or per-person session state.",
			inputSchema: organizationInputSchema,
			operation: "organization.team.list",
			approval: readApproval,
			read: guidanceRead(organizationInputSchema, reads.listTeam),
		},
		{
			name: "get_provisioning_operation",
			title: "Provisioning operation",
			description:
				"Reads one provisioning operation by id only when it belongs to the authorized organization. Reports status, steps, retryability and credential delivery state, never credential values.",
			inputSchema: provisioningInputSchema,
			operation: "organization.provisioning.get",
			approval: readApproval,
			read: guidanceRead(provisioningInputSchema, reads.getProvisioningOperation),
		},
		...(canCatalogAuthor
			? [
					{
						name: "validate_catalog",
						title: "Validate a catalog intent",
						description:
							"Validates a catalog intent read-only against previewSchema, checkNewCatalogIntent and the authorized target's current published revision. Creates no draft, proposal or publication. Publication approval policy is separate and authoritative for the target environment and live permissions. Requires catalog.author.",
						inputSchema: validateCatalogInputSchema,
						operation: "catalog.validate",
						approval: validateApproval,
						read: guidanceRead(validateCatalogInputSchema, catalog.validateCatalog),
					} satisfies McpGuidanceToolDescriptor,
				]
			: []),
		{
			name: "compare_catalogs",
			title: "Compare sandbox and production catalogs",
			description:
				"Paired read of the same project's sandbox and production authoritative published catalogs. Reports both revision identifiers, added/removed/changed keys per kind, default-plan and retirement differences, and provider-binding changes within bounded lists. It takes projectKey only and reads both environments explicitly.",
			inputSchema: compareCatalogInputSchema,
			operation: "catalog.compare",
			approval: compareApproval,
			read: guidanceRead(compareCatalogInputSchema, catalog.compareCatalogs),
		},
		...(canCatalogAuthor
			? [
					{
						name: "prepare_catalog_promotion",
						title: "Prepare non-binding production promotion preview",
						description:
							"Returns a non-binding promotion preview from the authorized project's sandbox catalog to production, removes sandbox provider bindings, and reports the current target revision usable for catalog.publish. Requires catalog.author and never publishes or prepares a change.",
						inputSchema: promotionInputSchema,
						operation: "catalog.prepare-promotion",
						approval: promotionApproval,
						read: guidanceRead(promotionInputSchema, catalog.prepareCatalogPromotion),
					} satisfies McpGuidanceToolDescriptor,
				]
			: []),
		...(handoffAvailability === undefined || handoffAvailability.definitions.length === 0
			? []
			: [
					{
						name: "get_quotum_browser_link",
						title: "Get a secure browser handoff link",
						description: `Returns one allowlisted Quotum console link, required permission/scope metadata, human steps and resume guidance for browser-only work allowed for this connection: ${allowedHandoffTitles}. It never accepts redirect URLs, codes, secrets or callbacks and never claims the browser action was completed.`,
						inputSchema: handoffAvailability.inputSchema,
						operation: "browser.handoff",
						approval: browserLinkApproval,
						read: createMcpBrowserHandoffReader(runtime, handoffAvailability),
					} satisfies McpGuidanceToolDescriptor,
				]),
	];

	return createMcpGuidanceToolSet(descriptors);
}
