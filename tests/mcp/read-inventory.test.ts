import { afterEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import type { McpChangeTools } from "../../src/mcp/change-tools";
import {
	createMcpGuidanceToolSet,
	type McpGuidanceToolDescriptor,
} from "../../src/mcp/guidance-tools";
import type { MerchantMcpReads } from "../../src/mcp/merchant-reads";
import type { McpOrganizationTools } from "../../src/mcp/tools";
import { connectMcp, type McpTestConnection, toolJson } from "../helpers/mcp";

let connection: McpTestConnection | undefined;

afterEach(async () => {
	await connection?.close();
	connection = undefined;
});

const organization: McpOrganizationTools = {
	async listProjects() {
		return { organizationSlug: "acme", projects: [] };
	},
	async client() {
		throw new Error("registration test does not call the client");
	},
};

const merchantReads: MerchantMcpReads = {
	async read() {
		return {};
	},
};

function guidanceDescriptor(name: string, schema: z.ZodType): McpGuidanceToolDescriptor {
	return {
		name,
		title: `Guidance ${name}`,
		description: `Read-only guidance tool ${name}.`,
		inputSchema: schema,
		operation: `test.${name}`,
		approval: {
			browserApprovalRequired: false,
			summary: "Read-only test guidance.",
		},
		async read() {
			return { name };
		},
	};
}

function changePort(configuration: boolean): McpChangeTools {
	return {
		schema: z.object({}),
		configuration,
		async capabilities() {
			return {};
		},
		async inspect() {
			return {};
		},
		async prepare() {
			return {};
		},
		async get() {
			return {};
		},
		async list() {
			return {};
		},
		async cancel() {
			return {};
		},
	};
}

function observedReadsWorkflow() {
	return (readTools: () => readonly { name: string; inputSchema: z.ZodType }[]) => ({
		descriptors: [
			{
				name: "observed_reads",
				title: "Observed reads",
				description: "Returns this server's observed domain read descriptors.",
				inputSchema: z.strictObject({}),
				annotations: { readOnlyHint: false, openWorldHint: false },
				async call() {
					return readTools().map((tool) => ({
						name: tool.name,
						schema: z.toJSONSchema(tool.inputSchema, {
							target: "draft-2020-12",
							io: "input",
						}) as Record<string, unknown>,
					}));
				},
			},
		],
	});
}

describe("MCP registered domain read inventory", () => {
	it("collects explicit reads per server without schema bleed or leaky observation", async () => {
		const alphaSchema = z.object({ alpha: z.string().min(1) });
		const betaSchema = z.object({ beta: z.number().int() });
		connection = await connectMcp(() => Response.json({ success: true, data: {} }), {
			organization,
			merchantReads,
			changes: changePort(true),
			guidanceTools: createMcpGuidanceToolSet([guidanceDescriptor("guidance_alpha", alphaSchema)]),
			workflowTools: observedReadsWorkflow(),
		});
		const first = toolJson(
			await connection.client.callTool({ name: "observed_reads", arguments: {} }),
		) as Array<{ name: string; schema: Record<string, unknown> }>;
		const firstName = new Map(first.map((entry) => [entry.name, entry]));
		for (const expected of [
			"list_projects",
			"get_project_stats",
			"get_customer_detail",
			"list_webhook_event_types",
			"find_api_operations",
			"get_api_operation",
			"guidance_alpha",
			"get_billing_configuration",
		])
			expect(firstName.has(expected), expected).toBe(true);
		for (const excluded of [
			"list_quotum_actions",
			"get_quotum_action",
			"get_quotum_change",
			"list_quotum_changes",
			"get_mcp_capabilities",
			"get_billing_change",
			"list_billing_changes",
			"prepare_billing_change",
			"prepare_quotum_change",
			"execute_quotum_change",
			"guidance_beta",
		])
			expect(firstName.has(excluded), excluded).toBe(false);
		expect(JSON.stringify(firstName.get("guidance_alpha")?.schema)).toContain("alpha");
		expect(JSON.stringify(firstName.get("guidance_alpha")?.schema)).not.toContain("beta");
		expect(JSON.stringify(firstName.get("get_billing_configuration")?.schema)).toContain(
			"resource",
		);
		expect(JSON.stringify(firstName.get("find_api_operations")?.schema)).toContain("query");
		await connection.close();
		connection = undefined;

		connection = await connectMcp(() => Response.json({ success: true, data: {} }), {
			organization,
			changes: changePort(false),
			guidanceTools: createMcpGuidanceToolSet([guidanceDescriptor("guidance_beta", betaSchema)]),
			workflowTools: observedReadsWorkflow(),
		});
		const second = toolJson(
			await connection.client.callTool({ name: "observed_reads", arguments: {} }),
		) as Array<{ name: string; schema: Record<string, unknown> }>;
		const secondName = new Map(second.map((entry) => [entry.name, entry]));
		for (const expected of ["list_projects", "find_api_operations", "guidance_beta"])
			expect(secondName.has(expected), expected).toBe(true);
		for (const excluded of [
			"guidance_alpha",
			"get_customer_detail",
			"get_billing_configuration",
			"observed_reads",
			"get_mcp_capabilities",
			"get_billing_change",
			"list_billing_changes",
		])
			expect(secondName.has(excluded), excluded).toBe(false);
		expect(JSON.stringify(secondName.get("guidance_beta")?.schema)).toContain("beta");
		expect(JSON.stringify(secondName.get("guidance_beta")?.schema)).not.toContain("alpha");
		expect(firstName.has("guidance_alpha")).toBe(true);
		expect(firstName.has("guidance_beta")).toBe(false);
	});

	it("keeps legacy-only instructions honest when workflow tools are absent", async () => {
		connection = await connectMcp(() => Response.json({ success: true, data: {} }), {
			organization,
			changes: changePort(true),
		});
		const names = (await connection.client.listTools()).tools.map((tool) => tool.name);
		expect(names).toEqual(
			expect.arrayContaining([
				"prepare_billing_change",
				"get_billing_change",
				"list_billing_changes",
				"get_billing_configuration",
			]),
		);
		const instructions = connection.client.getInstructions() ?? "";
		expect(instructions).toContain("Legacy billing proposal tools");
		expect(instructions).not.toContain(";");
		expect(instructions).not.toContain("list_quotum_actions");
		expect(instructions).not.toContain("execute_quotum_change");
		expect(instructions).not.toContain("Prepared proposals");
	});

	it("leaves the stdio server untouched by remote options and observation", async () => {
		connection = await connectMcp(() => Response.json({ success: true, data: {} }), {
			merchantReads,
			guidanceTools: createMcpGuidanceToolSet([
				guidanceDescriptor("guidance_alpha", z.object({ alpha: z.string() })),
			]),
			workflowTools: observedReadsWorkflow(),
		});
		const names = (await connection.client.listTools()).tools.map((tool) => tool.name);
		expect(names).not.toContain("guidance_alpha");
		expect(names).not.toContain("observed_reads");
		expect(names).not.toContain("list_projects");
		expect(names).not.toContain("get_customer_detail");
		expect(names).toEqual(
			expect.arrayContaining(["get_project_stats", "find_api_operations", "get_api_operation"]),
		);
		const instructions = connection.client.getInstructions() ?? "";
		expect(instructions).toContain("Read-only access to one Quotum project instance");
		expect(instructions).not.toContain("list_quotum_actions");
	});
});
