import { BillingError } from "../billing/errors";
import {
	type MerchantMcpReadCommand,
	type MerchantMcpReadDescriptor,
	type MerchantMcpReads,
	MerchantReadInputError,
	type MerchantReadToolName,
	maxMerchantReadCursorLength,
	merchantMcpReadDescriptors,
} from "../mcp/merchant-reads";
import { redactMcpResult } from "../mcp/redaction";
import type { McpTarget } from "../mcp/target";
import {
	type MerchantBillingCommand,
	type MerchantBillingOperation,
	type MerchantBillingPort,
	merchantBillingOperations,
} from "../platform/application/billing-port";
import { MerchantError } from "../platform/security";
import { BillingApiError } from "../sdk/client";
import { storableDateTimeSchema } from "../shared/input-bounds";

export {
	type MerchantMcpReadCommand,
	type MerchantMcpReadDescriptor,
	type MerchantMcpReadInventoryEntry,
	type MerchantMcpReads,
	type MerchantReadOperation,
	type MerchantReadToolName,
	merchantMcpReadDescriptors,
	merchantMcpReadInventory,
} from "../mcp/merchant-reads";

export interface MerchantMcpReadTargetAccess {
	projectInstanceId: string;
	actor: string;
}

export type MerchantMcpReadTargetResolver = (
	target: McpTarget,
) => Promise<MerchantMcpReadTargetAccess>;

interface SafeReadError {
	status: number;
	message: string;
}

const safeReadErrors: Readonly<Record<string, SafeReadError>> = Object.freeze({
	INVALID_REQUEST: { status: 400, message: "The request is invalid." },
	CONTEXT_UNAVAILABLE: { status: 404, message: "The selected environment is unavailable." },
	NOT_FOUND: { status: 404, message: "The requested resource was not found." },
	BILLING_ACCOUNT_NOT_FOUND: { status: 404, message: "Billing account was not found." },
	SUBSCRIPTION_SCHEDULE_NOT_FOUND: { status: 404, message: "Schedule was not found." },
	SCHEDULE_OPERATION_NOT_FOUND: { status: 404, message: "Schedule operation was not found." },
	INVOICE_NOT_FOUND: { status: 404, message: "Invoice was not found." },
	PURCHASE_NOT_FOUND: { status: 404, message: "Purchase was not found." },
	USAGE_EVENT_NOT_FOUND: { status: 404, message: "Usage event was not found." },
	OPERATION_NOT_FOUND: { status: 404, message: "Usage operation was not found." },
	OPERATION_RESULT_EXPIRED: {
		status: 404,
		message: "The operation result is no longer available.",
	},
	WEBHOOK_ENDPOINT_NOT_FOUND: { status: 404, message: "Webhook endpoint was not found." },
	WEBHOOK_DELIVERY_NOT_FOUND: { status: 404, message: "Webhook delivery was not found." },
	WEBHOOK_ENDPOINT_DISABLED: { status: 409, message: "Webhook endpoint is disabled." },
	WEBHOOK_EVENT_TYPE_UNKNOWN: { status: 400, message: "Unknown webhook event type." },
	WEBHOOK_DELIVERY_NOT_FAILED: {
		status: 409,
		message: "Only a failed webhook delivery can be retried.",
	},
	WEBHOOK_REPLAY_TOO_LARGE: { status: 409, message: "The webhook replay window is too large." },
	REFERRAL_PROGRAM_NOT_FOUND: { status: 404, message: "Referral program was not found." },
	REFERRAL_CODE_NOT_FOUND: { status: 404, message: "Referral code was not found." },
	FORBIDDEN: { status: 403, message: "This connection is not authorized for that action." },
	UNAUTHORIZED: { status: 401, message: "Authentication is required." },
	MCP_AUTHORIZATION_REVOKED: {
		status: 401,
		message: "Reconnect Quotum to authorize access.",
	},
	RATE_LIMITED: { status: 429, message: "Too many requests. Try again later." },
	BILLING_ADMIN_NOT_CONFIGURED: { status: 501, message: "Billing reads are not configured." },
	NOT_CONFIGURED: { status: 503, message: "This read is not configured." },
	BILLING_PROVIDER_NOT_CONFIGURED: {
		status: 503,
		message: "The provider is not configured for this environment.",
	},
	BILLING_PROVIDER_UNAVAILABLE: { status: 503, message: "The provider is unavailable." },
	BILLING_CONFIGURATION_UNAVAILABLE: {
		status: 503,
		message: "Billing configuration is unavailable.",
	},
	BILLING_UNAVAILABLE: { status: 503, message: "Billing is unavailable." },
	STRIPE_NOT_CONFIGURED: {
		status: 503,
		message: "Stripe is not configured for this environment.",
	},
	USAGE_NOT_CONFIGURED: { status: 503, message: "Usage reads are not configured." },
	PROVIDER_CAPABILITY_NOT_CONFIGURED: {
		status: 409,
		message: "The provider is not configured for this read.",
	},
	PROVIDER_CAPABILITY_UNSUPPORTED: {
		status: 400,
		message: "The provider does not support this read.",
	},
	PROVIDER_ACTION_REQUIRED: {
		status: 409,
		message: "Provider action is required before this read.",
	},
});

