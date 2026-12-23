import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BillingApiError } from "../sdk/index";
import type { RecordMcpRead } from "./read-inventory";
import {
	boundedToolInputSchema,
	type DiagnosticLog,
	maxResultBytes,
	type ToolErrorBody,
	type ToolResult,
} from "./results";
import { type McpTarget, mcpTargetSchema } from "./target";

/** Injected by the remote composition; stdio never receives mutation authority. */
export interface McpChangeTools {
	schema: z.ZodObject;
	/** Full input shape for validation when schema is filtered for listing; defaults to schema. */
	validateSchema?: z.ZodType;
	/** False when the connection lacks effective operations.write; defaults true for compatibility. */
	configuration?: boolean;
	capabilities(target: McpTarget): Promise<unknown>;
	inspect(
		input: {
			resource: string;
			parameters: string[];
			query: Record<string, string>;
		} & McpTarget,
	): Promise<unknown>;
	prepare(input: unknown): Promise<unknown>;
	get(id: string): Promise<unknown>;
	list(): Promise<unknown>;
	cancel(id: string): Promise<unknown>;
}

export { boundedToolInputSchema } from "./results";

export const billingConfigurationInputSchema = z
	.object({
		resource: z.enum([
			"entities",
			"grants",
			"debits",
			"trials",
			"alerts",
			"topups",
			"licenses",
			"contracts",
			"controls",
			"promotions",
			"promotions.detail",
			"promotions.codes",
			"promotions.code-batches",
			"promotions.redemptions",
			"account.promotion-redemptions",
		]),
		parameters: z.array(z.string().min(1).max(200)).max(1),
		query: z.record(z.string().max(100), z.string().max(500)).default({}),
	})
	.strict()
	.extend(mcpTargetSchema.shape);

export const billingChangeIdInputSchema = z.object({ id: z.uuid() });
export const billingChangeListInputSchema = z.object({});

interface SafeChangeError {
	readonly status: number;
	readonly message: string;
	readonly hint?: string;
}

const safeChangeErrors: Readonly<Record<string, SafeChangeError>> = Object.freeze({
	MCP_AUTHORIZATION_REVOKED: {
		status: 401,
		message: "Reconnect Quotum to authorize access.",
		hint: "Reconnect this client and approve access again.",
	},
	FORBIDDEN: {
		status: 403,
		message: "This connection is not authorized for that action.",
		hint: "Call get_mcp_capabilities with projectKey and environment to see allowed actions.",
	},
	MCP_WRITES_DISABLED: {
		status: 403,
		message: "MCP writes are disabled.",
		hint: "Read tools still work; ask an administrator to enable MCP writes for changes.",
	},
	CONTEXT_UNAVAILABLE: {
		status: 404,
		message: "The selected environment is unavailable.",
		hint: "Call list_projects to choose an active project and environment.",
	},
	NOT_FOUND: {
		status: 404,
		message: "The requested item was not found.",
		hint: "Use list_billing_changes to find proposals created by this connection.",
	},
	INVALID_REQUEST: {
		status: 400,
		message: "The request is invalid.",
		hint: "Check the tool input schema and supply explicit projectKey and environment values.",
	},
	ACTION_REJECTED: {
		status: 400,
		message: "The change is not allowed.",
		hint: "Call get_mcp_capabilities for the target environment to see allowed actions.",
	},
	IDEMPOTENCY_CONFLICT: {
		status: 409,
		message: "Use a new request key when a proposal changes.",
		hint: "Keep the same requestKey only for an identical retry, or choose a new requestKey.",
	},
	OPERATION_IN_PROGRESS: {
		status: 409,
		message: "A preparation is already in progress for this request key.",
		hint: "Retry with the same requestKey after the in-progress preparation finishes.",
	},
	MCP_PROPOSAL_TOO_LARGE: {
		status: 413,
		message: "The complete proposal snapshot exceeds its size limit.",
		hint: "Reduce the proposal or split the work into smaller proposals.",
	},
	MCP_QUOTA_EXCEEDED: {
		status: 429,
		message: "The organization has reached its proposal quota.",
		hint: "Cancel pending proposals or wait for review, expiry or the daily reset.",
	},
	UNAUTHORIZED: {
		status: 401,
		message: "Reconnect Quotum to authorize access.",
		hint: "Reconnect this client and approve access again.",
	},
	RATE_LIMITED: {
		status: 429,
		message: "Too many requests. Try again later.",
		hint: "Wait for the rate limit window before retrying.",
	},
	BILLING_CHANGE_PREVIEW_FAILED: {
		status: 400,
		message: "The billing preview was rejected.",
		hint: "Inspect the target state with a read tool before preparing the change again.",
	},
	BILLING_CONFIGURATION_UNAVAILABLE: {
		status: 503,
		message: "Billing configuration is unavailable.",
		hint: "Try a narrower resource or use a dedicated read tool for the target.",
	},
	BILLING_API_UNAVAILABLE: {
		status: 503,
		message: "The billing API could not be reached or returned an unreadable response.",
		hint: "Try again later or use the read tools to inspect the target.",
	},
	RESULT_TOO_LARGE: {
		status: 400,
		message: "The result is too large to return. Narrow the request.",
		hint: "Inspect fewer records or use a narrower read.",
	},
});

