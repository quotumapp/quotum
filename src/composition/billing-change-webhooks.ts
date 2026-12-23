import { z } from "zod";
import {
	webhookEndpointCreateBodySchema,
	webhookEndpointUpdateBodySchema,
	webhookReplayBodySchema,
	webhookSecretRotationBodySchema,
} from "../app/webhook-endpoint-routes";
import { BillingError, InvalidRequestError } from "../billing/errors";
import type { BillingRepository } from "../db/repository";
import {
	normalizeWebhookDescription,
	normalizeWebhookEventTypes,
	normalizeWebhookUrl,
	webhookEndpointLimit,
	webhookError,
	webhookReplayMaxEvents,
} from "../events/endpoints";
import type {
	BillingChangeContext,
	BillingChangeDescriptor,
	BillingChangeDisclosure,
	BillingChangeInput,
	BillingChangeResult,
} from "../platform/application/billing-changes";
import type {
	MerchantBillingCommand,
	MerchantBillingOperation,
} from "../platform/application/billing-port";
import { hasUnstorableText } from "../shared/input-bounds";

export const webhookChangeActionNames = [
	"webhooks.endpoints.create",
	"webhooks.endpoints.update",
	"webhooks.endpoints.delete",
	"webhooks.endpoints.rotate-secret",
	"webhooks.endpoints.test",
	"webhooks.endpoints.replay",
	"webhooks.deliveries.retry",
] as const;

export type WebhookChangeActionName = (typeof webhookChangeActionNames)[number];

export type WebhookChangePermission = Readonly<
	Record<"sandbox" | "production", "webhooks.sandbox" | "webhooks.production">
>;

export interface WebhookChangeAction extends BillingChangeDescriptor {
	readonly action: WebhookChangeActionName;
	readonly parameters: z.ZodType<string[]>;
	readonly body: z.ZodType;
	readonly read: MerchantBillingOperation;
	readonly capability: "sandbox.configure";
	readonly stepUpAction: "webhooks.manage";
	readonly alwaysSensitive: false;
	readonly scope: "quotum.management";
	readonly permission: WebhookChangePermission;
}

const none = z.array(z.string()).max(0);
const endpointParameter = z.tuple([z.uuid()]);
const deliveryParameter = z.tuple([z.uuid()]);
const emptyBody = z.object({}).strict();

const suspiciousPathTokens = new Set([
	"token",
	"tokens",
	"secret",
	"secrets",
	"key",
	"apikey",
	"signature",
	"sig",
	"auth",
	"authorization",
	"access",
	"credential",
	"credentials",
	"password",
	"passwd",
	"bearer",
	"jwt",
	"session",
	"cookie",
]);

function keyTokens(value: string): string[] {
	return value
		.replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
		.replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/u)
		.filter(Boolean);
}

function decode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

/** Short bearer paths and token-looking segments are not ordinary destinations. */
function isTokenLikeSegment(segment: string): boolean {
	const decoded = decode(segment);
	if (decoded === "") return false;
	const tokens = keyTokens(decoded);
	if (tokens.some((token) => suspiciousPathTokens.has(token))) return true;
	const lowered = decoded.toLowerCase();
	if (
		lowered.includes("bearer") ||
		lowered.includes("token=") ||
		lowered.includes("secret=") ||
		lowered.includes("signature=")
	)
		return true;
	if (!/^[A-Za-z0-9._~-]+$/u.test(decoded)) return false;
	if (decoded.length >= 20) return true;
	const letters = decoded.replace(/[^A-Za-z]/gu, "").length;
	const digits = decoded.replace(/[^0-9]/gu, "").length;
	if (!decoded.includes("-") && letters >= 2 && digits >= 2 && decoded.length >= 5) return true;
	if (/[A-Z]/u.test(decoded) && /[a-z]/u.test(decoded) && decoded.length >= 6) return true;
	if (/^[a-f0-9]{8,}$/iu.test(decoded)) return true;
	return false;
}

/**
 * A proposal notification URL is a plain HTTPS destination: no credentials, fragment,
 * query string or token-like path. Existing endpoints with secret URLs stay browser-only.
 */
