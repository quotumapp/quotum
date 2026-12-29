import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { BillingRepository } from "../../src/db/repository";
import type { TransactionalQueryExecutor } from "../../src/db/repository/types";
import {
	materializeUsageInvoicePeriod,
	type UsageInvoicePeriodKey,
} from "../../src/db/repository/usage-invoice-periods";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	databaseNow,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import {
	closeUsageWindows,
	overageFeatureKey,
	seedOverageSubscriber,
} from "./helpers/overage-fixtures";
import { seedPhase3ControlCatalog } from "./helpers/phase3-fixtures";

const localDescribe = describeLocalPostgres(describe, describe.skip);
const project = integrationProjectContext();
const account = "regions";
let context: LocalPostgresContext;

/**
 * A usage invoice period covers every filter and entity window of a plan item in one billing
 * window. Whoever materializes it first, the recurring worker or a closed-period correction,
 * must price the same aggregate: the period's unique key has no filter dimension, so a partial
 * period could never be completed later.
 */
localDescribe("Usage invoice period materialization", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});

	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
		await seedPhase3ControlCatalog(context.sql);
		await seedOverageSubscriber(context.sql, { account, provider: "stripe" });
		await context.sql`
			UPDATE features SET filter_dimensions = ARRAY['region']
			WHERE key = ${overageFeatureKey(account)}
		`;
	});

	afterAll(async () => {
		await context.sql.close();
	});

	it("blocks archiving while closed overage windows await the first invoice segment", async () => {
		await consumeRegion("us");
		await closeUsageWindows(context.sql);
		const entity = await context.repository.controlsEnterprise.createEntity(project, {
			billingAccountId: account,
			externalId: "office",
			kind: "team",
		});
		await context.sql`update subscriptions set status='expired',scope_mode='entity',entity_id=${entity.id} where project_id=${project.projectInstanceId}`;
		await expect(
			context.repository.customers.entity(
				project,
				account,
				"office",
				{ action: "archive", version: 1 },
				"operator",
			),
		).rejects.toMatchObject({ code: "ENTITY_IN_USE" });
	});
	it("preserves included metered access and restores overage after overdue debt clears", async () => {
		const use = (quantity: string, key: string) =>
			context.repository.consumeUsage(project, {
				billingAccountId: account,
				featureKey: overageFeatureKey(account),
				filters: { region: "us" },
				quantity,
				idempotencyKey: key,
			});
		await context.sql`INSERT INTO billing_invoices(project_id,customer_id,subscription_id,external_invoice_id,status,currency,provider_created_at,ar)
 SELECT project_id,customer_id,id,'in_overdue','open','usd',now(),'{"due":1,"remaining":25}' FROM subscriptions WHERE provider='stripe'`;
		await expect(
			context.repository.usageApi.track(project, {
				billingAccountId: account,
				featureId: overageFeatureKey(account),
				value: "1",
				operationId: "overdue",
			}),
		).rejects.toMatchObject({ code: "FEATURE_OPERATION_UNSUPPORTED" });
		expect(await use("25", "included")).toMatchObject({ allowed: true });
		expect(await use("1", "postpaid")).toMatchObject({ allowed: false });
		await context.sql`UPDATE billing_invoices SET status='paid' WHERE external_invoice_id='in_overdue'`;
		expect(await use("1", "settled")).toMatchObject({ allowed: true });
	});
	it("does not treat legacy contract metadata as a collection instruction", async () => {
		await consumeRegion("us");
		await consumeRegion("eu");
		await context.sql`
			INSERT INTO enterprise_contracts(project_id,customer_id,contract_key,version,status,plan_version_id,effective_at,terms,preview_token,intent_hash,created_by,published_at)
			SELECT s.project_id,s.customer_id,'legacy',1,'published',s.plan_version_id,now(),
			'{"terms":{"collection":{"collectionMethod":"send_invoice"}}}',repeat('a',64),repeat('b',64),'merchant',now()
			FROM subscriptions s WHERE s.provider='stripe' LIMIT 1
		`;
		await closeUsageWindows(context.sql);
		await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10);
		const terms = await context.sql`SELECT invoice_terms FROM usage_invoice_periods`;
		expect(terms).toEqual([{ invoice_terms: null }]);
	});
	it("retains subscription net terms after a contract changes to automatic collection", async () => {
		await consumeRegion("us");
		await consumeRegion("eu");
		await context.sql`
			INSERT INTO enterprise_contracts(project_id,customer_id,contract_key,version,status,plan_version_id,effective_at,terms,preview_token,intent_hash,created_by,published_at)
			SELECT s.project_id,s.customer_id,'contract',1,'published',s.plan_version_id,now(),
			'{"collectionApproved":true,"terms":{"collection":{"collectionMethod":"charge_automatically"}}}',repeat('a',64),repeat('b',64),'merchant',now()
			FROM subscriptions s WHERE s.provider='stripe' LIMIT 1
		`;
		await context.sql`
			INSERT INTO provider_operations(project_id,billing_account_id,provider,provider_account_id,connection_version_id,idempotency_key,resource_key,operation,request_hash,request,checkpoint,status,result,provider_object_id)
			SELECT s.project_id,c.billing_account_id,s.provider,coalesce(s.provider_account_id,'acct_demo'),gen_random_uuid(),'invoice-key','invoice-sub','invoice.subscribe',repeat('a',64),
			'{"terms":{"collectionMethod":"send_invoice","netTermsDays":45}}',jsonb_build_object('subscription',s.external_subscription_id),'succeeded','{}','in_1'
			FROM subscriptions s JOIN customers c ON c.id=s.customer_id WHERE s.provider='stripe'
		`;
		await closeUsageWindows(context.sql);
		await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10);
		const terms =
			await context.sql`SELECT invoice_terms->>'netTermsDays' days FROM usage_invoice_periods`;
		expect(terms).toEqual([{ days: "45" }]);
	});
	it("serializes concurrent threshold claims and subtracts issued segments at close", async () => {
		await context.sql`UPDATE price_components SET threshold_amount_minor=50 WHERE component_kind='metered_overage'`;
		await consumeRegion("us");
		const [key] =
			(await context.sql`SELECT project_id "projectId",subscription_id "subscriptionId",anchor_plan_item_id::text "planItemId",window_start_at::text "periodStartAt",window_end_at::text "periodEndAt" FROM usage_windows WHERE subscription_id IS NOT NULL LIMIT 1`) as UsageInvoicePeriodKey[];
		if (!key) throw new Error("No usage window");
		const db = context.db as unknown as TransactionalQueryExecutor;
		const claim = () => db.transaction((tx) => materializeUsageInvoicePeriod(tx, key, true));
		expect(await claim()).toBeNull();
		await consumeRegion("eu");
		const claims = await Promise.all([claim(), claim()]);
		expect(claims.filter(Boolean)).toHaveLength(1);
		expect(await claim()).toBeNull();
		await consumeRegion("ap");
		await closeUsageWindows(context.sql);
		await context.sql`UPDATE usage_invoice_periods SET period_start_at=w.window_start_at,period_end_at=w.window_end_at FROM usage_windows w WHERE w.subscription_id=usage_invoice_periods.subscription_id`;
		await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10);
		const segments =
			await context.sql`SELECT amount_minor::text amount, segment FROM usage_invoice_periods ORDER BY segment DESC`;
		expect(segments).toEqual([
			{ amount: "88", segment: 1 },
			{ amount: "50", segment: 0 },
		]);
	});
	it("never bills a price stored on a meter limit that blocks overage", async () => {
		// Preview now refuses this shape; a catalog published before that keeps its price component,
		// and only an `allowed` limit ever reads it.
		await context.sql`
			UPDATE plan_items SET overage_policy = 'blocked'
			WHERE project_id = ${project.projectInstanceId}::uuid AND overage_policy = 'allowed'
		`;
		expect(
			await context.sql`
				SELECT id FROM price_components
				WHERE project_id = ${project.projectInstanceId}::uuid
					AND component_kind = 'metered_overage'
			`,
		).toHaveLength(1);
		const usage = {
			billingAccountId: account,
			featureKey: overageFeatureKey(account),
			filters: { region: "us" },
		};
		expect(
			await context.repository.consumeUsage(project, {
				...usage,
				quantity: "25",
				idempotencyKey: `${account}:within`,
			}),
		).toMatchObject({ allowed: true });
		expect(
			await context.repository.consumeUsage(project, {
				...usage,
				quantity: "1",
				idempotencyKey: `${account}:above`,
			}),
		).toMatchObject({ allowed: false });
		await closeUsageWindows(context.sql);

		expect(
			(await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10)).materialized,
		).toBe(0);
		expect(await periodRows()).toEqual([]);
	});

	it("invoices every filter window when a correction materializes the period first", async () => {
		const original = await consumeRegion("us");
		await consumeRegion("eu");
		await closeUsageWindows(context.sql);

		await correctTen(original);
		expect(await periodRows()).toEqual([
			{ usage_quantity: "200.000000000", amount_minor: "88", status: "pending" },
		]);
		expect(await adjustmentRows()).toEqual([
			{ quantity: "-10.000000000", amount_minor: "-5", status: "pending" },
		]);

		const claim = await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10);
		expect(claim.materialized).toBe(0);
		expect(claim.jobs.map((job) => job.jobKind)).toEqual(["period"]);
		expect(await periodRows()).toHaveLength(1);
		expect(
			(await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10)).materialized,
		).toBe(0);
	});

	for (const operation of ["consume", "track"] as const)
		it(`reassigns the first 25 included units on a closed-period dimensional ${operation} correction`, async () => {
			await context.sql`UPDATE price_components SET rating_policy='{"dimensions":[{"key":"spot","type":"boolean","values":[true,false]}],"multipliers":[{"key":"spot","when":{"spot":true},"factor":"0.3"}]}' WHERE component_kind='metered_overage'`;
			const subject = { billingAccountId: account, featureId: overageFeatureKey(account) };
			const first = await context.repository.usageApi[operation](project, {
				...subject,
				value: "25",
				dimensions: { spot: false },
				operationId: "first",
			});
			if ("allowed" in first && !first.allowed) throw new Error("Expected metered usage");
			const next = { ...subject, value: "100", dimensions: { spot: true }, operationId: "second" };
			const second = await context.repository.usageApi[operation](project, next);
			expect(second).toMatchObject({ operation, pricing: { dimensions: { spot: true } } });
			await expect(
				context.repository.usageApi[operation](project, { ...next, dimensions: { spot: false } }),
			).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
			await closeUsageWindows(context.sql);
			const claim = await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10);
			expect(claim.jobs).toHaveLength(1);
			expect((await periodRows())[0]).toMatchObject({ amount_minor: "15" });
			if (!first.usageEventId || !first.recordedAt) throw new Error("Missing receipt");
			await correctTen({ usageEventId: first.usageEventId, recordedAt: first.recordedAt });
			expect((await adjustmentRows())[0]).toMatchObject({ amount_minor: "-1" });
		});
	it("adjusts the aggregate period when the worker materializes it before a correction", async () => {
		const original = await consumeRegion("us");
		await consumeRegion("eu");
		await closeUsageWindows(context.sql);

		const claim = await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10);
		expect(claim.materialized).toBe(1);
		expect(await periodRows()).toEqual([
			{ usage_quantity: "200.000000000", amount_minor: "88", status: "processing" },
		]);

		await correctTen(original);
		expect(await periodRows()).toHaveLength(1);
		expect(await adjustmentRows()).toEqual([
			{ quantity: "-10.000000000", amount_minor: "-5", status: "pending" },
		]);
		expect(
			(await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10)).materialized,
		).toBe(0);
	});

	it("keeps an open window out of the correction path", async () => {
		const original = await consumeRegion("us");
		await consumeRegion("eu");

		await correctTen(original);
		expect(await periodRows()).toEqual([]);
		expect(await adjustmentRows()).toEqual([]);
		const [window] = await context.sql<Array<{ usage: string }>>`
			SELECT usage::text AS usage
			FROM usage_windows
			WHERE id = (
				SELECT (metadata->>'usageWindowId')::bigint FROM usage_events
				WHERE id = ${original.usageEventId}::uuid
			)
		`;
		// Both regions count in the account's one window; the correction lowers it while it is open.
		expect(window?.usage).toBe("190.000000000");
	});

	it("waits for an outstanding reservation before invoicing the period", async () => {
		const windowEnd = await closePeriodSoon();
		await consumeRegion("us");
		const reservation = await reserveRegion("us", 300);
		await sleepPast(windowEnd);

		const deferred = await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10);
		expect(deferred).toEqual({ materialized: 0, jobs: [] });
		expect(await periodRows()).toEqual([]);

		const confirmation = await context.repository.confirmUsageReservation(project, {
			billingAccountId: account,
			reservationId: reservation,
			quantity: "50",
			idempotencyKey: `${account}:confirm`,
		});
		expect(confirmation).toMatchObject({ allowed: true, status: "confirmed" });
		expect(await windowUsage()).toEqual(["150.000000000"]);

		const claim = await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10);
		expect(claim.materialized).toBe(1);
		expect(await periodRows()).toEqual([
			{ usage_quantity: "150.000000000", amount_minor: "63", status: "processing" },
		]);
		expect(await adjustmentRows()).toEqual([]);
	});

	it("invoices the period once its reservation has expired", async () => {
		const windowEnd = await closePeriodSoon();
		await consumeRegion("us");
		const reservation = await reserveRegion("us", 1);
		const [held] = await context.sql<Array<{ expires_at: Date }>>`
			SELECT expires_at FROM reservations WHERE id = ${reservation}::uuid
		`;
		if (held === undefined) throw new Error("Expected the reservation row");
		await sleepPast(new Date(Math.max(windowEnd.getTime(), held.expires_at.getTime())));

		const claim = await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10);
		expect(claim.materialized).toBe(1);
		expect(await periodRows()).toEqual([
			{ usage_quantity: "100.000000000", amount_minor: "38", status: "processing" },
		]);

		const confirmation = await context.repository.confirmUsageReservation(project, {
			billingAccountId: account,
			reservationId: reservation,
			quantity: "50",
			idempotencyKey: `${account}:confirm-expired`,
		});
		expect(confirmation).toMatchObject({ allowed: false, status: "expired" });
		expect(await windowUsage()).toEqual(["100.000000000"]);
		expect(await adjustmentRows()).toEqual([]);
	});

	it("bills a confirmation against a period a correction already materialized", async () => {
		const windowEnd = await closePeriodSoon();
		const original = await consumeRegion("us");
		await consumeRegion("us", "again");
		const reservation = await reserveRegion("us", 300);
		await sleepPast(windowEnd);

		await correctTen(original);
		expect(await periodRows()).toEqual([
			{ usage_quantity: "200.000000000", amount_minor: "88", status: "pending" },
		]);

		const confirmation = await context.repository.confirmUsageReservation(project, {
			billingAccountId: account,
			reservationId: reservation,
			quantity: "50",
			idempotencyKey: `${account}:confirm-late`,
		});
		expect(confirmation).toMatchObject({ allowed: true, status: "confirmed" });
		expect(await windowUsage()).toEqual(["250.000000000"]);
		// 240 invoiced units rate to 108; the period (88) and its adjustments (-5, +25) add up.
		expect(await adjustmentRows()).toEqual([
			{ quantity: "-10.000000000", amount_minor: "-5", status: "pending" },
			{ quantity: "50.000000000", amount_minor: "25", status: "pending" },
		]);
		expect(await periodRows()).toHaveLength(1);
		expect(
			(await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10)).materialized,
		).toBe(0);
	});

	it("keeps a confirmation in its window and period when stored reservation bounds differ", async () => {
		const windowEnd = await closePeriodSoon();
		const original = await consumeRegion("us");
		await consumeRegion("us", "again");
		const reservation = await reserveRegion("us", 300);
		// A drifted or legacy reservation copy must not make the window row stop being the source
		// of truth for the increment and the late invoice adjustment.
		await context.sql`
			UPDATE reservations
			SET usage_window_start_at = usage_window_start_at - interval '1 second',
				usage_window_end_at = usage_window_end_at + interval '1 second'
			WHERE id = ${reservation}::uuid
		`;
		await sleepPast(windowEnd);
		await correctTen(original);
		expect(await periodRows()).toEqual([
			{ usage_quantity: "200.000000000", amount_minor: "88", status: "pending" },
		]);

		const confirmation = await context.repository.confirmUsageReservation(project, {
			billingAccountId: account,
			reservationId: reservation,
			quantity: "50",
			idempotencyKey: `${account}:confirm-drifted-bounds`,
		});
		expect(confirmation).toMatchObject({ allowed: true, status: "confirmed" });
		expect(await windowUsage()).toEqual(["250.000000000"]);
		expect(await adjustmentRows()).toEqual([
			{ quantity: "-10.000000000", amount_minor: "-5", status: "pending" },
			{ quantity: "50.000000000", amount_minor: "25", status: "pending" },
		]);
	});

	it("bills a confirmation delayed across expiry after its reservation clock was read", async () => {
		const windowEnd = await closePeriodSoon();
		const original = await consumeRegion("us");
		await consumeRegion("us", "again");
		const reservationId = await reserveRegion("us", 300);
		const sampled = Promise.withResolvers<Date>();
		const release = Promise.withResolvers<void>();
		const database = context.db as unknown as TransactionalQueryExecutor;
		const dialect = new PgDialect();
		const delayed = new BillingRepository({
			execute: (query) => database.execute(query),
			transaction: (callback) =>
				database.transaction((tx) =>
					callback({
						async execute<T>(query: Parameters<typeof tx.execute>[0]): Promise<T[]> {
							const rows = await tx.execute<T>(query);
							if (/clock_timestamp\(\) AS db_now/.test(dialect.sqlToQuery(query).sql)) {
								const row = rows[0] as { db_now: Date | string } | undefined;
								if (!row) throw new Error("Missing reservation clock");
								sampled.resolve(new Date(row.db_now));
								await release.promise;
							}
							return rows;
						},
					}),
				),
		});
		const input = {
			billingAccountId: account,
			reservationId,
			quantity: "50",
			idempotencyKey: `${account}:wait-confirm`,
		};
		const confirming = delayed.confirmUsageReservation(project, input);
		try {
			expect((await sampled.promise).getTime()).toBeLessThan(windowEnd.getTime());
			await sleepPast(windowEnd);
			await correctTen(original);
			expect(await periodRows()).toHaveLength(1);
		} finally {
			release.resolve();
		}
		const confirmed = await confirming;
		expect(confirmed).toMatchObject({ allowed: true, status: "confirmed" });
		expect(await context.repository.confirmUsageReservation(project, input)).toEqual(confirmed);
		const adjustments = await adjustmentRows();
		expect(
			adjustments.sort((left, right) => Number(left.quantity) - Number(right.quantity)),
		).toEqual([
			{ quantity: "-10.000000000", amount_minor: "-5", status: "pending" },
			{ quantity: "50.000000000", amount_minor: "25", status: "pending" },
		]);
	});
});

