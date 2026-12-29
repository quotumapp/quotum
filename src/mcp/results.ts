import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BillingApiError } from "../sdk/index";
import { ContractUnavailableError } from "./contracts";
import { McpRequestBlockedError } from "./guarded-fetch";
import { type McpResultRedactionOptions, redactMcpResult } from "./redaction";

export interface ToolResult {
	[key: string]: unknown;
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
}

export type DiagnosticLog = (line: string, error?: unknown) => void;

/** Large enough for a 25-row page, small enough to leave an agent's context usable. */
export const maxResultBytes = 100_000;

const hints: Readonly<Record<string, string>> = {
	RATE_LIMITED: "Do not retry before rateLimitResetAt.",
	STRIPE_NOT_CONFIGURED:
		"This project instance has no Stripe connection, so there is no purchasable catalog to read.",
	OPERATION_NOT_FOUND:
		"No operation with this id and kind was recorded for the account. Check the idempotency key and the operation kind.",
	OPERATION_RESULT_EXPIRED:
		"The operation ran, but its outcome is past the retention window and can no longer be read.",
	BILLING_ACCOUNT_NOT_FOUND: "Use find_customer to look the account up by another identifier.",
	SUBSCRIPTION_SCHEDULE_NOT_FOUND:
		"Use list_subscription_schedules to find a schedule on this account.",
	SCHEDULE_OPERATION_NOT_FOUND:
		"Use list_subscription_schedules to find a schedule operation on this account.",
	INVOICE_NOT_FOUND: "Use list_invoices to find an invoice id that belongs to this account.",
};

/**
 * Runs a tool body and turns every outcome into a tool result. The MCP SDK would otherwise return a
 * thrown error's raw message to the model, so nothing may escape this function.
 */
export async function runTool(
	body: () => Promise<unknown>,
	log: DiagnosticLog,
): Promise<ToolResult> {
	try {
		const text = JSON.stringify(await body());
		if (Buffer.byteLength(text, "utf8") > maxResultBytes) {
			return errorResult({
				code: "RESULT_TOO_LARGE",
				message: "The result is too large to return. Lower `limit` or narrow the filters.",
			});
		}
		return { content: [{ type: "text", text }] };
	} catch (error) {
		return errorResult(describeError(error, log));
	}
}

export interface ToolErrorBody {
	code: string;
	message: string;
	status?: number;
	rateLimitResetAt?: string;
	details?: Record<string, unknown>;
	hint?: string;
}

/** The whitelisted view of a failure; also used for one section of a multi-read tool. */
export function describeError(error: unknown, log: DiagnosticLog): ToolErrorBody {
	// HTTP_ERROR carries no API envelope: a proxy's text or HTML page, or an empty body.
	if (error instanceof BillingApiError && error.code !== "HTTP_ERROR") {
		if (!isKnownRemoteErrorCode(error.code)) {
			log("billing error");
			return {
				code: "BILLING_API_UNAVAILABLE",
				message: "The billing API could not be reached or returned an unreadable response.",
			};
		}
		const details = error.details === undefined ? undefined : sanitizeMcpResultValue(error.details);
		return {
			code: error.code,
			status: error.status,
			message: error.message,
			...(error.rateLimitResetAt === undefined ? {} : { rateLimitResetAt: error.rateLimitResetAt }),
			...(details === undefined ? {} : { details: details as Record<string, unknown> }),
			...(hints[error.code] === undefined ? {} : { hint: hints[error.code] }),
		};
	}
	if (error instanceof McpRequestBlockedError) {
		return { code: "MCP_REQUEST_BLOCKED", message: error.message };
	}
	if (error instanceof ContractUnavailableError) {
		log(
			`contract unavailable: ${error.cause instanceof Error ? error.cause.message : "unknown"}`,
			error,
		);
		return { code: "CONTRACT_UNAVAILABLE", message: error.message };
	}
	log(
		`tool failure: ${error instanceof Error ? `${error.name}: ${error.message}` : "unknown"}`,
		error,
	);
	return {
		code: "BILLING_API_UNAVAILABLE",
		message: "The billing API could not be reached or returned an unreadable response.",
	};
}

function errorResult(error: ToolErrorBody): ToolResult {
	let text = JSON.stringify({ error });
	// An upstream error envelope is bounded only by the response cap, which is far above this.
	if (Buffer.byteLength(text, "utf8") > maxResultBytes) {
		text = JSON.stringify({
			error: {
				code: "RESULT_TOO_LARGE",
				message: "The billing API returned an error too large to show.",
				...(error.status === undefined ? {} : { status: error.status }),
			},
		});
	}
	return { content: [{ type: "text", text }], isError: true };
}

