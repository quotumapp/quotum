import { expect, it } from "bun:test";
import type { SubscriptionChangeOperation, UsageInvoiceJob } from "../../src/billing/recurring";
import type { ClaimedSubscriptionChange, ClaimedUsageInvoiceJob } from "../../src/db/repository";
import { createInMemoryBillingMetrics } from "../../src/observability/metrics";
import type { OperationTiming } from "../../src/providers/contract";
import { wrapStripeService } from "../../src/providers/stripe/adapter";
import { buildStripeConfig } from "../../src/providers/stripe/client";
import { StripeBillingService } from "../../src/providers/stripe/service";
import { FakeStripeBillingClient } from "../../src/providers/stripe/testing/fake-client";
import {
	RecurringBillingWorker,
	type RecurringBillingWorkerAdapter,
	type RecurringBillingWorkerRepository,
} from "../../src/workers/recurring-billing";
import { heartbeatTimers } from "../helpers/heartbeat-timers";
import { projectContextResolver, projectInstanceContext } from "../helpers/project-context";

const workerProjectResolver = projectContextResolver();
const timing: OperationTiming = {
	payment: { kind: "uncertain" },
	entitlement: { kind: "awaiting_provider_event" },
};

function changeFixture(overrides: Partial<SubscriptionChangeOperation> = {}) {
	return {
		changeId: "change-1",
		projectInstanceId: projectInstanceContext().projectInstanceId,
		projectKey: "acme",
		provider: "stripe",
		providerAccountId: null,
		status: "processing",
		subscriptionStatus: "active",
		sourceSuperseded: false,
		changeKind: "upgrade",
		effectiveMode: "immediate",
		effectiveAt: new Date().toISOString(),
		prorationBehavior: "always_invoice",
		externalSubscriptionId: "sub_1",
		targetPlanVersionId: "2",
		discountCouponId: null,
		promotionRedemption: null,
		items: [],
		...overrides,
	} satisfies SubscriptionChangeOperation;
}

function usageFixture(overrides: Partial<UsageInvoiceJob> = {}) {
	return {
		jobKind: "period",
		jobId: "period-1",
		periodId: "period-1",
		adjustmentId: null,
		projectInstanceId: projectInstanceContext().projectInstanceId,
		projectKey: "acme",
		provider: "stripe",
		providerAccountId: null,
		billingAccountId: "account-1",
		externalCustomerId: "cus_1",
		externalSubscriptionId: "sub_1",
		subscriptionStatus: "active",
		externalProductId: "prod_usage",
		featureKey: "api_calls",
		periodStartAt: "2026-01-01T00:00:00.000Z",
		periodEndAt: "2026-02-01T00:00:00.000Z",
		usageQuantity: "1250",
		adjustmentQuantity: null,
		includedQuantity: "1000",
		billableQuantity: "250",
		amountMinor: 250,
		currency: "usd",
		...overrides,
	} satisfies UsageInvoiceJob;
}

function claimedChange(change: SubscriptionChangeOperation): ClaimedSubscriptionChange {
	return {
		projectInstanceId: change.projectInstanceId,
		projectKey: change.projectKey,
		changeId: change.changeId,
	};
}

function claimedUsageJob(job: UsageInvoiceJob): ClaimedUsageInvoiceJob {
	return {
		projectInstanceId: job.projectInstanceId,
		projectKey: job.projectKey,
		jobKind: job.jobKind,
		jobId: job.jobId,
		periodId: job.periodId,
	};
}

function recordingRepository({
	changes = [],
	usage = [],
}: {
	changes?: SubscriptionChangeOperation[];
	usage?: UsageInvoiceJob[];
}) {
	const calls: Array<Record<string, unknown>> = [];
	const repository: RecurringBillingWorkerRepository = {
		async renewSubscriptionChangeLease() {
			return true;
		},
		async renewUsageInvoiceJobLease() {
			return true;
		},
		async claimSubscriptionChanges() {
			return changes.map(claimedChange);
		},
		async loadClaimedSubscriptionChange(_projectInstanceId, changeId) {
			return changes.find((change) => change.changeId === changeId) ?? null;
		},
		async markSubscriptionChangeApplied(projectInstanceId, changeId, providerRequestId, workerId) {
			calls.push({
				kind: "change_applied",
				projectInstanceId,
				changeId,
				providerRequestId,
				workerId,
			});
		},
		async markSubscriptionChangeFailed(projectInstanceId, changeId, error, workerId) {
			calls.push({ kind: "change_failed", projectInstanceId, changeId, error, workerId });
		},
		async markSubscriptionChangeCancelled(projectInstanceId, changeId, reason, workerId) {
			calls.push({ kind: "change_cancelled", projectInstanceId, changeId, reason, workerId });
		},
		async materializeAndClaimUsageInvoicePeriods() {
			return { materialized: usage.length, jobs: usage.map(claimedUsageJob) };
		},
		async loadClaimedUsageInvoiceJob(_projectInstanceId, jobKind, jobId) {
			return usage.find((job) => job.jobKind === jobKind && job.jobId === jobId) ?? null;
		},
		async checkpointUsageInvoice() {},
		async markUsageInvoiceSucceeded(
			projectInstanceId,
			jobKind,
			jobId,
			externalInvoiceId,
			workerId,
		) {
			calls.push({
				kind: "usage_succeeded",
				projectInstanceId,
				jobKind,
				jobId,
				externalInvoiceId,
				workerId,
			});
		},
		async markUsageInvoiceFailed(projectInstanceId, jobKind, jobId, error, workerId) {
			calls.push({ kind: "usage_failed", projectInstanceId, jobKind, jobId, error, workerId });
		},
	};
	return { repository, calls };
}

