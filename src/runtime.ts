import Stripe from "stripe";
import { createApp } from "./app";
import { projectProviderServiceResolver } from "./app/provider-services";
import type { AppDependencies } from "./app/types";
import { EntitlementService } from "./billing/entitlements";
import { reconcileProviderOperation } from "./billing/provider-operations";
import { CatalogBindings } from "./catalog/bindings";
import {
	createConnectionRepository,
	createRuntimeConnectionResolver,
} from "./composition/connections";
import { createMerchantBillingPort } from "./composition/merchant-billing";
import { merchantSql } from "./composition/merchant-persistence";
import {
	attachHeadlessRuntime,
	attachMerchantRuntime,
	type MerchantRuntimeOptions,
} from "./composition/merchant-runtime";
import { platformRetentionJobs } from "./composition/platform-retention";
import { PostgresProjectInstanceContextResolver } from "./composition/project-instance-persistence";
import { projectionDestinationPolicy } from "./composition/projection-destinations";
import {
	createRuntimeLifecycle,
	type QuotumRuntimeScheduler,
	type QuotumScheduledJob,
} from "./composition/runtime-lifecycle";
import { stripeSetupProbeObserver } from "./composition/stripe-setup/probe";
import { lazyWebhookSecretSealer } from "./composition/webhook-secrets";
import { createWorkerProviderSelectors } from "./composition/worker-providers";
import { AdminBillingRepository } from "./db/admin-repository";
import {
	closePool,
	configureDefaultConnection,
	db as defaultDatabase,
	initializePostgresHealth,
	sql,
} from "./db/client";
import {
	assertErasureKeyringCoversTombstones,
	configureErasureKeyring,
} from "./db/erasure-keyring";
import { BillingRepository } from "./db/repository";
import type { TransactionalQueryExecutor } from "./db/repository/types";
import {
	ProjectionSyncJobRepository,
	ProviderSubscriptionReconciliationRepository,
	StoreEventReplayJobRepository,
} from "./db/repository-domains";
import type { BillingEnv } from "./env";
import { createWebhookPost, type WebhookPost } from "./events/delivery";
import { WebhookEndpointService } from "./events/service";
import { createPinoBillingLogger, safelyLogError, safelyLogInfo } from "./observability/logger";
import {
	createInMemoryBillingMetrics,
	safelyIncrementBillingMetric,
} from "./observability/metrics";
import {
	createSentryBillingLogger,
	createSentryRequestScope,
	initializeSentry,
	type SentryClientLike,
} from "./observability/sentry";
import { BillingAdminOperations } from "./operations/admin";
import { loadOptionalMerchantConfig, type MerchantConfig } from "./platform/config";
import { StripeSetupStore } from "./platform/connections/stripe-setup-store";
import { createProjectionFetch, ProjectionHttpClient } from "./projections/http-client";
import type { ApiProjectProjectionFetch } from "./projections/http-types";
import type { RuntimeConnectionResolver } from "./projects/connections";
import type { ProjectInstanceContextResolver } from "./projects/context";
import { createProviderCapabilityReads } from "./providers/capability-reads";
import type { ProviderClientFactories } from "./providers/contract";
import { PaddleBillingService } from "./providers/paddle/service";
import { createProviderRegistry } from "./providers/registry";
import type { StripeBillingConfig } from "./providers/stripe/client";
import {
	maintainInvoices,
	observeInvoiceEvent,
	recoverInvoice,
} from "./providers/stripe/invoice-maintenance";
import { StripeInvoicing } from "./providers/stripe/invoicing";
import type { StripeBillingClientDependency } from "./providers/stripe/service";
import { AutoTopupWorker } from "./workers/auto-topup";
import { CustomerErasureWorker } from "./workers/customer-erasure";
import { DomainEventDeliveryWorker } from "./workers/domain-event-delivery";
import { MeteringMaintenanceWorker } from "./workers/metering-maintenance";
import { ProjectionSyncWorker } from "./workers/projection-sync";
import { PromotionMaintenanceWorker } from "./workers/promotion-maintenance";
import { ProviderOperationRecoveryWorker } from "./workers/provider-operation-recovery";
import { RecurringBillingWorker } from "./workers/recurring-billing";
import { startPollingRuntime } from "./workers/runtime";
import { resolveWorkerSettings } from "./workers/settings";
import { StoreEventReplayWorker } from "./workers/store-event-replay";
import { SubscriptionReconciliationWorker } from "./workers/subscription-reconciliation";
import { UsagePartitionUpkeepWorker } from "./workers/usage-partition-upkeep";

