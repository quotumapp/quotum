import type { McpServer, StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
	boundedToolInputSchema,
	type DiagnosticLog,
	maxResultBytes,
	type ToolResult,
} from "./results";

/** The fixed workflow tool names exposed by the remote composition. */
export const MCP_WORKFLOW_TOOL_NAMES = [
	"list_quotum_actions",
	"get_quotum_action",
	"prepare_quotum_change",
	"get_quotum_change",
	"list_quotum_changes",
	"cancel_quotum_change",
	"execute_quotum_change",
] as const;

export type McpWorkflowToolName = (typeof MCP_WORKFLOW_TOOL_NAMES)[number];

export interface McpWorkflowToolAnnotations {
	readonly readOnlyHint?: boolean;
	readonly destructiveHint?: boolean;
	readonly idempotentHint?: boolean;
	readonly openWorldHint?: boolean;
}

/**
 * One typed workflow tool. The composition supplies the strict input schema and the handler;
 * registration only applies bounded validation and safe result/error serialization.
 */
export interface McpWorkflowToolDescriptor {
	readonly name: string;
	readonly title: string;
	readonly description: string;
	readonly inputSchema: z.ZodType;
	/** Optional exact input JSON Schema emitted by tools/list, such as prepare target conditions. */
	readonly inputJsonSchema?: Readonly<Record<string, unknown>>;
	readonly annotations: McpWorkflowToolAnnotations;
	call(input: unknown): Promise<unknown>;
}

export interface McpWorkflowTools {
	readonly descriptors: readonly McpWorkflowToolDescriptor[];
}

export interface McpWorkflowErrorDetails {
	readonly code: string;
	readonly status: number;
	readonly message: string;
	readonly hint?: string;
	readonly retryable?: boolean;
	readonly reconnect?: boolean;
	readonly approvalRequired?: boolean;
}

/** A bounded, allowlisted workflow failure; the raw cause and its message never reach a client. */
export class McpWorkflowToolError extends Error {
	readonly code: string;
	readonly status: number;
	readonly hint?: string;
	readonly retryable?: boolean;
	readonly reconnect?: boolean;
	readonly approvalRequired?: boolean;

	constructor(details: McpWorkflowErrorDetails) {
		super(details.message);
		this.name = "McpWorkflowToolError";
		this.code = details.code;
		this.status = details.status;
		if (details.hint !== undefined) this.hint = details.hint;
		if (details.retryable !== undefined) this.retryable = details.retryable;
		if (details.reconnect !== undefined) this.reconnect = details.reconnect;
		if (details.approvalRequired !== undefined) this.approvalRequired = details.approvalRequired;
	}

	toDetails(): McpWorkflowErrorDetails {
		return {
			code: this.code,
			status: this.status,
			message: this.message,
			...(this.hint === undefined ? {} : { hint: this.hint }),
			...(this.retryable === undefined ? {} : { retryable: this.retryable }),
			...(this.reconnect === undefined ? {} : { reconnect: this.reconnect }),
			...(this.approvalRequired === undefined ? {} : { approvalRequired: this.approvalRequired }),
		};
	}
}

/** Keeps the advertised JSON Schema while collapsing every validation failure to one safe issue. */
export function boundedWorkflowInputSchema<Schema extends z.ZodType>(
	schema: Schema,
	inputJsonSchema?: Readonly<Record<string, unknown>>,
): StandardSchemaWithJSON<unknown, z.output<Schema>> {
	const validationSchema = z.preprocess((value) => (value === undefined ? {} : value), schema);
	const base = boundedToolInputSchema(schema, validationSchema);
	if (inputJsonSchema === undefined) return base;
	const standard = base["~standard"];
	return {
		"~standard": {
			version: standard.version,
			vendor: standard.vendor,
			validate: standard.validate,
			jsonSchema: {
				input: () => ({ ...inputJsonSchema }),
				output: () => standard.jsonSchema.output({ target: "draft-2020-12" }),
			},
		},
	};
}

function errorResult(details: McpWorkflowErrorDetails): ToolResult {
	let text = JSON.stringify({ error: details });
	if (Buffer.byteLength(text, "utf8") > maxResultBytes)
		text = JSON.stringify({
			error: {
				code: "RESULT_TOO_LARGE",
				status: 400,
				message: "The error result is too large to return.",
			},
		});
	return { content: [{ type: "text", text }], isError: true };
}

function safeFailure(error: unknown): McpWorkflowErrorDetails {
	if (error instanceof McpWorkflowToolError) return error.toDetails();
	return {
		code: "BILLING_API_UNAVAILABLE",
		status: 503,
		message: "The workflow service could not be reached or returned an unreadable response.",
		hint: "Try again later or use a read tool to inspect the current state.",
		retryable: true,
	};
}

async function runWorkflowTool(
	descriptor: McpWorkflowToolDescriptor,
	input: unknown,
	log: DiagnosticLog,
): Promise<ToolResult> {
	try {
		const value = await descriptor.call(input);
		const text = JSON.stringify(value);
		if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > maxResultBytes)
			return errorResult({
				code: "RESULT_TOO_LARGE",
				status: 400,
				message: "The result is too large to return.",
				hint: "Request one action or change at a time.",
			});
		return { content: [{ type: "text", text }] };
	} catch (error) {
		if (!(error instanceof McpWorkflowToolError)) log(`workflow tool ${descriptor.name} failed`);
		return errorResult(safeFailure(error));
	}
}

/**
 * Registers the workflow descriptors on a real MCP server. Every tool schema is validated with a
 * single bounded issue, and every failure is converted to an allowlisted error envelope.
 */
export function registerMcpWorkflowTools(
	server: McpServer,
	tools: McpWorkflowTools,
	log: DiagnosticLog,
): void {
	for (const descriptor of tools.descriptors) {
		server.registerTool(
			descriptor.name,
			{
				title: descriptor.title,
				description: descriptor.description,
				inputSchema: boundedWorkflowInputSchema(descriptor.inputSchema, descriptor.inputJsonSchema),
				annotations: { ...descriptor.annotations },
			},
			(input) => runWorkflowTool(descriptor, input, log),
		);
	}
}