/** Drops the named keys at any depth. Used to keep merchant-supplied free-form data out by default. */
export function omitKeys(value: unknown, keys: ReadonlySet<string>): unknown {
	if (Array.isArray(value)) return value.map((item) => omitKeys(item, keys));
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !keys.has(key))
			.map(([key, item]) => [key, omitKeys(item, keys)]),
	);
}

/**
 * Keeps the advertised JSON Schema identical while turning any validation failure into one short
 * issue. Zod's raw error can echo an arbitrary unknown key, which would put model input into the
 * response and make an unbounded error body possible. A broader validateSchema may be used only
 * when the caller revalidates and authorizes the parsed value again at invocation.
 */
export function boundedToolInputSchema<Schema extends z.ZodType>(
	schema: Schema,
	validateSchema: z.ZodType = schema,
): StandardSchemaWithJSON<unknown, z.output<Schema>> {
	return {
		"~standard": {
			version: 1,
			vendor: "quotum",
			validate(value) {
				const parsed = validateSchema.safeParse(value);
				return parsed.success
					? { value: parsed.data as z.output<Schema> }
					: { issues: [{ message: "Invalid arguments." }] };
			},
			jsonSchema: {
				input: () =>
					z.toJSONSchema(schema, {
						target: "draft-2020-12",
						io: "input",
					}) as Record<string, unknown>,
				output: () =>
					z.toJSONSchema(schema, {
						target: "draft-2020-12",
						io: "output",
					}) as Record<string, unknown>,
			},
		},
	};
}

const extraSensitiveTokens = new Set(["disclosure", "disclosures", "signing", "private"]);

const pollutionKeys = new Set([
	"proto",
	"constructor",
	"prototype",
	"definegetter",
	"definesetter",
	"lookupgetter",
	"lookupsetter",
	"tostring",
	"tolocalestring",
	"valueof",
	"hasownproperty",
	"isprototypeof",
	"propertyisenumerable",
]);

function keyTokens(key: string): string[] {
	return key
		.replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
		.replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/u)
		.filter(Boolean);
}

function isExtraSensitiveKey(key: string): boolean {
	const lower = key.toLowerCase();
	if (lower === "__proto__") return true;
	if (pollutionKeys.has(lower.replace(/^_+|_+$/gu, ""))) return true;
	const tokens = keyTokens(key);
	if (tokens.some((token) => extraSensitiveTokens.has(token))) return true;
	if (tokens.includes("customer") && (tokens.includes("code") || tokens.includes("token")))
		return true;
	if (tokens.includes("customer") && (tokens.includes("external") || tokens.includes("provider")))
		return true;
	return false;
}

function stripExtraSensitiveKeys(value: unknown, seen = new WeakSet<object>()): unknown {
	if (Array.isArray(value)) {
		if (seen.has(value)) return null;
		seen.add(value);
		return value.map((item) => stripExtraSensitiveKeys(item, seen));
	}
	if (typeof value !== "object" || value === null) return value;
	if (seen.has(value)) return null;
	seen.add(value);
	const output: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		if (isExtraSensitiveKey(key)) continue;
		output[key] = stripExtraSensitiveKeys(item, seen);
	}
	return output;
}

/** Shared redaction for raw domain values exposed to a model. */
export function sanitizeMcpResultValue(
	value: unknown,
	options: McpResultRedactionOptions = {},
): unknown {
	return redactMcpResult(stripExtraSensitiveKeys(value), options);
}

interface SafeRemoteErrorDefinition {
	readonly message: string;
	readonly status?: number;
	readonly hint?: string;
}