export interface BillingRuntimeDependencies {
	scheduler?: QuotumRuntimeScheduler;
	projectionFetch?: ApiProjectProjectionFetch;
	/** Sends outbound webhook deliveries; tests inject a recorder. */
	webhookPost?: WebhookPost;
	connections?: RuntimeConnectionResolver;
	/** `null` runs headless (no merchant platform); omitted reads `QUOTUM_CONSOLE_ENABLED` (headless by default). */
	merchant?: MerchantRuntimeOptions | null;
	projectProviderServices?: AppDependencies["projectProviderServices"];
	sentry?: SentryClientLike;
	readinessCheck?: () => boolean | Promise<boolean>;
	projectContextResolver?: ProjectInstanceContextResolver;
	providerClientFactories?: ProviderClientFactories;
	stripeClientFactory?: (
		config: StripeBillingConfig,
		projectInstanceKey: string,
	) => StripeBillingClientDependency;
}

function resolveMerchantConfig(options: MerchantRuntimeOptions | null | undefined) {
	const config: MerchantConfig | null =
		options === null ? null : (options?.config ?? loadOptionalMerchantConfig());
	if (config === null && (options?.mailer !== undefined || options?.createAuth !== undefined))
		throw new Error("A headless runtime has no merchant platform to receive a mailer or auth");
	return config;
}

