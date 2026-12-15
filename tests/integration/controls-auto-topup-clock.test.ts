import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	setSystemTime,
} from "bun:test";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import { linkStripeCustomer, seedPhase3ControlCatalog } from "./helpers/phase3-fixtures";

let context: LocalPostgresContext;
const project = () => integrationProjectContext();

describeLocalPostgres(describe, describe.skip)(
	"controls and auto top-ups on the database clock",
	() => {
		beforeAll(async () => {
			context = await createLocalPostgresContext();
		});
		beforeEach(async () => {
			await resetAndSeedIntegrationData(context.sql);
			await seedPhase3ControlCatalog(context.sql);
		});
		afterEach(() => setSystemTime());
		afterAll(() => context.sql.close());

		it("creates and advances day alerts in the database window while the host clock runs ahead", async () => {
			const [clock] = await context.sql<Array<{ now: Date; day: Date }>>`
			SELECT now() AS now, date_trunc('day', now()) AS day
		`;
			if (!clock) throw new Error("Missing database clock");
			setSystemTime(new Date(clock.now.getTime() + 2 * 86_400_000));
			await context.repository.grantAllocation(project(), {
				billingAccountId: "clock-alert",
				featureKey: "ai_credits",
				quantity: "20",
				sourceKind: "credit_grant",
				sourceKey: "fixture:clock-alert",
			});
			const controls = context.repository.controlsEnterprise;
			const alert = await controls.createUsageAlert(project(), {
				billingAccountId: "clock-alert",
				featureKey: "ai_credits",
				thresholdType: "absolute",
				thresholdValue: "2",
				interval: "day",
				actor: "integration-test",
			});
			expect(alert).toMatchObject({ currentValue: "0", crossed: false });
			const [created] = await context.sql<Array<{ matches: boolean }>>`
			SELECT window_start_at = ${clock.day.toISOString()}::timestamptz AS matches
			FROM usage_alert_states WHERE alert_id = ${alert.id}::bigint
		`;
			expect(created?.matches).toBe(true);

			await context.repository.consumeUsage(project(), {
				billingAccountId: "clock-alert",
				featureKey: "ai_credits",
				quantity: "3",
				idempotencyKey: "clock-alert:consume",
			});
			const [state] = await context.sql<
				Array<{ matches: boolean; current_value: string; crossed: boolean }>
			>`
			SELECT state.window_start_at = date_trunc('day', event.recorded_at) AS matches,
				state.current_value::text, state.crossed
			FROM usage_alert_states state
			CROSS JOIN LATERAL (
				SELECT recorded_at FROM usage_events ORDER BY recorded_at DESC LIMIT 1
			) event
			WHERE state.alert_id = ${alert.id}::bigint
		`;
			expect(state).toEqual({ matches: true, current_value: "3.000000000", crossed: true });
			expect(await controls.listUsageAlerts(project(), "clock-alert")).toMatchObject([
				{ currentValue: "3", crossed: true },
			]);
		});

		it("does not reset recent auto top-up counters when the host clock runs ahead", async () => {
			const account = "clock-topup-ahead";
			await linkStripeCustomer(context.sql, account, "cus_clock_topup");
			await context.repository.grantAllocation(project(), {
				billingAccountId: account,
				featureKey: "ai_credits",
				quantity: "10",
				sourceKind: "credit_grant",
				sourceKey: `fixture:${account}`,
			});
			await context.repository.controlsEnterprise.upsertAutoTopupPolicy(project(), {
				billingAccountId: account,
				featureKey: "ai_credits",
				topupKey: "credits_10",
				provider: "stripe",
				thresholdQuantity: "5",
				cooldownSeconds: 300,
				limitIntervalSeconds: 86_400,
				maxPurchasesPerInterval: 2,
				maxSpendMinor: 1_000,
				maxConsecutiveFailures: 3,
				actor: "integration-test",
			});
			const [stateBefore] = await context.sql<
				Array<{ interval_started_at: Date; purchases: number }>
			>`
			UPDATE auto_topup_states SET interval_started_at = now(),
				purchases_in_interval = 2, spend_minor_in_interval = 998, cooldown_until = NULL
			RETURNING interval_started_at, purchases_in_interval AS purchases
		`;
			const [clock] = await context.sql<Array<{ now: Date }>>`SELECT now() AS now`;
			if (!clock) throw new Error("Missing database clock");
			setSystemTime(new Date(clock.now.getTime() + 2 * 86_400_000));
			await context.repository.consumeUsage(project(), {
				billingAccountId: account,
				featureKey: "ai_credits",
				quantity: "6",
				idempotencyKey: "clock-topup-ahead:consume",
			});
			expect(await context.sql`SELECT id FROM auto_topup_jobs`).toHaveLength(0);
			const [state] = await context.sql<
				Array<{ interval_started_at: Date; purchases: number; spend: string }>
			>`
			SELECT interval_started_at, purchases_in_interval AS purchases,
				spend_minor_in_interval::text AS spend
			FROM auto_topup_states
		`;
			expect(state).toEqual({
				interval_started_at: stateBefore?.interval_started_at,
				purchases: 2,
				spend: "998",
			});
		});

		it("stamps scheduled cooldown and interval reset from the database clock", async () => {
			const account = "clock-topup-stamp";
			await linkStripeCustomer(context.sql, account, "cus_clock_stamp");
			await context.repository.grantAllocation(project(), {
				billingAccountId: account,
				featureKey: "ai_credits",
				quantity: "10",
				sourceKind: "credit_grant",
				sourceKey: `fixture:${account}`,
			});
			await context.repository.controlsEnterprise.upsertAutoTopupPolicy(project(), {
				billingAccountId: account,
				featureKey: "ai_credits",
				topupKey: "credits_10",
				provider: "stripe",
				thresholdQuantity: "5",
				cooldownSeconds: 300,
				limitIntervalSeconds: 86_400,
				maxPurchasesPerInterval: 2,
				maxSpendMinor: 1_000,
				maxConsecutiveFailures: 3,
				actor: "integration-test",
			});
			await context.sql`
			UPDATE auto_topup_states SET interval_started_at = now() - interval '2 days',
				purchases_in_interval = 2, cooldown_until = now() - interval '1 hour'
		`;
			const [clock] = await context.sql<Array<{ now: Date }>>`SELECT now() AS now`;
			if (!clock) throw new Error("Missing database clock");
			setSystemTime(new Date(clock.now.getTime() - 2 * 86_400_000));
			await context.repository.consumeUsage(project(), {
				billingAccountId: account,
				featureKey: "ai_credits",
				quantity: "6",
				idempotencyKey: "clock-topup-stamp:consume",
			});
			const [scheduled] = await context.sql<
				Array<{ delay: number; jobs: number; purchases: number; reset_near_db: boolean }>
			>`
			SELECT
				(SELECT extract(epoch FROM cooldown_until - clock_timestamp()) FROM auto_topup_states)
					AS delay,
				(SELECT count(*)::integer FROM auto_topup_jobs) AS jobs,
				(SELECT purchases_in_interval FROM auto_topup_states) AS purchases,
				(SELECT abs(extract(epoch FROM interval_started_at - clock_timestamp())) < 5
					FROM auto_topup_states) AS reset_near_db
		`;
			expect(scheduled).toMatchObject({ jobs: 1, purchases: 0, reset_near_db: true });
			expect(Number(scheduled?.delay)).toBeGreaterThan(295);
			expect(Number(scheduled?.delay)).toBeLessThanOrEqual(301);
		});

		it("defers a pending retry while its cooldown is active, then claims it once the cooldown ends", async () => {
			const account = "clock-topup-retry";
			await linkStripeCustomer(context.sql, account, "cus_clock_retry");
			await context.repository.grantAllocation(project(), {
				billingAccountId: account,
				featureKey: "ai_credits",
				quantity: "10",
				sourceKind: "credit_grant",
				sourceKey: `fixture:${account}`,
			});
			await context.repository.controlsEnterprise.upsertAutoTopupPolicy(project(), {
				billingAccountId: account,
				featureKey: "ai_credits",
				topupKey: "credits_10",
				provider: "stripe",
				thresholdQuantity: "5",
				cooldownSeconds: 300,
				limitIntervalSeconds: 86_400,
				maxPurchasesPerInterval: 2,
				maxSpendMinor: 1_000,
				maxConsecutiveFailures: 3,
				actor: "integration-test",
			});
			await context.repository.consumeUsage(project(), {
				billingAccountId: account,
				featureKey: "ai_credits",
				quantity: "6",
				idempotencyKey: "clock-topup-retry:consume",
			});
			const [first] = await context.repository.claimAutoTopupJobs("clock-worker", 1, 300_000);
			if (!first) throw new Error("Expected the scheduled job to be claimed");
			await context.repository.markAutoTopupFailed(first.projectId, first.jobId, "clock-worker", {
				kind: "retryable",
				error: "temporary network failure",
				retryDelayMs: 0,
			});
			expect(await context.repository.claimAutoTopupJobs("clock-worker", 1, 300_000)).toEqual([]);
			const [deferred] = await context.sql<Array<{ delay: number }>>`
			SELECT extract(epoch FROM next_attempt_at - clock_timestamp()) AS delay
			FROM auto_topup_jobs
		`;
			expect(Number(deferred?.delay)).toBeGreaterThan(250);

			await context.sql`UPDATE auto_topup_states SET cooldown_until = now() - interval '1 second'`;
			await context.sql`UPDATE auto_topup_jobs SET next_attempt_at = now() - interval '1 second'`;
			const [retried] = await context.repository.claimAutoTopupJobs("clock-worker", 1, 300_000);
			expect(retried?.jobId).toBe(first.jobId);
			expect(retried?.attempts).toBe(2);
		});
	},
);
