import { z } from "zod";
import {
	paginationSchema,
	parseBillingAccountIdParam,
	parseCatalogStoreProductListQuery,
	parseCatalogStoreProductListQuerySchema,
	parseCustomerIdParam,
	parseCustomerProjectionJobListQuery,
	parseCustomerPurchaseListQuery,
	parseCustomerSearchQuery,
	parseCustomerSearchQuerySchema,
	parseCustomerStoreEventListQuery,
	parseCustomerSubscriptionListQuery,
	parseEventIdParam,
	parseProjectionJobListQuery,
	parseProjectionJobListQuerySchema,
	parsePurchaseListQuery,
	parsePurchaseListQuerySchema,
	parseStatsSummaryQuery,
	parseStatsSummaryQuerySchema,
	parseStoreEventDetailQuery,
	parseStoreEventDetailQuerySchema,
	parseStoreEventListQuery,
	parseStoreEventListQuerySchema,
	parseSubscriptionListQuery,
	parseSubscriptionListQuerySchema,
} from "../admin/query";
import type { AdminBillingReader, AdminListResult } from "../admin/types";
import { sha256Hex } from "../billing/decimal";
import { BillingError } from "../billing/errors";
import type { RecurringJobKind } from "../billing/recurring";
import { projectScopedRateLimitGuard } from "../http/rate-limit";
import { type BillingLogger, safelyLogInfo } from "../observability/logger";
import type { BillingAdminOperations } from "../operations/admin";
import { constantTimeEquals } from "../shared/constant-time-equals";
import { operationDetail } from "../shared/http";
import { operatorKeyPaths } from "../shared/operator-key-paths";
import * as responses from "./contracts/admin-responses";
import { readOnlyCredentialError } from "./credential-access";
import { privateProject, requireActor } from "./request-context";
import type { BillingElysia, PostAuthGuard } from "./types";

/** Customer-scoped lists take the customer from the path; a `customerId` query value is ignored. */
const customerScoped = { customerId: true } as const;
const billingAccountIdParamsSchema = z.object({ billingAccountId: z.string().min(1) });
const customerIdParamsSchema = z.object({ customerId: z.string().min(1) });
const eventIdParamsSchema = z.object({ eventId: z.string().min(1) });
const jobIdParamsSchema = z.object({ jobId: z.string().min(1) });

export interface AdminRoutesDependencies {
	app: BillingElysia;
	adminLimiter: { check(key: string): { allowed: boolean; remaining: number; resetAt: Date } };
	rateLimitKeyOptions: { trustProxyHeaders?: boolean };
	operatorApiKey: string | null;
	renderMetrics: () => Promise<string>;
	billingLogger: BillingLogger;
	getAdminBillingReader: () => AdminBillingReader | null;
	adminOperations: BillingAdminOperations | null;
	registerPostAuthGuard: (guard: PostAuthGuard) => void;
}

