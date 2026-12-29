import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { SQL } from "bun";
import type { AuthoredCatalogIntent, AuthoredPlanIntent } from "../../src/catalog/types";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";

const localDescribe = describeLocalPostgres(describe, describe.skip);
let context: LocalPostgresContext;
/**
 * Each subscription pins the catalog revision it was bought from, so an account that bought its
 * base plan from one revision and an add-on from a later one holds two rate cards for a meter.
 */
localDescribe("rate cards across an account's pinned revisions", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
		await publish(catalog("0.005", [plan("pro", "base")]), null);
		await publish(catalog("0.01", [plan("pro", "base", 2), plan("boost", "addon")]), 1);
	});
	afterAll(async () => {
		await context.sql.close();
	});

	it("persists declared dimensions when the base rate needs no overrides", async () => {
		const intent = catalog("1", [plan("pro", "base", 3), plan("boost", "addon")]);
		const meter = intent.features.find((f) => f.key === "model_tokens");
		if (!meter) throw new Error("Missing fixture");
		meter.dimensions = [{ key: "gpu", type: "string", values: ["H100"] }];
		await publish(intent, 2);
		await subscribe(context.sql, "declared", "pro", 3);
		await grantCredits("declared");
		const subject = { billingAccountId: "declared", featureKey: "model_tokens", quantity: "10" };
		expect(
			await context.repository.checkUsage(integrationProjectContext(), {
				...subject,
				dimensions: { gpu: "H100" },
			}),
		).toMatchObject({
			walletQuantity: "10",
			rateCard: { pricing: { dimensions: { gpu: "H100" }, rule: null } },
		});
		await expect(
			context.repository.checkUsage(integrationProjectContext(), subject),
		).rejects.toThrow("Missing pricing dimension");
	});
	it("pins dimensional prices, holds, and replay to the authored rules", async () => {
		const intent = catalog("1", [plan("pro", "base", 3), plan("boost", "addon")]);
		const meter = intent.features.find((f) => f.key === "model_tokens");
		if (!meter || !intent.rateCards[0]) throw new Error("Missing fixture");
		meter.dimensions = [
			{ key: "gpu", type: "string", values: ["H100", "A100"] },
			{ key: "spot", type: "boolean", values: [true, false], fallback: false },
		];
		intent.rateCards[0].rates = [{ key: "h100", when: { gpu: "H100" }, ratePerUnit: "20" }];
		intent.rateCards[0].multipliers = [{ key: "spot", when: { spot: true }, factor: "0.3" }];
		await publish(intent, 2);
		await subscribe(context.sql, "compute", "pro", 3);
		await grantCredits("compute");
		const p = integrationProjectContext();
		const subject = { billingAccountId: "compute", featureKey: "model_tokens", quantity: "10" };
		await expect(context.repository.checkUsage(p, subject)).rejects.toThrow(
			"Missing pricing dimension",
		);
		expect(
			await context.repository.checkUsage(p, { ...subject, dimensions: { gpu: "H100" } }),
		).toMatchObject({ walletQuantity: "200", allowed: false });
		const input = { ...subject, dimensions: { gpu: "H100", spot: true }, idempotencyKey: "rated" };
		const first = await context.repository.consumeUsage(p, input);
		expect(first).toMatchObject({
			walletQuantity: "60",
			allowed: true,
			rateCard: { pricing: { dimensions: input.dimensions, revision: 3, rule: "h100" } },
		});
		expect(await context.repository.consumeUsage(p, input)).toMatchObject({
			usageEventId: first.usageEventId,
			walletQuantity: "60",
		});
		await expect(
			context.repository.consumeUsage(p, { ...input, dimensions: { gpu: "A100" } }),
		).rejects.toThrow();
	});

	it("reconciles paged typed groups and entity drill-down against recorded usage", async () => {
		const intent = catalog("2", [plan("pro", "base", 3), plan("boost", "addon")]);
		const meter = intent.features.find((f) => f.key === "model_tokens");
		if (!meter) throw new Error("Missing fixture");
		meter.dimensions = [
			{ key: "gpu", type: "string", values: ["A100", "H100"] },
			{ key: "spot", type: "boolean", values: [true, false], fallback: false },
		];
		await publish(intent, 2);
		await subscribe(context.sql, "analytics", "pro", 3);
		await grantCredits("analytics");
		const p = integrationProjectContext();
		await context.sql`INSERT INTO entities (project_id,customer_id,external_id,kind)
 SELECT project_id,id,'seat-a','seat' FROM customers WHERE billing_account_id='analytics'`;
		const subject = { billingAccountId: "analytics", featureKey: "model_tokens" };
		const first = await context.repository.consumeUsage(p, {
			...subject,
			quantity: "10",
			dimensions: { gpu: "H100", spot: true },
			idempotencyKey: "h",
			entityId: "seat-a",
		});
		await context.repository.consumeUsage(p, {
			...subject,
			quantity: "4",
			dimensions: { gpu: "A100" },
			idempotencyKey: "a",
		});
		await context.repository.correctUsage(p, {
			billingAccountId: "analytics",
			originalUsageEventId: first.usageEventId ?? "",
			originalRecordedAt: new Date(first.recordedAt ?? ""),
			quantity: "2",
			idempotencyKey: "correct",
			actor: "test",
			reason: "duplicate",
		});
		const { app, authHeaders } = createIntegrationApp({
			env: context.env,
			repository: context.repository,
		});
		const get = (path: string) =>
			testRequest(app, `/v1/billing-accounts/analytics/usage/${path}`, { headers: authHeaders() });
		const query = "series?interval=month&groupBy=dimension.gpu&featureKey=model_tokens&limit=1";
		const page = await (await get(query)).json();
		expect(page.data).toMatchObject([
			{
				groupValue: "A100",
				quantity: "4",
				walletQuantity: "8",
				walletFeatureKey: "ai_credits",
				eventCount: 1,
			},
		]);
		const cursor = page.meta.nextCursor;
		const second = await (await get(`${query}&cursor=${cursor}`)).json();
		expect(second.data).toMatchObject([
			{ groupValue: "H100", quantity: "8", walletQuantity: "16", eventCount: 2 },
		]);
		expect(second.meta.nextCursor).toBeNull();
		const byEntity = await (await get("series?groupBy=entity&limit=1")).json();
		expect(byEntity.data).toMatchObject([{ groupValue: null, quantity: "4" }]);
		const nextEntity = await (
			await get(`series?groupBy=entity&limit=1&cursor=${byEntity.meta.nextCursor}`)
		).json();
		expect(nextEntity.data).toMatchObject([{ groupValue: "seat-a", quantity: "8" }]);
		const bySpot = await (
			await get("series?groupBy=dimension.spot&featureKey=model_tokens")
		).json();
		expect(bySpot.data.map((point: { groupValue: boolean }) => point.groupValue)).toEqual([
			false,
			true,
		]);
		expect((await get("series?accountOnly=true&entityId=seat-a")).status).toBe(400);
		expect((await get("series?groupBy=dimension.spot")).status).toBe(400);
		expect(
			(await get("series?featureKey=model_tokens&dimensions=%7B%7D&dimensions=%7B%7D")).status,
		).toBe(400);
		expect((await get(`${query.replace("month", "week")}&cursor=${cursor}`)).status).toBe(400);
		const filter =
			"featureKey=model_tokens&entityId=seat-a&dimensions=" +
			encodeURIComponent(JSON.stringify({ spot: true, gpu: "H100" }));
		const grouped = await (await get(`series?interval=week&groupBy=entity&${filter}`)).json();
		expect(grouped.data).toMatchObject([{ groupValue: "seat-a", quantity: "8", eventCount: 2 }]);
		const ledger = await (await get(`events?${filter}`)).json();
		expect(ledger.data).toMatchObject([
			{ dimensions: { gpu: "H100", spot: true }, quantity: "-2", walletQuantity: "-4" },
			{ quantity: "10" },
		]);
		expect((await (await get("events?accountOnly=true")).json()).data).toMatchObject([
			{ dimensions: { spot: false }, quantity: "4" },
		]);
		expect(
			(await (await get(`series?${filter.replace("true", "%22true%22")}`)).json()).data,
		).toEqual([]);
		expect((await get(query.replace("gpu", "unknown"))).status).toBe(400);
		expect((await get("events?dimensions=%7B%7D")).status).toBe(400);
	});
	it("honors a stored dimensional price after republishing and partially confirming", async () => {
		const p = integrationProjectContext(),
			api = context.repository.usageApi;
		const plans = [plan("pro", "base", 3), plan("boost", "addon")];
		const intent = catalog("2", plans);
		const feature = intent.features.find((x) => x.key === "model_tokens"),
			card = intent.rateCards[0];
		if (!feature || !card) throw new Error("fixture");
		feature.dimensions = [{ key: "spot", type: "boolean", values: [true, false] }];
		card.multipliers = [{ key: "spot", factor: "0.3", when: { spot: true } }];
		await publish(intent, 2);
		await subscribe(context.sql, "render", "pro", 3);
		await grantCredits("render");
		const subject = {
			billingAccountId: "render",
			featureId: "model_tokens",
			value: "10",
			dimensions: { spot: true },
		};
		expect(await api.check(p, subject)).toMatchObject({
			allowed: true,
			pricing: { revision: 3 },
			rated: { value: "6" },
		});
		const hold = await api.reserve(p, { ...subject, operationId: "hold" });
		if (!hold.allowed) throw new Error("expected a hold");
		const input = { billingAccountId: "render", reservationId: hold.reservationId };
		expect((await api.getReservation(p, input)).pricing?.dimensions).toEqual(subject.dimensions);
		await publish(catalog("7", [plan("pro", "base", 4), plan("boost", "addon")]), 3);
		const result = await api.confirm(p, { ...input, value: "4", operationId: "finish" });
		expect(result).toMatchObject({
			allowed: true,
			pricing: { revision: 3 },
			rated: { value: "2.4" },
		});
		if (!result.allowed) throw new Error("expected confirmation");
		const receipt = await api.getReceipt(p, {
			billingAccountId: "render",
			receiptId: result.receiptId,
		});
		expect(receipt.pricing?.dimensions).toEqual(subject.dimensions);
		const series = await context.repository.getUsageSeries(p, {
			billingAccountId: "render",
			featureKey: "model_tokens",
			groupBy: "dimension.spot",
			interval: "day",
			from: new Date(Date.now() - 86400000),
			to: new Date(Date.now() + 86400000),
			limit: 25,
		});
		expect(series.items).toMatchObject([
			{ groupValue: true, quantity: "4", walletQuantity: "2.4", eventCount: 1 },
		]);
	});
	it("prices usage with the base plan's revision after an add-on from a later one", async () => {
		await subscribe(context.sql, "grandfathered", "pro", 1);
		await subscribe(context.sql, "grandfathered", "boost", 2);
		await grantCredits("grandfathered");

		const usage = { billingAccountId: "grandfathered", featureKey: "model_tokens" };
		expect(
			await context.repository.checkUsage(integrationProjectContext(), {
				...usage,
				quantity: "100",
			}),
		).toMatchObject({
			allowed: true,
			walletQuantity: "0.5",
			rateCard: { path: "pinned", revision: 1, ratePerUnit: "0.005" },
		});
		expect(
			await context.repository.consumeUsage(integrationProjectContext(), {
				...usage,
				quantity: "100",
				idempotencyKey: "grandfathered:1",
			}),
		).toMatchObject({
			allowed: true,
			walletQuantity: "0.5",
			rateCard: { path: "pinned", revision: 1 },
			balance: { available: "99.5" },
		});

		// Moving the base plan to the later revision moves the rate with it.
		const target = await versionOf("pro", 2);
		await context.sql`
			UPDATE subscriptions
			SET catalog_revision_id = ${target.revisionId}, plan_version_id = ${target.versionId}
			WHERE external_subscription_id = 'grandfathered:pro'
		`;
		expect(
			await context.repository.checkUsage(integrationProjectContext(), {
				...usage,
				quantity: "100",
			}),
		).toMatchObject({ walletQuantity: "1", rateCard: { path: "pinned", revision: 2 } });
	});

	it("prices with the newest add-on revision without a base plan, and the newest base of two", async () => {
		await subscribe(context.sql, "add-on-only", "boost", 2);
		await grantCredits("add-on-only");
		expect(
			await context.repository.checkUsage(integrationProjectContext(), {
				billingAccountId: "add-on-only",
				featureKey: "model_tokens",
				quantity: "100",
			}),
		).toMatchObject({ walletQuantity: "1", rateCard: { path: "pinned", revision: 2 } });

		await subscribe(context.sql, "two-bases", "pro", 1);
		await subscribe(context.sql, "two-bases", "pro", 2, "second");
		await grantCredits("two-bases");
		expect(
			await context.repository.checkUsage(integrationProjectContext(), {
				billingAccountId: "two-bases",
				featureKey: "model_tokens",
				quantity: "100",
			}),
		).toMatchObject({ walletQuantity: "1", rateCard: { path: "pinned", revision: 2 } });
	});
});
function plan(key: string, kind: "base" | "addon", version = 1): AuthoredPlanIntent {
	return {
		key,
		name: key,
		version,
		trialDays: null,
		kind,
		items: [],
	};
}
function catalog(ratePerUnit: string, plans: AuthoredPlanIntent[]): AuthoredCatalogIntent {
	return {
		features: [
			{
				key: "ai_credits",
				name: "AI credits",
				kind: "metered",
				meterKind: "consumable",
				unit: "credit",
				creditScale: 3,
				filterDimensions: [],
			},
			{
				key: "model_tokens",
				name: "Model tokens",
				kind: "metered",
				meterKind: "consumable",
				unit: "token",
				creditScale: 0,
				filterDimensions: [],
			},
		],
		plans,
		topups: [],
		rateCards: [{ meterFeatureKey: "model_tokens", walletFeatureKey: "ai_credits", ratePerUnit }],
	};
}
async function publish(
	intent: AuthoredCatalogIntent,
	expectedRevision: number | null,
): Promise<void> {
	const project = integrationProjectContext();
	const actor = "integration-rate-cards";
	const preview = await context.repository.previewCatalog(project, {
		expectedRevision,
		actor,
		catalog: intent,
	});
	await context.repository.publishCatalog(project, {
		expectedRevision,
		actor,
		previewToken: preview.previewToken,
		catalog: intent,
	});
}

