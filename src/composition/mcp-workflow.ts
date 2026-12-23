import { z } from "zod";
import type { McpReadToolDescriptor } from "../mcp/read-inventory";
import { maxResultBytes } from "../mcp/results";
import type { McpTarget } from "../mcp/target";
import type { McpWorkflowToolDescriptor, McpWorkflowTools } from "../mcp/workflow-tools";
import type { MerchantConfig } from "../platform/config";
import type { MerchantEnvironment, MerchantRole } from "../platform/contracts";
import { MCP_SANDBOX_EXECUTE_SCOPE, MCP_WRITE_SCOPE } from "../platform/mcp/permissions";
import type { MerchantStore } from "../platform/store";
import {
	availableMcpBrowserHandoffs,
	browserHandoffActionSchemas,
	type McpBrowserHandoffDefinition,
} from "./mcp-guidance-handoffs";
import {
	configuredWorkflowActions,
	type McpWorkflowActionDefinition,
} from "./mcp-workflow-metadata";
import {
	evaluateWorkflowAction,
	type McpWorkflowAuthorizationSource,
	type McpWorkflowEnvironmentAccess,
	type McpWorkflowGrant,
	type McpWorkflowPermissionSnapshot,
	workflowActionAllowedEnvironments,
	workflowMutationAvailability,
	workflowOrganizationActionAllowed,
	workflowPermissionSnapshot,
} from "./mcp-workflow-policy";
import {
	buildPrepareChangeSchema,
	type McpWorkflowActionBranch,
	type McpWorkflowActionDetailInput,
	type McpWorkflowActionListInput,
	type McpWorkflowChangeIdInput,
	type McpWorkflowExecuteChangeInput,
	type McpWorkflowPrepareChangeInput,
	prepareChangeSchemaForAction,
	workflowActionDetailInput,
	workflowActionListInput,
	workflowChangeIdInputSchema,
	workflowChangeListInputSchema,
	workflowExecuteChangeInputSchema,
	workflowJsonSchema,
} from "./mcp-workflow-schemas";
import {
	runWorkflow,
	type SanitizedChangeView,
	sanitizeWorkflowChangeView,
	workflowError,
} from "./mcp-workflow-views";

export type { McpWorkflowTools } from "../mcp/workflow-tools";
export type {
	McpWorkflowAuthorizationSource,
	McpWorkflowEnvironmentAccess,
	McpWorkflowGrant,
} from "./mcp-workflow-policy";

export type McpWorkflowReadTool = McpReadToolDescriptor;

export type McpWorkflowReadSource =
	| readonly McpWorkflowReadTool[]
	| (() => readonly McpWorkflowReadTool[]);

/** Narrow change service structurally compatible with McpChanges and easy to fake in tests. */
export interface McpWorkflowChanges {
	prepare(
		authorizationId: string,
		target: McpWorkflowTarget | undefined,
		input: {
			readonly action: string;
			readonly parameters: string[];
			readonly body: unknown;
			readonly requestKey: string;
			readonly reason: string;
			readonly replacesChangeId?: string;
		},
	): Promise<unknown>;
	get(authorizationId: string, id: string): Promise<unknown>;
	list(authorizationId: string): Promise<unknown>;
	cancel(authorizationId: string, id: string): Promise<unknown>;
	execute?(authorizationId: string, id: string, requestHash: string): Promise<unknown>;
}

export interface McpWorkflowOptions {
	readonly store: Pick<MerchantStore, "config">;
	/** Fresh grant loaded from McpAuthorizations.byId for this authenticated request. */
	readonly grant: McpWorkflowGrant;
	readonly authorizations: McpWorkflowAuthorizationSource;
	readonly tokenScopes: readonly string[];
	/** Optional typed backing service; when absent only read/browser discovery is exposed. */
	readonly changes?: McpWorkflowChanges;
	readonly managementEnabled?: boolean;
	/** Actual configured action ids or descriptors; further narrows the static registry. */
	readonly actions?: readonly (string | { readonly action: string })[];
	/** Live list or getter of read tool descriptors registered on the same server. */
	readonly readTools?: McpWorkflowReadSource;
}

export type McpWorkflowTarget = McpTarget;