function composeBillingRuntime(env: BillingEnv, dependencies: BillingRuntimeDependencies = {}) {
	const tuning = resolveWorkerSettings(env);
	const merchantConfig = resolveMerchantConfig(dependencies.merchant);
	const jobs: QuotumScheduledJob[] = [];
	const billingRepository = new BillingRepository();
	const baseLogger = createPinoBillingLogger({ level: env.logLevel ?? "info" });
	const logger =
		dependencies.sentry === undefined
			? baseLogger
			: createSentryBillingLogger({
					baseLogger,
					sentry: dependencies.sentry,
					config: env.sentry,
				});
	const metrics = createInMemoryBillingMetrics();
	safelyLogInfo(
		logger,
		merchantConfig === null
			? "Quotum running headless (/v1 and workers only). Set QUOTUM_CONSOLE_ENABLED=true for the merchant console."
			: "Quotum merchant platform enabled (/api and /v1).",
	);
	const projectContextResolver =
		dependencies.projectContextResolver ?? new PostgresProjectInstanceContextResolver();
	const persistence = merchantSql(sql);
	const connectionRepository = createConnectionRepository(persistence);
	const connections =
		dependencies.connections ??
		createRuntimeConnectionResolver(
			connectionRepository,
			persistence,
			dependencies.merchant?.stripeOAuth,
		);
	// Checked even when a fetch is injected, so a merchant runtime never starts with private receivers.
	const projectionPolicy = projectionDestinationPolicy(env, merchantConfig !== null);
	const projectionDelivery = new ProjectionHttpClient({
		fetch: dependencies.projectionFetch ?? createProjectionFetch({ policy: projectionPolicy }),
		async resolveProject(key) {
			const lookup = await projectContextResolver.resolveInstanceKey(key);
			if (lookup.kind !== "resolved") return null;
			return connections.resolve(lookup.context, "projection", "recovery");
		},
		metrics,
	});
	const projectionSyncRepository = new ProjectionSyncJobRepository(billingRepository);
	// Webhook endpoints share the projection receivers' destination policy and the connection keys.
	const webhookSecretSealer = lazyWebhookSecretSealer();
	const domainEventDeliveryWorker = new DomainEventDeliveryWorker({
		workerId: env.workerId,
		maxAttempts: env.eventDeliveryMaxAttempts ?? 12,
		retentionDays: env.eventRetentionDays ?? 30,
		batchSize: tuning.eventDeliveryBatchSize,
		concurrency: tuning.eventDeliveryConcurrency,
		dispatchBatchSize: tuning.eventDeliveryDispatchBatchSize,
		retentionBatchSize: tuning.eventDeliveryRetentionBatchSize,
		retentionSweepIntervalMs: tuning.eventDeliveryRetentionSweepIntervalMs,
		store: billingRepository.domainEventDeliveries,
		sealer: webhookSecretSealer,
		post: dependencies.webhookPost ?? createWebhookPost({ policy: projectionPolicy }),
		projectContextResolver,
		logger,
		metrics,
	});
	const storeEventReplayRepository = new StoreEventReplayJobRepository(billingRepository);
	const subscriptionReconciliationRepository = new ProviderSubscriptionReconciliationRepository(
		billingRepository,
	);
	const invoicing = new StripeInvoicing(
		defaultDatabase as unknown as TransactionalQueryExecutor,
		connections,
		env.invoiceProjects ?? [],
	);
	const setupProbe = stripeSetupProbeObserver(
		new StripeSetupStore(persistence, connectionRepository.cipher),
		connectionRepository,
	);
	const providerRegistry = createProviderRegistry({
		onVerifiedStripeWebhook: async (project, event) => {
			await setupProbe(project, event);
			await observeInvoiceEvent(invoicing, project, event);
		},
		connections,
		getRepository: () => billingRepository,
		overrides: dependencies.projectProviderServices,
		clientFactories: {
			...dependencies.providerClientFactories,
			...(dependencies.stripeClientFactory === undefined
				? {}
				: { stripe: dependencies.stripeClientFactory }),
		},
		logger,
	});
	const workerProviders = createWorkerProviderSelectors(providerRegistry);
	const capabilityReads = createProviderCapabilityReads({
		registry: providerRegistry,
		facts: billingRepository,
	});
	const projectionSyncWorker = new ProjectionSyncWorker({
		workerId: env.workerId,
		maxAttempts: env.projectionSyncMaxAttempts,
		batchSize: tuning.projectionSyncBatchSize,
		concurrency: tuning.projectionSyncConcurrency,
		repository: projectionSyncRepository,
		delivery: projectionDelivery,
		projectContextResolver,
		logger,
		metrics,
	});
	const storeEventReplayWorker = new StoreEventReplayWorker({
		workerId: env.workerId,
		maxAttempts: env.storeEventReplayMaxAttempts,
		batchSize: tuning.storeEventReplayBatchSize,
		repository: storeEventReplayRepository,
		providers: workerProviders.storeEventReplay,
		projectContextResolver,
		logger,
		metrics,
	});
	const subscriptionReconciliationWorker = new SubscriptionReconciliationWorker({
		workerId: env.workerId,
		maxAttempts: env.subscriptionReconciliationMaxAttempts,
		batchSize: tuning.subscriptionReconciliationBatchSize,
		defaultPlanScanSize: tuning.subscriptionReconciliationDefaultPlanScanSize,
		defaultPlanMaxBatches: tuning.subscriptionReconciliationDefaultPlanMaxBatches,
		staleAfterMs: env.providerReconciliationStaleAfterMs,
		repository: subscriptionReconciliationRepository,
		providers: workerProviders.subscriptionReconciliation,
		projectContextResolver,
		logger,
		metrics,
	});
	const meteringMaintenanceWorker = new MeteringMaintenanceWorker({
		batchSize: tuning.meteringMaintenanceBatchSize,
		retentionBudgetMs: tuning.meteringMaintenanceRetentionBudgetMs,
		repository: billingRepository,
		logger,
		metrics,
	});
	const customerErasureWorker = new CustomerErasureWorker({
		batchSize: tuning.customerErasureBatchSize,
		budgetMs: tuning.customerErasureBudgetMs,
		maxClaims: tuning.customerErasureMaxClaims,
		sweepIntervalMs: tuning.customerErasureSweepIntervalMs,
		workerId: env.workerId,
		repository: billingRepository.customerErasures,
		logger,
	});
	const usagePartitionUpkeepWorker = new UsagePartitionUpkeepWorker({
		repository: billingRepository,
		logger,
		metrics,
	});
	const recurringBillingWorker = new RecurringBillingWorker({
		batchSize: tuning.recurringBillingBatchSize,
		workerId: env.workerId,
		repository: billingRepository,
		projectContextResolver,
		adapterForJob: workerProviders.recurringBilling,
		logger,
		metrics,
	});
	const autoTopupWorker = new AutoTopupWorker({
		batchSize: tuning.autoTopupBatchSize,
		workerId: env.workerId,
		repository: billingRepository,
		projectContextResolver,
		adapterForJob: workerProviders.autoTopup,
		logger,
		metrics,
	});
	const promotionMaintenanceWorker = new PromotionMaintenanceWorker({
		batchSize: tuning.promotionMaintenanceBatchSize,
		workerId: env.workerId,
		referralRewards: billingRepository.referrals,
		repository: {
			releaseExpiredPromotionReservations: (limit) =>
				billingRepository.promotions.releaseExpiredPromotionReservations(limit),
			reconcilePromotionCoupons: (limit) =>
				billingRepository.promotionProviders.reconcilePromotionCoupons(limit),
			ensureHostedPromotionCodeObjects: (limit) =>
				billingRepository.promotionProviders.ensureHostedPromotionCodeObjects(limit),
			renewStripeObjectLease: (projectId, objectId, workerId) =>
				billingRepository.promotionProviders.renewStripeObjectLease(projectId, objectId, workerId),
			claimStripeObjects: (workerId, limit, staleBefore) =>
				billingRepository.promotionProviders.claimStripeObjects(workerId, limit, staleBefore),
			markStripeObjectOutcome: (projectId, objectId, workerId, outcome) =>
				billingRepository.promotionProviders.markStripeObjectOutcome(
					projectId,
					objectId,
					workerId,
					outcome,
				),
		},
		projectContextResolver,
		adapterForJob: workerProviders.promotionMaintenance,
		logger,
		metrics,
	});

	const resolveProviderOperation: (
		project: import("./projects/context").ProjectInstanceContext,
		operation: import("./billing/provider-operations").ProviderOperation,
	) => ReturnType<Parameters<typeof reconcileProviderOperation>[0]["resolve"]> = async (
		project,
		operation,
	) => {
		if (operation.provider === "stripe" && operation.operation.startsWith("invoice."))
			return {
				provider: "stripe",
				providerAccountId: operation.providerAccountId,
				observe: (op) => recoverInvoice(invoicing, project, op),
			};
		if (operation.provider !== "paddle")
			throw new Error("Provider operation recovery is unavailable");
		const config = await connections.resolvePaddleVersion?.(project, operation.connectionVersionId);
		if (!config) throw new Error("Pinned Paddle connection is unavailable");
		const service = new PaddleBillingService(
			project,
			config,
			billingRepository.forProject(project),
			billingRepository.providerOperations,
		);
		return {
			provider: "paddle",
			providerAccountId: config.accountIdentity,
			observe: (operation) => service.observeOperation(operation),
		};
	};

	const operationRecoveryWorker = new ProviderOperationRecoveryWorker({
		batchSize: tuning.providerOperationRecoveryBatchSize,
		repository: billingRepository.providerOperations,
		projects: projectContextResolver,
		resolve: resolveProviderOperation,
	});
	jobs.push({
		name: "provider_operation_recovery",
		runOnce: () => operationRecoveryWorker.runOnce(),
		pollIntervalMs: tuning.providerOperationRecoveryPollIntervalMs,
	});
	const adminOperations = new BillingAdminOperations({
		replayWorker: storeEventReplayWorker,
		reconciliationWorker: subscriptionReconciliationWorker,
		projectionRepository: billingRepository,
		recurringJobRepository: billingRepository,
	});

	jobs.push({
		name: "projection_sync",
		runOnce: () => projectionSyncWorker.runOnce(),
		pollIntervalMs: tuning.projectionSyncPollIntervalMs,
	});
	jobs.push({
		name: "domain_event_delivery",
		runOnce: () => domainEventDeliveryWorker.runOnce(),
		pollIntervalMs: tuning.eventDeliveryPollIntervalMs,
	});
	jobs.push({
		name: "store_event_replay",
		runOnce: () => storeEventReplayWorker.runOnce(),
		pollIntervalMs: env.storeEventReplayPollIntervalMs,
	});
	jobs.push({
		name: "subscription_reconciliation",
		runOnce: () => subscriptionReconciliationWorker.runOnce(),
		pollIntervalMs: env.subscriptionReconciliationPollIntervalMs,
	});
	jobs.push({
		name: "metering_maintenance",
		runOnce: () => meteringMaintenanceWorker.runOnce(),
		pollIntervalMs: env.meteringMaintenancePollIntervalMs,
	});
	if (env.usagePartitionUpkeep !== false)
		jobs.push({
			name: "usage_partition_upkeep",
			runOnce: () => usagePartitionUpkeepWorker.runOnce(),
			// The horizon is a year ahead, so a slow cadence suffices; it still runs on processes
			// that restart more often than an hourly job's first poll.
			pollIntervalMs: tuning.usagePartitionUpkeepPollIntervalMs,
		});
	jobs.push({
		name: "recurring_billing",
		runOnce: async () => {
			const result = await recurringBillingWorker.runOnce();
			await maintainInvoices(invoicing, projectContextResolver);
			return result;
		},
		pollIntervalMs: tuning.recurringBillingPollIntervalMs,
	});
	jobs.push({
		name: "subscription_schedules",
		runOnce: async () => {
			for (const job of await billingRepository.schedules.claim(tuning.recurringBillingBatchSize)) {
				try {
					const lookup = await projectContextResolver.resolveInstanceId(job.project_id);
					if (lookup.kind !== "resolved") throw new Error("Schedule project unavailable");
					const stripe = await providerRegistry.service(lookup.context, "stripe", "recovery");
					if (!stripe?.processSchedule) throw new Error("Schedule provider unavailable");
					await stripe.processSchedule(job);
					safelyIncrementBillingMetric(metrics, "billing_worker_jobs_total", {
						worker: "recurring_billing",
						operation: "subscription_schedule",
						result: job.status,
					});
				} catch (error) {
					safelyIncrementBillingMetric(metrics, "billing_worker_jobs_total", {
						worker: "recurring_billing",
						operation: "subscription_schedule",
						result: "failed",
					});
					safelyLogError(logger, "Schedule processing failed", error, {
						operationId: job.operation_id,
					});
				}
			}
		},
		pollIntervalMs: tuning.recurringBillingPollIntervalMs,
	});
	jobs.push({
		name: "auto_topup",
		runOnce: () => autoTopupWorker.runOnce(),
		pollIntervalMs: tuning.autoTopupPollIntervalMs,
	});
	jobs.push({
		name: "customer_erasure",
		runOnce: () => customerErasureWorker.runOnce(),
		// Erasure is rare and its batches are bounded, so the fast worker cadence keeps one moving
		// without a long wait between claims.
		pollIntervalMs: tuning.customerErasurePollIntervalMs,
	});
	jobs.push({
		name: "promotion_maintenance",
		runOnce: () => promotionMaintenanceWorker.runOnce(),
		pollIntervalMs: tuning.promotionMaintenancePollIntervalMs,
	});

	// The merchant platform writes rate limits, links, step-up grants and MCP rows that nothing else
	// prunes. A headless process writes none of them and schedules no sweep.
	jobs.push(
		...platformRetentionJobs({
			merchantEnabled: merchantConfig !== null,
			executor: persistence,
			logger,
			pollIntervalMs: tuning.platformRetentionPollIntervalMs,
			options: {
				batchSize: tuning.platformRetentionBatchSize,
				maxBatchesPerTable: tuning.platformRetentionMaxBatchesPerTable,
			},
		}),
	);

	const sentry = env.sentry.dsn === null ? undefined : dependencies.sentry;
	const sentryRequestScope = sentry && createSentryRequestScope(sentry, { service: "billing" });
	const webhookEndpointService = new WebhookEndpointService({
		store: billingRepository.webhookEndpoints,
		sealer: webhookSecretSealer,
		allowInsecureHttp: projectionPolicy.allowInsecureHttp,
	});
	const staff = createApp({
		invoicing,
		env,
		connections,
		catalogBindings: new CatalogBindings(
			defaultDatabase as unknown as TransactionalQueryExecutor,
			connections,
			(secretKey) => new Stripe(secretKey, { timeout: 10_000, maxNetworkRetries: 0 }),
		),
		entitlementService: new EntitlementService(billingRepository),
		usageApiService: billingRepository.usageApi,
		webhookEndpointService,
		projectContextResolver,
		providerRegistry,
		providerOperationReconciler: async (project, billingAccountId, operationId, actor) => {
			await billingRepository.providerOperations.requestReview(
				project,
				billingAccountId,
				operationId,
				actor,
			);
			return reconcileProviderOperation({
				project,
				store: billingRepository.providerOperations,
				billingAccountId,
				operationId,
				resolve: (operation) => resolveProviderOperation(project, operation),
			});
		},
		providerCapabilityReads: capabilityReads,
		adminOperations,
		logger,
		metrics,
		readinessCheck: dependencies.readinessCheck,
		requestObservabilityMiddleware: sentryRequestScope?.plugin,
	});
	const registerBackground = (worker: { runOnce(): Promise<void> }) => {
		jobs.push({
			name: "stripe_app_events",
			runOnce: () => worker.runOnce(),
			pollIntervalMs: tuning.stripeAppEventsPollIntervalMs,
		});
	};
	if (merchantConfig === null) {
		const app = attachHeadlessRuntime(staff, {
			stripeAppEventsBatchSize: tuning.stripeAppEventsBatchSize,
			registerBackground,
			staffRequestScope: sentryRequestScope,
			trustProxyHeaders: env.rateLimit.trustProxyHeaders,
			logger,
		});
		return { app, jobs, logger };
	}
	const merchantSentryScope = sentry && createSentryRequestScope(sentry, { service: "merchant" });
	const mcpSentryScope = sentry && createSentryRequestScope(sentry, { service: "mcp" });
	const merchantBilling = createMerchantBillingPort({
		invoicing,
		repository: billingRepository,
		autoSql: sql,
		reader: new AdminBillingRepository({
			providerReconciliationStaleAfterMs: env.providerReconciliationStaleAfterMs,
		}),
		resolver: projectContextResolver,
		providers: projectProviderServiceResolver(providerRegistry),
		capabilityReads,
		operations: adminOperations,
		webhooks: webhookEndpointService,
	});
	const app = attachMerchantRuntime(staff, merchantBilling, {
		...dependencies.merchant,
		stripeAppEventsBatchSize: tuning.stripeAppEventsBatchSize,
		config: merchantConfig,
		trustProxyHeaders: env.rateLimit.trustProxyHeaders,
		stripeWritePermissionProbes: env.stripeWritePermissionProbes,
		logger,
		staffRequestScope: sentryRequestScope,
		merchantRequestScope: merchantSentryScope,
		mcpRequestScope: mcpSentryScope,
		onMcpUnexpectedError:
			dependencies.merchant?.onMcpUnexpectedError ??
			((error, report) => {
				safelyLogError(logger, "Remote MCP request failed", error, {
					requestId: report.requestId,
					method: report.request.method,
					path: new URL(report.request.url).pathname,
					route: report.route,
					status: String(report.status),
					code: report.code,
				});
			}),
		onMerchantUnexpectedError: (error, report) => {
			const url = new URL(report.request.url);
			safelyLogError(logger, "Merchant request failed", error, {
				requestId: report.requestId,
				method: report.request.method,
				path: url.pathname,
				route: report.route,
				status: String(report.status),
				code: report.code,
			});
		},
		registerBackground,
	});
	return { app, jobs, logger };
}

