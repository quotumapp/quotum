import { Elysia } from "elysia";
import type { AdminBillingReader } from "./admin/types";
import { registerAdminRoutes } from "./app/admin-routes";
import { registerAffiliateRoutes } from "./app/affiliate-routes";
import { registerBalanceAdjustmentRoutes } from "./app/balance-adjustment-routes";
import { registerCapabilityRoutes } from "./app/capability-routes";
import { registerCatalogRoutes } from "./app/catalog-routes";
import { registerControlsRoutes } from "./app/controls-routes";
import { createCredentialAccessGate } from "./app/credential-access";
import { registerCustomerErasureRoutes } from "./app/customer-erasure-routes";
import { registerCustomerManagementRoutes } from "./app/customer-management-routes";
import { registerCustomerRoutes } from "./app/customer-routes";
import {
	customerSessionCorsHeaders,
	registerCustomerReads,
	registerSessionManagement,
} from "./app/customer-session-routes";
import { registerInsightsRoutes } from "./app/insights-routes";
import { registerInvoiceRoutes } from "./app/invoice-routes";
import { registerMeteringRoutes } from "./app/metering-routes";
import { registerPlanChangeRoutes } from "./app/plan-change-routes";
import { registerPlanCheckoutRoutes } from "./app/plan-checkout-routes";
import { registerPlanRoutes } from "./app/plan-routes";
import { registerPromotionRoutes } from "./app/promotion-routes";
import { registerProviderCustomerUnlinkRoutes } from "./app/provider-customer-unlink-routes";
import { registerProviderOperationRoutes } from "./app/provider-operation-routes";
import {
	projectProviderServiceResolver,
	requireApplePromotionSigner,
} from "./app/provider-services";
import { registerPurchaseRoutes } from "./app/purchase-routes";
import { registerReferralRoutes } from "./app/referral-routes";
import { registerRefundRoutes } from "./app/refund-routes";
import { registerRenewalChangeRoutes } from "./app/renewal-change-routes";
import {
	projectSelectorRejectedError,
	queryHasCallerProjectSelector,
	urlHasEncodedNul,
} from "./app/request-context";
import { registerScheduleRoutes } from "./app/schedule-routes";
import { registerTrialRoutes } from "./app/trial-routes";
import type {
	AppDependencies as CreateAppDependencies,
	PostAuthGuard,
	PreAuthGate,
	PreAuthGateInput,
	RequestObserver,
} from "./app/types";
import { registerUsageReceiptRoutes } from "./app/usage-receipt-routes";
import { registerWebhookEndpointRoutes } from "./app/webhook-endpoint-routes";
import { registerWebhookRoutes } from "./app/webhook-routes";
import type { AffiliateServiceLike } from "./billing/affiliates";
import { EntitlementService } from "./billing/entitlements";
import {
	BillingError,
	classifyBillingError,
	InvalidRequestError,
	isBillingError,
} from "./billing/errors";
import { MeteringService } from "./billing/metering";
import { PostgresProjectInstanceContextResolver } from "./composition/project-instance-persistence";
import { lazyWebhookSecretSealer } from "./composition/webhook-secrets";
import { AdminBillingRepository } from "./db/admin-repository";
import { checkPostgresHealth, db as invoiceDb } from "./db/client";
import { BillingRepository } from "./db/repository";
import { WebhookEndpointService } from "./events/service";
import { registerOperationalRoutes } from "./http/operational-routes";
import {
	createFixedWindowRateLimiter,
	RateLimitExceeded,
	type RateLimitServer,
	rateLimitedBody,
	rateLimitHeaders,
	rateLimitResponse,
	requestIp,
} from "./http/rate-limit";
import { createNoopBillingLogger, safelyLogError, safelyLogWarn } from "./observability/logger";
import {
	createInMemoryBillingMetrics,
	safelyIncrementBillingMetric,
} from "./observability/metrics";
import { createPrometheusMetricsRenderer } from "./observability/prometheus-metrics";
import { noRuntimeConnections as noInvoiceConnections } from "./projects/connections";
import {
	isTenantTrafficEligible,
	type ProjectInstanceContext,
	type ProjectInstanceContextResolver,
} from "./projects/context";
import { createProviderCapabilityReads } from "./providers/capability-reads";
import { createProviderRegistry } from "./providers/registry";
import { StripeInvoicing } from "./providers/stripe/invoicing";
import { DEFAULT_BODY_LIMIT_BYTES, isBodyTooLarge } from "./shared/body-limit";
import type { CredentialAccess } from "./shared/credential-access";
import {
	type ErrorEnvelopeBody,
	HTTP_APP_CONFIG,
	LENIENT_JSON_PARSE,
	lenientJsonParser,
	routedPath,
} from "./shared/http";
import { describeRequestIssues, type RequestIssue, requestIssues } from "./shared/request-issues";
import { routeMethodIndex } from "./shared/route-methods";

