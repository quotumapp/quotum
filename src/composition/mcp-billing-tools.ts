import { BillingError } from "../billing/errors";
import type { McpChangeTools } from "../mcp/change-tools";
import { billingChangeIdInputSchema, billingConfigurationInputSchema } from "../mcp/change-tools";
import { sanitizeMcpResultValue, sanitizeRemoteToolError } from "../mcp/results";
import { type McpTarget, mcpTargetSchema } from "../mcp/target";
import type { BillingChangeInput } from "../platform/application/billing-changes";
import type { McpPermission } from "../platform/mcp/permissions";
import { MerchantError } from "../platform/security";
import { BillingApiError } from "../sdk/index";
import { billingChangeActions } from "./billing-change-actions";
import {
	billingActionPermission,
	parsePreparedBillingChange,
	prepareBillingChangeSchemaFor,
	prepareBillingChangeValidationSchema,
} from "./mcp-action-policy";

export interface BillingMcpChangeService {
	capabilities(authorizationId: string, target: McpTarget): Promise<unknown>;
	inspect(
		authorizationId: string,
		target: McpTarget,
		input: { resource: string; parameters: string[]; query: Record<string, string> },
	): Promise<unknown>;
	prepare(
		authorizationId: string,
		target: McpTarget,
		input: BillingChangeInput & {
			requestKey: string;
			reason: string;
			replacesChangeId?: string;
		},
	): Promise<unknown>;
	get(authorizationId: string, id: string): Promise<unknown>;
	list(authorizationId: string): Promise<unknown>;
	cancel(authorizationId: string, id: string): Promise<unknown>;
}

export interface BillingMcpChangeToolsOptions {
	readonly authorizationId: string;
	readonly changes: BillingMcpChangeService;
	/** Effective permissions for this request, already capped by token, grant, role and deployment. */
	readonly effectivePermissions: readonly McpPermission[];
}

const safeMessages: Readonly<Record<string, string>> = Object.freeze({
	MCP_AUTHORIZATION_REVOKED: "Reconnect Quotum to authorize access.",
	FORBIDDEN: "This connection is not authorized for that action.",
	MCP_WRITES_DISABLED: "MCP writes are disabled.",
	CONTEXT_UNAVAILABLE: "The selected environment is unavailable.",
	NOT_FOUND: "The requested item was not found.",
	INVALID_REQUEST: "The request is invalid.",
	ACTION_REJECTED: "The change is not allowed.",
	IDEMPOTENCY_CONFLICT: "Use a new request key when a proposal changes.",
	OPERATION_IN_PROGRESS: "A preparation is already in progress for this request key.",
	MCP_PROPOSAL_TOO_LARGE: "The complete proposal snapshot exceeds its size limit.",
	MCP_QUOTA_EXCEEDED: "The organization has reached its proposal quota.",
	UNAUTHORIZED: "Reconnect Quotum to authorize access.",
	RATE_LIMITED: "Too many requests. Try again later.",
	BILLING_CHANGE_PREVIEW_FAILED: "The billing preview was rejected.",
	BILLING_CONFIGURATION_UNAVAILABLE: "Billing configuration is unavailable.",
});

function safeStatus(status: number): number {
	return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 503;
}

function safeError(error: unknown): BillingApiError {
	if (error instanceof BillingApiError && error.code !== "HTTP_ERROR") {
		const message = safeMessages[error.code];
		return message === undefined
			? new BillingApiError(
					"The billing API could not be reached or returned an unreadable response.",
					"BILLING_API_UNAVAILABLE",
					503,
				)
			: new BillingApiError(message, error.code, safeStatus(error.status));
	}
	if (error instanceof MerchantError || error instanceof BillingError) {
		const message = safeMessages[error.code];
		return message === undefined
			? new BillingApiError(
					"The billing API could not be reached or returned an unreadable response.",
					"BILLING_API_UNAVAILABLE",
					503,
				)
			: new BillingApiError(message, error.code, safeStatus(error.status));
	}
	return new BillingApiError(
		"The billing API could not be reached or returned an unreadable response.",
		"BILLING_API_UNAVAILABLE",
		503,
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function sanitizeUntrustedText(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const sanitized = sanitizeMcpResultValue(value);
	return typeof sanitized === "string" ? sanitized : undefined;
}

function sanitizeUntrustedTextArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const result: string[] = [];
	for (const item of value) {
		const sanitized = sanitizeUntrustedText(item);
		if (sanitized !== undefined) result.push(sanitized);
	}
	return result;
}

function isNestedErrorBody(value: unknown): value is Record<string, unknown> {
	return isRecord(value) && typeof value.code === "string" && typeof value.message === "string";
}

function sanitizeNestedErrors(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sanitizeNestedErrors);
	if (!isRecord(value)) return value;
	const output: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		output[key] =
			key === "error" && isNestedErrorBody(item)
				? sanitizeRemoteToolError(item)
				: sanitizeNestedErrors(item);
	}
	return output;
}

