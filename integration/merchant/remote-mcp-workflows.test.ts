import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import Ajv from "ajv/dist/2020";
import { createRemoteMcpApp } from "../../src/composition/remote-mcp";
import { ControlsEnterpriseRepository } from "../../src/db/repository/controls-enterprise";
import { PromotionRepository } from "../../src/db/repository/promotions";
import { merchantMcpReadDescriptors } from "../../src/mcp/merchant-reads";
import { MCP_WORKFLOW_TOOL_NAMES } from "../../src/mcp/workflow-tools";
import {
	MCP_PERMISSIONS,
	MCP_SANDBOX_EXECUTE_SCOPE,
	MCP_WRITE_SCOPE,
} from "../../src/platform/mcp/permissions";
import { merchantFixture, stubConnectionValidation, stubEnvironmentBilling } from "./fixture";
import {
	approvedGrantId,
	callTool,
	createBillingAccount,
	createOwner,
	type RemoteToolResult,
	redeem,
	remoteOrigin,
	rpc,
	token,
	toolJson,
	toolList,
	toolNames,
	toolText,
} from "./remote-mcp-helpers";

const origin = remoteOrigin;

const f = merchantFixture({
	mcp: { origin, writesEnabled: true, sandboxExecutionEnabled: true, autoExecutionEnabled: true },
	connectionValidation: stubConnectionValidation(),
	environmentBilling: stubEnvironmentBilling(() => f.sql),
});
if (!f.management) throw new Error("Expected a genuine management port in the workflow fixture");
const management = f.management;
const remote = createRemoteMcpApp({
	auth: f.auth,
	store: f.store,
	port: f.billingPort,
	management,
});

beforeEach(async () => {
	await f.reset();
	const mcp = f.store.config.mcp;
	if (!mcp) throw new Error("Missing MCP config");
	mcp.writesEnabled = true;
	mcp.sandboxExecutionEnabled = true;
});
afterAll(() => f.sql.close());

const sandboxTarget = { projectKey: "example", environment: "sandbox" as const };
const allScopes = [
	"quotum.read",
	"offline_access",
	MCP_WRITE_SCOPE,
	"quotum.management",
	MCP_SANDBOX_EXECUTE_SCOPE,
] as const;
const allPermissions = [...MCP_PERMISSIONS];

const coreToolNames = [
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
	"list_subscription_schedules",
	"get_subscription_schedule",
	"get_schedule_operation",
	"get_pricing",
	"simulate_pricing",
	"get_catalog",
	"get_stripe_catalog",
	"get_provider_capabilities",
	"get_available_actions",
];
const contractToolNames = ["find_api_operations", "get_api_operation"];
const guidanceToolNames = [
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
] as const;
const legacyChangeToolNames = [
	"get_mcp_capabilities",
	"get_billing_configuration",
	"prepare_billing_change",
	"get_billing_change",
	"list_billing_changes",
	"cancel_billing_change",
];
const workflowToolNames = [...MCP_WORKFLOW_TOOL_NAMES];
const fullOwnerToolNames = [
	...coreToolNames,
	...contractToolNames,
	...merchantMcpReadDescriptors.map((descriptor) => descriptor.tool),
	...guidanceToolNames,
	...legacyChangeToolNames,
	...workflowToolNames,
].sort();

const ajv = new Ajv({ strict: false, allErrors: true });

function schemaRootErrors(schema: unknown, path = "$"): string[] {
	if (Array.isArray(schema)) {
		return schema.flatMap((item, index) => schemaRootErrors(item, `${path}[${index}]`));
	}
	if (typeof schema !== "object" || schema === null) return [];
	const record = schema as Record<string, unknown>;
	const errors: string[] = [];
	if (Array.isArray(record.prefixItems) && record.prefixItems.length === 0)
		errors.push(`${path}.prefixItems is empty`);
	for (const [key, value] of Object.entries(record))
		errors.push(...schemaRootErrors(value, `${path}.${key}`));
	return errors;
}

function toolError(result: RemoteToolResult): string {
	expect(result.isError, toolText(result)).toBe(true);
	return toolText(result);
}

async function fullOwnerTokens(
	options: {
		scopes?: readonly string[];
		permissions?: readonly string[];
		sandboxExecution?: boolean;
	} = {},
) {
	const browser = await createOwner(f);
	const tokens = await redeem(f, remote, browser, {
		scopes: options.scopes ?? [...allScopes],
		permissions: options.permissions ?? allPermissions,
		sandboxExecution: options.sandboxExecution ?? true,
	});
	return { browser, tokens };
}

async function instructionsFor(accessToken: string): Promise<string> {
	const response = await rpc(
		remote,
		accessToken,
		"initialize",
		{
			protocolVersion: "2025-11-25",
			capabilities: {},
			clientInfo: { name: "workflow-transport-test", version: "1" },
		},
		"2025-11-25",
	);
	const text = await response.text();
	expect(response.status, text).toBe(200);
	const payloads = [...text.matchAll(/^data:\s*(.+)$/gmu)].map((match) => match[1] ?? "");
	const candidates = payloads.length > 0 ? payloads.reverse() : [text];
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate) as { result?: { instructions?: string } };
			if (parsed.result !== undefined) return parsed.result.instructions ?? "";
		} catch {
			// Try the next candidate or fall through to an empty instruction value.
		}
	}
	return "";
}