export function normalizeWebhookProposalUrl(value: string): string {
	const normalized = normalizeWebhookUrl(value, { allowInsecureHttp: false });
	const url = new URL(normalized);
	if (normalized.includes("?") || url.search !== "")
		throw new InvalidRequestError("url must not include query parameters");
	if (url.pathname.split("/").some(isTokenLikeSegment))
		throw new InvalidRequestError("url must not include a token-like path");
	return normalized;
}

/** Safe display form for an existing endpoint URL; unsafe destinations keep only their origin. */
export function maskWebhookEndpointUrl(value: string): string {
	const trimmed = value.trim();
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return "[redacted-url]";
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return "[redacted-url]";
	if (
		trimmed.includes("#") ||
		url.username !== "" ||
		url.password !== "" ||
		url.hash !== "" ||
		url.search !== "" ||
		url.pathname.split("/").some(isTokenLikeSegment)
	)
		return url.origin;
	return trimmed;
}

/** Masks any URL embedded in a free-text label while preserving ordinary words. */
export function redactWebhookLabel(value: string): string {
	return value.replace(/https?:\/\/[^\s<>"'`]+/giu, (match) => {
		const trailing = /[),.;!]+$/u.exec(match)?.[0] ?? "";
		const url = trailing === "" ? match : match.slice(0, -trailing.length);
		return `${maskWebhookEndpointUrl(url)}${trailing}`;
	});
}

function addUrlIssue(value: string, ctx: z.RefinementCtx, path: PropertyKey[] = ["url"]): void {
	try {
		normalizeWebhookProposalUrl(value);
	} catch (error) {
		ctx.addIssue({
			code: "custom",
			message: error instanceof Error ? error.message : "url must be an ordinary HTTPS URL",
			path,
		});
	}
}

function addEventTypesIssue(
	values: readonly string[],
	ctx: z.RefinementCtx,
	path: PropertyKey[] = ["eventTypes"],
): void {
	try {
		normalizeWebhookEventTypes(values);
	} catch {
		ctx.addIssue({ code: "custom", message: "Unknown webhook event type", path });
	}
}

function proposalDescription(value: string | null): string | null {
	const description = normalizeWebhookDescription(value);
	return description === null ? null : redactWebhookLabel(description);
}

const createBodySchema = webhookEndpointCreateBodySchema
	.superRefine((body, ctx) => {
		addUrlIssue(body.url, ctx);
		addEventTypesIssue(body.eventTypes, ctx);
	})
	.transform((body) => ({
		...body,
		url: normalizeWebhookProposalUrl(body.url),
		...(body.description === undefined
			? {}
			: { description: proposalDescription(body.description) }),
		eventTypes: normalizeWebhookEventTypes(body.eventTypes),
	}));

const updateBodySchema = webhookEndpointUpdateBodySchema
	.superRefine((body, ctx) => {
		if (
			body.url === undefined &&
			body.description === undefined &&
			body.eventTypes === undefined &&
			body.enabled === undefined
		)
			ctx.addIssue({
				code: "custom",
				message: "An update must change url, description, eventTypes or enabled",
			});
		if (body.url !== undefined) addUrlIssue(body.url, ctx);
		if (body.eventTypes !== undefined) addEventTypesIssue(body.eventTypes, ctx);
	})
	.transform((body) => {
		const output: Record<string, unknown> = {};
		if (body.url !== undefined) output.url = normalizeWebhookProposalUrl(body.url);
		if (body.description !== undefined) output.description = proposalDescription(body.description);
		if (body.eventTypes !== undefined)
			output.eventTypes = normalizeWebhookEventTypes(body.eventTypes);
		if (body.enabled !== undefined) output.enabled = body.enabled;
		return output;
	});

const replayBodySchema = webhookReplayBodySchema
	.superRefine((body, ctx) => {
		if (!(new Date(body.from).getTime() < new Date(body.to).getTime()))
			ctx.addIssue({ code: "custom", message: "from must be earlier than to", path: ["to"] });
		addEventTypesIssue(body.eventTypes, ctx);
	})
	.transform((body) => ({
		from: body.from,
		to: body.to,
		eventTypes: normalizeWebhookEventTypes(body.eventTypes),
	}));

const webhookPermission: WebhookChangePermission = Object.freeze({
	sandbox: "webhooks.sandbox",
	production: "webhooks.production",
});

