import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { billingChangeDescriptors } from "../../src/composition/billing-change-actions";
import {
	type BillingMcpChangeService,
	createBillingMcpChangeTools,
} from "../../src/composition/mcp-billing-tools";
import {
	createMcpGuidanceTools,
	type McpGuidanceAuthorizationSource,
	type McpGuidanceManagement,
} from "../../src/composition/mcp-guidance";
import {
	createMcpWorkflowTools,
	type McpWorkflowAuthorizationSource,
	type McpWorkflowChanges,
	type McpWorkflowGrant,
} from "../../src/composition/mcp-workflow";
import { createMerchantMcpReads } from "../../src/composition/merchant-mcp-reads";
import { createContractStore } from "../../src/mcp/contracts";
import { createMcpGuidanceToolSet } from "../../src/mcp/guidance-tools";
import { createQuotumMcpServer } from "../../src/mcp/server";
import type { McpTarget } from "../../src/mcp/target";
import type { BillingChangeInput } from "../../src/platform/application/billing-changes";
import type { MerchantBillingPort } from "../../src/platform/application/billing-port";
import type { MerchantConfig } from "../../src/platform/config";
import type { MerchantRole, MerchantScope } from "../../src/platform/contracts";
import type { MerchantSql } from "../../src/platform/database";
import { managementActions } from "../../src/platform/mcp/management-actions";
import {
	effectivePermissionsForToken,
	MCP_MANAGEMENT_SCOPE,
	MCP_PERMISSIONS,
	MCP_READ_SCOPE,
	MCP_SANDBOX_EXECUTE_SCOPE,
	MCP_WRITE_SCOPE,
	type McpPermission,
} from "../../src/platform/mcp/permissions";
import type {
	PlatformQuery,
	PlatformQueryValue,
} from "../../src/platform/persistence/query-executor";
import { MerchantError } from "../../src/platform/security";
import { type MembershipRecord, MerchantStore } from "../../src/platform/store";
import { BillingClient } from "../../src/sdk/index";

const organizationSlug = "acme";
const principalId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const authorizationId = "33333333-3333-4333-8333-333333333333";
const projectInstanceId = "44444444-4444-4444-8444-444444444444";
const changeId = "55555555-5555-4555-8555-555555555555";
const requestHash = "a".repeat(64);
const allScopes = [
	MCP_READ_SCOPE,
	"offline_access",
	MCP_WRITE_SCOPE,
	MCP_MANAGEMENT_SCOPE,
	MCP_SANDBOX_EXECUTE_SCOPE,
] as const;
const contracts = createContractStore(resolve(import.meta.dir, "../../contracts/v1"));

export type ListedMcpTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

export interface RegisteredToolCallResult {
	readonly isError: boolean;
	readonly text: string;
	readonly json: unknown;
}

export interface SyntheticGrant extends McpWorkflowGrant {
	readonly permissions: McpPermission[];
	readonly scopes: string[];
	readonly sandbox_execution: boolean;
	readonly member: MembershipRecord;
}

export interface SyntheticChangeCall {
	readonly method: "capabilities" | "inspect" | "prepare" | "get" | "list" | "cancel" | "execute";
	readonly authorizationId: string;
	readonly target?: McpTarget;
	readonly input?: unknown;
	readonly id?: string;
	readonly requestHash?: string;
}

export type SyntheticChangeService = BillingMcpChangeService &
	McpWorkflowChanges & {
		readonly calls: readonly SyntheticChangeCall[];
	};

export type SyntheticPrepareInput = BillingChangeInput & {
	readonly requestKey: string;
	readonly reason: string;
	readonly replacesChangeId?: string;
};

export interface WorkflowRegistrationOptions {
	readonly role?: MerchantRole;
	readonly permissions?: readonly McpPermission[];
	readonly grantScopes?: readonly string[];
	readonly tokenScopes?: readonly string[];
	readonly sandboxExecution?: boolean;
	readonly writesEnabled?: boolean;
	readonly sandboxExecutionEnabled?: boolean;
	readonly managementEnabled?: boolean;
}

export interface WorkflowRegistrationSession {
	readonly client: Client;
	readonly grant: SyntheticGrant;
	readonly config: MerchantConfig;
	readonly changeCalls: readonly SyntheticChangeCall[];
	listTools(): Promise<readonly ListedMcpTool[]>;
	callTool(name: string, args?: Record<string, unknown>): Promise<RegisteredToolCallResult>;
	close(): Promise<void>;
}

async function connectServer(server: ReturnType<typeof createQuotumMcpServer>) {
	const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "workflow-registration-test", version: "1.0.0" });
	await client.connect(clientTransport);
	return {
		client,
		async close() {
			await client.close();
			await server.close();
		},
	};
}