describe("remote MCP workflow transport", () => {
	it("serves exact registered tools, typed workflow discovery and guidance over real HTTP OAuth", async () => {
		const { tokens } = await fullOwnerTokens();
		expect(tokens.scope?.split(" ")).toEqual([...allScopes]);
		const tools = await toolList(remote, tokens.access_token);
		expect(tools.map((tool) => tool.name).sort()).toEqual(fullOwnerToolNames);
		for (const tool of tools) {
			expect(ajv.validateSchema(tool.inputSchema), tool.name).toBe(true);
			expect(tool.inputSchema.type, tool.name).toBe("object");
			expect(schemaRootErrors(tool.inputSchema), tool.name).toEqual([]);
			expect(tool.name).not.toMatch(/approve|reject|mfa|otp|step.?up|dispatch|raw/i);
		}
		const instructions = await instructionsFor(tokens.access_token);
		expect(instructions).not.toContain(";");
		expect(instructions).toContain("list_quotum_actions");
		expect(instructions).toContain("get_quotum_action");
		expect(instructions).toContain("projectKey");
		expect(instructions).toContain("environment");
		expect(instructions).toContain("Read tools are read-only.");
		expect(instructions).toContain("Prepared proposals are immutable.");
		expect(instructions).toContain("Only the connected user can approve");
		expect(instructions).toContain("Never approve a proposal yourself");
		expect(instructions).toContain("open approval links automatically");
		expect(instructions).toContain("Direct execution is available only");
		expect(instructions).toContain("eligible sandbox proposal");
		expect(instructions).toContain("id and requestHash");
		expect(instructions).toContain("Legacy billing proposal tools");
		expect(instructions).toContain("Browser handoff links");
		const legacyTools = await rpc(remote, tokens.access_token, "tools/list", {}, "2025-11-25");
		expect(legacyTools.status).toBe(200);
		expect(await legacyTools.text()).toContain("list_quotum_actions");
		const statelessTools = await rpc(remote, tokens.access_token, "tools/list", {});
		expect(statelessTools.status).toBe(200);

		const readNames = tools
			.filter((tool) => tool.annotations?.readOnlyHint === true)
			.map((tool) => tool.name);
		expect(readNames.sort()).toEqual(
			[
				...coreToolNames,
				...contractToolNames,
				...merchantMcpReadDescriptors.map((descriptor) => descriptor.tool),
				...guidanceToolNames,
				"get_mcp_capabilities",
				"get_billing_configuration",
				"get_billing_change",
				"list_billing_changes",
				"list_quotum_actions",
				"get_quotum_action",
				"get_quotum_change",
				"list_quotum_changes",
			].sort(),
		);

		const listedResult = await callTool(remote, tokens.access_token, "list_quotum_actions", {});
		expect(listedResult.isError).not.toBe(true);
		expect(toolText(listedResult).length).toBeLessThan(100_000);
		const listed = toolJson<{
			organizationSlug: string;
			counts: { mutation: number; read: number; browser: number };
			total: number;
			actions: Array<Record<string, unknown>>;
		}>(listedResult);
		expect(listed.organizationSlug).toBe("acme");
		expect(listed.total).toBe(listed.actions.length);
		expect(listed.counts.read).toBe(
			listed.actions.filter((action) => action.kind === "read").length,
		);
		expect(listed.counts.mutation).toBe(
			listed.actions.filter((action) => action.kind === "mutation").length,
		);
		expect(listed.counts.browser).toBe(
			listed.actions.filter((action) => action.kind === "browser").length,
		);
		const readActions = listed.actions.filter((action) => action.kind === "read");
		const readActionNames = readActions.map((action) => action.action);
		for (const expected of [
			...coreToolNames,
			...contractToolNames,
			...merchantMcpReadDescriptors.map((descriptor) => descriptor.tool),
			"get_organization",
			"list_team",
			"get_billing_configuration",
		])
			expect(readActionNames).toContain(expected);
		for (const forbidden of [
			"list_quotum_actions",
			"get_quotum_action",
			"get_mcp_capabilities",
			"get_billing_change",
			"list_billing_changes",
			"get_quotum_change",
			"list_quotum_changes",
			"prepare_quotum_change",
			"cancel_quotum_change",
			"execute_quotum_change",
			"prepare_billing_change",
			"cancel_billing_change",
		])
			expect(readActionNames).not.toContain(forbidden);
		for (const action of readActions)
			expect(action).toMatchObject({
				kind: "read",
				readOnly: true,
				callingTool: action.action,
			});

		const mutations = listed.actions.filter((action) => action.kind === "mutation");
		const mutationNames = mutations.map((action) => action.action);
		for (const expected of [
			"entities.write",
			"catalog.publish",
			"projects.create",
			"team.invitations.create",
			"credentials.rotate",
			"webhooks.endpoints.create",
		])
			expect(mutationNames).toContain(expected);
		expect(mutations.find((action) => action.action === "webhooks.endpoints.create")).toMatchObject(
			{
				kind: "mutation",
				callingTool: "prepare_quotum_change",
				scope: "environment",
				scopeGroup: "quotum.management",
				permissions: { sandbox: "webhooks.sandbox", production: "webhooks.production" },
			},
		);
		const browsers = listed.actions.filter((action) => action.kind === "browser");
		const browserIds = browsers.map((action) => action.action);
		for (const expected of [
			"account.sign_in",
			"team.manage",
			"integrations.setup",
			"webhooks.manage",
			"credentials.manage",
			"provisioning.credential",
			"payment_setup.open",
		])
			expect(browserIds).toContain(expected);
		for (const entry of browsers) {
			expect(entry).toMatchObject({
				kind: "browser",
				browserOnly: true,
				callingTool: "get_quotum_browser_link",
			});
			expect(JSON.stringify(entry)).not.toMatch(/https?:\/\//u);
			expect(entry).not.toHaveProperty("link");
		}

		const readDetailResult = await callTool(remote, tokens.access_token, "get_quotum_action", {
			action: "get_customer_detail",
			...sandboxTarget,
		});
		expect(readDetailResult.isError).not.toBe(true);
		const readDetail = toolJson<{
			kind: string;
			callingTool: string;
			inputSchema: { type?: string; properties?: Record<string, unknown>; required?: string[] };
		}>(readDetailResult);
		expect(readDetail).toMatchObject({
			kind: "read",
			readOnly: true,
			callingTool: "get_customer_detail",
		});
		expect(readDetail.inputSchema.type).toBe("object");
		expect(readDetail.inputSchema.properties).toMatchObject({
			projectKey: expect.any(Object),
			environment: expect.any(Object),
			customerId: expect.any(Object),
		});
		expect(readDetail.inputSchema.required).toEqual(
			expect.arrayContaining(["projectKey", "environment", "customerId"]),
		);
		expect(ajv.validateSchema(readDetail.inputSchema)).toBe(true);
		expect(schemaRootErrors(readDetail.inputSchema)).toEqual([]);

		const mutationDetailResult = await callTool(remote, tokens.access_token, "get_quotum_action", {
			action: "entities.write",
			...sandboxTarget,
		});
		expect(mutationDetailResult.isError).not.toBe(true);
		const mutationDetail = toolJson<{
			action: string;
			kind: string;
			scope: string;
			permission: string;
			callingTool: string;
			policy: Record<string, unknown>;
			permittedEnvironments: Array<Record<string, unknown>>;
			approvalPolicy: Record<string, unknown>;
			inputSchema: Record<string, unknown>;
		}>(mutationDetailResult);
		expect(mutationDetail).toMatchObject({
			action: "entities.write",
			kind: "mutation",
			scope: "environment",
			permissions: { sandbox: "operations.write", production: "operations.write" },
			callingTool: "prepare_quotum_change",
			policy: { writesEnabled: true, sandboxExecution: true },
		});
		expect(mutationDetail.permittedEnvironments).toEqual([
			{
				environment: "sandbox",
				permission: "operations.write",
				capability: "operations.write",
				scope: "quotum.billing.write",
				stepUpRequired: false,
			},
			{
				environment: "production",
				permission: "operations.write",
				capability: "operations.write",
				scope: "quotum.billing.write",
				stepUpRequired: true,
			},
		]);
		expect(mutationDetail.approvalPolicy).toEqual({
			mode: "conditional",
			approvalRequired: null,
			browserApprovalRequired: null,
			approver: "The connected user approves or rejects proposals in the Quotum browser console.",
			mcpCanApprove: false,
			description:
				"A pending sandbox proposal can run directly when its directEligible value is true. Production proposals require browser approval and applicable step-up.",
			directExecution: {
				eligible: true,
				eligibleEnvironments: ["sandbox"],
				available: true,
				tool: "execute_quotum_change",
				requiresScopes: ["quotum.billing.write", "quotum.sandbox.execute"],
				decidingField: "directEligible",
			},
			stepUp: {
				bodyDependent: false,
				action: "operations.write",
				required: null,
				requiredIn: ["production"],
				byEnvironment: { sandbox: false, production: true },
				description: "Step-up applies in production.",
			},
			byEnvironment: [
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
		expect(JSON.stringify(mutationDetail.inputSchema)).toContain('"entities.write"');
		expect(ajv.validateSchema(mutationDetail.inputSchema)).toBe(true);
		expect(schemaRootErrors(mutationDetail.inputSchema)).toEqual([]);

		const projectsDetail = await callTool(remote, tokens.access_token, "get_quotum_action", {
			action: "list_projects",
		});
		expect(projectsDetail.isError).not.toBe(true);
		const projectsSchema = toolJson<{
			kind: string;
			callingTool: string;
			inputSchema: Record<string, unknown>;
		}>(projectsDetail);
		expect(projectsSchema).toMatchObject({
			kind: "read",
			callingTool: "list_projects",
		});
		expect(ajv.validateSchema(projectsSchema.inputSchema)).toBe(true);
		expect(schemaRootErrors(projectsSchema.inputSchema)).toEqual([]);
		const contractDetail = await callTool(remote, tokens.access_token, "get_quotum_action", {
			action: "find_api_operations",
		});
		expect(contractDetail.isError).not.toBe(true);
		const contractSchema = toolJson<{ inputSchema: Record<string, unknown> }>(contractDetail);
		expect(ajv.validateSchema(contractSchema.inputSchema)).toBe(true);
		expect(schemaRootErrors(contractSchema.inputSchema)).toEqual([]);
		const configurationDetail = await callTool(remote, tokens.access_token, "get_quotum_action", {
			action: "get_billing_configuration",
			...sandboxTarget,
		});
		expect(configurationDetail.isError).not.toBe(true);
		const configurationSchema = toolJson<{
			kind: string;
			inputSchema: { properties?: { resource?: { enum?: unknown } } };
		}>(configurationDetail);
		expect(configurationSchema.kind).toBe("read");
		expect(configurationSchema.inputSchema.properties?.resource?.enum).toContain("entities");
		expect(ajv.validateSchema(configurationSchema.inputSchema)).toBe(true);
		expect(schemaRootErrors(configurationSchema.inputSchema)).toEqual([]);

		const orgDetailResult = await callTool(remote, tokens.access_token, "get_quotum_action", {
			action: "projects.create",
		});
		expect(orgDetailResult.isError).not.toBe(true);
		const orgDetail = toolJson<{
			action: string;
			scope: string;
			target: { kind: string };
			approvalPolicy: { directExecution: { eligible: boolean } };
			inputSchema: { properties?: Record<string, unknown> };
		}>(orgDetailResult);
		expect(orgDetail).toMatchObject({
			action: "projects.create",
			scope: "organization",
			target: { kind: "organization" },
			approvalPolicy: { directExecution: { eligible: false } },
		});
		expect(orgDetail.inputSchema.properties).toHaveProperty("change");
		expect(ajv.validateSchema(orgDetail.inputSchema)).toBe(true);
		expect(schemaRootErrors(orgDetail.inputSchema)).toEqual([]);

		const browserDetailResult = await callTool(remote, tokens.access_token, "get_quotum_action", {
			action: "webhooks.manage",
			...sandboxTarget,
		});
		expect(browserDetailResult.isError).not.toBe(true);
		const browserDetail = toolJson<Record<string, unknown> & { inputSchema: object }>(
			browserDetailResult,
		);
		expect(browserDetail).toMatchObject({
			action: "webhooks.manage",
			kind: "browser",
			browserOnly: true,
			completed: false,
			callingTool: "get_quotum_browser_link",
		});
		expect(browserDetail).not.toHaveProperty("link");
		expect(browserDetail).not.toHaveProperty("approvalUrl");
		expect(String(browserDetail.consolePathTemplate)).toMatch(/^\//u);
		expect(JSON.stringify({ ...browserDetail, inputSchema: undefined })).not.toMatch(
			/https?:\/\//u,
		);
		expect(ajv.validateSchema(browserDetail.inputSchema)).toBe(true);
		expect(schemaRootErrors(browserDetail.inputSchema)).toEqual([]);
		expect(browserDetail).not.toHaveProperty("disclosure");

		const browserLink = await callTool(remote, tokens.access_token, "get_quotum_browser_link", {
			action: "webhooks.manage",
			...sandboxTarget,
		});
		expect(browserLink.isError).not.toBe(true);
		const handoff = toolJson<{ handoff: Record<string, unknown> }>(browserLink);
		expect(handoff.handoff).toMatchObject({
			id: "webhooks.manage",
			completed: false,
			browserActionRequired: true,
			requirements: { permission: "webhooks.sandbox", scope: "quotum.management" },
		});
		expect(String(handoff.handoff.link)).toMatch(
			/^https:\/\/merchant\.example\.test\/orgs\/acme\/projects\/example\/sandbox\/credentials$/u,
		);
	});

	it("denies read-only, attenuated, stale-role, disabled-flag, inactive and foreign workflow use", async () => {
		const browser = await createOwner(f);
		const readOnly = await redeem(f, remote, browser);
		const readOnlyInstructions = await instructionsFor(readOnly.access_token);
		expect(readOnlyInstructions).not.toContain(";");
		expect(readOnlyInstructions).toContain("list_quotum_actions");
		expect(readOnlyInstructions).toContain("get_quotum_action");
		expect(readOnlyInstructions).toContain("Only read tools are available for this connection.");
		expect(readOnlyInstructions).not.toMatch(
			/prepare_quotum_change|prepare_billing_change|execute_quotum_change|Prepared proposals|Direct execution|Legacy billing proposal tools|propose/i,
		);
		const readOnlyTools = await toolNames(remote, readOnly.access_token);
		for (const name of [
			"prepare_quotum_change",
			"get_quotum_change",
			"list_quotum_changes",
			"cancel_quotum_change",
			"execute_quotum_change",
			"prepare_billing_change",
			"get_billing_configuration",
		])
			expect(readOnlyTools).not.toContain(name);
		const readListed = toolJson<{ actions: Array<{ kind: string; action?: string }> }>(
			await callTool(remote, readOnly.access_token, "list_quotum_actions", {}),
		);
		expect(readListed.actions.some((action) => action.kind === "mutation")).toBe(false);
		expect(
			readListed.actions.some(
				(action) => action.kind === "read" && action.action === "get_customer_detail",
			),
		).toBe(true);
		toolError(
			await callTool(remote, readOnly.access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey: "readonly-prepare",
				reason: "Read-only must not prepare",
				change: {
					action: "entities.write",
					parameters: ["customer-a"],
					body: { externalId: "team-a", kind: "team" },
				},
			}),
		);
		expect(
			toolError(
				await callTool(remote, readOnly.access_token, "get_quotum_action", {
					action: "entities.write",
					...sandboxTarget,
				}),
			),
		).toContain("NOT_FOUND");
		toolError(
			await callTool(remote, readOnly.access_token, "get_billing_configuration", {
				...sandboxTarget,
				resource: "entities",
				parameters: ["customer-a"],
				query: {},
			}),
		);
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(0);

		// A refreshed token that drops optional scopes cannot keep workflow mutations or execute rights.
		const full = await redeem(f, remote, browser, {
			scopes: [...allScopes],
			permissions: allPermissions,
			sandboxExecution: true,
		});
		expect(full.scope?.split(" ")).toEqual([...allScopes]);
		const attenuatedResponse = await token(remote, {
			grant_type: "refresh_token",
			refresh_token: full.refresh_token,
			scope: "quotum.read offline_access",
		});
		expect(attenuatedResponse.status, await attenuatedResponse.clone().text()).toBe(200);
		const attenuated = (await attenuatedResponse.json()) as { access_token: string };
		const attenuatedTools = await toolNames(remote, attenuated.access_token);
		expect(attenuatedTools).not.toContain("prepare_quotum_change");
		expect(attenuatedTools).not.toContain("execute_quotum_change");
		expect(attenuatedTools).not.toContain("get_billing_configuration");
		expect(
			toolJson<{ actions: Array<{ kind: string }> }>(
				await callTool(remote, attenuated.access_token, "list_quotum_actions", {}),
			).actions.some((action) => action.kind === "mutation"),
		).toBe(false);

		// Live role downgrade removes actions and direct execution without widening stored consent.
		const roleTokens = await redeem(f, remote, browser, {
			scopes: [...allScopes],
			permissions: ["operations.write", "catalog.publish.sandbox", "project.create"],
			sandboxExecution: true,
		});
		expect(await toolNames(remote, roleTokens.access_token)).toContain("execute_quotum_change");
		await f.sql`UPDATE platform_memberships SET role='Viewer'`;
		const viewerTools = await toolNames(remote, roleTokens.access_token);
		expect(viewerTools).not.toContain("prepare_quotum_change");
		expect(viewerTools).not.toContain("execute_quotum_change");
		expect(viewerTools).not.toContain("get_billing_configuration");
		const viewerInstructions = await instructionsFor(roleTokens.access_token);
		expect(viewerInstructions).toContain("Only read tools are available for this connection.");
		expect(viewerInstructions).not.toMatch(
			/prepare_quotum_change|prepare_billing_change|execute_quotum_change|Prepared proposals|Direct execution|propose/i,
		);
		expect(
			(await callTool(remote, roleTokens.access_token, "get_project_stats", sandboxTarget)).isError,
		).not.toBe(true);
		toolError(
			await callTool(remote, roleTokens.access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey: "viewer-prepare",
				reason: "Viewer must not prepare",
				change: {
					action: "entities.write",
					parameters: ["customer-a"],
					body: { externalId: "team-a", kind: "team" },
				},
			}),
		);
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(0);
		await f.sql`UPDATE platform_memberships SET role='Owner'`;
		const restored = await callTool(remote, roleTokens.access_token, "prepare_quotum_change", {
			projectKey: "example",
			environment: "sandbox",
			requestKey: "restored-owner",
			reason: "Owner consent stays narrowed",
			change: {
				action: "team.invitations.create",
				parameters: [],
				body: { email: "person@example.com", role: "Viewer" },
			},
		});
		const restoredError = toolError(restored);
		expect(restoredError).toContain("Invalid arguments");

		// Deployment flags gate both mutations and conditional direct execution.
		const flagTokens = await redeem(f, remote, browser, {
			scopes: [...allScopes],
			permissions: ["operations.write"],
			sandboxExecution: true,
		});
		await createBillingAccount(f);
		const mcp = f.store.config.mcp;
		if (!mcp) throw new Error("Missing MCP config");
		mcp.sandboxExecutionEnabled = false;
		try {
			const flagTools = await toolNames(remote, flagTokens.access_token);
			expect(flagTools).toContain("prepare_quotum_change");
			expect(flagTools).not.toContain("execute_quotum_change");
			const flagInstructions = await instructionsFor(flagTokens.access_token);
			expect(flagInstructions).toContain("Prepared proposals are immutable.");
			expect(flagInstructions).not.toContain("execute_quotum_change");
			expect(flagInstructions).not.toContain("Direct execution");
			const flagListed = toolJson<{
				actions: Array<{ action: string; directExecution?: { available: boolean } }>;
			}>(await callTool(remote, flagTokens.access_token, "list_quotum_actions", sandboxTarget));
			expect(
				flagListed.actions.find((action) => action.action === "entities.write")?.directExecution
					?.available,
			).toBe(false);
			toolError(
				await callTool(remote, flagTokens.access_token, "execute_quotum_change", {
					id: "11111111-1111-4111-8111-111111111111",
					requestHash: "a".repeat(64),
				}),
			);
		} finally {
			mcp.sandboxExecutionEnabled = true;
		}
		mcp.writesEnabled = false;
		try {
			const disabledTools = await toolNames(remote, flagTokens.access_token);
			expect(disabledTools).not.toContain("prepare_quotum_change");
			expect(disabledTools).not.toContain("execute_quotum_change");
			expect(disabledTools).not.toContain("get_billing_configuration");
			expect(disabledTools).toContain("list_quotum_actions");
			const disabledInstructions = await instructionsFor(flagTokens.access_token);
			expect(disabledInstructions).toContain("Only read tools are available for this connection.");
			expect(disabledInstructions).not.toMatch(
				/prepare_quotum_change|prepare_billing_change|execute_quotum_change|Prepared proposals|Direct execution|propose/i,
			);
			const disabledList = toolJson<{ actions: Array<{ kind: string }> }>(
				await callTool(remote, flagTokens.access_token, "list_quotum_actions", {}),
			);
			expect(disabledList.actions.some((action) => action.kind === "mutation")).toBe(false);
			expect(
				(await callTool(remote, flagTokens.access_token, "get_project_stats", sandboxTarget))
					.isError,
			).not.toBe(true);
			toolError(
				await callTool(remote, flagTokens.access_token, "prepare_quotum_change", {
					...sandboxTarget,
					requestKey: "disabled-writes",
					reason: "Writes are disabled",
					change: {
						action: "entities.write",
						parameters: ["customer-a"],
						body: { externalId: "team-a", kind: "team" },
					},
				}),
			);
		} finally {
			mcp.writesEnabled = true;
		}

		// Foreign and suspended targets are refused before preview or storage.
		const targetTokens = await redeem(f, remote, browser, {
			scopes: [...allScopes],
			permissions: ["operations.write"],
		});
		const foreign = toolError(
			await callTool(remote, targetTokens.access_token, "prepare_quotum_change", {
				projectKey: "foreign",
				environment: "sandbox",
				requestKey: "foreign-target",
				reason: "Foreign target",
				change: {
					action: "entities.write",
					parameters: ["customer-a"],
					body: { externalId: "team-foreign", kind: "team" },
				},
			}),
		);
		expect(foreign).toContain("CONTEXT_UNAVAILABLE");
		await f.sql`UPDATE projects SET lifecycle_status='suspended' WHERE environment='sandbox'`;
		const inactive = toolError(
			await callTool(remote, targetTokens.access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey: "inactive-target",
				reason: "Inactive target",
				change: {
					action: "entities.write",
					parameters: ["customer-a"],
					body: { externalId: "team-inactive", kind: "team" },
				},
			}),
		);
		expect(inactive).toContain("CONTEXT_UNAVAILABLE");
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(0);
	});

	it("offers every authorized action, isolates targets and defaults to Ask", async () => {
		const browser = await createOwner(f);
		const { access_token } = await redeem(f, remote, browser, {
			scopes: [...allScopes.filter((s) => s !== MCP_SANDBOX_EXECUTE_SCOPE), "quotum.auto"],
			permissions: allPermissions,
			autoExecution: true,
		});
		const id = await approvedGrantId(f);
		const path = "/api/platform/mcp/connections/preferences";
		const org = { kind: "organization", organizationSlug: "acme" };
		const sandbox = { ...org, ...sandboxTarget, kind: "merchant" };
		const production = { ...sandbox, environment: "production" };
		const read = (scope: unknown) =>
			browser.json<{
				auto: string[];
				revision: string | null;
				actions: { action: string; key: string; recommended: boolean; stepUp: boolean }[];
			}>(path, { id, scope });
		const env = await read(sandbox);
		const live = await read(production);
		const team = await read(org);
		expect(new Set([...env.actions, ...team.actions].map((a) => a.action)).size).toBe(50);
		expect(live.actions.map((a) => a.key)).toEqual(env.actions.map((a) => a.key));
		expect(live.actions.every((a) => a.stepUp && !a.recommended)).toBe(true);
		expect(team.actions.every((a) => a.stepUp && !a.recommended)).toBe(true);
		expect(
			env.actions
				.filter((a) => a.recommended)
				.map((a) => a.key)
				.sort(),
		).toEqual([
			"alerts.create",
			"catalog.publish.additive",
			"entities.write.new",
			"promotions.codes.add",
			"promotions.codes.generate",
			"promotions.create",
		]);
		expect(
			env.actions
				.filter((a) => a.stepUp)
				.map((a) => a.key)
				.sort(),
		).toEqual(["events.replay", "projections.retry", "usage.correct"]);
		const change = { id, scope: sandbox, revision: null, auto: ["promotions.codes.generate"] };
		await browser.json(`${path}/update`, change);
		expect((await read(sandbox)).auto).toEqual(change.auto);
		expect((await read(production)).auto).toEqual([]);
		expect((await read(org)).auto).toEqual([]);
		const action = "promotions.codes.generate";
		for (const environment of ["sandbox", "production"]) {
			const target = { projectKey: "example", environment };
			const expected = [{ environment, directExecutionAvailable: environment === "sandbox" }];
			const listed = toolJson<{
				actions: Array<{ action: string; approvalByEnvironment: unknown }>;
			}>(
				await callTool(remote, access_token, "list_quotum_actions", {
					...target,
					kind: "mutation",
				}),
			);
			expect(listed.actions.find((a) => a.action === action)?.approvalByEnvironment).toMatchObject(
				expected,
			);
			const detail = toolJson<{ approvalPolicy: { byEnvironment: unknown } }>(
				await callTool(remote, access_token, "get_quotum_action", { ...target, action }),
			);
			expect(detail.approvalPolicy.byEnvironment).toMatchObject(expected);
		}
		const unscoped = toolJson<{ approvalPolicy: Record<string, unknown> }>(
			await callTool(remote, access_token, "get_quotum_action", { action }),
		);
		expect(unscoped.approvalPolicy).not.toHaveProperty("byEnvironment");
		expect((await browser.request(`${path}/update`, change)).status).toBe(409);
		expect((await browser.request(`${path}/update`, { ...change, scope: org })).status).toBe(403);
	});

	it("collects a production credential only with matching Auto settings, owner and hash", async () => {
		const browser = await createOwner(f);
		const { access_token } = await redeem(f, remote, browser, {
			scopes: ["quotum.read", "quotum.management", "quotum.auto"],
			permissions: ["credentials.production"],
			autoExecution: true,
		});
		const id = await approvedGrantId(f);
		const path = "/api/platform/mcp/connections/preferences";
		const target = { projectKey: "example", environment: "production" };
		const selection = {
			id,
			scope: { kind: "merchant", organizationSlug: "acme", ...target },
			revision: null,
			auto: ["credentials.rotate"],
		};
		const challenge = await browser.json<{ id: string }>(`${path}/challenge`, selection);
		const { revision } = await browser.json<{ revision: string }>(`${path}/update`, selection, {
			headers: { "x-quotum-step-up-grant": await browser.completeStepUp(challenge.id) },
		});
		const prepare = async (requestKey: string) => {
			const result = await callTool(remote, access_token, "prepare_quotum_change", {
				...target,
				requestKey,
				reason: "Rotate API credential",
				change: { action: "credentials.rotate", parameters: [], body: { access: "read_only" } },
			});
			expect(result.isError, toolText(result)).not.toBe(true);
			const view = toolJson<{ id: string; requestHash: string }>(result);
			expect(view).toMatchObject({ directEligible: false, pickupRequired: true, stepUp: null });
			return view;
		};
		const first = await prepare("credential-pickup");
		const url = `/api/platform/mcp/changes/${first.id}/pickup`;
		expect(
			(
				await callTool(remote, access_token, "execute_quotum_change", {
					id: first.id,
					requestHash: first.requestHash,
				})
			).isError,
		).toBe(true);
		expect((await browser.request(url, { requestHash: "a".repeat(64) })).status).toBe(409);
		const answer = await browser.json<{ disclosure: { value: string } }>(url, {
			requestHash: first.requestHash,
		});
		expect(answer).toMatchObject({
			status: "completed",
			stepUp: null,
			disclosure: { kind: "credential" },
		});
		expect(
			JSON.stringify(await f.sql`SELECT result FROM platform_mcp_changes WHERE id=${first.id}`),
		).not.toContain(answer.disclosure.value);
		expect(await browser.json(url, { requestHash: first.requestHash })).not.toHaveProperty(
			"disclosure",
		);
		const pending = await prepare("credential-removed");
		await browser.json(`${path}/update`, { ...selection, revision, auto: [] });
		expect(
			(
				await browser.request(`/api/platform/mcp/changes/${pending.id}/pickup`, {
					requestHash: pending.requestHash,
				})
			).status,
		).toBe(409);
		const fallbackUrl = `/api/platform/mcp/changes/${pending.id}`;
		const fallback = await browser.json<{
			scope: unknown;
			stepUp: { action: string; target: string };
		}>(fallbackUrl);
		expect(fallback).not.toHaveProperty("pickupRequired");
		const confirmation = await browser.json<{ id: string }>("/api/platform/step-up", {
			scope: fallback.scope,
			...fallback.stepUp,
			returnTo: "/",
		});
		const approved = await browser.json(
			`${fallbackUrl}/approve`,
			{ requestHash: pending.requestHash },
			{ headers: { "x-quotum-step-up-grant": await browser.completeStepUp(confirmation.id) } },
		);
		expect(approved).toMatchObject({
			status: "completed",
			stepUp: fallback.stepUp,
			disclosure: { kind: "credential" },
		});
	});

	async function prepareAutoEntity() {
		const browser = await createOwner(f);
		const { access_token } = await redeem(f, remote, browser, {
			scopes: ["quotum.read", MCP_WRITE_SCOPE, "quotum.auto"],
			permissions: ["operations.write"],
			autoExecution: true,
		});
		await createBillingAccount(f, "production");
		const target = { projectKey: "example", environment: "production" };
		const path = "/api/platform/mcp/connections/preferences";
		const selection = {
			id: await approvedGrantId(f),
			scope: { kind: "merchant", organizationSlug: "acme", ...target },
			revision: null,
			auto: ["entities.write.new"],
		};
		const challenge = await browser.json<{ id: string }>(`${path}/challenge`, selection);
		const { revision } = await browser.json<{ revision: string }>(`${path}/update`, selection, {
			headers: { "x-quotum-step-up-grant": await browser.completeStepUp(challenge.id) },
		});
		const prepared = await callTool(remote, access_token, "prepare_quotum_change", {
			...target,
			requestKey: "auto-entity",
			reason: "Add a team",
			change: {
				action: "entities.write",
				parameters: ["customer-a"],
				body: { externalId: "team-auto", kind: "team" },
			},
		});
		expect(prepared.isError, toolText(prepared)).not.toBe(true);
		const { id, requestHash, directEligible } = toolJson<{
			id: string;
			requestHash: string;
			directEligible: boolean;
		}>(prepared);
		expect(directEligible).toBe(true);
		return {
			id,
			execute: () => callTool(remote, access_token, "execute_quotum_change", { id, requestHash }),
			withdraw: () => browser.json(`${path}/update`, { ...selection, revision, auto: [] }),
		};
	}

	async function withdrawAfterClaim<T>(
		id: string,
		withdraw: () => Promise<unknown>,
		execute: () => Promise<T>,
	) {
		const changes = f.billingPort.changes;
		if (!changes) throw new Error("Missing billing changes");
		const apply = changes.apply.bind(changes);
		let withdrawn = false;
		const spy = spyOn(changes, "apply").mockImplementationOnce(async (...args) => {
			expect(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${id}`).toEqual([
				{ status: "applying" },
			]);
			await withdraw();
			withdrawn = true;
			return apply(...args);
		});
		try {
			const result = await execute();
			expect(withdrawn).toBe(true);
			expect(await f.sql`SELECT operation_key FROM billing_administration_receipts`).toHaveLength(
				0,
			);
			return result;
		} finally {
			spy.mockRestore();
		}
	}

	it("prevents a production Auto write when the owner switches to Ask after claim", async () => {
		const { id, execute, withdraw } = await prepareAutoEntity();
		const result = await withdrawAfterClaim(id, withdraw, execute);
		expect(result.isError).toBe(true);
		expect(await f.sql`SELECT id FROM entities`).toHaveLength(0);
	});

	it("commits the production Auto entity and its receipt when authority remains current", async () => {
		const { id, execute } = await prepareAutoEntity();
		const grant = await approvedGrantId(f);
		const availableGrant = () =>
			f.sql`SELECT id FROM platform_mcp_authorizations WHERE id=${grant} FOR UPDATE SKIP LOCKED`;
		const controls = ControlsEnterpriseRepository.prototype;
		const insert = controls.insertNewEntity;
		const spy = spyOn(controls, "insertNewEntity").mockImplementationOnce(async function (
			this: ControlsEnterpriseRepository,
			...args
		) {
			const entity = await insert.call(this, ...args);
			// A second connection can neither change the grant nor see the uncommitted entity.
			expect(await availableGrant()).toHaveLength(0);
			expect(await f.sql`SELECT id FROM entities`).toHaveLength(0);
			return entity;
		});
		try {
			const result = await execute();
			expect(result.isError, toolText(result)).not.toBe(true);
			expect(toolJson(result)).toMatchObject({ status: "completed" });
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
		}
		expect(await availableGrant()).toHaveLength(1);
		expect(await f.sql`SELECT external_id FROM entities`).toEqual([{ external_id: "team-auto" }]);
		expect(await f.sql`SELECT operation_key FROM billing_administration_receipts`).toEqual([
			{ operation_key: `mcp:${id}` },
		]);
	});

	it("prevents webhook creation if Auto is withdrawn after the browser claims pickup", async () => {
		const browser = await createOwner(f);
		const { access_token } = await redeem(f, remote, browser, {
			scopes: ["quotum.read", "quotum.management", "quotum.auto"],
			permissions: ["webhooks.sandbox"],
			autoExecution: true,
		});
		const path = "/api/platform/mcp/connections/preferences/update";
		const selection = {
			id: await approvedGrantId(f),
			scope: { kind: "merchant", organizationSlug: "acme", ...sandboxTarget },
			revision: null,
			auto: ["webhooks.endpoints.create"],
		};
		const { revision } = await browser.json<{ revision: string }>(path, selection);
		const prepared = await callTool(remote, access_token, "prepare_quotum_change", {
			...sandboxTarget,
			requestKey: "withdraw-webhook",
			reason: "Receive invoices",
			change: {
				action: "webhooks.endpoints.create",
				parameters: [],
				body: { url: "https://hooks.example.test/events", eventTypes: ["invoice.paid"] },
			},
		});
		expect(prepared.isError, toolText(prepared)).not.toBe(true);
		const { id, requestHash } = toolJson<{ id: string; requestHash: string }>(prepared);
		const result = await withdrawAfterClaim(
			id,
			() => browser.json(path, { ...selection, revision, auto: [] }),
			() => browser.request(`/api/platform/mcp/changes/${id}/pickup`, { requestHash }),
		);
		expect(result.status).toBe(409);
		expect(await f.sql`SELECT id FROM webhook_endpoints`).toHaveLength(0);
	});

	it("checks Auto again before saving a provider validation result", async () => {
		const browser = await createOwner(f);
		const { access_token } = await redeem(f, remote, browser, {
			scopes: ["quotum.read", "quotum.management", "quotum.auto"],
			permissions: ["integrations.sandbox"],
			autoExecution: true,
		});
		const scope = { kind: "merchant", organizationSlug: "acme", ...sandboxTarget };
		const { draftId } = await browser.json<{ draftId: string }>(
			"/api/platform/connections/projection/drafts",
			{
				scope,
				expectedRevision: 0,
				settings: { projectionUrl: "https://receiver.example.com" },
				secrets: {},
			},
		);
		const grant = await approvedGrantId(f);
		let revision: string | null = null;
		const setAuto = async (enabled: boolean) => {
			const saved = await browser.json<{ revision: string }>(
				"/api/platform/mcp/connections/preferences/update",
				{ id: grant, scope, revision, auto: enabled ? ["connections.validate"] : [] },
			);
			revision = saved.revision;
		};
		const validate = async (requestKey: string) => {
			const prepared = await callTool(remote, access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey,
				reason: "Check the draft connection",
				change: { action: "connections.validate", parameters: ["projection", draftId], body: {} },
			});
			expect(prepared.isError, toolText(prepared)).not.toBe(true);
			const { id, requestHash } = toolJson<{ id: string; requestHash: string }>(prepared);
			return callTool(remote, access_token, "execute_quotum_change", { id, requestHash });
		};
		await setAuto(true);
		if (!f.connections) throw new Error("Missing connection service");
		const validator = f.connections.validator;
		const provider = validator.validate.bind(validator);
		const spy = spyOn(validator, "validate").mockImplementationOnce(async (...args) => {
			await setAuto(false);
			return provider(...args);
		});
		try {
			expect((await validate("withdraw-validation")).isError).toBe(true);
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
		}
		expect(
			await f.sql`SELECT status, validated_at FROM platform_connection_versions WHERE id=${draftId}`,
		).toEqual([{ status: "draft", validated_at: null }]);
		await setAuto(true);
		expect(toolJson(await validate("allow-validation"))).toMatchObject({ status: "completed" });
		expect(
			await f.sql`SELECT status FROM platform_connection_versions WHERE id=${draftId}`,
		).toEqual([{ status: "validated" }]);
	});

	it("lets the connection owner choose Auto for production batches, without a running quota", async () => {
		const browser = await createOwner(f);
		const { access_token } = await redeem(f, remote, browser, {
			scopes: ["quotum.read", MCP_WRITE_SCOPE, "quotum.auto"],
			permissions: ["operations.write"],
			autoExecution: true,
		});
		const id = await approvedGrantId(f);
		const target = { projectKey: "example", environment: "production" };
		const scope = { kind: "merchant", organizationSlug: "acme", ...target };
		const path = "/api/platform/mcp/connections/preferences";
		const state = await browser.json<{
			auto: string[];
			actions: Array<{ key: string; stepUp: boolean; recommended: boolean }>;
		}>(path, { id, scope });
		expect(state.auto).toEqual([]);
		expect(state.actions.find((a) => a.key === "promotions.codes.generate")).toMatchObject({
			recommended: false,
			stepUp: true,
		});
		const selection = { id, scope, revision: null, auto: ["promotions.codes.generate"] };
		expect((await browser.request(`${path}/update`, selection)).ok).toBe(false);
		const { id: challenge } = await browser.json<{ id: string }>(`${path}/challenge`, selection);
		const grant = await browser.completeStepUp(challenge);
		const headers = { "x-quotum-step-up-grant": grant };
		expect(
			(
				await browser.request(
					`${path}/update`,
					{ ...selection, auto: ["promotions.create"] },
					{ headers },
				)
			).ok,
		).toBe(false);
		const { revision } = await browser.json<{ revision: string }>(`${path}/update`, selection, {
			headers,
		});
		const prepare = async (requestKey: string, create = false) => {
			const result = await callTool(remote, access_token, "prepare_quotum_change", {
				...target,
				requestKey,
				reason: "Generate discount codes",
				change: {
					action: "promotions.codes.generate",
					parameters: ["launch"],
					body: {
						quantity: 2,
						...(create
							? {
									createPromotion: {
										name: "Launch",
										allowedChannels: ["web"],
										targets: [{ kind: "product", key: "pro_monthly" }],
										effect: {
											kind: "discount",
											discount: { type: "percent", percentOffBps: 5000, duration: "once" },
										},
									},
								}
							: {}),
					},
				},
			});
			expect(result.isError, toolText(result)).not.toBe(true);
			return toolJson<{ id: string; requestHash: string; directEligible: boolean }>(result);
		};
		await f.sql`INSERT INTO products(project_id,key,entitlement_key,credit_amount,name,type,active) SELECT id,'pro_monthly','pro',0,'Pro','subscription',true FROM projects WHERE environment='production'`;
		expect((await prepare("combined-ask", true)).directEligible).toBe(false);
		const both = { ...selection, revision, auto: [...selection.auto, "promotions.create"] };
		const second = await browser.json<{ id: string }>(`${path}/challenge`, both);
		const next = await browser.json<{ revision: string }>(`${path}/update`, both, {
			headers: { "x-quotum-step-up-grant": await browser.completeStepUp(second.id) },
		});
		const execute = ({ id, requestHash }: { id: string; requestHash: string }) =>
			callTool(remote, access_token, "execute_quotum_change", { id, requestHash });
		for (const create of [true, false]) {
			const proposal = await prepare(create ? "first-batch" : "second-batch", create);
			expect(proposal.directEligible).toBe(true);
			const result = await execute(proposal);
			expect(result.isError, toolText(result)).not.toBe(true);
			expect(toolJson(result)).toMatchObject({ status: "completed" });
			expect(toolJson(await execute(proposal))).toMatchObject({ status: "completed" });
		}
		const pending = await prepare("withdraw-auto");
		await browser.json(`${path}/update`, { ...selection, revision: next.revision, auto: [] });
		expect((await execute(pending)).isError).toBe(true);
		expect(await f.sql`SELECT id FROM promotion_codes`).toHaveLength(4);
	});

	it("executes organization Auto actions and collects a webhook secret once in the browser", async () => {
		const browser = await createOwner(f);
		const { access_token } = await redeem(f, remote, browser, {
			scopes: ["quotum.read", "quotum.management", "quotum.auto"],
			permissions: ["project.create", "webhooks.sandbox"],
			autoExecution: true,
		});
		const id = await approvedGrantId(f);
		const path = "/api/platform/mcp/connections/preferences";
		const org = { kind: "organization", organizationSlug: "acme" };
		const selection = { id, scope: org, revision: null, auto: ["projects.create"] };
		const challenge = await browser.json<{ id: string }>(`${path}/challenge`, selection);
		await browser.json(`${path}/update`, selection, {
			headers: { "x-quotum-step-up-grant": await browser.completeStepUp(challenge.id) },
		});
		const run = async (args: Record<string, unknown>) => {
			const result = await callTool(remote, access_token, "prepare_quotum_change", args);
			expect(result.isError, toolText(result)).not.toBe(true);
			return toolJson<{
				id: string;
				requestHash: string;
				directEligible: boolean;
				pickupRequired?: boolean;
			}>(result);
		};
		const project = await run({
			requestKey: "create-auto",
			reason: "Create a project",
			change: {
				action: "projects.create",
				parameters: [],
				body: { name: "Workflow Project", key: "workflow" },
			},
		});
		expect(project.directEligible).toBe(true);
		const result = await callTool(remote, access_token, "execute_quotum_change", {
			id: project.id,
			requestHash: project.requestHash,
		});
		expect(result.isError, toolText(result)).not.toBe(true);
		expect(toolJson(result)).toMatchObject({ status: "completed" });
		await browser.json(`${path}/update`, {
			id,
			scope: { ...org, kind: "merchant", ...sandboxTarget },
			revision: null,
			auto: ["webhooks.endpoints.create"],
		});
		const webhook = await run({
			...sandboxTarget,
			requestKey: "webhook-auto",
			reason: "Receive invoices",
			change: {
				action: "webhooks.endpoints.create",
				parameters: [],
				body: { url: "https://hooks.example.test/events", eventTypes: ["invoice.paid"] },
			},
		});
		expect(webhook).toMatchObject({
			directEligible: false,
			pickupRequired: true,
			approvalPolicy: { approvalRequired: false },
		});
		const url = `/api/platform/mcp/changes/${webhook.id}`;
		await browser.json(url);
		expect(await f.sql`SELECT id FROM webhook_endpoints`).toHaveLength(0);
		const collect = () => browser.json(`${url}/pickup`, { requestHash: webhook.requestHash });
		expect(await collect()).toMatchObject({
			status: "completed",
			disclosure: { kind: "webhookSecret" },
		});
		expect(await collect()).not.toHaveProperty("disclosure");
		expect(
			toolText(await callTool(remote, access_token, "get_quotum_change", { id: webhook.id })),
		).not.toContain("whsec_");
	});

	it("requires one browser decision for 1,000 single-use promotion codes and keeps them out of receipts", async () => {
		const { browser, tokens } = await fullOwnerTokens({ permissions: ["operations.write"] });
		await f.sql`INSERT INTO products(project_id,key,entitlement_key,credit_amount,name,type,active)
			SELECT id,'pro_monthly','pro',0,'Pro','subscription',true FROM projects WHERE environment='sandbox'`;
		const args = {
			...sandboxTarget,
			requestKey: "promo-1000",
			reason: "Launch discount",
			change: {
				action: "promotions.codes.generate",
				parameters: ["launch"],
				body: {
					quantity: 1000,
					prefix: "VIP-",
					createPromotion: {
						name: "Launch",
						allowedChannels: ["web"],
						targets: [{ kind: "product", key: "pro_monthly" }],
						effect: {
							kind: "discount",
							discount: { type: "percent", percentOffBps: 5000, duration: "once" },
						},
					},
				},
			},
		};
		const generate = spyOn(PromotionRepository.prototype, "generatePromotionCodes");
		let prepared: RemoteToolResult;
		try {
			prepared = await callTool(remote, tokens.access_token, "prepare_quotum_change", args);
			expect(generate).not.toHaveBeenCalled();
		} finally {
			generate.mockRestore();
		}
		expect(prepared.isError, toolText(prepared)).not.toBe(true);
		const view = toolJson<{
			id: string;
			requestHash: string;
			status: string;
			directEligible: boolean;
		}>(prepared);
		expect(view).toMatchObject({ status: "pending", directEligible: false });
		const { id, requestHash } = view;
		expect(
			(await callTool(remote, tokens.access_token, "execute_quotum_change", { id, requestHash }))
				.isError,
		).toBe(true);
		expect(await f.sql`SELECT id FROM promotion_code_batches`).toHaveLength(0);
		expect(await f.sql`SELECT id FROM promotions`).toHaveLength(0);
		const approve = () =>
			browser.json<{ status: string }>(`/api/platform/mcp/changes/${id}/approve`, { requestHash });
		expect((await approve()).status).toBe("completed");
		expect((await approve()).status).toBe("completed");
		const [batch] = await f.sql<
			{ id: string; quantity: number }[]
		>`SELECT id,quantity FROM promotion_code_batches`;
		if (!batch) throw new Error("Missing batch");
		expect(batch.quantity).toBe(1000);
		const [counts] = await f.sql<
			{ total: number; sample: string }[]
		>`SELECT count(DISTINCT code)::int AS total,min(code) AS sample
			FROM promotion_codes WHERE batch_id=${batch.id} AND max_redemptions=1`;
		expect(counts?.total).toBe(1000);
		const receipt = await callTool(remote, tokens.access_token, "get_quotum_change", { id });
		expect(toolJson(receipt)).toMatchObject({
			status: "completed",
			result: {
				status: 200,
				body: {
					success: true,
					data: { batchId: batch.id, promotionKey: "launch", quantity: 1000 },
				},
			},
		});
		expect(toolText(receipt).includes(counts?.sample ?? "")).toBe(false);
		const read = (resource: string, query: Record<string, string>) =>
			callTool(remote, tokens.access_token, "get_billing_configuration", {
				...sandboxTarget,
				resource,
				parameters: ["launch"],
				query,
			});
		expect(toolText(await read("promotions.code-batches", { batchId: batch.id }))).toContain(
			batch.id,
		);
		const page = toolJson<{ data: unknown[]; pagination: { nextCursor: string } }>(
			await read("promotions.codes", { batchId: batch.id, limit: "100" }),
		);
		expect(page.data).toHaveLength(100);
		expect(
			page.data.every(
				(item) =>
					typeof item === "object" &&
					item !== null &&
					"code" in item &&
					String(item.code).startsWith("VIP-"),
			),
		).toBe(true);
		expect(page.pagination.nextCursor).toBeString();
		expect(toolText(await read("promotions.codes", { batchId: crypto.randomUUID() }))).toContain(
			'"data":[]',
		);
		const again = await callTool(remote, tokens.access_token, "prepare_billing_change", args);
		expect(toolJson<{ id: string }>(again).id).toBe(id);
		expect(await f.sql`SELECT id FROM promotion_code_batches`).toHaveLength(1);
	});

	it("reviews only relevant offer terms for an existing promotion and refuses a stale approval", async () => {
		const { browser, tokens } = await fullOwnerTokens({ permissions: ["operations.write"] });
		const headers = {
			"x-quotum-organization": "acme",
			"x-quotum-project": "example",
			"x-quotum-environment": "sandbox",
		};
		const path = "/api/billing/admin/promotions";
		const discount = { type: "percent", percentOffBps: 5000, duration: "once" };
		const promotion = {
			key: "existing",
			name: "Existing offer",
			effect: { kind: "discount", discount },
		};
		expect((await browser.request(path, promotion, { headers })).status).toBe(201);
		const prepare = async (requestKey: string, body: Record<string, unknown>) =>
			callTool(remote, tokens.access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey,
				reason: "More codes for the current offer",
				change: { action: "promotions.codes.generate", parameters: ["existing"], body },
			});
		expect(
			(await prepare("expired", { quantity: 5, expiresAt: "2001-01-01T00:00:00Z" })).isError,
		).toBe(true);
		expect(
			(
				await prepare("conflict", {
					quantity: 1,
					createPromotion: { name: "Other", effect: promotion.effect },
				})
			).isError,
		).toBe(true);
		const prepared = await prepare("add-batch", { quantity: 1000 });
		expect(prepared.isError, toolText(prepared)).not.toBe(true);
		const view = toolJson<{
			id: string;
			requestHash: string;
			before: { data: Record<string, unknown> };
		}>(prepared);
		expect(view.before.data).toMatchObject(promotion);
		expect(view.before.data).not.toHaveProperty("providerObjects");
		expect(view.before.data).not.toHaveProperty("redemptionCounts");
		const edit = await browser.request(
			`${path}/existing/terms`,
			{ discount: { ...discount, percentOffBps: 7500 } },
			{ headers },
		);
		expect(edit.status).toBe(200);
		const result = await browser.json<{ status: string }>(
			`/api/platform/mcp/changes/${view.id}/approve`,
			{ requestHash: view.requestHash },
		);
		expect(result.status).toBe("stale");
		expect(await f.sql`SELECT id FROM promotion_code_batches`).toHaveLength(0);
	});

	it("prepares, reads, cancels and directly executes eligible sandbox changes with immutable id and requestHash", async () => {
		const browser = await createOwner(f);
		const tokens = await redeem(f, remote, browser, {
			scopes: [...allScopes],
			permissions: ["operations.write", "catalog.publish.sandbox"],
			sandboxExecution: true,
		});
		await createBillingAccount(f);
		const secret = "synthetic-workflow-secret";
		const prepared = await callTool(remote, tokens.access_token, "prepare_quotum_change", {
			...sandboxTarget,
			requestKey: "direct-entity-a",
			reason: "Create a team entity directly",
			change: {
				action: "entities.write",
				parameters: ["customer-a"],
				body: {
					externalId: "team-direct",
					kind: "team",
					metadata: { note: secret, link: "https://checkout.example.com/session/live" },
				},
			},
		});
		expect(prepared.isError).not.toBe(true);
		const preparedText = toolText(prepared);
		expect(preparedText).not.toContain(secret);
		expect(preparedText).not.toContain("checkout.example.com");
		const view = toolJson<{
			id: string;
			requestHash: string;
			status: string;
			scope: Record<string, unknown>;
			after: Record<string, unknown>;
			approvalUrl: string;
			directEligible: boolean;
			approvalPolicy: {
				approver: string;
				mcpCanApprove: boolean;
				directExecution: { eligible: boolean; available: boolean; tool?: string };
			};
		}>(prepared);
		expect(view.status).toBe("pending");
		expect(view.id).toMatch(/^[0-9a-f-]{36}$/u);
		expect(view.requestHash).toMatch(/^[a-f0-9]{64}$/u);
		expect(view.scope).toEqual({
			kind: "merchant",
			organizationSlug: "acme",
			projectKey: "example",
			environment: "sandbox",
		});
		expect(view.after).toEqual({ externalId: "team-direct", kind: "team" });
		expect(view.approvalUrl).toBe(`https://merchant.example.test/mcp/changes/${view.id}`);
		expect(view.directEligible).toBe(true);
		expect(view.approvalPolicy).toMatchObject({
			mcpCanApprove: false,
			directExecution: { eligible: true, available: true, tool: "execute_quotum_change" },
		});
		expect(view.approvalPolicy.approver).toMatch(/connected user/iu);
		expect(await f.sql`SELECT id FROM entities`).toHaveLength(0);
		expect(await f.sql`SELECT * FROM billing_administration_receipts`).toHaveLength(0);

		const fetched = toolJson<Record<string, unknown>>(
			await callTool(remote, tokens.access_token, "get_quotum_change", { id: view.id }),
		);
		expect(fetched).toMatchObject({
			id: view.id,
			status: "pending",
			requestHash: view.requestHash,
		});
		expect(JSON.stringify(fetched)).not.toContain(secret);
		expect(fetched).not.toHaveProperty("body");
		expect(fetched).not.toHaveProperty("disclosure");
		const listed = toolJson<{ changes: Array<Record<string, unknown>>; count: number }>(
			await callTool(remote, tokens.access_token, "list_quotum_changes", {}),
		);
		expect(listed.count).toBe(1);
		expect(listed.changes[0]).toMatchObject({ id: view.id, status: "pending" });
		expect(JSON.stringify(listed)).not.toContain(secret);

		const wrongHash = toolError(
			await callTool(remote, tokens.access_token, "execute_quotum_change", {
				id: view.id,
				requestHash: "0".repeat(64),
			}),
		);
		expect(wrongHash).toContain("INVALID_REQUEST");
		expect(await f.sql`SELECT id FROM entities`).toHaveLength(0);
		expect(
			toolError(
				await callTool(remote, tokens.access_token, "execute_quotum_change", {
					id: "11111111-1111-4111-8111-111111111111",
					requestHash: view.requestHash,
				}),
			),
		).toContain("NOT_FOUND");
		expect(await f.sql`SELECT id FROM entities`).toHaveLength(0);

		const executed = await callTool(remote, tokens.access_token, "execute_quotum_change", {
			id: view.id,
			requestHash: view.requestHash,
		});
		expect(executed.isError).not.toBe(true);
		const executedView = toolJson<{ id: string; status: string; result?: unknown }>(executed);
		expect(executedView.id).toBe(view.id);
		expect(executedView.status).toBe("completed");
		expect(JSON.parse(toolText(executed))).not.toHaveProperty("disclosure");
		expect(await f.sql`SELECT external_id, kind FROM entities`).toEqual([
			{ external_id: "team-direct", kind: "team" },
		]);
		expect(
			await f.sql`SELECT operation_key FROM billing_administration_receipts WHERE operation_key=${`mcp:${view.id}`}`,
		).toHaveLength(1);
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE action='mcp.change_direct_executed' AND target=${view.id}`,
		).toHaveLength(1);
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE action='mcp.change_approved' AND target=${view.id}`,
		).toHaveLength(0);

		const completed = await callTool(remote, tokens.access_token, "get_quotum_change", {
			id: view.id,
		});
		expect(completed.isError).not.toBe(true);
		expect(toolJson<{ status: string }>(completed).status).toBe("completed");
		expect(await f.sql`SELECT id FROM entities`).toHaveLength(1);
		expect(
			await f.sql`SELECT operation_key FROM billing_administration_receipts WHERE operation_key=${`mcp:${view.id}`}`,
		).toHaveLength(1);

		const directAuditsBefore = await f.sql<{ action: string; count: number }[]>`
			SELECT action,count(*)::int AS count FROM platform_audit_events
			WHERE target=${view.id} AND action IN ('mcp.change_direct_executed','mcp.change_result')
			GROUP BY action ORDER BY action`;
		expect(directAuditsBefore).toEqual([
			{ action: "mcp.change_direct_executed", count: 1 },
			{ action: "mcp.change_result", count: 1 },
		]);
		const repeated = await callTool(remote, tokens.access_token, "execute_quotum_change", {
			id: view.id,
			requestHash: view.requestHash,
		});
		expect(repeated.isError, toolText(repeated)).not.toBe(true);
		const repeatedView = toolJson<{ id: string; status: string; result?: unknown }>(repeated);
		expect(repeatedView).toMatchObject({ id: view.id, status: "completed" });
		expect(repeatedView.result).toEqual(executedView.result);
		expect(await f.sql`SELECT external_id FROM entities`).toEqual([{ external_id: "team-direct" }]);
		expect(
			await f.sql`SELECT operation_key FROM billing_administration_receipts WHERE operation_key=${`mcp:${view.id}`}`,
		).toHaveLength(1);
		expect(
			await f.sql<{ action: string; count: number }[]>`
				SELECT action,count(*)::int AS count FROM platform_audit_events
				WHERE target=${view.id} AND action IN ('mcp.change_direct_executed','mcp.change_result')
				GROUP BY action ORDER BY action`,
		).toEqual(directAuditsBefore);

		const ineligible = toolJson<{ id: string; requestHash: string; directEligible: boolean }>(
			await callTool(remote, tokens.access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey: "direct-entity-ineligible",
				reason: "Existing entity is not directly eligible",
				change: {
					action: "entities.write",
					parameters: ["customer-a"],
					body: { externalId: "team-direct", kind: "team" },
				},
			}),
		);
		expect(ineligible.directEligible).toBe(false);
		const ineligibleDenied = toolError(
			await callTool(remote, tokens.access_token, "execute_quotum_change", {
				id: ineligible.id,
				requestHash: ineligible.requestHash,
			}),
		);
		expect(JSON.parse(ineligibleDenied)).toMatchObject({
			error: { code: "ACTION_REJECTED" },
		});
		expect(await f.sql`SELECT external_id FROM entities`).toEqual([{ external_id: "team-direct" }]);

		const second = toolJson<{ id: string; requestHash: string; directEligible: boolean }>(
			await callTool(remote, tokens.access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey: "direct-entity-cancel",
				reason: "Create a second team entity",
				change: {
					action: "entities.write",
					parameters: ["customer-a"],
					body: { externalId: "team-cancelled", kind: "team" },
				},
			}),
		);
		expect(second.directEligible).toBe(true);
		const cancelled = await callTool(remote, tokens.access_token, "cancel_quotum_change", {
			id: second.id,
		});
		expect(cancelled.isError).not.toBe(true);
		expect(toolJson<{ status: string }>(cancelled).status).toBe("cancelled");
		const cancelledDenied = toolError(
			await callTool(remote, tokens.access_token, "execute_quotum_change", {
				id: second.id,
				requestHash: second.requestHash,
			}),
		);
		expect(JSON.parse(cancelledDenied)).toMatchObject({
			error: { code: "ACTION_REJECTED" },
		});
		expect(await f.sql`SELECT id FROM entities WHERE external_id='team-cancelled'`).toHaveLength(0);
		expect(
			await f.sql`SELECT operation_key FROM billing_administration_receipts WHERE operation_key=${`mcp:${second.id}`}`,
		).toHaveLength(0);
	});

	it("prepares and approves organization and webhook management proposals through the real browser endpoint", async () => {
		const browser = await createOwner(f);
		const tokens = await redeem(f, remote, browser, {
			scopes: ["quotum.read", "offline_access", "quotum.management"],
			permissions: ["project.create", "webhooks.sandbox", "team.manage"],
		});
		const tools = await toolNames(remote, tokens.access_token);
		expect(tools).toContain("prepare_quotum_change");
		expect(tools).toContain("get_quotum_change");
		expect(tools).toContain("get_quotum_browser_link");
		expect(tools).not.toContain("prepare_billing_change");
		expect(tools).not.toContain("get_billing_configuration");
		const managementInstructions = await instructionsFor(tokens.access_token);
		expect(managementInstructions).not.toContain(";");
		expect(managementInstructions).toContain("Prepared proposals are immutable.");
		expect(managementInstructions).toContain("Only the connected user can approve a proposal");
		expect(managementInstructions).not.toContain("execute_quotum_change");
		expect(managementInstructions).not.toContain("Direct execution");
		expect(managementInstructions).not.toContain("Legacy billing proposal tools");
		const listed = toolJson<{ actions: Array<{ action: string; kind: string }> }>(
			await callTool(remote, tokens.access_token, "list_quotum_actions", sandboxTarget),
		);
		expect(listed.actions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action: "projects.create",
					kind: "mutation",
					scope: "organization",
				}),
				expect.objectContaining({
					action: "webhooks.endpoints.create",
					kind: "mutation",
					scope: "environment",
				}),
			]),
		);
		expect(listed.actions.some((action) => action.action === "entities.write")).toBe(false);

		const preparedOrg = toolJson<{
			id: string;
			status: string;
			scope: Record<string, unknown>;
			requestHash: string;
			directEligible: boolean;
		}>(
			await callTool(remote, tokens.access_token, "prepare_quotum_change", {
				requestKey: "org-project-create",
				reason: "Create a workflow project",
				change: {
					action: "projects.create",
					parameters: [],
					body: { name: "Workflow Project", key: "workflow" },
				},
			}),
		);
		expect(preparedOrg).toMatchObject({
			status: "pending",
			scope: { kind: "organization", organizationSlug: "acme" },
			directEligible: false,
		});
		expect(await f.sql`SELECT id FROM platform_projects WHERE key='workflow'`).toHaveLength(0);
		const browserPending = await browser.json<{ status: string }>(
			`/api/platform/mcp/changes/${preparedOrg.id}`,
		);
		expect(browserPending.status).toBe("pending");
		const orgApproved = await browser.json<{ status: string }>(
			`/api/platform/mcp/changes/${preparedOrg.id}/approve`,
			{ requestHash: preparedOrg.requestHash },
		);
		expect(orgApproved.status).toBe("completed");
		const [createdProject] = await f.sql<{ id: string }[]>`
			SELECT id FROM platform_projects WHERE key='workflow'`;
		expect(createdProject).toBeDefined();
		expect(
			await f.sql`SELECT environment, lifecycle_status FROM projects WHERE platform_project_id=${createdProject?.id} ORDER BY environment`,
		).toEqual([
			{ environment: "production", lifecycle_status: "active" },
			{ environment: "sandbox", lifecycle_status: "active" },
		]);
		expect(
			await f.sql`SELECT id FROM platform_audit_events WHERE action='mcp.change_approved' AND target=${preparedOrg.id}`,
		).toHaveLength(1);

		const preparedWebhook = await callTool(remote, tokens.access_token, "prepare_quotum_change", {
			...sandboxTarget,
			requestKey: "webhook-endpoint-create",
			reason: "Create a billing webhook endpoint",
			change: {
				action: "webhooks.endpoints.create",
				parameters: [],
				body: {
					url: "https://hooks.example.test/events",
					description: "Billing events",
					eventTypes: ["invoice.paid"],
				},
			},
		});
		expect(preparedWebhook.isError).not.toBe(true);
		const webhookText = toolText(preparedWebhook);
		expect(webhookText).not.toContain("whsec_");
		expect(webhookText).not.toContain("disclosure");
		const webhookView = toolJson<{
			id: string;
			status: string;
			requestHash: string;
			scope: Record<string, unknown>;
			directEligible: boolean;
		}>(preparedWebhook);
		expect(webhookView).toMatchObject({
			status: "pending",
			scope: {
				kind: "merchant",
				organizationSlug: "acme",
				projectKey: "example",
				environment: "sandbox",
			},
			directEligible: false,
		});
		expect(await f.sql`SELECT id FROM webhook_endpoints`).toHaveLength(0);
		const webhookApproved = await browser.json<{
			status: string;
			disclosure?: { kind: string };
		}>(`/api/platform/mcp/changes/${webhookView.id}/approve`, {
			requestHash: webhookView.requestHash,
		});
		expect(webhookApproved.status).toBe("completed");
		expect(webhookApproved.disclosure?.kind).toBe("webhookSecret");
		expect(await f.sql`SELECT id FROM webhook_endpoints`).toHaveLength(1);
		const webhookMCP = await callTool(remote, tokens.access_token, "get_quotum_change", {
			id: webhookView.id,
		});
		expect(webhookMCP.isError).not.toBe(true);
		const webhookMCPText = toolText(webhookMCP);
		expect(webhookMCPText).not.toContain("whsec_");
		expect(webhookMCPText).not.toContain("disclosure");
		expect(toolJson<{ status: string }>(webhookMCP).status).toBe("completed");
		const webhookRead = await callTool(remote, tokens.access_token, "list_webhook_endpoints", {
			...sandboxTarget,
		});
		expect(webhookRead.isError).not.toBe(true);
		expect(toolText(webhookRead)).not.toContain("whsec_");
		expect(toolText(webhookRead)).not.toMatch(/secret/i);
	});

	it("keeps legacy billing aliases scoped to billing consent and gates billing configuration", async () => {
		const browser = await createOwner(f);
		const full = await redeem(f, remote, browser, {
			scopes: ["quotum.read", "offline_access", "quotum.billing.write", "quotum.management"],
			permissions: ["operations.write", "project.create", "webhooks.sandbox"],
		});
		const organizationChange = toolJson<{ id: string; requestHash: string }>(
			await callTool(remote, full.access_token, "prepare_quotum_change", {
				requestKey: "legacy-org",
				reason: "Create a management change",
				change: {
					action: "projects.create",
					parameters: [],
					body: { name: "Legacy Project", key: "legacy-project" },
				},
			}),
		);
		const webhookChange = toolJson<{ id: string; requestHash: string }>(
			await callTool(remote, full.access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey: "legacy-webhook",
				reason: "Create a webhook change",
				change: {
					action: "webhooks.endpoints.create",
					parameters: [],
					body: { url: "https://hooks.example.test/legacy", eventTypes: ["invoice.paid"] },
				},
			}),
		);
		const attenuatedResponse = await token(remote, {
			grant_type: "refresh_token",
			refresh_token: full.refresh_token,
			scope: "quotum.read offline_access quotum.billing.write",
		});
		expect(attenuatedResponse.status, await attenuatedResponse.clone().text()).toBe(200);
		const attenuated = (await attenuatedResponse.json()) as {
			access_token: string;
			scope?: string;
		};
		expect(attenuated.scope?.split(" ")).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
		]);
		const attenuatedTools = await toolNames(remote, attenuated.access_token);
		expect(attenuatedTools).toContain("get_billing_change");
		expect(attenuatedTools).toContain("list_billing_changes");
		expect(attenuatedTools).toContain("cancel_billing_change");
		expect(attenuatedTools).toContain("prepare_billing_change");
		expect(attenuatedTools).toContain("get_mcp_capabilities");
		const attenuatedInstructions = await instructionsFor(attenuated.access_token);
		expect(attenuatedInstructions).toContain("Prepared proposals are immutable.");
		expect(attenuatedInstructions).toContain("Legacy billing proposal tools");
		expect(attenuatedInstructions).not.toContain(";");
		const listedWorkflow = toolJson<{ actions: Array<{ action: string; kind: string }> }>(
			await callTool(remote, attenuated.access_token, "list_quotum_actions", sandboxTarget),
		);
		expect(
			listedWorkflow.actions
				.filter((action) => action.kind === "mutation")
				.map((action) => action.action),
		).toEqual(expect.arrayContaining(["entities.write"]));
		expect(
			listedWorkflow.actions.some((action) =>
				["projects.create", "webhooks.endpoints.create", "team.invitations.create"].includes(
					action.action,
				),
			),
		).toBe(false);

		for (const change of [organizationChange, webhookChange]) {
			const fetched = await callTool(remote, attenuated.access_token, "get_billing_change", {
				id: change.id,
			});
			expect(fetched.isError).toBe(true);
			expect(toolJson<{ error: { code: string } }>(fetched).error.code).toBe("FORBIDDEN");
			const cancelled = await callTool(remote, attenuated.access_token, "cancel_billing_change", {
				id: change.id,
			});
			expect(cancelled.isError).toBe(true);
			expect(toolJson<{ error: { code: string } }>(cancelled).error.code).toBe("FORBIDDEN");
			expect(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${change.id}`).toEqual([
				{ status: "pending" },
			]);
		}
		const legacyList = toolJson<Array<{ id: string }>>(
			await callTool(remote, attenuated.access_token, "list_billing_changes", {}),
		);
		expect(legacyList.map((entry) => entry.id)).not.toContain(organizationChange.id);
		expect(legacyList.map((entry) => entry.id)).not.toContain(webhookChange.id);
		const capabilities = toolJson<Array<Record<string, unknown>>>(
			await callTool(remote, attenuated.access_token, "get_mcp_capabilities", sandboxTarget),
		);
		expect(capabilities.find((entry) => entry.action === "entities.write")).toMatchObject({
			available: true,
			capability: "operations.write",
		});
		expect(capabilities.some((entry) => entry.action === "project.create")).toBe(false);
		const deniedLegacy = await callTool(remote, attenuated.access_token, "prepare_billing_change", {
			...sandboxTarget,
			requestKey: "legacy-unsupported-management",
			reason: "Legacy alias must not prepare management",
			change: {
				action: "projects.create",
				parameters: [],
				body: { name: "Forbidden Project", key: "forbidden-project" },
			},
		});
		expect(deniedLegacy.isError).toBe(true);
		expect(toolText(deniedLegacy)).not.toContain("Forbidden Project");

		await createBillingAccount(f);
		const configuration = await callTool(
			remote,
			attenuated.access_token,
			"get_billing_configuration",
			{ ...sandboxTarget, resource: "entities", parameters: ["customer-a"], query: {} },
		);
		expect(configuration.isError).not.toBe(true);
		const grantId = await approvedGrantId(f);
		await f.sql`UPDATE platform_mcp_authorizations SET permissions=${JSON.stringify(["operations.recover"])}::text::jsonb WHERE id=${grantId}`;
		expect(await toolNames(remote, attenuated.access_token)).not.toContain(
			"get_billing_configuration",
		);
		toolError(
			await callTool(remote, attenuated.access_token, "get_billing_configuration", {
				...sandboxTarget,
				resource: "entities",
				parameters: ["customer-a"],
				query: {},
			}),
		);

		const recoverOnly = await redeem(f, remote, browser, {
			scopes: ["quotum.read", "offline_access", "quotum.billing.write"],
			permissions: ["operations.recover"],
		});
		expect(await toolNames(remote, recoverOnly.access_token)).not.toContain(
			"get_billing_configuration",
		);
		const recoverListed = toolJson<{ actions: Array<{ action: string; kind: string }> }>(
			await callTool(remote, recoverOnly.access_token, "list_quotum_actions", sandboxTarget),
		);
		expect(
			recoverListed.actions
				.filter((action) => action.kind === "mutation")
				.map((action) => action.action)
				.sort(),
		).toEqual(["events.replay", "projections.retry"]);
	});

	it("rejects malformed, injected, wrong-target and unavailable-management calls with safe errors", async () => {
		const browser = await createOwner(f);
		const tokens = await redeem(f, remote, browser, {
			scopes: [...allScopes],
			permissions: allPermissions,
			sandboxExecution: true,
		});
		await createBillingAccount(f);
		const secret = "synthetic-injected-secret";
		const malformed = await callTool(remote, tokens.access_token, "prepare_quotum_change", {
			...sandboxTarget,
			requestKey: "malformed-injection",
			reason: "Injected",
			authorizationId: secret,
			principalId: secret,
			approvalUrl: `https://evil.example/${secret}`,
			change: {
				action: "entities.write",
				parameters: ["customer-a"],
				body: { externalId: "team-a", kind: "team", injected: secret },
			},
		});
		expect(malformed.isError).toBe(true);
		const malformedText = toolText(malformed);
		expect(malformedText.length).toBeLessThan(500);
		expect(malformedText).not.toContain(secret);
		expect(malformedText).toContain("Invalid arguments");
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(0);

		const orgWithTarget = toolError(
			await callTool(remote, tokens.access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey: "org-with-target",
				reason: "Organization actions take no target",
				change: {
					action: "projects.create",
					parameters: [],
					body: { name: "Wrong Target", key: "wrong-target" },
				},
			}),
		);
		expect(orgWithTarget).toContain("Invalid arguments");
		const envWithoutTarget = toolError(
			await callTool(remote, tokens.access_token, "prepare_quotum_change", {
				requestKey: "env-without-target",
				reason: "Environment actions need an explicit target",
				change: {
					action: "entities.write",
					parameters: ["customer-a"],
					body: { externalId: "team-no-target", kind: "team" },
				},
			}),
		);
		expect(envWithoutTarget).toContain("Invalid arguments");
		const injectedParameters = toolError(
			await callTool(remote, tokens.access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey: "parameter-injection",
				reason: "Extra path parameters are rejected",
				change: {
					action: "entities.write",
					parameters: ["customer-a", "extra"],
					body: { externalId: "team-extra", kind: "team" },
				},
			}),
		);
		expect(injectedParameters).toContain("Invalid arguments");
		const unknownAction = toolError(
			await callTool(remote, tokens.access_token, "prepare_quotum_change", {
				...sandboxTarget,
				requestKey: "unknown-action",
				reason: "Unknown actions are rejected",
				change: {
					action: "catalog.delete-everything",
					parameters: [],
					body: {},
				},
			}),
		);
		expect(unknownAction).toContain("Invalid arguments");
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(0);
		const unknownDetail = await callTool(remote, tokens.access_token, "get_quotum_action", {
			action: "catalog.delete-everything",
			...sandboxTarget,
		});
		expect(unknownDetail.isError).toBe(true);
		expect(toolJson<{ error: { code: string } }>(unknownDetail).error.code).toBe("NOT_FOUND");
		const partialTarget = toolError(
			await callTool(remote, tokens.access_token, "list_quotum_actions", {
				projectKey: "example",
			}),
		);
		expect(partialTarget).toContain("Invalid arguments");
		expect(
			toolError(
				await callTool(remote, tokens.access_token, "execute_quotum_change", {
					id: "not-a-uuid",
					requestHash: "a".repeat(64),
				}),
			),
		).toContain("Invalid arguments");
		expect(
			toolError(
				await callTool(remote, tokens.access_token, "execute_quotum_change", {
					id: "11111111-1111-4111-8111-111111111111",
					requestHash: "not-a-hash",
				}),
			),
		).toContain("Invalid arguments");
		toolError(
			await callTool(remote, tokens.access_token, "get_quotum_browser_link", {
				action: "open_url",
				...sandboxTarget,
			}),
		);
		const injectedBrowser = toolError(
			await callTool(remote, tokens.access_token, "get_quotum_browser_link", {
				action: "webhooks.manage",
				...sandboxTarget,
				redirectUrl: `https://evil.example/${secret}`,
			}),
		);
		expect(injectedBrowser).not.toContain(secret);

		// Without a genuine management port, only management-dependent tools and actions disappear.
		const noManagement = createRemoteMcpApp({
			auth: f.auth,
			store: f.store,
			port: f.billingPort,
		});
		const noManagementTools = await toolNames(noManagement, tokens.access_token);
		expect(noManagementTools).toEqual(
			expect.arrayContaining([
				"get_project_stats",
				"get_customer_detail",
				"find_api_operations",
				"compare_catalogs",
				"validate_catalog",
				"get_quotum_browser_link",
				"list_quotum_actions",
				"get_quotum_action",
			]),
		);
		for (const removed of [
			"get_organization",
			"get_environment_readiness",
			"list_connections",
			"get_credential_status",
			"list_team",
			"get_provisioning_operation",
			"prepare_catalog_promotion",
		])
			expect(noManagementTools).not.toContain(removed);
		const noManagementList = toolJson<{
			actions: Array<{ action: string; kind: string; callingTool?: string }>;
		}>(await callTool(noManagement, tokens.access_token, "list_quotum_actions", sandboxTarget));
		const noManagementMutations = noManagementList.actions
			.filter((action) => action.kind === "mutation")
			.map((action) => action.action);
		expect(noManagementMutations).toContain("webhooks.endpoints.create");
		expect(noManagementMutations).toContain("entities.write");
		for (const removed of [
			"projects.create",
			"team.invitations.create",
			"credentials.rotate",
			"connections.validate",
		])
			expect(noManagementMutations).not.toContain(removed);
		expect(
			noManagementList.actions
				.filter((action) => action.kind === "browser")
				.every((action) => action.callingTool === "get_quotum_browser_link"),
		).toBe(true);
		expect(
			toolError(
				await callTool(noManagement, tokens.access_token, "prepare_quotum_change", {
					requestKey: "no-management-project",
					reason: "No management adapter",
					change: {
						action: "projects.create",
						parameters: [],
						body: { name: "No Management", key: "no-management" },
					},
				}),
			),
		).toContain("Invalid arguments");
		expect(await f.sql`SELECT id FROM platform_projects WHERE key='no-management'`).toHaveLength(0);
		const noManagementWebhook = await callTool(
			noManagement,
			tokens.access_token,
			"prepare_quotum_change",
			{
				...sandboxTarget,
				requestKey: "no-management-webhook",
				reason: "Webhook descriptors are part of the billing port",
				change: {
					action: "webhooks.endpoints.create",
					parameters: [],
					body: { url: "https://hooks.example.test/no-management", eventTypes: ["invoice.paid"] },
				},
			},
		);
		expect(noManagementWebhook.isError).not.toBe(true);
		const noManagementWebhookView = toolJson<{ id: string; status: string }>(noManagementWebhook);
		expect(noManagementWebhookView.status).toBe("pending");
		const cancelled = await callTool(noManagement, tokens.access_token, "cancel_quotum_change", {
			id: noManagementWebhookView.id,
		});
		expect(cancelled.isError).not.toBe(true);
		expect(toolJson<{ status: string }>(cancelled).status).toBe("cancelled");
		expect(await f.sql`SELECT id FROM webhook_endpoints`).toHaveLength(0);
	});
});