export type { AppDependencies } from "./app/types";

const WEBHOOK_PATH_PATTERN = /^\/v1\/projects\/[^/]+\/webhooks\/(apple|google|stripe|paddle)$/;

/** Webhook requests one client IP may send per window, as a multiple of the per-project limit. */
const WEBHOOK_CLIENT_LIMIT_MULTIPLIER = 10;

const requestIds = new WeakMap<Request, string>();

function aggregateV1RateLimitGate(
	limiter: {
		check(key: string): { allowed: boolean; remaining: number; resetAt: Date };
	},
	trustProxyHeaders?: boolean,
): PreAuthGate {
	return {
		matches: (path) => path.startsWith("/v1/") && !WEBHOOK_PATH_PATTERN.test(path),
		gate({ request, server }: PreAuthGateInput) {
			// This aggregate guard is intentionally looser than any individual downstream policy.
			const result = limiter.check(requestIp({ request, server }, { trustProxyHeaders }));
			if (!result.allowed) {
				return rateLimitResponse(result);
			}
			return undefined;
		},
	};
}

export function createApp({
	invoicing,
	env,
	connections,
	entitlementService,
	meteringService,
	usageApiService,
	controlsEnterpriseService,
	promotionService,
	trialService,
	affiliateService,
	referralService,
	balanceAdjustmentService,
	providerCustomerUnlinkService,
	customerErasureService,
	webhookEndpointService,
	catalogControlPlane,
	catalogBindings,
	billingInsightsService,
	appleStoreKitService,
	googlePlayBillingService,
	stripeBillingService,
	projectProviderServices,
	providerRegistry: sharedProviderRegistry,
	providerCapabilityReads,
	commercialPreviewReader,
	providerOperationStore,
	refundStore,
	providerOperationReconciler,
	adminBillingReader,
	adminOperations,
	logger,
	metrics,
	readinessCheck,
	requestObservabilityMiddleware,
	projectContextResolver,
}: CreateAppDependencies) {
	if (
		sharedProviderRegistry !== undefined &&
		(appleStoreKitService !== undefined ||
			googlePlayBillingService !== undefined ||
			stripeBillingService !== undefined ||
			projectProviderServices !== undefined)
	) {
		throw new Error("createApp accepts either a provider registry or provider services, not both");
	}
	const app = new Elysia(HTTP_APP_CONFIG);
	const billingLogger = logger ?? createNoopBillingLogger();
	const billingMetrics = metrics ?? createInMemoryBillingMetrics();
	const renderMetrics = createPrometheusMetricsRenderer(billingMetrics);
	let repository: BillingRepository | null = null;
	const getRepository = () => {
		repository ??= new BillingRepository();
		return repository;
	};
	const service = entitlementService ?? new EntitlementService(getRepository());
	let defaultMeteringService: MeteringService | null = null;
	const getMeteringService = () => {
		if (meteringService !== undefined) {
			return meteringService;
		}
		defaultMeteringService ??= new MeteringService(getRepository());
		return defaultMeteringService;
	};
	const catalogService = catalogControlPlane ?? {
		getPublished: (...args: Parameters<BillingRepository["getPublishedCatalog"]>) =>
			getRepository().getPublishedCatalog(...args),
		preview: (...args: Parameters<BillingRepository["previewCatalog"]>) =>
			getRepository().previewCatalog(...args),
		publish: (...args: Parameters<BillingRepository["publishCatalog"]>) =>
			getRepository().publishCatalog(...args),
	};
	const controlsService = controlsEnterpriseService ?? getRepository().controlsEnterprise;
	const providerRegistry =
		sharedProviderRegistry ??
		createProviderRegistry({
			connections,
			getRepository,
			overrides: projectProviderServices,
			legacyServices: {
				appleStoreKitService,
				googlePlayBillingService,
				stripeBillingService,
			},
			logger: billingLogger,
		});
	const providerServices = projectProviderServiceResolver(providerRegistry);
	const capabilityReads =
		providerCapabilityReads ??
		createProviderCapabilityReads({
			registry: providerRegistry,
			facts: {
				getAvailableActionFacts: (...args) => getRepository().getAvailableActionFacts(...args),
			},
		});
	let adminRepository: AdminBillingRepository | null = null;
	const getAdminBillingReader = (): AdminBillingReader | null => {
		if (adminBillingReader !== undefined) {
			return adminBillingReader;
		}

		adminRepository ??= new AdminBillingRepository({
			providerReconciliationStaleAfterMs: env.providerReconciliationStaleAfterMs,
		});
		return adminRepository;
	};
	const contextResolver = projectContextResolver ?? new PostgresProjectInstanceContextResolver();
	const checkReady = readinessCheck ?? checkPostgresHealth;
	const rateLimitKeyOptions = { trustProxyHeaders: env.rateLimit.trustProxyHeaders };

	const preAuthGates: PreAuthGate[] = [];
	const registerPreAuthGate = (gate: PreAuthGate): void => {
		preAuthGates.push(gate);
	};
	const postAuthGuards: PostAuthGuard[] = [];
	const registerPostAuthGuard = (guard: PostAuthGuard): void => {
		if (guard.stage === "authorize") {
			postAuthGuards.push(guard);
			return;
		}
		// Limiters go ahead of every credential check registered so far.
		const firstAuthorizer = postAuthGuards.findIndex((existing) => existing.stage === "authorize");
		postAuthGuards.splice(
			firstAuthorizer === -1 ? postAuthGuards.length : firstAuthorizer,
			0,
			guard,
		);
	};
	const requestObservers: RequestObserver[] = [];
	const registerRequestObserver = (observer: RequestObserver): void => {
		requestObservers.push(observer);
	};
	const observedRequests = new WeakMap<
		Request,
		{ observers: RequestObserver[]; path: string; startedAt: number }
	>();
	const finishObservedRequest = (request: Request, result: "completed" | "failed"): void => {
		const observed = observedRequests.get(request);
		if (observed === undefined) return;
		observedRequests.delete(request);
		const durationMs = performance.now() - observed.startedAt;
		for (const observer of observed.observers) {
			try {
				observer.finish({ path: observed.path, durationMs, result });
			} catch {
				// Observers are telemetry; they must never change the response.
			}
		}
	};

	app.parser(LENIENT_JSON_PARSE, lenientJsonParser);
	const routeMethods = routeMethodIndex(() => app.routes);

	if (requestObservabilityMiddleware !== undefined) {
		app.use(requestObservabilityMiddleware);
	}

	app.onRequest((context) => {
		const { request, set, server } = context;
		const requestId =
			requestIdFromHeader(request.headers.get("x-request-id")) ?? crypto.randomUUID();
		requestIds.set(request, requestId);
		set.headers["x-request-id"] = requestId;
		// Billing state is per caller and changes with every write: no shared or browser cache may
		// keep a response, and JSON must never be sniffed as another type.
		set.headers["cache-control"] = "no-store";
		set.headers["x-content-type-options"] = "nosniff";

		const path = routedPath(context);
		// Without a usable Host, Bun hands over a relative URL that `new URL()` cannot parse, and
		// every later step would fail on it. Health checks stay open: some probes send no Host.
		if (path.startsWith("/v1/") && !URL.canParse(request.url)) {
			return billingJsonResponse(request, 400, {
				success: false,
				error: { code: "INVALID_REQUEST", message: "Request must carry a valid Host header" },
			});
		}
		// Bodies are read as the bytes sent; a compressed body would only fail validation later.
		if (
			path.startsWith("/v1/") &&
			request.method !== "GET" &&
			request.method !== "HEAD" &&
			encodedBody(request.headers.get("content-encoding"))
		) {
			return billingJsonResponse(request, 415, {
				success: false,
				error: {
					code: "UNSUPPORTED_CONTENT_ENCODING",
					message: "Send the request body without a Content-Encoding",
				},
			});
		}
		if (
			path.startsWith("/v1/") &&
			request.method !== "GET" &&
			request.method !== "HEAD" &&
			oversizedContentLength(request.headers.get("content-length"))
		) {
			return billingJsonResponse(request, 413, {
				success: false,
				error: { code: "REQUEST_BODY_TOO_LARGE", message: "Request body is too large" },
			});
		}
		// A path segment or query value decoding to NUL would reach SQL, which cannot store it.
		if (path.startsWith("/v1/") && urlHasEncodedNul(request.url)) {
			return billingJsonResponse(request, 400, {
				success: false,
				error: { code: "INVALID_REQUEST", message: "Request URL must not contain NUL characters" },
			});
		}

		const rateLimitServer = (server ?? null) as RateLimitServer | null;
		for (const gate of preAuthGates) {
			if (!gate.matches(path)) {
				continue;
			}
			const rejection = gate.gate({ request, path, server: rateLimitServer, set });
			if (rejection !== undefined) {
				return gateRejection(request, rejection);
			}
		}
		return undefined;
	});

	app.onError(async (context) => {
		const { request, error, set, code } = context;
		finishObservedRequest(request, "failed");
		const requestId = requestIds.get(request) ?? "";
		const headers: Record<string, string> = {};
		if (requestId !== "") {
			headers["x-request-id"] = requestId;
		}
		const errorPath = routedPath(context);
		const preHandlerCors =
			errorPath.startsWith("/v1/customer-sessions/") &&
			(isBodyTooLarge(error) ||
				isBodyTooLarge((error as { cause?: unknown })?.cause) ||
				code === "VALIDATION" ||
				(typeof code === "string" && code === "PARSE"));
		if (preHandlerCors) {
			const cors = await customerSessionCorsHeaders(getRepository(), request, errorPath);
			Object.assign(headers, cors);
			Object.assign(set.headers, cors);
		}

		if (isBodyTooLarge(error) || isBodyTooLarge((error as { cause?: unknown })?.cause)) {
			return billingJsonResponse(
				request,
				413,
				{
					success: false,
					error: { code: "REQUEST_BODY_TOO_LARGE", message: "Request body is too large" },
				},
				headers,
			);
		}

		if (code === "VALIDATION" || (typeof code === "string" && code === "PARSE")) {
			set.status = 400;
			const refused = code === "VALIDATION" ? schemaIssues(error) : null;
			return billingJsonResponse(
				request,
				400,
				{
					success: false,
					error: {
						code: "INVALID_REQUEST",
						message:
							refused === null
								? "Request validation failed"
								: describeRequestIssues("Request validation failed", refused.issues, refused.total),
						...(refused === null ? {} : { details: { issues: refused.issues } }),
					},
				},
				headers,
			);
		}

		if (error instanceof RateLimitExceeded) {
			Object.assign(set.headers, rateLimitHeaders(error.result));
			return billingJsonResponse(request, 429, rateLimitedBody(error.result), headers);
		}

		if (code === "NOT_FOUND" && !isBillingError(error)) {
			const allowed = routeMethods.allowed(
				URL.parse(request.url, "http://unknown.invalid")?.pathname ?? "/",
			);
			if (allowed.length > 0) {
				return billingJsonResponse(
					request,
					405,
					{
						success: false,
						error: {
							code: "METHOD_NOT_ALLOWED",
							message: `This route accepts ${allowed.join(", ")}`,
						},
					},
					{ ...headers, allow: allowed.join(", ") },
				);
			}
			return billingJsonResponse(
				request,
				404,
				{ success: false, error: { code: "NOT_FOUND", message: "Route not found" } },
				headers,
			);
		}

		const classified = classifyBillingError(error);
		// The error handler must never throw itself, whatever URL the request carried.
		const pathname = URL.parse(request.url, "http://unknown.invalid")?.pathname ?? "/";
		const routeGroup = routeGroupForPath(pathname);
		if (
			classified.code === "METERING_CONFIGURATION_ERROR" &&
			classified.details?.reason === "mixed_scope"
		) {
			// A declared-scope mix reached metering despite the publication and purchase guards: the
			// operator has to migrate or cancel one of the account's subscriptions.
			safelyIncrementBillingMetric(billingMetrics, "billing_metering_mixed_scope_total", {
				route_group: routeGroup,
			});
			safelyLogError(billingLogger, "Meter limits mix declared scopes", error, {
				requestId,
				method: request.method,
				path: pathname,
				routeGroup,
				featureKey: String(classified.details.featureKey ?? ""),
				sources: JSON.stringify(classified.details.sources ?? []),
			});
		}
		if (classified.code.startsWith("CURRENCY_") || classified.code.startsWith("PRICING_"))
			safelyIncrementBillingMetric(billingMetrics, "billing_pricing_rejections_total", {
				route_group: routeGroup,
				code: classified.code,
			});
		if (classified.status >= 500) {
			safelyIncrementBillingMetric(billingMetrics, "billing_http_errors_total", {
				route_group: routeGroup,
				status: String(classified.status),
				code: classified.code,
				classification: classified.classification,
			});
			safelyLogError(billingLogger, "Billing request failed", error, {
				requestId,
				method: request.method,
				path: pathname,
				routeGroup,
				status: String(classified.status),
				code: classified.code,
				classification: classified.classification,
			});
		}
		if (classified.status === 401) {
			// RFC 9110 requires a challenge on 401; project credentials are bearer tokens.
			headers["www-authenticate"] = 'Bearer realm="quotum"';
		}
		const retryAfterSeconds = classified.details?.retryAfterSeconds;
		if (
			classified.status === 503 &&
			classified.code === "BILLING_PROVIDER_UNAVAILABLE" &&
			typeof retryAfterSeconds === "number" &&
			Number.isInteger(retryAfterSeconds) &&
			retryAfterSeconds > 0
		) {
			// The same wait as `details.retryAfterSeconds`, for clients that only read headers.
			headers["retry-after"] = String(retryAfterSeconds);
		}
		return billingJsonResponse(
			request,
			classified.status,
			{
				success: false,
				error: {
					code: classified.code,
					message: classified.message,
					...(classified.details === undefined ? {} : { details: classified.details }),
				},
			},
			headers,
		);
	});

	registerOperationalRoutes({
		app,
		readinessCheck: checkReady,
		renderMetrics,
	});

	registerWebhookRoutes({
		app,
		contextResolver,
		registerPreAuthGate,
		rateLimitKeyOptions,
		webhookLimiter: createWebhookLimiter(),
		webhookIpLimiter: createWebhookIpLimiter(),
		providerServices,
		billingMetrics,
		billingLogger,
	});

	registerPreAuthGate(
		aggregateV1RateLimitGate(createAggregateLimiter(), env.rateLimit.trustProxyHeaders),
	);

	// Dedicated browser routes authenticate a scoped session. They never receive project privileges.
	registerCustomerReads(
		app,
		getRepository(),
		contextResolver,
		{
			project: createMeteringLimiter(),
			session: createFixedWindowRateLimiter({
				windowMs: env.rateLimit.windowMs,
				limit: Math.min(env.rateLimit.meteringLimit, env.rateLimit.verifyLimit),
			}),
			previewSession: createFixedWindowRateLimiter({
				windowMs: env.rateLimit.windowMs,
				limit: Math.max(1, Math.min(env.rateLimit.adminLimit, 20)),
			}),
			previewProject: createFixedWindowRateLimiter({
				windowMs: env.rateLimit.windowMs,
				limit: env.rateLimit.verifyLimit,
			}),
		},
		providerRegistry,
	);
	const credentialAccessGate = createCredentialAccessGate(() => app.routes);

	app.derive(async ({ request, path, route, server, set }) => {
		// A customer bearer must never acquire project privileges from forwarded gateway headers.
		if (
			env.authMode === "gateway" &&
			/^Bearer\s+qs[ar]_/iu.test(request.headers.get("authorization") ?? "")
		)
			throw new BillingError("Invalid billing API key", "UNAUTHORIZED", 401);
		// Gateway mode reads no credential: the trusted gateway must state the access it granted.
		const { project, credentialAccess } =
			env.authMode === "api_key"
				? await resolveProjectFromApiKey(request, contextResolver)
				: await resolveGatewayProject(request, contextResolver);
		if (queryHasCallerProjectSelector(new URL(request.url).searchParams)) {
			throw projectSelectorRejectedError();
		}
		// Before observers and limiters: a refused read-only credential is neither a failed metering
		// operation nor a charge against the project's rate-limit budget.
		try {
			credentialAccessGate({ access: credentialAccess, method: request.method, route });
		} catch (error) {
			// A read-only key used for a write is a misconfigured tool or a leaked key being probed.
			safelyLogWarn(billingLogger, "Read-only project credential refused", {
				source: env.authMode === "api_key" ? "credential" : "gateway",
				projectKey: project.projectInstanceKey,
				method: request.method,
				route: route ?? null,
			});
			throw error;
		}
		const observers = requestObservers.filter((observer) => observer.matches(path));
		if (observers.length > 0) {
			observedRequests.set(request, { observers, path, startedAt: performance.now() });
		}
		// Path-group limiters, then operator-key guards, run here: after authentication, before request
		// validation. They match the routed path so they always describe the handler that will run.
		const rateLimitServer = (server ?? null) as RateLimitServer | null;
		for (const guard of postAuthGuards) {
			if (!guard.matches(path)) {
				continue;
			}
			await guard.guard({
				request,
				path,
				route,
				server: rateLimitServer,
				projectKey: project.projectInstanceKey,
				set: set as unknown as { headers: Record<string, string> },
			});
		}
		return { project, credentialAccess };
	});
	app.onAfterHandle(({ request }) => {
		finishObservedRequest(request, "completed");
	});

	const affiliates: AffiliateServiceLike = affiliateService ?? {
		recordAffiliateKey: (...args) => getRepository().affiliates.recordAffiliateKey(...args),
		getAffiliateSummary: (...args) => getRepository().affiliates.getAffiliateSummary(...args),
		listAffiliateCustomers: (...args) => getRepository().affiliates.listAffiliateCustomers(...args),
	};
	registerCustomerRoutes({
		app,
		commercialPreviewReader: commercialPreviewReader ?? {
			getCommercialActionPreview: (...args) => getRepository().getCommercialActionPreview(...args),
		},
		affiliates,
		verifyLimiter: createVerifyLimiter(),
		rateLimitKeyOptions,
		entitlementService: service,
		providerServices,
		billingMetrics,
		billingLogger,
		registerPostAuthGuard,
	});
	registerInvoiceRoutes({
		app,
		operatorApiKey: env.operatorApiKey,
		service:
			invoicing ??
			new StripeInvoicing(
				invoiceDb as unknown as import("./db/repository/types").TransactionalQueryExecutor,
				connections ?? noInvoiceConnections,
				env.invoiceProjects ?? [],
			),
		registerPostAuthGuard,
	});
	registerPlanRoutes(app, getRepository(), providerRegistry);
	registerPlanCheckoutRoutes(app, getRepository(), providerRegistry);
	registerPurchaseRoutes(app, getRepository(), providerRegistry, billingMetrics);
	registerRenewalChangeRoutes(app, getRepository(), providerRegistry, billingMetrics);
	registerPlanChangeRoutes(app, getRepository(), providerRegistry, billingMetrics);
	registerSessionManagement(app, getRepository(), createMeteringLimiter());
	registerInsightsRoutes({
		app,
		service: billingInsightsService ?? {
			listUsageEvents: (...args) => getRepository().listUsageEvents(...args),
			listProjectUsageEvents: (...args) => getRepository().listProjectUsageEvents(...args),
			getUsageSeries: (...args) => getRepository().getUsageSeries(...args),
			getCustomerBillingSummary: (...args) => getRepository().getCustomerBillingSummary(...args),
			listInvoices: (...args) => getRepository().listInvoices(...args),
			getInvoice: (...args) => getRepository().getInvoice(...args),
		},
	});
	registerAffiliateRoutes({ app, service: affiliates });
	registerReferralRoutes({
		app,
		operatorApiKey: env.operatorApiKey,
		service: referralService ?? {
			createProgram: (...args) => getRepository().referrals.createProgram(...args),
			getProgram: (...args) => getRepository().referrals.getProgram(...args),
			listPrograms: (...args) => getRepository().referrals.listPrograms(...args),
			archiveProgram: (...args) => getRepository().referrals.archiveProgram(...args),
			listProgramReferrals: (...args) => getRepository().referrals.listProgramReferrals(...args),
			getOrCreateCode: (...args) => getRepository().referrals.getOrCreateCode(...args),
			redeemCode: (...args) => getRepository().referrals.redeemCode(...args),
			listAccountReferrals: (...args) => getRepository().referrals.listAccountReferrals(...args),
		},
		validationLimiter: createVerifyLimiter(),
		rateLimitKeyOptions,
		registerPostAuthGuard,
	});
	registerCapabilityRoutes({ app, reads: capabilityReads });
	registerProviderOperationRoutes({
		app,
		reconcile: providerOperationReconciler,
		store: providerOperationStore ?? {
			get: (...args) => getRepository().providerOperations.get(...args),
		},
	});
	registerRefundRoutes({
		app,
		store: refundStore ?? {
			listRefundRequests: (...args) => getRepository().refundRequests.listRefundRequests(...args),
		},
	});
	const usageApi = usageApiService ?? getRepository().usageApi;
	registerUsageReceiptRoutes(app, usageApi, getRepository().customers);
	registerScheduleRoutes(app, getRepository().schedules);
	registerCustomerManagementRoutes(app, getRepository().customers);
	registerMeteringRoutes({
		app,
		meteringLimiter: createMeteringLimiter(),
		usageApi,
		rateLimitKeyOptions,
		meteringService: {
			getOperation: (...args) => getMeteringService().getOperation(...args),
			getBalance: (...args) => getMeteringService().getBalance(...args),
			check: (...args) => getMeteringService().check(...args),
			consume: (...args) => getMeteringService().consume(...args),
			reserve: (...args) => getMeteringService().reserve(...args),
			confirm: (...args) => getMeteringService().confirm(...args),
			release: (...args) => getMeteringService().release(...args),
			correct: (...args) => getMeteringService().correct(...args),
		},
		billingMetrics,
		registerPostAuthGuard,
		registerRequestObserver,
	});
	registerControlsRoutes({
		invoiceProjects: env.invoiceProjects,
		app,
		operatorApiKey: env.operatorApiKey,
		service: controlsService,
		registerPostAuthGuard,
	});
	registerAdminRoutes({
		app,
		adminLimiter: createAdminLimiter(),
		rateLimitKeyOptions,
		operatorApiKey: env.operatorApiKey,
		renderMetrics,
		billingLogger,
		getAdminBillingReader,
		adminOperations: adminOperations ?? null,
		registerPostAuthGuard,
	});
	registerCatalogRoutes({
		app,
		operatorApiKey: env.operatorApiKey,
		catalogControlPlane: catalogService,
		catalogBindings,
		registerPostAuthGuard,
	});
	registerPromotionRoutes({
		app,
		apple: {
			repository: () => getRepository().applePromotions,
			signer: async (project) =>
				requireApplePromotionSigner(await providerServices.appleStoreKitService(project)),
		},
		operatorApiKey: env.operatorApiKey,
		service: promotionService ?? getRepository().promotions,
		validationLimiter: createVerifyLimiter(),
		rateLimitKeyOptions,
		registerPostAuthGuard,
	});
	registerTrialRoutes({ app, service: trialService ?? getRepository().planGrants });
	registerBalanceAdjustmentRoutes({
		app,
		operatorApiKey: env.operatorApiKey,
		service: balanceAdjustmentService ?? getRepository().balanceAdjustments,
		registerPostAuthGuard,
	});
	registerProviderCustomerUnlinkRoutes({
		app,
		operatorApiKey: env.operatorApiKey,
		service: providerCustomerUnlinkService ?? getRepository().providerCustomerUnlinks,
		billingLogger,
		registerPostAuthGuard,
	});
	registerCustomerErasureRoutes({
		app,
		operatorApiKey: env.operatorApiKey,
		service: customerErasureService ?? getRepository().customerErasures,
		billingLogger,
		registerPostAuthGuard,
	});
	registerWebhookEndpointRoutes({
		app,
		operatorApiKey: env.operatorApiKey,
		service:
			webhookEndpointService ??
			new WebhookEndpointService({
				store: getRepository().webhookEndpoints,
				sealer: lazyWebhookSecretSealer(),
				allowInsecureHttp: env.projectionReceivers?.allowInsecureHttp ?? false,
			}),
		billingLogger,
		registerPostAuthGuard,
	});

	return app;

	function createWebhookLimiter() {
		return createFixedWindowRateLimiter({
			windowMs: env.rateLimit.windowMs,
			limit: env.rateLimit.webhookLimit,
		});
	}
	function createWebhookIpLimiter() {
		return createFixedWindowRateLimiter({
			windowMs: env.rateLimit.windowMs,
			// One provider address delivers for every project, so this per-client ceiling is looser
			// than any one project's webhook budget.
			limit: Math.min(
				Number.MAX_SAFE_INTEGER,
				env.rateLimit.webhookLimit * WEBHOOK_CLIENT_LIMIT_MULTIPLIER,
			),
		});
	}
	function createVerifyLimiter() {
		return createFixedWindowRateLimiter({
			windowMs: env.rateLimit.windowMs,
			limit: env.rateLimit.verifyLimit,
		});
	}
	function createAdminLimiter() {
		return createFixedWindowRateLimiter({
			windowMs: env.rateLimit.windowMs,
			limit: env.rateLimit.adminLimit,
		});
	}
	function createMeteringLimiter() {
		return createFixedWindowRateLimiter({
			windowMs: env.rateLimit.windowMs,
			limit: env.rateLimit.meteringLimit,
		});
	}
	function createAggregateLimiter() {
		return createFixedWindowRateLimiter({
			windowMs: env.rateLimit.windowMs,
			// This aggregate guard is intentionally looser than any individual downstream policy.
			limit: Math.min(
				Number.MAX_SAFE_INTEGER,
				env.rateLimit.verifyLimit + env.rateLimit.adminLimit + env.rateLimit.meteringLimit,
			),
		});
	}
}