const roles: ReadonlySet<string> = new Set(["Owner", "Admin", "Developer", "Operator", "Viewer"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRole(value: unknown): value is MerchantRole {
	return typeof value === "string" && roles.has(value);
}

function boundedText(value: string, limit = 400): string {
	const clean = Array.from(value, (character) => {
		const code = character.codePointAt(0) ?? 0;
		return code < 32 || code === 127 ? " " : character;
	})
		.join("")
		.replace(/\s+/gu, " ")
		.trim();
	return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`;
}

function grantWithRole(grant: McpWorkflowGrant, role: MerchantRole): McpWorkflowGrant {
	if (grant.member.role === role) return grant;
	return { ...grant, member: { ...grant.member, role } };
}

function validGrantShape(value: unknown): value is McpWorkflowGrant {
	if (!isRecord(value)) return false;
	if (
		typeof value.id !== "string" ||
		typeof value.principal_id !== "string" ||
		typeof value.organization_id !== "string" ||
		typeof value.organizationSlug !== "string" ||
		!isRecord(value.member) ||
		!isRole(value.member.role)
	)
		return false;
	return true;
}

function readToolList(source: McpWorkflowReadSource | undefined): readonly McpWorkflowReadTool[] {
	if (source === undefined) return [];
	return typeof source === "function" ? source() : source;
}

const BROWSER_HANDOFF_TOOL_NAME = "get_quotum_browser_link";
const NON_DOMAIN_READ_NAMES: ReadonlySet<string> = new Set([
	"list_quotum_actions",
	"get_quotum_action",
	"get_mcp_capabilities",
	"get_billing_change",
	"list_billing_changes",
	"get_quotum_change",
	"list_quotum_changes",
]);

function readToolName(tool: McpWorkflowReadTool): string | null {
	if (typeof tool.name !== "string") return null;
	const name = tool.name.trim();
	if (name.length === 0 || name.length > 120) return null;
	return name;
}

function readToolTitle(name: string, tool: McpWorkflowReadTool): string {
	if (typeof tool.title === "string" && tool.title.trim().length > 0)
		return boundedText(tool.title, 160);
	return name
		.split(/[_-]+/u)
		.filter(Boolean)
		.map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
		.join(" ");
}

function normalizeUserText(text: string): string {
	return text
		.split(/;\s*/u)
		.map((part, index) =>
			index === 0 || part.length === 0 ? part : `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`,
		)
		.join(". ");
}

function readToolDescription(name: string, tool: McpWorkflowReadTool): string {
	if (typeof tool.description === "string" && tool.description.trim().length > 0)
		return boundedText(normalizeUserText(tool.description), 2000);
	return `Read-only tool ${name}.`;
}

function readToolInputJsonSchema(tool: McpWorkflowReadTool): Record<string, unknown> {
	const schema = tool.inputSchema;
	if (!(schema instanceof z.ZodType)) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
	try {
		const json: unknown = z.toJSONSchema(schema, {
			target: "draft-2020-12",
			io: "input",
		});
		if (!isRecord(json) || json.type !== "object" || !isRecord(json.properties))
			throw new Error("Malformed read input schema");
		return json;
	} catch {
		throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
	}
}

interface BrowserToolSupport {
	readonly actions: ReadonlySet<string> | null;
	readonly hasProjectKey: boolean;
	readonly hasEnvironment: boolean;
	readonly hasOperationId: boolean;
}

function browserHandoffToolSupport(
	tools: readonly McpWorkflowReadTool[],
): BrowserToolSupport | null {
	const tool = tools.find((candidate) => candidate.name === BROWSER_HANDOFF_TOOL_NAME);
	if (tool === undefined || !(tool.inputSchema instanceof z.ZodType)) return null;
	try {
		const json: unknown = z.toJSONSchema(tool.inputSchema, {
			target: "draft-2020-12",
			io: "input",
		});
		if (!isRecord(json) || json.type !== "object" || !isRecord(json.properties)) return null;
		const action = json.properties.action;
		if (!isRecord(action)) return null;
		let actions: ReadonlySet<string> | null = null;
		if (Array.isArray(action.enum)) {
			if (action.enum.length === 0 || !action.enum.every((value) => typeof value === "string"))
				return null;
			actions = new Set(action.enum.filter((value): value is string => typeof value === "string"));
		} else if (typeof action.const === "string") {
			actions = new Set([action.const]);
		} else if (action.type !== "string") {
			return null;
		}
		return {
			actions,
			hasProjectKey: isRecord(json.properties.projectKey),
			hasEnvironment: isRecord(json.properties.environment),
			hasOperationId: isRecord(json.properties.operationId),
		};
	} catch {
		return null;
	}
}

function browserHandoffToolSupports(
	support: BrowserToolSupport | null,
	definition: McpBrowserHandoffDefinition,
): boolean {
	if (support === null) return false;
	if (support.actions !== null && !support.actions.has(definition.id)) return false;
	if (definition.target === "environment") return support.hasProjectKey && support.hasEnvironment;
	if (definition.target === "provisioning") return support.hasOperationId;
	return true;
}

function mutationBranches(
	availability: ReturnType<typeof workflowMutationAvailability>,
): McpWorkflowActionBranch[] {
	return availability.map((item) => ({
		definition: item.definition,
		environments: item.environments,
	}));
}

function freshReadToolAvailable(name: string, snapshot: McpWorkflowPermissionSnapshot): boolean {
	if (name === "get_billing_configuration")
		return snapshot.writesEnabled && snapshot.permissions.includes("operations.write");
	return true;
}

function readToolEntries(input: {
	readonly tools: readonly McpWorkflowReadTool[];
	readonly snapshot: McpWorkflowPermissionSnapshot;
}): McpWorkflowReadTool[] {
	const result: McpWorkflowReadTool[] = [];
	const seen = new Set<string>();
	for (const tool of input.tools) {
		const name = readToolName(tool);
		if (name === null || seen.has(name) || NON_DOMAIN_READ_NAMES.has(name)) continue;
		if (!freshReadToolAvailable(name, input.snapshot)) continue;
		seen.add(name);
		result.push(tool);
	}
	return result;
}

function browserHandoffDefinitions(input: {
	readonly tools: readonly McpWorkflowReadTool[];
	readonly grant: McpWorkflowGrant;
	readonly role: MerchantRole;
	readonly tokenScopes: readonly string[];
	readonly config: MerchantConfig;
	readonly environment?: MerchantEnvironment;
}) {
	const support = browserHandoffToolSupport(input.tools);
	if (support === null) return [];
	return availableMcpBrowserHandoffs({
		grant: input.grant,
		role: input.role,
		tokenScopes: input.tokenScopes,
		config: input.config,
		...(input.environment === undefined ? {} : { environment: input.environment }),
	}).definitions.filter((definition) => browserHandoffToolSupports(support, definition));
}

function handoffPermission(
	definition: McpBrowserHandoffDefinition,
	environment?: MerchantEnvironment,
) {
	if (definition.permission === null) return null;
	if (typeof definition.permission === "string") return definition.permission;
	if (environment === undefined) return null;
	return definition.permission[environment];
}

function handoffPermittedEnvironments(input: {
	readonly definition: McpBrowserHandoffDefinition;
	readonly snapshot: McpWorkflowPermissionSnapshot;
	readonly environment?: MerchantEnvironment;
}): Array<{ readonly environment: MerchantEnvironment; readonly permission: string }> {
	if (input.definition.target !== "environment") return [];
	const result: Array<{ readonly environment: MerchantEnvironment; readonly permission: string }> =
		[];
	for (const environment of ["sandbox", "production"] as const) {
		if (input.environment !== undefined && environment !== input.environment) continue;
		const permission = handoffPermission(input.definition, environment);
		if (permission !== null && input.snapshot.permissions.includes(permission))
			result.push({ environment, permission });
	}
	return result;
}

function actionPermissionInfo(
	definition: McpWorkflowActionDefinition,
	environments: readonly MerchantEnvironment[],
) {
	if (definition.scope === "organization") {
		const policy = definition.resolvePolicy();
		return {
			permissions: { organization: policy.permission },
			permission: policy.permission,
			capability: policy.capability,
			permittedEnvironments: [] as const,
			organization: {
				permission: policy.permission,
				capability: policy.capability,
				scope: policy.permissionScope,
			},
		};
	}
	const permittedEnvironments = environments.map((environment) => {
		const policy = definition.resolvePolicy(environment);
		return {
			environment,
			permission: policy.permission,
			capability: policy.capability,
			scope: policy.permissionScope,
			stepUpRequired: policy.sensitive,
		};
	});
	return {
		permissions: Object.fromEntries(
			permittedEnvironments.map((item) => [item.environment, item.permission]),
		),
		permittedEnvironments,
	};
}

function stepUpPolicy(
	definition: McpWorkflowActionDefinition,
	environments: readonly MerchantEnvironment[],
) {
	const byEnvironment =
		definition.scope === "environment"
			? Object.fromEntries(
					environments.map((environment) => [
						environment,
						definition.stepUp.requiredIn.includes(environment),
					]),
				)
			: undefined;
	const values = environments.map(
		(environment) =>
			definition.scope === "environment" && definition.stepUp.requiredIn.includes(environment),
	);
	const required =
		definition.scope === "organization" || values.length === 0
			? false
			: values.every(Boolean)
				? true
				: values.some(Boolean)
					? null
					: false;
	const requiredIn =
		definition.scope === "environment"
			? environments.filter((environment) => definition.stepUp.requiredIn.includes(environment))
			: [];
	const description =
		definition.scope === "organization"
			? "No step-up applies to organization actions."
			: required === true
				? definition.stepUp.bodyDependent
					? "Step-up applies in every permitted environment and depends on body.access."
					: "Step-up applies in every permitted environment."
				: required === null
					? definition.stepUp.bodyDependent
						? `Step-up applies in ${requiredIn.join(", ")} and depends on body.access.`
						: `Step-up applies in ${requiredIn.join(", ")}.`
					: "No step-up applies in the permitted environments.";
	return {
		bodyDependent: definition.stepUp.bodyDependent,
		action: definition.stepUp.action,
		...(definition.stepUp.actionsByBody === undefined
			? {}
			: { actionsByBody: definition.stepUp.actionsByBody }),
		required,
		requiredIn: [...requiredIn],
		...(byEnvironment === undefined ? {} : { byEnvironment }),
		description,
	};
}

function directExecutionPolicy(
	definition: McpWorkflowActionDefinition,
	environments: readonly MerchantEnvironment[],
	snapshot: McpWorkflowPermissionSnapshot,
	availableOverride?: boolean,
) {
	const eligible =
		definition.directExecutable &&
		definition.scope === "environment" &&
		environments.includes("sandbox");
	const available = availableOverride ?? (eligible && snapshot.sandboxExecution);
	return {
		eligible,
		eligibleEnvironments: eligible ? (["sandbox"] as const) : ([] as const),
		available,
		tool: available ? "execute_quotum_change" : null,
		requiresScopes: eligible
			? ([MCP_WRITE_SCOPE, MCP_SANDBOX_EXECUTE_SCOPE] as const)
			: ([] as const),
		decidingField: "directEligible" as const,
	};
}

function approvalPolicyForAction(
	definition: McpWorkflowActionDefinition,
	environments: readonly MerchantEnvironment[],
	snapshot: McpWorkflowPermissionSnapshot,
) {
	const stepUp = stepUpPolicy(definition, environments);
	const directExecution = directExecutionPolicy(definition, environments, snapshot);
	const byEnvironment =
		definition.scope === "environment"
			? environments.map((environment) => {
					const directAvailable =
						definition.directExecutable && environment === "sandbox" && snapshot.sandboxExecution;
					return {
						environment,
						approvalRequired: directAvailable ? null : true,
						approvalMode: directAvailable ? "conditional" : "browser",
						directExecutionAvailable: directAvailable,
						stepUpRequired: definition.stepUp.requiredIn.includes(environment),
					};
				})
			: undefined;
	const approvalRequired =
		definition.scope === "organization"
			? true
			: (byEnvironment ?? []).some((entry) => entry.approvalRequired === null)
				? null
				: true;
	const mode = approvalRequired === null ? "conditional" : "browser";
	const description =
		definition.scope === "organization"
			? "The connected user approves or rejects this action in the Quotum browser console. No step-up applies."
			: approvalRequired === null
				? environments.includes("production")
					? "A pending sandbox proposal can run directly when its directEligible value is true. Production proposals require browser approval and applicable step-up."
					: "A pending sandbox proposal can run directly when its directEligible value is true. The connected user can review it in the Quotum browser console."
				: "The connected user approves or rejects this action in the Quotum browser console.";
	return {
		mode,
		approvalRequired,
		browserApprovalRequired: approvalRequired,
		approver: "The connected user approves or rejects proposals in the Quotum browser console.",
		mcpCanApprove: false,
		description,
		directExecution,
		stepUp,
		...(byEnvironment === undefined ? {} : { byEnvironment }),
	};
}

function approvalPolicyForView(
	definition: McpWorkflowActionDefinition,
	view: SanitizedChangeView,
	snapshot: McpWorkflowPermissionSnapshot,
) {
	const targetEnvironment = view.scope.kind === "merchant" ? view.scope.environment : undefined;
	const environments = targetEnvironment === undefined ? [] : [targetEnvironment];
	const stepUp = stepUpPolicy(definition, environments);
	const pending = view.status === "pending";
	const directAvailable =
		pending &&
		definition.directExecutable &&
		definition.scope === "environment" &&
		view.scope.kind === "merchant" &&
		view.scope.environment === "sandbox" &&
		snapshot.sandboxExecution &&
		view.directEligible === true;
	const directExecution = {
		...directExecutionPolicy(definition, environments, snapshot, directAvailable),
		status: view.status,
		...(view.directEligible === undefined ? {} : { directEligible: view.directEligible }),
	};
	const approvalRequired = pending ? (directAvailable ? null : true) : false;
	const mode = !pending ? "none" : directAvailable ? "conditional" : "browser";
	const description = !pending
		? "This change is no longer pending approval."
		: directAvailable
			? "This pending sandbox proposal has directEligible true. execute_quotum_change can apply it with its id and requestHash. The connected user can review it in the Quotum browser console."
			: stepUp.required === true
				? "The connected user reviews and approves or rejects this pending proposal in the Quotum browser console. Step-up applies."
				: "The connected user reviews and approves or rejects this pending proposal in the Quotum browser console.";
	const byEnvironment =
		targetEnvironment === undefined
			? undefined
			: [
					{
						environment: targetEnvironment,
						approvalRequired,
						approvalMode: mode,
						directExecutionAvailable: directAvailable,
						stepUpRequired: stepUp.required === true,
					},
				];
	return {
		mode,
		approvalRequired,
		browserApprovalRequired: approvalRequired,
		approver: "The connected user approves or rejects proposals in the Quotum browser console.",
		mcpCanApprove: false,
		description,
		directExecution,
		stepUp,
		...(byEnvironment === undefined ? {} : { byEnvironment }),
	};
}

function changeNextSteps(
	view: SanitizedChangeView,
	definition: McpWorkflowActionDefinition,
	snapshot: McpWorkflowPermissionSnapshot,
): readonly string[] {
	const targetEnvironment = view.scope.kind === "merchant" ? view.scope.environment : undefined;
	const directAvailable =
		view.status === "pending" &&
		definition.directExecutable &&
		view.scope.kind === "merchant" &&
		view.scope.environment === "sandbox" &&
		snapshot.sandboxExecution &&
		view.directEligible === true;
	const stepUpRequired =
		targetEnvironment !== undefined && definition.stepUp.requiredIn.includes(targetEnvironment);
	switch (view.status) {
		case "pending": {
			const steps = [
				"Ask the connected user to review and approve or reject this proposal in the Quotum browser console.",
			];
			if (stepUpRequired)
				steps.push("The connected user completes any required step-up during browser review.");
			if (directAvailable)
				steps.push(
					"execute_quotum_change can apply this direct-eligible sandbox proposal with its id and requestHash.",
				);
			steps.push("Use cancel_quotum_change with this change id to withdraw the proposal.");
			return steps;
		}
		case "applying":
			return ["The change is applying. Read get_quotum_change for updated status."];
		case "needs_review":
			return ["The outcome needs review. Read the target state before preparing another proposal."];
		case "completed":
			return ["The change completed. Read get_quotum_change for the recorded result."];
		case "stale":
			return ["The reviewed state changed. Read the target again and prepare a new proposal."];
		case "failed":
			return [
				"The change failed. Read get_quotum_change for status and prepare a new proposal if needed.",
			];
		default:
			return ["Prepare a new proposal if still needed."];
	}
}

function decorateChangeView(input: {
	readonly view: SanitizedChangeView;
	readonly definition: McpWorkflowActionDefinition;
	readonly snapshot: McpWorkflowPermissionSnapshot;
}) {
	return {
		...input.view,
		approvalPolicy: approvalPolicyForView(input.definition, input.view, input.snapshot),
		nextSteps: changeNextSteps(input.view, input.definition, input.snapshot),
	};
}

function browserPermissionOutput(
	definition: McpBrowserHandoffDefinition,
	permittedEnvironments: ReadonlyArray<{
		readonly environment: MerchantEnvironment;
		readonly permission: string;
	}>,
) {
	if (definition.permission === null) return null;
	if (typeof definition.permission === "string") return definition.permission;
	return Object.fromEntries(
		permittedEnvironments.map((item) => [item.environment, item.permission]),
	);
}

function browserHandoffInputJsonSchema(
	definition: McpBrowserHandoffDefinition,
	permittedEnvironments: ReadonlyArray<{
		readonly environment: MerchantEnvironment;
		readonly permission: string;
	}>,
): Record<string, unknown> {
	const base = workflowJsonSchema(browserHandoffActionSchemas[definition.id]);
	if (definition.target !== "environment") return base;
	if (permittedEnvironments.length === 0) throw workflowError("NOT_FOUND");
	const properties = isRecord(base.properties) ? { ...base.properties } : {};
	const environmentProperty: Record<string, unknown> = isRecord(properties.environment)
		? { ...properties.environment }
		: { type: "string" };
	environmentProperty.enum = permittedEnvironments.map((item) => item.environment);
	properties.environment = environmentProperty;
	return { ...base, properties };
}

function browserEntryCompact(input: {
	readonly definition: McpBrowserHandoffDefinition;
	readonly snapshot: McpWorkflowPermissionSnapshot;
	readonly environment?: MerchantEnvironment;
}) {
	const permittedEnvironments = handoffPermittedEnvironments(input);
	return {
		action: input.definition.id,
		kind: "browser" as const,
		browserOnly: true,
		title: boundedText(input.definition.title, 120),
		summary: boundedText(input.definition.description, 240),
		callingTool: BROWSER_HANDOFF_TOOL_NAME,
		scope: input.definition.scope,
		scopeKind: input.definition.target === "environment" ? "environment" : "organization",
		oauthScope: input.definition.scope,
		target: input.definition.target,
		permission: browserPermissionOutput(input.definition, permittedEnvironments),
		approvalRequired: true,
		approvalMode: "browser" as const,
		...(input.definition.target === "environment" ? { permittedEnvironments } : {}),
	};
}

function browserEntryDetail(input: {
	readonly definition: McpBrowserHandoffDefinition;
	readonly snapshot: McpWorkflowPermissionSnapshot;
	readonly environment?: MerchantEnvironment;
}) {
	const permittedEnvironments = handoffPermittedEnvironments(input);
	if (input.definition.target === "environment" && permittedEnvironments.length === 0)
		throw workflowError("NOT_FOUND");
	return {
		action: input.definition.id,
		kind: "browser" as const,
		browserOnly: true,
		completed: false,
		title: input.definition.title,
		description: boundedText(input.definition.description, 2000),
		callingTool: BROWSER_HANDOFF_TOOL_NAME,
		scope: input.definition.scope,
		scopeKind: input.definition.target === "environment" ? "environment" : "organization",
		oauthScope: input.definition.scope,
		target: input.definition.target,
		permission: browserPermissionOutput(input.definition, permittedEnvironments),
		approvalRequired: true,
		approvalMode: "browser" as const,
		routeTemplate: input.definition.routeTemplate,
		humanSteps: [...input.definition.humanSteps],
		resumeWith: [...input.definition.resumeWith],
		...(input.definition.target === "environment" ? { permittedEnvironments } : {}),
		policy: {
			role: input.snapshot.role,
			available: input.snapshot.readAllowed,
			browserOnly: true,
		},
		stepUp: {
			required: false,
			action: null,
			description: "Complete any confirmation or step-up in the browser.",
		},
		guidance: {
			humanSteps: [...input.definition.humanSteps],
			resumeWith: [...input.definition.resumeWith],
			nextSteps: [
				`Call ${BROWSER_HANDOFF_TOOL_NAME} with this action and the required explicit target.`,
				...input.definition.resumeWith.map(
					(tool) => `After browser work completes, verify current state with ${tool}.`,
				),
			],
		},
		consolePathTemplate: input.definition.routeTemplate,
		inputSchema: browserHandoffInputJsonSchema(input.definition, permittedEnvironments),
		note: "Browser handoff task. This discovery entry returns metadata and no live link.",
	};
}

function ensureResultWithinBudget<T>(value: T): T {
	const text = JSON.stringify(value);
	if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > maxResultBytes)
		throw workflowError("RESULT_TOO_LARGE");
	return value;
}

const recoverableExecutionStatuses: ReadonlySet<string> = new Set([
	"completed",
	"applying",
	"needs_review",
	"stale",
	"failed",
]);

/**
 * Allows a direct execution only for an eligible pending proposal or a replay/recovery state.
 * Withdrawn, rejected, expired, pending and unknown statuses are refused without applying.
 */
function assertDirectExecutionStatus(
	phase: "preflight" | "result",
	view: Pick<SanitizedChangeView, "status" | "directEligible">,
): void {
	if (phase === "preflight" && view.status === "pending" && view.directEligible === true) return;
	if (recoverableExecutionStatuses.has(view.status)) return;
	throw workflowError("ACTION_REJECTED");
}

/**
 * Builds the per-request workflow tool family. Discovery and mutations always reload the fresh
 * grant and explicit target; mutation tools register only when the initial typed service and role
 * permit at least one action, and direct execution only when every sandbox gate is satisfied.
 */
export function createMcpWorkflowTools(options: McpWorkflowOptions): McpWorkflowTools {
	const { store, authorizations, tokenScopes } = options;
	const initialGrant = options.grant;
	const config = store.config;
	const readSource = options.readTools;
	const changes = options.changes;
	const configuredDefinitions = configuredWorkflowActions({
		...(options.managementEnabled === undefined
			? {}
			: { managementEnabled: options.managementEnabled }),
		...(options.actions === undefined ? {} : { actions: options.actions }),
	});
	const effectiveManagementEnabled = configuredDefinitions.some(
		(definition) => definition.management,
	);
	const configuredByName = new Map(
		configuredDefinitions.map((definition) => [definition.action, definition] as const),
	);
	const configuredMutationIds = new Set(
		configuredDefinitions.map((definition) => definition.action),
	);

	if (!validGrantShape(initialGrant)) return { descriptors: [] };
	const initialSnapshot = workflowPermissionSnapshot({
		grant: initialGrant,
		tokenScopes,
		config,
		managementEnabled: effectiveManagementEnabled,
	});
	if (!initialSnapshot.readAllowed) return { descriptors: [] };
	const initialAvailability =
		changes === undefined
			? []
			: workflowMutationAvailability(configuredDefinitions, initialSnapshot);
	const canUseMutations = changes !== undefined && initialAvailability.length > 0;
	const initialPrepare = canUseMutations
		? buildPrepareChangeSchema(mutationBranches(initialAvailability))
		: undefined;
	const executeInitiallyAvailable =
		canUseMutations &&
		typeof changes?.execute === "function" &&
		initialSnapshot.sandboxExecution &&
		initialAvailability.some(
			(item) => item.definition.directExecutable && item.environments.includes("sandbox"),
		);

	async function freshGrant(): Promise<McpWorkflowGrant> {
		const grant = await authorizations.byId(initialGrant.id);
		if (!validGrantShape(grant) || grant.id !== initialGrant.id)
			throw workflowError("MCP_AUTHORIZATION_REVOKED");
		if (grant.organizationSlug !== initialGrant.organizationSlug) throw workflowError("FORBIDDEN");
		return grant;
	}

	async function freshEnvironmentAccess(target: McpWorkflowTarget): Promise<{
		readonly grant: McpWorkflowGrant;
		readonly role: MerchantRole;
		readonly access: McpWorkflowEnvironmentAccess;
	}> {
		const fresh = await freshGrant();
		const access = await authorizations.target(initialGrant.id, {
			projectKey: target.projectKey,
			environment: target.environment,
		});
		if (!isRecord(access) || !validGrantShape(access.grant))
			throw workflowError("CONTEXT_UNAVAILABLE");
		const grant = access.grant;
		if (grant.id !== initialGrant.id || grant.organizationSlug !== initialGrant.organizationSlug)
			throw workflowError("CONTEXT_UNAVAILABLE");
		const scope = access.scope;
		if (
			!isRecord(scope) ||
			(scope.kind !== undefined && scope.kind !== "merchant") ||
			scope.organizationSlug !== fresh.organizationSlug ||
			scope.projectKey !== target.projectKey ||
			scope.environment !== target.environment
		)
			throw workflowError("CONTEXT_UNAVAILABLE");
		const accessRole = isRecord(access.member) ? access.member.role : undefined;
		const role = accessRole === undefined ? grant.member.role : accessRole;
		if (!isRole(role)) throw workflowError("CONTEXT_UNAVAILABLE");
		if (role !== fresh.member.role) throw workflowError("FORBIDDEN");
		return { grant: fresh, role, access };
	}

	function snapshotFor(
		grant: McpWorkflowGrant,
		role?: MerchantRole,
	): McpWorkflowPermissionSnapshot {
		const normalized = role === undefined ? grant : grantWithRole(grant, role);
		return workflowPermissionSnapshot({
			grant: normalized,
			tokenScopes,
			config,
			managementEnabled: effectiveManagementEnabled,
		});
	}

	function requireRead(snapshot: McpWorkflowPermissionSnapshot): void {
		if (!snapshot.readAllowed) throw workflowError("FORBIDDEN");
	}

	function requireMutationFamily(snapshot: McpWorkflowPermissionSnapshot): void {
		requireRead(snapshot);
		if (!snapshot.writesEnabled) throw workflowError("MCP_WRITES_DISABLED");
		if (changes === undefined) throw workflowError("FORBIDDEN");
		if (workflowMutationAvailability(configuredDefinitions, snapshot).length === 0)
			throw workflowError("FORBIDDEN");
	}

	function requireFreshPolicy(input: {
		readonly definition: McpWorkflowActionDefinition;
		readonly snapshot: McpWorkflowPermissionSnapshot;
		readonly environment?: MerchantEnvironment;
		readonly body?: unknown;
	}): void {
		requireRead(input.snapshot);
		if (!input.snapshot.writesEnabled) throw workflowError("MCP_WRITES_DISABLED");
		if (changes === undefined) throw workflowError("FORBIDDEN");
		const decision = evaluateWorkflowAction({
			definition: input.definition,
			snapshot: input.snapshot,
			...(input.environment === undefined ? {} : { environment: input.environment }),
			...(input.body === undefined ? {} : { body: input.body }),
		});
		if (!decision.allowed) throw workflowError("FORBIDDEN");
	}

	function validateViewAgainstGrant(
		view: SanitizedChangeView,
		definition: McpWorkflowActionDefinition,
	):
		| {
				readonly kind: "organization";
				readonly environments: readonly MerchantEnvironment[];
		  }
		| {
				readonly kind: "merchant";
				readonly target: McpWorkflowTarget;
				readonly environments: readonly MerchantEnvironment[];
		  } {
		if (definition.scope === "organization") {
			if (view.scope.kind !== "organization") throw workflowError("NOT_FOUND");
			return { kind: "organization", environments: [] };
		}
		if (
			view.scope.kind !== "merchant" ||
			view.scope.projectKey === undefined ||
			view.scope.environment === undefined
		)
			throw workflowError("NOT_FOUND");
		return {
			kind: "merchant",
			target: { projectKey: view.scope.projectKey, environment: view.scope.environment },
			environments: [view.scope.environment],
		};
	}

	function mutationDetail(input: {
		readonly definition: McpWorkflowActionDefinition;
		readonly environments: readonly MerchantEnvironment[];
		readonly snapshot: McpWorkflowPermissionSnapshot;
	}): Record<string, unknown> {
		const { definition, environments, snapshot } = input;
		const metadata = definition.metadata;
		const permissionInfo = actionPermissionInfo(definition, environments);
		const approvalPolicy = approvalPolicyForAction(definition, environments, snapshot);
		const nextSteps = [
			...metadata.nextSteps,
			...(approvalPolicy.directExecution.available
				? [
						"A pending sandbox proposal can use execute_quotum_change when its directEligible value is true.",
					]
				: []),
		];
		return {
			action: definition.action,
			kind: "mutation" as const,
			source: definition.source,
			title: metadata.title,
			summary: metadata.summary,
			callingTool: "prepare_quotum_change",
			scope: definition.scope,
			target:
				definition.scope === "organization"
					? { kind: "organization" as const }
					: {
							kind: "environment" as const,
							projectKey: "required",
							environment: "required",
						},
			parameters: [...metadata.parameters],
			scopeGroup: definition.scopeGroup,
			...permissionInfo,
			policy: {
				role: snapshot.role,
				writesEnabled: snapshot.writesEnabled,
				managementEnabled: snapshot.managementEnabled,
				sandboxExecution: snapshot.sandboxExecution,
				available: true,
				...(definition.scope === "organization"
					? { allowedOrganization: true }
					: { allowedEnvironments: [...environments] }),
			},
			impact: metadata.impact,
			approvalRequired: approvalPolicy.approvalRequired,
			approvalMode: approvalPolicy.mode,
			browserApprovalRequired: approvalPolicy.browserApprovalRequired,
			directExecution: approvalPolicy.directExecution,
			stepUp: approvalPolicy.stepUp,
			approvalPolicy,
			...(metadata.credentialAccess === undefined
				? {}
				: { credentialAccess: [...metadata.credentialAccess] }),
			guidance: {
				readiness: [...metadata.readiness],
				recovery: [...metadata.recovery],
				nextSteps,
			},
			inputSchema: prepareChangeSchemaForAction({ definition, environments }).jsonSchema,
		};
	}

	function mutationCompact(input: {
		readonly definition: McpWorkflowActionDefinition;
		readonly environments: readonly MerchantEnvironment[];
		readonly snapshot: McpWorkflowPermissionSnapshot;
	}): Record<string, unknown> {
		const { definition, environments, snapshot } = input;
		const metadata = definition.metadata;
		const permissionInfo = actionPermissionInfo(definition, environments);
		const approvalPolicy = approvalPolicyForAction(definition, environments, snapshot);
		return {
			action: definition.action,
			kind: "mutation" as const,
			title: metadata.title,
			summary: boundedText(metadata.summary, 220),
			callingTool: "prepare_quotum_change",
			scope: definition.scope,
			parameters: [...metadata.parameters],
			scopeGroup: definition.scopeGroup,
			...permissionInfo,
			approvalRequired: approvalPolicy.approvalRequired,
			approvalMode: approvalPolicy.mode,
			browserApprovalRequired: approvalPolicy.browserApprovalRequired,
			directExecution: approvalPolicy.directExecution,
			stepUp: approvalPolicy.stepUp,
			...(approvalPolicy.byEnvironment === undefined
				? {}
				: { approvalByEnvironment: approvalPolicy.byEnvironment }),
			...(metadata.credentialAccess === undefined
				? {}
				: { credentialAccess: [...metadata.credentialAccess] }),
		};
	}

	function readToolDetail(
		tool: McpWorkflowReadTool,
		name: string,
		snapshot: McpWorkflowPermissionSnapshot,
	) {
		const title = readToolTitle(name, tool);
		const description = readToolDescription(name, tool);
		return {
			action: name,
			kind: "read" as const,
			readOnly: true,
			title,
			description,
			summary: boundedText(description, 240),
			callingTool: name,
			scope: "read_only" as const,
			policy: {
				role: snapshot.role,
				available: true,
				writesEnabled: snapshot.writesEnabled,
			},
			guidance: {
				nextSteps: [
					`Call ${name} with its documented arguments to read current state. This read tool leaves billing configuration unchanged.`,
				],
			},
			inputSchema: readToolInputJsonSchema(tool),
		};
	}

	function readToolCompact(tool: McpWorkflowReadTool, name: string) {
		const title = readToolTitle(name, tool);
		const description = readToolDescription(name, tool);
		return {
			action: name,
			kind: "read" as const,
			readOnly: true,
			title,
			summary: boundedText(description, 220),
			callingTool: name,
		};
	}

	async function resolveActionForRead(input: {
		readonly grant: McpWorkflowGrant;
		readonly action: string;
		readonly target?: McpWorkflowTarget;
		readonly snapshot: McpWorkflowPermissionSnapshot;
		readonly tools: readonly McpWorkflowReadTool[];
	}): Promise<Record<string, unknown>> {
		const { grant, action, target, snapshot, tools } = input;
		const definition = configuredByName.get(action);
		if (definition !== undefined && changes !== undefined) {
			const environments =
				definition.scope === "organization"
					? []
					: workflowActionAllowedEnvironments(definition, snapshot);
			const allowed =
				definition.scope === "organization"
					? workflowOrganizationActionAllowed(definition, snapshot)
					: target === undefined
						? environments.length > 0
						: environments.includes(target.environment);
			if (allowed)
				return mutationDetail({
					definition,
					environments,
					snapshot,
				});
		}
		for (const tool of readToolEntries({ tools, snapshot })) {
			const name = readToolName(tool);
			if (name === action) return readToolDetail(tool, name, snapshot);
		}
		const handoff = browserHandoffDefinitions({
			tools,
			grant,
			role: snapshot.role,
			tokenScopes,
			config,
			...(target === undefined ? {} : { environment: target.environment }),
		}).find((definition) => definition.id === action);
		if (handoff !== undefined)
			return browserEntryDetail({
				definition: handoff,
				snapshot,
				...(target === undefined ? {} : { environment: target.environment }),
			});
		throw workflowError("NOT_FOUND");
	}

	const listActionsTool = {
		name: "list_quotum_actions",
		title: "List available Quotum actions",
		description:
			"Lists the typed actions available to this connection for the current role, grant, token scopes, deployment flags and optional explicit target filter. Includes permissioned mutations, captured read tools and browser handoff tasks. Use get_quotum_action for one action's parameters, policy, step-up and input schema.",
		inputSchema: workflowActionListInput.schema,
		inputJsonSchema: workflowActionListInput.jsonSchema,
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		call: (raw: unknown) =>
			runWorkflow(async () => {
				const parsed = workflowActionListInput.schema.safeParse(raw === undefined ? {} : raw);
				if (!parsed.success) throw workflowError("INVALID_REQUEST");
				const input: McpWorkflowActionListInput = parsed.data;
				const target: McpWorkflowTarget | undefined =
					input.projectKey !== undefined && input.environment !== undefined
						? { projectKey: input.projectKey, environment: input.environment }
						: undefined;
				let fresh: McpWorkflowGrant;
				let snapshot: McpWorkflowPermissionSnapshot;
				if (target !== undefined) {
					const access = await freshEnvironmentAccess(target);
					fresh = access.grant;
					snapshot = snapshotFor(fresh, access.role);
				} else {
					fresh = await freshGrant();
					snapshot = snapshotFor(fresh);
				}
				requireRead(snapshot);
				const tools = readToolList(readSource);
				const readEntries = readToolEntries({ tools, snapshot });
				const entries: Record<string, unknown>[] = [];
				const counts = { mutation: 0, read: 0, browser: 0 };
				const kind = input.kind;
				if ((kind === undefined || kind === "mutation") && changes !== undefined) {
					for (const definition of configuredDefinitions) {
						const environments =
							definition.scope === "organization"
								? []
								: workflowActionAllowedEnvironments(definition, snapshot);
						const allowed =
							definition.scope === "organization"
								? workflowOrganizationActionAllowed(definition, snapshot)
								: target === undefined
									? environments.length > 0
									: environments.includes(target.environment);
						if (!allowed) continue;
						entries.push(mutationCompact({ definition, environments, snapshot }));
						counts.mutation += 1;
					}
				}
				if (kind === undefined || kind === "read") {
					for (const tool of readEntries) {
						const name = readToolName(tool);
						if (name === null) continue;
						entries.push(readToolCompact(tool, name));
						counts.read += 1;
					}
				}
				if (kind === undefined || kind === "browser") {
					const reserved = new Set([
						...configuredMutationIds,
						...readEntries
							.map((tool) => readToolName(tool))
							.filter((name): name is string => name !== null),
					]);
					for (const definition of browserHandoffDefinitions({
						tools,
						grant: fresh,
						role: snapshot.role,
						tokenScopes,
						config,
						...(target === undefined ? {} : { environment: target.environment }),
					})) {
						if (reserved.has(definition.id)) continue;
						entries.push(
							browserEntryCompact({
								definition,
								snapshot,
								...(target === undefined ? {} : { environment: target.environment }),
							}),
						);
						counts.browser += 1;
					}
				}
				return ensureResultWithinBudget({
					organizationSlug: fresh.organizationSlug,
					...(target === undefined ? {} : { target }),
					policy: {
						role: snapshot.role,
						writesEnabled: snapshot.writesEnabled,
						managementEnabled: snapshot.managementEnabled,
						sandboxExecution: snapshot.sandboxExecution,
						readAllowed: snapshot.readAllowed,
					},
					counts,
					total: entries.length,
					actions: entries,
					note: "Mutations use browser approval. Direct execution applies to sandbox proposals with directEligible true. Browser entries are handoff tasks and include no live links or secrets.",
				});
			}),
	};

	const getActionTool = {
		name: "get_quotum_action",
		title: "Describe one Quotum action",
		description:
			"Returns one currently available action's exact input schema, ordered parameter names, permitted environments and permissions, live policy, impact, step-up and readiness or recovery guidance. Unavailable actions and schemas are omitted.",
		inputSchema: workflowActionDetailInput.schema,
		inputJsonSchema: workflowActionDetailInput.jsonSchema,
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		call: (raw: unknown) =>
			runWorkflow(async () => {
				const parsed = workflowActionDetailInput.schema.safeParse(raw);
				if (!parsed.success) throw workflowError("INVALID_REQUEST");
				const input: McpWorkflowActionDetailInput = parsed.data;
				const target: McpWorkflowTarget | undefined =
					input.projectKey !== undefined && input.environment !== undefined
						? { projectKey: input.projectKey, environment: input.environment }
						: undefined;
				let fresh: McpWorkflowGrant;
				let snapshot: McpWorkflowPermissionSnapshot;
				if (target !== undefined) {
					const access = await freshEnvironmentAccess(target);
					fresh = access.grant;
					snapshot = snapshotFor(fresh, access.role);
				} else {
					fresh = await freshGrant();
					snapshot = snapshotFor(fresh);
				}
				requireRead(snapshot);
				const detail = await resolveActionForRead({
					grant: fresh,
					action: input.action,
					...(target === undefined ? {} : { target }),
					snapshot,
					tools: readToolList(readSource),
				});
				return ensureResultWithinBudget({
					organizationSlug: fresh.organizationSlug,
					...(target === undefined ? {} : { target }),
					...detail,
				});
			}),
	};

	function prepareTool() {
		if (!initialPrepare || !canUseMutations || changes === undefined) return undefined;
		const schema = initialPrepare.schema;
		return {
			name: "prepare_quotum_change",
			title: "Prepare a Quotum change",
			description:
				"Prepares one immutable typed proposal for an available billing, webhook or management action. Environment actions require projectKey and environment. Organization actions reject target fields. The response preserves requestHash, status, target and the trusted approval link for the connected user to review in the Quotum browser console.",
			inputSchema: schema,
			inputJsonSchema: initialPrepare.jsonSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: true,
			},
			call: (raw: unknown) =>
				runWorkflow(async () => {
					const parsed = schema.safeParse(raw);
					if (!parsed.success) throw workflowError("INVALID_REQUEST");
					const input: McpWorkflowPrepareChangeInput = parsed.data;
					const definition = configuredByName.get(input.change.action);
					if (definition === undefined) throw workflowError("INVALID_REQUEST");
					const body = input.change.body;
					let fresh: McpWorkflowGrant;
					let snapshot: McpWorkflowPermissionSnapshot;
					let target: McpWorkflowTarget | undefined;
					if (definition.scope === "organization") {
						if (input.projectKey !== undefined || input.environment !== undefined)
							throw workflowError("INVALID_REQUEST");
						fresh = await freshGrant();
						snapshot = snapshotFor(fresh);
					} else {
						if (input.projectKey === undefined || input.environment === undefined)
							throw workflowError("INVALID_REQUEST");
						target = { projectKey: input.projectKey, environment: input.environment };
						const access = await freshEnvironmentAccess(target);
						fresh = access.grant;
						snapshot = snapshotFor(fresh, access.role);
					}
					requireFreshPolicy({
						definition,
						snapshot,
						...(target === undefined ? {} : { environment: target.environment }),
						body,
					});
					const result = await changes.prepare(fresh.id, target, {
						action: definition.action,
						parameters: input.change.parameters,
						body,
						requestKey: input.requestKey,
						reason: input.reason,
						...(input.replacesChangeId === undefined
							? {}
							: { replacesChangeId: input.replacesChangeId }),
					});
					const view = sanitizeWorkflowChangeView(result, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (view === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (view.action !== definition.action)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const scopeCheck = validateViewAgainstGrant(view, definition);
					if (scopeCheck.kind === "merchant") {
						if (
							target === undefined ||
							scopeCheck.target.projectKey !== target.projectKey ||
							scopeCheck.target.environment !== target.environment
						)
							throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					}
					return ensureResultWithinBudget(
						decorateChangeView({
							view,
							definition,
							snapshot,
						}),
					);
				}),
		};
	}

	function getChangeTool() {
		if (!canUseMutations || changes === undefined) return undefined;
		return {
			name: "get_quotum_change",
			title: "Read one Quotum change",
			description:
				"Reads one proposal or execution result created by this connection and reloads the fresh grant, live role and stored target. Rejects foreign, unavailable or unauthorized changes. Returns redacted snapshots with requestHash, status, target, directEligible, trusted approval link and practical next steps.",
			inputSchema: workflowChangeIdInputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			call: (raw: unknown) =>
				runWorkflow(async () => {
					const parsed = workflowChangeIdInputSchema.safeParse(raw);
					if (!parsed.success) throw workflowError("INVALID_REQUEST");
					const input: McpWorkflowChangeIdInput = parsed.data;
					const fresh = await freshGrant();
					const snapshot = snapshotFor(fresh);
					requireMutationFamily(snapshot);
					const result = await changes.get(fresh.id, input.id);
					const view = sanitizeWorkflowChangeView(result, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (view === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const definition = configuredByName.get(view.action);
					if (definition === undefined) throw workflowError("NOT_FOUND");
					const scopeCheck = validateViewAgainstGrant(view, definition);
					if (scopeCheck.kind === "organization") {
						requireFreshPolicy({ definition, snapshot });
						return ensureResultWithinBudget(decorateChangeView({ view, definition, snapshot }));
					}
					const access = await freshEnvironmentAccess(scopeCheck.target);
					const targetSnapshot = snapshotFor(access.grant, access.role);
					requireFreshPolicy({
						definition,
						snapshot: targetSnapshot,
						environment: scopeCheck.target.environment,
					});
					return ensureResultWithinBudget(
						decorateChangeView({
							view,
							definition,
							snapshot: targetSnapshot,
						}),
					);
				}),
		};
	}

	function listChangesTool() {
		if (!canUseMutations || changes === undefined) return undefined;
		return {
			name: "list_quotum_changes",
			title: "List Quotum changes",
			description:
				"Lists the latest proposals and execution results created by this connection with fresh grant, live role, token scope and usable target checks. Returns compact summaries with id, status, requestHash, directEligible, exact target, trusted approval link and next steps.",
			inputSchema: workflowChangeListInputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			call: (raw: unknown) =>
				runWorkflow(async () => {
					const parsed = workflowChangeListInputSchema.safeParse(raw === undefined ? {} : raw);
					if (!parsed.success) throw workflowError("INVALID_REQUEST");
					const fresh = await freshGrant();
					const snapshot = snapshotFor(fresh);
					requireMutationFamily(snapshot);
					const result = await changes.list(fresh.id);
					if (!Array.isArray(result)) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const entries: Record<string, unknown>[] = [];
					for (const rawItem of result.slice(0, 50)) {
						const view = sanitizeWorkflowChangeView(rawItem, {
							origin: config.origin,
							organizationSlug: fresh.organizationSlug,
							includeSnapshots: false,
						});
						if (view === null) continue;
						const definition = configuredByName.get(view.action);
						if (definition === undefined) continue;
						let scopeCheck: ReturnType<typeof validateViewAgainstGrant>;
						try {
							scopeCheck = validateViewAgainstGrant(view, definition);
						} catch {
							continue;
						}
						let snapshotForEntry = snapshot;
						if (scopeCheck.kind === "organization") {
							if (!workflowOrganizationActionAllowed(definition, snapshot)) continue;
						} else {
							try {
								const access = await freshEnvironmentAccess(scopeCheck.target);
								snapshotForEntry = snapshotFor(access.grant, access.role);
							} catch {
								continue;
							}
							const decision = evaluateWorkflowAction({
								definition,
								snapshot: snapshotForEntry,
								environment: scopeCheck.target.environment,
							});
							if (!decision.allowed) continue;
						}
						const decorated = decorateChangeView({
							view,
							definition,
							snapshot: snapshotForEntry,
						});
						entries.push({ ...decorated });
					}
					return ensureResultWithinBudget({
						changes: entries,
						count: entries.length,
						nextSteps: [
							"Use get_quotum_change with a change id to read the redacted review snapshot or result.",
							"The connected user approves or rejects pending proposals in the Quotum browser console.",
						],
					});
				}),
		};
	}

	function cancelChangeTool() {
		if (!canUseMutations || changes === undefined) return undefined;
		return {
			name: "cancel_quotum_change",
			title: "Cancel a Quotum change",
			description:
				"Withdraws one pending proposal created by this connection after reloading the fresh grant, role, token and target policy. Applied changes cannot be undone here. Unavailable or unauthorized changes are rejected before any withdrawal attempt.",
			inputSchema: workflowChangeIdInputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			call: (raw: unknown) =>
				runWorkflow(async () => {
					const parsed = workflowChangeIdInputSchema.safeParse(raw);
					if (!parsed.success) throw workflowError("INVALID_REQUEST");
					const input: McpWorkflowChangeIdInput = parsed.data;
					const fresh = await freshGrant();
					const snapshot = snapshotFor(fresh);
					requireMutationFamily(snapshot);
					const preflight = await changes.get(fresh.id, input.id);
					const preflightView = sanitizeWorkflowChangeView(preflight, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (preflightView === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const definition = configuredByName.get(preflightView.action);
					if (definition === undefined) throw workflowError("NOT_FOUND");
					const preflightScope = validateViewAgainstGrant(preflightView, definition);
					if (preflightScope.kind === "organization") {
						requireFreshPolicy({ definition, snapshot });
					} else {
						const access = await freshEnvironmentAccess(preflightScope.target);
						const targetSnapshot = snapshotFor(access.grant, access.role);
						requireFreshPolicy({
							definition,
							snapshot: targetSnapshot,
							environment: preflightScope.target.environment,
						});
					}
					const result = await changes.cancel(fresh.id, input.id);
					const view = sanitizeWorkflowChangeView(result, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (view === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (view.action !== definition.action)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const scopeCheck = validateViewAgainstGrant(view, definition);
					if (scopeCheck.kind === "organization") {
						return ensureResultWithinBudget(decorateChangeView({ view, definition, snapshot }));
					}
					const access = await freshEnvironmentAccess(scopeCheck.target);
					const targetSnapshot = snapshotFor(access.grant, access.role);
					return ensureResultWithinBudget(
						decorateChangeView({ view, definition, snapshot: targetSnapshot }),
					);
				}),
		};
	}

	function executeChangeTool() {
		if (!executeInitiallyAvailable || changes === undefined) return undefined;
		const service = changes;
		const executeMethod = service.execute;
		if (typeof executeMethod !== "function") return undefined;
		const execute = executeMethod.bind(service);
		return {
			name: "execute_quotum_change",
			title: "Directly execute an eligible sandbox change",
			description:
				"Directly executes one prepared sandbox proposal that is eligible for direct execution (strictly additive catalog.publish or create-only entities.write) with its id and full 64-character lowercase requestHash. Requires current sandbox execution consent, deployment gates, token scopes and permission. Production changes and other mutations use browser approval and applicable step-up.",
			inputSchema: workflowExecuteChangeInputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			call: (raw: unknown) =>
				runWorkflow(async () => {
					const parsed = workflowExecuteChangeInputSchema.safeParse(raw);
					if (!parsed.success) throw workflowError("INVALID_REQUEST");
					const input: McpWorkflowExecuteChangeInput = parsed.data;
					const fresh = await freshGrant();
					const snapshot = snapshotFor(fresh);
					requireRead(snapshot);
					if (!snapshot.writesEnabled) throw workflowError("MCP_WRITES_DISABLED");
					if (!snapshot.sandboxExecution) throw workflowError("FORBIDDEN");
					const preflight = await changes.get(fresh.id, input.id);
					const preflightView = sanitizeWorkflowChangeView(preflight, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (preflightView === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (preflightView.id !== input.id)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (preflightView.requestHash !== input.requestHash)
						throw workflowError("INVALID_REQUEST");
					const definition = configuredByName.get(preflightView.action);
					if (
						definition === undefined ||
						!definition.directExecutable ||
						definition.scope !== "environment"
					)
						throw workflowError("FORBIDDEN");
					const scope = validateViewAgainstGrant(preflightView, definition);
					if (scope.kind !== "merchant" || scope.target.environment !== "sandbox")
						throw workflowError("FORBIDDEN");
					const access = await freshEnvironmentAccess(scope.target);
					const targetSnapshot = snapshotFor(access.grant, access.role);
					const decision = evaluateWorkflowAction({
						definition,
						snapshot: targetSnapshot,
						environment: "sandbox",
					});
					if (!decision.allowed || !decision.directExecutionAllowed)
						throw workflowError("FORBIDDEN");
					assertDirectExecutionStatus("preflight", preflightView);
					const result = await execute(fresh.id, input.id, input.requestHash);
					const view = sanitizeWorkflowChangeView(result, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (view === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (view.id !== input.id || view.requestHash !== input.requestHash)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (view.action !== definition.action)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const resultScope = validateViewAgainstGrant(view, definition);
					if (
						resultScope.kind !== "merchant" ||
						resultScope.target.projectKey !== scope.target.projectKey ||
						resultScope.target.environment !== "sandbox"
					)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					assertDirectExecutionStatus("result", view);
					return ensureResultWithinBudget(
						decorateChangeView({ view, definition, snapshot: targetSnapshot }),
					);
				}),
		};
	}

	const tools: McpWorkflowToolDescriptor[] = [];
	for (const candidate of [
		listActionsTool,
		getActionTool,
		prepareTool(),
		getChangeTool(),
		listChangesTool(),
		cancelChangeTool(),
		executeChangeTool(),
	]) {
		if (candidate !== undefined) tools.push(candidate);
	}
	return { descriptors: tools };
}