function committedAdapter(): RecurringBillingWorkerAdapter {
	return {
		changes: {
			async apply() {
				return { outcome: "committed", providerRequestId: "sub_1", timing };
			},
		},
		settlement: {
			async collectFinalizedCharge() {
				return { outcome: "committed", externalChargeId: "in_1", timing };
			},
		},
	};
}

it.each(
	(["change", "period", "adjustment"] as const).flatMap((kind) =>
		["before", "during", "unavailable"].map((stage) => ({ kind, stage })),
	),
)("fences $kind work when ownership is $stage", async ({ kind, stage }) => {
	const clock = heartbeatTimers();
	const { repository, calls } = recordingRepository({
		changes: kind === "change" ? [changeFixture()] : [],
		usage: kind === "change" ? [] : [usageFixture({ jobKind: kind })],
	});
	let owned = stage !== "before";
	const renew = async () => {
		if (stage === "unavailable") throw new Error("database unavailable");
		return owned;
	};
	repository.renewSubscriptionChangeLease = renew;
	repository.renewUsageInvoiceJobLease = renew;
	let dispatched = 0;
	const adapter: RecurringBillingWorkerAdapter = {
		changes: {
			async apply() {
				dispatched++;
				owned = false;
				return { outcome: "committed", providerRequestId: "sub_1", timing };
			},
		},
		settlement: {
			async collectFinalizedCharge() {
				dispatched++;
				owned = false;
				return { outcome: "committed", externalChargeId: "in_1", timing };
			},
		},
	};
	const result = await new RecurringBillingWorker({
		workerId: "worker-1",
		repository,
		projectContextResolver: workerProjectResolver,
		adapterForJob: () => adapter,
		logger: { error() {} },
		leaseHeartbeatTimers: clock.timers,
	}).runOnce();
	expect(dispatched).toBe(stage === "during" ? 1 : 0);
	expect(calls).toEqual([]);
	expect(result.failed).toBe(stage === "unavailable" ? 1 : 0);
	expect(clock.active).toBe(0);
});

// capability: subscription.change.apply
// capability: settlement.collect_finalized_charge
it("applies due changes and invoices closed overage periods", async () => {
	const applied: string[] = [];
	const invoiced: string[] = [];
	const change = changeFixture();
	const usage = usageFixture();
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository: {
			async renewSubscriptionChangeLease() {
				return true;
			},
			async renewUsageInvoiceJobLease() {
				return true;
			},
			async claimSubscriptionChanges() {
				return [claimedChange(change)];
			},
			async loadClaimedSubscriptionChange(projectInstanceId, changeId, workerId) {
				expect(projectInstanceId).toBe(change.projectInstanceId);
				expect(changeId).toBe(change.changeId);
				expect(workerId).toBe("worker-1");
				return change;
			},
			async markSubscriptionChangeApplied(projectInstanceId, id, _providerRequestId, workerId) {
				expect(projectInstanceId).toBe(change.projectInstanceId);
				applied.push(id);
				expect(workerId).toBe("worker-1");
			},
			async markSubscriptionChangeFailed() {},
			async markSubscriptionChangeCancelled() {},
			async materializeAndClaimUsageInvoicePeriods() {
				return { materialized: 1, jobs: [claimedUsageJob(usage)] };
			},
			async loadClaimedUsageInvoiceJob(projectInstanceId, jobKind, jobId, workerId) {
				expect(projectInstanceId).toBe(usage.projectInstanceId);
				expect(jobKind).toBe("period");
				expect(jobId).toBe(usage.jobId);
				expect(workerId).toBe("worker-1");
				return usage;
			},
			async checkpointUsageInvoice() {},
			async markUsageInvoiceSucceeded(projectInstanceId, _kind, id, _externalInvoiceId, workerId) {
				expect(projectInstanceId).toBe(usage.projectInstanceId);
				invoiced.push(id);
				expect(workerId).toBe("worker-1");
			},
			async markUsageInvoiceFailed() {},
		},
		adapterForJob: committedAdapter,
		logger: { error() {} },
	});

	expect(await worker.runOnce()).toEqual({
		materializedUsagePeriods: 1,
		subscriptionChangesApplied: 1,
		subscriptionChangesCancelled: 0,
		usageInvoicesCreated: 1,
		usageAdjustmentsCreated: 0,
		failed: 0,
	});
	expect(applied).toEqual(["change-1"]);
	expect(invoiced).toEqual(["period-1"]);
});

it("fails claimed recurring-billing work when its project id and key disagree", async () => {
	let providerCalled = false;
	const failures: string[] = [];
	const change = changeFixture({
		changeId: "mismatched-change",
		projectKey: "globex",
		externalSubscriptionId: "sub_mismatch",
	});
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository: {
			async renewSubscriptionChangeLease() {
				return true;
			},
			async renewUsageInvoiceJobLease() {
				return true;
			},
			async claimSubscriptionChanges() {
				return [claimedChange(change)];
			},
			async loadClaimedSubscriptionChange() {
				return change;
			},
			async markSubscriptionChangeApplied() {},
			async markSubscriptionChangeFailed(projectInstanceId, _id, error, workerId) {
				expect(projectInstanceId).toBe(change.projectInstanceId);
				expect(workerId).toBe("worker-1");
				failures.push(error);
			},
			async markSubscriptionChangeCancelled() {},
			async materializeAndClaimUsageInvoicePeriods() {
				return { materialized: 0, jobs: [] };
			},
			async loadClaimedUsageInvoiceJob() {
				return null;
			},
			async checkpointUsageInvoice() {},
			async markUsageInvoiceSucceeded() {},
			async markUsageInvoiceFailed() {},
		},
		adapterForJob() {
			providerCalled = true;
			throw new Error("provider must not be selected");
		},
		logger: { error() {} },
	});

	expect(await worker.runOnce()).toEqual({
		materializedUsagePeriods: 0,
		subscriptionChangesApplied: 0,
		subscriptionChangesCancelled: 0,
		usageInvoicesCreated: 0,
		usageAdjustmentsCreated: 0,
		failed: 1,
	});
	expect(providerCalled).toBe(false);
	expect(failures).toEqual([
		"Claimed work project identity does not match the platform project instance",
	]);
});

