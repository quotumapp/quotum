import { describe, expect, it } from "bun:test";
import Ajv from "ajv/dist/2020";
import { z } from "zod";
import {
	billingChangeActions,
	webhookChangeActions,
} from "../../src/composition/billing-change-actions";
import { isDirectExecutableAction } from "../../src/composition/billing-change-sandbox";
import {
	browserHandoffActionSchemas,
	MCP_BROWSER_HANDOFF_IDS,
	MCP_BROWSER_HANDOFFS,
	type McpBrowserHandoffId,
} from "../../src/composition/mcp-guidance";
import {
	mcpWorkflowActionByName,
	mcpWorkflowActions,
} from "../../src/composition/mcp-workflow-metadata";
import { merchantMcpReadDescriptors } from "../../src/mcp/merchant-reads";
import { MCP_WORKFLOW_TOOL_NAMES } from "../../src/mcp/workflow-tools";
import type { MerchantEnvironment } from "../../src/platform/contracts";
import { type McpActionPolicy, resolveMcpActionPolicy } from "../../src/platform/mcp/change-policy";
import { managementActions } from "../../src/platform/mcp/management-actions";
import {
	AUTH_ROUTE_COVERAGE,
	BILLING_OPERATION_COVERAGE,
	CONFIGURATION_RESOURCES,
	type Coverage,
	GUIDANCE_READ_TOOL_NAMES,
	PLATFORM_ROUTE_COVERAGE,
} from "../helpers/mcp-workflow-inventory";
import {
	type ListedMcpTool,
	listStdioToolNames,
	openWorkflowRegistration,
	type RegisteredToolCallResult,
	type WorkflowRegistrationSession,
} from "../helpers/mcp-workflow-registration";

type Environment = MerchantEnvironment;

interface PermittedEnvironment {
	readonly environment: Environment;
	readonly permission: string;
	readonly capability: string;
	readonly scope: string;
	readonly stepUpRequired: boolean;
}

interface DiscoveryEntry {
	readonly action: string;
	readonly kind: "mutation" | "read" | "browser";
	readonly callingTool: string;
	readonly title?: string;
	readonly summary?: string;
	readonly scope?: string;
	readonly scopeKind?: string;
	readonly target?: unknown;
	readonly parameters?: readonly string[];
	readonly scopeGroup?: string;
	readonly permission?: unknown;
	readonly permissions?: unknown;
	readonly permittedEnvironments?: readonly PermittedEnvironment[];
	readonly organization?: { permission: string; capability: string; scope: string };
	readonly approvalRequired?: boolean;
	readonly directExecution?: {
		readonly eligible: boolean;
		readonly available: boolean;
		readonly tool?: string;
	};
	readonly stepUp?: {
		readonly required: boolean;
		readonly action: string | null;
		readonly bodyDependent: boolean;
	};
	readonly readOnly?: boolean;
	readonly browserOnly?: boolean;
	readonly completed?: boolean;
	readonly oauthScope?: string;
}

interface DiscoveryPayload {
	readonly organizationSlug: string;
	readonly policy: {
		readonly role: string;
		readonly writesEnabled: boolean;
		readonly managementEnabled: boolean;
		readonly sandboxExecution: boolean;
		readonly readAllowed: boolean;
	};
	readonly counts: { readonly mutation: number; readonly read: number; readonly browser: number };
	readonly total: number;
	readonly actions: readonly DiscoveryEntry[];
}

interface ActionDetail {
	readonly action: string;
	readonly kind: "mutation" | "read" | "browser";
	readonly callingTool: string;
	readonly source?: "billing" | "webhook" | "management";
	readonly scope?: string;
	readonly target?: unknown;
	readonly parameters?: readonly string[];
	readonly scopeGroup?: string;
	readonly permission?: unknown;
	readonly capability?: string;
	readonly permissions?: unknown;
	readonly permittedEnvironments?: readonly PermittedEnvironment[];
	readonly organization?: { permission: string; capability: string; scope: string };
	readonly stepUp?: {
		readonly bodyDependent: boolean;
		readonly action: string | null;
		readonly actionsByBody?: Readonly<Record<string, string>>;
		readonly requiredIn: readonly Environment[];
		readonly description: string;
	};
	readonly approvalPolicy?: {
		readonly browserApprovalRequired: boolean;
		readonly approver: string;
		readonly mcpCanApprove: boolean;
		readonly directExecution: {
			readonly eligible: boolean;
			readonly eligibleEnvironments: readonly Environment[];
			readonly available: boolean;
			readonly tool: string | null;
			readonly requiresScopes: readonly string[];
		};
		readonly stepUp: {
			readonly bodyDependent: boolean;
			readonly action: string | null;
			readonly actionsByBody?: Readonly<Record<string, string>>;
			readonly requiredIn: readonly Environment[];
			readonly description: string;
		};
	};
	readonly inputSchema: Record<string, unknown>;
	readonly readOnly?: boolean;
	readonly title?: string;
	readonly description?: string;
	readonly summary?: string;
	readonly browserOnly?: boolean;
	readonly completed?: boolean;
	readonly oauthScope?: string;
	readonly routeTemplate?: string;
	readonly humanSteps?: readonly string[];
	readonly resumeWith?: readonly string[];
}

