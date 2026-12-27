import { z } from "zod";
import { BillingError } from "../billing/errors";
import { McpWorkflowToolError } from "../mcp/workflow-tools";
import type { MerchantEnvironment } from "../platform/contracts";
import { MerchantError } from "../platform/security";
import { BillingApiError } from "../sdk/index";
import { sanitizeChangeView } from "./mcp-billing-tools";

interface SafeErrorDefinition {
	readonly status: number;
	readonly message: string;
	readonly hint?: string;
	readonly retryable?: boolean;
	readonly reconnect?: boolean;
	readonly approvalRequired?: boolean;
}

const safeErrorDefinitions: Readonly<Record<string, SafeErrorDefinition>> = Object.freeze({
	INVALID_REQUEST: {
		status: 400,
		message: "The request is invalid.",
		hint: "Check the tool input schema and send an allowed action with its explicit target.",
	},
	FORBIDDEN: {
		status: 403,
		message: "This connection is not authorized for that action.",
		hint: "Use list_quotum_actions to review actions available to this grant.",
	},
	MCP_AUTHORIZATION_REVOKED: {
		status: 401,
		message: "Reconnect Quotum to authorize access.",
		hint: "Reconnect this client and approve access again.",
		reconnect: true,
	},
	UNAUTHORIZED: {
		status: 401,
		message: "Reconnect Quotum to authorize access.",
		hint: "Reconnect this client and approve access again.",
		reconnect: true,
	},
	MCP_WRITES_DISABLED: {
		status: 403,
		message: "MCP writes are disabled.",
		hint: "Reads remain available. Ask an administrator to enable MCP writes.",
	},
	CONTEXT_UNAVAILABLE: {
		status: 404,
		message: "The selected environment is unavailable.",
		hint: "Choose an active project and environment in this organization.",
	},
	NOT_FOUND: {
		status: 404,
		message: "The requested item was not found.",
		hint: "Use list_quotum_actions to review items available to this grant.",
	},
	ACTION_REJECTED: {
		status: 400,
		message: "The action is not allowed for this request.",
		hint: "Check the action target and review list_quotum_actions.",
	},
	ACTION_MISMATCH: {
		status: 409,
		message: "The proposal changed. Reload the change before retrying.",
		hint: "Read the change again and use its current requestHash.",
	},
	IDEMPOTENCY_CONFLICT: {
		status: 409,
		message: "Use a new request key when a proposal changes.",
		hint: "Keep the same requestKey for an identical retry and use a new requestKey for a changed request.",
	},
	OPERATION_IN_PROGRESS: {
		status: 409,
		message: "A preparation is already in progress for this request key.",
		hint: "Retry with the same requestKey after the in-progress preparation finishes.",
		retryable: true,
	},
	MCP_PROPOSAL_TOO_LARGE: {
		status: 413,
		message: "The complete proposal snapshot exceeds its size limit.",
		hint: "Reduce the proposal payload and retry.",
	},
	MCP_QUOTA_EXCEEDED: {
		status: 429,
		message: "The organization has reached its proposal quota.",
		hint: "Cancel pending proposals or wait for review, expiry, or the daily reset.",
	},
	BILLING_CHANGE_PREVIEW_FAILED: {
		status: 400,
		message: "The billing preview was rejected.",
		hint: "Inspect the target state with a read tool and prepare the change again.",
	},
	BILLING_CHANGE_STALE: {
		status: 409,
		message: "The reviewed state changed. Prepare a new proposal.",
		hint: "Read the target again and prepare a new proposal from the fresh state.",
	},
	MANAGEMENT_CHANGE_STALE: {
		status: 409,
		message: "The reviewed state changed. Prepare a new proposal.",
		hint: "Read the target again and prepare a new proposal from the fresh state.",
	},
	STEP_UP_REQUIRED: {
		status: 403,
		message: "Browser step-up approval is required for this change.",
		hint: "Complete approval and any required step-up in the Quotum browser console. MCP cannot supply approvals.",
		approvalRequired: true,
	},
	STEP_UP_EXPIRED: {
		status: 403,
		message: "The browser step-up approval expired.",
		hint: "Reconnect and complete approval again in the Quotum browser console.",
		approvalRequired: true,
	},
	STEP_UP_USED: {
		status: 403,
		message: "The browser step-up approval was already used.",
		hint: "Prepare a new proposal and complete approval in the Quotum browser console.",
		approvalRequired: true,
	},
	BILLING_CONFIGURATION_UNAVAILABLE: {
		status: 503,
		message: "Billing configuration is unavailable.",
		hint: "Try a narrower read or retry later.",
		retryable: true,
	},
	RATE_LIMITED: {
		status: 429,
		message: "Too many requests. Try again later.",
		hint: "Wait for the rate limit window before retrying.",
		retryable: true,
	},
	BILLING_API_UNAVAILABLE: {
		status: 503,
		message: "The billing API could not be reached or returned an unreadable response.",
		hint: "Try again later or inspect the target state with a read tool.",
		retryable: true,
	},
	RESULT_TOO_LARGE: {
		status: 400,
		message: "The result is too large to return. Request one action or change at a time.",
		hint: "Use list_quotum_actions or get_quotum_action for one action at a time.",
	},
	CONNECTION_NOT_FOUND: {
		status: 404,
		message: "The connection is unavailable.",
		hint: "Read connections and confirm the explicit target.",
	},
	CONNECTION_CHANGED: {
		status: 409,
		message: "The connection changed. Refresh the connection before retrying.",
		hint: "Read connections and use the current revision.",
	},
	CONNECTION_DRAFT_EXPIRED: {
		status: 409,
		message: "The connection draft expired. Create a fresh draft.",
		hint: "Continue the connection workflow in the browser.",
	},
	CONNECTION_VALIDATION_REQUIRED: {
		status: 409,
		message: "The connection must be validated again before commit.",
		hint: "Validate the exact connection version before committing.",
	},
	PROVIDER_EVENT_REQUIRED: {
		status: 409,
		message: "Provider event delivery must be verified before enabling this connection.",
		hint: "Complete provider verification in the browser.",
	},
	PROJECT_KEY_UNAVAILABLE: {
		status: 409,
		message: "The project key is already used in this organization.",
		hint: "Choose a different project key.",
	},
	PROJECT_LIMIT_REACHED: {
		status: 409,
		message: "The organization has reached its project limit.",
		hint: "Review existing projects or remove an unused project.",
	},
	ALREADY_MEMBER: {
		status: 409,
		message: "This person is already an organization member.",
		hint: "Update the existing membership.",
	},
	MEMBER_SUSPENDED: {
		status: 409,
		message: "This person is a suspended member.",
		hint: "Update the existing membership status.",
	},
	INVITATION_EXISTS: {
		status: 409,
		message: "An active invitation already exists.",
		hint: "Resend the existing invitation.",
	},
	INVITATION_NOT_FOUND: {
		status: 404,
		message: "The invitation was not found.",
		hint: "Read the team and confirm the invitationId.",
	},
	MEMBER_REMOVED: {
		status: 409,
		message: "This person was removed from the organization.",
		hint: "Invite the person again to restore access.",
	},
	OWNER_PROTECTED: {
		status: 403,
		message: "Owner membership changes require an ownership transfer.",
		hint: "Use the browser organization flow for ownership changes.",
	},
	SEAT_LIMIT: {
		status: 409,
		message: "The organization has reached its member limit.",
		hint: "Review the team and seat limit before activating another member.",
	},
	WEBHOOK_ENDPOINT_NOT_FOUND: {
		status: 404,
		message: "The webhook endpoint was not found.",
		hint: "Read endpoints and confirm the endpointId.",
	},
	WEBHOOK_ENDPOINT_LIMIT_REACHED: {
		status: 409,
		message: "The project has reached its webhook endpoint limit.",
		hint: "Remove an unused webhook endpoint.",
	},
	WEBHOOK_EVENT_TYPE_UNKNOWN: {
		status: 400,
		message: "An unknown webhook event type was requested.",
		hint: "Read the allowed webhook event types and retry.",
	},
	WEBHOOK_ENDPOINT_DISABLED: {
		status: 409,
		message: "The webhook endpoint is disabled.",
		hint: "Enable the endpoint before testing or sending deliveries.",
	},
	WEBHOOK_DELIVERY_NOT_FOUND: {
		status: 404,
		message: "The webhook delivery was not found.",
		hint: "Read deliveries and confirm the deliveryId.",
	},
	WEBHOOK_DELIVERY_NOT_FAILED: {
		status: 409,
		message: "Retry applies to failed webhook deliveries.",
		hint: "Read deliveries and choose a failed delivery.",
	},
	WEBHOOK_REPLAY_TOO_LARGE: {
		status: 409,
		message: "The webhook replay window is too large.",
		hint: "Narrow the replay time window or event types.",
	},
	IDEMPOTENCY_KEY_REQUIRED: {
		status: 400,
		message: "An idempotency key is required.",
		hint: "Retry with a valid requestKey.",
	},
});

