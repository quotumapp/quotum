import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import Ajv from "ajv/dist/2020";
import { z } from "zod";
import {
	browserHandoffActionSchemas,
	MCP_BROWSER_HANDOFFS,
} from "../../src/composition/mcp-guidance";
import {
	createMcpWorkflowTools,
	type McpWorkflowAuthorizationSource,
	type McpWorkflowChanges,
	type McpWorkflowGrant,
	type McpWorkflowReadTool,
} from "../../src/composition/mcp-workflow";
import { mcpWorkflowActions } from "../../src/composition/mcp-workflow-metadata";
import { merchantMcpReadDescriptors } from "../../src/mcp/merchant-reads";
import { maxResultBytes } from "../../src/mcp/results";
import {
	McpWorkflowToolError,
	type McpWorkflowTools,
	registerMcpWorkflowTools,
} from "../../src/mcp/workflow-tools";
import type { MerchantConfig } from "../../src/platform/config";
import type {
	MerchantEnvironment,
	MerchantRole,
	MerchantScope,
} from "../../src/platform/contracts";
import type { McpAuthorizations } from "../../src/platform/mcp/authorization";
import type { McpChanges } from "../../src/platform/mcp/changes";
import {
	MCP_MANAGEMENT_SCOPE,
	MCP_PERMISSIONS,
	MCP_READ_SCOPE,
	MCP_SANDBOX_EXECUTE_SCOPE,
	MCP_WRITE_SCOPE,
} from "../../src/platform/mcp/permissions";
import { MerchantError } from "../../src/platform/security";
import { BillingApiError } from "../../src/sdk/index";

const CORE_READ_TOOL_NAMES = [
	"list_projects",
	"get_project_stats",
	"find_customer",
	"get_customer_overview",
	"get_controls",
	"get_balance",
	"check_usage",
	"get_usage_operation",
	"list_usage_events",
	"list_invoices",
	"get_invoice",
	"list_projection_jobs",
	"list_store_events",
	"get_store_event",
	"get_catalog",
	"get_stripe_catalog",
	"get_provider_capabilities",
	"get_available_actions",
] as const;

const GUIDANCE_READ_TOOL_NAMES = [
	"get_environment_readiness",
	"list_connections",
	"get_credential_status",
	"list_team",
	"get_provisioning_operation",
	"prepare_catalog_promotion",
] as const;

const organizationSlug = "acme";
const principalId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const authorizationId = "33333333-3333-4333-8333-333333333333";
const allRoles: readonly MerchantRole[] = ["Owner", "Admin", "Developer", "Operator", "Viewer"];
const allScopes = [
	MCP_READ_SCOPE,
	"offline_access",
	MCP_WRITE_SCOPE,
	MCP_MANAGEMENT_SCOPE,
	MCP_SANDBOX_EXECUTE_SCOPE,
] as const;
const target = { projectKey: "app", environment: "sandbox" as const };
const changesCompatible: (service: McpChanges) => McpWorkflowChanges = (service) => service;
const authorizationsCompatible: (source: McpAuthorizations) => McpWorkflowAuthorizationSource = (
	source,
) => source;
const production = { projectKey: "app", environment: "production" as const };

function makeConfig(
	overrides: { readonly writesEnabled?: boolean; readonly sandboxExecutionEnabled?: boolean } = {},
): MerchantConfig {
	return {
		origin: "https://app.example.test",
		publicUrl: "https://example.test",
		projectLimit: 5,
		organizationLimit: 5,
		signupEnabled: true,
		secret: "synthetic-test-secret",
		termsVersion: "test",
		privacyVersion: "test",
		google: null,
		email: null,
		testMode: true,
		mcp: {
			origin: "https://api.example.test",
			writesEnabled: overrides.writesEnabled ?? true,
			sandboxExecutionEnabled: overrides.sandboxExecutionEnabled ?? false,
		},
	};
}

function makeGrant(
	role: MerchantRole,
	overrides: {
		readonly permissions?: readonly string[] | null;
		readonly scopes?: readonly string[];
		readonly sandboxExecution?: boolean;
	} = {},
): McpWorkflowGrant {
	return {
		id: authorizationId,
		principal_id: principalId,
		organization_id: organizationId,
		organizationSlug,
		scopes: [...(overrides.scopes ?? allScopes)],
		permissions: overrides.permissions === undefined ? [...MCP_PERMISSIONS] : overrides.permissions,
		sandbox_execution: overrides.sandboxExecution ?? false,
		member: { role },
	};
}

function humanize(name: string): string {
	return name
		.split(/[_-]+/u)
		.filter(Boolean)
		.map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
		.join(" ");
}

function fullReadInventory(): McpWorkflowReadTool[] {
	const tools: McpWorkflowReadTool[] = [];
	for (const name of CORE_READ_TOOL_NAMES)
		tools.push({
			name,
			title: humanize(name),
			description: `Synthetic read tool ${name} for inventory assertions.`,
			inputSchema: z.strictObject({}),
		});
	tools.push(
		{
			name: "find_api_operations",
			title: "Find API operations",
			description: "Discovery-only generated contract search tool.",
			inputSchema: z.strictObject({ query: z.string().max(200).optional() }),
		},
		{
			name: "get_api_operation",
			title: "Get API operation",
			description: "Discovery-only generated contract operation reader tool.",
			inputSchema: z.strictObject({ operationId: z.string() }),
		},
	);
	for (const descriptor of merchantMcpReadDescriptors)
		tools.push({
			name: descriptor.tool,
			title: descriptor.title,
			description: descriptor.description,
			inputSchema: descriptor.inputSchema,
		});
	for (const name of [...GUIDANCE_READ_TOOL_NAMES, "get_organization", "compare_catalogs"])
		tools.push({
			name,
			title: humanize(name),
			description: `Synthetic guidance read tool ${name}.`,
			inputSchema: z.strictObject({}),
		});
	tools.push(
		{
			name: "get_quotum_browser_link",
			title: "Get browser link",
			description: "Returns one allowlisted browser handoff link.",
			inputSchema: z.strictObject({
				action: z.string(),
				projectKey: z.string().optional(),
				environment: z.enum(["sandbox", "production"]).optional(),
				operationId: z.uuid().optional(),
			}),
		},
		{
			name: "get_billing_configuration",
			title: "Billing configuration",
			description: "Reads billing configuration resources for operations.write.",
			inputSchema: z.strictObject({ resource: z.string(), parameters: z.array(z.string()) }),
		},
		...["get_mcp_capabilities", "get_billing_change", "list_billing_changes"].map((name) => ({
			name,
			title: `Legacy ${name}`,
			description: `Legacy or lifecycle alias ${name} that discovery must exclude.`,
			inputSchema: z.strictObject({}),
		})),
	);
	return tools;
}

interface StoredChange {
	readonly id: string;
	readonly action: string;
	readonly parameters: string[];
	readonly reason: string;
	readonly requestHash: string;
	readonly target?: { readonly projectKey: string; readonly environment: MerchantEnvironment };
	readonly body: unknown;
	status: string;
	result?: unknown;
}

interface FakeChanges {
	readonly api: McpWorkflowChanges;
	readonly calls: Array<{ readonly method: string; readonly args: readonly unknown[] }>;
	readonly state: Map<string, StoredChange>;
	readonly executeCalls: string[];
	failOn?: Partial<Record<keyof McpWorkflowChanges, unknown>>;
	rawViewHook?: (view: Record<string, unknown>, change: StoredChange) => Record<string, unknown>;
	directEligibleHook?: (change: StoredChange) => boolean;
	beforeExecuteHook?: (change: StoredChange) => void;
}

function hashOf(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function defaultDirectEligible(change: StoredChange): boolean {
	return (
		change.target?.environment === "sandbox" &&
		(change.action === "catalog.publish" || change.action === "entities.write")
	);
}

function createFakeChanges(): FakeChanges {
	const state = new Map<string, StoredChange>();
	const calls: Array<{ readonly method: string; readonly args: readonly unknown[] }> = [];
	const executeCalls: string[] = [];
	const fake: FakeChanges = {
		calls,
		state,
		executeCalls,
		api: {
			async prepare(authId, changeTarget, input) {
				calls.push({
					method: "prepare",
					args: [authId, changeTarget, input],
				});
				if (fake.failOn?.prepare !== undefined) throw fake.failOn.prepare;
				const id = crypto.randomUUID();
				const hash = hashOf({ input, target: changeTarget });
				const change: StoredChange = {
					id,
					action: input.action,
					parameters: [...input.parameters],
					reason: input.reason,
					requestHash: hash,
					...(changeTarget === undefined ? {} : { target: changeTarget }),
					body: input.body,
					status: "pending",
				};
				state.set(id, change);
				return viewOf(change);
			},
			async get(authId, id) {
				calls.push({ method: "get", args: [authId, id] });
				if (fake.failOn?.get !== undefined) throw fake.failOn.get;
				const change = state.get(id);
				if (!change) throw new MerchantError("NOT_FOUND", "synthetic raw not found secret", 404);
				return viewOf(change);
			},
			async list(authId) {
				calls.push({ method: "list", args: [authId] });
				if (fake.failOn?.list !== undefined) throw fake.failOn.list;
				return [...state.values()].map((change) => viewOf(change));
			},
			async cancel(authId, id) {
				calls.push({ method: "cancel", args: [authId, id] });
				if (fake.failOn?.cancel !== undefined) throw fake.failOn.cancel;
				const change = state.get(id);
				if (!change) throw new MerchantError("NOT_FOUND", "synthetic raw cancel secret", 404);
				change.status = "cancelled";
				return viewOf(change);
			},
			async execute(authId, id, requestHash) {
				calls.push({ method: "execute", args: [authId, id, requestHash] });
				if (fake.failOn?.execute !== undefined) throw fake.failOn.execute;
				const change = state.get(id);
				if (!change) throw new MerchantError("NOT_FOUND", "synthetic raw execute secret", 404);
				if (change.requestHash !== requestHash)
					throw new MerchantError("ACTION_MISMATCH", "synthetic raw hash secret", 409);
				if (fake.beforeExecuteHook !== undefined) {
					fake.beforeExecuteHook(change);
					if (change.status !== "pending") return viewOf(change);
				}
				executeCalls.push(id);
				change.status = "completed";
				change.result = {
					status: 200,
					body: { success: true, data: { applied: true } },
				};
				return viewOf(change);
			},
		},
	};
	function viewOf(change: StoredChange): Record<string, unknown> {
		const scope = change.target
			? {
					kind: "merchant",
					organizationSlug,
					projectKey: change.target.projectKey,
					environment: change.target.environment,
				}
			: { kind: "organization", organizationSlug };
		const directEligible =
			change.status === "pending"
				? (fake.directEligibleHook?.(change) ?? defaultDirectEligible(change))
				: false;
		const view: Record<string, unknown> = {
			id: change.id,
			action: change.action,
			parameters: [...change.parameters],
			reason: change.reason,
			scope,
			requestHash: change.requestHash,
			status: change.status,
			before: {
				safe: "visible",
				apiKey: "synthetic-before-secret-value-1234567890",
			},
			after: change.body,
			...(change.result === undefined ? {} : { result: change.result }),
			expiresAt: "2027-01-01T00:00:00.000Z",
			createdAt: "2026-06-01T00:00:00.000Z",
			approvalUrl: `${makeConfig().origin}/mcp/changes/${change.id}`,
			stepUp: {
				action: "operations.write",
				target: `POST /api/platform/mcp/changes/${change.id}/approve ${change.requestHash}`,
			},
			directEligible,
			nextSteps: ["synthetic service next step"],
			disclosure: {
				kind: "credential",
				value: "synthetic-disclosure-secret-value",
			},
			body: {
				...(typeof change.body === "object" ? change.body : {}),
				rawSecret: "synthetic-raw-body-secret",
			},
		};
		return fake.rawViewHook?.(view, change) ?? view;
	}
	return fake;
}

interface FixtureOptions {
	readonly role?: MerchantRole;
	readonly permissions?: readonly string[] | null;
	readonly grantScopes?: readonly string[];
	readonly tokenScopes?: readonly string[];
	readonly sandboxExecution?: boolean;
	readonly writesEnabled?: boolean;
	readonly sandboxExecutionEnabled?: boolean;
	readonly managementEnabled?: boolean;
	readonly actions?: readonly (string | { readonly action: string })[];
	readonly readTools?: McpWorkflowReadTool[];
	readonly unavailableTargets?: readonly string[];
	readonly includeChanges?: boolean;
	readonly withDefaultReads?: boolean;
}

function createFixture(options: FixtureOptions = {}) {
	const config = makeConfig({
		writesEnabled: options.writesEnabled,
		sandboxExecutionEnabled: options.sandboxExecutionEnabled,
	});
	const store = { config } as const;
	let currentGrant = makeGrant(options.role ?? "Owner", {
		...(options.permissions === undefined ? {} : { permissions: options.permissions }),
		...(options.grantScopes === undefined ? {} : { scopes: options.grantScopes }),
		sandboxExecution: options.sandboxExecution ?? false,
	});
	const tokenScopes = options.tokenScopes ?? allScopes;
	const byIdCalls: string[] = [];
	const targetCalls: Array<{
		readonly projectKey: string;
		readonly environment: MerchantEnvironment;
	}> = [];
	const unavailable = new Set(options.unavailableTargets ?? []);
	let targetRoleOverride: MerchantRole | undefined;
	const authorizations: McpWorkflowAuthorizationSource = {
		async byId(id) {
			byIdCalls.push(id);
			return currentGrant;
		},
		async target(id, requested) {
			targetCalls.push({ projectKey: requested.projectKey, environment: requested.environment });
			if (id !== currentGrant.id)
				throw new MerchantError("MCP_AUTHORIZATION_REVOKED", "raw secret auth", 401);
			const key = `${requested.environment}:${requested.projectKey}`;
			if (unavailable.has(key) || requested.projectKey === "foreign")
				throw new MerchantError("CONTEXT_UNAVAILABLE", "synthetic-raw-unavailable-secret", 404);
			const scope: MerchantScope = {
				kind: "merchant",
				organizationSlug,
				projectKey: requested.projectKey,
				environment: requested.environment,
			};
			const role = targetRoleOverride ?? currentGrant.member.role;
			return {
				grant: { ...currentGrant, member: { role } },
				member: { role },
				scope,
				context: {
					projectInstanceId: `instance-${requested.projectKey}-${requested.environment}`,
					actor: `merchant:${principalId}`,
				},
			};
		},
	};
	const fakeChanges = createFakeChanges();
	const configuredReads =
		options.readTools ?? (options.withDefaultReads === false ? [] : undefined);
	const readSource =
		configuredReads ?? (options.withDefaultReads === false ? [] : fullReadInventory());
	const makeTools = (
		overrides: {
			readonly tokenScopes?: readonly string[];
			readonly grant?: McpWorkflowGrant;
			readonly changes?: McpWorkflowChanges;
		} = {},
	): McpWorkflowTools => {
		const changes =
			overrides.changes ?? (options.includeChanges === false ? undefined : fakeChanges.api);
		return createMcpWorkflowTools({
			store,
			grant: overrides.grant ?? currentGrant,
			authorizations,
			tokenScopes: overrides.tokenScopes ?? tokenScopes,
			...(changes === undefined ? {} : { changes }),
			managementEnabled: options.managementEnabled ?? true,
			...(options.actions === undefined ? {} : { actions: options.actions }),
			readTools: readSource,
		});
	};
	return {
		authorizations,
		byIdCalls,
		config,
		currentGrant: () => currentGrant,
		fakeChanges,
		makeTools,
		readSource,
		setGrant(next: McpWorkflowGrant) {
			currentGrant = next;
		},
		setTargetRole(role: MerchantRole | undefined) {
			targetRoleOverride = role;
		},
		store,
		targetCalls,
		tokenScopes,
	};
}

async function withWorkflow<T>(
	tools: McpWorkflowTools,
	work: (client: Client, logs: string[]) => Promise<T>,
): Promise<T> {
	const logs: string[] = [];
	const server = new McpServer({ name: "workflow-test", version: "1.0.0" });
	registerMcpWorkflowTools(server, tools, (line) => logs.push(line));
	const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "workflow-test-client", version: "1.0.0" });
	await client.connect(clientTransport);
	try {
		return await work(client, logs);
	} finally {
		await client.close();
		await server.close();
	}
}