const allowedGetOperations = new Map<string, MerchantBillingOperation>();
for (const [method, , operation] of merchantBillingOperations) {
	if (method === "GET") allowedGetOperations.set(operation, operation);
}
for (const descriptor of merchantMcpReadDescriptors) {
	if (!allowedGetOperations.has(descriptor.operation)) {
		throw new Error(
			`Merchant MCP read ${descriptor.tool} is not an allowlisted GET billing operation`,
		);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function genericUnavailable(): BillingApiError {
	return new BillingApiError("Billing request failed", "HTTP_ERROR", 503);
}

function safeError(code: unknown): BillingApiError {
	if (typeof code === "string" && Object.hasOwn(safeReadErrors, code)) {
		const safe = safeReadErrors[code];
		return new BillingApiError(safe.message, code, safe.status);
	}
	return genericUnavailable();
}

function errorCode(error: unknown): unknown {
	if (error instanceof MerchantReadInputError) return "INVALID_REQUEST";
	if (
		error instanceof BillingApiError ||
		error instanceof BillingError ||
		error instanceof MerchantError
	) {
		return error.code;
	}
	return undefined;
}

function sanitizeError(error: unknown): BillingApiError {
	return safeError(errorCode(error));
}

function portError(body: Record<string, unknown> | null): BillingApiError {
	const error = body !== null && isRecord(body.error) ? body.error : null;
	return safeError(error?.code);
}

function validateTargetAccess(value: unknown): MerchantMcpReadTargetAccess {
	if (
		!isRecord(value) ||
		typeof value.projectInstanceId !== "string" ||
		value.projectInstanceId.length === 0 ||
		typeof value.actor !== "string" ||
		value.actor.length === 0
	) {
		throw safeError("CONTEXT_UNAVAILABLE");
	}
	return { projectInstanceId: value.projectInstanceId, actor: value.actor };
}

function seriesMeta(
	meta: unknown,
	fields: readonly string[],
): Record<string, string | null> | undefined {
	if (!isRecord(meta)) return undefined;
	const dateTime = storableDateTimeSchema();
	const safe: Record<string, string | null> = {};
	for (const field of fields) {
		const value = meta[field];
		if (
			field === "nextCursor" &&
			(value === null || (typeof value === "string" && /^[a-zA-Z0-9_-]{1,4096}$/.test(value)))
		)
			safe[field] = value;
		if (typeof value !== "string") continue;
		if (field === "from" || field === "to" || field === "retainedFrom") {
			const parsed = dateTime.safeParse(value);
			if (parsed.success) safe[field] = parsed.data;
		} else if (field === "interval") {
			if (value === "hour" || value === "day" || value === "week" || value === "month")
				safe[field] = value;
		}
	}
	return Object.keys(safe).length === 0 ? undefined : safe;
}

function responseData(
	body: Record<string, unknown>,
	descriptor: MerchantMcpReadDescriptor,
	command: MerchantMcpReadCommand,
): unknown {
	const data = redactMcpResult(body.data, {
		includeEmail: command.includeEmail,
		includeMetadata: command.includeMetadata,
	});
	if (descriptor.resultMetaFields.length > 0) {
		const meta = seriesMeta(body.meta, descriptor.resultMetaFields);
		if (meta !== undefined) return { data, meta };
	}
	return data;
}

function decodeResponse(
	response: { status: number; body: unknown },
	descriptor: MerchantMcpReadDescriptor,
	command: MerchantMcpReadCommand,
): unknown {
	const body = isRecord(response.body) ? response.body : null;
	if (response.status < 200 || response.status >= 300 || body === null || body.success === false) {
		throw portError(body);
	}
	if (body.success !== true || !("data" in body)) {
		throw genericUnavailable();
	}
	const data = responseData(body, descriptor, command);
	if (!descriptor.paged) return data;
	const pagination = isRecord(body.pagination) ? body.pagination : null;
	const nextCursor = pagination?.nextCursor;
	if (
		pagination === null ||
		!("nextCursor" in pagination) ||
		!(
			nextCursor === null ||
			(typeof nextCursor === "string" &&
				nextCursor.length > 0 &&
				nextCursor.length <= maxMerchantReadCursorLength)
		)
	) {
		throw genericUnavailable();
	}
	return { data, nextCursor };
}

/**
 * Builds the fixed remote merchant read executor. Every tool maps to one allowlisted GET
 * operation, resolves its explicit target on every call and returns only redacted data.
 */
export function createMerchantMcpReads(
	port: MerchantBillingPort,
	resolveTarget: MerchantMcpReadTargetResolver,
): MerchantMcpReads {
	const descriptors = new Map<MerchantReadToolName, MerchantMcpReadDescriptor>(
		merchantMcpReadDescriptors.map((descriptor) => [descriptor.tool, descriptor]),
	);

	return {
		async read(tool, rawInput) {
			try {
				const descriptor = descriptors.get(tool);
				if (descriptor === undefined) throw safeError("INVALID_REQUEST");
				const operation = allowedGetOperations.get(descriptor.operation);
				if (operation === undefined) throw safeError("INVALID_REQUEST");
				const parsed = descriptor.parse(rawInput);
				const access = validateTargetAccess(await resolveTarget(parsed.target));
				const command: MerchantBillingCommand = {
					operation,
					parameters: [...parsed.command.parameters],
					projectInstanceId: access.projectInstanceId,
					actor: access.actor,
					query: { ...parsed.command.query },
					body: undefined,
					idempotencyKey: null,
				};
				return decodeResponse(await port.dispatch(command), descriptor, parsed.command);
			} catch (error) {
				throw sanitizeError(error);
			}
		},
	};
}
