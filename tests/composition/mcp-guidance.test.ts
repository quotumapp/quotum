import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import Ajv from "ajv/dist/2020";
import {
	maxCatalogBindingChanges,
	maxCatalogBindingsPerChange,
	maxCatalogComparisonKeys,
} from "../../src/composition/mcp-catalog-tools";
import {
	availableMcpBrowserHandoffs,
	createMcpGuidanceTools,
	MCP_BROWSER_HANDOFF_DEFINITIONS,
	MCP_BROWSER_HANDOFF_IDS,
	MCP_BROWSER_HANDOFFS,
	type McpGuidanceAuthorizationSource,
	type McpGuidanceEnvironmentAccess,
	type McpGuidanceGrant,
	type McpGuidanceManagement,
} from "../../src/composition/mcp-guidance";
import { sanitizeCatalogDiagnostic } from "../../src/composition/mcp-guidance-catalog";
import { type McpGuidanceTools, registerMcpGuidanceTools } from "../../src/mcp/guidance-tools";
import { maxResultBytes } from "../../src/mcp/results";
import type {
	MerchantBillingCommand,
	MerchantBillingPort,
} from "../../src/platform/application/billing-port";
import type { MerchantConfig } from "../../src/platform/config";
import type { MerchantRole, MerchantScope } from "../../src/platform/contracts";
import type {
	McpConnectionList,
	McpCredentialStatus,
	McpEnvironmentContext,
	McpOrganizationContext,
	McpReadiness,
} from "../../src/platform/mcp/management";
import {
	MCP_MANAGEMENT_PERMISSIONS,
	MCP_MANAGEMENT_SCOPE,
	MCP_PERMISSIONS,
	MCP_READ_SCOPE,
	MCP_SANDBOX_EXECUTE_SCOPE,
	MCP_WRITE_SCOPE,
} from "../../src/platform/mcp/permissions";
import { MerchantError } from "../../src/platform/security";
import type { MerchantStore } from "../../src/platform/store";

const principalId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const organizationSlug = "acme";
const authorizationId = "33333333-3333-4333-8333-333333333333";
const operationId = "44444444-4444-4444-8444-444444444444";
const allScopes = [
	MCP_READ_SCOPE,
	"offline_access",
	MCP_WRITE_SCOPE,
	MCP_MANAGEMENT_SCOPE,
	MCP_SANDBOX_EXECUTE_SCOPE,
] as const;

type Dispatch = (command: MerchantBillingCommand) => Promise<{ status: number; body: unknown }>;

interface FixtureOptions {
	readonly grant?: McpGuidanceGrant;
	readonly tokenScopes?: readonly string[];
	readonly config?: MerchantConfig;
	readonly unavailable?: readonly string[];
	readonly dispatch?: Dispatch;
	readonly management?: Partial<McpGuidanceManagement>;
	readonly projects?: readonly unknown[];
}

function makeConfig(
	overrides: {
		readonly writesEnabled?: boolean;
		readonly sandboxExecutionEnabled?: boolean;
		readonly origin?: string;
	} = {},
): MerchantConfig {
	return {
		origin: overrides.origin ?? "https://app.example.test",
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
	} as MerchantConfig;
}

function makeGrant(
	role: MerchantRole,
	overrides: Partial<Omit<McpGuidanceGrant, "member">> & {
		readonly member?: Partial<McpGuidanceGrant["member"]>;
	} = {},
): McpGuidanceGrant {
	const member: McpGuidanceGrant["member"] = {
		id: "55555555-5555-4555-8555-555555555555",
		organization_id: organizationId,
		principal_id: principalId,
		role,
		name: "Acme",
		slug: organizationSlug,
		member_limit: 3,
		session_idle_timeout_minutes: 1440,
		revision: 1,
		...(overrides.member ?? {}),
	};
	return {
		id: authorizationId,
		principal_id: principalId,
		organization_id: organizationId,
		organizationSlug,
		scopes: [...allScopes],
		permissions: [...MCP_PERMISSIONS],
		sandbox_execution: false,
		...overrides,
		member,
	};
}

function envAccess(
	grant: McpGuidanceGrant,
	target: { readonly projectKey: string; readonly environment: "sandbox" | "production" },
): McpGuidanceEnvironmentAccess {
	const scope: MerchantScope = {
		kind: "merchant",
		organizationSlug: grant.organizationSlug,
		projectKey: target.projectKey,
		environment: target.environment,
	};
	return {
		grant,
		member: grant.member,
		scope,
		context: {
			projectInstanceId: `instance-${target.projectKey}-${target.environment}`,
			actor: `merchant:${grant.principal_id}`,
		},
	};
}

const defaultProjects = [
	{
		id: "66666666-6666-4666-8666-666666666666",
		key: "app",
		name: "App",
		organizationSlug,
		instances: [
			{
				id: "77777777-7777-4777-8777-777777777777",
				platformProjectId: "66666666-6666-4666-8666-666666666666",
				key: "app-sandbox",
				name: "App",
				environment: "sandbox",
				lifecycleStatus: "active",
				internalProject: false,
			},
			{
				id: "88888888-8888-4888-8888-888888888888",
				platformProjectId: "66666666-6666-4666-8666-666666666666",
				key: "app-production",
				name: "App",
				environment: "production",
				lifecycleStatus: "active",
				internalProject: false,
			},
		],
	},
	{
		id: "99999999-9999-4999-8999-999999999999",
		key: "other",
		name: "Other app",
		organizationSlug: "other-org",
		instances: [
			{
				id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				platformProjectId: "99999999-9999-4999-8999-999999999999",
				key: "other-sandbox",
				name: "Other app",
				environment: "sandbox",
				lifecycleStatus: "active",
				internalProject: false,
			},
		],
	},
] as const;

function createFixture(options: FixtureOptions = {}) {
	const config = options.config ?? makeConfig();
	let currentGrant = options.grant ?? makeGrant("Owner");
	const tokenScopes = options.tokenScopes ?? allScopes;
	const byIdCalls: string[] = [];
	const targetCalls: Array<{
		projectKey: string;
		environment: "sandbox" | "production";
	}> = [];
	const unavailable = new Set(options.unavailable ?? []);
	const forPrincipalCalls: string[] = [];

	const authorizations: McpGuidanceAuthorizationSource = {
		async byId(id) {
			byIdCalls.push(id);
			return currentGrant;
		},
		async target(_id, target) {
			targetCalls.push({ projectKey: target.projectKey, environment: target.environment });
			if (unavailable.has(`${target.environment}:${target.projectKey}`)) {
				throw new MerchantError("CONTEXT_UNAVAILABLE", "synthetic-secret-unavailable-message", 404);
			}
			return envAccess(currentGrant, target);
		},
	};

	const store = {
		config,
		now: () => new Date("2026-06-01T12:00:00.000Z"),
		sql: {
			instances: {
				async forPrincipal(principal: string) {
					forPrincipalCalls.push(principal);
					return options.projects ?? defaultProjects;
				},
			},
		},
	} as unknown as MerchantStore;

	const team = {
		idleTimeoutMinutes: 1440 as const,
		roleDefinitions: [],
		organizationSlug,
		members: [
			{
				id: "member-1",
				name: "Alice",
				email: "a***@example.test",
				role: "Owner" as const,
				status: "active" as const,
			},
		],
		invitations: [
			{
				id: "invite-1",
				organizationName: "Acme",
				organizationSlug,
				email: "b***@example.test",
				role: "Developer" as const,
				expiresAt: "2026-06-02T00:00:00.000Z",
				status: "valid" as const,
			},
			{
				id: "invite-2",
				organizationName: "Acme",
				organizationSlug,
				email: "c***@example.test",
				role: "Viewer" as const,
				expiresAt: "2026-05-01T00:00:00.000Z",
				status: "expired" as const,
			},
		],
		canManage: true,
	};

	const provisioning: {
		[id: string]: {
			id: string;
			status: "succeeded" | "failed" | "provisioning";
			projectKey: string;
			organizationSlug: string;
			steps: Array<{
				environment: "sandbox" | "production";
				status: "pending" | "succeeded" | "failed";
			}>;
			retryable: boolean;
			credentialDelivery: "available" | "delivered" | "unavailable";
			error: string | null;
		};
	} = {
		[operationId]: {
			id: operationId,
			status: "succeeded",
			projectKey: "app",
			organizationSlug,
			steps: [
				{ environment: "production", status: "succeeded" },
				{ environment: "sandbox", status: "succeeded" },
			],
			retryable: false,
			credentialDelivery: "available",
			error: null,
		},
	};

	const readiness: McpReadiness = {
		instanceId: "instance-app-sandbox",
		instanceKey: "app-sandbox",
		lifecycleStatus: "active",
		ready: false,
		blockers: ["STRIPE_VALIDATION_REQUIRED"],
		blockerDetails: [
			{
				code: "STRIPE_VALIDATION_REQUIRED",
				gating: false,
				connectionKind: "stripe",
				observed: { validatedAt: null, maxAgeSeconds: 900 },
			},
		],
		catalogRevisionId: "rev-3",
		connections: [
			{
				id: "connection-1",
				kind: "stripe",
				revision: 2,
				enabled: true,
				activeVersionId: null,
				validatedAt: null,
				eventVerifiedAt: null,
			},
		],
		fingerprint: "fingerprint-1",
	};

	const connections: McpConnectionList = {
		connections: [
			{
				id: "connection-1",
				kind: "stripe",
				revision: 2,
				enabled: true,
				activeVersionId: null,
				validatedAt: null,
				eventVerifiedAt: null,
				drafts: [],
			},
		],
	};

	const credentialStatus: McpCredentialStatus = {
		full: { live: true, issuedAt: "2026-05-01T00:00:00.000Z" },
		readOnly: { live: false, issuedAt: null },
	};

	const managementCalls = {
		listTeam: [] as McpOrganizationContext[],
		getProvisioning: [] as Array<{ context: McpOrganizationContext; operationId: string }>,
		listConnections: [] as McpEnvironmentContext[],
		readiness: [] as McpEnvironmentContext[],
		credentialStatus: [] as McpEnvironmentContext[],
		preparePromotion: [] as McpEnvironmentContext[],
	};
	const overrides = options.management ?? {};
	const management: McpGuidanceManagement = {
		async listTeam(context) {
			managementCalls.listTeam.push(context);
			return overrides.listTeam ? await overrides.listTeam(context) : team;
		},
		async getProvisioning(context, id) {
			managementCalls.getProvisioning.push({ context, operationId: id });
			if (overrides.getProvisioning) return await overrides.getProvisioning(context, id);
			const found = provisioning[id];
			if (found === undefined) {
				throw new MerchantError("NOT_FOUND", "synthetic-secret-operation-message", 404);
			}
			return found;
		},
		async listConnections(context) {
			managementCalls.listConnections.push(context);
			return overrides.listConnections ? await overrides.listConnections(context) : connections;
		},
		async readiness(context) {
			managementCalls.readiness.push(context);
			return overrides.readiness ? await overrides.readiness(context) : readiness;
		},
		async credentialStatus(context) {
			managementCalls.credentialStatus.push(context);
			return overrides.credentialStatus
				? await overrides.credentialStatus(context)
				: credentialStatus;
		},
		async preparePromotion(context) {
			managementCalls.preparePromotion.push(context);
			if (overrides.preparePromotion) return await overrides.preparePromotion(context);
			return {
				catalog: {
					features: [],
					plans: [
						{
							key: "pro",
							providerBindings: [
								{ provider: "stripe", channel: "web", productKey: "prod_sandbox_1" },
							],
							basePrice: {
								key: "base",
								providerBindings: [
									{
										provider: "stripe",
										channel: "web",
										productKey: "price_sandbox_1",
									},
								],
							},
						},
					],
				},
				sourceRevisionId: "source-rev",
				targetRevisionId: "target-rev",
			};
		},
	};

	const portCalls: MerchantBillingCommand[] = [];
	const dispatch: Dispatch =
		options.dispatch ??
		(async () => ({
			status: 200,
			body: {
				success: true,
				data: {
					revisionId: "rev-3",
					revision: 3,
					intentHash: "hash-3",
					publishedAt: "2026-05-01T00:00:00.000Z",
					catalog: {
						features: [],
						plans: [],
						topups: [],
						rateCards: [],
					},
				},
			},
		}));
	const port: MerchantBillingPort = {
		async dispatch(command) {
			portCalls.push(command);
			return await dispatch(command);
		},
	};

	const makeTools = (
		overridesForTools: {
			readonly tokenScopes?: readonly string[];
			readonly includeGrant?: boolean;
			readonly grant?: McpGuidanceGrant;
		} = {},
	): McpGuidanceTools =>
		createMcpGuidanceTools({
			store,
			port,
			management,
			authorizations,
			authorizationId,
			tokenScopes: overridesForTools.tokenScopes ?? tokenScopes,
			...(overridesForTools.includeGrant === false
				? {}
				: { grant: overridesForTools.grant ?? currentGrant }),
		});

	return {
		authorizations,
		byIdCalls,
		config,
		forPrincipalCalls,
		management,
		managementCalls,
		portCalls,
		store,
		targetCalls,
		tokenScopes,
		makeTools,
		setGrant(next: McpGuidanceGrant) {
			currentGrant = next;
		},
		getGrant() {
			return currentGrant;
		},
	};
}