function resolveProjectFromApiKey(
	request: Request,
	resolver: ProjectInstanceContextResolver,
): Promise<{ project: ProjectInstanceContext; credentialAccess: CredentialAccess }> {
	return (async () => {
		const token = parseBearerToken(request.headers.get("authorization"));
		const resolution =
			token === null ? { kind: "not_found" as const } : await resolver.resolveCredential(token);
		if (resolution.kind === "unavailable") {
			throw new BillingError(
				"Billing project context is unavailable",
				"BILLING_PROJECT_CONTEXT_UNAVAILABLE",
				503,
			);
		}
		if (resolution.kind !== "resolved" || !isTenantTrafficEligible(resolution.context)) {
			throw new BillingError("Invalid billing API key", "UNAUTHORIZED", 401);
		}
		return { project: resolution.context, credentialAccess: resolution.access };
	})();
}

/**
 * What the trusted gateway granted the caller. Read only in gateway mode, under the same trust as
 * `x-billing-project-key`: the gateway must strip any copy a client sends. The header is required
 * and must say full or read_only; an absent or unknown value is refused, never read as full.
 */
function gatewayCredentialAccess(request: Request): CredentialAccess {
	const value = request.headers.get("x-billing-credential-access")?.trim();
	if (value === "full" || value === "read_only") return value;
	throw new InvalidRequestError("X-Billing-Credential-Access must be full or read_only");
}

