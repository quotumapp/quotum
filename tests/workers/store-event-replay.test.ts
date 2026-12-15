import { describe, expect, it } from "bun:test";
import type { StoreEventReplayJobRow } from "../../src/db/repository";
import type { BillingLogger } from "../../src/observability/logger";
import { type BillingMetrics, createInMemoryBillingMetrics } from "../../src/observability/metrics";
import type { ProjectInstanceContext } from "../../src/projects/context";
import { StoreEventReplayWorker } from "../../src/workers/store-event-replay";
import { createDeferred } from "../helpers/deferred";
import { projectContextResolver, projectInstanceContext } from "../helpers/project-context";

const workerContexts = [
	projectInstanceContext("acme", { projectInstanceId: "project_1" }),
	projectInstanceContext("globex", { projectInstanceId: "project_2" }),
];
const workerProjectResolver = projectContextResolver({ contexts: workerContexts });

const storeEvent = (overrides: Partial<StoreEventReplayJobRow> = {}): StoreEventReplayJobRow => ({
	id: "event_1",
	project_id: "project_1",
	project_key: "acme",
	provider: "apple",
	channel: "ios",
	external_event_id: "notification_1",
	event_type: "DID_RENEW",
	customer_id: null,
	store_product_id: "premium_monthly",
	transaction_id: "200000000000001",
	purchase_kind: "subscription",
	processing_status: "processing",
	processing_error: null,
	attempts: 0,
	next_attempt_at: null,
	raw_payload: {},
	processed_at: null,
	locked_at: "2026-05-31T00:00:00.000Z",
	locked_by: "worker-a",
	created_at: "2026-05-31T00:00:00.000Z",
	updated_at: "2026-05-31T00:00:00.000Z",
	...overrides,
});

