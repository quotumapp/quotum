import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { InvalidRequestError } from "../../src/billing/errors";
import type {
	AuthoredCatalogIntent,
	AuthoredPlanIntent,
	AuthoredPlanItemIntent,
} from "../../src/catalog/types";
import { readProjectionBalances } from "../../src/db/repository/entitlements";
import type { QueryExecutor } from "../../src/db/repository/types";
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
const project = integrationProjectContext();
let context: LocalPostgresContext;

/** An unlimited usage item lifts a feature's hard caps while a source holding it is active. */
localDescribe("unlimited usage items", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});

	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
	});

	afterAll(async () => {
		await context.sql.close();
	});

	it("lifts the base plan's cap while an unlimited add-on is active, and keeps its usage after", async () => {
		await publish(
			catalog([
				plan("pro", "base", [cap("100", "blocked")]),
				plan("unlimited_requests", "addon", [unlimited]),
			]),
			null,
		);
		await subscribe("lifted", "pro", 1);
		const addOn = await subscribe("lifted", "unlimited_requests", 1);
		const usage = { billingAccountId: "lifted", featureKey: "api_requests" };

		expect(await context.repository.checkUsage(project, { ...usage, quantity: "500" })).toEqual(
			expect.objectContaining({
				allowed: true,
				balance: expect.objectContaining({
					granted: null,
					available: null,
					unlimited: true,
					consumed: "0",
				}),
			}),
		);
		// Usage is still recorded in the base plan's window.
		expect(
			await context.repository.consumeUsage(project, {
				...usage,
				quantity: "150",
				idempotencyKey: "lifted:1",
			}),
		).toMatchObject({
			allowed: true,
			balance: { granted: null, consumed: "150", available: null, unlimited: true },
		});
		expect(await context.repository.getMeteringBalance(project, "lifted", "api_requests")).toEqual(
			expect.objectContaining({ granted: null, available: null, unlimited: true, consumed: "150" }),
		);
		const projected = async () =>
			(
				await readProjectionBalances(
					context.db as unknown as QueryExecutor,
					project.projectInstanceId,
					await customerId("lifted"),
				)
			).filter((balance) => balance.featureKey === "api_requests");
		// Additive: the projection keeps the window's finite figures and marks the lifted cap; an
		// unlimited quota never resets, so it reports no period end.
		expect(await projected()).toEqual([
			expect.objectContaining({ available: "0", held: "0", unlimited: true, periodEndsAt: null }),
		]);

		// The add-on ends: the finite cap applies to the usage the window already holds.
		await context.sql`
			UPDATE subscriptions SET status = 'expired', expires_at = now() - INTERVAL '1 second'
			WHERE id = ${addOn}
		`;
		const capped = await context.repository.checkUsage(project, { ...usage, quantity: "1" });
		expect(capped).toMatchObject({
			allowed: false,
			balance: { granted: "100", consumed: "150", available: "0" },
		});
		expect(capped.balance).not.toHaveProperty("unlimited");
		expect(await projected()).toEqual([expect.objectContaining({ available: "0" })]);
		expect((await projected())[0]).not.toHaveProperty("unlimited");
	});

	it("tracks only while the quota is unlimited and replays after the add-on ends", async () => {
		await publish(
			catalog([plan("pro", "base", [cap("100", "blocked")]), plan("extra", "addon", [unlimited])]),
			null,
		);
		await subscribe("report", "pro", 1);
		const input = {
			billingAccountId: "report",
			featureId: "api_requests",
			value: "1",
			operationId: "done",
		};
		const record = (operationId = input.operationId) =>
			context.repository.usageApi.track(project, { ...input, operationId });
		await expect(record()).rejects.toMatchObject({ code: "FEATURE_OPERATION_UNSUPPORTED" });
		await subscribe("report", "extra", 1);
		const first = await record();
		expect(first).toMatchObject({
			operation: "track",
			balance: { unlimited: true, consumed: "1", available: null },
		});
		expect(first).not.toHaveProperty("allowed");
		await context.sql`UPDATE subscriptions SET status='expired' WHERE external_subscription_id='report:extra:1'`;
		await expect(record("new")).rejects.toMatchObject({ code: "FEATURE_OPERATION_UNSUPPORTED" });
		expect(await record()).toEqual(first);
		expect(await context.repository.usageApi.consume(project, input)).toMatchObject({
			operation: "consume",
			allowed: true,
			balance: { consumed: "2" },
		});
	});

	it("reports an unlimited quota through the compact check, consume and receipt", async () => {
		await publish(
			catalog([
				plan("pro", "base", [cap("100", "blocked")]),
				plan("unlimited_requests", "addon", [unlimited]),
			]),
			null,
		);
		await subscribe("compact", "pro", 1);
		await subscribe("compact", "unlimited_requests", 1);
		const { app, authHeaders } = createIntegrationApp(context);
		const headers = { ...authHeaders(), "content-type": "application/json" };
		const unlimitedBalance = {
			featureId: "api_requests",
			granted: null,
			available: null,
			unlimited: true,
		};

		const checked = await testRequest(app, "/v1/billing-accounts/compact/usage/check", {
			method: "POST",
			headers,
			body: JSON.stringify({ featureId: "api_requests", value: "500" }),
		});
		expect(checked.status).toBe(200);
		const checkedData = (await checked.json()).data;
		expect(checkedData).toMatchObject({
			kind: "metered",
			allowed: true,
			balance: { ...unlimitedBalance, scope: "account" },
		});
		// An unlimited quota never resets: no window bounds on any compact surface.
		expect(checkedData.balance).not.toHaveProperty("windowStartAt");
		expect(checkedData.balance).not.toHaveProperty("windowEndAt");

		const consumed = await testRequest(app, "/v1/billing-accounts/compact/usage/consume", {
			method: "POST",
			headers: { ...headers, "idempotency-key": "compact-unlimited" },
			body: JSON.stringify({ featureId: "api_requests", value: "500" }),
		});
		expect(consumed.status).toBe(200);
		const result = (await consumed.json()).data;
		expect(result).toMatchObject({
			allowed: true,
			balance: { ...unlimitedBalance, consumed: "500", scope: "account" },
		});
		expect(result.balance).not.toHaveProperty("windowStartAt");
		expect(result.balance).not.toHaveProperty("windowEndAt");

		const receipt = await testRequest(
			app,
			`/v1/billing-accounts/compact/usage/receipts/${result.receiptId}`,
			{ headers: authHeaders() },
		);
		expect(receipt.status).toBe(200);
		const receiptBalance = (await receipt.json()).data.balance;
		expect(receiptBalance).toMatchObject(unlimitedBalance);
		expect(receiptBalance).not.toHaveProperty("windowStartAt");
		expect(receiptBalance).not.toHaveProperty("windowEndAt");
	});

	it("still counts usage against a usage limit control and fires its alerts", async () => {
		await publish(catalog([plan("unlimited", "base", [unlimited])]), null);
		await subscribe("controlled", "unlimited", 1);
		const controls = context.repository.controlsEnterprise;
		await controls.upsertControl(project, {
			billingAccountId: "controlled",
			controlKind: "usage_limit",
			featureKey: "api_requests",
			limitValue: "10000",
			interval: "day",
			actor: "integration-test",
		});
		await expect(
			context.repository.usageApi.track(project, {
				billingAccountId: "controlled",
				featureId: "api_requests",
				value: "1",
				operationId: "controlled:track",
			}),
		).rejects.toMatchObject({ code: "FEATURE_OPERATION_UNSUPPORTED" });
		for (const [thresholdType, thresholdValue] of [
			["percentage", "80"],
			["absolute", "5000"],
		] as const) {
			await controls.createUsageAlert(project, {
				billingAccountId: "controlled",
				featureKey: "api_requests",
				thresholdType,
				thresholdValue,
				interval: "day",
				actor: "integration-test",
			});
		}
		const consume = (quantity: string, key: string) =>
			context.repository.consumeUsage(project, {
				billingAccountId: "controlled",
				featureKey: "api_requests",
				quantity,
				idempotencyKey: key,
			});

		expect(await consume("7999", "controlled:1")).toMatchObject({
			allowed: true,
			balance: { unlimited: true, consumed: "7999" },
		});
		expect(await controls.listUsageAlertEvents(project, "controlled", 100)).toHaveLength(1);
		await consume("1", "controlled:2");
		// The 80% alert takes its denominator from the usage limit control: it fires at 8,000.
		expect(
			(await controls.listUsageAlertEvents(project, "controlled", 100)).map(
				({ eventType }) => eventType,
			),
		).toEqual(["threshold_crossed", "threshold_crossed"]);
		expect(await consume("2001", "controlled:3")).toMatchObject({
			allowed: false,
			reason: "control_limit_exceeded",
		});
		expect(await consume("2000", "controlled:4")).toMatchObject({ allowed: true });
	});

	it("allows an account its unlimited plan without a finite limit, and caps one without", async () => {
		await publish(
			catalog([plan("unlimited", "base", [unlimited]), plan("starter", "base", [])]),
			null,
		);
		await subscribe("unlimited-plan", "unlimited", 1);
		await subscribe("starter-plan", "starter", 1);
		expect(
			await context.repository.consumeUsage(project, {
				billingAccountId: "unlimited-plan",
				featureKey: "api_requests",
				quantity: "1000000",
				idempotencyKey: "unlimited-plan:1",
			}),
		).toMatchObject({ allowed: true, balance: { unlimited: true, consumed: "1000000" } });
		// A hold and its confirmation go through uncapped too.
		const hold = await context.repository.reserveUsage(project, {
			billingAccountId: "unlimited-plan",
			featureKey: "api_requests",
			quantity: "10",
			idempotencyKey: "unlimited-plan:hold",
			expiresInSeconds: 300,
		});
		expect(
			await context.repository.confirmUsageReservation(project, {
				billingAccountId: "unlimited-plan",
				reservationId: hold.reservationId ?? "",
				quantity: "10",
				idempotencyKey: "unlimited-plan:confirm",
			}),
		).toMatchObject({
			status: "confirmed",
			balance: { unlimited: true, held: "0", consumed: "1000010" },
		});
		// Without a finite limit the projection reports the lifted cap with no period end.
		expect(
			(
				await readProjectionBalances(
					context.db as unknown as QueryExecutor,
					project.projectInstanceId,
					await customerId("unlimited-plan"),
				)
			).filter((balance) => balance.featureKey === "api_requests"),
		).toEqual([expect.objectContaining({ available: "0", unlimited: true, periodEndsAt: null })]);
		// Absence still means no quota entitlement.
		expect(
			await context.repository.checkUsage(project, {
				billingAccountId: "starter-plan",
				featureKey: "api_requests",
				quantity: "1",
			}),
		).toMatchObject({ allowed: false, balance: { granted: "0", available: "0" } });
	});

	it("refuses an unlimited item beside a postpaid limit, and leaves one that slips through out", async () => {
		await provisionPostpaidProducts();
		await expect(
			context.repository.previewCatalog(project, {
				expectedRevision: null,
				actor: "integration-test",
				catalog: catalog([
					postpaidPlan("allowed"),
					plan("unlimited_requests", "addon", [unlimited]),
				]),
			}),
		).rejects.toThrow(
			new InvalidRequestError(
				"Plan metered cannot allow postpaid overage on api_requests, because plan unlimited_requests grants unlimited usage of it; unlimited usage lifts hard caps only",
			),
		);

		// A later revision drops the postpaid plan, so its unlimited add-on publishes; an account still
		// on the postpaid version cannot add it up.
		await publish(catalog([postpaidPlan("allowed")]), null);
		await publish(
			catalog([postpaidPlan("blocked", 2), plan("unlimited_requests", "addon", [unlimited])]),
			1,
		);
		await subscribe("postpaid", "metered", 1);
		const { versionId } = await versionOf("unlimited_requests", 2);
		expect(
			await context.repository.addOnMeterLimitConflicts(project, "postpaid", versionId),
		).toEqual(["api_requests"]);
		await subscribe("postpaid", "unlimited_requests", 2);
		// The postpaid limit has no cap to lift: its overage stays billed and its balance finite.
		const decision = await context.repository.checkUsage(project, {
			billingAccountId: "postpaid",
			featureKey: "api_requests",
			quantity: "150",
		});
		expect(decision).toMatchObject({ allowed: true, balance: { granted: "100" } });
		expect(decision.balance).not.toHaveProperty("unlimited");
		// A legacy combination must not turn debt-blocked overage into unlimited reporting.
		await context.sql`INSERT INTO billing_invoices(project_id,customer_id,subscription_id,external_invoice_id,status,currency,provider_created_at,ar)
			SELECT project_id,customer_id,id,'unpaid','open','usd',now(),'{"due":1,"remaining":25}' FROM subscriptions WHERE external_subscription_id='postpaid:metered:1'`;
		await expect(
			context.repository.usageApi.track(project, {
				billingAccountId: "postpaid",
				featureId: "api_requests",
				value: "1",
				operationId: "legacy-debt",
			}),
		).rejects.toMatchObject({ code: "FEATURE_OPERATION_UNSUPPORTED" });
	});

	it("lifts an account-scoped cap and treats one beside an entity-scoped cap as a mixed scope", async () => {
		// An unlimited usage item declares no scope: it covers the account. It lifts an account cap.
		await publish(
			catalog([
				plan("pro", "base", [
					{ ...cap("100", "blocked"), allocationScope: "account" } as AuthoredPlanItemIntent,
				]),
				plan("unlimited_requests", "addon", [unlimited]),
			]),
			null,
		);
		await subscribe("scoped", "pro", 1);
		await subscribe("scoped", "unlimited_requests", 1);
		const usage = { billingAccountId: "scoped", featureKey: "api_requests" };
		expect(
			await context.repository.checkUsage(project, { ...usage, quantity: "500" }),
		).toMatchObject({
			allowed: true,
			balance: { granted: null, available: null, unlimited: true },
		});

		// Beside an entity-scoped cap an account could hold it with, it is a mixed scope: refused at
		// publication, at purchase, and, if it still reaches metering, by the mixed-scope refusal.
		await expect(
			context.repository.previewCatalog(project, {
				expectedRevision: 1,
				actor: "integration-test",
				catalog: catalog([
					plan(
						"pro",
						"base",
						[{ ...cap("100", "blocked"), allocationScope: "entity" } as AuthoredPlanItemIntent],
						2,
					),
					plan("unlimited_requests", "addon", [unlimited]),
				]),
			}),
		).rejects.toThrow(
			new InvalidRequestError(
				"Unlimited usage of api_requests on plan unlimited_requests declares account scope, but plan pro caps it with entity scope and can be held together with it; declare the same allocationScope",
			),
		);
		await context.sql`
			UPDATE plan_items item SET allocation_scope = 'entity'
			FROM plan_versions version
			JOIN plans ON plans.project_id = version.project_id AND plans.id = version.plan_id
			WHERE version.project_id = item.project_id AND version.id = item.plan_version_id
				AND plans.key = 'pro' AND item.item_kind = 'meter_limit'
		`;
		const { versionId } = await versionOf("unlimited_requests", 1);
		await subscribe("other", "pro", 1);
		expect(await context.repository.meterLimitScopeConflicts(project, "other", versionId)).toEqual([
			"api_requests",
		]);
		const refused = await context.repository.checkUsage(project, { ...usage, quantity: "1" }).then(
			() => null,
			(caught: unknown) => caught,
		);
		expect(refused).toMatchObject({
			code: "METERING_CONFIGURATION_ERROR",
			status: 409,
			details: { reason: "mixed_scope", featureKey: "api_requests" },
		});
		// Reads report the anchor's own scope and do not claim the entity cap is lifted.
		const balance = await context.repository.getMeteringBalance(project, "scoped", "api_requests");
		expect(balance).toMatchObject({ granted: "100" });
		expect(balance).not.toHaveProperty("unlimited");
	});

	it("reports the scope of an unlimited quota beside its null figures, with no window", async () => {
		await publish(
			catalog([
				plan("pro", "base", [cap("100", "blocked")]),
				plan("unlimited_requests", "addon", [unlimited]),
			]),
			null,
		);
		await subscribe("bounded", "pro", 1);
		await subscribe("bounded", "unlimited_requests", 1);
		const balance = await context.repository.getMeteringBalance(project, "bounded", "api_requests");
		// A copy: toMatchObject writes asymmetric matchers into the object it receives.
		expect({ ...balance }).toMatchObject({
			granted: null,
			available: null,
			unlimited: true,
			scope: "account",
		});
		// An unlimited quota never resets, so there is no window to report.
		expect(balance).not.toHaveProperty("windowStartAt");
		expect(balance).not.toHaveProperty("windowEndAt");
		const decision = await context.repository.checkUsage(project, {
			billingAccountId: "bounded",
			featureKey: "api_requests",
			quantity: "1000",
		});
		expect(decision).toMatchObject({
			allowed: true,
			balance: { unlimited: true, scope: "account" },
		});
		expect(decision.balance).not.toHaveProperty("windowStartAt");
		expect(decision.balance).not.toHaveProperty("windowEndAt");
	});

	it("reports unlimited quotas, meter-limit scopes and windows in the billing summary", async () => {
		const credits: AuthoredPlanItemIntent = {
			itemKind: "allocation",
			featureKey: "credits",
			quantity: "50",
			reset: { interval: "month", intervalCount: 1 },
			expiry: { mode: "forever" },
		};
		const withCredits = (plans: AuthoredPlanIntent[]): AuthoredCatalogIntent => {
			const intent = catalog(plans);
			return {
				...intent,
				features: [
					...intent.features,
					{
						key: "credits",
						name: "Credits",
						kind: "metered",
						meterKind: "consumable",
						unit: "credit",
						creditScale: 0,
						filterDimensions: [],
					},
				],
			};
		};
		await publish(
			withCredits([
				plan("pro", "base", [cap("100", "blocked"), credits]),
				plan("unlimited_requests", "addon", [unlimited]),
			]),
			null,
		);
		await subscribe("summary_capped", "pro", 1);
		await subscribe("summary_lifted", "pro", 1);
		await subscribe("summary_lifted", "unlimited_requests", 1);
		// An ordinary wallet allocation of the plan's credits, as a subscription sync would grant.
		await context.sql`
			INSERT INTO balance_allocations (
				project_id, customer_id, feature_id, plan_item_id, subscription_id,
				source_kind, source_key, quantity, period_start_at, period_end_at, expires_at
			)
			SELECT subscription.project_id, subscription.customer_id, item.feature_id, item.id,
				subscription.id, 'subscription', 'summary:credits', 50,
				now() - INTERVAL '1 hour', now() + INTERVAL '30 days', now() + INTERVAL '30 days'
			FROM subscriptions subscription
			JOIN plan_items item ON item.plan_version_id = subscription.plan_version_id
			JOIN features feature ON feature.id = item.feature_id AND feature.key = 'credits'
			WHERE subscription.external_subscription_id = 'summary_capped:pro:1'
		`;
		for (const account of ["summary_capped", "summary_lifted"]) {
			await context.repository.consumeUsage(project, {
				billingAccountId: account,
				featureKey: "api_requests",
				quantity: "30",
				idempotencyKey: `${account}:30`,
			});
		}

		const capped = await context.repository.getCustomerBillingSummary(project, "summary_capped");
		const cappedBalance = await context.repository.getMeteringBalance(
			project,
			"summary_capped",
			"api_requests",
		);
		expect(capped.balances).toEqual([
			{
				featureKey: "api_requests",
				unit: "request",
				available: "70",
				held: "0",
				expiresAt: null,
				scope: "account",
				windowStartAt: cappedBalance.windowStartAt as string,
				windowEndAt: cappedBalance.windowEndAt as string,
			},
			// A wallet balance carries none of the meter-limit fields.
			{
				featureKey: "credits",
				unit: "credit",
				available: "50",
				held: "0",
				expiresAt: expect.any(String),
			},
		]);

		const lifted = await context.repository.getCustomerBillingSummary(project, "summary_lifted");
		// The lifted account's unlimited quota reports its scope but no window, as its balance does.
		const liftedBalance = await context.repository.getMeteringBalance(
			project,
			"summary_lifted",
			"api_requests",
		);
		expect(lifted.balances).toEqual([
			{
				featureKey: "api_requests",
				unit: "request",
				available: null,
				held: "0",
				expiresAt: null,
				unlimited: true,
				scope: "account",
			},
		]);
		expect(liftedBalance).not.toHaveProperty("windowStartAt");

		// An account Quotum has not recorded reads no limit: none of these plans is its default.
		expect(
			(await context.repository.getCustomerBillingSummary(project, "summary_unknown")).balances,
		).toEqual([]);
	});
});