function safeStatus(status: number, fallback: number): number {
	return Number.isInteger(status) && status >= 400 && status <= 599 ? status : fallback;
}

function safeErrorBody(error: unknown): ToolErrorBody {
	if (error instanceof BillingApiError && error.code !== "HTTP_ERROR") {
		const known = safeChangeErrors[error.code];
		if (known) {
			return {
				code: error.code,
				status: safeStatus(error.status, known.status),
				message: known.message,
				...(known.hint === undefined ? {} : { hint: known.hint }),
			};
		}
	}
	return {
		code: "BILLING_API_UNAVAILABLE",
		status: 503,
		message: safeChangeErrors.BILLING_API_UNAVAILABLE?.message ?? "The billing API is unavailable.",
		hint: safeChangeErrors.BILLING_API_UNAVAILABLE?.hint,
	};
}

function errorResult(error: ToolErrorBody): ToolResult {
	let text = JSON.stringify({ error });
	if (Buffer.byteLength(text, "utf8") > maxResultBytes) {
		text = JSON.stringify({
			error: {
				code: "RESULT_TOO_LARGE",
				message: "The error is too large to show.",
			},
		});
	}
	return { content: [{ type: "text", text }], isError: true };
}

/**
 * Bounds success and failure bodies, and never forwards a caught error object or its message to
 * the diagnostic callback: those may contain credentials from a provider or a malformed request.
 */
async function runChangeTool(
	work: () => Promise<unknown>,
	log: DiagnosticLog,
): Promise<ToolResult> {
	try {
		const value = await work();
		const text = JSON.stringify(value);
		if (text === undefined || Buffer.byteLength(text, "utf8") > maxResultBytes) {
			return errorResult({
				code: "RESULT_TOO_LARGE",
				status: 400,
				message: "The result is too large to return. Narrow the request.",
				hint: safeChangeErrors.RESULT_TOO_LARGE?.hint,
			});
		}
		return { content: [{ type: "text", text }] };
	} catch (error) {
		const body = safeErrorBody(error);
		if (body.code === "BILLING_API_UNAVAILABLE") log("change tool failed");
		return errorResult(body);
	}
}

export function registerChangeTools(
	server: McpServer,
	port: McpChangeTools,
	log: DiagnosticLog,
	recordRead?: RecordMcpRead,
) {
	if (port.configuration !== false) {
		const metadata = {
			title: "Billing configuration",
			description:
				"Inspect entities, shared/entity grants, debits, trials, controls, alerts, top-up policies, license pools, enterprise contracts, or promotions before proposing a change. The first parameter is the billing account ID, or promotion key for promotion detail, code batch, code and redemption reads. For generated codes, pass query.batchId to promotions.codes. topups requires featureKey in query. List reads accept cursor and limit where supported.",
		};
		recordRead?.({
			name: "get_billing_configuration",
			...metadata,
			inputSchema: billingConfigurationInputSchema,
		});
		server.registerTool(
			"get_billing_configuration",
			{
				...metadata,
				inputSchema: boundedToolInputSchema(billingConfigurationInputSchema),
				annotations: { readOnlyHint: true },
			},
			(input) => runChangeTool(() => port.inspect(input), log),
		);
	}
	server.registerTool(
		"get_mcp_capabilities",
		{
			title: "MCP capabilities",
			description:
				"Billing operations available to this connection for an explicit projectKey and environment, with the required permission and human approval requirements.",
			inputSchema: boundedToolInputSchema(mcpTargetSchema),
			annotations: { readOnlyHint: true },
		},
		(input) => runChangeTool(() => port.capabilities(input), log),
	);
	server.registerTool(
		"prepare_billing_change",
		{
			title: "Prepare billing change",
			description:
				"Prepare one immutable billing proposal. Return its approval URL to the user. Only the connected user can approve and apply it in Quotum. Never claim it was applied until its status confirms completion.",
			inputSchema: boundedToolInputSchema(port.schema, port.validateSchema),
			annotations: { readOnlyHint: false, destructiveHint: false },
		},
		(input) => runChangeTool(() => port.prepare(input), log),
	);
	server.registerTool(
		"get_billing_change",
		{
			title: "Read billing change",
			description: "Read a proposal or its execution result. This never applies a proposal.",
			inputSchema: boundedToolInputSchema(billingChangeIdInputSchema),
			annotations: { readOnlyHint: true },
		},
		({ id }) => runChangeTool(() => port.get(id), log),
	);
	server.registerTool(
		"list_billing_changes",
		{
			title: "List billing changes",
			description: "Read the latest 25 changes proposed by this connection.",
			inputSchema: boundedToolInputSchema(billingChangeListInputSchema),
			annotations: { readOnlyHint: true },
		},
		() => runChangeTool(() => port.list(), log),
	);
	server.registerTool(
		"cancel_billing_change",
		{
			title: "Cancel billing change",
			description: "Withdraw a pending proposal. Already applied changes cannot be undone here.",
			inputSchema: boundedToolInputSchema(billingChangeIdInputSchema),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
		},
		({ id }) => runChangeTool(() => port.cancel(id), log),
	);
}