function sanitizeUntrustedValue(value: unknown): unknown {
	return sanitizeNestedErrors(sanitizeMcpResultValue(value));
}

const CHANGE_VIEW_KEYS = [
	"id",
	"action",
	"parameters",
	"reason",
	"scope",
	"requestHash",
	"status",
	"lifecycle",
	"lifecycleStatus",
	"permission",
	"requiredPermission",
	"requiredCapability",
	"summary",
	"nextSteps",
	"before",
	"after",
	"result",
	"receipt",
	"expiresAt",
	"createdAt",
	"approvalUrl",
	"stepUp",
	"pickupRequired",
	"directEligible",
] as const;

function sanitizeScope(value: unknown): unknown {
	if (!isRecord(value)) return value;
	const scope: Record<string, unknown> = {};
	for (const key of [
		"kind",
		"organizationSlug",
		"organizationId",
		"projectKey",
		"projectId",
		"environment",
	]) {
		if (typeof value[key] === "string") scope[key] = value[key];
	}
	return scope;
}

function safeApprovalUrl(value: unknown, id: string | undefined): string | undefined {
	if (
		typeof value !== "string" ||
		id === undefined ||
		value.length === 0 ||
		value.length > 2048 ||
		value !== value.trim() ||
		value.includes("?") ||
		value.includes("#")
	)
		return undefined;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
	if (url.username !== "" || url.password !== "") return undefined;
	if (url.pathname !== `/mcp/changes/${id}`) return undefined;
	return value;
}

function sanitizeStepUp(value: unknown, id: string | undefined): unknown {
	if (value === null) return null;
	if (!isRecord(value) || id === undefined) return undefined;
	if (typeof value.action !== "string" || value.action.length === 0) return undefined;
	if (typeof value.target !== "string") return undefined;
	const prefix = `POST /api/platform/mcp/changes/${id}/approve `;
	if (!value.target.startsWith(prefix)) return undefined;
	if (!/^[0-9a-f]{64}$/iu.test(value.target.slice(prefix.length))) return undefined;
	return { action: value.action, target: value.target };
}

function sanitizeChangeResult(value: unknown): unknown {
	if (!isRecord(value)) return sanitizeUntrustedValue(value);
	if (!("body" in value)) return sanitizeUntrustedValue(value);
	const { body, ...outer } = value;
	const sanitizedOuter = sanitizeUntrustedValue(outer);
	return {
		...((isRecord(sanitizedOuter) ? sanitizedOuter : {}) as Record<string, unknown>),
		body: sanitizeUntrustedValue(body),
	};
}

/**
 * Sanitizes a proposal view with an explicit allowlist while preserving trusted outer fields
 * such as approvalUrl, requestHash, id, step-up target, scope and safe status metadata.
 * Untrusted user text and raw nested domain values are routed through the shared sanitizer.
 */
