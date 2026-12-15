import { describe, expect, it } from "bun:test";
import type {
	ExpiredSubscriptionReconciliationResult,
	ProviderSubscriptionReconciliationRow,
	TrialEndingNoticeResult,
} from "../../src/db/repository";
import type { BillingLogger } from "../../src/observability/logger";
import { createInMemoryBillingMetrics } from "../../src/observability/metrics";
import { SubscriptionReconciliationWorker } from "../../src/workers/subscription-reconciliation";
import { createDeferred } from "../helpers/deferred";
import { projectContextResolver, projectInstanceContext } from "../helpers/project-context";

const workerProjectResolver = projectContextResolver({
	contexts: [
		projectInstanceContext("acme", { projectInstanceId: "project_1" }),
		projectInstanceContext("globex", { projectInstanceId: "project_2" }),
	],
});

const subscription = (
	overrides: Partial<ProviderSubscriptionReconciliationRow> = {},
): ProviderSubscriptionReconciliationRow => ({
	id: "subscription_1",
	project_id: "project_1",
	project_key: "acme",
	provider: "apple",
	channel: "ios",
	provider_account_id: null,
	external_subscription_id: "100000000000001",
	external_product_id: "premium_monthly",
	external_price_id: null,
	latest_transaction_id: "200000000000001",
	status: "active",
	expires_at: "2026-05-30T00:00:00.000Z",
	provider_reconciliation_attempts: 0,
	...overrides,
});

function createRepository({
	expiredResult = {
		expiredSubscriptions: 2,
		affectedCustomers: 1,
		projectionJobs: 1,
	},
	noticeResult = { noticedTrials: 0, affectedCustomers: 0, projectionJobs: 0 },
	noticeError,
	subscriptions = [],
	succeedError,
	succeedErrorFor,
	failError,
}: {
	expiredResult?: ExpiredSubscriptionReconciliationResult;
	noticeResult?: TrialEndingNoticeResult;
	noticeError?: Error;
	subscriptions?: ProviderSubscriptionReconciliationRow[];
	succeedError?: Error;
	succeedErrorFor?: (subscriptionId: string) => Error | undefined;
	failError?: Error;
} = {}) {
	const calls: unknown[] = [];

	return {
		calls,
		repository: {
			reconcileExpiredSubscriptions(limit: number) {
				calls.push({ method: "reconcileExpiredSubscriptions", limit });
				return Promise.resolve(expiredResult);
			},
			reconcilePlanGrants(limit: number) {
				calls.push({ method: "reconcilePlanGrants", limit });
				return Promise.resolve({
					expiredPlanGrants: 0,
					defaultPlanGrants: 0,
					defaultPlanSkipped: 0,
					defaultPlanFailedSlices: 0,
				});
			},
			enqueueTrialEndingNotices(limit: number) {
				calls.push({ method: "enqueueTrialEndingNotices", limit });
				if (noticeError !== undefined) {
					return Promise.reject(noticeError);
				}
				return Promise.resolve(noticeResult);
			},
			claimProviderSubscriptionReconciliations(
				workerId: string,
				limit: number,
				staleAfterMs: number,
			) {
				calls.push({
					method: "claimProviderSubscriptionReconciliations",
					workerId,
					limit,
					staleAfterMs: staleAfterMs,
				});
				return Promise.resolve(subscriptions);
			},
			markProviderSubscriptionReconciliationSucceeded(
				_projectId: string,
				subscriptionId: string,
				workerId: string,
			) {
				calls.push({
					method: "markProviderSubscriptionReconciliationSucceeded",
					subscriptionId,
					workerId,
				});
				const markerError = succeedErrorFor?.(subscriptionId) ?? succeedError;
				if (markerError !== undefined) {
					return Promise.reject(markerError);
				}
				return Promise.resolve();
			},
			markProviderSubscriptionReconciliationFailed(
				_projectId: string,
				subscriptionId: string,
				error: string,
				retryDelayMs: number,
				workerId: string,
			) {
				calls.push({
					method: "markProviderSubscriptionReconciliationFailed",
					subscriptionId,
					error,
					retryDelayMs: retryDelayMs,
					workerId,
				});
				if (failError !== undefined) {
					return Promise.reject(failError);
				}
				return Promise.resolve();
			},
		},
	};
}