/**
 * Ends the subscriber's current period shortly, so its usage window closes on its own. The end is
 * still ahead on both clocks, so usage recorded before it lands in the closing window.
 */
async function closePeriodSoon(): Promise<Date> {
	const ahead = Math.max(Date.now(), (await databaseNow(context.sql)).getTime());
	const end = new Date(ahead + 1500);
	await context.sql`
		UPDATE subscriptions SET current_period_end = ${end.toISOString()}
		WHERE project_id = ${project.projectInstanceId}::uuid
			AND external_subscription_id = ${`sub_${account}`}
	`;
	return end;
}

/**
 * Waits until both clocks have passed `instant`: the database closes windows and expires holds by
 * `now()`, while metering reads the host clock. Neither is assumed to agree with the other.
 */
async function sleepPast(instant: Date): Promise<void> {
	for (;;) {
		const behind = Math.min(Date.now(), (await databaseNow(context.sql)).getTime());
		if (behind > instant.getTime()) return;
		await Bun.sleep(instant.getTime() - behind + 1);
	}
}

async function reserveRegion(region: string, expiresInSeconds: number): Promise<string> {
	const reservation = await context.repository.reserveUsage(project, {
		billingAccountId: account,
		featureKey: overageFeatureKey(account),
		quantity: "50",
		filters: { region },
		expiresInSeconds,
		idempotencyKey: `${account}:${region}:reserve`,
	});
	expect(reservation).toMatchObject({ allowed: true });
	if (reservation.reservationId === null) throw new Error("Expected an accepted reservation");
	return reservation.reservationId;
}