function webhookAction(
	action: WebhookChangeActionName,
	parameters: z.ZodType<string[]>,
	body: z.ZodType,
	read: MerchantBillingOperation,
): WebhookChangeAction {
	return {
		action,
		parameters,
		body,
		read,
		capability: "sandbox.configure",
		stepUpAction: "webhooks.manage",
		alwaysSensitive: false,
		scope: "quotum.management",
		permission: webhookPermission,
	};
}

/** The seven proposal-only webhook actions, in stable descriptor order. */
export const webhookChangeActions: readonly WebhookChangeAction[] = [
	webhookAction("webhooks.endpoints.create", none, createBodySchema, "webhooks.endpoints"),
	webhookAction(
		"webhooks.endpoints.update",
		endpointParameter,
		updateBodySchema,
		"webhooks.endpoints.detail",
	),
	webhookAction(
		"webhooks.endpoints.delete",
		endpointParameter,
		emptyBody,
		"webhooks.endpoints.detail",
	),
	webhookAction(
		"webhooks.endpoints.rotate-secret",
		endpointParameter,
		webhookSecretRotationBodySchema,
		"webhooks.endpoints.detail",
	),
	webhookAction(
		"webhooks.endpoints.test",
		endpointParameter,
		emptyBody,
		"webhooks.endpoints.detail",
	),
	webhookAction(
		"webhooks.endpoints.replay",
		endpointParameter,
		replayBodySchema,
		"webhooks.endpoints.detail",
	),
	webhookAction("webhooks.deliveries.retry", deliveryParameter, emptyBody, "webhooks.deliveries"),
];

export function isWebhookChangeActionName(value: string): value is WebhookChangeActionName {
	return (webhookChangeActionNames as readonly string[]).includes(value);
}

export function parseWebhookChangeInput(
	descriptor: WebhookChangeAction,
	requested: BillingChangeInput,
): BillingChangeInput {
	if (requested.action !== descriptor.action || hasUnstorableText(requested))
		throw new BillingError("Invalid billing change input", "INVALID_REQUEST", 400);
	const parameters = descriptor.parameters.safeParse(requested.parameters);
	const body = descriptor.body.safeParse(requested.body);
	if (!parameters.success || !body.success)
		throw new BillingError("Invalid billing change input", "INVALID_REQUEST", 400);
	return { action: descriptor.action, parameters: parameters.data, body: body.data };
}

export function webhookChangeCommand(
	context: BillingChangeContext,
	input: BillingChangeInput,
	key: string | null,
): MerchantBillingCommand {
	if (!isWebhookChangeActionName(input.action))
		throw new BillingError("Unsupported billing action", "INVALID_REQUEST", 400);
	return {
		projectInstanceId: context.projectInstanceId,
		actor: context.actor,
		operation: input.action,
		parameters: input.parameters,
		body: input.body,
		query: {},
		idempotencyKey: key,
	};
}

const webhookPermissionMessages: Readonly<Record<string, string>> = Object.freeze({
	WEBHOOK_ENDPOINT_NOT_FOUND: "Webhook endpoint was not found",
	WEBHOOK_ENDPOINT_LIMIT_REACHED: `A project has at most ${webhookEndpointLimit} webhook endpoints`,
	WEBHOOK_EVENT_TYPE_UNKNOWN: "Unknown webhook event type",
	WEBHOOK_ENDPOINT_DISABLED: "Webhook endpoint is disabled",
	WEBHOOK_DELIVERY_NOT_FOUND: "Webhook delivery was not found",
	WEBHOOK_DELIVERY_NOT_FAILED: "Only a failed webhook delivery can be retried",
	WEBHOOK_REPLAY_TOO_LARGE: `A replay may queue at most ${webhookReplayMaxEvents} events`,
	INVALID_REQUEST: "Webhook request is invalid.",
	IDEMPOTENCY_KEY_REQUIRED: "An idempotency key is required.",
	IDEMPOTENCY_CONFLICT: "Idempotency key was reused with a different request.",
});

function safeCode(value: unknown): string {
	return typeof value === "string" && /^[A-Z0-9_]{1,100}$/u.test(value)
		? value
		: "WEBHOOK_CHANGE_FAILED";
}

function safeStatus(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599
		? value
		: 500;
}

