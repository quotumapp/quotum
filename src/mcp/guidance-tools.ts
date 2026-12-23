import type { McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { RecordMcpRead } from "./read-inventory";
import { type DiagnosticLog, runTool } from "./results";

/** Approval and side-effect guidance carried by every guidance tool descriptor. */
export interface McpGuidanceApprovalGuidance {
	readonly browserApprovalRequired: boolean;
	readonly requiredPermission?: string;
	readonly requiredCapability?: string;
	readonly summary: string;
}

/**
 * One fixed, read-only guidance tool. Name, title, description, schema, operation, approval
 * guidance and invocation live together so registration and inventory have one source.
 */
export interface McpGuidanceToolDescriptor {
	readonly name: string;
	readonly title: string;
	readonly description: string;
	readonly inputSchema: z.ZodType;
	/** Stable inventory metadata; callers do not supply or alter it. */
	readonly operation: string;
	readonly approval: McpGuidanceApprovalGuidance;
	read(input: unknown): Promise<unknown>;
}

export interface McpGuidanceTools {
	readonly descriptors: readonly McpGuidanceToolDescriptor[];
	read(name: string, input: unknown): Promise<unknown>;
}

export class McpGuidanceToolNotFoundError extends Error {
	constructor(name: string) {
		super(`Unknown guidance tool: ${name}`);
		this.name = "McpGuidanceToolNotFoundError";
	}
}

/** A fresh immutable view over the composition-built descriptors. */
export function createMcpGuidanceToolSet(
	descriptors: readonly McpGuidanceToolDescriptor[],
): McpGuidanceTools {
	const frozen = Object.freeze(
		descriptors.map((descriptor) =>
			Object.freeze({
				...descriptor,
				approval: Object.freeze({ ...descriptor.approval }),
			}),
		),
	);
	const byName = new Map(frozen.map((descriptor) => [descriptor.name, descriptor] as const));
	return Object.freeze({
		descriptors: frozen,
		async read(name: string, input: unknown): Promise<unknown> {
			const descriptor = byName.get(name);
			if (descriptor === undefined) throw new McpGuidanceToolNotFoundError(name);
			return await descriptor.read(input);
		},
	});
}

/**
 * Registers only the descriptors present in the tool set. Catalog-authoring descriptors are
 * already filtered by the composition for the live role at registration; every invocation
 * revalidates the fresh grant and member itself.
 */
export function registerMcpGuidanceTools(
	server: McpServer,
	tools: Pick<McpGuidanceTools, "read" | "descriptors">,
	log: DiagnosticLog,
	recordRead?: RecordMcpRead,
): void {
	for (const descriptor of tools.descriptors) {
		recordRead?.({
			name: descriptor.name,
			title: descriptor.title,
			description: descriptor.description,
			inputSchema: descriptor.inputSchema,
		});
		server.registerTool(
			descriptor.name,
			{
				title: descriptor.title,
				description: descriptor.description,
				inputSchema: descriptor.inputSchema,
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			(input) => runTool(() => tools.read(descriptor.name, input), log),
		);
	}
}