const unlimited: AuthoredPlanItemIntent = {
	itemKind: "unlimited_usage",
	featureKey: "api_requests",
};

function cap(quantity: string, policy: "blocked" | "allowed"): AuthoredPlanItemIntent {
	return {
		itemKind: "meter_limit",
		featureKey: "api_requests",
		quantity,
		reset: { interval: "month", intervalCount: 1 },
		overage:
			policy === "blocked"
				? { policy: "blocked" }
				: {
						policy: "allowed",
						price: {
							key: "api_overage",
							currency: "USD",
							unitAmountMinor: 1,
							billingUnits: "1",
							billingInterval: "month",
							minimumQuantity: 1,
							maximumQuantity: null,
							taxBehavior: "exclusive",
							providerBindings: [{ productKey: "api_overage", provider: "stripe", channel: "web" }],
						},
					},
	};
}

/** An unpriced plan, as the add-on meter-limit tests use: subscriptions pin its version directly. */
function plan(
	key: string,
	kind: "base" | "addon",
	items: AuthoredPlanItemIntent[],
	version = 1,
): AuthoredPlanIntent {
	return { key, name: key, version, kind, items };
}

/**
 * The Stripe products a postpaid plan binds, its base price's and its overage price's, provisioned
 * as publication needs.
 */
