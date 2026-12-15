import { describe, expect, it } from "bun:test";
import type {
	PromotionStripeSyncJob,
	PromotionStripeSyncOutcome,
} from "../../src/billing/promotions";
import { createInMemoryBillingMetrics } from "../../src/observability/metrics";
import {
	type PromotionMaintenanceRepository,
	PromotionMaintenanceWorker,
	type ReferralRewardSweep,
} from "../../src/workers/promotion-maintenance";
import { heartbeatTimers } from "../helpers/heartbeat-timers";
import { projectContextResolver, projectInstanceContext } from "../helpers/project-context";

const job = (objectId: string, attempts = 1): PromotionStripeSyncJob => ({
	projectId: "project-1",
	projectKey: "acme",
	provider: "stripe",
	objectId,
	promotionKey: "spring-sale",
	promotionName: "Spring sale",
	status: "pending",
	externalId: null,
	desiredActive: true,
	desiredGeneration: 0,
	providerActive: null,
	retireRequested: false,
	attempts,
	objectKind: "coupon",
	discount: { type: "percent", percentOffBps: 2000, duration: "once", durationMonths: null },
	appliesToProducts: null,
});

const noReferralRewards: ReferralRewardSweep = {
	qualifyDueReferrals: async () => 0,
	listDueRewards: async () => [],
	issueReward: async () => {},
	deferReward: async () => {},
	listHeldDiscounts: async () => [],
	prepareDiscount: async () => null,
	completeDiscount: async () => {},
	postponeDiscount: async () => {},
};

const resolver = projectContextResolver({
	contexts: [projectInstanceContext("acme", { projectInstanceId: "project-1" })],
});

function repository(jobs: PromotionStripeSyncJob[]) {
	const outcomes: Array<{ objectId: string; outcome: Record<string, unknown> }> = [];
	const calls: string[] = [];
	const repo: PromotionMaintenanceRepository = {
		async renewStripeObjectLease() {
			return true;
		},
		async releaseExpiredPromotionReservations(limit) {
			calls.push(`release:${limit}`);
			return 2;
		},
		async reconcilePromotionCoupons(limit) {
			calls.push(`reconcile:${limit}`);
			return { couponsCreated: 1 };
		},
		async ensureHostedPromotionCodeObjects(limit) {
			calls.push(`ensure:${limit}`);
			return 3;
		},
		async claimStripeObjects(workerId, limit) {
			calls.push(`claim:${workerId}:${limit}`);
			return jobs;
		},
		async markStripeObjectOutcome(_projectId, objectId, workerId, outcome) {
			expect(workerId).toBe("worker-1");
			outcomes.push({ objectId, outcome });
		},
	};
	return { repo, outcomes, calls };
}

