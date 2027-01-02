import { z } from "zod";
import { BillingError } from "../billing/errors";
import { encodeInvoiceCursor, encodeUsageCursor } from "../billing/insights";
import type { BillingRepository } from "../db/repository";
import { unauthorized } from "../db/repository/customer-sessions";
import { RateLimitExceeded, type RateLimiter } from "../http/rate-limit";
import {
	isTenantTrafficEligible,
	type ProjectInstanceContext,
	type ProjectInstanceContextResolver,
} from "../projects/context";
import type { ProviderRegistry } from "../providers/registry";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import * as insights from "./contracts/insights-responses";
import { accountParamsSchema, checkBodySchema, publicIdSchema } from "./contracts/usage-api";
import {
	invoicesQuerySchema,
	parseInvoiceCursor,
	parseUsageEventsRangeAndCursor,
	seriesInput,
	usageEventsQuerySchema,
	usageSeriesQuerySchema,
} from "./insights-routes";
import { planBody, planPreviewResponse, planQuery, planReads, plansResponse } from "./plan-routes";
import { privateProject, rejectCallerProjectSelectorBody } from "./request-context";
import type { BillingElysia } from "./types";
import { seriesResponse } from "./usage-analytics";

const management = "/v1/billing-accounts/:billingAccountId/customer-sessions";
const browser = "/v1/customer-sessions/:sessionId";
const params = z.object({ sessionId: z.uuidv4() });
const managed = accountParamsSchema.extend(params.shape);
const origin = z
	.string()
	.max(2048)
	.refine(
		(value) =>
			URL.canParse(value) &&
			value.startsWith("https://") &&
			!value.includes("*") &&
			new URL(value).origin === value,
		"Expected an exact HTTPS origin",
	);
const refresh = z.string().regex(/^qsr_[\w-]{43}$/u);
const success = z.literal(true);
const grant = z.object({
	success,
	data: z.object({
		...params.shape,
		accessToken: z.string(),
		refreshToken: z.string(),
		accessExpiresAt: z.string(),
		expiresAt: z.string(),
	}),
});
const empty = z.strictObject({});
const tags = ["customer-sessions"];
function limit(limiter: RateLimiter, project: ProjectInstanceContext) {
	const result = limiter.check(project.projectInstanceId);
	if (!result.allowed) throw new RateLimitExceeded(result);
}

export function registerSessionManagement(
	app: BillingElysia,
	repository: BillingRepository,
	limiter: RateLimiter,
) {
	const sessions = repository.customerSessions;
	app.post(
		management,
		async ({ params, project, body }) => {
			const p = privateProject(project);
			limit(limiter, p);
			return { success: true, data: await sessions.create(p, params.billingAccountId, body) };
		},
		{
			params: accountParamsSchema,
			query: empty,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			body: z
				.strictObject({
					origin,
					entityId: publicIdSchema.optional(),
					includePrivatePlans: z.boolean().optional(),
				})
				.refine(
					(v) => !v.includePrivatePlans || v.entityId === undefined,
					"Private plans require an account session",
				),
			detail: operationDetail({
				operationId: "createCustomerSession",
				path: management,
				tags,
				responses: { 200: grant },
			}),
		},
	);
	const resource = `${management}/:sessionId`;
	app.post(
		`${resource}/refresh`,
		async ({ params, project, body }) => {
			const p = privateProject(project);
			limit(limiter, p);
			return {
				success: true,
				data: await sessions.refresh(
					p,
					params.billingAccountId,
					params.sessionId,
					body.refreshToken,
				),
			};
		},
		{
			params: managed,
			query: empty,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			body: z.strictObject({ refreshToken: refresh }),
			detail: operationDetail({
				operationId: "refreshCustomerSession",
				path: `${resource}/refresh`,
				tags,
				responses: { 200: grant },
			}),
		},
	);
	app.delete(
		resource,
		async ({ params, project }) => {
			const p = privateProject(project);
			limit(limiter, p);
			await sessions.revoke(p, params.billingAccountId, params.sessionId);
			return { success: true, data: { revoked: true } };
		},
		{
			params: managed,
			query: empty,
			parse: "none",
			detail: operationDetail({
				operationId: "revokeCustomerSession",
				path: resource,
				tags,
				responses: { 200: z.object({ success, data: z.object({ revoked: z.literal(true) }) }) },
			}),
		},
	);
}