/** Lists the tools a stdio-mode server actually registers when remote-only options are supplied. */
export async function listStdioToolNames(): Promise<readonly string[]> {
	const billing = new BillingClient({
		baseUrl: "https://billing.example.invalid",
		apiKey: `sqpk_${"a".repeat(43)}`,
		fetch: async () => Response.json({ success: true, data: {} }),
	});
	const server = createQuotumMcpServer({
		client: billing,
		merchantReads: {
			async read() {
				return {};
			},
		},
		guidanceTools: createMcpGuidanceToolSet([]),
		workflowTools: { descriptors: [] },
		version: "0.0.0-test",
		log: () => {},
	});
	const connection = await connectServer(server);
	try {
		return (await connection.client.listTools()).tools.map((tool) => tool.name);
	} finally {
		await connection.close();
	}
}

export interface SyntheticConfigOptions {
	readonly writesEnabled?: boolean;
	readonly sandboxExecutionEnabled?: boolean;
}

export function syntheticMerchantConfig(options: SyntheticConfigOptions = {}): MerchantConfig {
	return {
		origin: "https://app.example.test",
		publicUrl: "https://example.test",
		projectLimit: 5,
		organizationLimit: 5,
		signupEnabled: true,
		secret: "synthetic-test-only",
		termsVersion: "test",
		privacyVersion: "test",
		google: null,
		email: null,
		testMode: true,
		mcp: {
			origin: "https://api.example.test",
			writesEnabled: options.writesEnabled ?? true,
			sandboxExecutionEnabled: options.sandboxExecutionEnabled ?? true,
		},
	};
}

function syntheticMerchantSql(): MerchantSql {
	const unavailable = async (): Promise<never> => {
		throw new Error("Synthetic persistence is not configured");
	};
	const query = async <Row>(_query: PlatformQuery): Promise<readonly Row[]> => {
		throw new Error("Synthetic persistence is not configured");
	};
	const sql: MerchantSql = Object.assign(
		async <Rows extends object[] = Record<string, unknown>[]>(
			_strings: TemplateStringsArray,
			..._values: PlatformQueryValue[]
		): Promise<Rows> => {
			throw new Error("Synthetic persistence is not configured");
		},
		{
			query,
			begin: async <Result>(
				_work: (transaction: MerchantSql) => Promise<Result>,
			): Promise<Result> => {
				throw new Error("Synthetic persistence is not configured");
			},
			instances: {
				forProject: unavailable,
				forPrincipal: unavailable,
				create: unavailable,
				suspend: unavailable,
				resume: unavailable,
				renameForProject: unavailable,
			},
		},
	);
	return sql;
}

export function createSyntheticMerchantStore(
	config: MerchantConfig = syntheticMerchantConfig(),
): MerchantStore {
	return new MerchantStore(syntheticMerchantSql(), config);
}

function makeGrant(options: WorkflowRegistrationOptions): SyntheticGrant {
	const role = options.role ?? "Owner";
	const member: MembershipRecord = {
		id: "66666666-6666-4666-8666-666666666666",
		organization_id: organizationId,
		principal_id: principalId,
		role,
		revision: 1,
		name: "Synthetic Owner",
		slug: organizationSlug,
		member_limit: 5,
		session_idle_timeout_minutes: 1440,
	};
	return {
		id: authorizationId,
		principal_id: principalId,
		organization_id: organizationId,
		organizationSlug,
		scopes: [...(options.grantScopes ?? allScopes)],
		permissions: [...(options.permissions ?? MCP_PERMISSIONS)],
		sandbox_execution: options.sandboxExecution ?? false,
		member,
	};
}

function makeAuthorizations(
	grant: SyntheticGrant,
): McpWorkflowAuthorizationSource & McpGuidanceAuthorizationSource {
	const reject = (id: string): void => {
		if (id !== grant.id)
			throw new MerchantError(
				"MCP_AUTHORIZATION_REVOKED",
				"Synthetic authorization does not match.",
				401,
			);
	};
	return {
		async byId(id) {
			reject(id);
			return grant;
		},
		async target(id, requested) {
			reject(id);
			const scope: MerchantScope = {
				kind: "merchant",
				organizationSlug,
				projectKey: requested.projectKey,
				environment: requested.environment,
			};
			return {
				grant,
				member: grant.member,
				scope,
				context: {
					projectInstanceId,
					actor: `merchant:${principalId}`,
				},
			};
		},
	};
}