it("selects each job's adapter by the provider the job stores", async () => {
	const selected: Array<{ project: string; provider: string }> = [];
	const { repository, calls } = recordingRepository({
		changes: [changeFixture({ provider: "google", providerAccountId: "play-account" })],
		usage: [usageFixture({ provider: "apple" })],
	});
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository,
		adapterForJob(project, provider) {
			selected.push({ project: project.projectInstanceKey, provider });
			return {
				changes: {
					async apply(operation) {
						return {
							outcome: "committed",
							providerRequestId: `${operation.provider}-request`,
							timing,
						};
					},
				},
				settlement: {
					async collectFinalizedCharge(job) {
						return { outcome: "committed", externalChargeId: `${job.provider}-charge`, timing };
					},
				},
			};
		},
		logger: { error() {} },
	});

	expect(await worker.runOnce()).toMatchObject({
		subscriptionChangesApplied: 1,
		subscriptionChangesCancelled: 0,
		usageInvoicesCreated: 1,
		failed: 0,
	});
	expect(selected).toEqual([
		{ project: "acme", provider: "google" },
		{ project: "acme", provider: "apple" },
	]);
	expect(
		calls.map(({ kind, providerRequestId, externalInvoiceId }) => ({
			kind,
			providerRequestId,
			externalInvoiceId,
		})),
	).toEqual([
		{ kind: "change_applied", providerRequestId: "google-request", externalInvoiceId: undefined },
		{ kind: "usage_succeeded", providerRequestId: undefined, externalInvoiceId: "apple-charge" },
	]);
});

it.each([false, true])(
	"retains uncertain-write correlation when the lease check fails: %s",
	async (unavailable) => {
		const { repository, calls } = recordingRepository({
			changes: [changeFixture()],
			usage: [usageFixture()],
		});
		let changeWritten = false;
		let usageWritten = false;
		const renew = (written: boolean) => {
			if (written && unavailable) throw new Error("database unavailable");
			return !written;
		};
		repository.renewSubscriptionChangeLease = async () => renew(changeWritten);
		repository.renewUsageInvoiceJobLease = async () => renew(usageWritten);
		const logged: unknown[] = [];
		await new RecurringBillingWorker({
			workerId: "worker-1",
			repository,
			projectContextResolver: workerProjectResolver,
			logger: {
				error(_message, _error, context) {
					if (context?.correlation) logged.push(context.correlation);
				},
			},
			adapterForJob: () => ({
				changes: {
					async apply() {
						changeWritten = true;
						return { outcome: "uncertain", correlation: { requestKey: "change" }, timing };
					},
				},
				settlement: {
					async collectFinalizedCharge() {
						usageWritten = true;
						return { outcome: "uncertain", correlation: { requestKey: "invoice" }, timing };
					},
				},
			}),
		}).runOnce();
		expect(calls).toEqual([]);
		expect(logged).toEqual([{ requestKey: "change" }, { requestKey: "invoice" }]);
	},
);

it("never finalizes an uncertain provider write and fails it for reconciliation", async () => {
	const logged: Array<{ message: string; context?: Record<string, unknown> }> = [];
	const change = changeFixture();
	const usage = usageFixture({ jobKind: "adjustment", jobId: "adjustment-1", adjustmentId: "1" });
	const { repository, calls } = recordingRepository({ changes: [change], usage: [usage] });
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository,
		adapterForJob() {
			return {
				changes: {
					async apply() {
						return { outcome: "uncertain", correlation: { requestKey: "change-1" }, timing };
					},
				},
				settlement: {
					async collectFinalizedCharge() {
						return { outcome: "uncertain", correlation: { requestKey: "adjustment-1" }, timing };
					},
				},
			};
		},
		logger: {
			error(message, _error, context) {
				logged.push({ message, context });
			},
		},
	});

	expect(await worker.runOnce()).toEqual({
		materializedUsagePeriods: 1,
		subscriptionChangesApplied: 0,
		subscriptionChangesCancelled: 0,
		usageInvoicesCreated: 0,
		usageAdjustmentsCreated: 0,
		failed: 2,
	});
	const uncertain = "Provider write outcome is uncertain; reconciliation is required";
	expect(calls).toEqual([
		{
			kind: "change_failed",
			projectInstanceId: change.projectInstanceId,
			changeId: "change-1",
			error: uncertain,
			workerId: "worker-1",
		},
		{
			kind: "usage_failed",
			projectInstanceId: usage.projectInstanceId,
			jobKind: "adjustment",
			jobId: "adjustment-1",
			error: uncertain,
			workerId: "worker-1",
		},
	]);
	expect(logged).toEqual([
		{
			message: "Subscription change failed",
			context: {
				projectKey: "acme",
				changeId: "change-1",
				correlation: { requestKey: "change-1" },
			},
		},
		{
			message: "Usage invoice failed",
			context: {
				projectKey: "acme",
				provider: "stripe",
				periodId: "period-1",
				correlation: { requestKey: "adjustment-1" },
			},
		},
	]);
});