interface ToolCallResult {
	readonly isError: boolean;
	readonly text: string;
	readonly json: unknown;
}

async function callTool(client: Client, name: string, args: unknown): Promise<ToolCallResult> {
	const result = await client.callTool({
		name,
		arguments: args as Record<string, unknown>,
	});
	const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
	const text = content.map((item) => item.text ?? "").join("");
	let json: unknown;
	try {
		json = JSON.parse(text) as unknown;
	} catch {
		json = undefined;
	}
	return { isError: result.isError === true, text, json };
}

function errorCode(result: ToolCallResult): string | undefined {
	if (
		typeof result.json === "object" &&
		result.json !== null &&
		"error" in result.json &&
		typeof (result.json as { error?: unknown }).error === "object" &&
		(result.json as { error?: unknown }).error !== null
	) {
		const code = (result.json as { error: { code?: unknown } }).error.code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

async function listTools(client: Client) {
	return (await client.listTools()).tools;
}

async function prepareDirectEntity(client: Client, requestKey: string) {
	const prepared = await callTool(client, "prepare_quotum_change", {
		requestKey,
		reason: "Create an entity",
		projectKey: "app",
		environment: "sandbox",
		change: {
			action: "entities.write",
			parameters: ["account-1"],
			body: { externalId: `team-${requestKey}`, kind: "team" },
		},
	});
	expect(prepared.isError).toBe(false);
	return prepared.json as { id: string; requestHash: string };
}

function hasEmptyPrefixItems(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(hasEmptyPrefixItems);
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	if (Array.isArray(record.prefixItems) && record.prefixItems.length === 0) return true;
	return Object.values(record).some(hasEmptyPrefixItems);
}

describe("MCP workflow tool registration and discovery", () => {
	it("exposes all tool schemas with valid strict object wire contracts", async () => {
		expect([typeof changesCompatible, typeof authorizationsCompatible]).toEqual([
			"function",
			"function",
		]);
		const fixture = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		const tools = fixture.makeTools();
		expect(tools.descriptors.map((descriptor) => descriptor.name)).toEqual([
			"list_quotum_actions",
			"get_quotum_action",
			"prepare_quotum_change",
			"get_quotum_change",
			"list_quotum_changes",
			"cancel_quotum_change",
			"execute_quotum_change",
		]);
		await withWorkflow(tools, async (client) => {
			const listed = await listTools(client);
			const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
			for (const tool of listed) {
				const schema = tool.inputSchema as {
					type?: unknown;
					properties?: Record<string, unknown>;
					additionalProperties?: unknown;
				};
				expect(ajv.validateSchema(tool.inputSchema), tool.name).toBe(true);
				expect(schema.type, tool.name).toBe("object");
				expect(typeof schema.properties, tool.name).toBe("object");
				expect(schema.additionalProperties, tool.name).toBe(false);
				const readOnly =
					tool.name === "list_quotum_actions" ||
					tool.name === "get_quotum_action" ||
					tool.name === "get_quotum_change" ||
					tool.name === "list_quotum_changes";
				expect(tool.annotations?.readOnlyHint, tool.name).toBe(readOnly);
				if (tool.name === "list_quotum_changes") {
					expect(schema.properties).toEqual({});
				}
			}
			const prepareTool = listed.find((tool) => tool.name === "prepare_quotum_change");
			if (!prepareTool) throw new Error("Missing prepare tool");
			const valid = {
				requestKey: "req-1",
				reason: "Rotate a credential",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "credentials.rotate",
					parameters: [],
					body: { access: "full" },
				},
			};
			const validate = ajv.compile(prepareTool.inputSchema);
			expect(validate(valid), JSON.stringify(validate.errors)).toBe(true);
			expect(
				validate({
					...valid,
					unexpected: "must be rejected",
				}),
			).toBe(false);
			expect(
				ajv.validate(prepareTool.inputSchema, {
					...valid,
					change: {
						...valid.change,
						action: "unknown.action",
					},
				}),
			).toBe(false);
			const executeTool = listed.find((tool) => tool.name === "execute_quotum_change");
			if (!executeTool) throw new Error("Missing execute tool");
			const executeProperties = executeTool.inputSchema.properties as Record<string, unknown>;
			expect(executeTool.inputSchema.required).toEqual(["id", "requestHash"]);
			expect(executeProperties.requestHash).toMatchObject({
				type: "string",
				pattern: "^[a-f0-9]{64}$",
			});
		});
	});

	it("gates tool families across roles, token scopes, legacy grants and deployment flags", async () => {
		const ownerTools = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		}).makeTools();
		await withWorkflow(ownerTools, async (client) => {
			expect((await listTools(client)).map((tool) => tool.name)).toEqual([
				"list_quotum_actions",
				"get_quotum_action",
				"prepare_quotum_change",
				"get_quotum_change",
				"list_quotum_changes",
				"cancel_quotum_change",
				"execute_quotum_change",
			]);
		});

		for (const fixtureOptions of [
			{ role: "Viewer" as const },
			{ role: "Owner" as const, writesEnabled: false },
			{ role: "Owner" as const, tokenScopes: [MCP_READ_SCOPE] },
			{ role: "Owner" as const, permissions: null },
			{ role: "Owner" as const, includeChanges: false },
		]) {
			const fixture = createFixture({ ...fixtureOptions, managementEnabled: true });
			const tools = fixture.makeTools();
			await withWorkflow(tools, async (client) => {
				const names = (await listTools(client)).map((tool) => tool.name);
				expect(names).toEqual(["list_quotum_actions", "get_quotum_action"]);
				const listed = await callTool(client, "list_quotum_actions", {});
				expect(listed.isError).toBe(false);
				const actions = (listed.json as { actions: Array<{ kind: string }> }).actions;
				expect(actions.filter((entry) => entry.kind === "mutation")).toEqual([]);
				const catalog = await callTool(client, "get_quotum_action", {
					action: "catalog.publish",
				});
				expect(catalog.isError).toBe(true);
				expect(errorCode(catalog)).toBe("NOT_FOUND");
				expect(catalog.text).not.toContain("catalog.publish.sandbox");
				expect(catalog.text).not.toContain("inputSchema");
			});
		}

		const developerWithSandbox = createFixture({
			role: "Developer",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
		});
		await withWorkflow(developerWithSandbox.makeTools(), async (client) => {
			const names = (await listTools(client)).map((tool) => tool.name);
			expect(names).toContain("prepare_quotum_change");
			expect(names).toContain("execute_quotum_change");
		});

		const directTools = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
		}).makeTools();
		await withWorkflow(directTools, async (client) => {
			expect((await listTools(client)).map((tool) => tool.name)).toContain("execute_quotum_change");
		});
		const noGrantOptIn = createFixture({
			role: "Owner",
			sandboxExecutionEnabled: true,
		}).makeTools();
		await withWorkflow(noGrantOptIn, async (client) => {
			expect((await listTools(client)).map((tool) => tool.name)).not.toContain(
				"execute_quotum_change",
			);
		});
		const noDeploymentOptIn = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: false,
		}).makeTools();
		await withWorkflow(noDeploymentOptIn, async (client) => {
			expect((await listTools(client)).map((tool) => tool.name)).not.toContain(
				"execute_quotum_change",
			);
		});
		const noTokenOptIn = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			tokenScopes: [MCP_READ_SCOPE, MCP_WRITE_SCOPE],
		}).makeTools();
		await withWorkflow(noTokenOptIn, async (client) => {
			expect((await listTools(client)).map((tool) => tool.name)).not.toContain(
				"execute_quotum_change",
			);
			const listed = await callTool(client, "list_quotum_actions", {});
			const catalog = (
				listed.json as {
					actions: Array<{
						action: string;
						directExecution?: { available?: boolean };
					}>;
				}
			).actions.find((entry) => entry.action === "catalog.publish");
			expect(catalog?.directExecution?.available).toBe(false);
		});
	});

	it("filters actions for every role and management-only scopes independently", async () => {
		for (const role of allRoles) {
			const fixture = createFixture({
				role,
				sandboxExecution: true,
				sandboxExecutionEnabled: true,
				managementEnabled: true,
			});
			await withWorkflow(fixture.makeTools(), async (client) => {
				const listed = await callTool(client, "list_quotum_actions", {});
				expect(listed.isError).toBe(false);
				const payload = listed.json as {
					actions: Array<{
						action: string;
						kind: string;
						scope?: string;
						permittedEnvironments?: Array<{ environment: string; permission: string }>;
						summary?: string;
					}>;
					counts: { mutation: number; read: number; browser: number };
					total: number;
				};
				const mutations = payload.actions.filter((entry) => entry.kind === "mutation");
				const ids = mutations.map((entry) => entry.action);
				if (role === "Owner" || role === "Admin") {
					expect(ids.sort()).toEqual(mcpWorkflowActions.map((item) => item.action).sort());
					expect(ids).toContain("organizations.session-timeout.update");
				} else if (role === "Developer") {
					expect(ids).toContain("catalog.publish");
					expect(ids).not.toContain("contracts.publish");
					expect(ids).not.toContain("entities.write");
					expect(ids).not.toContain("team.invitations.create");
					expect(ids).not.toContain("organizations.session-timeout.update");
					expect(ids).toContain("projects.create");
					expect(ids).toContain("credentials.rotate");
					expect(ids).toContain("webhooks.endpoints.create");
					expect(
						mutations.find((entry) => entry.action === "catalog.publish")?.permittedEnvironments,
					).toEqual([
						expect.objectContaining({
							environment: "sandbox",
							permission: "catalog.publish.sandbox",
						}),
					]);
					const detail = await callTool(client, "get_quotum_action", {
						action: "catalog.publish",
					});
					expect(errorCode(detail)).toBeUndefined();
					const detailJson = detail.json as {
						permittedEnvironments: Array<{ environment: string }>;
						approvalPolicy: { stepUp: { requiredIn: string[] } };
					};
					expect(detailJson.permittedEnvironments.map((item) => item.environment)).toEqual([
						"sandbox",
					]);
					expect(detailJson.approvalPolicy.stepUp.requiredIn).toEqual([]);
					const productionDetail = await callTool(client, "get_quotum_action", {
						action: "catalog.publish",
						...production,
					});
					expect(productionDetail.isError).toBe(true);
					expect(errorCode(productionDetail)).toBe("NOT_FOUND");
				} else if (role === "Operator") {
					expect(ids.sort()).toEqual(["events.replay", "projections.retry"]);
					expect(ids).not.toContain("organizations.session-timeout.update");
					const catalog = await callTool(client, "get_quotum_action", {
						action: "catalog.publish",
					});
					expect(errorCode(catalog)).toBe("NOT_FOUND");
					const timeout = await callTool(client, "get_quotum_action", {
						action: "organizations.session-timeout.update",
					});
					expect(errorCode(timeout)).toBe("NOT_FOUND");
				} else {
					expect(ids).toEqual([]);
					const catalog = await callTool(client, "get_quotum_action", {
						action: "catalog.publish",
					});
					expect(errorCode(catalog)).toBe("NOT_FOUND");
					const timeout = await callTool(client, "get_quotum_action", {
						action: "organizations.session-timeout.update",
					});
					expect(errorCode(timeout)).toBe("NOT_FOUND");
				}
				const browserIds = payload.actions
					.filter((entry) => entry.kind === "browser")
					.map((entry) => entry.action);
				if (role === "Owner" || role === "Admin") {
					expect(browserIds).toContain("team.manage");
					expect(browserIds).toContain("credentials.manage");
					expect(browserIds).toContain("webhooks.manage");
					expect(browserIds).toContain("payment_setup.open");
				} else if (role === "Viewer" || role === "Operator") {
					expect(browserIds).not.toContain("team.manage");
					expect(browserIds).toContain("account.mcp_connections");
				}
				const readNames = payload.actions
					.filter((entry) => entry.kind === "read")
					.map((entry) => entry.action);
				if (role === "Owner" || role === "Admin") {
					expect(readNames).toContain("get_billing_configuration");
					expect(readNames).toContain("find_api_operations");
					expect(readNames).toContain("get_quotum_browser_link");
					for (const name of CORE_READ_TOOL_NAMES) expect(readNames).toContain(name);
					for (const descriptor of merchantMcpReadDescriptors)
						expect(readNames).toContain(descriptor.tool);
				} else {
					expect(readNames).not.toContain("get_billing_configuration");
				}
				expect(payload.counts.read).toBe(readNames.length);
				expect(payload.total).toBe(payload.actions.length);
				const idsAcrossKinds = payload.actions.map((entry) => entry.action);
				expect(new Set(idsAcrossKinds).size).toBe(idsAcrossKinds.length);
			});
		}

		const managementOnly = createFixture({
			role: "Admin",
			permissions: ["webhooks.sandbox", "team.manage", "credentials.sandbox", "project.create"],
			grantScopes: [MCP_READ_SCOPE, "offline_access", MCP_MANAGEMENT_SCOPE],
			tokenScopes: [MCP_READ_SCOPE, MCP_MANAGEMENT_SCOPE],
			managementEnabled: true,
		});
		await withWorkflow(managementOnly.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", {});
			expect(listed.isError).toBe(false);
			const actions = (listed.json as { actions: Array<{ action: string; kind: string }> }).actions;
			expect(actions).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ action: "webhooks.endpoints.create", kind: "mutation" }),
					expect.objectContaining({ action: "team.invitations.create", kind: "mutation" }),
					expect.objectContaining({ action: "credentials.rotate", kind: "mutation" }),
					expect.objectContaining({ action: "projects.create", kind: "mutation" }),
					expect.objectContaining({
						action: "organizations.session-timeout.update",
						kind: "mutation",
					}),
					expect.objectContaining({ action: "team.manage", kind: "browser" }),
				]),
			);
			expect(actions.some((entry) => entry.action === "catalog.publish")).toBe(false);
			expect(actions.some((entry) => entry.action === "entities.write")).toBe(false);
			expect(actions.some((entry) => entry.action === "get_billing_configuration")).toBe(false);
			const teamDetail = await callTool(client, "get_quotum_action", {
				action: "team.manage",
			});
			expect(teamDetail.isError).toBe(false);
			const team = teamDetail.json as {
				kind: string;
				callingTool: string;
				permission: string;
				oauthScope: string;
				guidance: { humanSteps: string[]; resumeWith: string[] };
			};
			expect(team.kind).toBe("browser");
			expect(team.callingTool).toBe("get_quotum_browser_link");
			expect(team.permission).toBe("team.manage");
			expect(team.oauthScope).toBe(MCP_MANAGEMENT_SCOPE);
			expect(team.guidance.humanSteps).toEqual([...MCP_BROWSER_HANDOFFS["team.manage"].humanSteps]);
			expect(team.guidance.resumeWith).toEqual([...MCP_BROWSER_HANDOFFS["team.manage"].resumeWith]);
			const webhookPrepare = await callTool(client, "prepare_quotum_change", {
				requestKey: "webhook-1",
				reason: "Create a webhook endpoint",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "webhooks.endpoints.create",
					parameters: [],
					body: {
						url: "https://hooks.example.test/receiver",
						eventTypes: [],
					},
				},
			});
			expect(errorCode(webhookPrepare)).toBeUndefined();
			const teamPrepare = await callTool(client, "prepare_quotum_change", {
				requestKey: "team-1",
				reason: "Invite a teammate",
				change: {
					action: "team.invitations.create",
					parameters: [],
					body: { email: "teammate@example.test", role: "Developer" },
				},
			});
			expect(errorCode(teamPrepare)).toBeUndefined();
			const orgTargetRejected = await callTool(client, "prepare_quotum_change", {
				requestKey: "team-2",
				reason: "Invite a teammate with a target",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "team.invitations.create",
					parameters: [],
					body: { email: "teammate@example.test", role: "Developer" },
				},
			});
			expect(orgTargetRejected.isError).toBe(true);
		});

		const managementDisabled = createFixture({
			role: "Admin",
			permissions: ["webhooks.sandbox", "team.manage"],
			grantScopes: [MCP_READ_SCOPE, "offline_access", MCP_MANAGEMENT_SCOPE],
			tokenScopes: [MCP_READ_SCOPE, MCP_MANAGEMENT_SCOPE],
			managementEnabled: false,
		});
		await withWorkflow(managementDisabled.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", {});
			const ids = (listed.json as { actions: Array<{ action: string }> }).actions.map(
				(entry) => entry.action,
			);
			expect(ids).toContain("webhooks.endpoints.create");
			expect(ids).not.toContain("team.invitations.create");
			expect(ids).not.toContain("organizations.session-timeout.update");
			const team = await callTool(client, "get_quotum_action", {
				action: "team.invitations.create",
			});
			expect(errorCode(team)).toBe("NOT_FOUND");
		});
	});

	it("supplies exact captured read schemas and detailed action metadata", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		const capturedSchema = z.strictObject({
			limit: z.number().int().min(1).max(25).default(10),
			cursor: z.string().optional(),
		});
		const reads = fullReadInventory().filter((tool) => tool.name !== "get_project_stats");
		reads.push({
			name: "get_project_stats",
			title: "Custom captured stats schema",
			description:
				"A read-only stats view with an explicit captured schema used to prove discovery does not duplicate schemas.",
			inputSchema: capturedSchema,
		});
		const customTools = createMcpWorkflowTools({
			store: fixture.store,
			grant: fixture.currentGrant(),
			authorizations: fixture.authorizations,
			tokenScopes: fixture.tokenScopes,
			changes: fixture.fakeChanges.api,
			managementEnabled: true,
			readTools: reads,
		});
		await withWorkflow(customTools, async (client) => {
			const stats = await callTool(client, "get_quotum_action", {
				action: "get_project_stats",
			});
			expect(stats.isError).toBe(false);
			const detail = stats.json as {
				kind: string;
				readOnly: boolean;
				callingTool: string;
				inputSchema: Record<string, unknown>;
			};
			expect(detail.kind).toBe("read");
			expect(detail.readOnly).toBe(true);
			expect(detail.callingTool).toBe("get_project_stats");
			expect(detail.inputSchema).toEqual(
				z.toJSONSchema(capturedSchema, { target: "draft-2020-12", io: "input" }) as Record<
					string,
					unknown
				>,
			);
			for (const definition of mcpWorkflowActions) {
				const result = await callTool(client, "get_quotum_action", {
					action: definition.action,
				});
				expect(result.isError, definition.action).toBe(false);
				const action = result.json as {
					action: string;
					kind: string;
					callingTool: string;
					summary: string;
					parameters: string[];
					scope: string;
					permittedEnvironments: Array<{
						environment: string;
						permission: string;
					}>;
					policy: { role: string; available: boolean };
					impact: string;
					stepUp: {
						bodyDependent: boolean;
						actionsByBody?: Record<string, string>;
						requiredIn: string[];
					};
					guidance: {
						readiness: string[];
						recovery: string[];
						nextSteps: string[];
					};
					inputSchema: {
						type?: unknown;
						properties?: Record<string, unknown>;
						required?: string[];
						additionalProperties?: unknown;
					};
				};
				expect(action.action).toBe(definition.action);
				expect(action.kind).toBe("mutation");
				expect(action.callingTool).toBe("prepare_quotum_change");
				expect(action.summary.length).toBeGreaterThan(10);
				expect(action.parameters).toEqual([...definition.metadata.parameters]);
				expect(action.scope).toBe(definition.scope);
				expect(action.policy).toMatchObject({ role: "Owner", available: true });
				expect(action.impact.length).toBeGreaterThan(10);
				expect(action.guidance.readiness.length).toBeGreaterThan(0);
				expect(action.guidance.recovery.length).toBeGreaterThan(0);
				expect(action.guidance.nextSteps.length).toBeGreaterThan(0);
				expect(action.inputSchema.type).toBe("object");
				expect(typeof action.inputSchema.properties).toBe("object");
				expect(action.inputSchema.additionalProperties).toBe(false);
				if (definition.scope === "organization") {
					expect(action.permittedEnvironments).toEqual([]);
					expect(action.inputSchema.properties).not.toHaveProperty("projectKey");
					expect(action.inputSchema.properties).not.toHaveProperty("environment");
				} else {
					expect(action.permittedEnvironments.map((item) => item.environment)).toEqual([
						"sandbox",
						"production",
					]);
					expect(action.inputSchema.required).toEqual(
						expect.arrayContaining(["projectKey", "environment", "change"]),
					);
					const change = action.inputSchema.properties?.change as
						| { properties?: { action?: { const?: string } } }
						| undefined;
					expect(change?.properties?.action?.const).toBe(definition.action);
				}
				const parametersSchema = z.toJSONSchema(definition.parametersSchema, {
					target: "draft-2020-12",
					io: "input",
				}) as { prefixItems?: unknown[]; maxItems?: number };
				const expectedLength = Array.isArray(parametersSchema.prefixItems)
					? parametersSchema.prefixItems.length
					: parametersSchema.maxItems === 0
						? 0
						: -1;
				expect(action.parameters.length).toBe(expectedLength);
			}
			const timeout = await callTool(client, "get_quotum_action", {
				action: "organizations.session-timeout.update",
			});
			const timeoutJson = timeout.json as {
				title: string;
				summary: string;
				impact: string;
				scope: string;
				target: { kind: string };
				parameters: string[];
				permission: string;
				capability: string;
				scopeGroup: string;
				approvalRequired: boolean;
				browserApprovalRequired: boolean;
				directExecution: { eligible: boolean; available: boolean };
				stepUp: { required: boolean; action: null; requiredIn: string[] };
				guidance: { readiness: string[]; recovery: string[]; nextSteps: string[] };
			};
			expect(timeoutJson).toMatchObject({
				scope: "organization",
				target: { kind: "organization" },
				parameters: [],
				permission: "team.manage",
				capability: "team.manage",
				scopeGroup: MCP_MANAGEMENT_SCOPE,
				approvalRequired: true,
				browserApprovalRequired: true,
				directExecution: { eligible: false, available: false },
				stepUp: { required: false, action: null, requiredIn: [] },
			});
			expect(timeoutJson.title.length).toBeGreaterThan(5);
			expect(timeoutJson.summary.length).toBeGreaterThan(10);
			const timeoutGuidance = [
				timeoutJson.impact,
				...timeoutJson.guidance.readiness,
				...timeoutJson.guidance.recovery,
				...timeoutJson.guidance.nextSteps,
			]
				.join(" ")
				.toLowerCase();
			expect(timeoutGuidance).toContain("console");
			expect(timeoutGuidance).toContain("shortest timeout across active organizations wins");
			expect(timeoutGuidance).toContain("expire");
			expect(timeoutGuidance).toContain("mcp oauth grants");
			expect(timeoutGuidance).not.toContain(";");
			const credential = await callTool(client, "get_quotum_action", {
				action: "credentials.rotate",
			});
			const credentialJson = credential.json as {
				stepUp: {
					bodyDependent: boolean;
					actionsByBody: Record<string, string>;
					requiredIn: string[];
				};
				approvalPolicy: {
					browserApprovalRequired: boolean;
					mcpCanApprove: boolean;
					stepUp: { bodyDependent: boolean; actionsByBody: Record<string, string> };
				};
			};
			expect(credentialJson.stepUp.bodyDependent).toBe(true);
			expect(credentialJson.stepUp.actionsByBody).toEqual({
				full: "credentials.rotate",
				read_only: "credentials.rotate_read_only",
			});
			expect(credentialJson.stepUp.requiredIn).toEqual(["production"]);
			expect(credentialJson.approvalPolicy.browserApprovalRequired).toBe(true);
			expect(credentialJson.approvalPolicy.mcpCanApprove).toBe(false);
			expect(credentialJson.approvalPolicy.stepUp.bodyDependent).toBe(true);
			const webhook = await callTool(client, "get_quotum_action", {
				action: "webhooks.endpoints.rotate-secret",
			});
			const webhookJson = webhook.json as {
				stepUp: { action: string; requiredIn: string[] };
				summary: string;
				guidance: { nextSteps: string[] };
			};
			expect(webhookJson.stepUp.action).toBe("webhooks.manage");
			expect(webhookJson.stepUp.requiredIn).toEqual(["production"]);
			expect(webhookJson.summary.toLowerCase()).toContain("secret");
			expect(webhookJson.guidance.nextSteps.join(" ").toLowerCase()).toContain("browser");
		});
	});

	it("keeps full discovery compact and within the result byte budget", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", {});
			expect(listed.isError).toBe(false);
			expect(Buffer.byteLength(listed.text, "utf8")).toBeLessThan(maxResultBytes);
			const payload = listed.json as {
				counts: { mutation: number; read: number; browser: number };
				actions: Array<Record<string, unknown>>;
			};
			expect(payload.counts.mutation).toBe(mcpWorkflowActions.length);
			expect(payload.counts.read).toBeGreaterThanOrEqual(
				CORE_READ_TOOL_NAMES.length + merchantMcpReadDescriptors.length,
			);
			expect(payload.counts.browser).toBeGreaterThanOrEqual(5);
			for (const entry of payload.actions) {
				expect(entry).not.toHaveProperty("inputSchema");
				expect(entry).not.toHaveProperty("guidance");
				if (typeof entry.summary === "string")
					expect(entry.summary.length).toBeLessThanOrEqual(240);
			}
			const filtered = await callTool(client, "list_quotum_actions", {
				kind: "read",
				...target,
			});
			expect(filtered.isError).toBe(false);
			const filteredJson = filtered.json as {
				actions: Array<{ kind: string }>;
				counts: { mutation: number; read: number; browser: number };
			};
			expect(filteredJson.actions.every((entry) => entry.kind === "read")).toBe(true);
			expect(filteredJson.counts.mutation).toBe(0);
			expect(filteredJson.counts.browser).toBe(0);
			const gadget = mcpWorkflowActions.find((entry) => entry.action === "catalog.publish");
			if (!gadget) throw new Error("Missing catalog action");
			const detail = await callTool(client, "get_quotum_action", {
				action: gadget.action,
			});
			expect(detail.isError).toBe(false);
			expect(Buffer.byteLength(detail.text, "utf8")).toBeLessThan(maxResultBytes);
		});
	});
});