type SourceAction =
	| {
			readonly source: "billing";
			readonly scope: "environment";
			readonly descriptor: (typeof billingChangeActions)[number];
	  }
	| {
			readonly source: "webhook";
			readonly scope: "environment";
			readonly descriptor: (typeof webhookChangeActions)[number];
	  }
	| {
			readonly source: "management";
			readonly scope: "organization" | "environment";
			readonly descriptor: (typeof managementActions)[number];
	  };

interface ExpectedPolicy {
	readonly permission: McpActionPolicy["permission"];
	readonly capability: McpActionPolicy["capability"];
	readonly scope: McpActionPolicy["permissionScope"];
	readonly sensitive: boolean;
}

const environmentOrder: readonly Environment[] = ["sandbox", "production"];
const environments: readonly Environment[] = environmentOrder;
const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });

const coverageEntries: ReadonlyArray<readonly [string, Coverage]> = [
	...Object.entries(BILLING_OPERATION_COVERAGE),
	...Object.entries(PLATFORM_ROUTE_COVERAGE),
	...Object.entries(AUTH_ROUTE_COVERAGE),
].map(([key, value]) => [key, value as Coverage] as const);

const phase1MutationActions = new Map<string, string>();
const phase1PreviewActions = new Map<string, string>();
const phase1ReadTools = new Set<string>();
const phase1HandoffIds = new Set<string>();
for (const [key, coverage] of coverageEntries) {
	if (coverage.kind === "read") {
		phase1ReadTools.add(coverage.tool);
		continue;
	}
	if (coverage.kind === "handoff" && "handoffs" in coverage) {
		for (const id of coverage.handoffs) phase1HandoffIds.add(id);
		continue;
	}
	if (coverage.kind !== "action") continue;
	if (coverage.registry === "management") phase1MutationActions.set(coverage.action, key);
	else if (coverage.role === "mutation") phase1MutationActions.set(coverage.action, key);
	else phase1PreviewActions.set(key, coverage.action);
}

const sourceActions = new Map<string, SourceAction>();
for (const descriptor of billingChangeActions)
	sourceActions.set(descriptor.action, {
		source: "billing",
		scope: "environment",
		descriptor,
	});
for (const descriptor of webhookChangeActions)
	sourceActions.set(descriptor.action, {
		source: "webhook",
		scope: "environment",
		descriptor,
	});
for (const descriptor of managementActions)
	sourceActions.set(descriptor.action, {
		source: "management",
		scope: descriptor.target,
		descriptor,
	});

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutSchemaMeta(schema: Record<string, unknown>): Record<string, unknown> {
	const { $schema: _schema, ...rest } = schema;
	return rest;
}

function rawJsonSchema(schema: z.ZodType): Record<string, unknown> {
	return z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" }) as Record<
		string,
		unknown
	>;
}

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
	return withoutSchemaMeta(rawJsonSchema(schema));
}

function parameterArity(schema: Record<string, unknown>): number {
	if (Array.isArray(schema.prefixItems)) return schema.prefixItems.length;
	if (schema.maxItems === 0) return 0;
	throw new Error("Unsupported parameters tuple schema");
}

function sourcePolicy(source: SourceAction, environment?: Environment): McpActionPolicy {
	const target = environment === undefined ? undefined : { environment };
	if (source.source === "management") {
		return resolveMcpActionPolicy({
			registry: "management",
			descriptor: source.descriptor,
			...(target === undefined ? {} : { target }),
		});
	}
	return resolveMcpActionPolicy({
		registry: "billing",
		descriptor: source.descriptor,
		...(target === undefined ? {} : { target }),
	});
}

function expectedPolicy(source: SourceAction, environment?: Environment): ExpectedPolicy {
	const policy = sourcePolicy(source, environment);
	return {
		permission: policy.permission,
		capability: policy.capability,
		scope: policy.permissionScope,
		sensitive: policy.sensitive,
	};
}

function expectedStepUp(source: SourceAction): {
	readonly bodyDependent: boolean;
	readonly action: string | null;
	readonly actionsByBody?: Readonly<Record<string, string>>;
	readonly requiredIn: readonly Environment[];
} {
	const requiredIn =
		source.scope === "organization"
			? []
			: environments.filter((environment) => expectedPolicy(source, environment).sensitive);
	if (source.source === "management") {
		if (source.scope === "organization") return { bodyDependent: false, action: null, requiredIn };
		const raw = source.descriptor.stepUpAction;
		if (typeof raw === "function") {
			const full = raw({ access: "full" });
			const readOnly = raw({ access: "read_only" });
			if (full === null || readOnly === null)
				throw new Error(`Missing body-dependent step-up for ${source.descriptor.action}`);
			return {
				bodyDependent: true,
				action: "body-dependent",
				actionsByBody: { full, read_only: readOnly },
				requiredIn,
			};
		}
		return { bodyDependent: false, action: raw, requiredIn };
	}
	const stepUpAction = sourcePolicy(source, "sandbox").stepUpAction;
	return {
		bodyDependent: false,
		action: typeof stepUpAction === "string" ? stepUpAction : null,
		requiredIn,
	};
}