it("logs a failing failure marker and still finishes the batch", async () => {
	const logged: Array<{ message: string; context?: Record<string, unknown> }> = [];
	const poisonChange = changeFixture({ changeId: "poison-change" });
	const poisonUsage = usageFixture({ jobId: "poison-period", periodId: "poison-period" });
	const healthyChange = changeFixture({ changeId: "healthy-change" });
	const healthyUsage = usageFixture({ jobId: "healthy-period", periodId: "healthy-period" });
	const { repository, calls } = recordingRepository({
		changes: [poisonChange, healthyChange],
		usage: [poisonUsage, healthyUsage],
	});
	const changeLost = "Subscription change poison-change was not owned by worker";
	const usageLost = "Usage invoice period poison-period was not owned by worker";
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository: {
			...repository,
			async markSubscriptionChangeFailed(projectInstanceId, changeId, error, workerId) {
				if (changeId === "poison-change") throw new Error(changeLost);
				await repository.markSubscriptionChangeFailed(projectInstanceId, changeId, error, workerId);
			},
			async markUsageInvoiceFailed(projectInstanceId, jobKind, jobId, error, workerId) {
				if (jobId === "poison-period") throw new Error(usageLost);
				await repository.markUsageInvoiceFailed(projectInstanceId, jobKind, jobId, error, workerId);
			},
		},
		adapterForJob: () => ({
			changes: {
				async apply(operation) {
					if (operation.changeId === "poison-change") {
						return { outcome: "uncertain", correlation: { requestKey: "poison-change" }, timing };
					}
					return { outcome: "committed", providerRequestId: "sub_1", timing };
				},
			},
			settlement: {
				async collectFinalizedCharge(job) {
					if (job.jobId === "poison-period") {
						return { outcome: "uncertain", correlation: { requestKey: "poison-period" }, timing };
					}
					return { outcome: "committed", externalChargeId: "in_1", timing };
				},
			},
		}),
		logger: {
			error(message, _error, context) {
				logged.push({ message, context });
			},
		},
	});

	expect(await worker.runOnce()).toEqual({
		materializedUsagePeriods: 2,
		subscriptionChangesApplied: 1,
		subscriptionChangesCancelled: 0,
		usageInvoicesCreated: 1,
		usageAdjustmentsCreated: 0,
		failed: 2,
	});
	// The healthy jobs of both batches still finalize after the markers throw.
	expect(calls.map(({ kind, changeId, jobId }) => ({ kind, changeId, jobId }))).toEqual([
		{ kind: "change_applied", changeId: "healthy-change", jobId: undefined },
		{ kind: "usage_succeeded", changeId: undefined, jobId: "healthy-period" },
	]);
	// The correlation is logged before the marker, and the marker failure is logged in its place.
	expect(logged).toEqual([
		{
			message: "Subscription change failed",
			context: {
				projectKey: "acme",
				changeId: "poison-change",
				correlation: { requestKey: "poison-change" },
			},
		},
		{
			message: "Subscription change failure marker failed",
			context: { projectKey: "acme", changeId: "poison-change", workerId: "worker-1" },
		},
		{
			message: "Usage invoice failed",
			context: {
				projectKey: "acme",
				provider: "stripe",
				periodId: "poison-period",
				correlation: { requestKey: "poison-period" },
			},
		},
		{
			message: "Usage invoice failure marker failed",
			context: {
				projectKey: "acme",
				jobKind: "period",
				jobId: "poison-period",
				workerId: "worker-1",
			},
		},
	]);
});

it("fails only the claimed job that cannot be loaded", async () => {
	const healthyChange = changeFixture({ changeId: "healthy-change" });
	const healthyUsage = usageFixture({ jobId: "healthy-period", periodId: "healthy-period" });
	const { repository, calls } = recordingRepository({
		changes: [healthyChange],
		usage: [healthyUsage],
	});
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository: {
			...repository,
			async claimSubscriptionChanges() {
				return [
					claimedChange(changeFixture({ changeId: "poison-change" })),
					claimedChange(healthyChange),
				];
			},
			async loadClaimedSubscriptionChange(projectInstanceId, changeId, workerId) {
				if (changeId === "poison-change") {
					throw new Error("Target plan has no Stripe recurring prices");
				}
				return await repository.loadClaimedSubscriptionChange(
					projectInstanceId,
					changeId,
					workerId,
				);
			},
			async materializeAndClaimUsageInvoicePeriods() {
				return {
					materialized: 2,
					jobs: [
						claimedUsageJob(usageFixture({ jobId: "poison-period", periodId: "poison-period" })),
						claimedUsageJob(healthyUsage),
					],
				};
			},
			async loadClaimedUsageInvoiceJob(projectInstanceId, jobKind, jobId, workerId) {
				if (jobId === "poison-period") {
					throw new Error("Usage invoice period poison-period cannot be invoiced");
				}
				return await repository.loadClaimedUsageInvoiceJob(
					projectInstanceId,
					jobKind,
					jobId,
					workerId,
				);
			},
		},
		adapterForJob: committedAdapter,
		logger: { error() {} },
	});

	expect(await worker.runOnce()).toEqual({
		materializedUsagePeriods: 2,
		subscriptionChangesApplied: 1,
		subscriptionChangesCancelled: 0,
		usageInvoicesCreated: 1,
		usageAdjustmentsCreated: 0,
		failed: 2,
	});
	expect(
		calls.map(({ kind, changeId, jobId, error }) => ({ kind, changeId, jobId, error })),
	).toEqual([
		{
			kind: "change_failed",
			changeId: "poison-change",
			jobId: undefined,
			error: "Target plan has no Stripe recurring prices",
		},
		{
			kind: "change_applied",
			changeId: "healthy-change",
			jobId: undefined,
			error: undefined,
		},
		{
			kind: "usage_failed",
			changeId: undefined,
			jobId: "poison-period",
			error: "Usage invoice period poison-period cannot be invoiced",
		},
		{
			kind: "usage_succeeded",
			changeId: undefined,
			jobId: "healthy-period",
			error: undefined,
		},
	]);
});

