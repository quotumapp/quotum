import { z } from "zod";
import type { McpReadToolDescriptor } from "../mcp/read-inventory";
import type { McpTarget } from "../mcp/target";
import type { MerchantConfig } from "../platform/config";
import type { MerchantEnvironment, MerchantRole } from "../platform/contracts";
import {
	availableMcpBrowserHandoffs,
	browserHandoffActionSchemas,
	type McpBrowserHandoffDefinition,
} from "./mcp-guidance-handoffs";
import { boundedText, isRecord } from "./mcp-workflow-guards";
import type { McpWorkflowActionDefinition } from "./mcp-workflow-metadata";
import {
	type McpWorkflowGrant,
	type McpWorkflowPermissionSnapshot,
	workflowActionAllowedEnvironments,
	workflowOrganizationActionAllowed,
} from "./mcp-workflow-policy";
import { mutationDetail } from "./mcp-workflow-presentation";
import { workflowJsonSchema } from "./mcp-workflow-schemas";
import { workflowError } from "./mcp-workflow-views";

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

export function readToolList(
	source: readonly McpReadToolDescriptor[] | (() => readonly McpReadToolDescriptor[]) | undefined,
): readonly McpReadToolDescriptor[] {
	if (source === undefined) return [];
	return typeof source === "function" ? source() : source;
}

export function readToolName(tool: McpReadToolDescriptor): string | null {
	if (typeof tool.name !== "string") return null;
	const name = tool.name.trim();
	if (name.length === 0 || name.length > 120) return null;
	return name;
}

function readToolTitle(name: string, tool: McpReadToolDescriptor): string {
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

function readToolDescription(name: string, tool: McpReadToolDescriptor): string {
	if (typeof tool.description === "string" && tool.description.trim().length > 0)
		return boundedText(normalizeUserText(tool.description), 2000);
	return `Read-only tool ${name}.`;
}

function readToolInputJsonSchema(tool: McpReadToolDescriptor): Record<string, unknown> {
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
	tools: readonly McpReadToolDescriptor[],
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

function freshReadToolAvailable(name: string, snapshot: McpWorkflowPermissionSnapshot): boolean {
	if (name === "get_billing_configuration")
		return snapshot.writesEnabled && snapshot.permissions.includes("operations.write");
	return true;
}

export function readToolEntries(input: {
	readonly tools: readonly McpReadToolDescriptor[];
	readonly snapshot: McpWorkflowPermissionSnapshot;
}): McpReadToolDescriptor[] {
	const result: McpReadToolDescriptor[] = [];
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

export function browserHandoffDefinitions(input: {
	readonly tools: readonly McpReadToolDescriptor[];
	readonly grant: McpWorkflowGrant;
	readonly role: MerchantRole;
	readonly tokenScopes: readonly string[];
	readonly config: MerchantConfig;
	readonly environment?: MerchantEnvironment;
}): readonly McpBrowserHandoffDefinition[] {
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

export function browserEntryCompact(input: {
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

function readToolDetail(
	tool: McpReadToolDescriptor,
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

export function readToolCompact(tool: McpReadToolDescriptor, name: string) {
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

export function discoveryEntryMatchesQuery(entry: Record<string, unknown>, query: string): boolean {
	const needle = query.toLowerCase();
	return [entry.action, entry.title, entry.summary].some(
		(value) => typeof value === "string" && value.toLowerCase().includes(needle),
	);
}

export function discoveryCounts(entries: readonly Record<string, unknown>[]) {
	const counts = { mutation: 0, read: 0, browser: 0 };
	for (const entry of entries) {
		if (entry.kind === "mutation") counts.mutation += 1;
		else if (entry.kind === "read") counts.read += 1;
		else if (entry.kind === "browser") counts.browser += 1;
	}
	return counts;
}

export function compactDiscoveryEntry(entry: Record<string, unknown>): Record<string, unknown> {
	const base = {
		action: entry.action,
		kind: entry.kind,
		title: entry.title,
		callingTool: entry.callingTool,
	};
	if (entry.kind === "mutation")
		return {
			...base,
			scope: entry.scope,
			approvalMode: entry.approvalMode,
		};
	if (entry.kind === "browser") return { ...base, scope: entry.scope };
	return base;
}

export async function resolveActionForRead(input: {
	readonly configuredByName: ReadonlyMap<string, McpWorkflowActionDefinition>;
	readonly changesAvailable: boolean;
	readonly tokenScopes: readonly string[];
	readonly config: MerchantConfig;
	readonly grant: McpWorkflowGrant;
	readonly action: string;
	readonly target?: McpTarget;
	readonly snapshot: McpWorkflowPermissionSnapshot;
	readonly tools: readonly McpReadToolDescriptor[];
}): Promise<Record<string, unknown>> {
	const {
		configuredByName,
		changesAvailable,
		tokenScopes,
		config,
		grant,
		action,
		target,
		snapshot,
		tools,
	} = input;
	const definition = configuredByName.get(action);
	if (definition !== undefined && changesAvailable) {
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