function toolText(result: unknown): string {
	const value = result as {
		content?: Array<{ type?: string; text?: string }>;
	};
	return (value.content ?? [])
		.filter((item) => item.type === "text")
		.map((item) => item.text ?? "")
		.join("");
}

function toolJson(result: unknown): unknown {
	return JSON.parse(toolText(result)) as unknown;
}

async function withRegisteredTools<T>(
	tools: McpGuidanceTools,
	work: (client: Client, logs: string[]) => Promise<T>,
): Promise<T> {
	const logs: string[] = [];
	const server = new McpServer({ name: "guidance-test", version: "1.0.0" });
	registerMcpGuidanceTools(server, tools, (line) => logs.push(line));
	const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "guidance-test-client", version: "1.0.0" });
	await client.connect(clientTransport);
	try {
		return await work(client, logs);
	} finally {
		await client.close();
		await server.close();
	}
}

async function expectToolError(
	tools: McpGuidanceTools,
	name: string,
	args: unknown,
	expected: { readonly code: string; readonly status: number; readonly message: string },
): Promise<{ readonly text: string; readonly logs: string[] }> {
	return await withRegisteredTools(tools, async (client, logs) => {
		const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
		expect(toolJson(result)).toEqual({
			error: { code: expected.code, status: expected.status, message: expected.message },
		});
		const text = toolText(result);
		return { text, logs };
	});
}

async function expectSchemaRejection(
	tools: McpGuidanceTools,
	name: string,
	args: unknown,
): Promise<void> {
	await withRegisteredTools(tools, async (client) => {
		const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
		expect((result as { isError?: boolean }).isError).toBe(true);
		expect(toolText(result)).not.toContain("synthetic-");
	});
}

const validCatalogInput = {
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
} as const;

function snapshot(
	revisionId: string,
	revision: number,
	catalog: unknown,
): {
	revisionId: string;
	revision: number;
	intentHash: string;
	publishedAt: string;
	catalog: unknown;
} {
	return {
		revisionId,
		revision,
		intentHash: `hash-${revision}`,
		publishedAt: "2026-05-01T00:00:00.000Z",
		catalog,
	};
}

describe("remote MCP guidance descriptors", () => {
	it("derives the fixed tool inventory, schemas and read-only annotations from one descriptor list", async () => {
		const fixture = createFixture();
		const tools = fixture.makeTools();
		const expectedNames = [
			"get_organization",
			"get_environment_readiness",
			"list_connections",
			"get_credential_status",
			"list_team",
			"get_provisioning_operation",
			"validate_catalog",
			"compare_catalogs",
			"prepare_catalog_promotion",
			"get_quotum_browser_link",
		];
		expect(tools.descriptors.map((descriptor) => descriptor.name)).toEqual(expectedNames);
		expect(new Set(tools.descriptors.map((descriptor) => descriptor.operation)).size).toBe(
			expectedNames.length,
		);
		for (const descriptor of tools.descriptors) {
			expect(descriptor.title.length).toBeGreaterThan(5);
			expect(descriptor.description.length).toBeGreaterThan(20);
			expect(descriptor.operation.length).toBeGreaterThan(3);
			expect(descriptor.approval.summary.length).toBeGreaterThan(10);
			expect(Object.isFrozen(descriptor)).toBe(true);
		}
		expect(
			tools.descriptors.find((descriptor) => descriptor.name === "prepare_catalog_promotion")
				?.approval,
		).toMatchObject({
			browserApprovalRequired: true,
			requiredPermission: "catalog.publish.production",
		});
		expect(
			tools.descriptors.find((descriptor) => descriptor.name === "list_team")?.description,
		).toContain("idleTimeoutMinutes");

		await withRegisteredTools(tools, async (client) => {
			const listed = await client.listTools();
			expect(listed.tools.map((tool) => tool.name)).toEqual(expectedNames);
			const ajv = new Ajv({ strict: false, allErrors: true });
			for (const tool of listed.tools) {
				const schema = tool.inputSchema as {
					type?: unknown;
					properties?: Record<string, unknown>;
					required?: string[];
					additionalProperties?: unknown;
				};
				expect(tool.annotations?.readOnlyHint).toBe(true);
				expect(tool.annotations?.openWorldHint).toBe(false);
				expect(ajv.validateSchema(tool.inputSchema), tool.name).toBe(true);
				expect(schema.type, tool.name).toBe("object");
				expect(typeof schema.properties, tool.name).toBe("object");
				if (Object.keys(schema.properties ?? {}).length > 0)
					expect(Array.isArray(schema.required), tool.name).toBe(true);
				expect(schema.additionalProperties, tool.name).toBe(false);
			}
			for (const name of [
				"get_environment_readiness",
				"list_connections",
				"get_credential_status",
				"validate_catalog",
				"prepare_catalog_promotion",
			]) {
				const tool = listed.tools.find((candidate) => candidate.name === name);
				expect(tool?.inputSchema.required ?? []).toContain("projectKey");
				expect(tool?.inputSchema.required ?? []).toContain("environment");
			}
			const order = listed.tools.find((candidate) => candidate.name === "get_organization");
			expect(Object.keys(order?.inputSchema.properties ?? {})).toEqual([]);
			expect(order?.inputSchema.required ?? []).toEqual([]);
			const compare = listed.tools.find((candidate) => candidate.name === "compare_catalogs");
			expect(Object.keys(compare?.inputSchema.properties ?? {})).toEqual(["projectKey"]);
			expect(compare?.inputSchema.required ?? []).toEqual(["projectKey"]);
			const provisioning = listed.tools.find(
				(candidate) => candidate.name === "get_provisioning_operation",
			);
			expect(Object.keys(provisioning?.inputSchema.properties ?? {})).toEqual(["operationId"]);
			expect(provisioning?.inputSchema.required ?? []).toEqual(["operationId"]);
			const browser = listed.tools.find(
				(candidate) => candidate.name === "get_quotum_browser_link",
			);
			expect(browser?.inputSchema.type).toBe("object");
			expect(Object.keys(browser?.inputSchema.properties ?? {}).sort()).toEqual([
				"action",
				"environment",
				"operationId",
				"projectKey",
			]);
			expect(browser?.inputSchema.required ?? []).toEqual(["action"]);
			expect(
				(browser?.inputSchema.properties?.action as { enum?: string[] } | undefined)?.enum,
			).toEqual([...MCP_BROWSER_HANDOFF_IDS]);
			expect(
				(browser?.inputSchema.properties?.environment as { enum?: string[] } | undefined)?.enum,
			).toEqual(["sandbox", "production"]);
			expect(browser?.inputSchema.additionalProperties).toBe(false);
		});
	});

	it("publishes distinct static browser handoff ids, targets and permission mappings", () => {
		expect(MCP_BROWSER_HANDOFF_IDS).toEqual([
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
		]);
		expect(new Set(MCP_BROWSER_HANDOFF_IDS).size).toBe(MCP_BROWSER_HANDOFF_IDS.length);
		expect(MCP_BROWSER_HANDOFF_DEFINITIONS).toHaveLength(MCP_BROWSER_HANDOFF_IDS.length);
		for (const id of MCP_BROWSER_HANDOFF_IDS) {
			const definition = MCP_BROWSER_HANDOFFS[id];
			expect(definition.id).toBe(id);
			expect(Object.isFrozen(definition)).toBe(true);
			expect(Object.isFrozen(definition.humanSteps)).toBe(true);
			expect(Object.isFrozen(definition.resumeWith)).toBe(true);
			expect(definition.routeTemplate.startsWith("/")).toBe(true);
			expect(definition.humanSteps.length).toBeGreaterThan(0);
			expect(definition.resumeWith.length).toBeGreaterThan(0);
		}
		expect(MCP_BROWSER_HANDOFFS["account.sign_in"]).toMatchObject({
			target: "public",
			permission: null,
			scope: MCP_READ_SCOPE,
		});
		expect(MCP_BROWSER_HANDOFFS["account.mcp_connections"]).toMatchObject({
			target: "organization",
			permission: null,
		});
		expect(MCP_BROWSER_HANDOFFS["team.manage"]).toMatchObject({
			target: "organization",
			permission: "team.manage",
			scope: MCP_MANAGEMENT_SCOPE,
		});
		expect(MCP_BROWSER_HANDOFFS["integrations.setup"]).toMatchObject({
			target: "environment",
			permission: { sandbox: "integrations.sandbox", production: "integrations.production" },
			scope: MCP_MANAGEMENT_SCOPE,
		});
		expect(MCP_BROWSER_HANDOFFS["webhooks.manage"].permission).toEqual({
			sandbox: "webhooks.sandbox",
			production: "webhooks.production",
		});
		expect(MCP_BROWSER_HANDOFFS["credentials.manage"].permission).toEqual({
			sandbox: "credentials.sandbox",
			production: "credentials.production",
		});
		expect(MCP_BROWSER_HANDOFFS["provisioning.credential"]).toMatchObject({
			target: "provisioning",
			permission: "credentials.sandbox",
		});
		expect(MCP_BROWSER_HANDOFFS["payment_setup.open"]).toMatchObject({
			target: "environment",
			permission: "operations.write",
			scope: MCP_WRITE_SCOPE,
		});
	});

	it("filters browser handoff actions and environments to effective token, role, grant and deployment policy", () => {
		const ownerFixture = createFixture();
		const ownerAvailability = availableMcpBrowserHandoffs({
			grant: ownerFixture.getGrant(),
			role: "Owner",
			tokenScopes: allScopes,
			config: ownerFixture.config,
		});
		expect(ownerAvailability.actionIds).toEqual(MCP_BROWSER_HANDOFF_IDS);
		expect(ownerAvailability.environments).toEqual(["sandbox", "production"]);
		const validOwnerInputs = [
			{ action: "account.sign_in" },
			{ action: "account.organization" },
			{ action: "account.mcp_connections" },
			{ action: "team.manage" },
			{ action: "integrations.setup", projectKey: "app", environment: "sandbox" },
			{ action: "projection.setup", projectKey: "app", environment: "production" },
			{ action: "webhooks.manage", projectKey: "app", environment: "sandbox" },
			{ action: "credentials.manage", projectKey: "app", environment: "production" },
			{ action: "provisioning.credential", operationId },
			{ action: "payment_setup.open", projectKey: "app", environment: "production" },
		];
		for (const input of validOwnerInputs)
			expect(ownerAvailability.inputSchema.safeParse(input).success, JSON.stringify(input)).toBe(
				true,
			);
		for (const input of [
			{ action: "account.sign_in", url: "https://evil.example/session?token=secret" },
			{ action: "account.mcp_connections", redirectUrl: "https://evil.example" },
			{ action: "integrations.setup", projectKey: "app", environment: "staging" },
			{ action: "integrations.setup", projectKey: "Bad Key", environment: "sandbox" },
			{ action: "provisioning.credential", operationId: "not-a-uuid" },
			{ action: "unknown.action" },
		])
			expect(ownerAvailability.inputSchema.safeParse(input).success, JSON.stringify(input)).toBe(
				false,
			);

		const viewerFixture = createFixture({ grant: makeGrant("Viewer") });
		const viewerAvailability = availableMcpBrowserHandoffs({
			grant: viewerFixture.getGrant(),
			role: "Viewer",
			tokenScopes: allScopes,
			config: viewerFixture.config,
		});
		expect(viewerAvailability.actionIds).toEqual([
			"account.sign_in",
			"account.organization",
			"account.mcp_connections",
		]);
		expect(viewerAvailability.environments).toEqual([]);
		expect(viewerAvailability.inputSchema.safeParse({ action: "integrations.setup" }).success).toBe(
			false,
		);
		expect(
			viewerAvailability.inputSchema.safeParse({
				action: "account.sign_in",
				projectKey: "app",
			}).success,
		).toBe(false);

		const developerFixture = createFixture({ grant: makeGrant("Developer") });
		const developerAvailability = availableMcpBrowserHandoffs({
			grant: developerFixture.getGrant(),
			role: "Developer",
			tokenScopes: allScopes,
			config: developerFixture.config,
		});
		expect(developerAvailability.actionIds).toEqual([
			"account.sign_in",
			"account.organization",
			"account.mcp_connections",
			"integrations.setup",
			"projection.setup",
			"webhooks.manage",
			"credentials.manage",
			"provisioning.credential",
		]);
		expect(developerAvailability.environments).toEqual(["sandbox"]);
		expect(
			developerAvailability.inputSchema.safeParse({
				action: "integrations.setup",
				projectKey: "app",
				environment: "sandbox",
			}).success,
		).toBe(true);
		expect(
			developerAvailability.inputSchema.safeParse({
				action: "integrations.setup",
				projectKey: "app",
				environment: "production",
			}).success,
		).toBe(false);
		expect(developerAvailability.inputSchema.safeParse({ action: "team.manage" }).success).toBe(
			false,
		);

		const operatorFixture = createFixture({ grant: makeGrant("Operator") });
		const operatorAvailability = availableMcpBrowserHandoffs({
			grant: operatorFixture.getGrant(),
			role: "Operator",
			tokenScopes: allScopes,
			config: operatorFixture.config,
		});
		expect(operatorAvailability.actionIds).toEqual([
			"account.sign_in",
			"account.organization",
			"account.mcp_connections",
		]);
		expect(operatorAvailability.environments).toEqual([]);

		const noManagementFixture = createFixture({
			tokenScopes: [MCP_READ_SCOPE, "offline_access", MCP_WRITE_SCOPE],
		});
		const noManagementAvailability = availableMcpBrowserHandoffs({
			grant: noManagementFixture.getGrant(),
			role: "Owner",
			tokenScopes: noManagementFixture.tokenScopes,
			config: noManagementFixture.config,
		});
		expect(noManagementAvailability.actionIds).toEqual([
			"account.sign_in",
			"account.organization",
			"account.mcp_connections",
			"payment_setup.open",
		]);
		expect(noManagementAvailability.environments).toEqual(["sandbox", "production"]);

		const partialFixture = createFixture({
			grant: makeGrant("Owner", { permissions: ["integrations.sandbox"] }),
		});
		const partialAvailability = availableMcpBrowserHandoffs({
			grant: partialFixture.getGrant(),
			role: "Owner",
			tokenScopes: allScopes,
			config: partialFixture.config,
		});
		expect(partialAvailability.actionIds).toEqual([
			"account.sign_in",
			"account.organization",
			"account.mcp_connections",
			"integrations.setup",
			"projection.setup",
		]);
		expect(partialAvailability.environments).toEqual(["sandbox"]);
		expect(
			partialAvailability.inputSchema.safeParse({
				action: "projection.setup",
				projectKey: "app",
				environment: "production",
			}).success,
		).toBe(false);

		const legacyFixture = createFixture({
			grant: makeGrant("Owner", {
				permissions: null,
				scopes: [MCP_READ_SCOPE, "offline_access", MCP_WRITE_SCOPE, MCP_MANAGEMENT_SCOPE],
			}),
		});
		expect(
			availableMcpBrowserHandoffs({
				grant: legacyFixture.getGrant(),
				role: "Owner",
				tokenScopes: allScopes,
				config: legacyFixture.config,
			}).actionIds,
		).toEqual(["account.sign_in", "account.organization", "account.mcp_connections"]);

		const disabledFixture = createFixture({ config: makeConfig({ writesEnabled: false }) });
		expect(
			availableMcpBrowserHandoffs({
				grant: disabledFixture.getGrant(),
				role: "Owner",
				tokenScopes: allScopes,
				config: disabledFixture.config,
			}).actionIds,
		).toEqual(["account.sign_in", "account.organization", "account.mcp_connections"]);

		const productionAvailability = availableMcpBrowserHandoffs({
			grant: developerFixture.getGrant(),
			role: "Developer",
			tokenScopes: allScopes,
			config: developerFixture.config,
			environment: "production",
		});
		expect(productionAvailability.environments).toEqual([]);
		expect(productionAvailability.actionIds).not.toContain("integrations.setup");
		expect(productionAvailability.actionIds).toContain("provisioning.credential");
	});
});