describe("PromotionMaintenanceWorker", () => {
	it("releases reservations, reconciles objects and records each Stripe outcome", async () => {
		const results: Record<string, PromotionStripeSyncOutcome> = {
			ready: { kind: "ready", externalId: "quotum_ready", providerActive: true },
			retired: { kind: "retired", externalId: "promo_old" },
			retry: { kind: "failed", error: "Stripe timed out", terminal: false },
			terminal: { kind: "failed", error: "No such coupon", terminal: true },
		};
		const { repo, outcomes, calls } = repository(Object.keys(results).map((id) => job(id)));
		const worker = new PromotionMaintenanceWorker({
			workerId: "worker-1",
			referralRewards: noReferralRewards,
			batchSize: 10,
			repository: repo,
			projectContextResolver: resolver,
			adapterForJob: () => ({
				promotions: {
					async syncObject(claimed) {
						return results[claimed.objectId] as PromotionStripeSyncOutcome;
					},
				},
			}),
			logger: { error() {} },
		});

		const result = await worker.runOnce();

		expect(calls).toEqual(["release:100", "reconcile:10", "ensure:10", "claim:worker-1:10"]);
		expect(result).toEqual({
			reservationsReleased: 2,
			couponsCreated: 1,
			promotionCodesCreated: 3,
			claimed: 4,
			ready: 1,
			retired: 1,
			retryScheduled: 1,
			failed: 1,
			deferred: 0,
			leaseSkipped: 0,
			referralsQualified: 0,
			referralRewardsProcessed: 0,
			referralRewardsDeferred: 0,
			referralDiscountsApplied: 0,
		});
		expect(outcomes.map((entry) => [entry.objectId, entry.outcome.kind])).toEqual([
			["ready", "ready"],
			["retired", "retired"],
			["retry", "failed"],
			["terminal", "failed"],
		]);
		expect(outcomes[2]?.outcome.retryDelayMs).toBeNumber();
		expect(outcomes[3]?.outcome.retryDelayMs).toBeNull();
	});

	it("issues due referral rewards and backs off, then gives up, on a failure", async () => {
		const { repo } = repository([]);
		const issued: string[] = [];
		const deferred: Array<{ rewardId: string; retryDelayMs: number | null }> = [];
		const logged: string[] = [];
		const worker = new PromotionMaintenanceWorker({
			workerId: "worker-1",
			referralRewards: {
				...noReferralRewards,
				qualifyDueReferrals: async () => 3,
				listDueRewards: async () => [
					{ rewardId: "fine", projectId: "project-1", projectKey: "acme", attempts: 0 },
					{ rewardId: "retried", projectId: "project-1", projectKey: "acme", attempts: 0 },
					{ rewardId: "exhausted", projectId: "project-1", projectKey: "acme", attempts: 1 },
				],
				issueReward: async (project, rewardId) => {
					if (rewardId !== "fine") throw new Error("database went away");
					issued.push(`${project.projectInstanceKey}:${rewardId}`);
				},
				deferReward: async (_projectId, rewardId, input) => {
					deferred.push({ rewardId, retryDelayMs: input.retryDelayMs });
				},
			},
			maxAttempts: 2,
			repository: repo,
			projectContextResolver: resolver,
			adapterForJob: () => null,
			logger: { error: (message) => logged.push(message) },
		});

		const result = await worker.runOnce();

		expect(issued).toEqual(["acme:fine"]);
		expect(result).toMatchObject({
			referralsQualified: 3,
			referralRewardsProcessed: 1,
			referralRewardsDeferred: 2,
		});
		expect(deferred.map((entry) => entry.rewardId)).toEqual(["retried", "exhausted"]);
		expect(deferred[0]?.retryDelayMs).toBeGreaterThan(0);
		expect(deferred[1]?.retryDelayMs).toBeNull();
		expect(logged).toHaveLength(2);
	});

	it("defers projects without Stripe and gives up after the attempt budget", async () => {
		const { repo, outcomes } = repository([job("unconfigured"), job("exhausted", 8)]);
		const worker = new PromotionMaintenanceWorker({
			workerId: "worker-1",
			referralRewards: noReferralRewards,
			repository: repo,
			projectContextResolver: resolver,
			adapterForJob: (() => {
				let first = true;
				return () => {
					if (first) {
						first = false;
						return null;
					}
					return {
						promotions: {
							async syncObject() {
								throw new Error("socket hang up");
							},
						},
					};
				};
			})(),
			logger: { error() {} },
		});

		const result = await worker.runOnce();

		expect(result).toMatchObject({ claimed: 2, deferred: 1, failed: 1 });
		expect(outcomes[0]?.outcome).toMatchObject({ kind: "deferred" });
		expect(outcomes[1]?.outcome).toEqual({
			kind: "failed",
			error: "socket hang up",
			retryDelayMs: null,
		});
	});

	it("selects the adapter by the job's provider and retries when it cannot sync promotions", async () => {
		const selected: string[] = [];
		const { repo, outcomes } = repository([{ ...job("google-object"), provider: "google" }]);
		const worker = new PromotionMaintenanceWorker({
			workerId: "worker-1",
			referralRewards: noReferralRewards,
			repository: repo,
			projectContextResolver: resolver,
			adapterForJob(project, provider) {
				selected.push(`${project.projectInstanceKey}:${provider}`);
				return {};
			},
			logger: { error() {} },
		});

		expect(await worker.runOnce()).toMatchObject({ claimed: 1, retryScheduled: 1 });
		expect(selected).toEqual(["acme:google"]);
		expect(outcomes).toEqual([
			{
				objectId: "google-object",
				outcome: {
					kind: "failed",
					error: "google provider does not serve promotion.hosted_code",
					retryDelayMs: expect.any(Number),
				},
			},
		]);
	});
});

