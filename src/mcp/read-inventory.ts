import type { z } from "zod";

/** One domain read tool registered on one remote MCP server. */
export interface McpReadToolDescriptor {
	readonly name: string;
	readonly title: string;
	readonly description: string;
	readonly inputSchema: z.ZodType;
}

export type RecordMcpRead = (descriptor: McpReadToolDescriptor) => void;

export interface McpReadInventory {
	readonly record: RecordMcpRead;
	readonly list: () => readonly McpReadToolDescriptor[];
}

/** A fresh observed read collection scoped to one server instance. */
export function createMcpReadInventory(): McpReadInventory {
	const reads: McpReadToolDescriptor[] = [];
	return {
		record(descriptor) {
			reads.push(descriptor);
		},
		list() {
			return [...reads];
		},
	};
}