export type SafeWorkflowErrorCode = keyof typeof safeErrorDefinitions;

const genericError: SafeErrorDefinition = {
	status: 503,
	message: "The billing API could not be reached or returned an unreadable response.",
	hint: "Try again later or inspect the target state with a read tool.",
	retryable: true,
};

export function workflowError(
	code: SafeWorkflowErrorCode,
	overrides: Partial<Omit<SafeErrorDefinition, "status" | "message">> = {},
): McpWorkflowToolError {
	const definition = safeErrorDefinitions[code] ?? genericError;
	return new McpWorkflowToolError({
		code,
		status: definition.status,
		message: definition.message,
		...(definition.hint === undefined && overrides.hint === undefined
			? {}
			: { hint: overrides.hint ?? definition.hint }),
		...(definition.retryable === undefined && overrides.retryable === undefined
			? {}
			: { retryable: overrides.retryable ?? definition.retryable }),
		...(definition.reconnect === undefined && overrides.reconnect === undefined
			? {}
			: { reconnect: overrides.reconnect ?? definition.reconnect }),
		...(definition.approvalRequired === undefined && overrides.approvalRequired === undefined
			? {}
			: { approvalRequired: overrides.approvalRequired ?? definition.approvalRequired }),
	});
}

function errorCode(error: unknown): string | null {
	if (
		error instanceof BillingApiError ||
		error instanceof BillingError ||
		error instanceof MerchantError
	)
		return error.code;
	return null;
}

