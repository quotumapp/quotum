import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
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
import { integrationProjectReadOnlyCredential } from "./helpers/platform-fixture";

const localDescribe = describeLocalPostgres(describe, describe.skip);
const project = integrationProjectContext();
const billingAccountId = "reported";
const featureId = overageFeatureKey(billingAccountId);
const input = { billingAccountId, featureId, value: "125", operationId: "job" };
const base = `/v1/billing-accounts/${billingAccountId}/usage`;
let context: LocalPostgresContext;

localDescribe("post-fact usage", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
		await seedPhase3ControlCatalog(context.sql);
		await seedOverageSubscriber(context.sql, {
			account: billingAccountId,
			provider: "stripe",
			pricingModel: "volume",
		});
	});
	afterAll(async () => {
		await context.sql.close();
	});

	it("records one scoped event and exposes it through the public recovery and analytics reads", async () => {
		const { app, authHeaders } = createIntegrationApp(context);
		const entityId = "worker";
		await context.repository.controlsEnterprise.createEntity(project, {
			billingAccountId,
			externalId: entityId,
			kind: "team",
		});
		const occurredAt = (await databaseNow(context.sql)).toISOString();
		const submit = (value: string) =>
			testRequest(app, `${base}/track`, {
				method: "POST",
				headers: {
					...authHeaders(),
					"content-type": "application/json",
					"idempotency-key": input.operationId,
				},
				body: JSON.stringify({ featureId, entityId, value, occurredAt }),
			});
		const read = async (path: string, status = 200) => {
			const response = await testRequest(app, base + path, { headers: authHeaders() });
			expect(response.status).toBe(status);
			return (await response.json()).data;
		};
		const first = await submit("0125.00");
		expect(first.status).toBe(200);
		const result = (await first.json()).data;
		expect(result).toMatchObject({
			operation: "track",
			operationId: "job",
			featureId,
			entityId,
			usage: { value: "125" },
			rated: { value: "125" },
			balance: { consumed: "125", granted: "25" },
		});
		expect(result).not.toHaveProperty("allowed");
		expect(result).not.toHaveProperty("reason");
		expect((await (await submit("125")).json()).data).toEqual(result);
		expect((await submit("124")).status).toBe(409);
		expect(await read("/operations/track/job?entityId=worker")).toMatchObject({
			status: "completed",
			outcome: result,
		});
		await read("/operations/track/job", 404);
		const receipt = `/receipts/${result.receiptId}`;
		await read(receipt, 404);
		const snapshot = await read(`${receipt}?entityId=worker`);
		expect(snapshot).toMatchObject({ ...result, billingAccountId, occurredAt, deductionCount: 0 });
		expect(await read(`${receipt}/deductions?entityId=worker`)).toMatchObject({
			items: [],
			nextCursor: null,
		});
		expect(await read("/events?operation=track")).toMatchObject([
			{ operation: "track", id: result.usageEventId, quantity: "125" },
		]);
		await context.repository.customers.entity(
			project,
			billingAccountId,
			entityId,
			{ action: "archive", version: 1 },
			"operator",
		);
		expect((await (await submit("125")).json()).data).toEqual(result);
		await expect(
			context.repository.usageApi.track(project, { ...input, entityId, operationId: "later" }),
		).rejects.toMatchObject({ code: "ENTITY_NOT_FOUND" });
		await context.repository.correctUsage(project, {
			billingAccountId,
			originalUsageEventId: result.usageEventId,
			originalRecordedAt: new Date(result.recordedAt),
			quantity: "125",
			actor: "test",
			reason: "duplicate",
			idempotencyKey: "reverse",
		});
		expect(await read("/series?groupBy=entity&interval=month")).toMatchObject([
			{ quantity: "0", eventCount: 2, groupValue: entityId },
		]);
		expect(await read(`${receipt}?entityId=worker`)).toEqual(snapshot);
	});

	it("serializes concurrent duplicates, alerts once and invoices the volume tier across operations", async () => {
		const { usageApi, controlsEnterprise } = context.repository;
		await controlsEnterprise.createUsageAlert(project, {
			billingAccountId,
			featureKey: featureId,
			thresholdType: "absolute",
			thresholdValue: "100",
			interval: "day",
			actor: "test",
		});
		const results = await Promise.allSettled(
			Array.from({ length: 6 }, () => usageApi.track(project, input)),
		);
		const original = await usageApi.track(project, input);
		expect(results.some((r) => r.status === "fulfilled")).toBe(true);
		expect(
			await context.sql`SELECT id FROM projection_sync_jobs WHERE reason = 'usage_changed'`,
		).toHaveLength(1);
		for (const r of results) {
			if (r.status === "fulfilled") expect(r.value).toEqual(original);
			else expect(r.reason).toMatchObject({ code: "OPERATION_IN_PROGRESS" });
		}
		expect(
			await controlsEnterprise.listUsageAlertEvents(project, billingAccountId, 100),
		).toHaveLength(1);
		expect(await usageApi.consume(project, { ...input, value: "1" })).toMatchObject({
			allowed: true,
			balance: { consumed: "126" },
		});
		await closeUsageWindows(context.sql);
		await context.repository.materializeAndClaimUsageInvoicePeriods("worker", 10);
		expect(
			await context.sql<
				Array<{ amount: string }>
			>`SELECT amount_minor::text AS amount FROM usage_invoice_periods`,
		).toEqual([{ amount: "161" }]);
	});

	it("rejects unsafe requests without accepting an operation and never reuses an expired outcome", async () => {
		const { app, authHeaders } = createIntegrationApp(context);
		const submit = (body: unknown, key = "job", headers = authHeaders()) =>
			testRequest(app, `${base}/track`, {
				method: "POST",
				headers: {
					...headers,
					"content-type": "application/json",
					...(key ? { "idempotency-key": key } : {}),
				},
				body: JSON.stringify(body),
			});
		const valid = { featureId, value: "1" };
		expect((await submit(valid, "")).status).toBe(400);
		expect(
			(
				await submit(valid, "job", {
					authorization: `Bearer ${integrationProjectReadOnlyCredential()}`,
				})
			).status,
		).toBe(403);
		for (const patch of [
			{ value: "0" },
			{ value: "-1" },
			{ value: 1 },
			{ value: "1.11" },
			{ featureKey: featureId },
			{ filters: {} },
			{ metadata: {} },
			{ occurredAt: "2000-01-01T00:00:00.000Z" },
		]) {
			expect((await submit({ ...valid, ...patch })).status).toBe(400);
		}
		const { usageApi } = context.repository;
		await expect(usageApi.track(integrationProjectContext("globex"), input)).rejects.toMatchObject({
			code: "BILLING_ACCOUNT_NOT_FOUND",
		});
		const missing = await submit({ ...valid, featureId: "missing_meter" });
		expect(missing.status).toBe(404);
		expect((await missing.json()).error.code).toBe("FEATURE_NOT_FOUND");
		// Even a legacy postpaid plan item must not make a gauge eligible.
		await context.sql`UPDATE features SET meter_kind='non_consumable' WHERE key=${featureId}`;
		const gauge = await submit(valid);
		expect(gauge.status).toBe(400);
		expect((await gauge.json()).error.code).toBe("FEATURE_OPERATION_UNSUPPORTED");
		expect(await context.sql`SELECT id FROM usage_events`).toHaveLength(0);
		expect(
			await context.sql`SELECT id FROM client_idempotency_claims WHERE operation='track'`,
		).toHaveLength(0);
		await context.sql`UPDATE features SET meter_kind='consumable' WHERE key=${featureId}`;
		await usageApi.track(project, input);
		await context.sql`UPDATE client_idempotency_claims SET created_at=now()-interval '3 days',completed_at=now()-interval '2 days',result_expires_at=now()-interval '1 day' WHERE operation='track'`;
		await expect(usageApi.track(project, input)).rejects.toMatchObject({
			code: "OPERATION_RESULT_EXPIRED",
		});
		expect(await context.sql`SELECT id FROM usage_events`).toHaveLength(1);
	});
});