describe("remote MCP guidance role and consent scoping", () => {
	it("hides catalog-authoring tools for roles without catalog.author and rechecks live role per call", async () => {
		const viewerFixture = createFixture({ grant: makeGrant("Viewer") });
		const viewerNames = viewerFixture.makeTools().descriptors.map((descriptor) => descriptor.name);
		expect(viewerNames).not.toContain("validate_catalog");
		expect(viewerNames).not.toContain("prepare_catalog_promotion");
		expect(viewerNames).toContain("compare_catalogs");
		expect(viewerNames).toContain("get_organization");
		expect(viewerNames).toContain("list_team");
		expect(viewerNames).toContain("get_environment_readiness");

		const developerFixture = createFixture({ grant: makeGrant("Developer") });
		const developerNames = developerFixture
			.makeTools()
			.descriptors.map((descriptor) => descriptor.name);
		expect(developerNames).toContain("validate_catalog");
		expect(developerNames).toContain("prepare_catalog_promotion");

		const operatorFixture = createFixture({ grant: makeGrant("Operator") });
		expect(
			operatorFixture.makeTools().descriptors.map((descriptor) => descriptor.name),
		).not.toContain("validate_catalog");

		const fixture = createFixture();
		const tools = fixture.makeTools();
		fixture.setGrant(makeGrant("Viewer"));
		const denied = await expectToolError(
			tools,
			"validate_catalog",
			{ projectKey: "app", environment: "sandbox", ...validCatalogInput },
			{
				code: "FORBIDDEN",
				status: 403,
				message: "This connection is not authorized for that action.",
			},
		);
		expect(denied.text).not.toContain("synthetic-");
		expect(fixture.portCalls).toEqual([]);
		await expectToolError(
			tools,
			"prepare_catalog_promotion",
			{ projectKey: "app", environment: "production" },
			{
				code: "FORBIDDEN",
				status: 403,
				message: "This connection is not authorized for that action.",
			},
		);
		expect(fixture.managementCalls.preparePromotion).toEqual([]);
		expect(
			(await tools.read("get_organization", {})) as {
				role: string;
			},
		).toMatchObject({ role: "Viewer" });
	});

	it("requires mandatory read scopes at registration and fails closed without a fresh grant", async () => {
		const fixture = createFixture();
		const noRead = fixture.makeTools({ tokenScopes: ["offline_access"], includeGrant: false });
		expect(noRead.descriptors).toEqual([]);
		const noReadWithGrant = fixture.makeTools({ tokenScopes: ["offline_access"] });
		expect(noReadWithGrant.descriptors).toEqual([]);

		const noGrant = fixture.makeTools({ includeGrant: false });
		const names = noGrant.descriptors.map((descriptor) => descriptor.name);
		expect(names).toContain("get_organization");
		expect(names).toContain("compare_catalogs");
		expect(names).not.toContain("validate_catalog");
		expect(names).not.toContain("prepare_catalog_promotion");
		expect(names).not.toContain("get_quotum_browser_link");
		expect(await noGrant.read("get_organization", {})).toMatchObject({ role: "Owner" });
	});

	it("filters browser management actions by grant, token scope, role and deployment and rechecks fresh policy", async () => {
		const noManagementToken = createFixture({
			tokenScopes: [MCP_READ_SCOPE, "offline_access", MCP_WRITE_SCOPE],
		});
		const noManagementTools = noManagementToken.makeTools();
		for (const input of [
			{ action: "team.manage" },
			{ action: "integrations.setup", projectKey: "app", environment: "sandbox" },
		])
			await expectSchemaRejection(noManagementTools, "get_quotum_browser_link", input);
		const publicHandoff = (await noManagementTools.read("get_quotum_browser_link", {
			action: "account.mcp_connections",
		})) as { handoff: { link: string } };
		expect(publicHandoff.handoff.link).toBe("https://app.example.test/mcp?organization=acme");
		const paymentHandoff = (await noManagementTools.read("get_quotum_browser_link", {
			action: "payment_setup.open",
			projectKey: "app",
			environment: "sandbox",
		})) as { handoff: { requirements: { permission: string }; link: string } };
		expect(paymentHandoff.handoff.requirements.permission).toBe("operations.write");
		expect(paymentHandoff.handoff.link).toBe(
			"https://app.example.test/orgs/acme/projects/app/sandbox/operations",
		);

		const partialPermissions = createFixture({
			grant: makeGrant("Owner", { permissions: ["integrations.sandbox"] }),
		});
		const partialTools = partialPermissions.makeTools();
		expect(
			(
				(await partialTools.read("get_quotum_browser_link", {
					action: "integrations.setup",
					projectKey: "app",
					environment: "sandbox",
				})) as { handoff: { requirements: { permission: string } } }
			).handoff.requirements.permission,
		).toBe("integrations.sandbox");
		for (const input of [
			{ action: "team.manage" },
			{ action: "integrations.setup", projectKey: "app", environment: "production" },
			{ action: "payment_setup.open", projectKey: "app", environment: "sandbox" },
		])
			await expectSchemaRejection(partialTools, "get_quotum_browser_link", input);
		await expect(
			partialTools.read("get_quotum_browser_link", {
				action: "integrations.setup",
				projectKey: "app",
				environment: "production",
			}),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });

		const legacy = createFixture({
			grant: makeGrant("Owner", {
				permissions: null,
				scopes: [MCP_READ_SCOPE, "offline_access", MCP_WRITE_SCOPE, MCP_MANAGEMENT_SCOPE],
			}),
		});
		const legacyTools = legacy.makeTools();
		for (const input of [
			{ action: "team.manage" },
			{ action: "credentials.manage", projectKey: "app", environment: "sandbox" },
			{ action: "payment_setup.open", projectKey: "app", environment: "production" },
		])
			await expectSchemaRejection(legacyTools, "get_quotum_browser_link", input);
		expect(
			(
				(await legacyTools.read("get_quotum_browser_link", { action: "account.sign_in" })) as {
					handoff: { link: string };
				}
			).handoff.link,
		).toBe("https://app.example.test/sign-in");

		const writesDisabled = createFixture({ config: makeConfig({ writesEnabled: false }) });
		const disabledTools = writesDisabled.makeTools();
		for (const input of [
			{ action: "team.manage" },
			{ action: "integrations.setup", projectKey: "app", environment: "sandbox" },
			{ action: "payment_setup.open", projectKey: "app", environment: "sandbox" },
		])
			await expectSchemaRejection(disabledTools, "get_quotum_browser_link", input);
		expect(
			(
				(await disabledTools.read("get_quotum_browser_link", { action: "account.sign_in" })) as {
					handoff: { link: string };
				}
			).handoff.link,
		).toBe("https://app.example.test/sign-in");

		const downgraded = createFixture();
		const downgradedTools = downgraded.makeTools();
		downgraded.setGrant(makeGrant("Developer", { permissions: [...MCP_PERMISSIONS] }));
		for (const input of [
			{ action: "team.manage" },
			{ action: "integrations.setup", projectKey: "app", environment: "production" },
			{ action: "payment_setup.open", projectKey: "app", environment: "sandbox" },
		]) {
			await expectToolError(downgradedTools, "get_quotum_browser_link", input, {
				code: "FORBIDDEN",
				status: 403,
				message: "This connection is not authorized for that action.",
			});
		}
		expect(
			(
				(await downgradedTools.read("get_quotum_browser_link", {
					action: "integrations.setup",
					projectKey: "app",
					environment: "sandbox",
				})) as { handoff: { link: string } }
			).handoff.link,
		).toBe("https://app.example.test/orgs/acme/projects/app/sandbox/integrations");

		const deploymentChanged = createFixture();
		const deploymentTools = deploymentChanged.makeTools();
		deploymentChanged.config.mcp = {
			...(deploymentChanged.config.mcp ?? { origin: "https://api.example.test" }),
			writesEnabled: false,
		};
		await expectToolError(
			deploymentTools,
			"get_quotum_browser_link",
			{ action: "integrations.setup", projectKey: "app", environment: "sandbox" },
			{
				code: "MCP_WRITES_DISABLED",
				status: 403,
				message: "MCP writes are disabled.",
			},
		);

		const operator = createFixture({ grant: makeGrant("Operator") });
		const operatorTools = operator.makeTools();
		for (const input of [
			{ action: "integrations.setup", projectKey: "app", environment: "sandbox" },
			{ action: "payment_setup.open", projectKey: "app", environment: "sandbox" },
			{ action: "team.manage" },
		])
			await expectSchemaRejection(operatorTools, "get_quotum_browser_link", input);
		const operatorSchema = operatorTools.descriptors.find(
			(descriptor) => descriptor.name === "get_quotum_browser_link",
		)?.inputSchema;
		expect(
			operatorSchema?.safeParse({
				action: "integrations.setup",
				projectKey: "app",
				environment: "sandbox",
			}).success,
		).toBe(false);
	});
});

