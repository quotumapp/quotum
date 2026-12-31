import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type Stripe from "stripe";
import { planReads } from "../../src/app/plan-routes";
import { BillingError } from "../../src/billing/errors";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import {
	linkStripeCustomer,
	seedPhase3CatalogMigration,
	seedPhase3ControlCatalog,
} from "./helpers/phase3-fixtures";

const localDescribe = describeLocalPostgres(describe, describe.skip);
const account = "migration-stripe",
	planKey = "migration-plan",
	origin = "https://billing.example.test";
const request = { planKey, version: 2, quantities: { licensed_seats: 8 } };
let ctx: LocalPostgresContext;
let fixture: ReturnType<typeof createIntegrationApp>;
const trusted = (id = account) => `/v1/billing-accounts/${id}`;
async function send(path: string, body?: object, headers: HeadersInit = fixture.authHeaders()) {
	return testRequest(fixture.app, path, {
		method: body ? "POST" : "GET",
		headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
		body: body ? JSON.stringify(body) : undefined,
	});
}
async function browser(id = account, includePrivatePlans = false) {
	const base = `${trusted(id)}/customer-sessions`;
	const { data: grant } = await (await send(base, { origin, includePrivatePlans })).json();
	const { data } = await (
		await send(`${base}/${grant.sessionId}/refresh`, { refreshToken: grant.refreshToken })
	).json();
	return (body?: object) =>
		send(`/v1/customer-sessions/${data.sessionId}/plans${body ? "/preview" : ""}`, body, {
			origin,
			authorization: `Bearer ${data.accessToken}`,
		});
}
async function success(response: Response) {
	const payload = await response.json();
	expect(payload).toMatchObject({ success: true });
	expect(JSON.stringify(payload)).not.toMatch(
		/sub_migrate|price_migrate|si_migrate|cus_|previewToken|stateFingerprint|billingAccountId|trialUsed/,
	);
	return payload.data;
}
localDescribe("customer plans", () => {
	beforeAll(async () => {
		ctx = await createLocalPostgresContext();
	});
	afterAll(async () => {
		await ctx.sql.close();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(ctx.sql);
		await seedPhase3ControlCatalog(ctx.sql);
		await seedPhase3CatalogMigration(ctx.sql);
		await linkStripeCustomer(ctx.sql, account);
		fixture = createIntegrationApp(ctx);
	});
	it("keeps the list readable without resolving credentials when connection metadata is unavailable", async () => {
		let failure: Error = new BillingError("Unavailable", "CONNECTION_UNAVAILABLE", 503);
		const reads = planReads(ctx.repository, {
			async describe() {
				throw failure;
			},
			async service() {
				throw new Error("list must never resolve OAuth credentials");
			},
		});
		const list = () => reads.list(integrationProjectContext(), account, false, {});
		expect((await list()).data.plans[0]).toMatchObject({
			reason: "provider_unavailable",
			action: "none",
		});
		failure = new Error("unexpected");
		await expect(list()).rejects.toThrow("unexpected");
	});
	it("compares public plans and estimates an immediate upgrade with no executable draft", async () => {
		const calls: Stripe.InvoiceCreatePreviewParams[] = [];
		Object.assign(fixture.stripe.client, {
			async previewPlanInvoice(input: Stripe.InvoiceCreatePreviewParams) {
				calls.push(input);
				return {
					amount_due: 425,
					collection_method: "charge_automatically",
					due_date: null,
					starting_balance: 0,
					automatic_tax: { enabled: false },
					currency: "usd",
					customer: input.customer,
					lines: {
						has_more: false,
						data: [-125, 550].map((amount) => ({
							amount,
							period: { start: input.subscription_details?.proration_date },
							parent: {
								subscription_item_details: { proration: true, subscription: input.subscription },
							},
						})),
					},
				};
			},
		});
		const page = await browser();
		const list = await success(await page());
		expect(list.plans).toContainEqual(
			expect.objectContaining({
				planKey,
				version: 2,
				action: "upgrade",
				current: false,
				currency: "USD",
				effectiveMode: "immediate",
			}),
		);
		expect(await success(await send(`${trusted()}/plans`))).toEqual(list);
		expect(calls).toHaveLength(0);
		const quote = await success(await page(request));
		expect(quote).toMatchObject({
			dueNowMinor: 425,
			prorationMinor: 425,
			recurringMinor: 2700,
			amountStatus: "estimate",
			action: "upgrade",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.subscription_details?.items).toContainEqual({
			id: "si_migrate_seats",
			price: "price_migrate_v2_seats",
			quantity: 8,
		});
		expect((await page({ ...request, externalSubscriptionId: "other" })).status).toBe(400);
		expect((await page({ ...request, quantities: { licensed_seats: 101 } })).status).toBe(400);
		expect((await page({ ...request, version: 1 })).status).toBe(409);
		expect((await page({ ...request, currency: "EUR" })).status).toBe(409);
		expect(
			await ctx.sql`SELECT id FROM commercial_action_previews UNION ALL SELECT id FROM subscription_changes`,
		).toHaveLength(0);
	});
	it("distinguishes unavailable estimates, period-end changes and externally managed accounts", async () => {
		Object.assign(fixture.stripe.client, {
			async previewPlanInvoice() {
				throw Error("Stripe timeout");
			},
		});
		const page = await browser();
		expect(await success(await page(request))).toMatchObject({
			amountStatus: "unavailable",
			dueNowMinor: null,
			prorationMinor: null,
		});
		const apple = await browser("migration-apple");
		expect((await success(await apple())).externallyManaged).toBe(true);
		expect((await apple(request)).status).toBe(409);
		await ctx.sql`UPDATE plan_versions SET tier_rank=1 WHERE version=2 AND project_id=${integrationProjectContext().projectInstanceId}`;
		expect(await success(await page(request))).toMatchObject({
			effectiveMode: "period_end",
			action: "downgrade",
			dueNowMinor: 0,
			recurringMinor: 2700,
		});
		await ctx.sql`UPDATE subscriptions SET cancel_at_period_end=true WHERE external_subscription_id='sub_migrate_stripe'`;
		expect((await page(request)).status).toBe(409);
	});
	it("rejects a stale estimate and a revocation while Stripe responds", async () => {
		const page = await browser();
		Object.assign(fixture.stripe.client, {
			async previewPlanInvoice() {
				await ctx.sql`UPDATE subscriptions SET current_period_end=current_period_end+interval '1 day' WHERE external_subscription_id='sub_migrate_stripe'`;
				throw Error("Inconclusive");
			},
		});
		expect((await page(request)).status).toBe(409);
		Object.assign(fixture.stripe.client, {
			async previewPlanInvoice() {
				await ctx.sql`UPDATE customer_sessions SET revoked_at=now() WHERE project_id=${integrationProjectContext().projectInstanceId}`;
				throw Error("Inconclusive");
			},
		});
		expect((await page(request)).status).toBe(401);
	});
	it("shows a pending change, and refuses another preview", async () => {
		const page = await browser();
		const response = await send(
			`${trusted()}/subscriptions/sub_migrate_stripe/changes`,
			{ targetPlanKey: planKey, quantities: request.quantities, effectiveMode: "period_end" },
			{ ...fixture.authHeaders(), "idempotency-key": "pending-test" },
		);
		expect(response.status).toBe(202);
		expect((await success(await page())).plans[0]).toMatchObject({
			reason: "pending_change",
			scheduledAt: expect.any(String),
			action: "none",
		});
		expect((await page(request)).status).toBe(409);
	});
	it("does not grant a repeat trial or show another account's price", async () => {
		await ctx.sql`UPDATE plan_versions SET trial_days=14 WHERE version=2`;
		await ctx.sql`UPDATE subscriptions SET trial_start_at=now()-interval '10 days',trial_end_at=now()-interval '1 day',status='expired' WHERE external_subscription_id='sub_migrate_stripe'`;
		const page = await browser();
		expect((await success(await page())).plans[0]).toMatchObject({
			action: "activate",
			trialAvailable: false,
		});
		expect(await success(await page(request))).toMatchObject({
			trialDays: null,
			dueNowMinor: 2700,
		});
		await ctx.sql`UPDATE store_products SET active=false WHERE external_price_id='price_migrate_v2_base'`;
		expect((await success(await page())).plans[0]).toMatchObject({
			reason: "price_unavailable",
			prices: [],
		});
		expect((await page(request)).status).toBe(409);
	});
	it("binds private offers to their assigned customer and the original session across refresh", async () => {
		const session = await browser();
		const authorized = await browser(account, true);
		await ctx.sql`UPDATE plan_versions v SET visibility='customer_specific',customer_id=c.id FROM customers c WHERE c.project_id=v.project_id AND c.billing_account_id=${account} AND v.version=2`;
		for (const denied of [session, await browser("migration-apple", true)]) {
			expect((await success(await denied())).plans).toEqual([]);
			expect((await denied(request)).status).toBe(404);
		}
		expect((await session({ ...request, includePrivatePlans: true })).status).toBe(400);
		expect((await success(await authorized())).plans).toHaveLength(1);
		expect((await success(await authorized(request))).action).toBe("upgrade");
	});
	it("handles new checkout, trials, current version and future phases without scheduling a change", async () => {
		await linkStripeCustomer(ctx.sql, "first");
		const path = `${trusted("first")}/plans/preview`;
		expect(await success(await send(path, request))).toMatchObject({
			action: "activate",
			dueNowMinor: 2700,
			recurringMinor: 2700,
		});
		await ctx.sql`UPDATE plan_versions SET trial_days=14 WHERE version=2`;
		expect(await success(await send(path, request))).toMatchObject({
			trialDays: 14,
			dueNowMinor: 0,
			recurringMinor: 2700,
		});
		const page = await browser();
		await ctx.sql`UPDATE subscriptions s SET plan_version_id=v.id FROM plan_versions v WHERE s.project_id=v.project_id AND v.version=2 AND s.external_subscription_id='sub_migrate_stripe'`;
		expect((await success(await page())).plans[0]).toMatchObject({ current: true, action: "none" });
		await ctx.sql`INSERT INTO subscription_schedule_steps(project_id,billing_account_id,operation_id,schedule_id,position,status,request)
 SELECT project_id,'first',uuidv7(),uuidv7(),0,'scheduled',jsonb_build_object('quote',jsonb_build_object('planKind','base','phases',jsonb_build_array(jsonb_build_object('startsAt',now()+interval '2 days','planVersionId',id::text)))) FROM plan_versions WHERE version=2`;
		expect((await success(await send(`${trusted("first")}/plans`))).plans[0]).toMatchObject({
			scheduledAt: expect.any(String),
			reason: "schedule_managed",
			action: "none",
		});
		expect((await send(path, request)).status).toBe(409);
	});
});