it("skips a claimed job whose lease was lost without marking it", async () => {
	const warned: Array<{ message: string; context?: Record<string, unknown> }> = [];
	const { repository, calls } = recordingRepository({});
	let adapterCalls = 0;
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository: {
			...repository,
			async claimSubscriptionChanges() {
				return [claimedChange(changeFixture({ changeId: "reclaimed-change" }))];
			},
			async materializeAndClaimUsageInvoicePeriods() {
				return {
					materialized: 0,
					jobs: [
						claimedUsageJob(
							usageFixture({ jobId: "reclaimed-period", periodId: "reclaimed-period" }),
						),
					],
				};
			},
		},
		adapterForJob() {
			adapterCalls += 1;
			return committedAdapter();
		},
		logger: {
			error() {},
			warn(message, context) {
				warned.push({ message, context });
			},
		},
	});

	expect(await worker.runOnce()).toEqual({
		materializedUsagePeriods: 0,
		subscriptionChangesApplied: 0,
		subscriptionChangesCancelled: 0,
		usageInvoicesCreated: 0,
		usageAdjustmentsCreated: 0,
		failed: 0,
	});
	expect(calls).toEqual([]);
	expect(adapterCalls).toBe(0);
	expect(warned).toEqual([
		{
			message: "Subscription change lease lost",
			context: {
				projectKey: "acme",
				changeId: "reclaimed-change",
				workerId: "worker-1",
			},
		},
		{
			message: "Usage invoice lease lost",
			context: {
				projectKey: "acme",
				jobKind: "period",
				jobId: "reclaimed-period",
				workerId: "worker-1",
			},
		},
	]);
});

it("still invoices usage when the subscription change claim throws", async () => {
	const logged: Array<{ message: string; context?: Record<string, unknown> }> = [];
	const usage = usageFixture();
	const { repository, calls } = recordingRepository({ usage: [usage] });
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository: {
			...repository,
			async claimSubscriptionChanges() {
				throw new Error("deadlock detected");
			},
		},
		adapterForJob: committedAdapter,
		logger: {
			error(message, _error, context) {
				logged.push({ message, context });
			},
		},
	});

	expect(await worker.runOnce()).toEqual({
		materializedUsagePeriods: 1,
		subscriptionChangesApplied: 0,
		subscriptionChangesCancelled: 0,
		usageInvoicesCreated: 1,
		usageAdjustmentsCreated: 0,
		failed: 1,
	});
	expect(calls.map(({ kind, jobId }) => ({ kind, jobId }))).toEqual([
		{ kind: "usage_succeeded", jobId: "period-1" },
	]);
	expect(logged).toEqual([
		{ message: "Subscription change claim failed", context: { workerId: "worker-1" } },
	]);
});

it("still applies changes when the usage invoice claim throws", async () => {
	const logged: Array<{ message: string; context?: Record<string, unknown> }> = [];
	const change = changeFixture();
	const { repository, calls } = recordingRepository({ changes: [change] });
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository: {
			...repository,
			async materializeAndClaimUsageInvoicePeriods() {
				throw new Error("deadlock detected");
			},
		},
		adapterForJob: committedAdapter,
		logger: {
			error(message, _error, context) {
				logged.push({ message, context });
			},
		},
	});

	expect(await worker.runOnce()).toEqual({
		materializedUsagePeriods: 0,
		subscriptionChangesApplied: 1,
		subscriptionChangesCancelled: 0,
		usageInvoicesCreated: 0,
		usageAdjustmentsCreated: 0,
		failed: 1,
	});
	expect(calls.map(({ kind }) => kind)).toEqual(["change_applied"]);
	expect(logged).toEqual([
		{ message: "Usage invoice claim failed", context: { workerId: "worker-1" } },
	]);
});

it("reports staging and materialization failures without abandoning the poll", async () => {
	const logged: Array<{ message: string; context?: Record<string, unknown> }> = [];
	const { repository } = recordingRepository({});
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository: {
			...repository,
			async claimSubscriptionChanges(_workerId, _limit, options) {
				options?.onStagingError?.(new Error("staging deadlock"));
				return [];
			},
			async materializeAndClaimUsageInvoicePeriods(_workerId, _limit, options) {
				options?.onMaterializationError?.(new Error("Tiered pricing requires at least one tier"), {
					projectInstanceId: projectInstanceContext().projectInstanceId,
					subscriptionId: "sub_broken",
				});
				return { materialized: 1, jobs: [] };
			},
		},
		adapterForJob: committedAdapter,
		logger: {
			error(message, _error, context) {
				logged.push({ message, context });
			},
		},
	});

	expect(await worker.runOnce()).toEqual({
		materializedUsagePeriods: 1,
		subscriptionChangesApplied: 0,
		subscriptionChangesCancelled: 0,
		usageInvoicesCreated: 0,
		usageAdjustmentsCreated: 0,
		failed: 0,
	});
	expect(logged).toEqual([
		{ message: "Catalog migration staging failed", context: { workerId: "worker-1" } },
		{
			message: "Usage invoice materialization failed",
			context: {
				projectInstanceId: projectInstanceContext().projectInstanceId,
				subscriptionId: "sub_broken",
				workerId: "worker-1",
			},
		},
	]);
});