describe("remote MCP safe read guidance", () => {
	it("uses fresh scoped management contexts and preserves exact non-secret native shapes", async () => {
		const fixture = createFixture({
			projects: [
				{
					id: "66666666-6666-4666-8666-666666666666",
					key: "app",
					name: "App",
					organizationSlug,
					instances: [
						{
							id: "77777777-7777-4777-8777-777777777777",
							platformProjectId: "66666666-6666-4666-8666-666666666666",
							key: "app-sandbox",
							name: "App",
							environment: "sandbox",
							lifecycleStatus: "active",
							internalProject: false,
						},
						{
							id: "88888888-8888-4888-8888-888888888888",
							platformProjectId: "66666666-6666-4666-8666-666666666666",
							key: "app-production",
							name: "App",
							environment: "production",
							lifecycleStatus: "active",
							internalProject: false,
						},
						{
							id: "12121212-1212-4212-8212-121212121212",
							platformProjectId: "66666666-6666-4666-8666-666666666666",
							key: "app-suspended",
							name: "App",
							environment: "production",
							lifecycleStatus: "suspended",
							internalProject: false,
						},
						{
							id: "13131313-1313-4313-8313-131313131313",
							platformProjectId: "66666666-6666-4666-8666-666666666666",
							key: "app-internal",
							name: "App",
							environment: "internal",
							lifecycleStatus: "active",
							internalProject: true,
						},
					],
				},
				{
					id: "99999999-9999-4999-8999-999999999999",
					key: "paused",
					name: "Paused",
					organizationSlug,
					instances: [
						{
							id: "14141414-1414-4414-8414-141414141414",
							platformProjectId: "99999999-9999-4999-8999-999999999999",
							key: "paused-sandbox",
							name: "Paused",
							environment: "sandbox",
							lifecycleStatus: "suspended",
							internalProject: false,
						},
					],
				},
				{
					id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
					key: "other",
					name: "Other app",
					organizationSlug: "other-org",
					instances: [
						{
							id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab",
							platformProjectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
							key: "other-sandbox",
							name: "Other app",
							environment: "sandbox",
							lifecycleStatus: "active",
							internalProject: false,
						},
					],
				},
			],
		});
		const tools = fixture.makeTools();
		const expectedEnvContext: McpEnvironmentContext = {
			target: "environment",
			principalId,
			organizationSlug,
			scope: {
				kind: "merchant",
				organizationSlug,
				projectKey: "app",
				environment: "sandbox",
			},
			projectInstanceId: "instance-app-sandbox",
		};
		const readiness = (await tools.read("get_environment_readiness", {
			projectKey: "app",
			environment: "sandbox",
		})) as McpReadiness & {
			target: { projectKey: string; environment: string };
			informational: boolean;
			nextSteps: string[];
		};
		expect(fixture.managementCalls.readiness).toEqual([expectedEnvContext]);
		expect(fixture.targetCalls).toEqual([{ projectKey: "app", environment: "sandbox" }]);
		expect(readiness).toMatchObject({
			instanceKey: "app-sandbox",
			ready: false,
			blockers: ["STRIPE_VALIDATION_REQUIRED"],
			blockerDetails: [
				{
					code: "STRIPE_VALIDATION_REQUIRED",
					gating: false,
					connectionKind: "stripe",
					observed: { validatedAt: null, maxAgeSeconds: 900 },
				},
			],
			catalogRevisionId: "rev-3",
			informational: true,
			target: { projectKey: "app", environment: "sandbox" },
		});
		expect(readiness.nextSteps.join(" ")).toContain("integrations.setup");
		expect(readiness.nextSteps.join(" ")).toContain("credentials.manage");

		const connections = (await tools.read("list_connections", {
			projectKey: "app",
			environment: "production",
		})) as McpConnectionList & { nextSteps: string[] };
		expect(fixture.managementCalls.listConnections[0]).toEqual({
			...expectedEnvContext,
			scope: {
				kind: "merchant",
				organizationSlug,
				projectKey: "app",
				environment: "production",
			},
			projectInstanceId: "instance-app-production",
		});
		expect(connections.connections).toEqual([
			{
				id: "connection-1",
				kind: "stripe",
				revision: 2,
				enabled: true,
				activeVersionId: null,
				validatedAt: null,
				eventVerifiedAt: null,
				drafts: [],
			},
		]);
		expect(connections.connections[0]).not.toHaveProperty("settings");
		expect(connections.connections[0]).not.toHaveProperty("secrets");
		expect(connections.nextSteps.join(" ")).toContain("integrations.setup");
		expect(connections.nextSteps.join(" ")).not.toContain("credentials.manage");
		expect(JSON.stringify(connections)).not.toContain("https://");

		const credentialStatus = (await tools.read("get_credential_status", {
			projectKey: "app",
			environment: "sandbox",
		})) as McpCredentialStatus & { nextSteps: string[] };
		expect(credentialStatus).toMatchObject({
			full: { live: true, issuedAt: "2026-05-01T00:00:00.000Z" },
			readOnly: { live: false, issuedAt: null },
		});
		expect(credentialStatus).not.toHaveProperty("credential");
		expect(credentialStatus.nextSteps.join(" ")).toContain("never includes credential values");
		expect(credentialStatus.nextSteps.join(" ")).toContain("credentials.manage");

		const team = (await tools.read("list_team", {})) as {
			organizationSlug: string;
			idleTimeoutMinutes: number;
			members: Array<{ email: string }>;
			invitations: Array<{ status: string; email: string }>;
			canManage: boolean;
			nextSteps: string[];
		};
		expect(fixture.managementCalls.listTeam).toEqual([
			{ target: "organization", principalId, organizationSlug },
		]);
		expect(team.organizationSlug).toBe(organizationSlug);
		expect(team.idleTimeoutMinutes).toBe(1440);
		expect(team.members[0]?.email).toBe("a***@example.test");
		expect(team.invitations.map((invitation) => invitation.status)).toEqual(["valid", "expired"]);
		expect(team.invitations.map((invitation) => invitation.email)).toEqual([
			"b***@example.test",
			"c***@example.test",
		]);
		expect(team.canManage).toBe(true);
		expect(team.nextSteps.join(" ")).toContain("team.manage");
		expect(team.nextSteps.join(" ")).toContain("idleTimeoutMinutes");
		expect(team.nextSteps.join(" ")).toContain("organizations.session-timeout.update");
		expect(team.nextSteps.join(" ")).toContain("shortest timeout across active organizations wins");
		const teamJson = JSON.stringify(team);
		expect(teamJson).not.toContain("https://");
		for (const forbidden of [
			"sessionId",
			"session_id",
			"idleExpiresAt",
			"absoluteExpiresAt",
			"lastSeenAt",
			"token",
			"synthetic-secret",
		])
			expect(teamJson).not.toContain(forbidden);

		const organization = (await tools.read("get_organization", {})) as {
			organization: { slug: string; name: string };
			role: string;
			mcpPermissions: string[];
			limits: { projectLimit: number; memberLimit: number };
			counts: {
				projects: number;
				activeMembers: number;
				pendingInvitations: number;
			};
			setup: {
				projects: Array<{
					projectKey: string;
					name: string;
					environments: Array<{ environment: string; status: string }>;
				}>;
				projectsTruncated: boolean;
			};
		};
		expect(organization.organization).toEqual({ slug: "acme", name: "Acme" });
		expect(organization.role).toBe("Owner");
		expect(organization.mcpPermissions).toEqual([...MCP_PERMISSIONS]);
		expect(organization).not.toHaveProperty("capabilities");
		expect(organization.limits).toEqual({ projectLimit: 5, memberLimit: 3 });
		expect(organization.counts).toEqual({
			projects: 2,
			activeMembers: 1,
			pendingInvitations: 1,
		});
		expect(organization.setup.projects).toEqual([
			{
				projectKey: "app",
				name: "App",
				environments: [
					{ environment: "sandbox", status: "active" },
					{ environment: "production", status: "active" },
				],
			},
			{ projectKey: "paused", name: "Paused", environments: [] },
		]);
		expect(organization.setup.projectsTruncated).toBe(false);
		expect(JSON.stringify(organization)).not.toContain("other-org");
		expect(JSON.stringify(organization)).not.toContain("a***@example.test");
		expect(JSON.stringify(organization)).not.toContain("suspended");
		expect(JSON.stringify(organization)).not.toContain("internal");
		expect(fixture.forPrincipalCalls).toEqual([principalId]);
	});

	it("conditions read next steps and organization permissions on effective actions only", async () => {
		const viewer = createFixture({ grant: makeGrant("Viewer") });
		const viewerTools = viewer.makeTools();
		const viewerOrg = (await viewerTools.read("get_organization", {})) as {
			role: string;
			mcpPermissions: string[];
		};
		expect(viewerOrg.role).toBe("Viewer");
		expect(viewerOrg.mcpPermissions).toEqual([]);
		expect(viewerOrg).not.toHaveProperty("capabilities");
		const readiness = (await viewerTools.read("get_environment_readiness", {
			projectKey: "app",
			environment: "sandbox",
		})) as { nextSteps: string[] };
		expect(readiness.nextSteps.join(" ")).not.toContain("get_quotum_browser_link");
		for (const action of [
			"integrations.setup",
			"projection.setup",
			"webhooks.manage",
			"credentials.manage",
			"payment_setup.open",
		])
			expect(readiness.nextSteps.join(" ")).not.toContain(action);
		const connections = (await viewerTools.read("list_connections", {
			projectKey: "app",
			environment: "sandbox",
		})) as { nextSteps: string[] };
		expect(connections.nextSteps.join(" ")).not.toContain("get_quotum_browser_link");
		expect(connections.nextSteps.join(" ")).not.toContain("integrations.setup");
		const credential = (await viewerTools.read("get_credential_status", {
			projectKey: "app",
			environment: "sandbox",
		})) as { nextSteps: string[] };
		expect(credential.nextSteps.join(" ")).not.toContain("credentials.manage");
		const team = (await viewerTools.read("list_team", {})) as {
			idleTimeoutMinutes: number;
			members: Array<{ email: string }>;
			nextSteps: string[];
		};
		expect(team.idleTimeoutMinutes).toBe(1440);
		expect(team.members[0]?.email).toBe("a***@example.test");
		expect(team.nextSteps.join(" ")).not.toContain("team.manage");
		expect(team.nextSteps.join(" ")).not.toContain("organizations.session-timeout.update");
		expect(team.nextSteps.join(" ")).toContain("idleTimeoutMinutes");
		expect(team.nextSteps.join(" ")).toContain("shortest timeout across active organizations wins");
		const operation = (await viewerTools.read("get_provisioning_operation", {
			operationId,
		})) as { nextSteps: string[] };
		expect(operation.nextSteps.join(" ")).not.toContain("provisioning.credential");
		expect(operation.nextSteps.join(" ")).not.toContain("credentials.manage");

		const developer = createFixture({ grant: makeGrant("Developer") });
		const developerTools = developer.makeTools();
		const sandboxReadiness = (await developerTools.read("get_environment_readiness", {
			projectKey: "app",
			environment: "sandbox",
		})) as { nextSteps: string[] };
		expect(sandboxReadiness.nextSteps.join(" ")).toContain("integrations.setup");
		const productionReadiness = (await developerTools.read("get_environment_readiness", {
			projectKey: "app",
			environment: "production",
		})) as { nextSteps: string[] };
		expect(productionReadiness.nextSteps.join(" ")).not.toContain("get_quotum_browser_link");
		expect(productionReadiness.nextSteps.join(" ")).not.toContain("integrations.setup");

		const billingOnly = createFixture({
			grant: makeGrant("Owner", { permissions: ["operations.write"] }),
			tokenScopes: [MCP_READ_SCOPE, "offline_access", MCP_WRITE_SCOPE],
		});
		const billingTools = billingOnly.makeTools();
		const billingReadiness = (await billingTools.read("get_environment_readiness", {
			projectKey: "app",
			environment: "sandbox",
		})) as { nextSteps: string[] };
		expect(billingReadiness.nextSteps.join(" ")).not.toContain("get_quotum_browser_link");
		expect(billingReadiness.nextSteps.join(" ")).not.toContain("payment_setup.open");
		const billingConnections = (await billingTools.read("list_connections", {
			projectKey: "app",
			environment: "sandbox",
		})) as { nextSteps: string[] };
		expect(billingConnections.nextSteps.join(" ")).not.toContain("get_quotum_browser_link");
		const billingCredentials = (await billingTools.read("get_credential_status", {
			projectKey: "app",
			environment: "sandbox",
		})) as { nextSteps: string[] };
		expect(billingCredentials.nextSteps.join(" ")).not.toContain("credentials.manage");
		const billingOrg = (await billingTools.read("get_organization", {})) as {
			mcpPermissions: string[];
		};
		expect(billingOrg.mcpPermissions).toEqual(["operations.write"]);

		const managementOnly = createFixture({
			grant: makeGrant("Owner", { permissions: ["integrations.sandbox"] }),
			tokenScopes: [MCP_READ_SCOPE, "offline_access", MCP_MANAGEMENT_SCOPE],
		});
		const managementTools = managementOnly.makeTools();
		const managementReadiness = (await managementTools.read("get_environment_readiness", {
			projectKey: "app",
			environment: "sandbox",
		})) as { nextSteps: string[] };
		expect(managementReadiness.nextSteps.join(" ")).toContain("integrations.setup");
		const managementConnections = (await managementTools.read("list_connections", {
			projectKey: "app",
			environment: "sandbox",
		})) as { nextSteps: string[] };
		expect(managementConnections.nextSteps.join(" ")).toContain("integrations.setup");
		const managementCredentials = (await managementTools.read("get_credential_status", {
			projectKey: "app",
			environment: "sandbox",
		})) as { nextSteps: string[] };
		expect(managementCredentials.nextSteps.join(" ")).not.toContain("credentials.manage");
		const managementTeam = (await managementTools.read("list_team", {})) as {
			nextSteps: string[];
		};
		expect(managementTeam.nextSteps.join(" ")).not.toContain("team.manage");
		const managementOrg = (await managementTools.read("get_organization", {})) as {
			mcpPermissions: string[];
		};
		expect(managementOrg.mcpPermissions).toEqual(["integrations.sandbox"]);
	});

	it("validates provisioning operation ownership and never returns credential material", async () => {
		const fixture = createFixture();
		const tools = fixture.makeTools();
		const operation = (await tools.read("get_provisioning_operation", {
			operationId,
		})) as {
			id: string;
			status: string;
			credentialDelivery: string;
			projectKey: string;
			nextSteps: string[];
		};
		expect(fixture.managementCalls.getProvisioning).toEqual([
			{
				context: { target: "organization", principalId, organizationSlug },
				operationId,
			},
		]);
		expect(operation).toMatchObject({
			id: operationId,
			status: "succeeded",
			credentialDelivery: "available",
			projectKey: "app",
		});
		expect(operation.nextSteps.join(" ")).toContain("provisioning.credential");
		expect(JSON.stringify(operation)).not.toContain("synthetic-secret");

		const otherOperationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const crossOrg = await expectToolError(
			tools,
			"get_provisioning_operation",
			{ operationId: otherOperationId },
			{
				code: "NOT_FOUND",
				status: 404,
				message: "The requested resource was not found.",
			},
		);
		expect(crossOrg.text).not.toContain("synthetic-");
		expect(crossOrg.logs).toEqual([]);
	});

	it("rejects missing targets, raw internal errors and cross-organization arguments safely", async () => {
		const fixture = createFixture({
			unavailable: ["production:app"],
			management: {
				async readiness() {
					throw new Error("synthetic-secret-internal-error");
				},
			},
		});
		const tools = fixture.makeTools();
		for (const args of [
			{},
			{ projectKey: "app" },
			{ environment: "sandbox" },
			{ projectKey: "app", environment: "sandbox", organizationSlug: "other" },
			{ projectKey: "app", environment: "sandbox", projectInstanceId: "instance-other" },
			{ projectKey: "a".repeat(81), environment: "sandbox" },
			{ projectKey: "app", environment: "staging" },
		]) {
			await expectSchemaRejection(tools, "get_environment_readiness", args);
		}
		const internal = await expectToolError(
			tools,
			"get_environment_readiness",
			{ projectKey: "app", environment: "sandbox" },
			{
				code: "BILLING_CONFIGURATION_UNAVAILABLE",
				status: 503,
				message: "This read is unavailable.",
			},
		);
		expect(internal.text).not.toContain("synthetic-");
		expect(internal.logs).toEqual([]);

		const disabled = await expectToolError(
			tools,
			"list_connections",
			{ projectKey: "app", environment: "production" },
			{
				code: "CONTEXT_UNAVAILABLE",
				status: 404,
				message: "The selected environment is unavailable.",
			},
		);
		expect(disabled.text).not.toContain("synthetic-");
		expect(disabled.logs).toEqual([]);
	});
});

