import type { AdminBillingReader } from "../admin/types";
import type { AffiliateServiceLike } from "../billing/affiliates";
import type { ApplePromotionSigner } from "../billing/apple-promotions";
import type { BalanceAdjustmentServiceLike } from "../billing/balance-adjustments";
import type { ControlsEnterpriseRepositoryLike } from "../billing/controls";
import type { CustomerErasureServiceLike } from "../billing/customer-erasures";
import type { EntitlementService } from "../billing/entitlements";
import type {
	CustomerBillingSummary,
	InvoiceDetail,
	InvoiceListInput,
	InvoicePage,
	ProjectUsageEventListInput,
	ProjectUsageEventPage,
	UsageEventListInput,
	UsageEventPage,
	UsageSeriesInput,
	UsageSeriesPoint,
} from "../billing/insights";
import type { MeteringServiceLike } from "../billing/metering";
import type { TrialServiceLike } from "../billing/plan-grants";
import type { PromotionServiceLike } from "../billing/promotions";
import type { ProviderCustomerUnlinkServiceLike } from "../billing/provider-customer-unlinks";
import type { ProviderOperationStore } from "../billing/provider-operations";
import type { ReferralServiceLike } from "../billing/referrals";
import type { RefundRequestStore } from "../billing/refunds";
import type { UsageApiServiceLike } from "../billing/usage-api";
import type { WebBillingService } from "../billing/web-provider";
import type { CatalogBindingsLike } from "../catalog/bindings";
import type { CatalogControlPlaneLike } from "../catalog/types";
import type { BillingEnv } from "../env";
import type { WebhookEndpointServiceLike } from "../events/endpoints";
import type { BillingLogger } from "../observability/logger";
import type { BillingMetrics } from "../observability/metrics";
import type { BillingAdminOperations } from "../operations/admin";
import type { RuntimeConnectionResolver } from "../projects/connections";
import type { ProjectInstanceContext, ProjectInstanceContextResolver } from "../projects/context";
import type {
	ProjectProviderServiceOverrides,
	ProjectProviderServices,
} from "../projects/providers";
import type { ProviderCapabilityReads } from "../providers/capability-read-types";
import type { ProviderRegistry } from "../providers/registry";
import type { AppElysia, ElysiaPluginLike } from "../shared/http";

/** The staff /v1 application instance; per-route schemas keep handler typing local. */
export type BillingElysia = AppElysia;

/** Structural subset of Bun's server used for client IP resolution in rate limiting. */
export type GuardServer = { requestIP(request: Request): { address: string } | null } | null;

export interface PreAuthGateInput {
	request: Request;
	/** The path the router matched; see `routedPath`. */
	path: string;
	server: GuardServer;
	set: { headers: Record<string, unknown> };
}

/**
 * Gate executed from the shell's `onRequest` hook, before authentication and request validation.
 * Returns a Response to reject the request, or undefined to continue. `matches` receives the
 * routed path, never a path re-parsed from `request.url`.
 */
export interface PreAuthGate {
	matches(path: string): boolean;
	gate(input: PreAuthGateInput): Response | undefined;
}

export interface PostAuthGuardInput {
	request: Request;
	/** The path the router matched; see `routedPath`. */
	path: string;
	/** The route pattern the router matched, with `:param` placeholders; key limiters on it. */
	route: string;
	server: GuardServer;
	projectKey: string;
	set: { headers: Record<string, string> };
}

/**
 * Guard executed inside the authentication derive, after project resolution but before request
 * validation, the position the operator-key and path-group limiters have always held. `matches`
 * receives the routed path so a guard can never disagree with the handler that will run.
 */
export interface PostAuthGuard {
	matches(path: string): boolean;
	guard(input: PostAuthGuardInput): void | Promise<void>;
	/**
	 * `authorize` marks a credential check, such as the operator key. Those run after every other
	 * matching guard, whatever order route modules register them in, so a request with a wrong
	 * credential still spends its path group's rate limit.
	 */
	stage?: "authorize";
}

/**
 * Observes authenticated requests on a path group, e.g. to time them. It starts inside the
 * authentication derive, before the path-group limiters, and finishes exactly once: "failed" when
 * the request ends in an error response (validation, rate limiting or a handler error).
 */
export interface RequestObserver {
	matches(path: string): boolean;
	finish(input: { path: string; durationMs: number; result: "completed" | "failed" }): void;
}

export interface AppleStoreKitServiceLike {
	getPromotionSigner?(): ApplePromotionSigner;
	getOrCreateAppAccountToken(billingAccountId: string): Promise<string>;
	verifyPurchase(input: { billingAccountId: string; transactionId: string }): Promise<unknown>;
	handleNotification(input: {
		signedPayload: string;
	}): Promise<{ status: "processed" | "skipped" | "ignored"; entitlements: unknown }>;
}