async function windowUsage(): Promise<string[]> {
	const rows = await context.sql<Array<{ usage: string }>>`
		SELECT usage::text AS usage FROM usage_windows
		WHERE project_id = ${project.projectInstanceId}::uuid
		ORDER BY id
	`;
	return rows.map((row) => row.usage);
}

async function consumeRegion(region: string, key = region) {
	const receipt = await context.repository.consumeUsage(project, {
		billingAccountId: account,
		featureKey: overageFeatureKey(account),
		quantity: "100",
		filters: { region },
		idempotencyKey: `${account}:${key}`,
	});
	expect(receipt).toMatchObject({ allowed: true });
	if (receipt.usageEventId === null || receipt.recordedAt === null) {
		throw new Error(`Expected an accepted usage event for ${region}`);
	}
	return { usageEventId: receipt.usageEventId, recordedAt: receipt.recordedAt };
}

async function correctTen(receipt: { usageEventId: string; recordedAt: string }): Promise<void> {
	await context.repository.correctUsage(project, {
		billingAccountId: account,
		originalUsageEventId: receipt.usageEventId,
		originalRecordedAt: new Date(receipt.recordedAt),
		quantity: "10",
		reason: "period materialization correction",
		actor: "usage-invoice-periods-test",
		idempotencyKey: `${account}:correct`,
	});
}

async function periodRows() {
	return await context.sql<Array<{ usage_quantity: string; amount_minor: string; status: string }>>`
		SELECT usage_quantity::text AS usage_quantity, amount_minor::text AS amount_minor, status
		FROM usage_invoice_periods
		WHERE project_id = ${project.projectInstanceId}::uuid
		ORDER BY created_at
	`;
}

async function adjustmentRows() {
	return await context.sql<Array<{ quantity: string; amount_minor: string; status: string }>>`
		SELECT quantity::text AS quantity, amount_minor::text AS amount_minor, status
		FROM usage_invoice_adjustments
		WHERE project_id = ${project.projectInstanceId}::uuid
		ORDER BY created_at
	`;
}