describe("remote MCP catalog guidance", () => {
	it("validates a catalog read-only, checks the authorized revision and leaves live validation to publish", async () => {
		const fixture = createFixture();
		const tools = fixture.makeTools();
		const result = (await tools.read("validate_catalog", {
			projectKey: "app",
			environment: "sandbox",
			...validCatalogInput,
		})) as {
			valid: boolean;
			readyToPropose: boolean;
			validation: {
				errors: unknown[];
				checked: string[];
				notChecked: string[];
			};
			revision: {
				expectedRevision: number | null;
				currentRevision: number | null;
				revisionId: string | null;
				matches: boolean;
			};
			previewGuidance: {
				createsDraft: boolean;
				publishes: boolean;
				action: string;
				requiredPermission: string;
			};
			organizationSlug: string;
		};
		expect(result).toMatchObject({
			valid: true,
			readyToPropose: true,
			revision: {
				expectedRevision: 3,
				currentRevision: 3,
				revisionId: "rev-3",
				matches: true,
			},
			previewGuidance: {
				createsDraft: false,
				publishes: false,
				action: "catalog.publish",
				requiredPermission: "catalog.publish.sandbox",
				browserApprovalRequired: true,
			},
			organizationSlug: "acme",
		});
		expect(result.validation.errors).toEqual([]);
		expect(result.validation.checked.length).toBe(3);
		expect(result.validation.notChecked.join(" ")).toContain("no catalog draft");
		expect(result.validation.notChecked.join(" ")).toContain("catalog.publish change");
		expect(fixture.portCalls).toHaveLength(1);
		expect(fixture.portCalls[0]).toEqual({
			operation: "catalog",
			parameters: [],
			projectInstanceId: "instance-app-sandbox",
			actor: `merchant:${principalId}`,
			query: {},
			body: undefined,
			idempotencyKey: null,
		});

		const mismatch = (await tools.read("validate_catalog", {
			projectKey: "app",
			environment: "production",
			...validCatalogInput,
			expectedRevision: 2,
		})) as {
			valid: boolean;
			readyToPropose: boolean;
			revision: { matches: boolean; expectedRevision: number; currentRevision: number };
			nextSteps: string[];
		};
		expect(mismatch).toMatchObject({
			valid: true,
			readyToPropose: false,
			revision: { matches: false, expectedRevision: 2, currentRevision: 3 },
		});
		expect(mismatch.nextSteps.join(" ")).toContain("current expectedRevision");

		const invalid = (await tools.read("validate_catalog", {
			projectKey: "app",
			environment: "sandbox",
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
					{
						key: "tokens",
						name: "Duplicate",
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
		})) as {
			valid: boolean;
			readyToPropose: boolean;
			validation: { errors: Array<{ issue: string; message: string }> };
		};
		expect(invalid.valid).toBe(false);
		expect(invalid.readyToPropose).toBe(false);
		expect(invalid.validation.errors).toHaveLength(1);
		expect(invalid.validation.errors[0]?.issue).toBe("catalog_intent");
		expect(invalid.validation.errors[0]?.message.length ?? 0).toBeGreaterThan(5);
		expect(invalid.validation.errors[0]?.message.length ?? 0).toBeLessThanOrEqual(500);

		await expectSchemaRejection(tools, "validate_catalog", {
			projectKey: "app",
			environment: "sandbox",
			expectedRevision: "3",
			catalog: validCatalogInput.catalog,
		});
	});

	it("compares same-project published catalogs with revision, key, retirement, default and binding diffs", async () => {
		const sandboxCatalog = {
			features: [
				{ key: "shared", name: "Shared", kind: "boolean" },
				{ key: "removedFeature", name: "Removed", kind: "boolean" },
			],
			plans: [
				{
					key: "pro",
					name: "Pro",
					version: 1,
					providerBindings: [{ provider: "stripe", channel: "web", productKey: "prod_sandbox" }],
				},
				{ key: "legacy", name: "Legacy", version: 1 },
			],
			topups: [],
			rateCards: [],
			gifts: [{ key: "gift-a", name: "Gift", promotionKey: "promo" }],
			retiredFeatureKeys: ["oldFeature"],
			retiredPlanKeys: [],
			retiredTopupKeys: [],
			retiredGiftKeys: [],
			defaultPlan: { planKey: "pro", entitlementKeys: ["shared"] },
		};
		const productionCatalog = {
			features: [
				{ key: "shared", name: "Shared v2", kind: "boolean" },
				{ key: "addedFeature", name: "Added", kind: "boolean" },
			],
			plans: [
				{
					key: "pro",
					name: "Pro",
					version: 1,
					providerBindings: [{ provider: "stripe", channel: "web", productKey: "prod_production" }],
				},
			],
			topups: [],
			rateCards: [],
			gifts: [],
			retiredFeatureKeys: [],
			retiredPlanKeys: ["legacy"],
			retiredTopupKeys: [],
			retiredGiftKeys: [],
			defaultPlan: null,
		};
		const fixture = createFixture({
			dispatch: async (command) => {
				if (command.operation !== "catalog") throw new Error("unexpected operation");
				return {
					status: 200,
					body: {
						success: true,
						data:
							command.projectInstanceId === "instance-app-sandbox"
								? snapshot("sandbox-rev-2", 2, sandboxCatalog)
								: snapshot("production-rev-5", 5, productionCatalog),
					},
				};
			},
		});
		const tools = fixture.makeTools();
		const diff = (await tools.read("compare_catalogs", { projectKey: "app" })) as {
			projectKey: string;
			pairedRead: boolean;
			environmentPair: { sandbox: string; production: string };
			sandbox: { revisionId: string; revision: number; hasCatalog: boolean };
			production: { revisionId: string; revision: number; hasCatalog: boolean };
			identical: boolean;
			defaultPlan: { sandbox: unknown; production: unknown; changed: boolean };
			changes: Record<
				"features" | "plans" | "topups" | "gifts" | "rateCards",
				{ added: string[]; removed: string[]; changed: string[]; truncated: boolean }
			>;
			retirements: Record<
				"features" | "plans" | "topups" | "gifts",
				{ added: string[]; removed: string[]; truncated: boolean }
			>;
			bindingChanges: Array<{
				kind: string;
				key: string;
				added: string[];
				removed: string[];
				truncated: boolean;
			}>;
			bindingChangesTruncated: boolean;
			limits: {
				maxKeysPerList: number;
				maxBindingChanges: number;
				maxBindingsPerChange: number;
			};
			nextSteps: string[];
		};
		expect(diff).toMatchObject({
			projectKey: "app",
			pairedRead: true,
			environmentPair: { sandbox: "sandbox", production: "production" },
			sandbox: { revisionId: "sandbox-rev-2", revision: 2, hasCatalog: true },
			production: { revisionId: "production-rev-5", revision: 5, hasCatalog: true },
			identical: false,
			defaultPlan: {
				sandbox: { planKey: "pro", entitlementKeys: ["shared"] },
				production: null,
				changed: true,
			},
			changes: {
				features: {
					added: ["addedFeature"],
					removed: ["removedFeature"],
					changed: ["shared"],
					truncated: false,
				},
				plans: {
					added: [],
					removed: ["legacy"],
					changed: ["pro"],
					truncated: false,
				},
				topups: { added: [], removed: [], changed: [], truncated: false },
				rateCards: { added: [], removed: [], changed: [], truncated: false },
				gifts: { added: [], removed: ["gift-a"], changed: [], truncated: false },
			},
			retirements: {
				features: { added: [], removed: ["oldFeature"], truncated: false },
				plans: { added: ["legacy"], removed: [], truncated: false },
				topups: { added: [], removed: [], truncated: false },
				gifts: { added: [], removed: [], truncated: false },
			},
			limits: {
				maxKeysPerList: maxCatalogComparisonKeys,
				maxBindingChanges: maxCatalogBindingChanges,
				maxBindingsPerChange: maxCatalogBindingsPerChange,
			},
		});
		expect(diff.bindingChanges).toContainEqual({
			kind: "plans",
			key: "pro",
			added: ["stripe:web:prod_production"],
			removed: ["stripe:web:prod_sandbox"],
			truncated: false,
		});
		expect(diff.bindingChangesTruncated).toBe(false);
		expect(diff.nextSteps.join(" ")).toContain("prepare_catalog_promotion");
		expect(diff.nextSteps.join(" ")).toContain("prepare_quotum_change");
		expect(diff.nextSteps.join(" ")).not.toContain("prepare_billing_change");
		expect(fixture.targetCalls).toEqual([
			{ projectKey: "app", environment: "sandbox" },
			{ projectKey: "app", environment: "production" },
		]);
		expect(fixture.portCalls.map((call) => call.operation)).toEqual(["catalog", "catalog"]);
		expect(fixture.portCalls[0]?.projectInstanceId).toBe("instance-app-sandbox");
		expect(fixture.portCalls[1]?.projectInstanceId).toBe("instance-app-production");

		const identicalFixture = createFixture({
			dispatch: async () => ({
				status: 200,
				body: {
					success: true,
					data: snapshot("rev-1", 1, { features: [], plans: [], topups: [], rateCards: [] }),
				},
			}),
		});
		const identical = (await identicalFixture.makeTools().read("compare_catalogs", {
			projectKey: "app",
		})) as {
			identical: boolean;
			defaultPlan: { changed: boolean };
			changes: Record<string, { added: string[]; removed: string[]; changed: string[] }>;
			nextSteps: string[];
		};
		expect(identical.identical).toBe(true);
		expect(identical.defaultPlan.changed).toBe(false);
		for (const kind of Object.values(identical.changes))
			expect(kind).toMatchObject({ added: [], removed: [], changed: [] });
		expect(identical.nextSteps.join(" ")).toContain("identical");

		const unavailable = createFixture({ unavailable: ["production:app"] });
		await expectToolError(
			unavailable.makeTools(),
			"compare_catalogs",
			{ projectKey: "app" },
			{
				code: "CONTEXT_UNAVAILABLE",
				status: 404,
				message: "The selected environment is unavailable.",
			},
		);
	});

	it("avoids inaccessible promotion hints for Viewer compare and Developer production publish", async () => {
		const different = createFixture({
			grant: makeGrant("Viewer"),
			dispatch: async (command) => ({
				status: 200,
				body: {
					success: true,
					data:
						command.projectInstanceId === "instance-app-sandbox"
							? snapshot("sandbox-rev-1", 1, {
									features: [{ key: "a" }],
									plans: [],
									topups: [],
									rateCards: [],
								})
							: snapshot("production-rev-2", 2, {
									features: [{ key: "a" }, { key: "b" }],
									plans: [],
									topups: [],
									rateCards: [],
								}),
				},
			}),
		});
		const viewerDiff = (await different.makeTools().read("compare_catalogs", {
			projectKey: "app",
		})) as { pairedRead: boolean; nextSteps: string[] };
		expect(viewerDiff.pairedRead).toBe(true);
		expect(viewerDiff.nextSteps.join(" ")).not.toContain("prepare_catalog_promotion");
		expect(viewerDiff.nextSteps.join(" ")).not.toContain("prepare_quotum_change");
		expect(viewerDiff.nextSteps.join(" ")).toContain("catalog.author");

		const developer = createFixture({ grant: makeGrant("Developer") });
		const developerTools = developer.makeTools();
		const productionValidation = (await developerTools.read("validate_catalog", {
			projectKey: "app",
			environment: "production",
			...validCatalogInput,
		})) as {
			readyToPropose: boolean;
			nextSteps: string[];
			previewGuidance: { requiredPermission: string };
		};
		expect(productionValidation.readyToPropose).toBe(true);
		expect(productionValidation.previewGuidance.requiredPermission).toBe(
			"catalog.publish.production",
		);
		expect(productionValidation.nextSteps.join(" ")).toContain("catalog.publish.production");
		expect(productionValidation.nextSteps.join(" ")).not.toContain("prepare_quotum_change");
		expect(productionValidation.nextSteps.join(" ")).not.toContain("execute_quotum_change");
		const promotion = (await developerTools.read("prepare_catalog_promotion", {
			projectKey: "app",
			environment: "production",
		})) as { nextSteps: string[] };
		expect(promotion.nextSteps.join(" ")).toContain("catalog.publish.production");
		expect(promotion.nextSteps.join(" ")).not.toContain("prepare_quotum_change");
		expect(promotion.nextSteps.join(" ")).not.toContain("execute_quotum_change");
		expect(promotion.nextSteps.join(" ")).toContain("does not prepare or apply");
	});

	it("bounds compare_catalogs keys, binding changes and total result size", async () => {
		const largeCatalog = (prefix: string) => ({
			features: Array.from({ length: 100 }, (_, index) => ({
				key: `${prefix}-${String(index).padStart(3, "0")}-${"k".repeat(100)}`,
				name: "Feature",
				kind: "boolean",
			})),
			plans: Array.from({ length: 100 }, (_, index) => ({
				key: `plan-${String(index).padStart(3, "0")}-${"p".repeat(80)}`,
				name: "Plan",
				version: 1,
				providerBindings: Array.from({ length: 8 }, (__, binding) => ({
					provider: "stripe",
					channel: "web",
					productKey: `prod_${prefix}_${index}_${binding}`,
				})),
			})),
			topups: [],
			rateCards: [],
		});
		const fixture = createFixture({
			dispatch: async (command) => ({
				status: 200,
				body: {
					success: true,
					data:
						command.projectInstanceId === "instance-app-sandbox"
							? snapshot("sandbox-rev-1", 1, largeCatalog("sandbox"))
							: snapshot("production-rev-1", 1, largeCatalog("production")),
				},
			}),
		});
		const tools = fixture.makeTools();
		const result = await tools.read("compare_catalogs", { projectKey: "app" });
		const text = JSON.stringify(result);
		expect(Buffer.byteLength(text, "utf8")).toBeLessThan(maxResultBytes);
		const diff = result as {
			changes: {
				features: { added: string[]; removed: string[]; truncated: boolean };
				plans: { changed: string[]; truncated: boolean };
			};
			bindingChanges: Array<{
				added: string[];
				removed: string[];
				truncated: boolean;
			}>;
			bindingChangesTruncated: boolean;
		};
		expect(diff.changes.features.added).toHaveLength(maxCatalogComparisonKeys);
		expect(diff.changes.features.removed).toHaveLength(maxCatalogComparisonKeys);
		expect(diff.changes.features.truncated).toBe(true);
		expect(diff.changes.plans.changed).toHaveLength(maxCatalogComparisonKeys);
		expect(diff.changes.plans.truncated).toBe(true);
		expect(diff.bindingChanges).toHaveLength(maxCatalogBindingChanges);
		expect(diff.bindingChangesTruncated).toBe(true);
		for (const change of diff.bindingChanges) {
			expect(change.added.length).toBeLessThanOrEqual(maxCatalogBindingsPerChange);
			expect(change.removed.length).toBeLessThanOrEqual(maxCatalogBindingsPerChange);
			expect(change.truncated).toBe(true);
		}
		await expectSchemaRejection(tools, "compare_catalogs", {
			projectKey: "app",
			organizationSlug: "other",
		});
	});

	it("prepares a non-binding production promotion preview with target revision and approval guidance", async () => {
		const fixture = createFixture({
			dispatch: async (command) => {
				expect(command.operation).toBe("catalog");
				expect(command.projectInstanceId).toBe("instance-app-production");
				return {
					status: 200,
					body: {
						success: true,
						data: snapshot("production-rev-4", 4, {
							features: [],
							plans: [],
							topups: [],
							rateCards: [],
						}),
					},
				};
			},
		});
		const tools = fixture.makeTools();
		const result = (await tools.read("prepare_catalog_promotion", {
			projectKey: "app",
			environment: "production",
		})) as {
			target: { projectKey: string; environment: string };
			catalog: {
				plans: Array<{
					key: string;
					providerBindings: unknown[];
					basePrice: { providerBindings: unknown[] };
				}>;
			};
			sourceRevisionId: string;
			targetRevisionId: string | null;
			currentTargetRevisionId: string | null;
			targetRevision: number | null;
			expectedRevision: number | null;
			providerBindingsStripped: boolean;
			approval: {
				action: string;
				requiredPermission: string;
				requiredCapability: string;
				browserApprovalRequired: boolean;
				remappingRequired: boolean;
				note: string;
			};
			nextSteps: string[];
		};
		expect(fixture.managementCalls.preparePromotion).toHaveLength(1);
		expect(fixture.managementCalls.preparePromotion[0]).toMatchObject({
			target: "environment",
			principalId,
			organizationSlug,
			projectInstanceId: "instance-app-production",
			scope: {
				kind: "merchant",
				organizationSlug,
				projectKey: "app",
				environment: "production",
			},
		});
		expect(result).toMatchObject({
			target: { projectKey: "app", environment: "production" },
			sourceRevisionId: "source-rev",
			targetRevisionId: "target-rev",
			currentTargetRevisionId: "production-rev-4",
			targetRevision: 4,
			expectedRevision: 4,
			providerBindingsStripped: true,
			approval: {
				action: "catalog.publish",
				requiredPermission: "catalog.publish.production",
				requiredCapability: "catalog.publish.production",
				browserApprovalRequired: true,
				remappingRequired: true,
			},
		});
		expect(result.catalog.plans[0]?.providerBindings).toEqual([]);
		expect(result.catalog.plans[0]?.basePrice.providerBindings).toEqual([]);
		expect(JSON.stringify(result)).not.toContain("prod_sandbox_1");
		expect(JSON.stringify(result)).not.toContain("price_sandbox_1");
		expect(result.approval.note).toContain("catalog.publish.production");
		expect(result.approval.note).toContain("Remap");
		expect(result.nextSteps.join(" ")).toContain("prepare_quotum_change");
		expect(result.nextSteps.join(" ")).toContain("approvalUrl");
		expect(result.nextSteps.join(" ")).toContain("step-up");
		expect(result.nextSteps.join(" ")).not.toContain("prepare_billing_change");
		expect(result.nextSteps.join(" ")).not.toContain("execute_quotum_change");
		expect(result.nextSteps.join(" ")).toContain("does not prepare or apply a change");
		expect(fixture.portCalls.map((call) => call.operation)).toEqual(["catalog"]);

		await expectSchemaRejection(tools, "prepare_catalog_promotion", {
			projectKey: "app",
			environment: "sandbox",
		});
		expect(fixture.managementCalls.preparePromotion).toHaveLength(1);

		const invalidTarget = createFixture({
			unavailable: ["production:app"],
		});
		await expectToolError(
			invalidTarget.makeTools(),
			"prepare_catalog_promotion",
			{ projectKey: "app", environment: "production" },
			{
				code: "CONTEXT_UNAVAILABLE",
				status: 404,
				message: "The selected environment is unavailable.",
			},
		);

		const failedPreview = createFixture({
			management: {
				async preparePromotion() {
					throw new MerchantError("CATALOG_REQUIRED", "synthetic-secret-message", 409);
				},
			},
		});
		const failed = await expectToolError(
			failedPreview.makeTools(),
			"prepare_catalog_promotion",
			{ projectKey: "app", environment: "production" },
			{
				code: "BILLING_CHANGE_PREVIEW_FAILED",
				status: 409,
				message: "Publish a sandbox catalog first.",
			},
		);
		expect(failed.text).not.toContain("synthetic-");
	});
});

describe("remote MCP catalog lifecycle guidance", () => {
	const fullFlags = () => makeConfig({ writesEnabled: true, sandboxExecutionEnabled: true });
	const directDeveloper = () => makeGrant("Developer", { sandbox_execution: true });

	interface ValidateLifecycleResult {
		readonly valid: boolean;
		readonly readyToPropose: boolean;
		readonly approvalPolicy: {
			readonly action: string;
			readonly environment: string;
			readonly mode: string;
			readonly requiredPermission: string;
			readonly browserApprovalRequired: boolean | null;
			readonly stepUpRequired: boolean;
			readonly directExecution: {
				readonly conditional: boolean;
				readonly tool?: string;
				readonly requiresPreparedDirectEligible?: boolean;
				readonly requiresPreparedIdAndRequestHash?: boolean;
				readonly requiredPermission?: string;
				readonly requiredScopes?: string[];
				readonly note?: string;
			};
			readonly note: string;
		};
		readonly previewGuidance: {
			readonly createsDraft: boolean;
			readonly publishes: boolean;
			readonly action: string;
			readonly requiredPermission: string;
			readonly browserApprovalRequired: boolean | null;
			readonly approvalPolicy: string;
			readonly note: string;
		};
		readonly validation: {
			readonly errors: Array<{ readonly issue: string; readonly message: string }>;
			readonly checked: string[];
			readonly notChecked: string[];
		};
		readonly revision: {
			readonly expectedRevision: number | null;
			readonly currentRevision: number | null;
			readonly revisionId: string | null;
			readonly matches: boolean;
		};
		readonly nextSteps: string[];
	}

	it("uses prepare_quotum_change and conditional execute_quotum_change only with full live sandbox policy", async () => {
		const fixture = createFixture({
			grant: directDeveloper(),
			config: fullFlags(),
		});
		const tools = fixture.makeTools();
		const validateTool = tools.descriptors.find(
			(descriptor) => descriptor.name === "validate_catalog",
		);
		expect(validateTool?.description).toContain("Publication approval policy");
		expect(validateTool?.description).not.toContain("prepare_billing_change");
		expect(validateTool?.description).not.toContain("execute_quotum_change");
		expect(validateTool?.approval.browserApprovalRequired).toBe(false);
		expect(validateTool?.approval.summary).toContain("browser confirmation and step-up");
		expect(validateTool?.approval.summary).toContain("directEligible: true");
		expect(validateTool?.approval.summary).not.toContain("prepare_billing_change");
		expect(validateTool?.approval.summary).not.toContain("execute_quotum_change");
		const promotionTool = tools.descriptors.find(
			(descriptor) => descriptor.name === "prepare_catalog_promotion",
		);
		expect(promotionTool?.approval.summary).toContain("browser confirmation and step-up");
		expect(promotionTool?.approval.summary).not.toContain("prepare_quotum_change");
		expect(promotionTool?.approval.summary).not.toContain("prepare_billing_change");
		expect(JSON.stringify(tools.descriptors)).not.toContain("prepare_billing_change");
		expect(JSON.stringify(tools.descriptors)).not.toContain("execute_quotum_change");

		const result = (await tools.read("validate_catalog", {
			projectKey: "app",
			environment: "sandbox",
			...validCatalogInput,
		})) as ValidateLifecycleResult;
		expect(result.valid).toBe(true);
		expect(result.readyToPropose).toBe(true);
		expect(result.previewGuidance).toMatchObject({
			createsDraft: false,
			publishes: false,
			action: "catalog.publish",
			requiredPermission: "catalog.publish.sandbox",
			browserApprovalRequired: null,
			approvalPolicy: "browser_approval_unless_prepared_direct_eligible",
		});
		expect(result.approvalPolicy).toMatchObject({
			action: "catalog.publish",
			environment: "sandbox",
			mode: "browser_approval_unless_prepared_direct_eligible",
			requiredPermission: "catalog.publish.sandbox",
			browserApprovalRequired: null,
			stepUpRequired: false,
			directExecution: {
				conditional: true,
				tool: "execute_quotum_change",
				requiresPreparedDirectEligible: true,
				requiresPreparedIdAndRequestHash: true,
				requiredPermission: "catalog.publish.sandbox",
				requiredScopes: [MCP_WRITE_SCOPE, MCP_SANDBOX_EXECUTE_SCOPE],
			},
		});
		expect(result.approvalPolicy.directExecution.note).toContain("directEligible: true");
		expect(result.approvalPolicy.directExecution.note).toContain("immutable id and requestHash");
		expect(result.approvalPolicy.note).toContain("browser approval");
		expect(result.approvalPolicy.note).toContain("directEligible: true");
		expect(result.previewGuidance.note).toContain("directEligible: true");
		const next = result.nextSteps.join(" ");
		expect(next).toContain("prepare_quotum_change");
		expect(next).toContain("execute_quotum_change");
		expect(next).toContain("catalog.publish");
		expect(next).toContain("directEligible: true");
		expect(next).toContain("immutable proposal id and requestHash");
		expect(next).not.toContain("prepare_billing_change");
		expect(next).not.toContain("will execute");
		expect(result).not.toHaveProperty("id");
		expect(result).not.toHaveProperty("requestHash");
		expect(result).not.toHaveProperty("approvalUrl");
		expect(fixture.portCalls.map((call) => call.operation)).toEqual(["catalog"]);
	});

	it("withholds execute_quotum_change when deployment flags, token scopes or live permission are absent", async () => {
		const disabledSandboxFlag = createFixture({
			grant: directDeveloper(),
			config: makeConfig({ writesEnabled: true, sandboxExecutionEnabled: false }),
		});
		const disabledResult = (await disabledSandboxFlag.makeTools().read("validate_catalog", {
			projectKey: "app",
			environment: "sandbox",
			...validCatalogInput,
		})) as ValidateLifecycleResult;
		expect(disabledResult.previewGuidance.browserApprovalRequired).toBe(true);
		expect(disabledResult.approvalPolicy).toMatchObject({
			mode: "browser_approval",
			browserApprovalRequired: true,
			stepUpRequired: false,
			directExecution: { conditional: false },
		});
		expect(JSON.stringify(disabledResult)).not.toContain("execute_quotum_change");
		expect(disabledResult.nextSteps.join(" ")).toContain("prepare_quotum_change");
		expect(disabledResult.nextSteps.join(" ")).toContain("browser");

		const disabledWrites = createFixture({
			grant: directDeveloper(),
			config: makeConfig({ writesEnabled: false, sandboxExecutionEnabled: false }),
		});
		const disabledWritesResult = (await disabledWrites.makeTools().read("validate_catalog", {
			projectKey: "app",
			environment: "sandbox",
			...validCatalogInput,
		})) as ValidateLifecycleResult;
		expect(disabledWritesResult.approvalPolicy).toMatchObject({
			mode: "browser_approval",
			browserApprovalRequired: true,
			directExecution: { conditional: false },
		});
		expect(JSON.stringify(disabledWritesResult)).not.toContain("execute_quotum_change");
		expect(disabledWritesResult.nextSteps.join(" ")).not.toContain("prepare_quotum_change");
		expect(disabledWritesResult.nextSteps.join(" ")).toContain("catalog.publish.sandbox");

		const attenuated = createFixture({
			grant: directDeveloper(),
			config: fullFlags(),
			tokenScopes: allScopes.filter((scope) => scope !== MCP_SANDBOX_EXECUTE_SCOPE),
		});
		const attenuatedResult = (await attenuated.makeTools().read("validate_catalog", {
			projectKey: "app",
			environment: "sandbox",
			...validCatalogInput,
		})) as ValidateLifecycleResult;
		expect(attenuatedResult.previewGuidance.browserApprovalRequired).toBe(true);
		expect(attenuatedResult.approvalPolicy).toMatchObject({
			mode: "browser_approval",
			browserApprovalRequired: true,
			directExecution: { conditional: false },
		});
		expect(JSON.stringify(attenuatedResult)).not.toContain("execute_quotum_change");
		expect(attenuatedResult.nextSteps.join(" ")).toContain("prepare_quotum_change");
		expect(attenuatedResult.nextSteps.join(" ")).not.toContain("execute_quotum_change");

		const attenuatedWrite = createFixture({
			grant: directDeveloper(),
			config: fullFlags(),
			tokenScopes: [
				MCP_READ_SCOPE,
				"offline_access",
				MCP_MANAGEMENT_SCOPE,
				MCP_SANDBOX_EXECUTE_SCOPE,
			],
		});
		const attenuatedWriteResult = (await attenuatedWrite.makeTools().read("validate_catalog", {
			projectKey: "app",
			environment: "sandbox",
			...validCatalogInput,
		})) as ValidateLifecycleResult;
		expect(attenuatedWriteResult.approvalPolicy).toMatchObject({
			mode: "browser_approval",
			browserApprovalRequired: true,
			directExecution: { conditional: false },
		});
		expect(JSON.stringify(attenuatedWriteResult)).not.toContain("execute_quotum_change");
		expect(attenuatedWriteResult.nextSteps.join(" ")).not.toContain("prepare_quotum_change");
		expect(attenuatedWriteResult.nextSteps.join(" ")).not.toContain("execute_quotum_change");

		const missingCatalogPermission = createFixture({
			grant: makeGrant("Owner", {
				sandbox_execution: true,
				permissions: ["operations.write"],
			}),
			config: fullFlags(),
		});
		const missingPermissionResult = (await missingCatalogPermission
			.makeTools()
			.read("validate_catalog", {
				projectKey: "app",
				environment: "sandbox",
				...validCatalogInput,
			})) as ValidateLifecycleResult;
		expect(missingPermissionResult.approvalPolicy).toMatchObject({
			mode: "browser_approval",
			browserApprovalRequired: true,
			directExecution: { conditional: false },
		});
		expect(JSON.stringify(missingPermissionResult)).not.toContain("execute_quotum_change");
		expect(missingPermissionResult.nextSteps.join(" ")).not.toContain("prepare_quotum_change");
		expect(missingPermissionResult.nextSteps.join(" ")).not.toContain("execute_quotum_change");

		const withoutOptIn = createFixture({
			grant: makeGrant("Developer"),
			config: fullFlags(),
		});
		const withoutOptInResult = (await withoutOptIn.makeTools().read("validate_catalog", {
			projectKey: "app",
			environment: "sandbox",
			...validCatalogInput,
		})) as ValidateLifecycleResult;
		expect(withoutOptInResult.approvalPolicy).toMatchObject({
			mode: "browser_approval",
			requiredPermission: "catalog.publish.sandbox",
			browserApprovalRequired: true,
			directExecution: { conditional: false },
		});
		expect(JSON.stringify(withoutOptInResult)).not.toContain("execute_quotum_change");
		expect(withoutOptInResult.nextSteps.join(" ")).toContain("prepare_quotum_change");
		expect(withoutOptInResult.nextSteps.join(" ")).not.toContain("execute_quotum_change");
	});

	it("always requires browser confirmation and step-up for production and withholds preparation hints for stale revisions or absent grants", async () => {
		const production = createFixture({
			grant: makeGrant("Owner", { sandbox_execution: true }),
			config: fullFlags(),
		});
		const productionResult = (await production.makeTools().read("validate_catalog", {
			projectKey: "app",
			environment: "production",
			...validCatalogInput,
		})) as ValidateLifecycleResult;
		expect(productionResult.previewGuidance).toMatchObject({
			browserApprovalRequired: true,
			approvalPolicy: "browser_approval_and_step_up",
		});
		expect(productionResult.approvalPolicy).toMatchObject({
			mode: "browser_approval_and_step_up",
			requiredPermission: "catalog.publish.production",
			browserApprovalRequired: true,
			stepUpRequired: true,
			directExecution: { conditional: false },
		});
		expect(JSON.stringify(productionResult)).not.toContain("execute_quotum_change");
		const productionNext = productionResult.nextSteps.join(" ");
		expect(productionNext).toContain("prepare_quotum_change");
		expect(productionNext).toContain("browser");
		expect(productionNext).toContain("step-up");
		expect(productionNext).not.toContain("execute_quotum_change");
		expect(productionNext).not.toContain("prepare_billing_change");

		const staleFixture = createFixture({
			grant: directDeveloper(),
			config: fullFlags(),
		});
		const staleResult = (await staleFixture.makeTools().read("validate_catalog", {
			projectKey: "app",
			environment: "sandbox",
			...validCatalogInput,
			expectedRevision: 2,
		})) as ValidateLifecycleResult;
		expect(staleResult.readyToPropose).toBe(false);
		expect(staleResult.revision.matches).toBe(false);
		const staleNext = staleResult.nextSteps.join(" ");
		expect(staleNext).toContain("current expectedRevision");
		expect(staleNext).not.toContain("prepare_quotum_change");
		expect(staleNext).not.toContain("execute_quotum_change");
		expect(staleNext).not.toContain("prepare_billing_change");

		const noGrantFixture = createFixture();
		const noGrantTools = noGrantFixture.makeTools({ includeGrant: false });
		expect(noGrantTools.descriptors.map((descriptor) => descriptor.name)).not.toContain(
			"validate_catalog",
		);
		await expect(
			noGrantTools.read("validate_catalog", {
				projectKey: "app",
				environment: "sandbox",
				...validCatalogInput,
			}),
		).rejects.toThrow("Unknown guidance tool: validate_catalog");
	});

	it("sanitizes validation diagnostics, preserves actionable feedback and never echoes secrets or unsafe URLs", async () => {
		const fixture = createFixture({ grant: makeGrant("Developer") });
		const result = (await fixture.makeTools().read("validate_catalog", {
			projectKey: "app",
			environment: "sandbox",
			expectedRevision: 3,
			catalog: {
				features: [
					{
						key: "sk_live_abcdefghijklmnop",
						name: "Synthetic secret feature",
						kind: "boolean",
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
		})) as ValidateLifecycleResult;
		expect(result.valid).toBe(false);
		expect(result.validation.errors).toHaveLength(1);
		const message = result.validation.errors[0]?.message ?? "";
		expect(message).toContain("Boolean feature");
		expect(message).toContain("cannot declare meter semantics");
		expect(message).toContain("[redacted]");
		expect(message).not.toContain("sk_live_");
		expect(message).not.toContain("synthetic-secret");

		const diagnostic = sanitizeCatalogDiagnostic(
			"Catalog invalid at https://checkout.example/session/secret?token=synthetic-secret Bearer syntheticsecret123456 sk_live_abcdefghijklmnop and https://evil.example/path?token=querysecret",
			500,
		);
		expect(diagnostic).toContain("Catalog invalid at");
		expect(diagnostic).toContain("[redacted-url]");
		expect(diagnostic).not.toContain("checkout.example");
		expect(diagnostic).not.toContain("synthetic-secret");
		expect(diagnostic).not.toContain("syntheticsecret123456");
		expect(diagnostic).not.toContain("sk_live_");
		expect(diagnostic).not.toContain("querysecret");
		expect(diagnostic).not.toContain("token=");

		const bounded = sanitizeCatalogDiagnostic(`Actionable\u0000 detail ${"x".repeat(1000)}`, 40);
		expect(bounded.length).toBeLessThanOrEqual(40);
		expect(bounded).not.toContain("\u0000");
		expect(bounded).toContain("Actionable detail");
	});
});

describe("remote MCP browser handoff links", () => {
	it("returns allowlisted absolute console links, human steps and resume guidance without claiming completion", async () => {
		const fixture = createFixture();
		const tools = fixture.makeTools();
		const cases: Array<{
			input: Record<string, unknown> & { action: string };
			link: string;
			permission: string | null;
			target: string;
		}> = [
			{
				input: { action: "account.sign_in" },
				link: "https://app.example.test/sign-in",
				permission: null,
				target: "public",
			},
			{
				input: { action: "account.organization" },
				link: "https://app.example.test/organization?organization=acme",
				permission: null,
				target: "organization",
			},
			{
				input: { action: "account.mcp_connections" },
				link: "https://app.example.test/mcp?organization=acme",
				permission: null,
				target: "organization",
			},
			{
				input: { action: "team.manage" },
				link: "https://app.example.test/team?organization=acme",
				permission: "team.manage",
				target: "organization",
			},
			{
				input: {
					action: "integrations.setup",
					projectKey: "app",
					environment: "sandbox",
				},
				link: "https://app.example.test/orgs/acme/projects/app/sandbox/integrations",
				permission: "integrations.sandbox",
				target: "environment",
			},
			{
				input: {
					action: "integrations.setup",
					projectKey: "app",
					environment: "production",
				},
				link: "https://app.example.test/orgs/acme/projects/app/production/integrations",
				permission: "integrations.production",
				target: "environment",
			},
			{
				input: {
					action: "projection.setup",
					projectKey: "app",
					environment: "sandbox",
				},
				link: "https://app.example.test/orgs/acme/projects/app/sandbox/credentials",
				permission: "integrations.sandbox",
				target: "environment",
			},
			{
				input: {
					action: "webhooks.manage",
					projectKey: "app",
					environment: "sandbox",
				},
				link: "https://app.example.test/orgs/acme/projects/app/sandbox/credentials",
				permission: "webhooks.sandbox",
				target: "environment",
			},
			{
				input: {
					action: "credentials.manage",
					projectKey: "app",
					environment: "production",
				},
				link: "https://app.example.test/orgs/acme/projects/app/production/credentials",
				permission: "credentials.production",
				target: "environment",
			},
			{
				input: {
					action: "payment_setup.open",
					projectKey: "app",
					environment: "sandbox",
				},
				link: "https://app.example.test/orgs/acme/projects/app/sandbox/operations",
				permission: "operations.write",
				target: "environment",
			},
			{
				input: { action: "provisioning.credential", operationId },
				link: `https://app.example.test/onboarding/ready?operation=${operationId}`,
				permission: "credentials.sandbox",
				target: "provisioning",
			},
		];
		for (const testCase of cases) {
			const result = (await tools.read("get_quotum_browser_link", testCase.input)) as {
				handoff: {
					id: string;
					title: string;
					description: string;
					target: string;
					completed: boolean;
					browserActionRequired: boolean;
					organizationSlug: string;
					role: string;
					requirements: { permission: string | null; scope: string };
					link: string;
					humanSteps: string[];
					resumeWith: string[];
				};
				nextSteps: string[];
				note: string;
			};
			expect(result.handoff.id).toBe(testCase.input.action);
			expect(result.handoff.target).toBe(testCase.target);
			expect(result.handoff.completed).toBe(false);
			expect(result.handoff.browserActionRequired).toBe(true);
			expect(result.handoff.organizationSlug).toBe("acme");
			expect(result.handoff.role).toBe("Owner");
			expect(result.handoff.requirements.permission).toBe(testCase.permission);
			expect(result.handoff.link).toBe(testCase.link);
			expect(result.handoff.link.startsWith(fixture.config.origin)).toBe(true);
			expect(result.handoff.title.length).toBeGreaterThan(3);
			expect(result.handoff.description.length).toBeGreaterThan(10);
			expect(result.handoff.humanSteps.length).toBeGreaterThan(0);
			expect(result.handoff.resumeWith.length).toBeGreaterThan(0);
			expect(result.nextSteps.join(" ")).toContain("did not perform");
			expect(result.note).toContain("No change was applied");
			expect(JSON.stringify(result)).not.toContain("checkout.example");
			expect(JSON.stringify(result)).not.toContain("synthetic-secret");
		}
		expect(fixture.managementCalls.getProvisioning).toEqual([
			{
				context: { target: "organization", principalId, organizationSlug },
				operationId,
			},
		]);
	});

	it("validates provisioning operation ownership and routes credential delivery or rotation correctly", async () => {
		const provisioningStates: Record<
			string,
			{
				id: string;
				status: "provisioning" | "failed" | "succeeded";
				projectKey: string;
				organizationSlug: string;
				steps: Array<{
					environment: "sandbox" | "production";
					status: "pending" | "succeeded" | "failed";
				}>;
				retryable: boolean;
				credentialDelivery: "available" | "delivered" | "unavailable";
				error: string | null;
			}
		> = {
			"cccccccc-cccc-4ccc-8ccc-cccccccccccc": {
				id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
				status: "failed",
				projectKey: "app",
				organizationSlug,
				steps: [{ environment: "sandbox", status: "failed" }],
				retryable: true,
				credentialDelivery: "unavailable",
				error: "failed",
			},
			"dddddddd-dddd-4ddd-8ddd-dddddddddddd": {
				id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
				status: "succeeded",
				projectKey: "app",
				organizationSlug,
				steps: [{ environment: "sandbox", status: "succeeded" }],
				retryable: false,
				credentialDelivery: "delivered",
				error: null,
			},
			"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee": {
				id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
				status: "succeeded",
				projectKey: "app",
				organizationSlug: "other-org",
				steps: [{ environment: "sandbox", status: "succeeded" }],
				retryable: false,
				credentialDelivery: "available",
				error: null,
			},
		};
		const fixture = createFixture({
			management: {
				async getProvisioning(_context, id) {
					const state = provisioningStates[id];
					if (state === undefined)
						throw new MerchantError("NOT_FOUND", "synthetic-secret-message", 404);
					return state;
				},
			},
		});
		const tools = fixture.makeTools();
		const failed = (await tools.read("get_quotum_browser_link", {
			action: "provisioning.credential",
			operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
		})) as { handoff: { link: string } };
		expect(failed.handoff.link).toBe(
			"https://app.example.test/onboarding/provisioning?operation=cccccccc-cccc-4ccc-8ccc-cccccccccccc",
		);
		const delivered = (await tools.read("get_quotum_browser_link", {
			action: "provisioning.credential",
			operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
		})) as { handoff: { link: string } };
		expect(delivered.handoff.link).toBe(
			"https://app.example.test/orgs/acme/projects/app/sandbox/credentials",
		);
		const otherOrg = await expectToolError(
			tools,
			"get_quotum_browser_link",
			{
				action: "provisioning.credential",
				operationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
			},
			{
				code: "NOT_FOUND",
				status: 404,
				message: "The requested resource was not found.",
			},
		);
		expect(otherOrg.text).not.toContain("other-org");
		await expectSchemaRejection(tools, "get_quotum_browser_link", {
			action: "provisioning.credential",
			operationId: "not-a-uuid",
		});
		await expectToolError(
			tools,
			"get_quotum_browser_link",
			{ action: "provisioning.credential", operationId: "ffffffff-ffff-4fff-8fff-ffffffffffff" },
			{
				code: "NOT_FOUND",
				status: 404,
				message: "The requested resource was not found.",
			},
		);
	});

	it("refuses browser handoffs for disabled environments and unconsented provisioning credential access", async () => {
		const disabled = createFixture({ unavailable: ["production:app"] });
		await expectToolError(
			disabled.makeTools(),
			"get_quotum_browser_link",
			{ action: "integrations.setup", projectKey: "app", environment: "production" },
			{
				code: "CONTEXT_UNAVAILABLE",
				status: 404,
				message: "The selected environment is unavailable.",
			},
		);
		const noCredentialConsent = createFixture({
			grant: makeGrant("Owner", {
				permissions: [...MCP_PERMISSIONS].filter(
					(permission) => permission !== "credentials.sandbox",
				),
			}),
		});
		const noConsentTools = noCredentialConsent.makeTools();
		await expectSchemaRejection(noConsentTools, "get_quotum_browser_link", {
			action: "provisioning.credential",
			operationId,
		});
		expect(noCredentialConsent.managementCalls.getProvisioning).toEqual([]);
		expect(MCP_MANAGEMENT_PERMISSIONS).toContain("credentials.sandbox");

		const inactiveSandbox = createFixture({ unavailable: ["sandbox:app"] });
		const inactive = await expectToolError(
			inactiveSandbox.makeTools(),
			"get_quotum_browser_link",
			{ action: "provisioning.credential", operationId },
			{
				code: "CONTEXT_UNAVAILABLE",
				status: 404,
				message: "The selected environment is unavailable.",
			},
		);
		expect(inactive.text).not.toContain("onboarding");
		expect(inactive.logs).toEqual([]);
	});

	it("publishes filtered root JSON schemas through tools/list and rejects unsafe input through MCP wrappers", async () => {
		const viewer = createFixture({ grant: makeGrant("Viewer") });
		await withRegisteredTools(viewer.makeTools(), async (client) => {
			const listed = await client.listTools();
			const browser = listed.tools.find((tool) => tool.name === "get_quotum_browser_link");
			expect(browser?.inputSchema.type).toBe("object");
			expect(browser?.inputSchema.additionalProperties).toBe(false);
			expect(browser?.inputSchema.required).toEqual(["action"]);
			expect(Object.keys(browser?.inputSchema.properties ?? {})).toEqual(["action"]);
			expect(
				(browser?.inputSchema.properties?.action as { enum?: string[] } | undefined)?.enum,
			).toEqual(["account.sign_in", "account.organization", "account.mcp_connections"]);
		});
		const viewerTools = viewer.makeTools();
		for (const input of [
			{ action: "team.manage" },
			{ action: "integrations.setup", projectKey: "app", environment: "sandbox" },
			{ action: "account.sign_in", projectKey: "app" },
			{ action: "provisioning.credential", operationId },
		])
			await expectSchemaRejection(viewerTools, "get_quotum_browser_link", input);

		const developer = createFixture({ grant: makeGrant("Developer") });
		await withRegisteredTools(developer.makeTools(), async (client) => {
			const listed = await client.listTools();
			const browser = listed.tools.find((tool) => tool.name === "get_quotum_browser_link");
			expect(browser?.inputSchema.type).toBe("object");
			expect(browser?.inputSchema.additionalProperties).toBe(false);
			expect(browser?.inputSchema.required).toEqual(["action"]);
			expect(Object.keys(browser?.inputSchema.properties ?? {}).sort()).toEqual([
				"action",
				"environment",
				"operationId",
				"projectKey",
			]);
			expect(
				(browser?.inputSchema.properties?.action as { enum?: string[] } | undefined)?.enum,
			).toEqual([
				"account.sign_in",
				"account.organization",
				"account.mcp_connections",
				"integrations.setup",
				"projection.setup",
				"webhooks.manage",
				"credentials.manage",
				"provisioning.credential",
			]);
			expect(
				(browser?.inputSchema.properties?.environment as { enum?: string[] } | undefined)?.enum,
			).toEqual(["sandbox"]);
		});
		const developerTools = developer.makeTools();
		await expectSchemaRejection(developerTools, "get_quotum_browser_link", {
			action: "integrations.setup",
			projectKey: "app",
			environment: "production",
		});

		const ownerFixture = createFixture();
		const ownerTools = ownerFixture.makeTools();
		await withRegisteredTools(ownerTools, async (client, logs) => {
			const maliciousInputs = [
				{
					action: "integrations.setup",
					projectKey: "app",
					environment: "sandbox",
					url: "https://evil.example/oauth?token=synthetic-secret",
				},
				{
					action: "account.sign_in",
					redirectUrl: "https://evil.example/synthetic-secret",
				},
				{
					action: "provisioning.credential",
					operationId,
					code: "synthetic-secret-code",
				},
				{ action: "delete.everything" },
			];
			for (const args of maliciousInputs) {
				const result = await client.callTool({
					name: "get_quotum_browser_link",
					arguments: args as Record<string, unknown>,
				});
				expect((result as { isError?: boolean }).isError).toBe(true);
				const text = toolText(result);
				expect(text).not.toContain("evil.example");
				expect(text).not.toContain("synthetic-secret");
				expect(text).not.toContain("synthetic-secret-code");
			}
			expect(logs).toEqual([]);
		});
		for (const args of [
			{ action: "account.sign_in", projectKey: "app" },
			{ action: "integrations.setup", projectKey: "app" },
			{ action: "provisioning.credential" },
			{ action: "integrations.setup", projectKey: "app", environment: "sandbox", operationId },
		]) {
			await expectToolError(ownerTools, "get_quotum_browser_link", args, {
				code: "INVALID_REQUEST",
				status: 400,
				message: "The request is invalid.",
			});
		}
	});

	it("rejects non-UI organization paths and invalid project keys in handoff links", async () => {
		const badOrg = createFixture({
			grant: makeGrant("Owner", {
				organizationSlug: "bad_org",
				member: { slug: "bad_org" },
			}),
		});
		await expectToolError(
			badOrg.makeTools(),
			"get_quotum_browser_link",
			{ action: "integrations.setup", projectKey: "app", environment: "sandbox" },
			{
				code: "INVALID_REQUEST",
				status: 400,
				message: "The request is invalid.",
			},
		);
		const traversalOrg = createFixture({
			grant: makeGrant("Owner", {
				organizationSlug: "../evil",
				member: { slug: "../evil" },
			}),
		});
		await expectToolError(
			traversalOrg.makeTools(),
			"get_quotum_browser_link",
			{ action: "account.organization" },
			{
				code: "INVALID_REQUEST",
				status: 400,
				message: "The request is invalid.",
			},
		);
		const traversalProject = createFixture();
		await expect(
			traversalProject.makeTools().read("get_quotum_browser_link", {
				action: "integrations.setup",
				projectKey: "../evil",
				environment: "sandbox",
			}),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
	});
});