function createChangeService(): SyntheticChangeService {
	const calls: SyntheticChangeCall[] = [];
	const changeView = (
		target: McpTarget | undefined,
		input: SyntheticPrepareInput,
	): Record<string, unknown> => ({
		id: changeId,
		action: input.action,
		parameters: [...input.parameters],
		reason: input.reason,
		scope:
			target === undefined
				? { kind: "organization", organizationSlug }
				: {
						kind: "merchant",
						organizationSlug,
						projectKey: target.projectKey,
						environment: target.environment,
					},
		requestHash,
		status: "pending",
		before: { synthetic: "before" },
		after: input.body,
		expiresAt: "2027-01-01T00:00:00.000Z",
		createdAt: "2026-06-01T00:00:00.000Z",
		approvalUrl: `https://app.example.test/mcp/changes/${changeId}`,
		stepUp: null,
		directEligible: false,
	});
	return {
		calls,
		async capabilities(authorizationIdValue, target) {
			calls.push({ method: "capabilities", authorizationId: authorizationIdValue, target });
			return [];
		},
		async inspect(authorizationIdValue, target, input) {
			calls.push({ method: "inspect", authorizationId: authorizationIdValue, target, input });
			return { success: true, data: [] };
		},
		async prepare(authorizationIdValue, target, input) {
			calls.push({
				method: "prepare",
				authorizationId: authorizationIdValue,
				...(target === undefined ? {} : { target }),
				input,
			});
			return changeView(target, input);
		},
		async get(authorizationIdValue, id) {
			calls.push({ method: "get", authorizationId: authorizationIdValue, id });
			throw new MerchantError("NOT_FOUND", "Synthetic change is unavailable.", 404);
		},
		async list(authorizationIdValue) {
			calls.push({ method: "list", authorizationId: authorizationIdValue });
			return [];
		},
		async cancel(authorizationIdValue, id) {
			calls.push({ method: "cancel", authorizationId: authorizationIdValue, id });
			throw new MerchantError("NOT_FOUND", "Synthetic change is unavailable.", 404);
		},
		async execute(authorizationIdValue, id, hash) {
			calls.push({
				method: "execute",
				authorizationId: authorizationIdValue,
				id,
				requestHash: hash,
			});
			throw new MerchantError("NOT_FOUND", "Synthetic change is unavailable.", 404);
		},
	};
}

function makeManagement(): McpGuidanceManagement {
	const unused = async (): Promise<never> => {
		throw new Error("Synthetic guidance management is not configured");
	};
	return {
		listTeam: unused,
		getProvisioning: unused,
		listConnections: unused,
		readiness: unused,
		credentialStatus: unused,
		preparePromotion: unused,
	};
}

function resultText(result: Awaited<ReturnType<Client["callTool"]>>): string {
	const content: unknown = result.content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((item) => {
			if (typeof item !== "object" || item === null) return [];
			const record = item as Record<string, unknown>;
			return record.type === "text" && typeof record.text === "string" ? [record.text] : [];
		})
		.join("");
}

/** Builds the production remote server in memory with synthetic typed backing services. */
export async function openWorkflowRegistration(
	options: WorkflowRegistrationOptions = {},
): Promise<WorkflowRegistrationSession> {
	const config = syntheticMerchantConfig({
		writesEnabled: options.writesEnabled,
		sandboxExecutionEnabled: options.sandboxExecutionEnabled,
	});
	const grant = makeGrant(options);
	const authorizations = makeAuthorizations(grant);
	const changes = createChangeService();
	const port: MerchantBillingPort = {
		async dispatch() {
			return { status: 200, body: { success: true, data: [] } };
		},
	};
	const management = makeManagement();
	const store = createSyntheticMerchantStore(config);
	const tokenScopes = options.tokenScopes ?? allScopes;
	const effectivePermissions = effectivePermissionsForToken(
		grant,
		tokenScopes,
		grant.member.role,
		config,
	);
	const legacyChanges = createBillingMcpChangeTools({
		authorizationId: grant.id,
		changes,
		effectivePermissions,
	});
	const merchantReads = createMerchantMcpReads(port, async () => ({
		projectInstanceId,
		actor: `merchant:${principalId}`,
	}));
	const guidanceTools = createMcpGuidanceTools({
		store,
		port,
		management,
		authorizations,
		authorizationId: grant.id,
		tokenScopes,
		grant,
	});
	const server = createQuotumMcpServer({
		organization: {
			client: async () => {
				throw new Error("Synthetic organization client is not configured");
			},
			listProjects: async () => ({ organizationSlug, projects: [] }),
		},
		merchantReads,
		...(legacyChanges === undefined ? {} : { changes: legacyChanges }),
		guidanceTools,
		workflowTools: (readTools) =>
			createMcpWorkflowTools({
				store,
				grant,
				authorizations,
				tokenScopes,
				managementEnabled: options.managementEnabled ?? true,
				actions: [...billingChangeDescriptors, ...managementActions],
				changes,
				readTools,
			}),
		contracts,
		version: "0.0.0-test",
		log: () => {},
	});
	const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "workflow-registration-test", version: "1.0.0" });
	await client.connect(clientTransport);
	return {
		client,
		grant,
		config,
		changeCalls: changes.calls,
		async listTools() {
			return (await client.listTools()).tools;
		},
		async callTool(name, args = {}) {
			const result = await client.callTool({ name, arguments: args });
			const text = resultText(result);
			let json: unknown;
			try {
				json = JSON.parse(text);
			} catch {
				json = undefined;
			}
			return { isError: result.isError === true, text, json };
		},
		async close() {
			await client.close();
			await server.close();
		},
	};
}