it.each(["before", "during", "unavailable"] as const)(
	"keeps lease %s failures out of provider markers",
	async (stage) => {
		const clock = heartbeatTimers();
		const metrics = createInMemoryBillingMetrics();
		const f = repository([job("leased")]);
		let owned = stage !== "before";
		let calls = 0;
		f.repo.renewStripeObjectLease = async () => {
			if (stage === "unavailable") throw new Error("database unavailable");
			return owned;
		};
		const worker = new PromotionMaintenanceWorker({
			workerId: "worker-1",
			referralRewards: noReferralRewards,
			repository: f.repo,
			metrics,
			projectContextResolver: resolver,
			leaseHeartbeatTimers: clock.timers,
			adapterForJob: () => ({
				promotions: {
					async syncObject() {
						calls++;
						owned = false;
						return { kind: "ready", externalId: "coupon", providerActive: true };
					},
				},
			}),
			logger: { error() {} },
		});
		expect(await worker.runOnce()).toMatchObject({ claimed: 1, leaseSkipped: 1, failed: 0 });
		expect(metrics.renderPrometheus()).toBe(
			'billing_worker_jobs_total{operation="coupon",result="lease_skipped",worker="promotion_maintenance"} 1\n',
		);
		expect(calls).toBe(stage === "during" ? 1 : 0);
		expect(f.outcomes).toEqual([]);
		expect(clock.active).toBe(0);
	},
);

it("continues later jobs when success and failure outcome markers throw", async () => {
	const clock = heartbeatTimers();
	const f = repository([job("ready-marker-fails"), job("failed-marker-fails"), job("later-ready")]);
	const syncCalls: string[] = [];
	const logged: Array<{ message: string; error: unknown }> = [];
	const worker = new PromotionMaintenanceWorker({
		workerId: "worker-1",
		referralRewards: noReferralRewards,
		repository: {
			...f.repo,
			async markStripeObjectOutcome(projectId, objectId, workerId, outcome) {
				if (objectId.endsWith("-marker-fails")) {
					throw new Error(
						`Promotion provider object ${objectId} was not owned by worker ${workerId}`,
					);
				}
				await f.repo.markStripeObjectOutcome(projectId, objectId, workerId, outcome);
			},
		},
		projectContextResolver: resolver,
		leaseHeartbeatTimers: clock.timers,
		adapterForJob: () => ({
			promotions: {
				async syncObject(claimed) {
					syncCalls.push(claimed.objectId);
					if (claimed.objectId === "failed-marker-fails") {
						throw new Error("Stripe timed out");
					}
					return { kind: "ready", externalId: claimed.objectId, providerActive: true };
				},
			},
		}),
		logger: {
			error(message, error) {
				logged.push({ message, error });
			},
		},
	});

	const result = await worker.runOnce();

	expect(syncCalls).toEqual(["ready-marker-fails", "failed-marker-fails", "later-ready"]);
	expect(result).toMatchObject({
		claimed: 3,
		ready: 1,
		leaseSkipped: 2,
		failed: 0,
		retryScheduled: 0,
	});
	expect(f.outcomes).toEqual([
		{
			objectId: "later-ready",
			outcome: { kind: "ready", externalId: "later-ready", providerActive: true },
		},
	]);
	expect(logged.map((entry) => entry.message)).toEqual([
		"Promotion provider outcome marker failed",
		"Promotion provider sync failed",
		"Promotion provider outcome marker failed",
	]);
	expect(clock.active).toBe(0);
});

it("heartbeats waiting promotion jobs while the first provider call is active", async () => {
	const clock = heartbeatTimers();
	const f = repository([job("first"), job("waiting")]);
	const renewed: string[] = [];
	f.repo.renewStripeObjectLease = async (_p, id) => {
		renewed.push(id);
		return true;
	};
	const worker = new PromotionMaintenanceWorker({
		workerId: "worker-1",
		referralRewards: noReferralRewards,
		repository: f.repo,
		projectContextResolver: resolver,
		leaseHeartbeatTimers: clock.timers,
		adapterForJob: () => ({
			promotions: {
				async syncObject(j) {
					if (j.objectId === "first") {
						clock.tick();
						await Promise.resolve();
						await Promise.resolve();
						expect(renewed).toContain("waiting");
					}
					return { kind: "ready", externalId: j.objectId, providerActive: true };
				},
			},
		}),
		logger: { error() {} },
	});
	expect((await worker.runOnce()).ready).toBe(2);
	expect(clock.active).toBe(0);
});