it("fails jobs whose provider adapter does not serve the operation", async () => {
	const { repository, calls } = recordingRepository({
		changes: [
			changeFixture({ changeId: "immediate" }),
			changeFixture({ changeId: "period-end", effectiveMode: "period_end" }),
		],
		usage: [
			usageFixture({ provider: "apple" }),
			usageFixture({ jobKind: "adjustment", jobId: "adjustment-1", adjustmentId: "1" }),
		],
	});
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository,
		adapterForJob: (): RecurringBillingWorkerAdapter => ({}),
		logger: { error() {} },
	});

	expect(await worker.runOnce()).toMatchObject({ failed: 4 });
	expect(calls.map(({ kind, error }) => ({ kind, error }))).toEqual([
		{ kind: "change_failed", error: "stripe provider does not serve subscription.change.apply" },
		{
			kind: "change_failed",
			error: "stripe provider does not serve subscription.change.period_end",
		},
		{
			kind: "usage_failed",
			error: "apple provider does not serve settlement.collect_finalized_charge",
		},
		{ kind: "usage_failed", error: "stripe provider does not serve adjustment.issue" },
	]);
});

it("marks every failing job even when the logger throws", async () => {
	const { repository, calls } = recordingRepository({
		changes: [
			changeFixture({ changeId: "immediate" }),
			changeFixture({ changeId: "period-end", effectiveMode: "period_end" }),
		],
		usage: [usageFixture()],
	});
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository,
		adapterForJob: (): RecurringBillingWorkerAdapter => ({}),
		logger: {
			error() {
				throw new Error("logger is unavailable");
			},
			warn() {
				throw new Error("logger is unavailable");
			},
		},
	});

	expect(await worker.runOnce()).toMatchObject({ failed: 3 });
	expect(calls.map(({ kind }) => kind)).toEqual(["change_failed", "change_failed", "usage_failed"]);
});

// capability: subscription.change.apply
it("ends a due change whose subscription has already expired without calling the provider", async () => {
	let applyCalls = 0;
	const { repository, calls } = recordingRepository({
		changes: [changeFixture({ subscriptionStatus: "expired" })],
	});
	const metrics = createInMemoryBillingMetrics();
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository,
		metrics,
		adapterForJob: (): RecurringBillingWorkerAdapter => ({
			changes: {
				async apply() {
					applyCalls += 1;
					return { outcome: "committed", providerRequestId: "sub_1", timing };
				},
			},
		}),
		logger: { error() {} },
	});

	expect(await worker.runOnce()).toMatchObject({
		subscriptionChangesApplied: 0,
		subscriptionChangesCancelled: 1,
		failed: 0,
	});
	expect(applyCalls).toBe(0);
	expect(calls).toEqual([
		{
			kind: "change_cancelled",
			projectInstanceId: projectInstanceContext().projectInstanceId,
			changeId: "change-1",
			reason: "The subscription is expired and can no longer be changed",
			workerId: "worker-1",
		},
	]);
	expect(metrics.renderPrometheus()).toContain(
		'billing_worker_jobs_total{operation="subscription_change",result="cancelled",worker="recurring_billing"} 1',
	);
});

// capability: subscription.change.apply
it("ends a change the provider superseded without calling the provider", async () => {
	let applyCalls = 0;
	const { repository, calls } = recordingRepository({
		changes: [changeFixture({ sourceSuperseded: true })],
	});
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository,
		adapterForJob: (): RecurringBillingWorkerAdapter => ({
			changes: {
				async apply() {
					applyCalls += 1;
					return { outcome: "committed", providerRequestId: "sub_1", timing };
				},
			},
		}),
		logger: { error() {} },
	});

	expect(await worker.runOnce()).toMatchObject({
		subscriptionChangesApplied: 0,
		subscriptionChangesCancelled: 1,
		failed: 0,
	});
	expect(applyCalls).toBe(0);
	expect(calls).toEqual([
		{
			kind: "change_cancelled",
			projectInstanceId: projectInstanceContext().projectInstanceId,
			changeId: "change-1",
			reason: "The subscription moved to another plan version at the provider",
			workerId: "worker-1",
		},
	]);
});

// capability: subscription.change.apply
it("ends a change the provider refuses because the subscription is gone, and retries other errors", async () => {
	const { repository, calls } = recordingRepository({
		changes: [
			changeFixture({ changeId: "gone" }),
			changeFixture({ changeId: "already-cancelled" }),
			changeFixture({ changeId: "transient" }),
		],
	});
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository,
		adapterForJob: (): RecurringBillingWorkerAdapter => ({
			changes: {
				async apply(operation) {
					if (operation.changeId === "gone") {
						throw new Error("No such subscription: 'sub_1'");
					}
					if (operation.changeId === "already-cancelled") {
						throw new Error("You cannot update a canceled subscription");
					}
					throw new Error("Stripe is temporarily unavailable");
				},
			},
		}),
		logger: { error() {}, warn() {} },
	});

	expect(await worker.runOnce()).toMatchObject({
		subscriptionChangesApplied: 0,
		subscriptionChangesCancelled: 2,
		failed: 1,
	});
	expect(calls.map(({ kind, changeId }) => ({ kind, changeId }))).toEqual([
		{ kind: "change_cancelled", changeId: "gone" },
		{ kind: "change_cancelled", changeId: "already-cancelled" },
		{ kind: "change_failed", changeId: "transient" },
	]);
});