// Never forward a server object. The same positive field lists filter the wire and generate OpenAPI.
const summary =
	insights.getV1BillingAccountsByBillingAccountIdBillingSummaryResponse200Schema.shape.data.shape;
const summaryResponse = z.object({
	success,
	data: z.object({
		generatedAt: summary.generatedAt,
		subscriptions: z.array(
			summary.subscriptions.element.pick({
				planKey: true,
				status: true,
				currentPeriodStart: true,
				currentPeriodEnd: true,
				cancelAtPeriodEnd: true,
			}),
		),
		balances: z.array(
			summary.balances.element.pick({
				featureKey: true,
				unit: true,
				available: true,
				held: true,
				expiresAt: true,
				unlimited: true,
				scope: true,
				windowStartAt: true,
				windowEndAt: true,
			}),
		),
		entitlements: z.array(
			z.object({ key: z.string(), active: z.boolean(), expiresAt: z.string().nullable() }),
		),
	}),
});
const invoicePage = insights.getV1BillingAccountsByBillingAccountIdInvoicesResponse200Schema;
const invoices = invoicePage.extend({
	data: z.array(
		invoicePage.shape.data.element.pick({
			number: true,
			status: true,
			currency: true,
			amountPaidMinor: true,
			totalMinor: true,
			amountDueMinor: true,
			createdAt: true,
			paidAt: true,
			periodStart: true,
			periodEnd: true,
		}),
	),
});
const eventPage = insights.getV1BillingAccountsByBillingAccountIdUsageEventsResponse200Schema;
const events = eventPage.extend({
	data: z.array(
		eventPage.shape.data.element.pick({
			recordedAt: true,
			operation: true,
			featureKey: true,
			featureUnit: true,
			quantity: true,
			walletFeatureKey: true,
			walletUnit: true,
			walletQuantity: true,
		}),
	),
});
const seriesPage = insights.getV1BillingAccountsByBillingAccountIdUsageSeriesResponse200Schema;
const series = seriesPage.extend({
	data: z.array(
		seriesPage.shape.data.element.pick({
			periodStart: true,
			featureKey: true,
			featureUnit: true,
			quantity: true,
			eventCount: true,
			walletFeatureKey: true,
			walletUnit: true,
			walletQuantity: true,
		}),
	),
});
const check = z.object({
	success,
	data: z.object({ allowed: z.boolean(), featureId: z.string(), checkedAt: z.string() }),
});
const filters = { featureKey: true, from: true, to: true, cursor: true, limit: true } as const;

async function sessionPreflight(
	repository: BillingRepository,
	id: string,
	expected: string,
	request: Request,
) {
	const deny = () => new Response(null, { status: 403 });
	const method = request.headers.get("access-control-request-method");
	const rawHeaders = request.headers.get("access-control-request-headers");
	const requestedHeaders =
		rawHeaders === null
			? []
			: rawHeaders
					.split(",")
					.map((h) => h.trim().toLowerCase())
					.filter((h) => h.length > 0);
	const source = request.headers.get("origin");
	if (
		!source ||
		!origin.safeParse(source).success ||
		!id ||
		!z.uuidv4().safeParse(id).success ||
		method === null ||
		expected !== method ||
		!requestedHeaders.every((h) => ["authorization", "content-type"].includes(h)) ||
		!(await repository.customerSessions.locate(id, source))
	)
		return deny();
	return new Response(null, {
		status: 204,
		headers: {
			"access-control-allow-methods": method,
			"access-control-allow-origin": source,
			"access-control-allow-headers": "Authorization, Content-Type",
			vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
			"cache-control": "no-store",
		},
	});
}