export function normalizeWorkflowError(error: unknown): McpWorkflowToolError {
	if (error instanceof McpWorkflowToolError) return error;
	const code = errorCode(error);
	if (code !== null && Object.hasOwn(safeErrorDefinitions, code))
		return workflowError(code as SafeWorkflowErrorCode);
	return workflowError("BILLING_API_UNAVAILABLE");
}

export async function runWorkflow<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		throw normalizeWorkflowError(error);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const projectKeyPattern = /^[a-z0-9][a-z0-9_-]*$/u;
const requestHashPattern = /^[a-f0-9]{64}$/u;
const changeStatuses = new Set([
	"pending",
	"applying",
	"needs_review",
	"completed",
	"stale",
	"failed",
	"rejected",
	"cancelled",
	"expired",
]);
const uuidSchema = z.uuid();

export interface SanitizedChangeScope {
	readonly kind: "organization" | "merchant";
	readonly organizationSlug: string;
	readonly projectKey?: string;
	readonly environment?: MerchantEnvironment;
}

export interface SanitizedChangeView {
	readonly id: string;
	readonly action: string;
	readonly parameters: readonly string[];
	readonly reason: string;
	readonly scope: SanitizedChangeScope;
	readonly requestHash: string;
	readonly status: string;
	readonly expiresAt?: string;
	readonly createdAt?: string;
	readonly approvalUrl?: string;
	readonly stepUp: { readonly action: string; readonly target: string } | null;
	readonly before?: unknown;
	readonly after?: unknown;
	readonly result?: unknown;
	readonly directEligible?: boolean;
	readonly pickupRequired?: boolean;
}

const actionPattern = /^[a-z0-9][a-z0-9._-]{0,119}$/u;
const isoInstantPattern =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

function safeIsoInstant(value: unknown): string | undefined {
	return typeof value === "string" && value.length <= 64 && isoInstantPattern.test(value)
		? value
		: undefined;
}

function safeScope(value: unknown, organizationSlug: string): SanitizedChangeScope | null {
	if (!isRecord(value)) return null;
	if (typeof value.organizationSlug !== "string" || value.organizationSlug !== organizationSlug)
		return null;
	const kind = value.kind;
	if (kind !== undefined && kind !== "organization" && kind !== "merchant") return null;
	const projectKey = value.projectKey;
	const environment = value.environment;
	if (
		projectKey !== undefined &&
		(typeof projectKey !== "string" ||
			projectKey.length > 80 ||
			!projectKeyPattern.test(projectKey))
	)
		return null;
	if (environment !== undefined && environment !== "sandbox" && environment !== "production")
		return null;
	if (
		kind === "organization" ||
		(kind === undefined && projectKey === undefined && environment === undefined)
	) {
		if (projectKey !== undefined || environment !== undefined) return null;
		return { kind: "organization", organizationSlug };
	}
	if (projectKey === undefined || environment === undefined) return null;
	return { kind: "merchant", organizationSlug, projectKey, environment };
}