function createRepository(
	events: StoreEventReplayJobRow[],
	options: {
		succeedError?: Error;
		succeedErrorFor?: (eventId: string) => Error | undefined;
		failError?: Error;
		deferError?: Error;
		omitDeferral?: boolean;
	} = {},
) {
	const calls: unknown[] = [];

	return {
		calls,
		repository: {
			claimStoreEventReplayJobs: async (workerId: string, limit: number) => {
				calls.push({ method: "claimStoreEventReplayJobs", workerId, limit });
				return events;
			},
			claimStoreEventReplayJobById: async (
				workerId: string,
				project: ProjectInstanceContext,
				eventId: string,
			) => {
				calls.push({ method: "claimStoreEventReplayJobById", workerId, project, eventId });
				const event = events.find((candidate) => candidate.id === eventId);
				if (event === undefined) {
					throw new Error(`missing event ${eventId}`);
				}
				return event;
			},
			markStoreEventReplayJobSucceeded: async (
				_projectId: string,
				eventId: string,
				workerId: string,
			) => {
				calls.push({ method: "markStoreEventReplayJobSucceeded", eventId, workerId });
				const succeedError = options.succeedErrorFor?.(eventId) ?? options.succeedError;
				if (succeedError !== undefined) {
					throw succeedError;
				}
			},
			markStoreEventReplayJobDeferred:
				options.omitDeferral === true
					? undefined
					: async (
							_projectId: string,
							eventId: string,
							reason: string,
							retryDelayMs: number,
							workerId: string,
						) => {
							calls.push({
								method: "markStoreEventReplayJobDeferred",
								eventId,
								reason,
								retryDelayMs: retryDelayMs,
								workerId,
							});
							if (options.deferError !== undefined) {
								throw options.deferError;
							}
						},
			markStoreEventReplayJobFailed: async (
				_projectId: string,
				eventId: string,
				error: string,
				retryDelayMs: number | null,
				workerId: string,
			) => {
				calls.push({
					method: "markStoreEventReplayJobFailed",
					eventId,
					error,
					retryDelayMs: retryDelayMs,
					workerId,
				});
				if (options.failError !== undefined) {
					throw options.failError;
				}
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

function createThrowingLogger(): BillingLogger {
	return {
		info() {
			throw new Error("logger info failed");
		},
		warn() {
			throw new Error("logger warn failed");
		},
		error() {
			throw new Error("logger error failed");
		},
	};
}

function createThrowingMetrics(): BillingMetrics {
	return {
		increment() {
			throw new Error("metrics increment failed");
		},
		renderPrometheus() {
			throw new Error("metrics render failed");
		},
	};
}

describe("StoreEventReplayWorker", () => {
	it("processes claimed events and marks them succeeded", async () => {
		const events = [storeEvent()];
		const { calls, repository } = createRepository(events);
		const providerCalls: StoreEventReplayJobRow[] = [];
		const metrics = createInMemoryBillingMetrics();
		const { logger, infos } = createRecordingLogger();
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository,
			providers: {
				apple: {
					replayStoreEvent: async (event) => {
						providerCalls.push(event);
						return { status: "processed" };
					},
				},
				google: null,
				stripe: null,
			},
			now: () => new Date("2026-05-31T00:00:00.000Z"),
			jitterMs: () => 0,
			metrics,
			logger,
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			claimed: 1,
			processed: 1,
			ignored: 0,
			retryable: 0,
			deferred: 0,
			failed: 0,
		});
		expect(providerCalls).toEqual(events);
		expect(calls).toEqual([
			{ method: "claimStoreEventReplayJobs", workerId: "worker-a", limit: 5 },
			{
				method: "markStoreEventReplayJobSucceeded",
				eventId: "event_1",
				workerId: "worker-a",
			},
		]);
		expect(metrics.renderPrometheus()).toContain(
			'billing_store_event_replay_jobs_total{provider="apple",result="processed"} 1',
		);
		expect(metrics.renderPrometheus()).toContain(
			'billing_worker_jobs_total{provider="apple",result="processed",worker="store_event_replay"} 1',
		);
		expect(infos).toEqual([
			{
				message: "Store event replay run completed",
				context: {
					claimed: 1,
					processed: 1,
					ignored: 0,
					retryable: 0,
					deferred: 0,
					failed: 0,
					workerId: "worker-a",
				},
			},
		]);
	});

	it("selects replay providers from the claimed row project key", async () => {
		const events = [
			storeEvent({ id: "event_acme", project_key: "acme" }),
			storeEvent({ id: "event_globex", project_id: "project_2", project_key: "globex" }),
		];
		const providerCalls: string[] = [];
		const { repository } = createRepository(events);
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository,
			providers: (project) => ({
				apple: {
					replayStoreEvent: async (event) => {
						providerCalls.push(`${project.projectInstanceKey}:${event.id}`);
						return { status: "processed" };
					},
				},
				google: null,
				stripe: null,
			}),
		});

		await worker.runOnce();

		expect(providerCalls).toEqual(["acme:event_acme", "globex:event_globex"]);
	});

	it("does not flip successful jobs when observability fails", async () => {
		const events = [storeEvent()];
		const { calls, repository } = createRepository(events);
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository,
			providers: {
				apple: {
					replayStoreEvent: async () => ({ status: "processed" }),
				},
				google: null,
				stripe: null,
			},
			metrics: createThrowingMetrics(),
			logger: createThrowingLogger(),
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			claimed: 1,
			processed: 1,
			ignored: 0,
			retryable: 0,
			deferred: 0,
			failed: 0,
		});
		expect(calls).toEqual([
			{ method: "claimStoreEventReplayJobs", workerId: "worker-a", limit: 5 },
			{
				method: "markStoreEventReplayJobSucceeded",
				eventId: "event_1",
				workerId: "worker-a",
			},
		]);
	});

	it("marks ignored provider results succeeded and increments ignored", async () => {
		const { calls, repository } = createRepository([storeEvent()]);
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository,
			providers: {
				apple: {
					replayStoreEvent: async () => ({
						status: "ignored",
						reason: "apple_store_event_not_recordable",
					}),
				},
				google: null,
				stripe: null,
			},
			now: () => new Date("2026-05-31T00:00:00.000Z"),
			jitterMs: () => 0,
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			claimed: 1,
			processed: 0,
			ignored: 1,
			retryable: 0,
			deferred: 0,
			failed: 0,
		});
		expect(calls).toContainEqual({
			method: "markStoreEventReplayJobSucceeded",
			eventId: "event_1",
			workerId: "worker-a",
		});
	});

	it("continues remaining events when a success marker fails without marking the event failed", async () => {
		const events = [storeEvent({ id: "event_1" }), storeEvent({ id: "event_later" })];
		const { calls, repository } = createRepository(events, {
			succeedErrorFor: (eventId) =>
				eventId === "event_1"
					? new Error("store event replay job event_1 is not locked by worker worker-a")
					: undefined,
		});
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const providerCalls: string[] = [];
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository,
			providers: {
				apple: {
					replayStoreEvent: async (event) => {
						providerCalls.push(event.id);
						return { status: "processed" };
					},
				},
				google: null,
				stripe: null,
			},
			now: () => new Date("2026-05-31T00:00:00.000Z"),
			jitterMs: () => 0,
			metrics,
			logger,
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			claimed: 2,
			processed: 1,
			ignored: 0,
			retryable: 0,
			deferred: 0,
			failed: 1,
		});
		expect(providerCalls).toEqual(["event_1", "event_later"]);
		expect(calls).toEqual([
			{ method: "claimStoreEventReplayJobs", workerId: "worker-a", limit: 5 },
			{
				method: "markStoreEventReplayJobSucceeded",
				eventId: "event_1",
				workerId: "worker-a",
			},
			{
				method: "markStoreEventReplayJobSucceeded",
				eventId: "event_later",
				workerId: "worker-a",
			},
		]);
		expect(calls.some((call) => isMethod(call, "markStoreEventReplayJobFailed"))).toBe(false);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toBe("Store event replay success marker failed");
		expect(errors[0]?.context).toEqual({
			eventId: "event_1",
			provider: "apple",
			workerId: "worker-a",
			result: "failed",
		});
		expect(metrics.renderPrometheus()).toContain(
			'billing_store_event_replay_jobs_total{provider="apple",result="failed"} 1',
		);
		expect(metrics.renderPrometheus()).toContain(
			'billing_store_event_replay_jobs_total{provider="apple",result="processed"} 1',
		);
	});

	it("marks retryable provider results failed with a retry timestamp", async () => {
		const { calls, repository } = createRepository([storeEvent({ attempts: 1 })]);
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository,
			providers: {
				apple: {
					replayStoreEvent: async () => ({
						status: "retryable",
						reason: "apple_customer_unresolved",
					}),
				},
				google: null,
				stripe: null,
			},
			now: () => new Date("2026-05-31T00:00:00.000Z"),
			jitterMs: () => 0,
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			claimed: 1,
			processed: 0,
			ignored: 0,
			retryable: 1,
			deferred: 0,
			failed: 0,
		});
		expect(calls).toContainEqual({
			method: "markStoreEventReplayJobFailed",
			eventId: "event_1",
			error: "apple_customer_unresolved",
			retryDelayMs: 120000,
			workerId: "worker-a",
		});
	});

	it("marks missing or unsupported providers failed with normalized errors", async () => {
		const events = [
			storeEvent({ id: "event_google", provider: "google", channel: "android" }),
			storeEvent({ id: "event_unknown", provider: "unknown" as "apple" }),
		];
		const { calls, repository } = createRepository(events);
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository,
			providers: { apple: null, google: null, stripe: null },
			now: () => new Date("2026-05-31T00:00:00.000Z"),
			jitterMs: () => 0,
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			claimed: 2,
			processed: 0,
			ignored: 0,
			retryable: 0,
			deferred: 0,
			failed: 2,
		});
		expect(calls).toContainEqual({
			method: "markStoreEventReplayJobFailed",
			eventId: "event_google",
			error: "Store event replay provider is not configured: google",
			retryDelayMs: 60000,
			workerId: "worker-a",
		});
		expect(calls).toContainEqual({
			method: "markStoreEventReplayJobFailed",
			eventId: "event_unknown",
			error: "Unsupported store event replay provider: unknown",
			retryDelayMs: 60000,
			workerId: "worker-a",
		});
	});

	it("marks final attempts failed without a next attempt timestamp", async () => {
		const { calls, repository } = createRepository([storeEvent({ attempts: 2 })]);
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository,
			providers: {
				apple: {
					replayStoreEvent: async () => {
						throw new Error("provider unavailable");
					},
				},
				google: null,
				stripe: null,
			},
			now: () => new Date("2026-05-31T00:00:00.000Z"),
			jitterMs: () => 0,
			metrics,
			logger,
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			claimed: 1,
			processed: 0,
			ignored: 0,
			retryable: 0,
			deferred: 0,
			failed: 1,
		});
		expect(calls).toContainEqual({
			method: "markStoreEventReplayJobFailed",
			eventId: "event_1",
			error: "provider unavailable",
			retryDelayMs: null,
			workerId: "worker-a",
		});
		expect(metrics.renderPrometheus()).toContain(
			'billing_store_event_replay_jobs_total{provider="apple",result="failed"} 1',
		);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toBe("Store event replay job failed");
		expect(errors[0]?.context).toEqual({
			eventId: "event_1",
			provider: "apple",
			workerId: "worker-a",
			result: "failed",
		});
	});

	it("continues processing remaining events when marking a failed event throws", async () => {
		const events = [storeEvent({ id: "event_failed" }), storeEvent({ id: "event_later" })];
		const { calls, repository } = createRepository(events, {
			failError: new Error("failure marker unavailable"),
		});
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository,
			providers: {
				apple: {
					replayStoreEvent: async (event) => {
						if (event.id === "event_failed") {
							throw new Error("provider unavailable");
						}
						return { status: "processed" };
					},
				},
				google: null,
				stripe: null,
			},
			now: () => new Date("2026-05-31T00:00:00.000Z"),
			jitterMs: () => 0,
			metrics,
			logger,
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			claimed: 2,
			processed: 1,
			ignored: 0,
			retryable: 0,
			deferred: 0,
			failed: 1,
		});
		expect(calls).toEqual([
			{ method: "claimStoreEventReplayJobs", workerId: "worker-a", limit: 5 },
			{
				method: "markStoreEventReplayJobFailed",
				eventId: "event_failed",
				error: "provider unavailable",
				retryDelayMs: 60000,
				workerId: "worker-a",
			},
			{
				method: "markStoreEventReplayJobSucceeded",
				eventId: "event_later",
				workerId: "worker-a",
			},
		]);
		expect(metrics.renderPrometheus()).toContain(
			'billing_store_event_replay_jobs_total{provider="apple",result="failed"} 1',
		);
		expect(errors.map((entry) => entry.message)).toEqual([
			"Store event replay failure marker failed",
			"Store event replay job failed",
		]);
	});

	it("runOne claims by event id and uses the same dispatch semantics", async () => {
		const { calls, repository } = createRepository([
			storeEvent({ id: "event_target", project_id: "project_2", project_key: "globex" }),
		]);
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository,
			providers: {
				apple: {
					replayStoreEvent: async () => ({ status: "processed" }),
				},
				google: null,
				stripe: null,
			},
		});

		const project = workerContexts[1];
		if (project === undefined) throw new Error("missing Globex test project context");
		const result = await worker.runOne(project, "event_target");

		expect(result).toEqual({ eventId: "event_target", status: "processed" });
		expect(calls).toEqual([
			{
				method: "claimStoreEventReplayJobById",
				workerId: "worker-a",
				project,
				eventId: "event_target",
			},
			{
				method: "markStoreEventReplayJobSucceeded",
				eventId: "event_target",
				workerId: "worker-a",
			},
		]);
	});

	it("renews claimed leases while a slow provider call is running", async () => {
		const events = [storeEvent()];
		const { repository } = createRepository(events);
		const renewed: string[] = [];
		const renewedLease = createDeferred<void>();
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository: {
				...repository,
				renewStoreEventReplayJobLease: async (projectId, eventId, workerId) => {
					renewed.push(`${projectId}:${eventId}:${workerId}`);
					renewedLease.resolve();
				},
			},
			providers: {
				apple: {
					replayStoreEvent: async () => {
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

		expect(renewed[0]).toBe("project_1:event_1:worker-a");
	});

	it("records run failures when events cannot be claimed", async () => {
		const metrics = createInMemoryBillingMetrics();
		const { logger, errors } = createRecordingLogger();
		const worker = new StoreEventReplayWorker({
			projectContextResolver: workerProjectResolver,
			workerId: "worker-a",
			maxAttempts: 3,
			batchSize: 5,
			repository: {
				claimStoreEventReplayJobs: async () => {
					throw new Error("database unavailable");
				},
				claimStoreEventReplayJobById: async () => {
					throw new Error("unused");
				},
				markStoreEventReplayJobSucceeded: async () => undefined,
				markStoreEventReplayJobFailed: async () => undefined,
			},
			providers: { apple: null, google: null, stripe: null },
			metrics,
			logger,
		});

		await expect(worker.runOnce()).rejects.toThrow("database unavailable");
		expect(metrics.renderPrometheus()).toContain(
			'billing_store_event_replay_jobs_total{provider="unknown",result="failed"} 1',
		);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toBe("Store event replay run failed");
		expect(errors[0]?.context).toEqual({
			provider: "unknown",
			workerId: "worker-a",
			result: "failed",
		});
	});
});

describe("StoreEventReplayWorker deferrals", () => {
	const deferredEvent = storeEvent({ provider: "stripe", channel: "web", attempts: 3 });
	const retryDelayMs = 30 * 60_000;
	const deferringProvider = {
		replayStoreEvent: async () =>
			({ status: "deferred", reason: "payment_setup_awaiting_customer", retryDelayMs }) as const,
	};

	it("passes the configured failure budget to provider recovery", async () => {
		const { repository } = createRepository([storeEvent({ provider: "stripe", channel: "web" })]);
		const budgets: unknown[] = [];
		const worker = new StoreEventReplayWorker({
			workerId: "worker-a",
			maxAttempts: 1,
			batchSize: 5,
			repository,
			providers: {
				apple: null,
				google: null,
				stripe: {
					replayStoreEvent: async (_event, options) => {
						budgets.push(options);
						return { status: "deferred", reason: "payment_setup_needs_attention", retryDelayMs };
					},
				},
			},
			projectContextResolver: workerProjectResolver,
		});
		expect((await worker.runOnce()).deferred).toBe(1);
		expect(budgets).toEqual([{ maxAttempts: 1 }]);
	});

	it("reschedules a waiting job without consuming a retry attempt", async () => {
		const { calls, repository } = createRepository([deferredEvent]);
		const worker = new StoreEventReplayWorker({
			workerId: "worker-a",
			maxAttempts: 5,
			batchSize: 5,
			repository,
			providers: { apple: null, google: null, stripe: deferringProvider },
			projectContextResolver: workerProjectResolver,
			now: () => new Date("2026-05-31T00:00:00.000Z"),
			jitterMs: () => 0,
		});

		const result = await worker.runOnce();

		expect(result).toEqual({
			claimed: 1,
			processed: 0,
			ignored: 0,
			retryable: 0,
			deferred: 1,
			failed: 0,
		});
		expect(calls).toContainEqual({
			method: "markStoreEventReplayJobDeferred",
			eventId: "event_1",
			reason: "payment_setup_awaiting_customer",
			retryDelayMs: retryDelayMs,
			workerId: "worker-a",
		});
		expect(calls.some((call) => isMethod(call, "markStoreEventReplayJobFailed"))).toBe(false);
	});

	it("falls back to a retry when the repository cannot defer", async () => {
		const { calls, repository } = createRepository([deferredEvent], { omitDeferral: true });
		const worker = new StoreEventReplayWorker({
			workerId: "worker-a",
			maxAttempts: 5,
			batchSize: 5,
			repository,
			providers: { apple: null, google: null, stripe: deferringProvider },
			projectContextResolver: workerProjectResolver,
			now: () => new Date("2026-05-31T00:00:00.000Z"),
			jitterMs: () => 0,
		});

		const result = await worker.runOnce();

		expect(result.deferred).toBe(0);
		expect(result.retryable).toBe(1);
		expect(calls.some((call) => isMethod(call, "markStoreEventReplayJobFailed"))).toBe(true);
	});

	it("falls back to a retry when the deferral write fails", async () => {
		const { calls, repository } = createRepository([deferredEvent], {
			deferError: new Error("deferral failed"),
		});
		const worker = new StoreEventReplayWorker({
			workerId: "worker-a",
			maxAttempts: 5,
			batchSize: 5,
			repository,
			providers: { apple: null, google: null, stripe: deferringProvider },
			projectContextResolver: workerProjectResolver,
			now: () => new Date("2026-05-31T00:00:00.000Z"),
			jitterMs: () => 0,
			logger: createRecordingLogger().logger,
		});

		const result = await worker.runOnce();

		expect(result.retryable).toBe(1);
		expect(calls.some((call) => isMethod(call, "markStoreEventReplayJobFailed"))).toBe(true);
	});
});

function isMethod(call: unknown, method: string): boolean {
	return (
		typeof call === "object" && call !== null && (call as { method?: string }).method === method
	);
}