const safeRemoteErrors: Readonly<Record<string, SafeRemoteErrorDefinition>> = Object.freeze({
	INVALID_REQUEST: {
		message: "The request is invalid.",
		status: 400,
		hint: "Check the tool arguments and try again.",
	},
	CONTEXT_UNAVAILABLE: {
		message: "The selected environment is unavailable.",
		status: 404,
		hint: "Call list_projects to choose an active project and environment.",
	},
	NOT_FOUND: { message: "The requested resource was not found.", status: 404 },
	BILLING_ACCOUNT_NOT_FOUND: {
		message: "Billing account was not found.",
		status: 404,
		hint: "Use find_customer to look the account up by another identifier.",
	},
	SUBSCRIPTION_SCHEDULE_NOT_FOUND: {
		message: "Schedule was not found.",
		status: 404,
		hint: hints.SUBSCRIPTION_SCHEDULE_NOT_FOUND,
	},
	SCHEDULE_OPERATION_NOT_FOUND: {
		message: "Schedule operation was not found.",
		status: 404,
		hint: hints.SCHEDULE_OPERATION_NOT_FOUND,
	},
	INVOICE_NOT_FOUND: {
		message: "Invoice was not found.",
		status: 404,
		hint: "Use list_invoices to find an invoice id that belongs to this account.",
	},
	PURCHASE_NOT_FOUND: { message: "Purchase was not found.", status: 404 },
	USAGE_EVENT_NOT_FOUND: { message: "Usage event was not found.", status: 404 },
	OPERATION_NOT_FOUND: {
		message: "Usage operation was not found.",
		status: 404,
		hint: "No operation with this id and kind was recorded for the account. Check the idempotency key and the operation kind.",
	},
	OPERATION_RESULT_EXPIRED: {
		message: "The operation result is no longer available.",
		status: 404,
		hint: "The operation ran, but its outcome is past the retention window and can no longer be read.",
	},
	WEBHOOK_ENDPOINT_NOT_FOUND: { message: "Webhook endpoint was not found.", status: 404 },
	WEBHOOK_DELIVERY_NOT_FOUND: { message: "Webhook delivery was not found.", status: 404 },
	WEBHOOK_ENDPOINT_DISABLED: { message: "Webhook endpoint is disabled.", status: 409 },
	WEBHOOK_EVENT_TYPE_UNKNOWN: { message: "Unknown webhook event type.", status: 400 },
	WEBHOOK_DELIVERY_NOT_FAILED: {
		message: "Only a failed webhook delivery can be retried.",
		status: 409,
	},
	WEBHOOK_REPLAY_TOO_LARGE: {
		message: "The webhook replay window is too large.",
		status: 409,
	},
	REFERRAL_PROGRAM_NOT_FOUND: { message: "Referral program was not found.", status: 404 },
	REFERRAL_CODE_NOT_FOUND: { message: "Referral code was not found.", status: 404 },
	FORBIDDEN: {
		message: "This connection is not authorized for that action.",
		status: 403,
		hint: "Check this connection's permissions and selected project and environment.",
	},
	UNAUTHORIZED: { message: "Authentication is required.", status: 401 },
	MCP_AUTHORIZATION_REVOKED: {
		message: "Reconnect Quotum to authorize access.",
		status: 401,
		hint: "Reconnect this client and approve access again.",
	},
	MCP_WRITES_DISABLED: {
		message: "MCP writes are disabled.",
		status: 403,
		hint: "Read tools still work; ask an administrator to enable MCP writes for changes.",
	},
	MCP_REQUEST_BLOCKED: {
		message: "The requested operation is not allowed by this connection.",
		status: 403,
	},
	RATE_LIMITED: {
		message: "Too many requests. Try again later.",
		status: 429,
		hint: "Do not retry before rateLimitResetAt.",
	},
	BILLING_ADMIN_NOT_CONFIGURED: {
		message: "Billing reads are not configured.",
		status: 501,
	},
	NOT_CONFIGURED: { message: "This read is not configured.", status: 503 },
	BILLING_PROVIDER_NOT_CONFIGURED: {
		message: "The provider is not configured for this environment.",
		status: 503,
	},
	BILLING_PROVIDER_UNAVAILABLE: { message: "The provider is unavailable.", status: 503 },
	BILLING_CONFIGURATION_UNAVAILABLE: {
		message: "Billing configuration is unavailable.",
		status: 503,
	},
	BILLING_UNAVAILABLE: { message: "Billing is unavailable.", status: 503 },
	STRIPE_NOT_CONFIGURED: {
		message: "Stripe is not configured for this environment.",
		status: 503,
		hint: "This project instance has no Stripe connection, so there is no purchasable catalog to read.",
	},
	USAGE_NOT_CONFIGURED: { message: "Usage reads are not configured.", status: 503 },
	PROVIDER_CAPABILITY_NOT_CONFIGURED: {
		message: "The provider is not configured for this read.",
		status: 409,
	},
	PROVIDER_CAPABILITY_UNSUPPORTED: {
		message: "The provider does not support this read.",
		status: 400,
	},
	PROVIDER_ACTION_REQUIRED: {
		message: "Provider action is required before this read.",
		status: 409,
	},
	ACTION_REJECTED: {
		message: "The change is not allowed.",
		status: 400,
		hint: "Call get_mcp_capabilities for the target environment to see allowed actions.",
	},
	IDEMPOTENCY_CONFLICT: {
		message: "Use a new request key when a proposal changes.",
		status: 409,
		hint: "Keep the same requestKey only for an identical retry, or choose a new requestKey.",
	},
	OPERATION_IN_PROGRESS: {
		message: "A preparation is already in progress for this request key.",
		status: 409,
		hint: "Retry with the same requestKey after the in-progress preparation finishes.",
	},
	MCP_PROPOSAL_TOO_LARGE: {
		message: "The complete proposal snapshot exceeds its size limit.",
		status: 413,
		hint: "Reduce the proposal or split the work into smaller proposals.",
	},
	MCP_QUOTA_EXCEEDED: {
		message: "The organization has reached its proposal quota.",
		status: 429,
		hint: "Cancel pending proposals or wait for review, expiry or the daily reset.",
	},
	BILLING_CHANGE_PREVIEW_FAILED: {
		message: "The billing preview was rejected.",
		status: 400,
		hint: "Inspect the target state with a read tool before preparing the change again.",
	},
	RESULT_TOO_LARGE: {
		message: "The result is too large to return. Lower `limit` or narrow the filters.",
		status: 400,
		hint: "Inspect fewer records or use a narrower read.",
	},
	CONTRACT_UNAVAILABLE: { message: "The contract document is unavailable.", status: 503 },
});

