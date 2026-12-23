import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
	createMcpGuidanceToolSet,
	type McpGuidanceToolDescriptor,
	McpGuidanceToolNotFoundError,
	registerMcpGuidanceTools,
} from "../../src/mcp/guidance-tools";
import { BillingApiError } from "../../src/sdk/client";

const inputSchema = z.strictObject({ value: z.string().min(1) });

function descriptor(
	name: string,
	read: McpGuidanceToolDescriptor["read"],
): McpGuidanceToolDescriptor {
	return {
		name,
		title: `Title ${name}`,
		description: `Description for ${name}`,
		inputSchema,
		operation: `operation.${name}`,
		approval: {
			browserApprovalRequired: false,
			summary: "Read-only test descriptor.",
		},
		read,
	};
}

function toolText(result: unknown): string {
	const value = result as { content?: Array<{ type?: string; text?: string }> };
	return (value.content ?? [])
		.filter((item) => item.type === "text")
		.map((item) => item.text ?? "")
		.join("");
}

describe("MCP guidance tool registration contract", () => {
	it("publishes immutable descriptors with one read dispatch and rejects unknown names", async () => {
		const calls: Array<{ readonly name: string; readonly input: unknown }> = [];
		const read = async (input: unknown): Promise<unknown> => {
			const parsed = inputSchema.parse(input);
			calls.push({ name: "echo", input: parsed });
			return { echoed: parsed.value };
		};
		const source = descriptor("echo", read);
		const tools = createMcpGuidanceToolSet([source]);
		expect(tools.descriptors).toHaveLength(1);
		expect(tools.descriptors[0]?.name).toBe("echo");
		expect(tools.descriptors[0]?.operation).toBe("operation.echo");
		expect(tools.descriptors[0]?.approval.summary).toBe("Read-only test descriptor.");
		expect(Object.isFrozen(tools)).toBe(true);
		expect(Object.isFrozen(tools.descriptors)).toBe(true);
		expect(Object.isFrozen(tools.descriptors[0])).toBe(true);
		expect(Object.isFrozen(tools.descriptors[0]?.approval)).toBe(true);
		expect(await tools.read("echo", { value: "hello" })).toEqual({ echoed: "hello" });
		expect(calls).toEqual([{ name: "echo", input: { value: "hello" } }]);
		await expect(tools.read("missing", {})).rejects.toBeInstanceOf(McpGuidanceToolNotFoundError);
		await expect(tools.read("missing", {})).rejects.toThrow("Unknown guidance tool: missing");
	});

	it("registers fixed read-only MCP tools and routes results through runTool", async () => {
		const logs: string[] = [];
		const tools = createMcpGuidanceToolSet([
			descriptor("echo", async (input) => {
				const parsed = inputSchema.parse(input);
				return { value: parsed.value };
			}),
			descriptor("known_failure", async () => {
				throw new BillingApiError("synthetic-secret-message", "INVALID_REQUEST", 400);
			}),
		]);
		const server = new McpServer({ name: "guidance-tools-test", version: "1.0.0" });
		registerMcpGuidanceTools(server, tools, (line) => logs.push(line));
		const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		const client = new Client({ name: "guidance-tools-client", version: "1.0.0" });
		await client.connect(clientTransport);
		try {
			const listed = await client.listTools();
			expect(listed.tools.map((tool) => tool.name)).toEqual(["echo", "known_failure"]);
			for (const tool of listed.tools) {
				expect(tool.title?.startsWith("Title ")).toBe(true);
				expect(tool.description?.startsWith("Description for ")).toBe(true);
				expect(tool.annotations?.readOnlyHint).toBe(true);
				expect(tool.annotations?.openWorldHint).toBe(false);
			}
			const echo = await client.callTool({
				name: "echo",
				arguments: { value: "hello" },
			});
			expect(JSON.parse(toolText(echo))).toEqual({ value: "hello" });
			const failure = await client.callTool({
				name: "known_failure",
				arguments: { value: "ignored" },
			});
			const failureText = toolText(failure);
			expect(JSON.parse(failureText)).toEqual({
				error: {
					code: "INVALID_REQUEST",
					status: 400,
					message: "synthetic-secret-message",
				},
			});
			expect(logs).toEqual([]);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it("registers no tools for an empty composition-filtered set", async () => {
		const tools = createMcpGuidanceToolSet([]);
		expect(tools.descriptors).toEqual([]);
		const server = new McpServer({ name: "empty-guidance-test", version: "1.0.0" });
		registerMcpGuidanceTools(server, tools, () => {});
		const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		const client = new Client({ name: "empty-guidance-client", version: "1.0.0" });
		await client.connect(clientTransport);
		try {
			expect((await client.listTools()).tools).toEqual([]);
		} finally {
			await client.close();
			await server.close();
		}
	});
});