function resolveGatewayProject(
	request: Request,
	resolver: ProjectInstanceContextResolver,
): Promise<{ project: ProjectInstanceContext; credentialAccess: CredentialAccess }> {
	return (async () => {
		const projectKey = request.headers.get("x-billing-project-key")?.trim();
		if (projectKey === undefined || projectKey === "") {
			throw new BillingError(
				"Billing project context is required",
				"BILLING_PROJECT_REQUIRED",
				401,
			);
		}
		// Before the lookup, so a missing or malformed access header costs no database call.
		const credentialAccess = gatewayCredentialAccess(request);
		const resolution = await resolver.resolveInstanceKey(projectKey);
		if (resolution.kind === "unavailable") {
			throw new BillingError(
				"Billing project context is unavailable",
				"BILLING_PROJECT_CONTEXT_UNAVAILABLE",
				503,
			);
		}
		if (resolution.kind !== "resolved" || !isTenantTrafficEligible(resolution.context)) {
			throw new BillingError(
				"Billing project is not configured",
				"BILLING_PROJECT_NOT_CONFIGURED",
				404,
			);
		}
		return { project: resolution.context, credentialAccess };
	})();
}

const validatedRequestParts = new Set(["body", "query", "params", "headers"]);

/**
 * The issues of a request schema failure, from the router's validation error. It carries the whole
 * input beside each issue; only the path and the validator's message leave this function. A
 * response that fails its own schema is not the caller's doing and names nothing.
 */