function prepareBranches(tool: ListedMcpTool): Map<string, Record<string, unknown>> {
	const schema: Record<string, unknown> = isRecord(tool.inputSchema) ? tool.inputSchema : {};
	const props = isRecord(schema.properties) ? schema.properties : {};
	const change = isRecord(props.change) ? props.change : {};
	const variants = Array.isArray(change.anyOf) ? change.anyOf : [change];
	const branches = new Map<string, Record<string, unknown>>();
	for (const variant of variants) {
		if (!isRecord(variant) || !isRecord(variant.properties)) continue;
		const action = variant.properties.action;
		if (isRecord(action) && typeof action.const === "string") {
			branches.set(action.const, variant);
		}
	}
	return branches;
}

function expectToolSchema(tool: ListedMcpTool | undefined, name: string): ListedMcpTool {
	expect(tool, `${name} registered`).toBeDefined();
	if (tool === undefined) throw new Error(`Missing registered tool ${name}`);
	expect(tool.description?.length ?? 0, `${name} description`).toBeGreaterThan(0);
	expect(ajv.validateSchema(tool.inputSchema), `${name} input schema`).toBe(true);
	expect(isRecord(tool.inputSchema) && tool.inputSchema.type, `${name} object schema`).toBe(
		"object",
	);
	return tool;
}

async function listActions(
	session: WorkflowRegistrationSession,
	args: Record<string, unknown> = {},
): Promise<DiscoveryPayload> {
	const result = await session.callTool("list_quotum_actions", args);
	expect(result.isError).toBe(false);
	expect(Buffer.byteLength(result.text, "utf8")).toBeLessThan(100_000);
	return result.json as DiscoveryPayload;
}

async function getAction(
	session: WorkflowRegistrationSession,
	action: string,
	target?: { readonly projectKey: string; readonly environment: Environment },
): Promise<RegisteredToolCallResult> {
	return session.callTool("get_quotum_action", {
		action,
		...(target === undefined ? {} : target),
	});
}

function expectDetail(session: WorkflowRegistrationSession, action: string): Promise<ActionDetail> {
	return getAction(session, action).then((result) => {
		expect(result.isError, action).toBe(false);
		return result.json as ActionDetail;
	});
}

function mutationEntries(payload: DiscoveryPayload): readonly DiscoveryEntry[] {
	return payload.actions.filter((entry) => entry.kind === "mutation");
}

function schemaEnum(schema: unknown, label: string): readonly string[] {
	if (!isRecord(schema) || !Array.isArray(schema.enum))
		throw new Error(`Missing enum for ${label}`);
	return schema.enum.filter((value): value is string => typeof value === "string");
}

function entryNames(entries: readonly DiscoveryEntry[]): readonly string[] {
	return entries.map((entry) => entry.action).sort();
}

function expectSchemaValid(schema: unknown, label: string): void {
	if (!isRecord(schema)) throw new Error(`Invalid JSON Schema for ${label}`);
	expect(ajv.validateSchema(schema), label).toBe(true);
}

function expectSameSchema(actual: unknown, tool: ListedMcpTool | undefined, label: string): void {
	expect(tool, `${label} registered`).toBeDefined();
	if (tool !== undefined) expect(actual, label).toEqual(tool.inputSchema);
}