// capability: subscription.change.apply
it("counts a failure, not a cancellation, when the terminal mark cannot be written", async () => {
	const { repository } = recordingRepository({
		changes: [changeFixture({ subscriptionStatus: "expired" })],
	});
	const metrics = createInMemoryBillingMetrics();
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository: {
			...repository,
			async markSubscriptionChangeCancelled() {
				throw new Error("Subscription change change-1 was not owned by worker");
			},
		},
		metrics,
		adapterForJob: (): RecurringBillingWorkerAdapter => ({
			changes: {
				async apply() {
					return { outcome: "committed", providerRequestId: "sub_1", timing };
				},
			},
		}),
		logger: { error() {} },
	});

	// The row stays `processing` for its lease to expire, so the next claim decides its fate.
	expect(await worker.runOnce()).toMatchObject({
		subscriptionChangesApplied: 0,
		subscriptionChangesCancelled: 0,
		failed: 1,
	});
	expect(metrics.renderPrometheus()).toContain(
		'billing_worker_jobs_total{operation="subscription_change",result="failed",worker="recurring_billing"} 1',
	);
	expect(metrics.renderPrometheus()).not.toContain('result="cancelled"');
});

it("keeps an uncertain provider write retryable even when it mentions a cancelled subscription", async () => {
	const { repository, calls } = recordingRepository({ changes: [changeFixture()] });
	const worker = new RecurringBillingWorker({
		projectContextResolver: workerProjectResolver,
		workerId: "worker-1",
		repository,
		adapterForJob: (): RecurringBillingWorkerAdapter => ({
			changes: {
				async apply() {
					return {
						outcome: "uncertain",
						correlation: { requestKey: "no such subscription" },
						timing,
					};
				},
			},
		}),
		logger: { error() {} },
	});

	expect(await worker.runOnce()).toMatchObject({ subscriptionChangesCancelled: 0, failed: 1 });
	expect(calls.map(({ kind }) => kind)).toEqual(["change_failed"]);
});

const usageRecoveryConfig = buildStripeConfig({
	secretKey: "sk_test_usage_worker_recovery",
	webhookSecret: "whsec_test_usage_worker_recovery",
	checkoutSuccessUrl: "https://app.example.test/success",
	checkoutCancelUrl: "https://app.example.test/cancel",
	portalReturnUrl: "https://app.example.test/billing",
});

function usageRecoveryProvider(client: FakeStripeBillingClient) {
	return new StripeBillingService({
		config: {
			checkoutSuccessUrl: usageRecoveryConfig.checkoutSuccessUrl,
			checkoutCancelUrl: usageRecoveryConfig.checkoutCancelUrl,
			portalReturnUrl: usageRecoveryConfig.portalReturnUrl,
		},
		client,
		repository: { readStripeClock: async () => new Date() } as never,
	});
}

function instrumentUsageClient(client: FakeStripeBillingClient) {
	const counts = { create: 0, line: 0, finalize: 0, pay: 0 };
	const invoiceIds: string[] = [];
	const create = client.createInvoice.bind(client);
	client.createInvoice = async (...args) => {
		counts.create += 1;
		const invoice = await create(...args);
		invoiceIds.push(invoice.id);
		return invoice;
	};
	const addLine = client.addInvoiceLines.bind(client);
	client.addInvoiceLines = async (...args) => {
		counts.line += 1;
		return await addLine(...args);
	};
	const finalize = client.finalizeInvoice.bind(client);
	client.finalizeInvoice = async (...args) => {
		counts.finalize += 1;
		return await finalize(...args);
	};
	const pay = client.payInvoice.bind(client);
	client.payInvoice = async (...args) => {
		counts.pay += 1;
		return await pay(...args);
	};
	return { counts, invoiceIds };
}

function usageRecoveryRepository(
	overrides: {
		checkpoint?: (externalInvoiceId: string, workerId: string) => Promise<void>;
		markSucceeded?: (externalInvoiceId: string, workerId: string) => Promise<void>;
		markFailed?: (error: string, workerId: string) => Promise<void>;
	} = {},
) {
	const base = usageFixture({ jobKind: "period" });
	const state = {
		leaseOwner: "worker-a",
		externalInvoiceId: null as string | null,
		attemptedAt: new Date().toISOString(),
		markers: [] as Array<Record<string, unknown>>,
	};
	const repository: RecurringBillingWorkerRepository = {
		async renewSubscriptionChangeLease() {
			return false;
		},
		async renewUsageInvoiceJobLease(_projectId, _jobKind, _jobId, workerId) {
			return state.leaseOwner === workerId;
		},
		async claimSubscriptionChanges() {
			return [];
		},
		async loadClaimedSubscriptionChange() {
			return null;
		},
		async markSubscriptionChangeApplied() {},
		async markSubscriptionChangeFailed() {},
		async markSubscriptionChangeCancelled() {},
		async materializeAndClaimUsageInvoicePeriods() {
			return { materialized: 0, jobs: [claimedUsageJob(base)] };
		},
		async loadClaimedUsageInvoiceJob(_projectId, _jobKind, jobId, workerId) {
			if (state.leaseOwner !== workerId || jobId !== base.jobId) return null;
			return {
				...base,
				externalInvoiceId: state.externalInvoiceId,
				attemptedAt: state.attemptedAt,
			};
		},
		async checkpointUsageInvoice(_projectId, _jobKind, _jobId, externalInvoiceId, workerId) {
			if (overrides.checkpoint !== undefined) {
				await overrides.checkpoint(externalInvoiceId, workerId);
			}
			if (state.leaseOwner !== workerId) {
				throw new Error("Usage invoice checkpoint lost ownership or changed identity");
			}
			state.externalInvoiceId = externalInvoiceId;
			state.markers.push({ kind: "checkpoint", externalInvoiceId, workerId });
		},
		async markUsageInvoiceSucceeded(_projectId, _jobKind, _jobId, externalInvoiceId, workerId) {
			if (overrides.markSucceeded !== undefined) {
				await overrides.markSucceeded(externalInvoiceId, workerId);
			}
			state.markers.push({ kind: "succeeded", externalInvoiceId, workerId });
		},
		async markUsageInvoiceFailed(_projectId, _jobKind, _jobId, error, workerId) {
			if (overrides.markFailed !== undefined) await overrides.markFailed(error, workerId);
			state.markers.push({ kind: "failed", error, workerId });
		},
	};
	return { repository, state };
}