export function webhookFailureResult(status: number, code: string): BillingChangeResult {
	const safe = safeCode(code);
	return {
		status: safeStatus(status),
		body: {
			success: false,
			error: {
				code: safe,
				message: webhookPermissionMessages[safe] ?? "Webhook request failed.",
			},
		},
	};
}

function errorCodeFromBody(body: unknown): string {
	if (typeof body !== "object" || body === null || Array.isArray(body))
		return "WEBHOOK_CHANGE_FAILED";
	const error = (body as Record<string, unknown>).error;
	if (typeof error !== "object" || error === null || Array.isArray(error))
		return "WEBHOOK_CHANGE_FAILED";
	return safeCode((error as Record<string, unknown>).code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const endpointFields = [
	"id",
	"url",
	"description",
	"eventTypes",
	"enabled",
	"disabledReason",
	"secretGeneration",
	"previousSecretExpiresAt",
	"failingSince",
	"createdBy",
	"createdAt",
	"updatedAt",
] as const;

function previewFailed(status = 502): BillingError {
	return new BillingError(
		"Cannot read the target of this change",
		"BILLING_CHANGE_PREVIEW_FAILED",
		status,
	);
}

function rawEndpointSnapshot(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw previewFailed();
	const snapshot: Record<string, unknown> = {};
	for (const key of endpointFields) if (Object.hasOwn(value, key)) snapshot[key] = value[key];
	return snapshot;
}

function sanitizeLabel(value: unknown): unknown {
	return typeof value === "string" ? redactWebhookLabel(value) : value;
}

export function sanitizeWebhookEndpointRecord(value: unknown): Record<string, unknown> {
	const snapshot = rawEndpointSnapshot(value);
	const url = snapshot.url;
	const description = sanitizeLabel(snapshot.description);
	const createdBy = sanitizeLabel(snapshot.createdBy);
	return {
		...snapshot,
		...(description === undefined ? {} : { description }),
		...(createdBy === undefined ? {} : { createdBy }),
		url: typeof url === "string" ? maskWebhookEndpointUrl(url) : "[redacted-url]",
	};
}

function pickField(record: Record<string, unknown>, keys: readonly string[]): unknown {
	for (const key of keys) if (Object.hasOwn(record, key)) return record[key];
	return undefined;
}

const endpointMetadataFields = [
	"id",
	"enabled",
	"disabledReason",
	"secretGeneration",
	"previousSecretExpiresAt",
	"failingSince",
	"createdAt",
	"updatedAt",
] as const;

function sanitizeEndpointMetadata(value: unknown): Record<string, unknown> | null {
	if (!isRecord(value)) return null;
	const metadata: Record<string, unknown> = {};
	for (const key of endpointMetadataFields)
		if (Object.hasOwn(value, key)) metadata[key] = value[key];
	return metadata;
}

export function sanitizeWebhookDeliveryRecord(value: unknown): Record<string, unknown> | null {
	if (!isRecord(value)) return null;
	const id = pickField(value, ["id"]);
	if (typeof id !== "string" || id.length === 0) return null;
	const delivery: Record<string, unknown> = { id };
	const fields: ReadonlyArray<readonly [string, readonly string[]]> = [
		["endpointId", ["endpointId", "endpoint_id"]],
		["eventId", ["eventId", "event_id"]],
		["eventType", ["eventType", "event_type", "type"]],
		["billingAccountId", ["billingAccountId", "billing_account_id"]],
		["status", ["status"]],
		["attempts", ["attempts"]],
		["nextAttemptAt", ["nextAttemptAt", "next_attempt_at"]],
		["lastStatusCode", ["lastStatusCode", "last_status_code"]],
		["lastAttemptAt", ["lastAttemptAt", "last_attempt_at"]],
		["deliveredAt", ["deliveredAt", "delivered_at"]],
		["occurredAt", ["occurredAt", "occurred_at"]],
		["createdAt", ["createdAt", "created_at"]],
	];
	for (const [output, keys] of fields) {
		const selected = pickField(value, keys);
		if (selected !== undefined) delivery[output] = selected;
	}
	const endpoint = sanitizeEndpointMetadata(value.endpoint);
	if (endpoint !== null) delivery.endpoint = endpoint;
	return delivery;
}

export interface WebhookSnapshot {
	readonly raw: unknown;
	readonly fingerprint: unknown;
	readonly visible: { readonly success: true; readonly data: unknown };
}

function snapshotFor(context: BillingChangeContext, raw: unknown, data: unknown): WebhookSnapshot {
	return {
		raw,
		fingerprint: {
			projectInstanceId: context.projectInstanceId,
			environment: context.environment ?? null,
			state: raw,
		},
		visible: { success: true, data },
	};
}

function readCommand(
	context: BillingChangeContext,
	operation: MerchantBillingOperation,
	parameters: string[],
	query: Record<string, string>,
): MerchantBillingCommand {
	return {
		projectInstanceId: context.projectInstanceId,
		actor: context.actor,
		operation,
		parameters,
		body: undefined,
		query,
		idempotencyKey: null,
	};
}

function successEnvelope(result: { status: number; body: unknown }): Record<string, unknown> {
	if (result.status >= 400) throw readFailure(result);
	if (!isRecord(result.body) || result.body.success !== true) throw previewFailed();
	return result.body;
}

function readFailure(result: { status: number; body: unknown }): BillingError {
	const code = errorCodeFromBody(result.body);
	return new BillingError(
		"Cannot read the target of this change",
		code === "WEBHOOK_CHANGE_FAILED" ? "BILLING_CHANGE_PREVIEW_FAILED" : code,
		result.status,
	);
}

export async function readWebhookTarget(
	descriptor: WebhookChangeAction,
	input: BillingChangeInput,
	context: BillingChangeContext,
	repository: BillingRepository,
	dispatch: (command: MerchantBillingCommand) => Promise<{ status: number; body: unknown }>,
): Promise<WebhookSnapshot | null> {
	if (descriptor.action === "webhooks.endpoints.create") {
		const result = await dispatch(readCommand(context, "webhooks.endpoints", [], {}));
		const body = successEnvelope(result);
		if (!Array.isArray(body.data)) throw previewFailed();
		const raw = body.data.map(rawEndpointSnapshot);
		return snapshotFor(context, raw, body.data.map(sanitizeWebhookEndpointRecord));
	}
	if (descriptor.action === "webhooks.deliveries.retry") {
		const deliveryId = input.parameters[0];
		if (deliveryId === undefined)
			throw new BillingError("Invalid billing change input", "INVALID_REQUEST", 400);
		const targets = await repository.administrationTarget(
			context.projectInstanceId,
			descriptor.action,
			input.parameters,
			input.body,
		);
		if (targets === null) throw previewFailed();
		if (!Array.isArray(targets)) throw previewFailed();
		if (targets.length === 0) return null;
		if (targets.length !== 1) throw previewFailed();
		const candidate = targets[0];
		if (!isRecord(candidate)) throw previewFailed();
		if (candidate.projectId !== undefined && candidate.projectId !== context.projectInstanceId)
			throw previewFailed();
		if (typeof candidate.id !== "string" || candidate.id !== deliveryId) throw previewFailed();
		if (typeof candidate.endpointId !== "string" || candidate.endpointId.length === 0)
			throw previewFailed();
		const safe = sanitizeWebhookDeliveryRecord(candidate);
		if (safe === null) throw previewFailed();
		const endpoint = safe.endpoint;
		if (isRecord(endpoint) && endpoint.id !== candidate.endpointId) throw previewFailed();
		return snapshotFor(context, safe, safe);
	}
	const endpointId = input.parameters[0];
	if (endpointId === undefined)
		throw new BillingError("Invalid billing change input", "INVALID_REQUEST", 400);
	const result = await dispatch(
		readCommand(context, "webhooks.endpoints.detail", [endpointId], {}),
	);
	if (result.status === 404 && errorCodeFromBody(result.body) === "WEBHOOK_ENDPOINT_NOT_FOUND")
		return null;
	const body = successEnvelope(result);
	if (!isRecord(body.data)) throw previewFailed();
	const raw = rawEndpointSnapshot(body.data);
	return snapshotFor(context, raw, sanitizeWebhookEndpointRecord(body.data));
}

export function assertWebhookTargetUsable(action: WebhookChangeActionName, raw: unknown): void {
	switch (action) {
		case "webhooks.endpoints.create":
			if (!Array.isArray(raw)) throw previewFailed();
			if (raw.length >= webhookEndpointLimit)
				throw webhookError("WEBHOOK_ENDPOINT_LIMIT_REACHED", { limit: webhookEndpointLimit });
			break;
		case "webhooks.endpoints.test":
			if (!isRecord(raw) || raw.enabled !== true) throw webhookError("WEBHOOK_ENDPOINT_DISABLED");
			break;
		case "webhooks.deliveries.retry":
			if (!isRecord(raw) || raw.status !== "failed")
				throw webhookError("WEBHOOK_DELIVERY_NOT_FAILED", {
					status: isRecord(raw) ? raw.status : null,
				});
			break;
		default:
			break;
	}
}

export function missingWebhookTargetError(action: WebhookChangeActionName): BillingError {
	return action === "webhooks.deliveries.retry"
		? webhookError("WEBHOOK_DELIVERY_NOT_FOUND")
		: webhookError("WEBHOOK_ENDPOINT_NOT_FOUND");
}

function stringValue(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function numberValue(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export interface SanitizedWebhookMutation {
	readonly result: BillingChangeResult;
	readonly disclosure?: BillingChangeDisclosure;
}

export function sanitizeWebhookMutationResult(
	action: WebhookChangeActionName,
	result: { status: number; body: unknown },
): SanitizedWebhookMutation {
	if (result.status >= 400)
		return { result: webhookFailureResult(result.status, errorCodeFromBody(result.body)) };
	if (!isRecord(result.body) || result.body.success !== true || !isRecord(result.body.data))
		return { result: webhookFailureResult(502, "WEBHOOK_CHANGE_FAILED") };
	const data = result.body.data;
	switch (action) {
		case "webhooks.endpoints.create":
		case "webhooks.endpoints.rotate-secret": {
			if (!isRecord(data.endpoint))
				return { result: webhookFailureResult(502, "WEBHOOK_CHANGE_FAILED") };
			const endpoint = sanitizeWebhookEndpointRecord(data.endpoint);
			const duplicate = data.duplicate === true;
			const secret =
				!duplicate &&
				data.secretDisclosed === true &&
				typeof data.secret === "string" &&
				data.secret.length > 0
					? data.secret
					: null;
			return {
				result: {
					status: result.status,
					body: {
						success: true,
						data: {
							duplicate,
							endpoint,
							secret: null,
							secretDisclosed: false,
						},
					},
				},
				...(secret === null
					? {}
					: { disclosure: { kind: "webhookSecret" as const, value: secret } }),
			};
		}
		case "webhooks.endpoints.update": {
			try {
				return {
					result: {
						status: result.status,
						body: { success: true, data: sanitizeWebhookEndpointRecord(data) },
					},
				};
			} catch {
				return { result: webhookFailureResult(502, "WEBHOOK_CHANGE_FAILED") };
			}
		}
		case "webhooks.endpoints.delete": {
			const id = stringValue(data.id);
			if (id === null) return { result: webhookFailureResult(502, "WEBHOOK_CHANGE_FAILED") };
			return {
				result: {
					status: result.status,
					body: { success: true, data: { id, deleted: true } },
				},
			};
		}
		case "webhooks.endpoints.test": {
			const eventId = stringValue(data.eventId);
			const deliveryId = stringValue(data.deliveryId);
			if (eventId === null || deliveryId === null)
				return { result: webhookFailureResult(502, "WEBHOOK_CHANGE_FAILED") };
			return {
				result: {
					status: result.status,
					body: { success: true, data: { eventId, deliveryId } },
				},
			};
		}
		case "webhooks.endpoints.replay": {
			const queued = numberValue(data.queued);
			if (queued === null) return { result: webhookFailureResult(502, "WEBHOOK_CHANGE_FAILED") };
			return {
				result: {
					status: result.status,
					body: { success: true, data: { queued } },
				},
			};
		}
		case "webhooks.deliveries.retry": {
			const deliveryId = stringValue(data.deliveryId);
			const status = stringValue(data.status);
			if (deliveryId === null || status === null)
				return { result: webhookFailureResult(502, "WEBHOOK_CHANGE_FAILED") };
			return {
				result: {
					status: result.status,
					body: { success: true, data: { deliveryId, status } },
				},
			};
		}
	}
}