describe("MCP workflow registration and phase 1 inventory", () => {
	for (const role of ["Owner", "Admin"] as const) {
		it(`registers and discovers every phase 1 read and mutation for ${role}`, async () => {
			const session = await openWorkflowRegistration({
				role,
				sandboxExecution: true,
				sandboxExecutionEnabled: true,
			});
			try {
				expect(phase1PreviewActions.size).toBeGreaterThan(0);
				for (const [operation, action] of phase1PreviewActions) {
					expect(phase1MutationActions.has(action), operation).toBe(true);
				}
				expect([...phase1MutationActions.keys()].sort()).toEqual([...sourceActions.keys()].sort());
				expect([...phase1MutationActions.keys()].sort()).toEqual(
					mcpWorkflowActions.map((definition) => definition.action).sort(),
				);
				expect([...phase1ReadTools]).toEqual(expect.arrayContaining([...GUIDANCE_READ_TOOL_NAMES]));
				expect(phase1ReadTools.has("get_billing_configuration")).toBe(true);

				const tools = await session.listTools();
				const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
				expect(tools.map((tool) => tool.name)).toEqual(
					expect.arrayContaining([...MCP_WORKFLOW_TOOL_NAMES]),
				);
				for (const tool of tools) expectToolSchema(tool, tool.name);
				const supplementalReadTools = [
					"list_projects",
					"get_organization",
					"validate_catalog",
					"compare_catalogs",
					"get_quotum_browser_link",
					"find_api_operations",
					"get_api_operation",
				];
				for (const name of [...phase1ReadTools, ...supplementalReadTools]) {
					expect(toolsByName.has(name), name).toBe(true);
				}

				const payload = await listActions(session);
				expect(payload.organizationSlug).toBe(session.grant.organizationSlug);
				expect(payload.policy).toMatchObject({
					role,
					writesEnabled: true,
					managementEnabled: true,
					sandboxExecution: true,
					readAllowed: true,
				});
				expect(payload.total).toBe(payload.actions.length);
				expect(payload.counts.mutation).toBe(54);
				expect(payload.counts).toEqual({
					mutation: mutationEntries(payload).length,
					read: payload.actions.filter((entry) => entry.kind === "read").length,
					browser: payload.actions.filter((entry) => entry.kind === "browser").length,
				});
				expect(new Set(payload.actions.map((entry) => entry.action)).size).toBe(
					payload.actions.length,
				);
				expect(entryNames(mutationEntries(payload))).toEqual(
					[...phase1MutationActions.keys()].sort(),
				);
				const browserEntries = payload.actions.filter((entry) => entry.kind === "browser");
				expect(entryNames(browserEntries)).toEqual([...MCP_BROWSER_HANDOFF_IDS].sort());
				for (const id of phase1HandoffIds)
					expect(
						browserEntries.some((entry) => entry.action === id),
						id,
					).toBe(true);
				const readEntries = payload.actions.filter((entry) => entry.kind === "read");
				const readNames = new Set(readEntries.map((entry) => entry.action));
				for (const name of [...phase1ReadTools, ...supplementalReadTools]) {
					expect(readNames.has(name), name).toBe(true);
				}
				for (const contractHelper of ["find_api_operations", "get_api_operation"]) {
					expect(sourceActions.has(contractHelper), contractHelper).toBe(false);
					expect(phase1MutationActions.has(contractHelper), contractHelper).toBe(false);
				}
				for (const entry of payload.actions) {
					expect(entry.callingTool.length, entry.action).toBeGreaterThan(0);
					expect(toolsByName.has(entry.callingTool), entry.action).toBe(true);
				}
				expect(session.changeCalls).toHaveLength(0);

				for (const name of [...phase1ReadTools, ...supplementalReadTools])
					expect(toolsByName.get(name)?.annotations?.readOnlyHint, name).toBe(true);
				expect(session.changeCalls).toHaveLength(0);
			} finally {
				await session.close();
			}
		});
	}

	it("matches every discovery entry, detail schema, target, step-up policy and prepare branch", async () => {
		const session = await openWorkflowRegistration({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
		});
		try {
			const tools = await session.listTools();
			const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
			const prepareTool = expectToolSchema(
				toolsByName.get("prepare_quotum_change"),
				"prepare_quotum_change",
			);
			const executeTool = expectToolSchema(
				toolsByName.get("execute_quotum_change"),
				"execute_quotum_change",
			);
			expect(prepareTool.annotations?.readOnlyHint).not.toBe(true);
			expect(executeTool.annotations?.readOnlyHint).not.toBe(true);
			expect(executeTool.inputSchema.required).toEqual(["id", "requestHash"]);
			const payload = await listActions(session);
			const byAction = new Map(payload.actions.map((entry) => [entry.action, entry]));
			const branches = prepareBranches(prepareTool);
			expect(branches.size).toBe(phase1MutationActions.size);
			expect([...branches.keys()].sort()).toEqual([...phase1MutationActions.keys()].sort());

			for (const [action, operation] of phase1MutationActions) {
				const source = sourceActions.get(action);
				if (source === undefined) throw new Error(`Missing source descriptor for ${action}`);
				const definition = mcpWorkflowActionByName.get(action);
				if (definition === undefined) throw new Error(`Missing workflow definition for ${action}`);
				expect(definition.source, action).toBe(source.source);
				expect(definition.scope, action).toBe(source.scope);
				expect(operation.length, action).toBeGreaterThan(0);

				const entry = byAction.get(action);
				if (entry === undefined) throw new Error(`Missing discovery entry for ${action}`);
				expect(entry.kind, action).toBe("mutation");
				expect(entry.callingTool, action).toBe("prepare_quotum_change");
				expect(entry.parameters, action).toEqual([...definition.metadata.parameters]);
				expect(entry.scopeGroup, action).toBe(definition.scopeGroup);
				const branch = branches.get(action);
				if (branch === undefined) throw new Error(`Missing prepare branch for ${action}`);
				const branchProps = branch.properties;
				if (!isRecord(branchProps)) throw new Error(`Invalid prepare branch for ${action}`);
				expect(branch.type, action).toBe("object");
				expect(branch.additionalProperties, action).toBe(false);
				expect(branch.required, action).toEqual(["action", "parameters", "body"]);

				const detail = await expectDetail(session, action);
				expect(detail.kind, action).toBe("mutation");
				expect(detail.source, action).toBe(source.source);
				expect(detail.scope, action).toBe(source.scope);
				expect(detail.callingTool, action).toBe("prepare_quotum_change");
				expect(detail.parameters, action).toEqual([...definition.metadata.parameters]);
				expect(detail.scopeGroup, action).toBe(definition.scopeGroup);

				const expectedParameters = jsonSchema(source.descriptor.parameters);
				const expectedBody = jsonSchema(source.descriptor.body);
				expect(branchProps.parameters, action).toEqual(expectedParameters);
				expect(branchProps.body, action).toEqual(expectedBody);
				expect(entry.parameters, action).toHaveLength(parameterArity(expectedParameters));
				expect(detail.parameters, action).toHaveLength(parameterArity(expectedParameters));
				const inputProps = detail.inputSchema.properties;
				if (!isRecord(inputProps)) throw new Error(`Missing input properties for ${action}`);
				const changeSchema = inputProps.change;
				if (!isRecord(changeSchema)) throw new Error(`Missing change schema for ${action}`);
				expect(changeSchema, action).toEqual(branch);
				expect(changeSchema.properties, action).toEqual(
					expect.objectContaining({
						action: { type: "string", const: action },
						parameters: expectedParameters,
						body: expectedBody,
					}),
				);
				expectSchemaValid(detail.inputSchema, `detail schema ${action}`);

				const stepUp = expectedStepUp(source);
				const directEligible = source.source === "billing" && isDirectExecutableAction(action);
				const directAvailable =
					directEligible &&
					source.scope === "environment" &&
					payload.policy.sandboxExecution &&
					detail.permittedEnvironments?.some((item) => item.environment === "sandbox") === true;
				expect(definition.directExecutable, action).toBe(directEligible);
				const detailEnvironments = source.scope === "organization" ? [] : environments;
				const requiredIn = detailEnvironments.filter((environment) =>
					stepUp.requiredIn.includes(environment),
				);
				const stepUpRequired =
					detailEnvironments.length === 0
						? false
						: requiredIn.length === detailEnvironments.length
							? true
							: requiredIn.length === 0
								? false
								: null;
				expect(detail.stepUp, action).toMatchObject({
					bodyDependent: stepUp.bodyDependent,
					action: stepUp.action,
					...(stepUp.actionsByBody === undefined ? {} : { actionsByBody: stepUp.actionsByBody }),
					required: stepUpRequired,
					requiredIn: stepUp.requiredIn,
				});
				expect(detail.stepUp?.actionsByBody, action).toEqual(stepUp.actionsByBody);
				expect(detail.stepUp?.description.length ?? 0, action).toBeGreaterThan(0);
				expect(detail.approvalPolicy?.mcpCanApprove, action).toBe(false);
				expect(detail.approvalPolicy?.stepUp, action).toMatchObject({
					bodyDependent: stepUp.bodyDependent,
					action: stepUp.action,
					...(stepUp.actionsByBody === undefined ? {} : { actionsByBody: stepUp.actionsByBody }),
					requiredIn,
				});
				expect(detail.approvalPolicy?.stepUp.description.length ?? 0, action).toBeGreaterThan(0);
				if (source.scope === "organization") {
					const policy = expectedPolicy(source);
					expect(detail.target, action).toEqual({ kind: "organization" });
					expect(entry.permittedEnvironments ?? [], action).toEqual([]);
					expect(detail.permittedEnvironments ?? [], action).toEqual([]);
					expect(detail.permissions, action).toEqual({ organization: policy.permission });
					expect(detail.permission, action).toBe(policy.permission);
					expect(detail.capability, action).toBe(policy.capability);
					expect(detail.organization, action).toEqual({
						permission: policy.permission,
						capability: policy.capability,
						scope: policy.scope,
					});
					expect(entry.organization, action).toEqual(detail.organization);
					expect(inputProps, action).not.toHaveProperty("projectKey");
					expect(inputProps, action).not.toHaveProperty("environment");
					expect(detail.approvalPolicy?.stepUp.requiredIn, action).toEqual([]);
					expect(detail.approvalPolicy?.directExecution, action).toMatchObject({
						eligible: false,
						available: false,
					});
					expect(entry.directExecution, action).toMatchObject({
						eligible: false,
						available: false,
					});
				} else {
					const policyByEnvironment = new Map(
						environments.map((environment) => [environment, expectedPolicy(source, environment)]),
					);
					expect(detail.target, action).toEqual({
						kind: "environment",
						projectKey: "required",
						environment: "required",
					});
					expect(detail.permittedEnvironments, action).toEqual(
						environments.map((environment) => {
							const policy = policyByEnvironment.get(environment);
							if (policy === undefined) throw new Error("Missing policy");
							return {
								environment,
								permission: policy.permission,
								capability: policy.capability,
								scope: policy.scope,
								stepUpRequired: policy.sensitive,
							};
						}),
					);
					expect(entry.permittedEnvironments, action).toEqual(detail.permittedEnvironments);
					expect(detail.permissions, action).toEqual(
						Object.fromEntries(
							environments.map((environment) => [
								environment,
								policyByEnvironment.get(environment)?.permission,
							]),
						),
					);
					expect(entry.permissions, action).toEqual(detail.permissions);
					expect(inputProps, action).toHaveProperty("projectKey");
					expect(inputProps, action).toHaveProperty("environment");
					expect(detail.inputSchema.required, action).toEqual(
						expect.arrayContaining(["requestKey", "reason", "change", "projectKey", "environment"]),
					);
					expect(detail.approvalPolicy?.stepUp.requiredIn, action).toEqual(requiredIn);
					expect(detail.approvalPolicy?.directExecution, action).toMatchObject({
						eligible: directEligible,
						available: directAvailable,
						...(directAvailable ? { tool: "execute_quotum_change" } : {}),
					});
					expect(entry.directExecution, action).toMatchObject({
						eligible: directEligible,
						available: directAvailable,
						...(directAvailable ? { tool: "execute_quotum_change" } : {}),
					});
				}
				expect(entry.stepUp, action).toMatchObject({
					required: stepUpRequired,
					action: stepUp.action,
					bodyDependent: stepUp.bodyDependent,
				});
				expect(entry.permissions, action).toEqual(detail.permissions);
				expect(entry.permission, action).toEqual(detail.permission);
			}
			const timeoutDetail = await expectDetail(session, "organizations.session-timeout.update");
			expect(timeoutDetail).toMatchObject({
				action: "organizations.session-timeout.update",
				kind: "mutation",
				source: "management",
				scope: "organization",
				parameters: [],
				scopeGroup: "quotum.management",
				target: { kind: "organization" },
				permission: "team.manage",
				capability: "team.manage",
				organization: {
					permission: "team.manage",
					capability: "team.manage",
					scope: "quotum.management",
				},
				approvalRequired: true,
				browserApprovalRequired: true,
				stepUp: { required: false, action: null, requiredIn: [] },
				directExecution: { eligible: false, available: false, tool: null },
			});
			const timeoutInput = timeoutDetail.inputSchema as {
				properties?: Record<string, Record<string, unknown>>;
				required?: string[];
			};
			expect(timeoutInput.required).toEqual(
				expect.arrayContaining(["requestKey", "reason", "change"]),
			);
			expect(timeoutInput.required).not.toContain("projectKey");
			expect(timeoutInput.required).not.toContain("environment");
			const timeoutChange = timeoutInput.properties?.change ?? {};
			expect(JSON.stringify(timeoutChange)).toContain("organizations.session-timeout.update");
			expect(JSON.stringify(timeoutChange)).toContain("idleTimeoutMinutes");
			expect(JSON.stringify(timeoutChange)).toContain("10080");
			for (const entry of payload.actions.filter((item) => item.kind === "read")) {
				const detail = await expectDetail(session, entry.action);
				expect(detail.kind, entry.action).toBe("read");
				expect(detail.callingTool, entry.action).toBe(entry.action);
				expectSameSchema(detail.inputSchema, toolsByName.get(entry.action), entry.action);
				expect(toolsByName.get(entry.action)?.annotations?.readOnlyHint).toBe(true);
				expect(detail.description?.length ?? 0, entry.action).toBeGreaterThan(0);
				expect(detail.title?.length ?? 0, entry.action).toBeGreaterThan(0);
				if (entry.action === "get_billing_configuration") {
					const properties = isRecord(detail.inputSchema.properties)
						? detail.inputSchema.properties
						: {};
					const resourceSchema = isRecord(properties.resource) ? properties.resource : {};
					expect([...schemaEnum(resourceSchema, "resource")].sort()).toEqual(
						[...CONFIGURATION_RESOURCES].sort(),
					);
				}
			}
			for (const entry of payload.actions.filter((item) => item.kind === "browser")) {
				const id = entry.action as McpBrowserHandoffId;
				const detail = await expectDetail(session, id);
				const definition = MCP_BROWSER_HANDOFFS[id];
				expect(detail.kind, id).toBe("browser");
				expect(detail.callingTool, id).toBe("get_quotum_browser_link");
				expect(detail.inputSchema, id).toEqual(rawJsonSchema(browserHandoffActionSchemas[id]));
				expectSchemaValid(detail.inputSchema, `browser ${id}`);
				expect(detail.routeTemplate, id).toBe(definition.routeTemplate);
				expect(detail.permission, id).toEqual(definition.permission);
				expect(detail.target, id).toBe(definition.target);
				expect(entry.callingTool, id).toBe("get_quotum_browser_link");
				expect(entry.target, id).toBe(definition.target);
				expect(entry.permission, id).toEqual(definition.permission);
				expect(entry.oauthScope, id).toBe(definition.scope);
				expect(entry.scope, id).toBe(definition.scope);
				expect(entry.scopeKind, id).toBe(
					definition.target === "environment" ? "environment" : "organization",
				);
			}
			expect(session.changeCalls).toHaveLength(0);
			const prepared = await session.callTool("prepare_quotum_change", {
				requestKey: "synthetic-request-1",
				reason: "Create a synthetic project",
				change: {
					action: "projects.create",
					parameters: [],
					body: { name: "Synthetic Project", key: "synthetic-project" },
				},
			});
			expect(prepared.isError).toBe(false);
			const view = prepared.json as Record<string, unknown>;
			expect(view).toMatchObject({
				id: "55555555-5555-4555-8555-555555555555",
				action: "projects.create",
				parameters: [],
				reason: "Create a synthetic project",
				scope: { kind: "organization", organizationSlug: "acme" },
				status: "pending",
				requestHash: "a".repeat(64),
			});
			expect(session.changeCalls).toEqual([
				{
					method: "prepare",
					authorizationId: session.grant.id,
					input: {
						action: "projects.create",
						parameters: [],
						body: { name: "Synthetic Project", key: "synthetic-project" },
						requestKey: "synthetic-request-1",
						reason: "Create a synthetic project",
					},
				},
			]);
			const listedChanges = await session.callTool("list_quotum_changes", {});
			expect(listedChanges.isError).toBe(false);
			expect(listedChanges.json).toMatchObject({ changes: [], count: 0 });
			for (const name of ["get_quotum_change", "cancel_quotum_change"]) {
				const call = await session.callTool(name, {
					id: "55555555-5555-4555-8555-555555555555",
				});
				expect(call.isError, name).toBe(true);
				expect(call.json, name).toMatchObject({ error: { code: "NOT_FOUND", status: 404 } });
			}
		} finally {
			await session.close();
		}
	});

	it("caps tools, actions, permissions and handoff schemas by role and target", async () => {
		const owner = await openWorkflowRegistration({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
		});
		try {
			const ownerPayload = await listActions(owner);
			const ownerBrowser = ownerPayload.actions
				.filter((entry) => entry.kind === "browser")
				.map((entry) => entry.action)
				.sort();
			expect(ownerBrowser).toEqual([...MCP_BROWSER_HANDOFF_IDS].sort());
			const ownerMutation = ownerPayload.actions
				.filter((entry) => entry.kind === "mutation")
				.map((entry) => entry.action)
				.sort();
			expect(ownerMutation).toEqual([...phase1MutationActions.keys()].sort());
			for (const entry of ownerPayload.actions) {
				if (entry.kind !== "mutation") continue;
				const source = sourceActions.get(entry.action);
				if (source === undefined || source.scope === "organization") continue;
				expect(
					entry.permittedEnvironments?.map((item) => item.environment),
					entry.action,
				).toEqual([...environments]);
			}
			const ownerTools = await owner.listTools();
			const ownerBrowserTool = ownerTools.find((tool) => tool.name === "get_quotum_browser_link");
			const ownerBrowserProps = isRecord(ownerBrowserTool?.inputSchema.properties)
				? ownerBrowserTool.inputSchema.properties
				: {};
			expect(schemaEnum(ownerBrowserProps.action, "owner browser action").slice().sort()).toEqual(
				ownerBrowser,
			);
			expect(
				(
					await getAction(owner, "catalog.publish", {
						projectKey: "app",
						environment: "production",
					})
				).isError,
			).toBe(false);
		} finally {
			await owner.close();
		}

		const developer = await openWorkflowRegistration({
			role: "Developer",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
		});
		try {
			const payload = await listActions(developer);
			const mutations = mutationEntries(payload);
			expect(mutations.map((entry) => entry.action)).toEqual(
				expect.arrayContaining([
					"catalog.publish",
					"projects.create",
					"credentials.rotate",
					"webhooks.endpoints.create",
				]),
			);
			for (const excluded of [
				"contracts.publish",
				"entities.write",
				"team.invitations.create",
				"organizations.session-timeout.update",
			]) {
				expect(
					mutations.some((entry) => entry.action === excluded),
					excluded,
				).toBe(false);
			}
			for (const entry of mutations) {
				for (const permitted of entry.permittedEnvironments ?? []) {
					expect(permitted.environment, entry.action).toBe("sandbox");
				}
				expect(entry.stepUp?.required, entry.action).toBe(entry.action === "pricing.execute");
			}
			const browser = payload.actions.filter((entry) => entry.kind === "browser");
			expect(browser.some((entry) => entry.action === "team.manage")).toBe(false);
			expect(browser.some((entry) => entry.action === "payment_setup.open")).toBe(false);
			for (const entry of browser) {
				for (const permitted of entry.permittedEnvironments ?? []) {
					expect(permitted.environment, entry.action).toBe("sandbox");
				}
			}
			const readNames = payload.actions
				.filter((entry) => entry.kind === "read")
				.map((entry) => entry.action);
			expect(readNames).toContain("validate_catalog");
			expect(readNames).toContain("prepare_catalog_promotion");
			expect(readNames).not.toContain("get_billing_configuration");
			const tools = await developer.listTools();
			const browserTool = tools.find((tool) => tool.name === "get_quotum_browser_link");
			const browserProps = isRecord(browserTool?.inputSchema.properties)
				? browserTool.inputSchema.properties
				: {};
			expect(schemaEnum(browserProps.action, "developer browser action").slice().sort()).toEqual(
				browser.map((entry) => entry.action).sort(),
			);
			const productionCatalog = await getAction(developer, "catalog.publish", {
				projectKey: "app",
				environment: "production",
			});
			expect(productionCatalog.isError).toBe(true);
			expect(productionCatalog.json).toMatchObject({
				error: { code: "NOT_FOUND", status: 404 },
			});
			const sandboxCatalog = await getAction(developer, "catalog.publish", {
				projectKey: "app",
				environment: "sandbox",
			});
			expect(sandboxCatalog.isError).toBe(false);
			const sandboxDetail = sandboxCatalog.json as ActionDetail;
			expect(sandboxDetail.permittedEnvironments?.map((item) => item.environment)).toEqual([
				"sandbox",
			]);
			expect(sandboxDetail.approvalPolicy?.stepUp.requiredIn).toEqual([]);
			const hiddenCredential = await getAction(developer, "credentials.rotate", {
				projectKey: "app",
				environment: "production",
			});
			expect(hiddenCredential.isError).toBe(true);
		} finally {
			await developer.close();
		}

		const operator = await openWorkflowRegistration({
			role: "Operator",
			sandboxExecution: true,
		});
		try {
			const payload = await listActions(operator);
			expect(
				mutationEntries(payload)
					.map((entry) => entry.action)
					.sort(),
			).toEqual(["events.replay", "projections.retry"]);
			const browser = payload.actions
				.filter((entry) => entry.kind === "browser")
				.map((entry) => entry.action)
				.sort();
			expect(browser).toEqual([
				"account.mcp_connections",
				"account.organization",
				"account.sign_in",
			]);
			const readNames = payload.actions
				.filter((entry) => entry.kind === "read")
				.map((entry) => entry.action);
			expect(readNames).not.toContain("get_billing_configuration");
			expect(readNames).not.toContain("validate_catalog");
			expect(readNames).not.toContain("prepare_catalog_promotion");
			const tools = await operator.listTools();
			expect(tools.map((tool) => tool.name)).not.toContain("execute_quotum_change");
			const browserTool = tools.find((tool) => tool.name === "get_quotum_browser_link");
			const browserProps = isRecord(browserTool?.inputSchema.properties)
				? browserTool.inputSchema.properties
				: {};
			expect(schemaEnum(browserProps.action, "operator browser action").slice().sort()).toEqual(
				browser,
			);
			for (const action of [
				"credentials.rotate",
				"team.invitations.create",
				"get_billing_configuration",
			]) {
				const call = await getAction(operator, action);
				expect(call.isError, action).toBe(true);
				expect(call.json, action).toMatchObject({
					error: { code: "NOT_FOUND", status: 404 },
				});
			}
			expect((await getAction(operator, "events.replay")).isError).toBe(false);
		} finally {
			await operator.close();
		}

		const viewer = await openWorkflowRegistration({ role: "Viewer" });
		try {
			const payload = await listActions(viewer);
			expect(mutationEntries(payload)).toEqual([]);
			const browser = payload.actions
				.filter((entry) => entry.kind === "browser")
				.map((entry) => entry.action)
				.sort();
			expect(browser).toEqual([
				"account.mcp_connections",
				"account.organization",
				"account.sign_in",
			]);
			const tools = await viewer.listTools();
			const names = tools.map((tool) => tool.name);
			for (const tool of [
				"prepare_quotum_change",
				"get_quotum_change",
				"list_quotum_changes",
				"cancel_quotum_change",
				"execute_quotum_change",
			]) {
				expect(names, tool).not.toContain(tool);
			}
			expect(names).toEqual(
				expect.arrayContaining([
					"list_quotum_actions",
					"get_quotum_action",
					"get_quotum_browser_link",
				]),
			);
			for (const action of [
				"credentials.rotate",
				"credentials.revoke",
				"webhooks.endpoints.create",
				"organizations.session-timeout.update",
			]) {
				const call = await getAction(viewer, action);
				expect(call.isError, action).toBe(true);
			}
		} finally {
			await viewer.close();
		}
	});

	it("keeps workflow, guidance and merchant-only reads out of stdio registration", async () => {
		const names = new Set(await listStdioToolNames());
		for (const tool of [
			...MCP_WORKFLOW_TOOL_NAMES,
			...merchantMcpReadDescriptors
				.map((descriptor) => descriptor.tool)
				.filter((name) => name !== "get_usage_series"),
			"get_quotum_browser_link",
			"get_organization",
			"validate_catalog",
			"find_api_operations",
		]) {
			expect(names.has(tool), tool).toBe(false);
		}
		expect(names.has("get_usage_series")).toBe(true);
		expect(names.has("check_usage")).toBe(true);
	});
});
