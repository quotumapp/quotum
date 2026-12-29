import { z } from "zod";
import { requireIdempotencyKey } from "../billing/idempotency-key";
import type { MeteringServiceLike } from "../billing/metering";
import { publicOperationLookup, type UsageApiServiceLike } from "../billing/usage-api";
import { usageOperationKinds } from "../billing/usage-operations";
import { projectScopedRateLimitGuard } from "../http/rate-limit";
import {
	type BillingMetrics,
	safelyIncrementBillingMetric,
	safelyObserveBillingMetric,
} from "../observability/metrics";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { storableDateTimeSchema } from "../shared/input-bounds";
import * as responses from "./contracts/metering-responses";
import {
	accountParamsSchema,
	checkBodySchema,
	confirmBodySchema,
	consumeBodySchema,
	envelope,
	operationLookupQuerySchema,
	publicIdSchema,
	reservationSchema,
	reserveBodySchema,
} from "./contracts/usage-api";
import { privateProject, rejectCallerProjectSelectorBody, requireActor } from "./request-context";
import type { BillingElysia, PostAuthGuard, RequestObserver } from "./types";

export interface MeteringRoutesDependencies {
	app: BillingElysia;
	meteringLimiter: { check(key: string): { allowed: boolean; remaining: number; resetAt: Date } };
	rateLimitKeyOptions: { trustProxyHeaders?: boolean };
	meteringService: MeteringServiceLike;
	usageApi: UsageApiServiceLike;
	billingMetrics: BillingMetrics;
	registerPostAuthGuard: (guard: PostAuthGuard) => void;
	registerRequestObserver: (observer: RequestObserver) => void;
}

const subjectParamsSchema = accountParamsSchema;

export const operationParamsSchema = subjectParamsSchema.extend({
	operation: z.enum(usageOperationKinds),
	operationId: publicIdSchema,
});

export const balanceParamsSchema = subjectParamsSchema.extend({
	featureKey: z.string().trim().min(1).max(120),
});

/** Omitted, the balance is the account's own; an empty `entityId` is refused, never read as omitted. */
export const balanceQuerySchema = z.object({
	entityId: z.string().trim().min(1).max(256).optional(),
});

const reservationParamsSchema = subjectParamsSchema.extend({
	reservationId: z.uuid(),
});

const usageEventParamsSchema = subjectParamsSchema.extend({
	usageEventId: z.uuid(),
});

export { confirmBodySchema, reserveBodySchema } from "./contracts/usage-api";

/** Absent request bodies are allowed; `.optional()` keeps the rendered schema a plain object. */
const emptyBodySchema = z.object({}).strict().optional();

export const correctionBodySchema = z
	.object({
		originalRecordedAt: storableDateTimeSchema(),
		// Same plain decimal rule as consume: surrounding whitespace and signs are refused, not trimmed.
		quantity: z
			.string()
			.min(1)
			.max(80)
			.regex(/^\d+(?:\.\d+)?$/u),
		reason: z.string().trim().min(1).max(500),
		occurredAt: storableDateTimeSchema().nullable().optional(),
		metadata: z.record(z.string(), z.unknown()).optional(),
	})
	.strict();

const METERING_LIMITER_PATH_PATTERN = /^\/v1\/billing-accounts\/[^/]+\/(usage|balances)\//;
const USAGE_PATH_PATTERN = /^\/v1\/billing-accounts\/[^/]+\/usage\//;