async function provisionPostpaidProducts(): Promise<void> {
	for (const [key, amount] of [
		["metered_base", 1000],
		["api_overage", 1],
	] as const) {
		await context.sql`
			INSERT INTO products (project_id, key, entitlement_key, credit_amount, name, type, active)
			SELECT id, ${key}, ${key}, 0, ${key}, 'subscription', true
			FROM projects WHERE key = 'acme'
		`;
		await context.sql`
			INSERT INTO store_products (
				project_id, product_id, provider, channel, external_product_id,
				external_price_id, billing_period, billing_period_count, currency, price_amount, active
			)
			SELECT project.id, product.id, 'stripe', 'web', ${`prod_${key}`}, ${`price_${key}`},
				'month', 1, 'usd', ${amount}, true
			FROM projects project
			JOIN products product ON product.project_id = project.id AND product.key = ${key}
			WHERE project.key = 'acme'
		`;
	}
}

/** The postpaid plan: a base price, and a meter limit whose overage is billed or blocked. */
function postpaidPlan(policy: "blocked" | "allowed", version = 1): AuthoredPlanIntent {
	return {
		...plan("metered", "base", [cap("100", policy)], version),
		basePrice: {
			key: "metered_base",
			currency: "USD",
			unitAmountMinor: 1000,
			billingUnits: "1",
			billingInterval: "month",
			minimumQuantity: 1,
			maximumQuantity: 1,
			taxBehavior: "exclusive",
			providerBindings: [{ productKey: "metered_base", provider: "stripe", channel: "web" }],
		},
	};
}