let runtimeActive = false;

export function createBillingRuntime(
	env: BillingEnv,
	dependencies: BillingRuntimeDependencies = {},
) {
	let pollingLogger: ReturnType<typeof createPinoBillingLogger> | undefined;
	return createRuntimeLifecycle({
		acquire() {
			if (runtimeActive) throw new Error("Only one active Quotum runtime is supported per process");
			runtimeActive = true;
			return () => {
				runtimeActive = false;
				configureErasureKeyring(null);
			};
		},
		async initialize() {
			resolveWorkerSettings(env);
			configureDefaultConnection(env);
			if (dependencies.sentry) initializeSentry(dependencies.sentry, env.sentry);
			await initializePostgresHealth();
			configureErasureKeyring(env.erasure?.keyring ?? null, env.erasure?.tombstoneDays);
			await assertErasureKeyringCoversTombstones(sql, env.erasure?.keyring ?? null);
		},
		compose: () => {
			const composed = composeBillingRuntime(env, dependencies);
			pollingLogger = composed.logger;
			return composed;
		},
		scheduler: dependencies.scheduler ?? {
			schedule(job) {
				return startPollingRuntime({
					...job,
					worker: { runOnce: job.runOnce },
					logger: pollingLogger,
				});
			},
		},
		cleanup: [
			() => closePool(),
			async () => {
				await dependencies.sentry?.flush?.(2_000);
			},
		],
	});
}