async function grantCredits(billingAccountId: string): Promise<void> {
	await context.repository.grantAllocation(integrationProjectContext(), {
		billingAccountId,
		featureKey: "ai_credits",
		quantity: "100",
		sourceKind: "credit_grant",
		sourceKey: `fixture:${billingAccountId}`,
	});
}

/** The plan's version published in the given catalog revision. */
async function versionOf(
	planKey: string,
	revision: number,
): Promise<{ versionId: string; revisionId: string }> {
	const [row] = await context.sql<Array<{ id: string; catalog_revision_id: string }>>`
		SELECT version.id::text, version.catalog_revision_id::text
		FROM plan_versions version
		JOIN plans ON plans.project_id = version.project_id AND plans.id = version.plan_id
		JOIN catalog_revisions cr
			ON cr.project_id = version.project_id AND cr.id = version.catalog_revision_id
		JOIN projects ON projects.id = version.project_id AND projects.key = 'acme'
		WHERE plans.key = ${planKey} AND cr.revision = ${revision}
	`;
	if (row === undefined) throw new Error(`Plan ${planKey} has no version in revision ${revision}`);
	return { versionId: row.id, revisionId: row.catalog_revision_id };
}

/** A Stripe subscription to the plan version the given revision published, pinned to it. */
async function subscribe(
	sql: SQL,
	billingAccountId: string,
	planKey: string,
	revision: number,
	suffix = "",
): Promise<void> {
	const target = await versionOf(planKey, revision);
	await sql`
		INSERT INTO customers (project_id, billing_account_id)
		SELECT id, ${billingAccountId} FROM projects WHERE key = 'acme'
		ON CONFLICT DO NOTHING
	`;
	await sql`
		INSERT INTO subscriptions (
			project_id, customer_id, product_id, store_product_id, provider, channel,
			external_subscription_id, external_product_id, external_price_id, status,
			starts_at, expires_at, current_period_start, current_period_end,
			plan_version_id, catalog_revision_id
		)
		SELECT
			customers.project_id, customers.id, products.id, store_products.id, 'stripe', 'web',
			${`${billingAccountId}:${planKey}${suffix}`}, 'prod_stripe_premium', 'price_premium_monthly',
			'active', now() - INTERVAL '1 day', now() + INTERVAL '29 days',
			now() - INTERVAL '1 day', now() + INTERVAL '29 days',
			${target.versionId}::bigint, ${target.revisionId}::bigint
		FROM customers
		JOIN projects ON projects.id = customers.project_id AND projects.key = 'acme'
		JOIN products ON products.project_id = customers.project_id AND products.key = 'premium_monthly'
		JOIN store_products ON store_products.project_id = products.project_id
			AND store_products.product_id = products.id
			AND store_products.provider = 'stripe'
		WHERE customers.billing_account_id = ${billingAccountId}
	`;
}