export function registerMeteringRoutes({
	app,
	meteringLimiter,
	rateLimitKeyOptions,
	meteringService,
	usageApi,
	billingMetrics,
	registerPostAuthGuard,
	registerRequestObserver,
}: MeteringRoutesDependencies): void {
	registerRequestObserver({
		// Metering operations only: usage insights reads share the prefix but are not operations.
		matches: (path) => USAGE_PATH_PATTERN.test(path) && meteringOperation(path) !== "unknown",
		finish({ path, durationMs, result }) {
			const labels = { operation: meteringOperation(path), result };
			safelyIncrementBillingMetric(billingMetrics, "billing_metering_operations_total", labels);
			safelyObserveBillingMetric(
				billingMetrics,
				"billing_metering_operation_duration_ms",
				durationMs,
				labels,
			);
		},
	});
	registerPostAuthGuard(
		projectScopedRateLimitGuard({
			limiter: meteringLimiter,
			matches: (path) => METERING_LIMITER_PATH_PATTERN.test(path),
			trustProxyHeaders: rateLimitKeyOptions.trustProxyHeaders,
		}),
	);

	app.get(
		"/v1/billing-accounts/:billingAccountId/balances/:featureKey",
		async ({ params, query, project }) => {
			const balance = await meteringService.getBalance(
				privateProject(project),
				params.billingAccountId,
				params.featureKey,
				query.entityId,
			);
			return { success: true, data: balance };
		},
		{
			params: balanceParamsSchema,
			query: balanceQuerySchema,
			detail: operationDetail({
				operationId: "getV1BillingAccountsByBillingAccountIdBalancesByFeatureKey",
				credentialAccess: "read_only",
				tags: ["metering"],
				path: "/v1/billing-accounts/:billingAccountId/balances/:featureKey",
				responses: {
					200: responses.getV1BillingAccountsByBillingAccountIdBalancesByFeatureKeyResponse200Schema,
				},
			}),
		},
	);

	app.get(
		"/v1/billing-accounts/:billingAccountId/usage/operations/:operation/:operationId",
		async ({ params, query, project }) => {
			const result = await meteringService.getOperation(privateProject(project), {
				...params,
				...query,
			});
			return { success: true, data: publicOperationLookup(result) };
		},
		{
			params: operationParamsSchema,
			query: operationLookupQuerySchema,
			detail: operationDetail({
				operationId:
					"getV1BillingAccountsByBillingAccountIdUsageOperationsByOperationByOperationId",
				credentialAccess: "read_only",
				tags: ["metering"],
				path: "/v1/billing-accounts/:billingAccountId/usage/operations/:operation/:operationId",
				responses: {
					200: responses.getV1BillingAccountsByBillingAccountIdUsageOperationsByOperationByOperationIdResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/billing-accounts/:billingAccountId/usage/check",
		async ({ params, body, project }) => {
			const result = await usageApi.check(privateProject(project), {
				billingAccountId: params.billingAccountId,
				...publicUsageInput(body),
			});
			return { success: true, data: result };
		},
		{
			parse: [LENIENT_JSON_PARSE],
			params: subjectParamsSchema,
			body: checkBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1BillingAccountsByBillingAccountIdUsageCheck",
				// check reads balances and controls and records nothing.
				credentialAccess: "read_only",
				tags: ["metering"],
				path: "/v1/billing-accounts/:billingAccountId/usage/check",
				responses: {
					200: responses.postV1BillingAccountsByBillingAccountIdUsageCheckResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/billing-accounts/:billingAccountId/usage/consume",
		async ({ params, body, request, project }) => {
			const result = await usageApi.consume(privateProject(project), {
				billingAccountId: params.billingAccountId,
				operationId: requireIdempotencyKey(request.headers.get("idempotency-key")),
				...publicUsageInput(body),
				value: body.value,
			});
			return { success: true, data: result };
		},
		{
			parse: [LENIENT_JSON_PARSE],
			params: subjectParamsSchema,
			body: consumeBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1BillingAccountsByBillingAccountIdUsageConsume",
				tags: ["metering"],
				path: "/v1/billing-accounts/:billingAccountId/usage/consume",
				responses: {
					200: responses.postV1BillingAccountsByBillingAccountIdUsageConsumeResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/billing-accounts/:billingAccountId/usage/track",
		async ({ params, body, request, project }) => {
			const result = await usageApi.track(privateProject(project), {
				billingAccountId: params.billingAccountId,
				operationId: requireIdempotencyKey(request.headers.get("idempotency-key")),
				...publicUsageInput(body),
				value: body.value,
			});
			return { success: true, data: result };
		},
		{
			parse: [LENIENT_JSON_PARSE],
			params: subjectParamsSchema,
			body: consumeBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1BillingAccountsByBillingAccountIdUsageTrack",
				tags: ["metering"],
				path: "/v1/billing-accounts/:billingAccountId/usage/track",
				responses: {
					200: responses.postV1BillingAccountsByBillingAccountIdUsageTrackResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/billing-accounts/:billingAccountId/usage/reservations",
		async ({ params, body, request, project }) => {
			const result = await usageApi.reserve(privateProject(project), {
				billingAccountId: params.billingAccountId,
				operationId: requireIdempotencyKey(request.headers.get("idempotency-key")),
				expiresInSeconds: body.expiresInSeconds,
				featureId: body.featureId,
				dimensions: body.dimensions,
				value: body.value,
				entityId: body.entityId,
			});
			return { success: true, data: result };
		},
		{
			parse: [LENIENT_JSON_PARSE],
			params: subjectParamsSchema,
			body: reserveBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1BillingAccountsByBillingAccountIdUsageReservations",
				tags: ["metering"],
				path: "/v1/billing-accounts/:billingAccountId/usage/reservations",
				responses: {
					200: responses.postV1BillingAccountsByBillingAccountIdUsageReservationsResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/billing-accounts/:billingAccountId/usage/reservations/:reservationId/confirm",
		async ({ params, body, request, project }) => {
			const result = await usageApi.confirm(privateProject(project), {
				billingAccountId: params.billingAccountId,
				reservationId: params.reservationId,
				value: body.value,
				operationId: requireIdempotencyKey(request.headers.get("idempotency-key")),
			});
			return { success: true, data: result };
		},
		{
			parse: [LENIENT_JSON_PARSE],
			params: reservationParamsSchema,
			body: confirmBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId:
					"postV1BillingAccountsByBillingAccountIdUsageReservationsByReservationIdConfirm",
				tags: ["metering"],
				path: "/v1/billing-accounts/:billingAccountId/usage/reservations/:reservationId/confirm",
				responses: {
					200: responses.postV1BillingAccountsByBillingAccountIdUsageReservationsByReservationIdConfirmResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/billing-accounts/:billingAccountId/usage/reservations/:reservationId/release",
		async ({ params, request, project }) => {
			const result = await usageApi.release(privateProject(project), {
				billingAccountId: params.billingAccountId,
				reservationId: params.reservationId,
				operationId: requireIdempotencyKey(request.headers.get("idempotency-key")),
			});
			return { success: true, data: result };
		},
		{
			parse: [LENIENT_JSON_PARSE],
			params: reservationParamsSchema,
			body: emptyBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId:
					"postV1BillingAccountsByBillingAccountIdUsageReservationsByReservationIdRelease",
				tags: ["metering"],
				path: "/v1/billing-accounts/:billingAccountId/usage/reservations/:reservationId/release",
				responses: {
					200: responses.postV1BillingAccountsByBillingAccountIdUsageReservationsByReservationIdReleaseResponse200Schema,
				},
			}),
		},
	);

	app.get(
		"/v1/billing-accounts/:billingAccountId/usage/reservations/:reservationId",
		async ({ params, project }) => ({
			success: true,
			data: await usageApi.getReservation(privateProject(project), params),
		}),
		{
			params: reservationParamsSchema,
			detail: operationDetail({
				operationId: "getV1BillingAccountsByBillingAccountIdUsageReservationsByReservationId",
				credentialAccess: "read_only",
				tags: ["metering"],
				path: "/v1/billing-accounts/:billingAccountId/usage/reservations/:reservationId",
				responses: { 200: envelope(reservationSchema) },
			}),
		},
	);
	app.post(
		"/v1/billing-accounts/:billingAccountId/usage/events/:usageEventId/corrections",
		async ({ params, body, request, project }) => {
			const result = await meteringService.correct(privateProject(project), {
				billingAccountId: params.billingAccountId,
				originalUsageEventId: params.usageEventId,
				originalRecordedAt: new Date(body.originalRecordedAt),
				quantity: body.quantity,
				idempotencyKey: requireIdempotencyKey(request.headers.get("idempotency-key")),
				actor: requireActor(request.headers),
				reason: body.reason,
				occurredAt: body.occurredAt === undefined ? undefined : dateOrNull(body.occurredAt),
				metadata: body.metadata,
			});
			return { success: true, data: result };
		},
		{
			parse: [LENIENT_JSON_PARSE],
			params: usageEventParamsSchema,
			body: correctionBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1BillingAccountsByBillingAccountIdUsageEventsByUsageEventIdCorrections",
				tags: ["metering"],
				path: "/v1/billing-accounts/:billingAccountId/usage/events/:usageEventId/corrections",
				responses: {
					200: responses.postV1BillingAccountsByBillingAccountIdUsageEventsByUsageEventIdCorrectionsResponse200Schema,
				},
			}),
		},
	);
}

function meteringOperation(path: string): string {
	if (path.includes("/usage/operations/")) return "lookup";
	if (path.endsWith("/check")) return "check";
	if (path.endsWith("/track")) return "track";
	if (path.endsWith("/consume")) return "consume";
	if (path.endsWith("/confirm")) return "confirm";
	if (path.endsWith("/release")) return "release";
	if (path.endsWith("/corrections")) return "correct";
	if (path.endsWith("/reservations")) return "reserve";
	return "unknown";
}

function dateOrNull(value: string | null): Date | null {
	return value === null ? null : new Date(value);
}

export function publicUsageInput(body: z.infer<typeof checkBodySchema>) {
	return {
		...body,
		occurredAt: body.occurredAt === undefined ? undefined : new Date(body.occurredAt),
	};
}