export async function customerSessionCorsHeaders(
	repo: BillingRepository,
	request: Request,
	path: string,
): Promise<Record<string, string>> {
	const match = /^\/v1\/customer-sessions\/([^/]+)\//.exec(path);
	const source = request.headers.get("origin");
	if (
		!match?.[1] ||
		!z.uuidv4().safeParse(match[1]).success ||
		!source ||
		!origin.safeParse(source).success
	)
		return {};
	const located = await repo.customerSessions.locate(match[1], source).catch(() => null);
	if (!located) return {};
	return { "access-control-allow-origin": source, vary: "Origin" };
}

export interface CustomerReadLimiters {
	project: RateLimiter;
	session: RateLimiter;
	previewSession: RateLimiter;
	previewProject: RateLimiter;
}

function checkLimit(limiter: RateLimiter, key: string) {
	const result = limiter.check(key);
	if (!result.allowed) throw new RateLimitExceeded(result);
}

interface Scope {
	includePrivatePlans: boolean;
	billingAccountId: string;
	entityId?: string;
}
interface Context {
	request: Request;
	params: { sessionId: string };
	set: { headers: Record<string, unknown> };
}
export function registerCustomerReads(
	app: BillingElysia,
	repo: BillingRepository,
	resolver: ProjectInstanceContextResolver,
	limiters: CustomerReadLimiters,
	registry: ProviderRegistry,
) {
	const plans = planReads(repo, registry);
	function detail(
		suffix: string,
		operationId: string,
		schema: z.ZodType,
		method: "GET" | "POST" = "GET",
	) {
		const path = browser + suffix;
		app.options(
			path,
			({ request, params }) => sessionPreflight(repo, params.sessionId, method, request),
			{
				params,
				parse: "none",
				detail: operationDetail({
					path,
					tags,
					operationId: `${operationId}Preflight`,
					security: [],
					responses: { 204: z.void(), 403: z.void() },
				}),
			},
		);
		return operationDetail({
			path,
			operationId,
			tags,
			security: [{ customerSession: [] }],
			responses: { 200: schema },
		});
	}
	async function read<T>(
		{ request, params: { sessionId }, set }: Context,
		accountOnly: boolean,
		run: (p: ProjectInstanceContext, scope: Scope) => Promise<T>,
		options?: { preview?: boolean },
	) {
		const source = request.headers.get("origin");
		if (!source || !origin.safeParse(source).success) throw unauthorized();
		const match = await repo.customerSessions.locate(sessionId, source);
		if (!match) throw unauthorized();
		set.headers["access-control-allow-origin"] = source;
		set.headers.vary = "Origin";
		const token = /^Bearer (qsa_[\w-]{43})$/iu.exec(
			request.headers.get("authorization") ?? "",
		)?.[1];
		if (
			!token ||
			request.headers.has("x-billing-project-key") ||
			request.headers.has("x-billing-credential-access")
		)
			throw unauthorized();
		const lookup = await resolver.resolveInstanceId(match.project_id);
		if (lookup.kind === "unavailable")
			throw new BillingError("Project unavailable", "BILLING_PROJECT_CONTEXT_UNAVAILABLE", 503);
		if (lookup.kind !== "resolved" || !isTenantTrafficEligible(lookup.context))
			throw unauthorized();
		const p = lookup.context;
		const verify = () => repo.customerSessions.authorize(p, sessionId, source, token);
		const scope = await verify();
		if (options?.preview) {
			checkLimit(limiters.previewSession, `${p.projectInstanceId}:${sessionId}`);
			checkLimit(limiters.previewProject, p.projectInstanceId);
		}
		checkLimit(limiters.session, `${p.projectInstanceId}:${sessionId}`);
		checkLimit(limiters.project, p.projectInstanceId);
		if (accountOnly && scope.entityId !== undefined)
			throw new BillingError("Account session required", "CUSTOMER_SESSION_SCOPE", 403);
		const response = await run(p, scope).catch((error: unknown) => {
			// A trusted API error can include internal identifiers or pricing configuration.
			if (error instanceof BillingError)
				throw new BillingError("Customer billing request failed", error.code, error.status);
			throw error;
		});
		// A concurrent archive, erasure or revocation must also fence reads by external id.
		await verify();
		return response;
	}

	app.get(
		`${browser}/plans`,
		(ctx) =>
			read({ request: ctx.request, params: ctx.params, set: ctx.set }, true, (p, s) =>
				plans.list(p, s.billingAccountId, s.includePrivatePlans, ctx.query),
			),
		{
			params,
			query: planQuery,
			parse: "none",
			detail: detail("/plans", "listCustomerSessionPlans", plansResponse),
		},
	);
	app.post(
		`${browser}/plans/preview`,
		(ctx) =>
			read(
				{ request: ctx.request, params: ctx.params, set: ctx.set },
				true,
				(p, s) => plans.preview(p, s.billingAccountId, s.includePrivatePlans, ctx.body),
				{ preview: true },
			),
		{
			params,
			query: empty,
			body: planBody,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: detail("/plans/preview", "previewCustomerSessionPlan", planPreviewResponse, "POST"),
		},
	);
	app.get(
		`${browser}/summary`,
		(ctx) =>
			read({ request: ctx.request, params: ctx.params, set: ctx.set }, true, async (p, s) => {
				const snapshot = await repo.getCustomerBillingSummary(p, s.billingAccountId);
				const { entitlements } = await repo.getEntitlementSnapshot(p, s.billingAccountId);
				return summaryResponse.parse({ success: true, data: { ...snapshot, entitlements } });
			}),
		{
			params,
			query: empty,
			parse: "none",
			detail: detail("/summary", "getCustomerSessionSummary", summaryResponse),
		},
	);
	app.get(
		`${browser}/invoices`,
		(ctx) =>
			read({ request: ctx.request, params: ctx.params, set: ctx.set }, true, async (p, s) => {
				const { limit, status, cursor } = ctx.query;
				const page = await repo.listInvoices(p, {
					billingAccountId: s.billingAccountId,
					limit,
					status,
					cursor: parseInvoiceCursor(cursor),
				});
				return invoices.parse({
					success: true,
					data: page.items,
					pagination: { nextCursor: page.nextCursor ? encodeInvoiceCursor(page.nextCursor) : null },
				});
			}),
		{
			params,
			query: invoicesQuerySchema,
			parse: "none",
			detail: detail("/invoices", "listCustomerSessionInvoices", invoices),
		},
	);
	app.get(
		`${browser}/usage/events`,
		(ctx) =>
			read({ request: ctx.request, params: ctx.params, set: ctx.set }, false, async (p, s) => {
				const { limit, operation, featureKey } = ctx.query;
				const page = await repo.listUsageEvents(p, {
					...s,
					limit,
					operation,
					featureKey,
					...parseUsageEventsRangeAndCursor(ctx.query),
				});
				return events.parse({
					success: true,
					data: page.items,
					pagination: { nextCursor: page.nextCursor ? encodeUsageCursor(page.nextCursor) : null },
				});
			}),
		{
			params,
			query: usageEventsQuerySchema.pick({ ...filters, operation: true }),
			parse: "none",
			detail: detail("/usage/events", "listCustomerSessionEvents", events),
		},
	);
	app.get(
		`${browser}/usage/series`,
		(ctx) =>
			read({ request: ctx.request, params: ctx.params, set: ctx.set }, false, async (p, s) => {
				const input = seriesInput(s.billingAccountId, {
					...ctx.query,
					limit: ctx.query.limit ?? 100,
					entityId: s.entityId,
				});
				return series.parse(seriesResponse(input, await repo.getUsageSeries(p, input)));
			}),
		{
			params,
			query: usageSeriesQuerySchema.pick({ ...filters, interval: true }),
			parse: "none",
			detail: detail("/usage/series", "getCustomerSessionSeries", series),
		},
	);
	app.post(
		`${browser}/usage/check`,
		(ctx) =>
			read({ request: ctx.request, params: ctx.params, set: ctx.set }, false, async (p, s) => {
				const result = await repo.usageApi.check(p, {
					...ctx.body,
					billingAccountId: s.billingAccountId,
					entityId: s.entityId,
				});
				return check.parse({ success: true, data: result });
			}),
		{
			params,
			query: empty,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			body: checkBodySchema.pick({ featureId: true, value: true, dimensions: true }),
			detail: detail("/usage/check", "checkCustomerSessionUsage", check, "POST"),
		},
	);
}