function schemaIssues(error: unknown): { issues: RequestIssue[]; total: number } | null {
	try {
		const failure = error as { type?: unknown; all?: unknown };
		const part = failure.type;
		if (typeof part !== "string" || !validatedRequestParts.has(part)) return null;
		if (!Array.isArray(failure.all)) return null;
		const found = failure.all.flatMap((issue: { path?: unknown; message?: unknown }) =>
			typeof issue?.path === "string" && typeof issue.message === "string"
				? [{ path: issue.path === "root" ? [] : [issue.path], message: issue.message }]
				: [],
		);
		return found.length === 0 ? null : { issues: requestIssues(part, found), total: found.length };
	} catch {
		return null;
	}
}

function parseBearerToken(authorization: string | null): string | null {
	const match = /^Bearer\s+(.+)$/i.exec(authorization ?? "");
	return match?.[1] ?? null;
}

function oversizedContentLength(contentLength: string | null): boolean {
	if (contentLength === null) {
		return false;
	}
	const parsedContentLength = Number.parseInt(contentLength, 10);
	return (
		String(parsedContentLength) === contentLength && parsedContentLength > DEFAULT_BODY_LIMIT_BYTES
	);
}

/** A request body sent with any coding other than `identity`. */
function encodedBody(contentEncoding: string | null): boolean {
	if (contentEncoding === null) return false;
	return contentEncoding
		.split(",")
		.map((coding) => coding.trim().toLowerCase())
		.some((coding) => coding !== "" && coding !== "identity");
}