export function sanitizeChangeView(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => sanitizeChangeView(item));
	if (!isRecord(value)) return value;
	const id = sanitizeString(value.id);
	const sanitized: Record<string, unknown> = {};
	for (const key of CHANGE_VIEW_KEYS) {
		if (!Object.hasOwn(value, key)) continue;
		const item = value[key];
		switch (key) {
			case "id":
			case "action":
			case "requestHash":
			case "status":
			case "expiresAt":
			case "createdAt": {
				const text = sanitizeString(item);
				if (text !== undefined) sanitized[key] = text;
				break;
			}
			case "reason":
			case "summary": {
				const text = sanitizeUntrustedText(item);
				if (text !== undefined) sanitized[key] = text;
				break;
			}
			case "approvalUrl": {
				const url = safeApprovalUrl(item, id);
				if (url !== undefined) sanitized[key] = url;
				break;
			}
			case "parameters":
			case "nextSteps": {
				const values = sanitizeUntrustedTextArray(item);
				if (values !== undefined) sanitized[key] = values;
				break;
			}
			case "scope":
				sanitized[key] = sanitizeScope(item);
				break;
			case "stepUp": {
				const stepUp = sanitizeStepUp(item, id);
				if (stepUp !== undefined) sanitized[key] = stepUp;
				break;
			}
			case "pickupRequired":
			case "directEligible":
				if (typeof item === "boolean") sanitized[key] = item;
				break;
			case "before":
			case "after":
				sanitized[key] = sanitizeUntrustedValue(item);
				break;
			case "result":
				sanitized[key] = sanitizeChangeResult(item);
				break;
			case "receipt":
			case "lifecycle":
			case "lifecycleStatus":
			case "permission":
			case "requiredPermission":
			case "requiredCapability":
				sanitized[key] = sanitizeUntrustedValue(item);
				break;
		}
	}
	return sanitized;
}

/**
 * Redacts a configuration read envelope's raw domain data while keeping trusted transport fields.
 * A plain domain value is redacted directly.
 */
export function sanitizeBillingConfigurationResult(value: unknown): unknown {
	if (isRecord(value) && typeof value.success === "boolean") {
		if (value.success === true && "data" in value) {
			const sanitized: Record<string, unknown> = {
				success: true,
				data: sanitizeUntrustedValue(value.data),
			};
			if (isRecord(value.pagination)) {
				const nextCursor = value.pagination.nextCursor;
				if (nextCursor === null || typeof nextCursor === "string")
					sanitized.pagination = { nextCursor };
			}
			return sanitized;
		}
		if (value.success === false && "error" in value) {
			return { success: false, error: sanitizeRemoteToolError(value.error) };
		}
	}
	return sanitizeUntrustedValue(value);
}

function transformCapabilities(
	raw: unknown,
	permissions: readonly McpPermission[],
	environment: McpTarget["environment"],
): unknown {
	if (!Array.isArray(raw)) return [];
	const held = new Set<McpPermission>(permissions);
	const descriptors = new Map<string, (typeof billingChangeActions)[number]>(
		billingChangeActions.map((action) => [action.action, action]),
	);
	return raw.flatMap((item) => {
		if (!isRecord(item) || typeof item.action !== "string") return [];
		const descriptor = descriptors.get(item.action);
		if (!descriptor) return [];
		let permission: ReturnType<typeof billingActionPermission>;
		try {
			permission = billingActionPermission(descriptor, environment);
		} catch {
			return [];
		}
		return [
			{
				action: descriptor.action,
				capability: permission,
				stepUpAction: descriptor.stepUpAction,
				alwaysSensitive: descriptor.alwaysSensitive,
				available: item.available === true && held.has(permission),
				approvalRequired: item.approvalRequired === null ? null : true,
			},
		];
	});
}

function isLegacyBillingChange(value: unknown, permissions: readonly McpPermission[]): boolean {
	if (!isRecord(value) || typeof value.action !== "string") return false;
	const descriptor = billingChangeActions.find((action) => action.action === value.action);
	if (!descriptor) return false;
	const scope = value.scope;
	if (!isRecord(scope)) return false;
	const environment = scope.environment;
	if (environment !== "sandbox" && environment !== "production") return false;
	let permission: ReturnType<typeof billingActionPermission>;
	try {
		permission = billingActionPermission(descriptor, environment);
	} catch {
		return false;
	}
	return permissions.includes(permission);
}

/**
 * Builds the permission-filtered remote billing change tools for one authenticated request.
 * Returns undefined when no billing action is allowed, hiding the whole proposal tool family.
 */