function createRecordingLogger() {
	const infos: Array<{ message: string; context?: Record<string, unknown> }> = [];
	const errors: Array<{ message: string; error: unknown; context?: Record<string, unknown> }> = [];
	const logger: BillingLogger = {
		info(message, context) {
			infos.push({ message, context });
		},
		warn() {},
		error(message, error, context) {
			errors.push({ message, error, context });
		},
	};

	return { logger, infos, errors };
}

describe("SubscriptionReconciliationWorker", () => {
	it("forwards bounded default-plan scans and passes to the repository", async () => {
		const { repository } = createRepository({});
		const calls: unknown[] = [];
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "tuned",
			maxAttempts: 10,
			batchSize: 7,
			staleAfterMs: 300_000,
			defaultPlanScanSize: 11,
			defaultPlanMaxBatches: 2,
			repository: {
				...repository,
				async reconcilePlanGrants(limit, options) {
					calls.push([limit, options]);
					return repository.reconcilePlanGrants(limit);
				},
			},
			providers: { apple: null, google: null, stripe: null },
		});
		await worker.runOnce();
		expect(calls).toEqual([[7, { scanSize: 11, maxBatches: 2 }]]);
	});

	it("reconciles local expirations and claims stale provider subscriptions", async () => {
		const { calls, repository } = createRepository({
			noticeResult: { noticedTrials: 3, affectedCustomers: 2, projectionJobs: 3 },
		});
		const metrics = createInMemoryBillingMetrics();
		const { logger, infos } = createRecordingLogger();
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 10,
			staleAfterMs: 5 * 60 * 1000,
			repository,
			providers: { apple: null, google: null, stripe: null },
			now: () => new Date("2026-05-31T00:10:00.000Z"),
			jitterMs: () => 0,
			metrics,
			logger,
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			outcome: "succeeded",
			expiredSubscriptions: 2,
			affectedCustomers: 1,
			expiredPlanGrants: 0,
			defaultPlanGrants: 0,
			defaultPlanSkipped: 0,
			defaultPlanFailedSlices: 0,
			trialEndingNotices: 3,
			providerClaimed: 0,
			providerProcessed: 0,
			providerSkipped: 0,
			providerFailed: 0,
		});
		expect(calls).toEqual([
			{
				method: "claimProviderSubscriptionReconciliations",
				workerId: "worker-a",
				limit: 10,
				staleAfterMs: 300000,
			},
			{ method: "reconcileExpiredSubscriptions", limit: 10 },
			{ method: "reconcilePlanGrants", limit: 10 },
			{ method: "enqueueTrialEndingNotices", limit: 10 },
		]);
		expect(metrics.renderPrometheus()).toContain(
			'billing_subscription_reconciliation_runs_total{result="succeeded"} 1',
		);
		expect(metrics.renderPrometheus()).toContain(
			'billing_worker_jobs_total{result="succeeded",worker="subscription_reconciliation"} 1',
		);
		expect(infos).toEqual([
			{
				message: "Subscription reconciliation run completed",
				context: {
					outcome: "succeeded",
					expiredSubscriptions: 2,
					affectedCustomers: 1,
					expiredPlanGrants: 0,
					defaultPlanGrants: 0,
					defaultPlanSkipped: 0,
					defaultPlanFailedSlices: 0,
					trialEndingNotices: 3,
					providerClaimed: 0,
					providerProcessed: 0,
					providerSkipped: 0,
					providerFailed: 0,
					workerId: "worker-a",
				},
			},
		]);
	});

	it("marks provider refreshes succeeded when processed or skipped", async () => {
		const rows = [
			subscription({ id: "subscription_processed", provider: "apple" }),
			subscription({
				id: "subscription_skipped",
				provider: "google",
				channel: "android",
				external_subscription_id: "purchase_token_1",
			}),
		];
		const { calls, repository } = createRepository({ subscriptions: rows });
		const providerCalls: ProviderSubscriptionReconciliationRow[] = [];
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 10,
			staleAfterMs: 5 * 60 * 1000,
			repository,
			providers: {
				apple: {
					reconcileSubscription: async (row) => {
						providerCalls.push(row);
						return { status: "processed" };
					},
				},
				google: {
					reconcileSubscription: async (row) => {
						providerCalls.push(row);
						return { status: "skipped" };
					},
				},
				stripe: null,
			},
			now: () => new Date("2026-05-31T00:10:00.000Z"),
			jitterMs: () => 0,
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			outcome: "succeeded",
			expiredSubscriptions: 2,
			affectedCustomers: 1,
			expiredPlanGrants: 0,
			defaultPlanGrants: 0,
			defaultPlanSkipped: 0,
			defaultPlanFailedSlices: 0,
			trialEndingNotices: 0,
			providerClaimed: 2,
			providerProcessed: 1,
			providerSkipped: 1,
			providerFailed: 0,
		});
		expect(providerCalls).toEqual(rows);
		expect(calls).toContainEqual({
			method: "markProviderSubscriptionReconciliationSucceeded",
			subscriptionId: "subscription_processed",
			workerId: "worker-a",
		});
		expect(calls).toContainEqual({
			method: "markProviderSubscriptionReconciliationSucceeded",
			subscriptionId: "subscription_skipped",
			workerId: "worker-a",
		});
	});

	it("selects reconciliation providers from the claimed row project key", async () => {
		const { repository } = createRepository({
			subscriptions: [
				subscription({ id: "subscription_acme", project_key: "acme" }),
				subscription({
					id: "subscription_globex",
					project_id: "project_2",
					project_key: "globex",
				}),
			],
		});
		const providerCalls: string[] = [];
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			staleAfterMs: 60_000,
			repository,
			providers: (project) => ({
				apple: {
					reconcileSubscription: async (row) => {
						providerCalls.push(`${project.projectInstanceKey}:${row.id}`);
						return { status: "processed" };
					},
				},
				google: null,
				stripe: null,
			}),
		});

		await worker.runOnce();

		expect(providerCalls).toEqual(["acme:subscription_acme", "globex:subscription_globex"]);
	});

	it.each(["processed", "skipped"] as const)(
		"does not invoke the failure marker when a %s success marker fails",
		async (status) => {
			const { calls, repository } = createRepository({
				subscriptions: [subscription({ id: `subscription_${status}` })],
				succeedError: new Error(`success marker timed out for ${status}`),
			});
			const { logger, errors } = createRecordingLogger();
			const worker = new SubscriptionReconciliationWorker({
				projectContextResolver: workerProjectResolver,
				workerId: "worker-a",
				maxAttempts: 3,
				batchSize: 10,
				staleAfterMs: 5 * 60 * 1000,
				repository,
				providers: {
					apple: {
						reconcileSubscription: async () => ({ status }),
					},
					google: null,
					stripe: null,
				},
				now: () => new Date("2026-05-31T00:10:00.000Z"),
				jitterMs: () => 0,
				logger,
			});

			const result = await worker.runOnce();

			expect(result).toMatchObject({
				outcome: "failed",
				providerClaimed: 1,
				providerProcessed: 0,
				providerSkipped: 0,
				providerFailed: 1,
			});
			expect(calls).toEqual([
				{
					method: "claimProviderSubscriptionReconciliations",
					workerId: "worker-a",
					limit: 10,
					staleAfterMs: 300000,
				},
				{
					method: "markProviderSubscriptionReconciliationSucceeded",
					subscriptionId: `subscription_${status}`,
					workerId: "worker-a",
				},
				{ method: "reconcileExpiredSubscriptions", limit: 10 },
				{ method: "reconcilePlanGrants", limit: 10 },
				{ method: "enqueueTrialEndingNotices", limit: 10 },
			]);
			expect(errors).toHaveLength(1);
			expect(errors[0]?.message).toBe("Subscription reconciliation success marker failed");
			expect(errors[0]?.context).toEqual({
				subscriptionId: `subscription_${status}`,
				provider: "apple",
				workerId: "worker-a",
				result: "failed",
			});
		},
	);

	it("continues remaining subscriptions when a success marker fails", async () => {
		const rows = [
			subscription({ id: "subscription_marker_fails" }),
			subscription({ id: "subscription_later" }),
		];
		const { calls, repository } = createRepository({
			subscriptions: rows,
			succeedErrorFor: (subscriptionId) =>
				subscriptionId === "subscription_marker_fails"
					? new Error("subscription subscription_marker_fails is not locked by worker worker-a")
					: undefined,
		});
		const providerCalls: string[] = [];
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 10,
			staleAfterMs: 5 * 60 * 1000,
			repository,
			providers: {
				apple: {
					reconcileSubscription: async (row) => {
						providerCalls.push(row.id);
						return { status: "processed" };
					},
				},
				google: null,
				stripe: null,
			},
			now: () => new Date("2026-05-31T00:10:00.000Z"),
			jitterMs: () => 0,
		});

		const result = await worker.runOnce();

		expect(result).toMatchObject({
			outcome: "partial",
			providerClaimed: 2,
			providerProcessed: 1,
			providerSkipped: 0,
			providerFailed: 1,
		});
		expect(providerCalls).toEqual(["subscription_marker_fails", "subscription_later"]);
		expect(calls).toEqual([
			{
				method: "claimProviderSubscriptionReconciliations",
				workerId: "worker-a",
				limit: 10,
				staleAfterMs: 300000,
			},
			{
				method: "markProviderSubscriptionReconciliationSucceeded",
				subscriptionId: "subscription_marker_fails",
				workerId: "worker-a",
			},
			{
				method: "markProviderSubscriptionReconciliationSucceeded",
				subscriptionId: "subscription_later",
				workerId: "worker-a",
			},
			{ method: "reconcileExpiredSubscriptions", limit: 10 },
			{ method: "reconcilePlanGrants", limit: 10 },
			{ method: "enqueueTrialEndingNotices", limit: 10 },
		]);
		expect(
			calls.some(
				(call) =>
					(call as { method?: string }).method === "markProviderSubscriptionReconciliationFailed",
			),
		).toBe(false);
	});

	it("reconciles a Paddle subscription through its provider", async () => {
		const row = subscription({
			id: "subscription_paddle",
			provider: "paddle",
			channel: "web",
			external_subscription_id: "sub_paddle",
		});
		const { calls, repository } = createRepository({ subscriptions: [row] });
		const reconciled: string[] = [];
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 10,
			staleAfterMs: 5 * 60 * 1000,
			repository,
			providers: {
				apple: null,
				google: null,
				stripe: null,
				paddle: {
					reconcileSubscription: async (subscriptionRow) => {
						reconciled.push(subscriptionRow.id);
						return { status: "processed" };
					},
				},
			},
			now: () => new Date("2026-05-31T00:10:00.000Z"),
			jitterMs: () => 0,
		});

		const result = await worker.runOnce();

		expect(result).toMatchObject({
			outcome: "succeeded",
			providerClaimed: 1,
			providerProcessed: 1,
			providerSkipped: 0,
			providerFailed: 0,
		});
		expect(reconciled).toEqual(["subscription_paddle"]);
		expect(calls).toContainEqual({
			method: "markProviderSubscriptionReconciliationSucceeded",
			subscriptionId: "subscription_paddle",
			workerId: "worker-a",
		});
	});

	it("marks missing providers and thrown provider errors failed with retry backoff", async () => {
		const { calls, repository } = createRepository({
			subscriptions: [
				subscription({ id: "subscription_missing", provider: "stripe" }),
				subscription({
					id: "subscription_error",
					provider: "google",
					channel: "android",
					external_subscription_id: "purchase_token_1",
					provider_reconciliation_attempts: 1,
				}),
			],
		});
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 10,
			staleAfterMs: 5 * 60 * 1000,
			repository,
			providers: {
				apple: null,
				google: {
					reconcileSubscription: async () => {
						throw new Error("Google API unavailable");
					},
				},
				stripe: null,
			},
			now: () => new Date("2026-05-31T00:10:00.000Z"),
			jitterMs: () => 0,
			metrics,
			logger,
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			outcome: "failed",
			expiredSubscriptions: 2,
			affectedCustomers: 1,
			expiredPlanGrants: 0,
			defaultPlanGrants: 0,
			defaultPlanSkipped: 0,
			defaultPlanFailedSlices: 0,
			trialEndingNotices: 0,
			providerClaimed: 2,
			providerProcessed: 0,
			providerSkipped: 0,
			providerFailed: 2,
		});
		expect(calls).toContainEqual({
			method: "markProviderSubscriptionReconciliationFailed",
			subscriptionId: "subscription_missing",
			error: "Subscription reconciliation provider is not configured: stripe",
			retryDelayMs: 60000,
			workerId: "worker-a",
		});
		expect(calls).toContainEqual({
			method: "markProviderSubscriptionReconciliationFailed",
			subscriptionId: "subscription_error",
			error: "Google API unavailable",
			retryDelayMs: 120000,
			workerId: "worker-a",
		});
		expect(metrics.renderPrometheus()).toContain(
			'billing_subscription_reconciliation_runs_total{result="failed"} 1',
		);
		expect(errors).toHaveLength(2);
		expect(errors.map((entry) => entry.message)).toEqual([
			"Subscription reconciliation provider job failed",
			"Subscription reconciliation provider job failed",
		]);
		expect(errors[0]?.context).toEqual({
			subscriptionId: "subscription_missing",
			provider: "stripe",
			workerId: "worker-a",
			result: "failed",
		});
	});

	it("keeps retrying daily once the attempts are spent", async () => {
		const { calls, repository } = createRepository({
			subscriptions: [
				subscription({
					id: "subscription_final",
					provider_reconciliation_attempts: 2,
				}),
			],
		});
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 10,
			staleAfterMs: 5 * 60 * 1000,
			repository,
			providers: {
				apple: {
					reconcileSubscription: async () => {
						throw new Error("Apple API unavailable");
					},
				},
				google: null,
				stripe: null,
			},
			now: () => new Date("2026-05-31T00:10:00.000Z"),
			jitterMs: () => 0,
		});

		const result = await worker.runOnce();

		expect(result.providerFailed).toBe(1);
		expect(calls).toContainEqual({
			method: "markProviderSubscriptionReconciliationFailed",
			subscriptionId: "subscription_final",
			error: "Apple API unavailable",
			retryDelayMs: 86400000,
			workerId: "worker-a",
		});
	});

	it("continues processing remaining subscriptions when marking a failed refresh throws", async () => {
		const rows = [
			subscription({ id: "subscription_failed" }),
			subscription({ id: "subscription_later" }),
		];
		const { calls, repository } = createRepository({
			subscriptions: rows,
			failError: new Error("failure marker unavailable"),
		});
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 10,
			staleAfterMs: 5 * 60 * 1000,
			repository,
			providers: {
				apple: {
					reconcileSubscription: async (row) => {
						if (row.id === "subscription_failed") {
							throw new Error("Apple API unavailable");
						}
						return { status: "processed" };
					},
				},
				google: null,
				stripe: null,
			},
			now: () => new Date("2026-05-31T00:10:00.000Z"),
			jitterMs: () => 0,
			metrics,
			logger,
		});

		const result = await worker.runOnce();

		expect(result).toMatchObject({
			providerClaimed: 2,
			providerProcessed: 1,
			providerFailed: 1,
		});
		expect(calls).toContainEqual({
			method: "markProviderSubscriptionReconciliationFailed",
			subscriptionId: "subscription_failed",
			error: "Apple API unavailable",
			retryDelayMs: 60000,
			workerId: "worker-a",
		});
		expect(calls).toContainEqual({
			method: "markProviderSubscriptionReconciliationSucceeded",
			subscriptionId: "subscription_later",
			workerId: "worker-a",
		});
		expect(metrics.renderPrometheus()).toContain(
			'billing_subscription_reconciliation_runs_total{result="partial"} 1',
		);
		expect(errors.map((entry) => entry.message)).toEqual([
			"Subscription reconciliation failure marker failed",
			"Subscription reconciliation provider job failed",
		]);
	});

	it("renews claimed leases while a slow provider call is running", async () => {
		const rows = [subscription()];
		const { repository } = createRepository({ subscriptions: rows });
		const renewed: string[] = [];
		const renewedLease = createDeferred<void>();
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 10,
			staleAfterMs: 5 * 60 * 1000,
			repository: {
				...repository,
				renewProviderSubscriptionReconciliationLease: async (
					projectId,
					subscriptionId,
					workerId,
				) => {
					renewed.push(`${projectId}:${subscriptionId}:${workerId}`);
					renewedLease.resolve();
				},
			},
			providers: {
				apple: {
					reconcileSubscription: async () => {
						await renewedLease.promise;
						return { status: "processed" };
					},
				},
				google: null,
				stripe: null,
			},
			leaseHeartbeatIntervalMs: 5,
		});

		await worker.runOnce();

		expect(renewed[0]).toBe("project_1:subscription_1:worker-a");
	});

	it("records run failures when local reconciliation throws", async () => {
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 10,
			staleAfterMs: 5 * 60 * 1000,
			repository: {
				reconcileExpiredSubscriptions: async () => {
					throw new Error("database unavailable");
				},
				reconcilePlanGrants: async () => {
					throw new Error("Unexpected plan grant pass");
				},
				enqueueTrialEndingNotices: async () => {
					throw new Error("Unexpected trial notice pass");
				},
				claimProviderSubscriptionReconciliations: async () => [],
				markProviderSubscriptionReconciliationSucceeded: async () => undefined,
				markProviderSubscriptionReconciliationFailed: async () => undefined,
			},
			providers: { apple: null, google: null, stripe: null },
			metrics,
			logger,
		});

		await expect(worker.runOnce()).rejects.toThrow("database unavailable");
		expect(metrics.renderPrometheus()).toContain(
			'billing_subscription_reconciliation_runs_total{result="failed"} 1',
		);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toBe("Subscription reconciliation run failed");
		expect(errors[0]?.context).toEqual({ workerId: "worker-a", result: "failed" });
	});

	it("records run failures when the trial notice pass throws", async () => {
		const { calls, repository } = createRepository({
			noticeError: new Error("notice unavailable"),
		});
		const metrics = createInMemoryBillingMetrics();
		const worker = new SubscriptionReconciliationWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 10,
			staleAfterMs: 5 * 60 * 1000,
			repository,
			providers: { apple: null, google: null, stripe: null },
			metrics,
		});

		await expect(worker.runOnce()).rejects.toThrow("notice unavailable");
		expect(calls.map((call) => (call as { method: string }).method)).toEqual([
			"claimProviderSubscriptionReconciliations",
			"reconcileExpiredSubscriptions",
			"reconcilePlanGrants",
			"enqueueTrialEndingNotices",
		]);
		expect(metrics.renderPrometheus()).toContain(
			'billing_subscription_reconciliation_runs_total{result="failed"} 1',
		);
	});
});