function safeStepUp(
	value: unknown,
	id: string,
): { readonly action: string; readonly target: string } | null {
	if (!isRecord(value)) return null;
	const action = value.action;
	const target = value.target;
	if (
		typeof action !== "string" ||
		action.length === 0 ||
		action.length > 120 ||
		!actionPattern.test(action) ||
		typeof target !== "string" ||
		target.length > 300
	)
		return null;
	const expectedPrefix = `POST /api/platform/mcp/changes/${id}/approve `;
	if (!target.startsWith(expectedPrefix)) return null;
	const digest = target.slice(expectedPrefix.length);
	if (!requestHashPattern.test(digest)) return null;
	return { action, target };
}

function safeChangeResult(value: unknown): unknown {
	if (!isRecord(value)) return value === null ? null : undefined;
	const result: Record<string, unknown> = {};
	if (
		typeof value.status === "number" &&
		Number.isInteger(value.status) &&
		value.status >= 100 &&
		value.status <= 599
	)
		result.status = value.status;
	if (Object.hasOwn(value, "body")) result.body = value.body;
	return Object.keys(result).length === 0 ? undefined : result;
}

/**
 * Rebuilds one change response from trusted structural fields and shared sanitizer output.
 * Preview snapshots, results, reason and parameters pass through sanitizeChangeView. Request
 * bodies, disclosures and unknown keys are dropped. A foreign organization, malformed scope,
 * hash, status or untrusted URL rejects the view.
 */
export function sanitizeWorkflowChangeView(
	raw: unknown,
	input: {
		readonly origin: string;
		readonly organizationSlug: string;
		readonly includeSnapshots?: boolean;
	},
): SanitizedChangeView | null {
	if (!isRecord(raw)) return null;
	try {
		const id = raw.id;
		const action = raw.action;
		const requestHash = raw.requestHash;
		const status = raw.status;
		if (typeof id !== "string" || !uuidSchema.safeParse(id).success) return null;
		if (typeof action !== "string" || !actionPattern.test(action)) return null;
		if (typeof requestHash !== "string" || !requestHashPattern.test(requestHash)) return null;
		if (typeof status !== "string" || !changeStatuses.has(status)) return null;
		const scope = safeScope(raw.scope, input.organizationSlug);
		if (scope === null) return null;
		if (typeof raw.reason !== "string" || raw.reason.length > 500) return null;
		if (
			!Array.isArray(raw.parameters) ||
			raw.parameters.length > 32 ||
			!raw.parameters.every((parameter) => typeof parameter === "string" && parameter.length <= 500)
		)
			return null;
		const sanitized = sanitizeChangeView(raw);
		if (!isRecord(sanitized)) return null;
		const reason = sanitized.reason;
		const parameters = sanitized.parameters;
		if (typeof reason !== "string" || reason.length > 500) return null;
		if (
			!Array.isArray(parameters) ||
			parameters.length > 32 ||
			!parameters.every((parameter) => typeof parameter === "string" && parameter.length <= 500)
		)
			return null;
		const trustedApprovalUrl = `${input.origin}/mcp/changes/${id}`;
		const expiresAt = safeIsoInstant(raw.expiresAt);
		const createdAt = safeIsoInstant(raw.createdAt);
		const directEligible = typeof raw.directEligible === "boolean" ? raw.directEligible : undefined;
		const includeSnapshots = input.includeSnapshots !== false;
		const result =
			!includeSnapshots || raw.result === undefined
				? undefined
				: safeChangeResult(sanitized.result);
		return {
			id,
			action,
			parameters: [...parameters],
			reason,
			scope,
			requestHash,
			status,
			...(expiresAt === undefined ? {} : { expiresAt }),
			...(createdAt === undefined ? {} : { createdAt }),
			...(raw.approvalUrl === trustedApprovalUrl ? { approvalUrl: trustedApprovalUrl } : {}),
			stepUp: safeStepUp(raw.stepUp, id),
			...(includeSnapshots && Object.hasOwn(sanitized, "before")
				? { before: sanitized.before }
				: {}),
			...(includeSnapshots && Object.hasOwn(sanitized, "after") ? { after: sanitized.after } : {}),
			...(result === undefined ? {} : { result }),
			...(directEligible === undefined ? {} : { directEligible }),
			...(raw.pickupRequired === true ? { pickupRequired: true } : {}),
		};
	} catch {
		return null;
	}
}