/** The error envelope, carrying the request's ID so a caller can quote it from the body alone. */
function billingJsonResponse(
	request: Request,
	status: number,
	body: ErrorEnvelopeBody,
	extraHeaders: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(withRequestId(request, body)), {
		status,
		headers: { "content-type": "application/json", ...extraHeaders },
	});
}

function withRequestId(request: Request, body: ErrorEnvelopeBody): ErrorEnvelopeBody {
	const requestId = requestIds.get(request);
	return requestId === undefined ? body : { ...body, error: { ...body.error, requestId } };
}

/**
 * A pre-authentication gate builds its refusal without the request's ID; add it to the error
 * envelope. Anything that is not the envelope passes through unchanged.
 */
async function gateRejection(request: Request, rejection: Response): Promise<Response> {
	const body: unknown = await rejection
		.clone()
		.json()
		.catch(() => null);
	if (!isErrorEnvelope(body)) return rejection;
	return new Response(JSON.stringify(withRequestId(request, body)), {
		status: rejection.status,
		headers: rejection.headers,
	});
}

function isErrorEnvelope(value: unknown): value is ErrorEnvelopeBody {
	if (typeof value !== "object" || value === null) return false;
	const { success, error } = value as { success?: unknown; error?: unknown };
	return success === false && typeof error === "object" && error !== null;
}

/**
 * A caller's request ID is kept only when it is a short token that is safe to echo and log; any
 * other value is replaced with a generated one and never repeated back or written to a log.
 */
const CALLER_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function requestIdFromHeader(value: string | null): string | null {
	const requestId = value?.trim();
	return requestId !== undefined && CALLER_REQUEST_ID.test(requestId) ? requestId : null;
}

function routeGroupForPath(path: string): string {
	if (path === "/health" || path === "/livez" || path === "/ready" || path === "/metrics") {
		return "health";
	}
	if (path.includes("/webhooks/")) {
		return "webhook";
	}
	if (path.startsWith("/v1/admin/")) {
		return "admin";
	}
	if (path.includes("/usage/") || path.includes("/balances/")) {
		return "metering";
	}
	if (path.startsWith("/v1/billing-accounts/")) {
		return "customer";
	}
	if (path.startsWith("/v1/purchases/")) {
		return "purchase";
	}
	return "unknown";
}