export interface GooglePlayBillingServiceLike {
	getAccountLink(billingAccountId: string): Promise<{ obfuscatedAccountId: string }>;
	verifyPurchase(input: {
		billingAccountId: string;
		purchaseKind: "subscription" | "consumable" | "non_consumable";
		purchaseToken: string;
		productId?: string;
	}): Promise<unknown>;
	handleRtdn(input: { authorizationHeader: string | null; body: unknown }): Promise<unknown>;
	verifyRtdnAuthorization?(authorizationHeader: string | null): Promise<void>;
}

/** Compatibility name for existing runtime consumers. */
export type StripeBillingServiceLike = WebBillingService;

export interface BillingInsightsServiceLike {
	listUsageEvents(
		project: ProjectInstanceContext,
		input: UsageEventListInput,
	): Promise<UsageEventPage>;
	listProjectUsageEvents(
		project: ProjectInstanceContext,
		input: ProjectUsageEventListInput,
	): Promise<ProjectUsageEventPage>;
	getUsageSeries(
		project: ProjectInstanceContext,
		input: UsageSeriesInput,
	): Promise<UsageSeriesPoint[]>;
	getCustomerBillingSummary(
		project: ProjectInstanceContext,
		billingAccountId: string,
	): Promise<CustomerBillingSummary>;
	listInvoices(project: ProjectInstanceContext, input: InvoiceListInput): Promise<InvoicePage>;
	getInvoice(
		project: ProjectInstanceContext,
		billingAccountId: string,
		invoiceId: string,
	): Promise<InvoiceDetail>;
}

export interface AppDependencies {
	invoicing?: import("../providers/stripe/invoicing").StripeInvoicing;
	connections?: RuntimeConnectionResolver;
	env: BillingEnv;
	/** Internal in-process adapters may supply already-authorized project context. */
	projectAuthentication?: ElysiaPluginLike;
	entitlementService?: EntitlementService;
	meteringService?: MeteringServiceLike;
	usageApiService?: UsageApiServiceLike;
	controlsEnterpriseService?: ControlsEnterpriseRepositoryLike;
	promotionService?: PromotionServiceLike;
	trialService?: TrialServiceLike;
	affiliateService?: AffiliateServiceLike;
	referralService?: ReferralServiceLike;
	balanceAdjustmentService?: BalanceAdjustmentServiceLike;
	providerCustomerUnlinkService?: ProviderCustomerUnlinkServiceLike;
	customerErasureService?: CustomerErasureServiceLike;
	/** Outbound webhook endpoints; the default seals secrets with the deployment's secrets key. */
	webhookEndpointService?: WebhookEndpointServiceLike;
	catalogControlPlane?: CatalogControlPlaneLike;
	catalogBindings?: CatalogBindingsLike;
	billingInsightsService?: BillingInsightsServiceLike;
	appleStoreKitService?: AppleStoreKitServiceLike | null;
	googlePlayBillingService?: GooglePlayBillingServiceLike | null;
	stripeBillingService?: StripeBillingServiceLike | null;
	projectProviderServices?: ProjectProviderServiceOverrides<
		AppleStoreKitServiceLike,
		GooglePlayBillingServiceLike,
		StripeBillingServiceLike
	>;
	/** A registry shared with other runtime parts; cannot be combined with provider services. */
	providerRegistry?: ProviderRegistry;
	/** Defaults to reads over this app's provider registry and billing repository. */
	providerCapabilityReads?: ProviderCapabilityReads;
	commercialPreviewReader?: import("./commercial-actions").CommercialPreviewReader;
	providerOperationStore?: Pick<ProviderOperationStore, "get">;
	refundStore?: RefundRequestStore;
	providerOperationReconciler?: Parameters<
		typeof import("./provider-operation-routes").registerProviderOperationRoutes
	>[0]["reconcile"];
	adminBillingReader?: AdminBillingReader | null;
	adminOperations?: BillingAdminOperations | null;
	logger?: BillingLogger;
	metrics?: BillingMetrics;
	readinessCheck?: () => boolean | Promise<boolean>;
	requestObservabilityMiddleware?: ElysiaPluginLike;
	projectContextResolver?: ProjectInstanceContextResolver;
}

export interface ProjectProviderServiceResolver {
	paddleBillingServiceVersion?(
		project: ProjectInstanceContext,
		versionId: string,
	): Promise<WebBillingService | null>;
	paddleBillingService?(
		project: ProjectInstanceContext,
		purpose?: "new" | "recovery",
	): Promise<StripeBillingServiceLike | null>;
	appleStoreKitService(
		project: ProjectInstanceContext,
		purpose?: "new" | "recovery",
	): Promise<AppleStoreKitServiceLike | null>;
	googlePlayBillingService(
		project: ProjectInstanceContext,
		purpose?: "new" | "recovery",
	): Promise<GooglePlayBillingServiceLike | null>;
	stripeBillingService(
		project: ProjectInstanceContext,
		purpose?: "new" | "recovery",
	): Promise<StripeBillingServiceLike | null>;
}

export type ProjectProviderServiceSet = ProjectProviderServices<
	AppleStoreKitServiceLike,
	GooglePlayBillingServiceLike,
	StripeBillingServiceLike
>;