describe("MCP workflow validation, authority and lifecycle", () => {
	it("rejects unknown, mixed-target and injected request fields without echoing input", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecutionEnabled: true,
		});
		const secret = "synthetic-injected-secret-value-123456";
		const tools = fixture.makeTools();
		await withWorkflow(tools, async (client) => {
			const base = {
				requestKey: "req-1",
				reason: "Invite a teammate",
				change: {
					action: "team.invitations.create",
					parameters: [],
					body: { email: "teammate@example.test", role: "Developer" },
				},
			};
			const strayTarget = await callTool(client, "prepare_quotum_change", {
				...base,
				projectKey: "app",
				environment: "sandbox",
			});
			expect(strayTarget.isError).toBe(true);
			expect(strayTarget.text).not.toContain(secret);
			const environmentMissing = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-2",
				reason: "Create an entity",
				projectKey: "app",
				change: {
					action: "entities.write",
					parameters: ["account-1"],
					body: { externalId: "team-a", kind: "team" },
				},
			});
			expect(environmentMissing.isError).toBe(true);
			const orgTargetMissing = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-3",
				reason: "Create a project",
				change: {
					action: "projects.create",
					parameters: [],
					body: { name: "Example", key: "example" },
				},
			});
			expect(orgTargetMissing.isError).toBe(false);
			const injected = await callTool(client, "prepare_quotum_change", {
				...base,
				requestKey: "req-4",
				principal_id: secret,
				organizationSlug: secret,
				role: "Owner",
				capability: secret,
				policy: { allow: true, secret },
				redirectUrl: `https://evil.example/${secret}`,
			});
			expect(injected.isError).toBe(true);
			expect(injected.text).not.toContain(secret);
			const injectedChange = await callTool(client, "prepare_quotum_change", {
				...base,
				requestKey: "req-5",
				change: {
					...base.change,
					extra: secret,
				},
			});
			expect(injectedChange.isError).toBe(true);
			expect(injectedChange.text).not.toContain(secret);
			const prepareCalls = fixture.fakeChanges.calls.filter((call) => call.method === "prepare");
			// Only the valid organization action reached the service.
			expect(prepareCalls).toHaveLength(1);
			expect(prepareCalls[0]?.args[1]).toBeUndefined();
		});
	});

	it("rejects unavailable and foreign targets before preparing and never leaks raw failures", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecutionEnabled: true,
			unavailableTargets: ["sandbox:disabled"],
		});
		const payload = {
			requestKey: "req-target",
			reason: "Create an entity",
			projectKey: "disabled",
			environment: "sandbox",
			change: {
				action: "entities.write",
				parameters: ["account-1"],
				body: { externalId: "team-a", kind: "team" },
			},
		};
		await withWorkflow(fixture.makeTools(), async (client) => {
			const disabled = await callTool(client, "prepare_quotum_change", payload);
			expect(disabled.isError).toBe(true);
			expect(errorCode(disabled)).toBe("CONTEXT_UNAVAILABLE");
			expect(disabled.text).not.toContain("synthetic-raw-unavailable-secret");
			const foreign = await callTool(client, "list_quotum_actions", {
				projectKey: "foreign",
				environment: "production",
			});
			expect(foreign.isError).toBe(true);
			expect(errorCode(foreign)).toBe("CONTEXT_UNAVAILABLE");
			expect(foreign.text).not.toContain("synthetic-raw-unavailable-secret");
			const missingPair = await callTool(client, "list_quotum_actions", {
				projectKey: "app",
			});
			expect(missingPair.isError).toBe(true);
			expect(fixture.fakeChanges.calls.filter((call) => call.method === "prepare")).toEqual([]);
		});
		const failing = createFixture({
			role: "Owner",
			sandboxExecutionEnabled: true,
		});
		failing.fakeChanges.failOn = {
			prepare: new MerchantError("FORBIDDEN", "synthetic-raw-forbidden-secret", 403),
		};
		await withWorkflow(failing.makeTools(), async (client) => {
			const result = await callTool(client, "prepare_quotum_change", payload);
			expect(result.isError).toBe(true);
			expect(errorCode(result)).toBe("FORBIDDEN");
			expect(result.text).not.toContain("synthetic-raw-forbidden-secret");
			const unknownFailure = createFixture({ role: "Owner" });
			unknownFailure.fakeChanges.failOn = {
				list: new Error("synthetic-unknown-secret-stack"),
			};
			await withWorkflow(unknownFailure.makeTools(), async (innerClient, logs) => {
				const listed = await callTool(innerClient, "list_quotum_changes", {});
				expect(listed.isError).toBe(true);
				expect(errorCode(listed)).toBe("BILLING_API_UNAVAILABLE");
				expect(listed.text).not.toContain("synthetic-unknown-secret-stack");
				expect(logs.join(" ")).not.toContain("synthetic-unknown-secret-stack");
			});
		});
	});

	it("reloads live role and target access on every discovery and call", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			const initial = await callTool(client, "list_quotum_actions", {});
			expect(
				(initial.json as { actions: Array<{ action: string }> }).actions.some(
					(entry) => entry.action === "entities.write",
				),
			).toBe(true);
			const grant = fixture.currentGrant();
			fixture.setGrant({
				...grant,
				member: { role: "Viewer" },
			});
			const afterDemotion = await callTool(client, "list_quotum_actions", {});
			const mutationIds = (
				afterDemotion.json as { actions: Array<{ action: string; kind: string }> }
			).actions
				.filter((entry) => entry.kind === "mutation")
				.map((entry) => entry.action);
			expect(mutationIds).toEqual([]);
			const action = await callTool(client, "get_quotum_action", {
				action: "entities.write",
			});
			expect(errorCode(action)).toBe("NOT_FOUND");
			const prepare = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-stale",
				reason: "Create an entity",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "entities.write",
					parameters: ["account-1"],
					body: { externalId: "team-a", kind: "team" },
				},
			});
			expect(prepare.isError).toBe(true);
			expect(errorCode(prepare)).toBe("FORBIDDEN");
			const list = await callTool(client, "list_quotum_changes", {});
			expect(list.isError).toBe(true);
			expect(errorCode(list)).toBe("FORBIDDEN");
			const get = await callTool(client, "get_quotum_change", {
				id: "44444444-4444-4444-8444-444444444444",
			});
			expect(get.isError).toBe(true);
			expect(errorCode(get)).toBe("FORBIDDEN");
			const execute = await callTool(client, "execute_quotum_change", {
				id: "44444444-4444-4444-8444-444444444444",
				requestHash: "a".repeat(64),
			});
			expect(execute.isError).toBe(true);
			expect(errorCode(execute)).toBe("FORBIDDEN");
			expect(fixture.fakeChanges.calls).toEqual([]);
			expect(fixture.fakeChanges.executeCalls).toEqual([]);
		});
	});

	it("caps target-role demotion and management scope independently from billing", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecutionEnabled: true,
		});
		fixture.setTargetRole("Operator");
		await withWorkflow(fixture.makeTools(), async (client) => {
			const prepare = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-target-role",
				reason: "Create an entity",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "entities.write",
					parameters: ["account-1"],
					body: { externalId: "team-a", kind: "team" },
				},
			});
			expect(prepare.isError).toBe(true);
			expect(errorCode(prepare)).toBe("FORBIDDEN");
			expect(fixture.fakeChanges.calls).toEqual([]);
		});
	});

	it("prepares, reads, lists, cancels and directly executes with explicit approvals", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			const prepared = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-entity",
				reason: "Create an entity",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "entities.write",
					parameters: ["account-1"],
					body: { externalId: "team-a", kind: "team" },
				},
			});
			expect(prepared.isError).toBe(false);
			const view = prepared.json as {
				id: string;
				action: string;
				status: string;
				requestHash: string;
				approvalUrl: string;
				approvalPolicy: {
					browserApprovalRequired: boolean;
					mcpCanApprove: boolean;
					directExecution: { available: boolean; tool: string | null };
				};
				nextSteps: string[];
				before: { safe?: string };
				disclosure?: unknown;
				body?: unknown;
			};
			expect(view.action).toBe("entities.write");
			expect(view.status).toBe("pending");
			expect(view.requestHash).toMatch(/^[a-f0-9]{64}$/u);
			expect(view.approvalUrl).toBe(`${fixture.config.origin}/mcp/changes/${view.id}`);
			expect(view.approvalPolicy).toMatchObject({
				mode: "conditional",
				approvalRequired: null,
				browserApprovalRequired: false,
				mcpCanApprove: false,
				directExecution: {
					available: true,
					tool: "execute_quotum_change",
					decidingField: "directEligible",
					directEligible: true,
				},
			});
			expect(view.nextSteps[0]).toContain("execute_quotum_change");
			expect(view.nextSteps[0]).toContain(view.id);
			expect(view.nextSteps[0]).toContain(view.requestHash);
			expect(view.nextSteps[0].toLowerCase()).toContain("only if direct execution is intended");
			expect(view.nextSteps[1].toLowerCase()).toContain("optionally");
			expect(view.nextSteps.join(" ")).toContain("connected user");
			expect(view.nextSteps.join(" ")).toContain("execute_quotum_change");
			expect(view.nextSteps.join(" ").toLowerCase()).not.toContain("open approvalurl");
			expect(view).not.toHaveProperty("disclosure");
			expect(view).not.toHaveProperty("body");
			expect(prepared.text).not.toContain("synthetic-disclosure-secret-value");
			expect(prepared.text).not.toContain("synthetic-raw-body-secret");
			expect(prepared.text).not.toContain("synthetic-before-secret-value-1234567890");
			const prepareCall = fixture.fakeChanges.calls.find((call) => call.method === "prepare");
			expect(prepareCall?.args[0]).toBe(authorizationId);
			expect(prepareCall?.args[1]).toEqual(target);

			const got = await callTool(client, "get_quotum_change", { id: view.id });
			expect(got.isError).toBe(false);
			const gotJson = got.json as {
				id: string;
				approvalPolicy: {
					mode: string;
					approvalRequired: boolean | null;
					browserApprovalRequired: boolean;
					mcpCanApprove: boolean;
				};
				nextSteps: string[];
			};
			expect(gotJson.id).toBe(view.id);
			expect(gotJson.approvalPolicy).toMatchObject({
				mode: "conditional",
				approvalRequired: null,
				browserApprovalRequired: false,
				mcpCanApprove: false,
			});
			expect(gotJson.nextSteps[0]).toContain("execute_quotum_change");
			expect(gotJson.nextSteps[0]).toContain(view.id);
			expect(gotJson.nextSteps[0]).toContain(view.requestHash);

			const listed = await callTool(client, "list_quotum_changes", {});
			expect(listed.isError).toBe(false);
			const listJson = listed.json as {
				changes: Array<{
					id: string;
					status: string;
					approvalPolicy: {
						mode: string;
						approvalRequired: boolean | null;
						browserApprovalRequired: boolean;
						mcpCanApprove: boolean;
					};
					nextSteps: string[];
				}>;
				count: number;
			};
			expect(listJson.count).toBe(1);
			expect(listJson.changes[0]?.id).toBe(view.id);
			expect(listJson.changes[0]?.approvalPolicy).toMatchObject({
				mode: "conditional",
				approvalRequired: null,
				browserApprovalRequired: false,
				mcpCanApprove: false,
			});
			expect(listJson.changes[0]?.nextSteps[0]).toContain("execute_quotum_change");
			expect(listJson.changes[0]?.nextSteps[0]).toContain(view.id);
			expect(listJson.changes[0]?.nextSteps[0]).toContain(view.requestHash);
			expect(listed.text).not.toContain("synthetic-disclosure-secret-value");

			const cancelled = await callTool(client, "cancel_quotum_change", { id: view.id });
			expect(cancelled.isError).toBe(false);
			const cancelledJson = cancelled.json as {
				status: string;
				approvalPolicy: {
					mode: string;
					approvalRequired: boolean | null;
					browserApprovalRequired: boolean;
				};
				nextSteps: string[];
			};
			expect(cancelledJson.status).toBe("cancelled");
			expect(cancelledJson.approvalPolicy).toMatchObject({
				mode: "none",
				approvalRequired: false,
				browserApprovalRequired: false,
			});
			expect(cancelledJson.nextSteps.join(" ")).not.toContain("execute_quotum_change");

			const second = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-entity-2",
				reason: "Create another entity",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "entities.write",
					parameters: ["account-1"],
					body: { externalId: "team-b", kind: "team" },
				},
			});
			const secondView = second.json as { id: string; requestHash: string };
			const mismatchedHash = await callTool(client, "execute_quotum_change", {
				id: secondView.id,
				requestHash: "b".repeat(64),
			});
			expect(mismatchedHash.isError).toBe(true);
			const badHash = await callTool(client, "execute_quotum_change", {
				id: secondView.id,
				requestHash: "ABC",
			});
			expect(badHash.isError).toBe(true);
			expect(fixture.fakeChanges.executeCalls).toEqual([]);
			const executed = await callTool(client, "execute_quotum_change", {
				id: secondView.id,
				requestHash: secondView.requestHash,
			});
			expect(executed.isError).toBe(false);
			expect((executed.json as { status: string }).status).toBe("completed");
			expect(fixture.fakeChanges.executeCalls).toEqual([secondView.id]);

			const orgPrepared = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-project",
				reason: "Create a project",
				change: {
					action: "projects.create",
					parameters: [],
					body: { name: "Example Project", key: "example" },
				},
			});
			expect(orgPrepared.isError).toBe(false);
			const orgView = orgPrepared.json as {
				scope: { kind: string; organizationSlug: string };
			};
			expect(orgView.scope).toEqual({ kind: "organization", organizationSlug });
			const orgPrepareCall = fixture.fakeChanges.calls
				.filter((call) => call.method === "prepare")
				.at(-1);
			expect(orgPrepareCall?.args[1]).toBeUndefined();

			const credential = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-credential",
				reason: "Rotate a production credential",
				projectKey: "app",
				environment: "production",
				change: {
					action: "credentials.rotate",
					parameters: [],
					body: { access: "read_only" },
				},
			});
			expect(credential.isError).toBe(false);
			expect(credential.text).not.toContain("synthetic-disclosure-secret-value");
			expect(credential.json).not.toHaveProperty("disclosure");
			expect(credential.json).not.toHaveProperty("body");
			const credentialView = credential.json as {
				approvalPolicy: {
					browserApprovalRequired: boolean;
					stepUp: { bodyDependent: boolean; requiredIn: string[] };
				};
			};
			expect(credentialView.approvalPolicy.browserApprovalRequired).toBe(true);
			expect(credentialView.approvalPolicy.stepUp.bodyDependent).toBe(true);
			expect(credentialView.approvalPolicy.stepUp.requiredIn).toEqual(["production"]);
		});
	});

	it("reports direct-only next steps only when current direct execution is enabled over RPC", async () => {
		const scenarios: ReadonlyArray<{
			readonly name: string;
			readonly options: FixtureOptions;
			readonly direct: boolean;
		}> = [
			{
				name: "enabled",
				options: {
					role: "Owner",
					sandboxExecution: true,
					sandboxExecutionEnabled: true,
					managementEnabled: true,
				},
				direct: true,
			},
			{
				name: "disabled",
				options: {
					role: "Owner",
					sandboxExecution: true,
					sandboxExecutionEnabled: false,
					managementEnabled: true,
				},
				direct: false,
			},
			{
				name: "narrowed-scope",
				options: {
					role: "Owner",
					sandboxExecution: true,
					sandboxExecutionEnabled: true,
					managementEnabled: true,
					tokenScopes: [MCP_READ_SCOPE, MCP_WRITE_SCOPE],
				},
				direct: false,
			},
			{
				name: "no-consent",
				options: {
					role: "Owner",
					sandboxExecution: false,
					sandboxExecutionEnabled: true,
					managementEnabled: true,
				},
				direct: false,
			},
		];
		for (const scenario of scenarios) {
			const fixture = createFixture(scenario.options);
			await withWorkflow(fixture.makeTools(), async (client) => {
				const prepared = await callTool(client, "prepare_quotum_change", {
					requestKey: `eligibility-${scenario.name}`,
					reason: "Create an entity",
					projectKey: "app",
					environment: "sandbox",
					change: {
						action: "entities.write",
						parameters: ["account-1"],
						body: { externalId: `team-${scenario.name}`, kind: "team" },
					},
				});
				expect(prepared.isError).toBe(false);
				const view = prepared.json as {
					id: string;
					requestHash: string;
					status: string;
					directEligible: boolean;
					approvalPolicy: {
						mode: string;
						approvalRequired: boolean | null;
						browserApprovalRequired: boolean;
						mcpCanApprove: boolean;
						directExecution: { eligible: boolean; available: boolean; tool: string | null };
					};
					nextSteps: string[];
				};
				expect(view.status).toBe("pending");
				expect(view.directEligible).toBe(true);
				const assertPolicy = (
					payload: {
						readonly approvalPolicy: typeof view.approvalPolicy;
						readonly nextSteps: readonly string[];
					},
					expectedId: string,
					expectedHash: string,
				) => {
					expect(payload.approvalPolicy.mcpCanApprove).toBe(false);
					if (scenario.direct) {
						expect(payload.approvalPolicy).toMatchObject({
							mode: "conditional",
							approvalRequired: null,
							browserApprovalRequired: false,
							mcpCanApprove: false,
							directExecution: { eligible: true, available: true, tool: "execute_quotum_change" },
						});
						expect(payload.nextSteps[0]).toBe(
							`Call execute_quotum_change with this unchanged proposal's id ${expectedId} and requestHash ${expectedHash} only if direct execution is intended.`,
						);
						expect(payload.nextSteps[1].toLowerCase()).toContain("optionally");
						expect(payload.nextSteps.join(" ")).toContain("connected user");
						expect(payload.nextSteps.join(" ")).toContain("cancel_quotum_change");
					} else {
						expect(payload.approvalPolicy).toMatchObject({
							mode: "browser",
							approvalRequired: true,
							browserApprovalRequired: true,
							mcpCanApprove: false,
							directExecution: { eligible: true, available: false, tool: null },
						});
						expect(payload.nextSteps[0]).toContain("Ask the connected user");
						expect(payload.nextSteps.join(" ")).not.toContain("execute_quotum_change");
						expect(payload.nextSteps.join(" ")).toContain("cancel_quotum_change");
					}
				};
				assertPolicy(view, view.id, view.requestHash);

				const got = await callTool(client, "get_quotum_change", { id: view.id });
				expect(got.isError).toBe(false);
				assertPolicy(
					got.json as {
						approvalPolicy: typeof view.approvalPolicy;
						nextSteps: string[];
					},
					view.id,
					view.requestHash,
				);

				const listed = await callTool(client, "list_quotum_changes", {});
				expect(listed.isError).toBe(false);
				const entries = (
					listed.json as {
						changes: Array<{
							id: string;
							approvalPolicy: typeof view.approvalPolicy;
							nextSteps: string[];
						}>;
					}
				).changes;
				const entry = entries.find((item) => item.id === view.id);
				if (!entry) throw new Error("Missing listed change");
				assertPolicy(entry, view.id, view.requestHash);
			});
		}
	});

	it("rejects executing non-direct actions and non-eligible snapshots before side effects", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		fixture.fakeChanges.directEligibleHook = (change) =>
			change.action === "entities.write" && change.target?.environment === "sandbox";
		await withWorkflow(fixture.makeTools(), async (client) => {
			const recover = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-recover",
				reason: "Retry a projection job",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "projections.retry",
					parameters: ["11111111-1111-4111-8111-111111111111"],
					body: {},
				},
			});
			expect(recover.isError).toBe(false);
			const recoveryView = recover.json as {
				id: string;
				requestHash: string;
				nextSteps: string[];
				approvalPolicy: {
					mode: string;
					approvalRequired: boolean | null;
					browserApprovalRequired: boolean;
					directExecution: { available: boolean; tool: string | null };
				};
			};
			expect(recoveryView.approvalPolicy).toMatchObject({
				mode: "browser",
				approvalRequired: true,
				browserApprovalRequired: true,
				directExecution: { available: false, tool: null },
			});
			expect(recoveryView.nextSteps[0]).toContain("Ask the connected user");
			expect(recoveryView.nextSteps.join(" ")).not.toContain("execute_quotum_change");
			const nonDirect = await callTool(client, "execute_quotum_change", {
				id: recoveryView.id,
				requestHash: recoveryView.requestHash,
			});
			expect(nonDirect.isError).toBe(true);
			expect(errorCode(nonDirect)).toBe("FORBIDDEN");
			const productionEntity = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-prod-entity",
				reason: "Create a production entity",
				projectKey: "app",
				environment: "production",
				change: {
					action: "entities.write",
					parameters: ["account-1"],
					body: { externalId: "team-prod", kind: "team" },
				},
			});
			expect(productionEntity.isError).toBe(false);
			const productionView = productionEntity.json as {
				id: string;
				requestHash: string;
				nextSteps: string[];
				approvalPolicy: {
					mode: string;
					approvalRequired: boolean | null;
					browserApprovalRequired: boolean;
					directExecution: { available: boolean; tool: string | null };
				};
			};
			expect(productionView.approvalPolicy).toMatchObject({
				mode: "browser",
				approvalRequired: true,
				browserApprovalRequired: true,
				directExecution: { available: false, tool: null },
			});
			expect(productionView.nextSteps[0]).toContain("Ask the connected user");
			expect(productionView.nextSteps.join(" ")).not.toContain("execute_quotum_change");
			const productionExecute = await callTool(client, "execute_quotum_change", {
				id: productionView.id,
				requestHash: productionView.requestHash,
			});
			expect(productionExecute.isError).toBe(true);
			expect(errorCode(productionExecute)).toBe("FORBIDDEN");
			expect(fixture.fakeChanges.executeCalls).toEqual([]);

			fixture.fakeChanges.directEligibleHook = () => false;
			const notAdditive = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-not-additive",
				reason: "Create another entity",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "entities.write",
					parameters: ["account-1"],
					body: { externalId: "team-c", kind: "team" },
				},
			});
			const notAdditiveView = notAdditive.json as {
				id: string;
				requestHash: string;
				nextSteps: string[];
				approvalPolicy: {
					mode: string;
					approvalRequired: boolean | null;
					browserApprovalRequired: boolean;
					directExecution: { available: boolean; tool: string | null };
				};
			};
			expect(notAdditiveView.approvalPolicy).toMatchObject({
				mode: "browser",
				approvalRequired: true,
				browserApprovalRequired: true,
				directExecution: { available: false, tool: null },
			});
			expect(notAdditiveView.nextSteps[0]).toContain("Ask the connected user");
			expect(notAdditiveView.nextSteps.join(" ")).not.toContain("execute_quotum_change");
			const rejected = await callTool(client, "execute_quotum_change", {
				id: notAdditiveView.id,
				requestHash: notAdditiveView.requestHash,
			});
			expect(rejected.isError).toBe(true);
			expect(errorCode(rejected)).toBe("ACTION_REJECTED");
			expect(fixture.fakeChanges.executeCalls).toEqual([]);
		});
	});

	it("drops untrusted approval URLs and foreign or malformed change views", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecutionEnabled: true,
		});
		fixture.fakeChanges.rawViewHook = (view, change) => ({
			...view,
			approvalUrl: "https://evil.example/phish",
			stepUp: { action: "operations.write", target: "https://evil.example/step-up" },
			scope:
				change.action === "projects.create"
					? view.scope
					: { ...(view.scope as Record<string, unknown>), organizationSlug: "other-org" },
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			const prepared = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-url",
				reason: "Create an entity",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "entities.write",
					parameters: ["account-1"],
					body: { externalId: "team-a", kind: "team" },
				},
			});
			// The foreign organization scope is rejected before returning data.
			expect(prepared.isError).toBe(true);
			expect(errorCode(prepared)).toBe("BILLING_CONFIGURATION_UNAVAILABLE");
			expect(prepared.text).not.toContain("evil.example");

			const orgPrepared = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-url-org",
				reason: "Create a project",
				change: {
					action: "projects.create",
					parameters: [],
					body: { name: "Example", key: "example" },
				},
			});
			expect(orgPrepared.isError).toBe(false);
			expect((orgPrepared.json as { approvalUrl?: unknown }).approvalUrl).toBeUndefined();
			expect((orgPrepared.json as { stepUp?: unknown }).stepUp).toBeNull();
			expect(orgPrepared.text).not.toContain("evil.example");

			const list = await callTool(client, "list_quotum_changes", {});
			expect(list.isError).toBe(false);
			const listJson = list.json as { changes: Array<{ approvalUrl?: string }> };
			expect(
				listJson.changes.every((entry) => entry.approvalUrl !== "https://evil.example/phish"),
			).toBe(true);
		});
	});

	it("bounds oversized change results and service failures safely", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecutionEnabled: true,
		});
		fixture.fakeChanges.rawViewHook = (view) => ({
			...view,
			before: { blob: "x".repeat(maxResultBytes) },
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			const prepared = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-large",
				reason: "Create an entity",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "entities.write",
					parameters: ["account-1"],
					body: { externalId: "team-a", kind: "team" },
				},
			});
			expect(prepared.isError).toBe(true);
			expect(errorCode(prepared)).toBe("RESULT_TOO_LARGE");
			expect(Buffer.byteLength(prepared.text, "utf8")).toBeLessThanOrEqual(maxResultBytes);
		});
		fixture.fakeChanges.rawViewHook = undefined;
		fixture.fakeChanges.failOn = {
			prepare: new BillingApiError("synthetic-raw-billing-secret", "SOME_INTERNAL", 400),
		};
		await withWorkflow(fixture.makeTools(), async (client) => {
			const errors = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-error",
				reason: "Create a project",
				change: {
					action: "projects.create",
					parameters: [],
					body: { name: "Example", key: "example" },
				},
			});
			expect(errors.isError).toBe(true);
			expect(errors.text).not.toContain("synthetic-raw-billing-secret");
			expect(errors.text).not.toContain("SOME_INTERNAL");
		});
	});

	it("honors an actual supplied action set and a live mutable read inventory", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			actions: [{ action: "catalog.publish" }],
			withDefaultReads: false,
		});
		const reads: McpWorkflowReadTool[] = [];
		const tools = createMcpWorkflowTools({
			store: fixture.store,
			grant: fixture.currentGrant(),
			authorizations: fixture.authorizations,
			tokenScopes: fixture.tokenScopes,
			changes: fixture.fakeChanges.api,
			managementEnabled: true,
			actions: [{ action: "catalog.publish" }],
			readTools: reads,
		});
		expect(tools.descriptors.map((descriptor) => descriptor.name)).toEqual([
			"list_quotum_actions",
			"get_quotum_action",
			"prepare_quotum_change",
			"get_quotum_change",
			"list_quotum_changes",
			"cancel_quotum_change",
			"execute_quotum_change",
		]);
		reads.push({
			name: "late_read_tool",
			title: "Late read tool",
			description: "Registered after the workflow tools were created.",
			inputSchema: z.strictObject({ id: z.string() }),
		});
		await withWorkflow(tools, async (client) => {
			const listed = await callTool(client, "list_quotum_actions", {});
			const actions = (listed.json as { actions: Array<{ action: string; kind: string }> }).actions;
			expect(
				actions.filter((entry) => entry.kind === "mutation").map((entry) => entry.action),
			).toEqual(["catalog.publish"]);
			expect(actions.some((entry) => entry.action === "late_read_tool")).toBe(true);
			expect(actions.some((entry) => entry.action === "entities.write")).toBe(false);
			const hidden = await callTool(client, "get_quotum_action", { action: "entities.write" });
			expect(errorCode(hidden)).toBe("NOT_FOUND");
			const late = await callTool(client, "get_quotum_action", { action: "late_read_tool" });
			expect(late.isError).toBe(false);
			expect((late.json as { inputSchema: Record<string, unknown> }).inputSchema).toEqual(
				z.toJSONSchema(z.strictObject({ id: z.string() }), {
					target: "draft-2020-12",
					io: "input",
				}) as Record<string, unknown>,
			);
		});
		const orgOnly = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			actions: ["projects.create"],
		});
		expect(orgOnly.makeTools().descriptors.map((descriptor) => descriptor.name)).toEqual([
			"list_quotum_actions",
			"get_quotum_action",
			"prepare_quotum_change",
			"get_quotum_change",
			"list_quotum_changes",
			"cancel_quotum_change",
		]);
	});

	it("keeps billing and management token scope groups independent", async () => {
		const billingOnly = createFixture({
			role: "Owner",
			managementEnabled: true,
			tokenScopes: [MCP_READ_SCOPE, MCP_WRITE_SCOPE],
		});
		await withWorkflow(billingOnly.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", {});
			const actions = (listed.json as { actions: Array<{ action: string; kind: string }> }).actions;
			expect(actions.some((entry) => entry.action === "entities.write")).toBe(true);
			expect(actions.some((entry) => entry.action === "webhooks.endpoints.create")).toBe(false);
			expect(actions.some((entry) => entry.action === "team.invitations.create")).toBe(false);
			expect(actions.some((entry) => entry.action === "team.manage")).toBe(false);
			expect(actions.some((entry) => entry.action === "get_billing_configuration")).toBe(true);
			const hiddenWebhook = await callTool(client, "get_quotum_action", {
				action: "webhooks.endpoints.create",
			});
			expect(errorCode(hiddenWebhook)).toBe("NOT_FOUND");
			expect(hiddenWebhook.text).not.toContain("webhooks.sandbox");
			expect(hiddenWebhook.text).not.toContain("inputSchema");
		});
		const managementOnly = createFixture({
			role: "Owner",
			managementEnabled: true,
			tokenScopes: [MCP_READ_SCOPE, MCP_MANAGEMENT_SCOPE],
		});
		await withWorkflow(managementOnly.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", {});
			const actions = (listed.json as { actions: Array<{ action: string; kind: string }> }).actions;
			expect(actions.some((entry) => entry.action === "webhooks.endpoints.create")).toBe(true);
			expect(actions.some((entry) => entry.action === "team.invitations.create")).toBe(true);
			expect(actions.some((entry) => entry.action === "credentials.rotate")).toBe(true);
			expect(actions.some((entry) => entry.action === "entities.write")).toBe(false);
			expect(actions.some((entry) => entry.action === "catalog.publish")).toBe(false);
			expect(actions.some((entry) => entry.action === "get_billing_configuration")).toBe(false);
			expect(actions.some((entry) => entry.action === "team.manage")).toBe(true);
			expect(actions.some((entry) => entry.action === "payment_setup.open")).toBe(false);
			const hiddenBilling = await callTool(client, "get_quotum_action", {
				action: "catalog.publish",
			});
			expect(errorCode(hiddenBilling)).toBe("NOT_FOUND");
			expect(hiddenBilling.text).not.toContain("catalog.publish.sandbox");
		});
	});

	it("keeps direct execution and mutation schemas out of read-only registrations", async () => {
		const fixture = createFixture({
			role: "Operator",
			managementEnabled: true,
		});
		expect(fixture.makeTools().descriptors.map((descriptor) => descriptor.name)).toEqual([
			"list_quotum_actions",
			"get_quotum_action",
			"prepare_quotum_change",
			"get_quotum_change",
			"list_quotum_changes",
			"cancel_quotum_change",
		]);
		const viewer = createFixture({ role: "Viewer", managementEnabled: true });
		expect(viewer.makeTools().descriptors.map((descriptor) => descriptor.name)).toEqual([
			"list_quotum_actions",
			"get_quotum_action",
		]);
	});

	it("validates browser handoff action schemas and browser-only metadata through get_quotum_action", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecutionEnabled: false,
			managementEnabled: true,
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			for (const id of ["team.manage", "webhooks.manage", "payment_setup.open"] as const) {
				const result = await callTool(client, "get_quotum_action", { action: id });
				expect(result.isError, id).toBe(false);
				const detail = result.json as {
					kind: string;
					action: string;
					browserOnly: boolean;
					target: string;
					inputSchema: Record<string, unknown>;
					guidance: { humanSteps: string[]; resumeWith: string[] };
				};
				expect(detail.kind).toBe("browser");
				expect(detail.action).toBe(id);
				expect(detail.browserOnly).toBe(true);
				expect(detail.guidance.humanSteps).toEqual([...MCP_BROWSER_HANDOFFS[id].humanSteps]);
				expect(detail.guidance.resumeWith).toEqual([...MCP_BROWSER_HANDOFFS[id].resumeWith]);
				expect(detail.inputSchema).toEqual(
					z.toJSONSchema(browserHandoffActionSchemas[id], {
						target: "draft-2020-12",
						io: "input",
					}) as Record<string, unknown>,
				);
			}
			const unsupported = await callTool(client, "get_quotum_action", { action: "open_url" });
			expect(unsupported.isError).toBe(true);
			expect(errorCode(unsupported)).toBe("NOT_FOUND");
			expect(fixture.fakeChanges.calls).toEqual([]);
		});
	});

	it("supports explicit target filtering consistently on list and get", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecutionEnabled: true,
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			const filtered = await callTool(client, "list_quotum_actions", {
				kind: "mutation",
				...production,
			});
			expect(filtered.isError).toBe(false);
			const actions = (
				filtered.json as {
					actions: Array<{
						action: string;
						scope: string;
						permittedEnvironments: Array<{ environment: string }>;
					}>;
				}
			).actions;
			expect(actions.length).toBeGreaterThan(0);
			const environmentActions = actions.filter((action) => action.scope === "environment");
			expect(environmentActions.length).toBeGreaterThan(0);
			for (const action of environmentActions)
				expect(action.permittedEnvironments.some((item) => item.environment === "production")).toBe(
					true,
				);
			const detail = await callTool(client, "get_quotum_action", {
				action: "catalog.publish",
				...production,
			});
			expect(detail.isError).toBe(false);
			expect(
				(
					detail.json as { permittedEnvironments: Array<{ environment: string }> }
				).permittedEnvironments.map((item) => item.environment),
			).toEqual(["sandbox", "production"]);
			const unavailable = await callTool(client, "get_quotum_action", {
				action: "catalog.publish",
				projectKey: "app",
			});
			expect(unavailable.isError).toBe(true);
			expect(fixture.targetCalls.map((call) => call.environment)).toContain("production");
			expect(fixture.targetCalls.length).toBeGreaterThan(0);
			const orgList = await callTool(client, "list_quotum_actions", {});
			expect(orgList.isError).toBe(false);
			expect(fixture.byIdCalls.length).toBeGreaterThan(0);
		});
	});

	it("does not register mutation tools when no adapter is supplied", async () => {
		const fixture = createFixture({
			role: "Owner",
			includeChanges: false,
			managementEnabled: true,
		});
		expect(fixture.makeTools().descriptors.map((descriptor) => descriptor.name)).toEqual([
			"list_quotum_actions",
			"get_quotum_action",
		]);
		await withWorkflow(fixture.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", {});
			expect((listed.json as { counts: { mutation: number } }).counts.mutation).toBe(0);
		});
	});

	it("rejects authority loss when a grant is revoked", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecutionEnabled: true,
		});
		fixture.fakeChanges.failOn = {
			get: new MerchantError("MCP_AUTHORIZATION_REVOKED", "raw revoked secret", 401),
		};
		await withWorkflow(fixture.makeTools(), async (client) => {
			const result = await callTool(client, "get_quotum_change", {
				id: "44444444-4444-4444-8444-444444444444",
			});
			expect(result.isError).toBe(true);
			expect(errorCode(result)).toBe("MCP_AUTHORIZATION_REVOKED");
			expect(result.text).not.toContain("raw revoked secret");
		});
	});

	it("propagates structured errors from direct descriptor calls for invalid limits", async () => {
		const fixture = createFixture({ role: "Owner", sandboxExecutionEnabled: true });
		const tools = fixture.makeTools();
		const get = tools.descriptors.find((descriptor) => descriptor.name === "get_quotum_change");
		if (!get) throw new Error("Missing get tool");
		await expect(get.call({ id: "not-a-uuid" })).rejects.toBeInstanceOf(McpWorkflowToolError);
	});

	it("gates browser handoffs on a usable get_quotum_browser_link descriptor and filters lifecycle aliases", async () => {
		const aliases = [
			"get_mcp_capabilities",
			"get_billing_change",
			"list_billing_changes",
			"get_quotum_change",
			"list_quotum_changes",
		];
		const reads: McpWorkflowReadTool[] = [
			{
				name: "list_projects",
				title: "List projects",
				description: "Lists organization projects.",
				inputSchema: z.strictObject({}),
			},
			{
				name: "get_billing_configuration",
				title: "Billing configuration",
				description: "Reads billing configuration resources.",
				inputSchema: z.strictObject({ resource: z.string() }),
			},
			{
				name: "malformed_read",
				title: "Malformed read",
				description: "Malformed captured schema.",
				inputSchema: z.string(),
			},
			...aliases.map((name) => ({
				name,
				title: `Alias ${name}`,
				description: `Lifecycle or alias tool ${name}.`,
				inputSchema: z.strictObject({}),
			})),
		];
		const fixture = createFixture({ role: "Owner", managementEnabled: true, readTools: reads });
		await withWorkflow(fixture.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", {});
			expect(listed.isError).toBe(false);
			const payload = listed.json as {
				counts: { mutation: number; read: number; browser: number };
				actions: Array<{ action: string; kind: string }>;
			};
			expect(payload.counts.browser).toBe(0);
			expect(payload.actions.filter((entry) => entry.kind === "browser")).toEqual([]);
			expect(payload.actions.some((entry) => entry.action === "team.manage")).toBe(false);
			expect(payload.actions.some((entry) => entry.action === "get_quotum_browser_link")).toBe(
				false,
			);
			const readNames = payload.actions
				.filter((entry) => entry.kind === "read")
				.map((entry) => entry.action);
			expect(readNames).toEqual(
				expect.arrayContaining(["list_projects", "get_billing_configuration", "malformed_read"]),
			);
			for (const alias of aliases) expect(readNames).not.toContain(alias);
			for (const alias of aliases) {
				const detail = await callTool(client, "get_quotum_action", { action: alias });
				expect(detail.isError, alias).toBe(true);
				expect(errorCode(detail), alias).toBe("NOT_FOUND");
				expect(detail.text).not.toContain(alias);
			}
			const team = await callTool(client, "get_quotum_action", { action: "team.manage" });
			expect(team.isError).toBe(true);
			expect(errorCode(team)).toBe("NOT_FOUND");
			expect(team.text).not.toContain("quotum.management");
			expect(team.text).not.toContain("inputSchema");
			const targetFiltered = await callTool(client, "list_quotum_actions", {
				projectKey: "app",
				environment: "sandbox",
			});
			expect(targetFiltered.isError).toBe(false);
			expect((targetFiltered.json as { counts: { browser: number } }).counts.browser).toBe(0);
			const filteredTeam = await callTool(client, "get_quotum_action", {
				action: "team.manage",
				projectKey: "app",
				environment: "sandbox",
			});
			expect(filteredTeam.isError).toBe(true);
			expect(errorCode(filteredTeam)).toBe("NOT_FOUND");
			const invalidPair = await callTool(client, "list_quotum_actions", {
				projectKey: "app",
			});
			expect(invalidPair.isError).toBe(true);
			expect(invalidPair.text).not.toContain("app");
			const normalRead = await callTool(client, "get_quotum_action", { action: "list_projects" });
			expect(normalRead.isError).toBe(false);
			expect((normalRead.json as { inputSchema: { type: string } }).inputSchema.type).toBe(
				"object",
			);
			const malformed = await callTool(client, "get_quotum_action", {
				action: "malformed_read",
			});
			expect(malformed.isError).toBe(true);
			expect(errorCode(malformed)).toBe("BILLING_CONFIGURATION_UNAVAILABLE");
			expect(malformed.text).not.toContain('"properties":{}');
		});

		const browserReads: McpWorkflowReadTool[] = [
			{
				name: "get_quotum_browser_link",
				title: "Wrong browser descriptor",
				description: "Does not accept browser actions.",
				inputSchema: z.strictObject({ other: z.string() }),
			},
		];
		const browserFixture = createFixture({
			role: "Owner",
			managementEnabled: true,
			readTools: browserReads,
		});
		const browserTools = browserFixture.makeTools();
		await withWorkflow(browserTools, async (client) => {
			const before = await callTool(client, "list_quotum_actions", {});
			expect((before.json as { counts: { browser: number } }).counts.browser).toBe(0);
			const hidden = await callTool(client, "get_quotum_action", { action: "team.manage" });
			expect(errorCode(hidden)).toBe("NOT_FOUND");
			browserReads.splice(0, 1, {
				name: "get_quotum_browser_link",
				title: "Browser handoff link",
				description: "Returns one allowlisted browser handoff link.",
				inputSchema: z.strictObject({
					action: z.enum(["team.manage"]),
					projectKey: z.string().optional(),
					environment: z.enum(["sandbox", "production"]).optional(),
				}),
			});
			const restricted = await callTool(client, "list_quotum_actions", {});
			const browserEntries = (
				restricted.json as {
					actions: Array<{ action: string; kind: string }>;
				}
			).actions.filter((entry) => entry.kind === "browser");
			expect(browserEntries.map((entry) => entry.action)).toEqual(["team.manage"]);
			const unsupported = await callTool(client, "get_quotum_action", {
				action: "credentials.manage",
			});
			expect(errorCode(unsupported)).toBe("NOT_FOUND");
			const allowed = await callTool(client, "get_quotum_action", { action: "team.manage" });
			expect(allowed.isError).toBe(false);
		});

		const operator = createFixture({
			role: "Operator",
			managementEnabled: true,
			readTools: [
				{
					name: "list_projects",
					title: "List projects",
					description: "Lists organization projects.",
					inputSchema: z.strictObject({}),
				},
				{
					name: "validate_catalog",
					title: "Validate catalog",
					description: "Validates catalog intent.",
					inputSchema: z.strictObject({}),
				},
				{
					name: "get_billing_configuration",
					title: "Billing configuration",
					description: "Reads billing configuration.",
					inputSchema: z.strictObject({ resource: z.string() }),
				},
			],
		});
		await withWorkflow(operator.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", {
				projectKey: "app",
				environment: "sandbox",
			});
			expect(listed.isError).toBe(false);
			const readNames = (
				listed.json as { actions: Array<{ action: string; kind: string }> }
			).actions
				.filter((entry) => entry.kind === "read")
				.map((entry) => entry.action);
			expect(readNames).toEqual(expect.arrayContaining(["list_projects", "validate_catalog"]));
			expect(readNames).not.toContain("get_billing_configuration");
		});
	});

	it("reports conditional approval, per-environment step-up and visible credential access", async () => {
		const owner = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		await withWorkflow(owner.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", { kind: "mutation" });
			expect(listed.isError).toBe(false);
			const entries = (
				listed.json as {
					actions: Array<Record<string, unknown>>;
				}
			).actions;
			const byAction = new Map(entries.map((entry) => [String(entry.action), entry]));
			const catalog = byAction.get("catalog.publish");
			if (!catalog) throw new Error("Missing catalog entry");
			expect(catalog).toMatchObject({
				approvalRequired: null,
				approvalMode: "conditional",
				browserApprovalRequired: null,
				directExecution: {
					eligible: true,
					available: true,
					tool: "execute_quotum_change",
					decidingField: "directEligible",
				},
				stepUp: {
					required: null,
					requiredIn: ["production"],
					byEnvironment: { sandbox: false, production: true },
					description: "Step-up applies in production.",
				},
				approvalByEnvironment: [
					{
						environment: "sandbox",
						approvalRequired: null,
						approvalMode: "conditional",
						directExecutionAvailable: true,
						stepUpRequired: false,
					},
					{
						environment: "production",
						approvalRequired: true,
						approvalMode: "browser",
						directExecutionAvailable: false,
						stepUpRequired: true,
					},
				],
			});
			expect(JSON.stringify(catalog)).not.toContain(";");
			const contracts = byAction.get("contracts.publish");
			expect(contracts).toMatchObject({
				approvalRequired: true,
				approvalMode: "browser",
				browserApprovalRequired: true,
				directExecution: { eligible: false, available: false, tool: null },
				stepUp: { required: null, requiredIn: ["production"] },
			});
			const usage = byAction.get("usage.correct");
			expect(usage).toMatchObject({
				stepUp: { required: true, requiredIn: ["sandbox", "production"] },
			});
			const credentials = byAction.get("credentials.rotate");
			expect(credentials).toMatchObject({
				credentialAccess: ["full", "read_only"],
				stepUp: {
					bodyDependent: true,
					actionsByBody: {
						full: "credentials.rotate",
						read_only: "credentials.rotate_read_only",
					},
					required: null,
					requiredIn: ["production"],
				},
			});
			const project = byAction.get("projects.create");
			expect(project).toMatchObject({
				approvalRequired: true,
				approvalMode: "browser",
				browserApprovalRequired: true,
				directExecution: { eligible: false, available: false, tool: null },
				stepUp: { required: false, requiredIn: [] },
			});
			expect(project).not.toHaveProperty("approvalByEnvironment");

			const catalogDetail = await callTool(client, "get_quotum_action", {
				action: "catalog.publish",
			});
			expect(catalogDetail.isError).toBe(false);
			const detail = catalogDetail.json as {
				approvalPolicy: {
					mode: string;
					approvalRequired: boolean | null;
					browserApprovalRequired: boolean | null;
					directExecution: Record<string, unknown>;
					byEnvironment: unknown[];
				};
				stepUp: Record<string, unknown>;
				credentialAccess?: string[];
				guidance: { nextSteps: string[] };
			};
			expect(detail.approvalPolicy).toMatchObject({
				mode: "conditional",
				approvalRequired: null,
				browserApprovalRequired: null,
				directExecution: {
					eligible: true,
					available: true,
					tool: "execute_quotum_change",
					decidingField: "directEligible",
				},
			});
			expect(JSON.stringify(detail.stepUp)).toBe(JSON.stringify(catalog.stepUp));
			expect(detail.guidance.nextSteps.join(" ")).toContain("directEligible");
			expect(detail.guidance.nextSteps.join(" ").toLowerCase()).not.toContain("open approvalurl");
			expect(catalogDetail.text).not.toContain(";");

			const credentialDetail = await callTool(client, "get_quotum_action", {
				action: "credentials.rotate",
			});
			const credential = credentialDetail.json as {
				credentialAccess?: string[];
				stepUp: { required: boolean | null; requiredIn: string[]; actionsByBody?: unknown };
				approvalPolicy: { stepUp: { required: boolean | null; requiredIn: string[] } };
			};
			expect(credential.credentialAccess).toEqual(["full", "read_only"]);
			expect(credential.stepUp).toMatchObject({
				required: null,
				requiredIn: ["production"],
			});
			expect(credential.stepUp.actionsByBody).toBeDefined();
			expect(credential.approvalPolicy.stepUp).toMatchObject({
				required: null,
				requiredIn: ["production"],
			});
		});

		const developer = createFixture({
			role: "Developer",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		await withWorkflow(developer.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", { kind: "mutation" });
			const entries = (listed.json as { actions: Array<Record<string, unknown>> }).actions;
			const catalog = entries.find((entry) => entry.action === "catalog.publish");
			if (!catalog) throw new Error("Missing developer catalog entry");
			expect(catalog).toMatchObject({
				approvalRequired: null,
				approvalMode: "conditional",
				directExecution: { eligible: true, available: true },
				stepUp: { required: false, requiredIn: [], byEnvironment: { sandbox: false } },
			});
			expect(JSON.stringify(catalog)).not.toContain("production");
			expect(JSON.stringify(catalog)).not.toContain("catalog.publish.production");
			const catalogDetail = await callTool(client, "get_quotum_action", {
				action: "catalog.publish",
				projectKey: "app",
				environment: "sandbox",
			});
			expect(catalogDetail.isError).toBe(false);
			expect(catalogDetail.text).not.toContain("production");
			const catalogJson = catalogDetail.json as {
				permittedEnvironments: Array<{ environment: string; permission: string }>;
				permissions: Record<string, string>;
				approvalPolicy: { stepUp: { requiredIn: string[] } };
			};
			expect(catalogJson.permittedEnvironments.map((item) => item.environment)).toEqual([
				"sandbox",
			]);
			expect(catalogJson.permissions).toEqual({ sandbox: "catalog.publish.sandbox" });
			expect(catalogJson.approvalPolicy.stepUp.requiredIn).toEqual([]);
			const credentialDetail = await callTool(client, "get_quotum_action", {
				action: "credentials.rotate",
			});
			expect(credentialDetail.isError).toBe(false);
			expect(credentialDetail.text).not.toContain("production");
			expect((credentialDetail.json as { credentialAccess: string[] }).credentialAccess).toEqual([
				"full",
				"read_only",
			]);
			const handoff = await callTool(client, "get_quotum_action", {
				action: "credentials.manage",
				projectKey: "app",
				environment: "sandbox",
			});
			expect(handoff.isError).toBe(false);
			const handoffJson = handoff.json as {
				permittedEnvironments: Array<{ environment: string; permission: string }>;
				permission: Record<string, string>;
				inputSchema: {
					properties: { environment: { enum?: string[] } };
				};
			};
			expect(handoffJson.permittedEnvironments).toEqual([
				{ environment: "sandbox", permission: "credentials.sandbox" },
			]);
			expect(handoffJson.permission).toEqual({ sandbox: "credentials.sandbox" });
			expect(handoffJson.inputSchema.properties.environment.enum).toEqual(["sandbox"]);
			expect(handoff.text).not.toContain("production");
			expect(handoff.text).not.toContain("credentials.production");
			const productionCredential = await callTool(client, "get_quotum_action", {
				action: "credentials.rotate",
				projectKey: "app",
				environment: "production",
			});
			expect(productionCredential.isError).toBe(true);
			expect(errorCode(productionCredential)).toBe("NOT_FOUND");
			expect(productionCredential.text).not.toContain("production");
			expect(productionCredential.text).not.toContain("credentials");
		});

		const developerNoDirect = createFixture({
			role: "Developer",
			sandboxExecution: true,
			sandboxExecutionEnabled: false,
			managementEnabled: true,
		});
		await withWorkflow(developerNoDirect.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", { kind: "mutation" });
			const catalog = (listed.json as { actions: Array<Record<string, unknown>> }).actions.find(
				(entry) => entry.action === "catalog.publish",
			);
			if (!catalog) throw new Error("Missing catalog entry");
			expect(catalog).toMatchObject({
				approvalRequired: true,
				approvalMode: "browser",
				browserApprovalRequired: true,
				directExecution: { eligible: true, available: false, tool: null },
				stepUp: { required: false, requiredIn: [] },
			});
			const detail = await callTool(client, "get_quotum_action", {
				action: "catalog.publish",
				projectKey: "app",
				environment: "sandbox",
			});
			expect(detail.isError).toBe(false);
			const detailJson = detail.json as {
				approvalPolicy: {
					mode: string;
					approvalRequired: boolean | null;
					directExecution: { available: boolean; tool: string | null };
				};
				guidance: { nextSteps: string[] };
			};
			expect(detailJson.approvalPolicy).toMatchObject({
				mode: "browser",
				approvalRequired: true,
				directExecution: { available: false, tool: null },
			});
			expect(detailJson.guidance.nextSteps.join(" ")).not.toContain("execute_quotum_change");
		});
	});

	it("emits machine-readable prepare target conditions and action detail schemas", async () => {
		const fixture = createFixture({
			role: "Owner",
			permissions: [
				"project.create",
				"catalog.publish.sandbox",
				"webhooks.production",
				"operations.write",
			],
			managementEnabled: true,
			sandboxExecutionEnabled: false,
		});
		const validCatalog = {
			expectedRevision: 3,
			catalog: {
				features: [
					{
						key: "tokens",
						name: "Tokens",
						kind: "metered",
						meterKind: "consumable",
						unit: "credit",
						creditScale: 0,
						filterDimensions: [],
					},
				],
				plans: [],
				topups: [],
				rateCards: [],
			},
		};
		await withWorkflow(fixture.makeTools(), async (client) => {
			const tools = await listTools(client);
			const byName = new Map(tools.map((tool) => [tool.name, tool]));
			const prepare = byName.get("prepare_quotum_change");
			if (!prepare) throw new Error("Missing prepare tool");
			const schema = prepare.inputSchema as Record<string, unknown>;
			const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
			expect(ajv.validateSchema(schema)).toBe(true);
			expect(schema.type).toBe("object");
			expect(schema.additionalProperties).toBe(false);
			expect(schema).not.toHaveProperty("anyOf");
			expect(schema).not.toHaveProperty("oneOf");
			expect(schema.required).not.toContain("projectKey");
			expect(schema.required).not.toContain("environment");
			expect(Array.isArray(schema.allOf)).toBe(true);
			const conditions = schema.allOf as Array<Record<string, unknown>>;
			expect(conditions.length).toBeGreaterThanOrEqual(3);
			for (const condition of conditions) {
				const branches = condition.anyOf;
				expect(Array.isArray(branches)).toBe(true);
				if (!Array.isArray(branches)) continue;
				expect(branches).toHaveLength(2);
				expect(branches[0]).toHaveProperty("not");
			}
			expect(hasEmptyPrefixItems(schema)).toBe(false);
			expect(Buffer.byteLength(JSON.stringify(schema), "utf8")).toBeLessThan(100_000);
			const validate = ajv.compile(schema);
			const org = {
				requestKey: "req-org",
				reason: "Create a project",
				change: {
					action: "projects.create",
					parameters: [],
					body: { name: "Example Project", key: "example" },
				},
			};
			expect(validate(org)).toBe(true);
			expect(validate({ ...org, projectKey: "app", environment: "sandbox" })).toBe(false);
			expect(validate({ ...org, projectKey: "app" })).toBe(false);
			expect(validate({ ...org, environment: "sandbox" })).toBe(false);
			const catalogChange = {
				action: "catalog.publish",
				parameters: [],
				body: validCatalog,
			};
			const sandboxCatalog = {
				requestKey: "req-catalog",
				reason: "Publish a catalog",
				projectKey: "app",
				environment: "sandbox",
				change: catalogChange,
			};
			expect(validate(sandboxCatalog)).toBe(true);
			expect(validate({ ...sandboxCatalog, environment: "production" })).toBe(false);
			expect(
				validate({
					requestKey: "req-catalog",
					reason: "Publish a catalog",
					projectKey: "app",
					change: catalogChange,
				}),
			).toBe(false);
			const entityChange = {
				action: "entities.write",
				parameters: ["account-1"],
				body: { externalId: "team-a", kind: "team" },
			};
			const entitySandbox = {
				requestKey: "req-entity",
				reason: "Create an entity",
				projectKey: "app",
				environment: "sandbox",
				change: entityChange,
			};
			expect(validate(entitySandbox)).toBe(true);
			expect(validate({ ...entitySandbox, environment: "production" })).toBe(true);
			expect(
				validate({
					requestKey: "req-entity",
					reason: "Create an entity",
					projectKey: "app",
					change: entityChange,
				}),
			).toBe(false);
			const webhookChange = {
				action: "webhooks.endpoints.create",
				parameters: [],
				body: { url: "https://hooks.example.test/receiver", eventTypes: [] },
			};
			const webhookBase = {
				requestKey: "req-webhook",
				reason: "Create a webhook endpoint",
				change: webhookChange,
			};
			expect(validate({ ...webhookBase, projectKey: "app", environment: "production" })).toBe(true);
			expect(validate({ ...webhookBase, projectKey: "app", environment: "sandbox" })).toBe(false);
			expect(validate(webhookBase)).toBe(false);
			expect(
				validate({ ...entitySandbox, change: { ...entityChange, action: "unknown.action" } }),
			).toBe(false);

			const listTool = byName.get("list_quotum_actions");
			if (!listTool) throw new Error("Missing list_quotum_actions tool");
			const listValidate = ajv.compile(listTool.inputSchema);
			expect(listValidate({})).toBe(true);
			expect(listValidate({ kind: "mutation" })).toBe(true);
			expect(listValidate({ projectKey: "app" })).toBe(false);
			expect(listValidate({ environment: "sandbox" })).toBe(false);
			expect(listValidate({ projectKey: "app", environment: "sandbox" })).toBe(true);
			expect(listValidate({ projectKey: "app", environment: "staging" })).toBe(false);
			const getTool = byName.get("get_quotum_action");
			if (!getTool) throw new Error("Missing get_quotum_action tool");
			const getValidate = ajv.compile(getTool.inputSchema);
			expect(getValidate({ action: "catalog.publish" })).toBe(true);
			expect(getValidate({ action: "catalog.publish", projectKey: "app" })).toBe(false);
			expect(getValidate({ action: "catalog.publish", environment: "sandbox" })).toBe(false);
			expect(
				getValidate({
					action: "catalog.publish",
					projectKey: "app",
					environment: "sandbox",
				}),
			).toBe(true);

			const catalogDetail = await callTool(client, "get_quotum_action", {
				action: "catalog.publish",
			});
			expect(catalogDetail.isError).toBe(false);
			const detailSchema = (catalogDetail.json as { inputSchema: Record<string, unknown> })
				.inputSchema;
			expect(detailSchema).not.toHaveProperty("anyOf");
			expect(detailSchema).not.toHaveProperty("oneOf");
			expect(detailSchema).not.toHaveProperty("allOf");
			expect(hasEmptyPrefixItems(detailSchema)).toBe(false);
			const detailValidate = ajv.compile(detailSchema);
			expect(detailValidate(sandboxCatalog)).toBe(true);
			expect(detailValidate({ ...sandboxCatalog, environment: "production" })).toBe(false);
			expect(detailValidate({ ...sandboxCatalog, environment: "staging" })).toBe(false);
			const { projectKey: _projectKey, ...catalogWithoutProjectKey } = sandboxCatalog;
			const { environment: _environment, ...catalogWithoutEnvironment } = sandboxCatalog;
			expect(detailValidate(catalogWithoutProjectKey)).toBe(false);
			expect(detailValidate(catalogWithoutEnvironment)).toBe(false);
			expect(
				detailValidate({
					requestKey: "req-catalog",
					reason: "Publish a catalog",
					change: catalogChange,
				}),
			).toBe(false);
			expect(detailValidate(org)).toBe(false);
			const unknownAction = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-unknown",
				reason: "Unknown action",
				projectKey: "app",
				environment: "sandbox",
				change: { action: "unknown.action", parameters: [], body: {} },
			});
			expect(unknownAction.isError).toBe(true);
			expect(unknownAction.text).not.toContain("unknown.action");

			const projectDetail = await callTool(client, "get_quotum_action", {
				action: "projects.create",
			});
			expect(projectDetail.isError).toBe(false);
			const projectSchema = (projectDetail.json as { inputSchema: Record<string, unknown> })
				.inputSchema;
			const projectValidate = ajv.compile(projectSchema);
			expect(projectValidate(org)).toBe(true);
			expect(projectValidate({ ...org, projectKey: "app", environment: "sandbox" })).toBe(false);
			expect(projectValidate({ ...org, projectKey: "app" })).toBe(false);
			expect(projectValidate({ ...org, environment: "sandbox" })).toBe(false);
			expect(projectSchema.properties).not.toHaveProperty("projectKey");
			expect(projectSchema.properties).not.toHaveProperty("environment");
		});
	});

	it("sanitizes reason and parameters, preserves trusted change fields and keeps terminal execution idempotent", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		fixture.fakeChanges.rawViewHook = (view) => ({
			...view,
			reason:
				"Inspect https://user:pass@example.test/checkout?token=synthetic-reason-secret and synthetic-token-value-1234567890",
			parameters: ["account-1", "https://evil.example/checkout/session/synthetic-parameter-secret"],
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			const prepared = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-redact",
				reason: "Create an entity",
				projectKey: "app",
				environment: "sandbox",
				change: {
					action: "entities.write",
					parameters: ["account-1"],
					body: { externalId: "team-a", kind: "team" },
				},
			});
			expect(prepared.isError).toBe(false);
			expect(prepared.text).not.toContain("synthetic-reason-secret");
			expect(prepared.text).not.toContain("synthetic-parameter-secret");
			expect(prepared.text).not.toContain("user:pass");
			expect(prepared.text).not.toContain("sk_live_synthetic-token-value");
			expect(prepared.text).not.toContain(";");
			const view = prepared.json as {
				id: string;
				requestHash: string;
				status: string;
				directEligible: boolean;
				scope: unknown;
				approvalUrl: string;
				reason: string;
				parameters: string[];
				nextSteps: string[];
				approvalPolicy: {
					mode: string;
					approvalRequired: boolean | null;
					browserApprovalRequired: boolean;
				};
			};
			expect(view.status).toBe("pending");
			expect(view.directEligible).toBe(true);
			expect(view.scope).toEqual({
				kind: "merchant",
				organizationSlug: "acme",
				projectKey: "app",
				environment: "sandbox",
			});
			expect(view.approvalUrl).toBe(`${fixture.config.origin}/mcp/changes/${view.id}`);
			expect(view.reason).toContain("Inspect");
			expect(view.parameters[0]).toBe("account-1");
			expect(view.parameters[1]).toBe("[redacted-url]");
			expect(view.nextSteps[0]).toContain("execute_quotum_change");
			expect(view.nextSteps[0]).toContain(view.id);
			expect(view.nextSteps[0]).toContain(view.requestHash);
			expect(view.nextSteps.join(" ").toLowerCase()).not.toContain("open approvalurl");
			expect(view.nextSteps.join(" ")).not.toContain(";");
			expect(view.approvalPolicy).toMatchObject({
				mode: "conditional",
				approvalRequired: null,
				browserApprovalRequired: false,
			});

			const got = await callTool(client, "get_quotum_change", { id: view.id });
			expect(got.isError).toBe(false);
			expect(got.text).not.toContain("synthetic-reason-secret");
			expect(got.text).not.toContain("synthetic-parameter-secret");
			expect((got.json as { requestHash: string }).requestHash).toBe(view.requestHash);

			const listed = await callTool(client, "list_quotum_changes", {});
			expect(listed.isError).toBe(false);
			expect(listed.text).not.toContain("synthetic-reason-secret");
			const listEntry = (
				listed.json as {
					changes: Array<Record<string, unknown>>;
				}
			).changes[0];
			if (!listEntry) throw new Error("Missing listed change");
			expect(listEntry).toMatchObject({
				id: view.id,
				status: "pending",
				requestHash: view.requestHash,
				directEligible: true,
				scope: view.scope,
				approvalUrl: view.approvalUrl,
				approvalPolicy: {
					mode: "conditional",
					approvalRequired: null,
					browserApprovalRequired: false,
				},
			});
			expect(listEntry).not.toHaveProperty("before");
			expect(listEntry).not.toHaveProperty("after");
			expect(listEntry).not.toHaveProperty("result");
			expect(Array.isArray(listEntry.nextSteps)).toBe(true);
			expect((listEntry.nextSteps as string[])[0]).toContain("execute_quotum_change");
			expect((listEntry.nextSteps as string[])[0]).toContain(view.requestHash);

			const executed = await callTool(client, "execute_quotum_change", {
				id: view.id,
				requestHash: view.requestHash,
			});
			expect(executed.isError).toBe(false);
			const completed = executed.json as {
				status: string;
				directEligible: boolean;
				approvalPolicy: {
					mode: string;
					approvalRequired: boolean | null;
					browserApprovalRequired: boolean | null;
					directExecution: { available: boolean; tool: string | null };
				};
				nextSteps: string[];
			};
			expect(completed.status).toBe("completed");
			expect(completed.directEligible).toBe(false);
			expect(completed.approvalPolicy).toMatchObject({
				mode: "none",
				approvalRequired: false,
				browserApprovalRequired: false,
				directExecution: { available: false, tool: null },
			});
			expect(completed.nextSteps.join(" ")).not.toContain("execute_quotum_change");
			expect(executed.text).not.toContain(";");

			const duplicate = await callTool(client, "execute_quotum_change", {
				id: view.id,
				requestHash: view.requestHash,
			});
			expect(duplicate.isError).toBe(false);
			expect((duplicate.json as { status: string }).status).toBe("completed");
			expect(fixture.fakeChanges.executeCalls).toEqual([view.id, view.id]);
			const terminal = await callTool(client, "get_quotum_change", { id: view.id });
			expect(terminal.isError).toBe(false);
			expect(terminal.json).toMatchObject({
				id: view.id,
				status: "completed",
				requestHash: view.requestHash,
				result: { status: 200, body: { success: true, data: { applied: true } } },
			});
			const terminalList = await callTool(client, "list_quotum_changes", {});
			expect(terminalList.isError).toBe(false);
			const terminalEntry = (
				terminalList.json as { changes: Array<{ id: string; status: string }> }
			).changes.find((entry) => entry.id === view.id);
			expect(terminalEntry?.status).toBe("completed");
		});
	});

	it("rejects terminal preflight and raced non-execution statuses without side effects", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			const executeMethodCalls = () =>
				fixture.fakeChanges.calls.filter((call) => call.method === "execute").length;
			const expectUnchangedAccess = async (id: string, status: string) => {
				const got = await callTool(client, "get_quotum_change", { id });
				expect(got.isError).toBe(false);
				expect((got.json as { status: string }).status).toBe(status);
				const listed = await callTool(client, "list_quotum_changes", {});
				expect(listed.isError).toBe(false);
				const entry = (
					listed.json as { changes: Array<{ id: string; status: string }> }
				).changes.find((item) => item.id === id);
				expect(entry).toMatchObject({ id, status });
			};

			for (const status of ["cancelled", "rejected", "expired"] as const) {
				const view = await prepareDirectEntity(client, `terminal-${status}`);
				const stored = fixture.fakeChanges.state.get(view.id);
				if (!stored) throw new Error("Missing stored change");
				stored.status = status;
				const callsBefore = executeMethodCalls();
				const result = await callTool(client, "execute_quotum_change", {
					id: view.id,
					requestHash: view.requestHash,
				});
				expect(result.isError).toBe(true);
				expect(errorCode(result)).toBe("ACTION_REJECTED");
				expect(executeMethodCalls()).toBe(callsBefore);
				expect(fixture.fakeChanges.executeCalls).toEqual([]);
				expect(stored).toMatchObject({ status });
				expect(stored).not.toHaveProperty("result");
				await expectUnchangedAccess(view.id, status);
			}

			const unknown = await prepareDirectEntity(client, "terminal-unknown");
			const unknownStored = fixture.fakeChanges.state.get(unknown.id);
			if (!unknownStored) throw new Error("Missing stored change");
			unknownStored.status = "mystery";
			const unknownResult = await callTool(client, "execute_quotum_change", {
				id: unknown.id,
				requestHash: unknown.requestHash,
			});
			expect(unknownResult.isError).toBe(true);
			expect(errorCode(unknownResult)).toBe("BILLING_CONFIGURATION_UNAVAILABLE");
			expect(fixture.fakeChanges.executeCalls).toEqual([]);

			let raceStatus = "cancelled";
			fixture.fakeChanges.beforeExecuteHook = (change) => {
				change.status = raceStatus;
			};
			for (const status of ["cancelled", "rejected", "expired"] as const) {
				raceStatus = status;
				const view = await prepareDirectEntity(client, `race-${status}`);
				const stored = fixture.fakeChanges.state.get(view.id);
				if (!stored) throw new Error("Missing stored change");
				const callsBefore = executeMethodCalls();
				const result = await callTool(client, "execute_quotum_change", {
					id: view.id,
					requestHash: view.requestHash,
				});
				expect(result.isError).toBe(true);
				expect(errorCode(result)).toBe("ACTION_REJECTED");
				expect(executeMethodCalls()).toBe(callsBefore + 1);
				expect(fixture.fakeChanges.executeCalls).toEqual([]);
				expect(stored).toMatchObject({ status });
				expect(stored).not.toHaveProperty("result");
				await expectUnchangedAccess(view.id, status);
			}
		});
	});

	it("validates execution response identity and preserves completed replay and recovery statuses", async () => {
		const fixture = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			const executeMethodCalls = () =>
				fixture.fakeChanges.calls.filter((call) => call.method === "execute").length;

			const preflightId = await prepareDirectEntity(client, "bad-preflight-id");
			fixture.fakeChanges.rawViewHook = (view) =>
				view.status === "pending" ? { ...view, id: "55555555-5555-4555-8555-555555555555" } : view;
			const badPreflightId = await callTool(client, "execute_quotum_change", {
				id: preflightId.id,
				requestHash: preflightId.requestHash,
			});
			expect(badPreflightId.isError).toBe(true);
			expect(errorCode(badPreflightId)).toBe("BILLING_CONFIGURATION_UNAVAILABLE");
			expect(executeMethodCalls()).toBe(0);

			fixture.fakeChanges.rawViewHook = (view) =>
				view.status === "pending" ? { ...view, requestHash: "f".repeat(64) } : view;
			const badPreflightHash = await callTool(client, "execute_quotum_change", {
				id: preflightId.id,
				requestHash: preflightId.requestHash,
			});
			expect(badPreflightHash.isError).toBe(true);
			expect(errorCode(badPreflightHash)).toBe("INVALID_REQUEST");
			expect(executeMethodCalls()).toBe(0);
			fixture.fakeChanges.rawViewHook = undefined;

			let recoveryStatus = "applying";
			fixture.fakeChanges.beforeExecuteHook = (change) => {
				change.status = recoveryStatus;
			};
			for (const status of ["applying", "needs_review", "stale", "failed"] as const) {
				recoveryStatus = status;
				const view = await prepareDirectEntity(client, `recovery-${status}`);
				const result = await callTool(client, "execute_quotum_change", {
					id: view.id,
					requestHash: view.requestHash,
				});
				expect(result.isError).toBe(false);
				expect(result.json).toMatchObject({
					id: view.id,
					requestHash: view.requestHash,
					status,
				});
			}
			expect(fixture.fakeChanges.executeCalls).toEqual([]);
			fixture.fakeChanges.beforeExecuteHook = undefined;

			const resultId = await prepareDirectEntity(client, "bad-result-id");
			fixture.fakeChanges.rawViewHook = (view) =>
				view.status === "completed"
					? { ...view, id: "66666666-6666-4666-8666-666666666666" }
					: view;
			const badResultId = await callTool(client, "execute_quotum_change", {
				id: resultId.id,
				requestHash: resultId.requestHash,
			});
			expect(badResultId.isError).toBe(true);
			expect(errorCode(badResultId)).toBe("BILLING_CONFIGURATION_UNAVAILABLE");
			fixture.fakeChanges.rawViewHook = undefined;

			const resultHash = await prepareDirectEntity(client, "bad-result-hash");
			fixture.fakeChanges.rawViewHook = (view) =>
				view.status === "completed" ? { ...view, requestHash: "e".repeat(64) } : view;
			const badResultHash = await callTool(client, "execute_quotum_change", {
				id: resultHash.id,
				requestHash: resultHash.requestHash,
			});
			expect(badResultHash.isError).toBe(true);
			expect(errorCode(badResultHash)).toBe("BILLING_CONFIGURATION_UNAVAILABLE");
			fixture.fakeChanges.rawViewHook = undefined;

			const completed = await prepareDirectEntity(client, "completed-replay");
			const executed = await callTool(client, "execute_quotum_change", {
				id: completed.id,
				requestHash: completed.requestHash,
			});
			expect(executed.isError).toBe(false);
			const completedView = executed.json as { id: string; status: string; requestHash: string };
			expect(completedView).toMatchObject({
				id: completed.id,
				requestHash: completed.requestHash,
				status: "completed",
			});
			const repeated = await callTool(client, "execute_quotum_change", {
				id: completed.id,
				requestHash: completed.requestHash,
			});
			expect(repeated.isError).toBe(false);
			expect(repeated.json).toMatchObject({
				id: completed.id,
				requestHash: completed.requestHash,
				status: "completed",
			});
			const got = await callTool(client, "get_quotum_change", { id: completed.id });
			expect((got.json as { status: string }).status).toBe("completed");
			const listed = await callTool(client, "list_quotum_changes", {});
			const entry = (
				listed.json as { changes: Array<{ id: string; status: string }> }
			).changes.find((item) => item.id === completed.id);
			expect(entry?.status).toBe("completed");
		});
	});

	it("rejects malformed untrusted view objects and unknown error objects without leaking fields", async () => {
		const fixture = createFixture({ role: "Owner", managementEnabled: true });
		fixture.fakeChanges.rawViewHook = () => ({
			id: "not-a-uuid",
			action: "projects.create",
			reason: { secret: "synthetic-object-secret" },
			parameters: [{ secret: "synthetic-object-secret" }],
			disclosure: { value: "synthetic-disclosure-secret" },
			approvalUrl: "https://evil.example/private?token=synthetic-link-secret",
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			const prepared = await callTool(client, "prepare_quotum_change", {
				requestKey: "req-malformed-view",
				reason: "Create a project",
				change: {
					action: "projects.create",
					parameters: [],
					body: { name: "Example", key: "example" },
				},
			});
			expect(prepared.isError).toBe(true);
			expect(errorCode(prepared)).toBe("BILLING_CONFIGURATION_UNAVAILABLE");
			for (const secret of [
				"synthetic-object-secret",
				"synthetic-disclosure-secret",
				"synthetic-link-secret",
				"evil.example",
			])
				expect(prepared.text).not.toContain(secret);
		});
		const failing = createFixture({ role: "Owner", managementEnabled: true });
		failing.fakeChanges.failOn = {
			get: {
				code: "FORBIDDEN",
				message: "synthetic-object-error-secret",
				details: { privateUrl: "https://private.example/synthetic-error-link" },
			},
		};
		await withWorkflow(failing.makeTools(), async (client, logs) => {
			const result = await callTool(client, "get_quotum_change", {
				id: "44444444-4444-4444-8444-444444444444",
			});
			expect(result.isError).toBe(true);
			expect(errorCode(result)).toBe("BILLING_API_UNAVAILABLE");
			expect(result.text).not.toContain("synthetic-object-error-secret");
			expect(result.text).not.toContain("private.example");
			expect(logs.join(" ")).not.toContain("synthetic-object-error-secret");
		});
	});

	it("bounds oversized list discovery results and never emits fallback schemas", async () => {
		const manyReads: McpWorkflowReadTool[] = Array.from({ length: 600 }, (_, index) => ({
			name: `large_read_${index}`,
			title: `Large read ${index}`,
			description: "x".repeat(2000),
			inputSchema: z.strictObject({}),
		}));
		const fixture = createFixture({
			role: "Owner",
			managementEnabled: true,
			readTools: manyReads,
		});
		await withWorkflow(fixture.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", {});
			expect(listed.isError).toBe(true);
			expect(errorCode(listed)).toBe("RESULT_TOO_LARGE");
			expect(Buffer.byteLength(listed.text, "utf8")).toBeLessThan(maxResultBytes);
		});

		const full = createFixture({
			role: "Owner",
			sandboxExecution: true,
			sandboxExecutionEnabled: true,
			managementEnabled: true,
		});
		await withWorkflow(full.makeTools(), async (client) => {
			const listed = await callTool(client, "list_quotum_actions", {});
			expect(listed.isError).toBe(false);
			const safe = await callTool(client, "get_quotum_action", { action: "catalog.publish" });
			expect(safe.isError).toBe(false);
			const prepare = await listTools(client);
			const prepareTool = prepare.find((tool) => tool.name === "prepare_quotum_change");
			if (!prepareTool) throw new Error("Missing prepare tool");
			const schemaText = JSON.stringify(prepareTool.inputSchema);
			expect(hasEmptyPrefixItems(prepareTool.inputSchema)).toBe(false);
			expect(Buffer.byteLength(schemaText, "utf8")).toBeLessThan(100_000);
			expect(listed.text).not.toContain(";");
			expect(safe.text).not.toContain(";");
		});
	});
});