export function isKnownRemoteErrorCode(code: string): boolean {
	return Object.hasOwn(safeRemoteErrors, code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeRateLimitResetAt(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 64) return undefined;
	return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
		? value
		: undefined;
}

/** The safe model-facing view of an upstream or thrown error body. */
export function sanitizeRemoteToolError(error: unknown): ToolErrorBody {
	const record = isRecord(error) ? error : null;
	const code = record !== null && typeof record.code === "string" ? record.code : "";
	const definition = Object.hasOwn(safeRemoteErrors, code) ? safeRemoteErrors[code] : undefined;
	if (!definition) {
		return {
			code: "BILLING_API_UNAVAILABLE",
			message: "The billing API could not be reached or returned an unreadable response.",
		};
	}
	const status =
		record !== null &&
		typeof record.status === "number" &&
		Number.isInteger(record.status) &&
		record.status >= 400 &&
		record.status <= 599
			? record.status
			: definition.status;
	const rateLimitResetAt =
		record !== null ? safeRateLimitResetAt(record.rateLimitResetAt) : undefined;
	return {
		code,
		...(status === undefined ? {} : { status }),
		message: definition.message,
		...(rateLimitResetAt === undefined ? {} : { rateLimitResetAt }),
		...(definition.hint === undefined ? {} : { hint: definition.hint }),
	};
}

function isErrorBodyLike(value: unknown): value is Record<string, unknown> {
	if (!isRecord(value) || typeof value.code !== "string" || typeof value.message !== "string")
		return false;
	return (
		"status" in value ||
		"hint" in value ||
		"details" in value ||
		"rateLimitResetAt" in value ||
		value.code === "BILLING_API_UNAVAILABLE"
	);
}

function sanitizeNestedErrorBodies(value: unknown, seen = new WeakSet<object>()): unknown {
	if (Array.isArray(value)) {
		if (seen.has(value)) return null;
		seen.add(value);
		return value.map((item) => sanitizeNestedErrorBodies(item, seen));
	}
	if (!isRecord(value)) return value;
	if (seen.has(value)) return null;
	seen.add(value);
	const output: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		if (key === "error" && isErrorBodyLike(item)) {
			output[key] = sanitizeRemoteToolError(item);
			continue;
		}
		output[key] = sanitizeNestedErrorBodies(item, seen);
	}
	return output;
}

/**
 * Model-facing result filter for remote tools: enforces the email/metadata opt-in, removes
 * disclosure/secret fields and unsafe URLs, and replaces arbitrary nested error bodies with the
 * whitelisted error shape.
 */
export function sanitizeRemoteToolResult(
	result: ToolResult,
	options: McpResultRedactionOptions = {},
): ToolResult {
	let overflow = false;
	const content = result.content.map((part) => {
		if (part.type !== "text") return part;
		let parsed: unknown;
		try {
			parsed = JSON.parse(part.text);
		} catch {
			return part;
		}
		let sanitized: unknown;
		if (result.isError) {
			const error = isRecord(parsed) && "error" in parsed ? parsed.error : parsed;
			sanitized = { error: sanitizeRemoteToolError(error) };
		} else {
			sanitized = sanitizeNestedErrorBodies(sanitizeMcpResultValue(parsed, options));
		}
		const text = JSON.stringify(sanitized);
		if (Buffer.byteLength(text, "utf8") > maxResultBytes) {
			overflow = true;
			return part;
		}
		return { ...part, text };
	});
	if (overflow) {
		return errorResult({
			code: "RESULT_TOO_LARGE",
			message: "The result is too large to return. Lower `limit` or narrow the filters.",
		});
	}
	return { ...result, content };
}

/**
 * Remote diagnostic callbacks receive only a fixed line, never an upstream error message or
 * object that could contain provider or credential material.
 */
export function safeRemoteLog(log: DiagnosticLog): DiagnosticLog {
	return (line) => {
		if (line.startsWith("tool failure:")) log("tool failure");
		else if (line.startsWith("contract unavailable:")) log("contract unavailable");
		else log("tool diagnostic");
	};
}