function usageRecoveryWorker(
	workerId: string,
	repository: RecurringBillingWorkerRepository,
	client: FakeStripeBillingClient,
	errors: Array<{ message: string; error: unknown }> = [],
) {
	return new RecurringBillingWorker({
		workerId,
		repository,
		projectContextResolver: workerProjectResolver,
		adapterForJob: () => wrapStripeService(usageRecoveryProvider(client)),
		logger: {
			error(message, error) {
				errors.push({ message, error });
			},
		},
	});
}

it("resumes the same paid usage invoice after >24h instead of creating or paying a second", async () => {
	const client = new FakeStripeBillingClient(usageRecoveryConfig, {
		defaultPaymentMethod: "pm_saved",
	});
	const { counts, invoiceIds } = instrumentUsageClient(client);
	let markersUnavailable = true;
	const { repository, state } = usageRecoveryRepository({
		async markSucceeded() {
			if (markersUnavailable) throw new Error("database disconnected");
		},
		async markFailed() {
			if (markersUnavailable) throw new Error("database disconnected");
		},
	});
	const errors: Array<{ message: string; error: unknown }> = [];
	const first = await usageRecoveryWorker("worker-a", repository, client, errors).runOnce();
	expect(first).toMatchObject({ usageInvoicesCreated: 0, failed: 1 });
	expect(state.externalInvoiceId).toBe(invoiceIds[0] ?? null);
	expect(counts).toEqual({ create: 1, line: 1, finalize: 1, pay: 1 });
	expect(state.markers).toEqual([
		{ kind: "checkpoint", externalInvoiceId: invoiceIds[0], workerId: "worker-a" },
	]);

	client.expireIdempotencyKeys();
	state.attemptedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
	state.leaseOwner = "worker-b";
	markersUnavailable = false;
	const second = await usageRecoveryWorker("worker-b", repository, client, errors).runOnce();
	expect(second).toMatchObject({ usageInvoicesCreated: 1, failed: 0 });
	expect(new Set(invoiceIds).size).toBe(1);
	expect(invoiceIds.every((id) => id === state.externalInvoiceId)).toBe(true);
	expect(counts).toEqual({ create: 1, line: 1, finalize: 1, pay: 1 });
	expect(state.markers.at(-1)).toEqual({
		kind: "succeeded",
		externalInvoiceId: state.externalInvoiceId,
		workerId: "worker-b",
	});
});

it("does not mark another worker's job when the checkpoint lease is lost, and resumes the same invoice", async () => {
	const client = new FakeStripeBillingClient(usageRecoveryConfig, {
		defaultPaymentMethod: "pm_saved",
	});
	const { counts, invoiceIds } = instrumentUsageClient(client);
	let checkpointCalls = 0;
	const { repository, state } = usageRecoveryRepository({
		async checkpoint(_externalInvoiceId, workerId) {
			checkpointCalls += 1;
			if (checkpointCalls === 1) {
				// The lease moved before the fenced checkpoint write could commit.
				state.leaseOwner = workerId === "worker-a" ? "worker-b" : "worker-a";
				throw new Error("Usage invoice checkpoint lost ownership or changed identity");
			}
		},
	});
	const errors: Array<{ message: string; error: unknown }> = [];
	const first = await usageRecoveryWorker("worker-a", repository, client, errors).runOnce();
	expect(first).toMatchObject({ usageInvoicesCreated: 0, failed: 0 });
	expect(state.externalInvoiceId).toBeNull();
	expect(state.markers).toEqual([]);
	expect(counts).toMatchObject({ create: 1, line: 0, finalize: 0, pay: 0 });
	expect(invoiceIds).toHaveLength(1);

	const second = await usageRecoveryWorker("worker-b", repository, client, errors).runOnce();
	expect(second).toMatchObject({ usageInvoicesCreated: 1, failed: 0 });
	expect(new Set(invoiceIds).size).toBe(1);
	expect(invoiceIds.every((id) => id === state.externalInvoiceId)).toBe(true);
	expect(counts).toMatchObject({ create: 2, line: 1, finalize: 1, pay: 1 });
	expect(state.markers).toEqual([
		{
			kind: "checkpoint",
			externalInvoiceId: state.externalInvoiceId,
			workerId: "worker-b",
		},
		{
			kind: "succeeded",
			externalInvoiceId: state.externalInvoiceId,
			workerId: "worker-b",
		},
	]);
});