export function registerAdminRoutes({
	app,
	adminLimiter,
	rateLimitKeyOptions,
	operatorApiKey,
	renderMetrics,
	billingLogger,
	getAdminBillingReader,
	adminOperations,
	registerPostAuthGuard,
}: AdminRoutesDependencies): void {
	registerPostAuthGuard(
		projectScopedRateLimitGuard({
			limiter: adminLimiter,
			matches: (p) => p.startsWith("/v1/admin/"),
			trustProxyHeaders: rateLimitKeyOptions.trustProxyHeaders,
		}),
	);
	registerPostAuthGuard(operatorApiKeyGuard(operatorApiKey, operatorKeyPaths.admin));

	app.get(
		"/v1/admin/metrics",
		async () =>
			new Response(await renderMetrics(), {
				headers: { "content-type": "text/plain; version=0.0.4" },
			}),
		{
			detail: operationDetail({
				operationId: "getV1AdminMetrics",
				tags: ["admin"],
				path: "/v1/admin/metrics",
				responses: { 200: z.string() },
				contentType: "text/plain",
			}),
		},
	);

	app.get(
		"/v1/admin/customers/search",
		async ({ request, project }) => {
			const input = parseCustomerSearchQuery(queryParams(request));
			const result = await requireAdminBillingReader(getAdminBillingReader()).searchCustomers(
				privateProject(project),
				input,
			);
			return adminListResponse(result);
		},
		{
			detail: operationDetail({
				operationId: "getV1AdminCustomersSearch",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/customers/search",
				request: { query: parseCustomerSearchQuerySchema },
				responses: { 200: responses.getV1AdminCustomersSearchResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/customers/by-billing-account/:billingAccountId",
		async ({ params, project }) => {
			const billingAccountId = parseBillingAccountIdParam(params.billingAccountId);
			const result = await requireAdminBillingReader(
				getAdminBillingReader(),
			).getCustomerByBillingAccountId(privateProject(project), billingAccountId);
			return adminDetailResponse(result);
		},
		{
			params: billingAccountIdParamsSchema,
			detail: operationDetail({
				operationId: "getV1AdminCustomersByBillingAccountByBillingAccountId",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/customers/by-billing-account/:billingAccountId",
				responses: {
					200: responses.getV1AdminCustomersByBillingAccountByBillingAccountIdResponse200Schema,
				},
			}),
		},
	);

	app.get(
		"/v1/admin/customers/:customerId/purchases",
		async ({ params, request, project }) => {
			const input = parseCustomerPurchaseListQuery(params.customerId, queryParams(request));
			const result = await requireAdminBillingReader(getAdminBillingReader()).listPurchases(
				privateProject(project),
				input,
			);
			return adminListResponse(result);
		},
		{
			params: customerIdParamsSchema,
			detail: operationDetail({
				operationId: "getV1AdminCustomersByCustomerIdPurchases",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/customers/:customerId/purchases",
				request: { query: parsePurchaseListQuerySchema.omit(customerScoped) },
				responses: { 200: responses.getV1AdminCustomersByCustomerIdPurchasesResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/customers/:customerId/subscriptions",
		async ({ params, request, project }) => {
			const input = parseCustomerSubscriptionListQuery(params.customerId, queryParams(request));
			const result = await requireAdminBillingReader(getAdminBillingReader()).listSubscriptions(
				privateProject(project),
				input,
			);
			return adminListResponse(result);
		},
		{
			params: customerIdParamsSchema,
			detail: operationDetail({
				operationId: "getV1AdminCustomersByCustomerIdSubscriptions",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/customers/:customerId/subscriptions",
				request: { query: parseSubscriptionListQuerySchema.omit(customerScoped) },
				responses: { 200: responses.getV1AdminCustomersByCustomerIdSubscriptionsResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/customers/:customerId/store-events",
		async ({ params, request, project }) => {
			const input = parseCustomerStoreEventListQuery(params.customerId, queryParams(request));
			const result = await requireAdminBillingReader(getAdminBillingReader()).listStoreEvents(
				privateProject(project),
				input,
			);
			return adminListResponse(result);
		},
		{
			params: customerIdParamsSchema,
			detail: operationDetail({
				operationId: "getV1AdminCustomersByCustomerIdStoreEvents",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/customers/:customerId/store-events",
				request: { query: parseStoreEventListQuerySchema.omit(customerScoped) },
				responses: { 200: responses.getV1AdminCustomersByCustomerIdStoreEventsResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/customers/:customerId/projection-jobs",
		async ({ params, request, project }) => {
			const input = parseCustomerProjectionJobListQuery(params.customerId, queryParams(request));
			const result = await requireAdminBillingReader(getAdminBillingReader()).listProjectionJobs(
				privateProject(project),
				input,
			);
			return adminListResponse(result);
		},
		{
			params: customerIdParamsSchema,
			detail: operationDetail({
				operationId: "getV1AdminCustomersByCustomerIdProjectionJobs",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/customers/:customerId/projection-jobs",
				request: { query: parseProjectionJobListQuerySchema.omit(customerScoped) },
				responses: {
					200: responses.getV1AdminCustomersByCustomerIdProjectionJobsResponse200Schema,
				},
			}),
		},
	);

	app.get(
		"/v1/admin/customers/:customerId",
		async ({ params, project }) => {
			const customerId = parseCustomerIdParam(params.customerId);
			const result = await requireAdminBillingReader(getAdminBillingReader()).getCustomerById(
				privateProject(project),
				customerId,
			);
			return adminDetailResponse(result);
		},
		{
			params: customerIdParamsSchema,
			detail: operationDetail({
				operationId: "getV1AdminCustomersByCustomerId",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/customers/:customerId",
				responses: { 200: responses.getV1AdminCustomersByCustomerIdResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/purchases",
		async ({ request, project }) => {
			const input = parsePurchaseListQuery(queryParams(request));
			const result = await requireAdminBillingReader(getAdminBillingReader()).listPurchases(
				privateProject(project),
				input,
			);
			return adminListResponse(result);
		},
		{
			detail: operationDetail({
				operationId: "getV1AdminPurchases",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/purchases",
				request: { query: parsePurchaseListQuerySchema },
				responses: { 200: responses.getV1AdminPurchasesResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/subscriptions",
		async ({ request, project }) => {
			const input = parseSubscriptionListQuery(queryParams(request));
			const result = await requireAdminBillingReader(getAdminBillingReader()).listSubscriptions(
				privateProject(project),
				input,
			);
			return adminListResponse(result);
		},
		{
			detail: operationDetail({
				operationId: "getV1AdminSubscriptions",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/subscriptions",
				request: { query: parseSubscriptionListQuerySchema },
				responses: { 200: responses.getV1AdminSubscriptionsResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/store-events",
		async ({ request, project }) => {
			const input = parseStoreEventListQuery(queryParams(request));
			const result = await requireAdminBillingReader(getAdminBillingReader()).listStoreEvents(
				privateProject(project),
				input,
			);
			return adminListResponse(result);
		},
		{
			detail: operationDetail({
				operationId: "getV1AdminStoreEvents",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/store-events",
				request: { query: parseStoreEventListQuerySchema },
				responses: { 200: responses.getV1AdminStoreEventsResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/store-events/:eventId",
		async ({ params, request, project, credentialAccess }) => {
			const scopedProject = privateProject(project);
			const eventId = parseEventIdParam(params.eventId);
			const detailQuery = parseStoreEventDetailQuery(queryParams(request));
			// Raw provider payloads carry more than the normalized event; a read-only key never gets them.
			if (detailQuery.includeRawPayload && credentialAccess !== "full") {
				throw readOnlyCredentialError();
			}
			if (detailQuery.includeRawPayload) {
				safelyLogInfo(billingLogger, "Billing admin raw store event payload read", {
					projectKey: scopedProject.projectInstanceKey,
					eventId,
				});
			}
			const result = await requireAdminBillingReader(getAdminBillingReader()).getStoreEvent(
				scopedProject,
				{
					eventId,
					includeRawPayload: detailQuery.includeRawPayload,
				},
			);
			return adminDetailResponse(result);
		},
		{
			params: eventIdParamsSchema,
			detail: operationDetail({
				operationId: "getV1AdminStoreEventsByEventId",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/store-events/:eventId",
				request: { query: parseStoreEventDetailQuerySchema },
				responses: { 200: responses.getV1AdminStoreEventsByEventIdResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/projection-jobs",
		async ({ request, project }) => {
			const input = parseProjectionJobListQuery(queryParams(request));
			const result = await requireAdminBillingReader(getAdminBillingReader()).listProjectionJobs(
				privateProject(project),
				input,
			);
			return adminListResponse(result);
		},
		{
			detail: operationDetail({
				operationId: "getV1AdminProjectionJobs",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/projection-jobs",
				request: { query: parseProjectionJobListQuerySchema },
				responses: { 200: responses.getV1AdminProjectionJobsResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/catalog/products",
		async ({ query, project }) => {
			const input = { limit: query.limit, cursor: query.cursor ?? null };
			const result = await requireAdminBillingReader(getAdminBillingReader()).listCatalogProducts(
				privateProject(project),
				input,
			);
			return adminListResponse(result);
		},
		{
			query: paginationSchema,
			detail: operationDetail({
				operationId: "getV1AdminCatalogProducts",
				tags: ["admin"],
				path: "/v1/admin/catalog/products",
				responses: { 200: responses.getV1AdminCatalogProductsResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/stats/summary",
		async ({ request, project }) => {
			const input = parseStatsSummaryQuery(queryParams(request));
			const result = await requireAdminBillingReader(getAdminBillingReader()).getStatsSummary(
				privateProject(project),
				input,
			);
			return adminDetailResponse(result);
		},
		{
			detail: operationDetail({
				operationId: "getV1AdminStatsSummary",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/stats/summary",
				request: { query: parseStatsSummaryQuerySchema },
				responses: { 200: responses.getV1AdminStatsSummaryResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/catalog/store-products",
		async ({ request, project }) => {
			const input = parseCatalogStoreProductListQuery(queryParams(request));
			const result = await requireAdminBillingReader(
				getAdminBillingReader(),
			).listCatalogStoreProducts(privateProject(project), input);
			return adminListResponse(result);
		},
		{
			detail: operationDetail({
				operationId: "getV1AdminCatalogStoreProducts",
				tags: ["admin"],
				path: "/v1/admin/catalog/store-products",
				request: { query: parseCatalogStoreProductListQuerySchema },
				responses: { 200: responses.getV1AdminCatalogStoreProductsResponse200Schema },
			}),
		},
	);

	app.post(
		"/v1/admin/store-events/:eventId/replay",
		async ({ params, project, request }) => {
			const actorDigest = sha256Hex(requireActor(request.headers));
			const scopedProject = privateProject(project);
			const eventId = params.eventId;
			safelyLogInfo(billingLogger, "Billing admin store event replay requested", {
				actorDigest,
				projectKey: scopedProject.projectInstanceKey,
				eventId,
			});
			const result = await requireBillingAdminOperations(adminOperations).replayStoreEvent(
				scopedProject,
				eventId,
			);
			return { success: true, data: result };
		},
		{
			parse: "none",
			params: eventIdParamsSchema,
			detail: operationDetail({
				operationId: "postV1AdminStoreEventsByEventIdReplay",
				tags: ["admin"],
				path: "/v1/admin/store-events/:eventId/replay",
				responses: { 200: responses.postV1AdminStoreEventsByEventIdReplayResponse200Schema },
			}),
		},
	);

	app.post(
		"/v1/admin/reconciliation/subscriptions/run",
		async ({ project, request }) => {
			const actorDigest = sha256Hex(requireActor(request.headers));
			const scopedProject = privateProject(project);
			safelyLogInfo(billingLogger, "Billing admin subscription reconciliation requested", {
				actorDigest,
				projectKey: scopedProject.projectInstanceKey,
			});
			const result =
				await requireBillingAdminOperations(adminOperations).runSubscriptionReconciliation();
			return { success: true, data: result };
		},
		{
			parse: "none",
			detail: operationDetail({
				operationId: "postV1AdminReconciliationSubscriptionsRun",
				tags: ["admin"],
				path: "/v1/admin/reconciliation/subscriptions/run",
				responses: { 200: responses.postV1AdminReconciliationSubscriptionsRunResponse200Schema },
			}),
		},
	);

	app.post(
		"/v1/admin/projection-jobs/:jobId/retry",
		async ({ params, project, request }) => {
			const actorDigest = sha256Hex(requireActor(request.headers));
			const scopedProject = privateProject(project);
			const jobId = params.jobId;
			safelyLogInfo(billingLogger, "Billing admin projection retry requested", {
				actorDigest,
				projectKey: scopedProject.projectInstanceKey,
				jobId,
			});
			const result = await requireBillingAdminOperations(adminOperations).retryProjectionSyncJob(
				scopedProject,
				jobId,
			);
			return { success: true, data: result };
		},
		{
			parse: "none",
			params: jobIdParamsSchema,
			detail: operationDetail({
				operationId: "postV1AdminProjectionJobsByJobIdRetry",
				tags: ["admin"],
				path: "/v1/admin/projection-jobs/:jobId/retry",
				responses: { 200: responses.postV1AdminProjectionJobsByJobIdRetryResponse200Schema },
			}),
		},
	);

	const retryRecurringJob = async (
		project: Parameters<typeof privateProject>[0],
		jobKind: RecurringJobKind,
		jobId: string,
		headers: Headers,
	) => {
		const actorDigest = sha256Hex(requireActor(headers));
		const scopedProject = privateProject(project);
		safelyLogInfo(billingLogger, "Billing admin recurring job retry requested", {
			actorDigest,
			projectKey: scopedProject.projectInstanceKey,
			jobKind,
			jobId,
		});
		const result = await requireBillingAdminOperations(adminOperations).retryRecurringJob(
			scopedProject,
			jobKind,
			jobId,
		);
		return { success: true, data: result };
	};

	app.post(
		"/v1/admin/subscription-changes/:changeId/retry",
		({ params, project, request }) =>
			retryRecurringJob(project, "subscription-change", params.changeId, request.headers),
		{
			parse: "none",
			params: z.object({ changeId: z.string().min(1) }),
			detail: operationDetail({
				operationId: "postV1AdminSubscriptionChangesByChangeIdRetry",
				tags: ["admin"],
				path: "/v1/admin/subscription-changes/:changeId/retry",
				responses: {
					200: responses.postV1AdminSubscriptionChangesByChangeIdRetryResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/admin/usage-invoice-periods/:periodId/retry",
		({ params, project, request }) =>
			retryRecurringJob(project, "usage-invoice-period", params.periodId, request.headers),
		{
			parse: "none",
			params: z.object({ periodId: z.string().min(1) }),
			detail: operationDetail({
				operationId: "postV1AdminUsageInvoicePeriodsByPeriodIdRetry",
				tags: ["admin"],
				path: "/v1/admin/usage-invoice-periods/:periodId/retry",
				responses: {
					200: responses.postV1AdminUsageInvoicePeriodsByPeriodIdRetryResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/admin/usage-invoice-adjustments/:adjustmentId/retry",
		({ params, project, request }) =>
			retryRecurringJob(project, "usage-invoice-adjustment", params.adjustmentId, request.headers),
		{
			parse: "none",
			params: z.object({ adjustmentId: z.string().min(1) }),
			detail: operationDetail({
				operationId: "postV1AdminUsageInvoiceAdjustmentsByAdjustmentIdRetry",
				tags: ["admin"],
				path: "/v1/admin/usage-invoice-adjustments/:adjustmentId/retry",
				responses: {
					200: responses.postV1AdminUsageInvoiceAdjustmentsByAdjustmentIdRetryResponse200Schema,
				},
			}),
		},
	);
}

export function operatorApiKeyGuard(
	operatorApiKey: string | null,
	matches: (path: string) => boolean,
): PostAuthGuard {
	return {
		matches,
		stage: "authorize",
		guard({ request }) {
			if (operatorApiKey === null) {
				throw new BillingError(
					"Billing operator key is not configured",
					"BILLING_OPERATOR_NOT_CONFIGURED",
					501,
				);
			}

			// The project credential was accepted, so a missing or wrong operator key is a 403: a 401
			// would carry a Bearer challenge for the credential that already passed.
			if (
				!constantTimeEquals(request.headers.get("x-billing-operator-key") ?? "", operatorApiKey)
			) {
				throw new BillingError("Invalid billing operator key", "BILLING_OPERATOR_KEY_INVALID", 403);
			}
		},
	};
}

function queryParams(request: Request): URLSearchParams {
	return new URL(request.url).searchParams;
}

function adminDetailResponse<T>(data: T): { success: true; data: T } {
	return { success: true, data };
}

function adminListResponse<T>(result: AdminListResult<T>): {
	success: true;
	data: T[];
	pagination: { nextCursor: string | null };
} {
	return {
		success: true,
		data: result.items,
		pagination: { nextCursor: result.nextCursor },
	};
}

function requireAdminBillingReader(reader: AdminBillingReader | null): AdminBillingReader {
	if (reader === null) {
		throw new BillingError(
			"Billing admin reader is not configured",
			"BILLING_ADMIN_NOT_CONFIGURED",
			501,
		);
	}

	return reader;
}

function requireBillingAdminOperations(
	adminOperations: BillingAdminOperations | null,
): BillingAdminOperations {
	if (adminOperations === null) {
		throw new BillingError(
			"Billing admin operations are not configured",
			"BILLING_ADMIN_NOT_CONFIGURED",
			501,
		);
	}

	return adminOperations;
}