export function createBillingMcpChangeTools(
	options: BillingMcpChangeToolsOptions,
): McpChangeTools | undefined {
	const { authorizationId, changes, effectivePermissions } = options;
	const schema = prepareBillingChangeSchemaFor(effectivePermissions);
	if (!schema) return undefined;
	const validationSchema = prepareBillingChangeValidationSchema();
	const canInspect = effectivePermissions.includes("operations.write");

	const fail = (code: string, status: number): BillingApiError =>
		new BillingApiError(safeMessages[code] ?? "The request is invalid.", code, status);

	const run = async <T>(work: () => Promise<T>): Promise<T> => {
		try {
			return await work();
		} catch (error) {
			throw safeError(error);
		}
	};

	const readLegacyChange = async (id: string): Promise<unknown> => {
		const view = await changes.get(authorizationId, id);
		if (!isLegacyBillingChange(view, effectivePermissions)) throw fail("NOT_FOUND", 404);
		return view;
	};

	return {
		schema,
		validateSchema: validationSchema,
		configuration: canInspect,
		async capabilities(rawTarget) {
			return run(async () => {
				const target = mcpTargetSchema.safeParse(rawTarget);
				if (!target.success) throw fail("INVALID_REQUEST", 400);
				const raw = await changes.capabilities(authorizationId, target.data);
				return transformCapabilities(raw, effectivePermissions, target.data.environment);
			});
		},
		async inspect(rawInput) {
			return run(async () => {
				const parsed = billingConfigurationInputSchema.safeParse(rawInput);
				if (!parsed.success) throw fail("INVALID_REQUEST", 400);
				if (!canInspect) throw fail("FORBIDDEN", 403);
				const target: McpTarget = {
					projectKey: parsed.data.projectKey,
					environment: parsed.data.environment,
				};
				const result = await changes.inspect(authorizationId, target, {
					resource: parsed.data.resource,
					parameters: parsed.data.parameters,
					query: parsed.data.query,
				});
				return sanitizeBillingConfigurationResult(result);
			});
		},
		async prepare(rawInput) {
			return run(async () => {
				const input = parsePreparedBillingChange(schema, rawInput);
				if (!input) {
					// A structurally valid request whose action is outside the selected set is a
					// permission denial, not a malformed input.
					if (parsePreparedBillingChange(validationSchema, rawInput)) throw fail("FORBIDDEN", 403);
					throw fail("INVALID_REQUEST", 400);
				}
				const descriptor = billingChangeActions.find(
					(action) => action.action === input.change.action,
				);
				if (!descriptor) throw fail("FORBIDDEN", 403);
				const target: McpTarget = {
					projectKey: input.projectKey,
					environment: input.environment,
				};
				const permission = billingActionPermission(descriptor, input.environment);
				if (!effectivePermissions.includes(permission)) throw fail("FORBIDDEN", 403);
				if (input.replacesChangeId !== undefined) await readLegacyChange(input.replacesChangeId);
				const result = await changes.prepare(authorizationId, target, {
					action: descriptor.action,
					parameters: input.change.parameters,
					body: input.change.body,
					requestKey: input.requestKey,
					reason: input.reason,
					...(input.replacesChangeId === undefined
						? {}
						: { replacesChangeId: input.replacesChangeId }),
				});
				return sanitizeChangeView(result);
			});
		},
		async get(rawId) {
			return run(async () => {
				const parsed = billingChangeIdInputSchema.safeParse({ id: rawId });
				if (!parsed.success) throw fail("INVALID_REQUEST", 400);
				return sanitizeChangeView(await readLegacyChange(parsed.data.id));
			});
		},
		async list() {
			return run(async () => {
				const result = await changes.list(authorizationId);
				if (!Array.isArray(result))
					return isLegacyBillingChange(result, effectivePermissions)
						? sanitizeChangeView(result)
						: [];
				return result
					.filter((item) => isLegacyBillingChange(item, effectivePermissions))
					.map(sanitizeChangeView);
			});
		},
		async cancel(rawId) {
			return run(async () => {
				const parsed = billingChangeIdInputSchema.safeParse({ id: rawId });
				if (!parsed.success) throw fail("INVALID_REQUEST", 400);
				await readLegacyChange(parsed.data.id);
				return sanitizeChangeView(await changes.cancel(authorizationId, parsed.data.id));
			});
		},
	};
}