function catalog(plans: AuthoredPlanIntent[]): AuthoredCatalogIntent {
	return {
		features: [
			{
				key: "api_requests",
				name: "API requests",
				kind: "metered",
				meterKind: "consumable",
				unit: "request",
				creditScale: 0,
				filterDimensions: [],
			},
		],
		plans,
		topups: [],
		rateCards: [],
	};
}

async function publish(intent: AuthoredCatalogIntent, expectedRevision: number | null) {
	const actor = "integration-unlimited-usage";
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

async function customerId(billingAccountId: string): Promise<string> {
	const [row] = await context.sql<Array<{ id: string }>>`
		SELECT customers.id FROM customers
		JOIN projects ON projects.id = customers.project_id AND projects.key = 'acme'
		WHERE customers.billing_account_id = ${billingAccountId}
	`;
	if (row === undefined) throw new Error(`No customer ${billingAccountId}`);
	return row.id;
}

/** A Stripe subscription to the plan version the given revision published; returns its id. */
async function subscribe(billingAccountId: string, planKey: string, revision: number) {
	const target = await versionOf(planKey, revision);
	await context.sql`
		INSERT INTO customers (project_id, billing_account_id)
		SELECT id, ${billingAccountId} FROM projects WHERE key = 'acme'
		ON CONFLICT DO NOTHING
	`;
	const [row] = await context.sql<Array<{ id: string }>>`
		INSERT INTO subscriptions (
			project_id, customer_id, product_id, store_product_id, provider, channel,
			external_subscription_id, external_product_id, external_price_id, status,
			starts_at, expires_at, current_period_start, current_period_end,
			plan_version_id, catalog_revision_id
		)
		SELECT
			customers.project_id, customers.id, products.id, store_products.id, 'stripe', 'web',
			${`${billingAccountId}:${planKey}:${revision}`}, 'prod_stripe_premium', 'price_premium_monthly',
			'active', now() - INTERVAL '1 hour', now() + INTERVAL '30 days',
			now() - INTERVAL '1 hour', now() + INTERVAL '30 days',
			${target.versionId}::bigint, ${target.revisionId}::bigint
		FROM customers
		JOIN projects ON projects.id = customers.project_id AND projects.key = 'acme'
		JOIN products ON products.project_id = customers.project_id AND products.key = 'premium_monthly'
		JOIN store_products ON store_products.project_id = products.project_id
			AND store_products.product_id = products.id
			AND store_products.provider = 'stripe'
		WHERE customers.billing_account_id = ${billingAccountId}
		RETURNING id::text
	`;
	if (row === undefined) throw new Error(`Subscription to ${planKey} was not created`);
	return row.id;
}
