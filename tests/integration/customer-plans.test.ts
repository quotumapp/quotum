import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type Stripe from "stripe";
import { planReads } from "../../src/app/plan-routes";
import { BillingError } from "../../src/billing/errors";
import { configureErasureKeyring } from "../../src/db/erasure-keyring";
import { queueSchedules } from "../../src/db/repository/schedules";
import { erasureKeyFromBase64 } from "../../src/shared/erasure-digest";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import { stripeEvent } from "./helpers/fake-provider-clients";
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
import { runStoreEventReplayWorkerOnce } from "./helpers/worker-fixture";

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

localDescribe("self-service plan checkout", () => {
	const root = "/v1/billing-accounts/first";
	const path = `${root}/plan-checkouts`;
	const actor = (name = "buyer") => ({
		...fixture.authHeaders(),
		"x-billing-actor": name,
		"idempotency-key": "first-key",
	});
	const enable = (enabled = true) =>
		send(
			"/v1/admin/catalog/self-service",
			{ planKey, version: 2, enabled },
			{ ...actor(), "x-billing-operator-key": "billing-integration-operator-key" },
		);
	const select = async () => ({
		...request,
		reviewFingerprint: (await success(await send(`${root}/plans/preview`, request)))
			.reviewFingerprint,
	});
	const session: Record<string, unknown> = {};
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
		await linkStripeCustomer(ctx.sql, "first");
		fixture = createIntegrationApp(ctx);
		delete session.invoice;
		delete session.subscription;
		Object.assign(session, {
			mode: "subscription",
			status: "open",
			customer: "cus_first",
			payment_status: "unpaid",
			client_reference_id: "first",
			url: "https://checkout.stripe.test/session",
			id: "cs_test_integration",
		});
		const stripe = fixture.stripe;
		Object.assign(stripe.client, {
			prices: {
				retrieve: async (id: string) => ({
					id,
					active: true,
					product: id.replace("price_", "prod_"),
					currency: "usd",
					unit_amount: id.endsWith("_seats") ? 150 : 1500,
					recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
				}),
			},
			retrieveCheckoutSession: async () => ({
				...session,
				metadata: stripe.checkoutSessionParams[0]?.metadata,
			}),
			expireCheckoutSession: async () => {
				session.status = "expired";
			},
		});
	});
	it("protects the switch, rejects stale terms and requires a billing actor", async () => {
		expect(
			(
				await send(
					"/v1/admin/catalog/self-service",
					{ planKey, version: 2, enabled: true },
					actor(),
				)
			).status,
		).toBe(403);
		const prior = await select();
		expect((await send(path, prior, actor())).status).toBe(409);
		expect((await enable()).status).toBe(200);
		expect((await send(path, prior, actor())).status).toBe(409);
		const review = await select();
		expect((await send(path, review)).status).toBe(400);
		expect(
			(await send(path, { ...review, quantities: { licensed_seats: 9 } }, actor())).status,
		).toBe(409);
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(0);
	});
	it("requires backend private-plan opt-in and honors an accepted purchase after disabling the version", async () => {
		await ctx.sql`UPDATE plan_versions v SET visibility='customer_specific',customer_id=c.id FROM customers c WHERE c.project_id=v.project_id AND c.billing_account_id='first' AND v.version=2`;
		await enable();
		const privatePage = await browser("first", true);
		const { reviewFingerprint } = await success(await privatePage(request));
		const input = { ...request, reviewFingerprint };
		expect((await send(path, input, actor())).status).toBe(404);
		const order = await success(await send(path, { ...input, includePrivatePlans: true }, actor()));
		expect(order.status).toBe("open");
		expect((await enable(false)).status).toBe(200);
		expect((await success(await send(`${path}/${order.id}/resume`, {}, actor()))).status).toBe(
			"open",
		);
		completeCheckout();
		expect((await success(await send(`${path}/${order.id}/expire`, {}, actor()))).status).toBe(
			"activated",
		);
	});
	it("shares one checkout and never returns another buyer's link", async () => {
		await enable();
		const review = await select();
		const data = await success(await send(path, review, actor()));
		expect(data).toMatchObject({ status: "open", url: session.url });
		const again = await success(
			await send(path, review, { ...actor(), "idempotency-key": "second-tab" }),
		);
		expect(again.id).toBe(data.id);
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(1);
		expect(fixture.stripe.checkoutSessionParams[0]).toMatchObject({
			mode: "subscription",
			allowed_payment_method_types: ["card"],
		});
		expect(
			(await success(await send(`${path}/current`, undefined, actor("colleague")))).url,
		).toBeNull();
		expect((await send(`${path}/${data.id}/resume`, {}, actor("colleague"))).status).toBe(403);
		expect(
			(await success(await send(`${path}/${data.id}/expire`, {}, actor("colleague")))).status,
		).toBe("expired");
		expect((await success(await send(path, review, actor()))).url).toBeNull();
		expect(
			await success(await send(path, review, { ...actor(), "idempotency-key": "second-tab" })),
		).toMatchObject({ id: data.id, status: "expired", url: null });
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(1);
	});
	it("keeps a stale provider price out of Checkout", async () => {
		await enable();
		Object.assign(fixture.stripe.client, {
			prices: {
				retrieve: async (id: string) => ({
					id,
					product: id.replace("price_", "prod_"),
					active: true,
					currency: "usd",
					unit_amount: id.endsWith("_seats") ? 150 : 1500,
					recurring: { interval: "year", interval_count: 1, usage_type: "licensed" },
				}),
			},
		});
		const review = await select();
		expect(await success(await send(path, review, actor()))).toMatchObject({
			status: "failed",
			url: null,
		});
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(0);
		expect(await success(await send(`${path}/current`, undefined, actor()))).toBeNull();
	});
	it("accepts a browser review only through the backend and refuses a rival purchase", async () => {
		await enable();
		const read = await browser("first");
		const preview = await success(await read(request));
		expect(preview.checkoutEligible).toBe(true);
		const review = { ...request, reviewFingerprint: preview.reviewFingerprint };
		const [first, second] = await Promise.all(
			["buyer", "colleague"].map((name) =>
				send(path, review, { ...actor(name), "idempotency-key": name }),
			),
		);
		expect([first.status, second.status].sort()).toEqual([200, 409]);
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(1);
		expect((await success(await read(request))).checkoutEligible).toBe(false);
		const current = await success(await send(`${path}/current`, undefined, actor()));
		expect(current.url).toBeNull();
		expect(
			(await send(`${trusted(account)}/plan-checkouts/${current.id}`, undefined, actor())).status,
		).toBe(404);
		expect(
			(
				await send(
					`/v1/admin/billing-accounts/first/plan-checkouts/${current.id}`,
					undefined,
					actor(),
				)
			).status,
		).toBe(403);
	});
	function completeCheckout() {
		const now = Math.floor(Date.now() / 1000);
		const meta = fixture.stripe.checkoutSessionParams[0]?.metadata;
		Object.assign(session, {
			status: "complete",
			payment_status: "paid",
			subscription: "sub_plan_start",
		});
		const sub = {
			id: "sub_plan_start",
			object: "subscription",
			created: now,
			customer: "cus_first",
			metadata: meta,
			status: "active",
			cancel_at_period_end: false,
			latest_invoice: {
				id: "in_first",
				created: now - 300,
				status_transitions: { paid_at: now - 180 },
				amount_paid: 2700,
				customer: "cus_first",
				currency: "usd",
				billing_reason: "subscription_create",
				amount_due: 2700,
				amount_remaining: 0,
				status: "paid",
			},
			items: {
				object: "list",
				data: ["base", "seats"].map((kind, i) => ({
					id: `si_${kind}`,
					quantity: i ? 8 : 1,
					current_period_start: now,
					current_period_end: now + 2592000,
					price: {
						id: `price_migrate_v2_${kind}`,
						product: `prod_migrate_v2_${kind}`,
						currency: "usd",
						unit_amount: i ? 150 : 1500,
					},
				})),
			},
		};
		Object.assign(fixture.stripe.client, { retrieveSubscription: async () => sub });
		return sub;
	}
	it("waits for a paid invoice and pins the purchased items through retirement", async () => {
		await enable();
		const data = await success(await send(path, await select(), actor()));
		const sub = completeCheckout();
		sub.latest_invoice.status = "open";
		const resume = async () => success(await send(`${path}/${data.id}/resume`, {}, actor()));
		expect((await resume()).status).toBe("processing");
		expect(
			await ctx.sql`SELECT id FROM subscriptions WHERE external_subscription_id='sub_plan_start'`,
		).toHaveLength(0);
		sub.latest_invoice.status = "paid";
		await ctx.sql`UPDATE plans SET active=false WHERE key='migration-plan'`;
		await ctx.sql`UPDATE store_products SET active=false WHERE external_price_id LIKE 'price_migrate_v2%'`;
		expect((await resume()).status).toBe("activated");
		expect((await resume()).status).toBe("activated");
		expect((await success(await send(`${root}/billing-account`))).recentInvoices).toContainEqual(
			expect.objectContaining({
				id: "in_first",
				amountPaidCents: 2700,
				paidAt: new Date(sub.latest_invoice.status_transitions.paid_at * 1000).toISOString(),
			}),
		);
		expect(
			await ctx.sql`SELECT s.id FROM subscriptions s JOIN subscription_items i ON i.subscription_id=s.id AND i.project_id=s.project_id JOIN plan_versions v ON v.id=s.plan_version_id WHERE s.external_subscription_id='sub_plan_start' AND v.version=2 AND i.quantity=8`,
		).toHaveLength(1);
	});
	it("lets the queued task resolve a completed checkout without a redirect or webhook", async () => {
		await enable();
		const data = await success(await send(path, await select(), actor()));
		const stripe = fixture.projectProviderServices.acme?.stripeBillingService;
		const [job] =
			await ctx.sql`SELECT * FROM store_events WHERE event_type='quotum.plan_checkout.reconcile' AND transaction_id=${data.id}`;
		expect(job.raw_payload).toEqual({ checkoutId: data.id });
		expect(job.customer_id).toBeTruthy();
		expect(await stripe?.replayStoreEvent(job)).toMatchObject({ status: "deferred" });
		completeCheckout();
		expect(await stripe?.replayStoreEvent(job)).toMatchObject({ status: "processed" });
		expect(await stripe?.replayStoreEvent(job)).toMatchObject({ status: "processed" });
		expect((await success(await send(`${path}/${data.id}`, undefined, actor()))).status).toBe(
			"activated",
		);
		expect(
			await ctx.sql`SELECT id FROM subscriptions WHERE external_subscription_id='sub_plan_start'`,
		).toHaveLength(1);
	});
	it("holds an inconsistent initial invoice even after a successful Stripe return", async () => {
		await enable();
		const data = await success(await send(path, await select(), actor()));
		completeCheckout();
		session.invoice = "in_different";
		await ctx.sql`UPDATE plan_checkouts SET created_at=now()-interval '2 hours' WHERE id=${data.id}`;
		expect((await success(await send(`${path}/${data.id}/resume`, {}, actor()))).status).toBe(
			"requires_review",
		);
		expect(
			await ctx.sql`SELECT id FROM subscriptions WHERE external_subscription_id='sub_plan_start'`,
		).toHaveLength(0);
	});
	it("keeps a paid purchase blocked for review when the seats differ", async () => {
		await enable();
		const data = await success(await send(path, await select(), actor()));
		const sub = completeCheckout();
		const seat = sub.items.data[1];
		if (seat) seat.quantity = 5;
		expect((await success(await send(`${path}/${data.id}/resume`, {}, actor()))).status).toBe(
			"requires_review",
		);
		expect(
			await ctx.sql`SELECT id FROM subscriptions WHERE external_subscription_id='sub_plan_start'`,
		).toHaveLength(0);
	});

	it("refreshes eligibility when a different tab reserves during a preview", async () => {
		await enable();
		const selection = await select();
		const service = fixture.projectProviderServices.acme?.stripeBillingService;
		if (!service?.previewCustomerPlan) throw Error("Missing preview service");
		const preview = service.previewCustomerPlan.bind(service);
		service.previewCustomerPlan = async (input) => {
			const result = await preview(input);
			expect((await send(path, selection, actor())).status).toBe(200);
			return result;
		};
		expect((await success(await send(`${root}/plans/preview`, request))).checkoutEligible).toBe(
			false,
		);
	});
	it("distinguishes an unresolved plan checkout from other blockers", async () => {
		await enable();
		const data = await success(await send(path, await select(), actor()));
		const headers = { ...actor(), "x-billing-operator-key": "billing-integration-operator-key" };
		const unlink = await send(
			"/v1/admin/provider-customer-unlinks/first",
			{ provider: "stripe", externalCustomerId: "cus_first", reason: "Test checkout blocker" },
			headers,
		);
		expect(unlink.status).toBe(409);
		expect((await unlink.json()).error.details.blockers).toEqual([
			{ kind: "plan_checkout", count: 1 },
		]);
		await ctx.sql`INSERT INTO checkout_requests(project_id,customer_id,provider,idempotency_key,request_hash,plan_version_id)
			SELECT project_id, customer_id,'stripe','legacy',repeat('b',64),plan_version_id FROM plan_checkouts WHERE id=${data.id}`;
		const current = erasureKeyFromBase64("erasure-test", Buffer.alloc(32, 5).toString("base64"));
		configureErasureKeyring({ current, previous: null }, 30);
		try {
			const preview = await send(
				"/v1/admin/customer-erasures/preview",
				{ billingAccountId: "first" },
				headers,
			);
			expect((await preview.json()).data.blockers).toEqual([{ kind: "checkout", count: 2 }]);
		} finally {
			configureErasureKeyring(null);
		}
	});
	it("emits another alert for a new problem after a verified recovery", async () => {
		await enable();
		const data = await success(await send(path, await select(), actor()));
		await ctx.sql`INSERT INTO webhook_endpoints(project_id,url,event_types,secret_envelope,created_by,idempotency_key,request_hash) SELECT id,'https://example.test/endpoint',ARRAY['plan_checkout.requires_review'],'{}','admin','alert',repeat('a',64) FROM projects WHERE key='acme'`;
		const resume = () => send(`${path}/${data.id}/resume`, {}, actor());
		session.customer = "cus_another";
		expect((await success(await resume())).status).toBe("requires_review");
		session.customer = "cus_first";
		const admin = `/v1/admin/billing-accounts/first/plan-checkouts/${data.id}`;
		const headers = { ...actor(), "x-billing-operator-key": "billing-integration-operator-key" };
		expect((await success(await send(`${admin}/reconcile`, {}, headers))).status).toBe("open");
		const base = completeCheckout().items.data[0];
		if (base) base.quantity = 99;
		expect((await success(await resume())).status).toBe("requires_review");
		expect([
			...(await ctx.sql`SELECT data->>'reason' AS reason FROM domain_events WHERE type='plan_checkout.requires_review' ORDER BY created_at`),
		]).toEqual([{ reason: "session_mismatch" }, { reason: "subscription_mismatch" }]);
	});
	it("protects a concurrent native purchase and emits one review alert", async () => {
		await enable();
		const data = await success(await send(path, await select(), actor()));
		await ctx.sql`INSERT INTO webhook_endpoints(project_id,url,event_types,secret_envelope,created_by,idempotency_key,request_hash) SELECT id,'https://example.test/endpoint',ARRAY['plan_checkout.requires_review'],'{}','admin','alert',repeat('a',64) FROM projects WHERE key='acme'`;
		await ctx.sql`UPDATE subscriptions s SET customer_id=c.id FROM customers c WHERE s.project_id=c.project_id AND c.billing_account_id='first' AND s.provider='apple' AND s.plan_version_id IS NOT NULL`;
		completeCheckout();
		const resume = () => send(`${path}/${data.id}/resume`, {}, actor());
		expect((await success(await resume())).status).toBe("requires_review");
		expect((await success(await resume())).status).toBe("requires_review");
		expect([
			...(await ctx.sql`SELECT data->>'reason' AS reason FROM domain_events WHERE type='plan_checkout.requires_review'`),
		]).toEqual([{ reason: "conflicting_subscription" }]);
		expect(
			await ctx.sql`SELECT id FROM subscriptions WHERE external_subscription_id='sub_plan_start'`,
		).toHaveLength(0);
		const admin = `/v1/admin/billing-accounts/first/plan-checkouts/${data.id}`;
		const headers = { ...actor(), "x-billing-operator-key": "billing-integration-operator-key" };
		expect((await send(admin, undefined, headers)).status).toBe(200);
		expect((await success(await send(`${admin}/reconcile`, {}, headers))).status).toBe(
			"requires_review",
		);
		expect(
			await ctx.sql`SELECT id FROM domain_events WHERE type='plan_checkout.requires_review'`,
		).toHaveLength(1);
		expect([
			...(await ctx.sql`SELECT jsonb_array_length(reviews) AS n FROM plan_checkouts WHERE id=${data.id}`),
		]).toEqual([{ n: 1 }]);
	});
	for (const card of [true, false])
		it(`verifies a trial (card required: ${card}) before granting access`, async () => {
			await ctx.sql`UPDATE plan_versions SET trial_days=7, trial_requires_payment_method=${card},trial_end_behavior='pause' WHERE version=2`;
			await enable();
			const data = await success(await send(path, await select(), actor()));
			const terms = fixture.stripe.checkoutSessionParams[0];
			expect(terms?.payment_method_collection).toBe(card ? undefined : "if_required");
			expect(terms?.subscription_data?.trial_period_days).toBe(7);
			const sub = completeCheckout();
			Object.assign(sub, {
				status: "trialing",
				trial_start: sub.created,
				trial_end: sub.created + 604800,
			});
			sub.latest_invoice.amount_due = 0;
			sub.latest_invoice.amount_paid = 0;
			const service = fixture.projectProviderServices.acme?.stripeBillingService;
			session.payment_status = "unpaid";
			const event = {
				id: "evt_first",
				type: "customer.subscription.created",
				created: sub.created,
				data: { object: sub },
			};
			await service?.handleVerifiedAppEvent(event);
			expect((await success(await send(`${path}/${data.id}`, undefined, actor()))).status).toBe(
				"processing",
			);
			session.payment_status = "no_payment_required";
			await service?.handleVerifiedAppEvent(event);
			await service?.handleVerifiedAppEvent(event);
			expect((await success(await send(`${path}/${data.id}`, undefined, actor()))).status).toBe(
				"activated",
			);
			expect(
				await ctx.sql`SELECT id FROM subscriptions WHERE external_subscription_id='sub_plan_start' AND trial_end_at IS NOT NULL`,
			).toHaveLength(1);
			if (!card) {
				// A paused cardless trial must lose access and cannot open a second subscription.
				sub.status = "paused";
				await service?.handleVerifiedAppEvent({
					...event,
					id: "evt_paused",
					type: "customer.subscription.paused",
					created: sub.created + 604801,
				});
				expect([
					...(await ctx.sql`SELECT status,provider_status FROM subscriptions WHERE external_subscription_id='sub_plan_start'`),
				]).toEqual([{ status: "expired", provider_status: "paused" }]);
				expect((await success(await send(`${root}/billing-account`))).subscriptions).toContainEqual(
					expect.objectContaining({ id: "sub_plan_start", status: "unpaid" }),
				);
				const plans = (await success(await send(`${root}/plans`))).plans;
				expect(plans.every((plan: { checkoutEligible: boolean }) => !plan.checkoutEligible)).toBe(
					true,
				);
			}
		});
	it("adopts a lost Stripe response and blocks a new checkout on an uncertain result", async () => {
		await enable();
		const selection = await select();
		const stripe = fixture.stripe;
		const original = stripe.client.createCheckoutSession;
		Object.assign(stripe.client, {
			createCheckoutSession: async (...args: Parameters<typeof original>) => {
				await original(...args);
				throw Error("connection reset");
			},
		});
		const data = await success(await send(path, selection, actor()));
		expect(data.status).toBe("creating");
		await ctx.sql`UPDATE plan_checkouts SET created_at=now()-interval '2 minutes' WHERE id=${data.id}`;
		Object.assign(stripe.client, { findPlanCheckoutSessions: async () => ["cs_test_integration"] });
		const result = await success(await send(path, selection, actor()));
		expect(result.status).toBe("open");
		expect(result.id).toBe(data.id);
		expect(stripe.checkoutSessionParams).toHaveLength(1);
	});
	it("dismisses a stuck requires_review checkout idempotently and unblocks a new checkout", async () => {
		await enable();
		const data = await success(await send(path, await select(), actor()));
		session.customer = "cus_another";
		expect((await success(await send(`${path}/${data.id}/resume`, {}, actor()))).status).toBe(
			"requires_review",
		);
		const admin = `/v1/admin/billing-accounts/first/plan-checkouts/${data.id}`;
		const headers = { ...actor(), "x-billing-operator-key": "billing-integration-operator-key" };
		session.status = "expired";
		for (let i = 0; i < 2; i++)
			expect((await success(await send(`${admin}/dismiss`, {}, headers))).status).toBe("failed");
		expect([...(await ctx.sql`SELECT reason FROM plan_checkouts WHERE id=${data.id}`)]).toEqual([
			{ reason: "operator_dismissed" },
		]);
		session.customer = "cus_first";
		session.status = "open";
		session.id = "cs_test_after_dismiss";
		const originalCreate = fixture.stripe.client.createCheckoutSession;
		Object.assign(fixture.stripe.client, {
			createCheckoutSession: async (
				params: Stripe.Checkout.SessionCreateParams,
				idempotencyKey?: string,
			) => {
				const created = await originalCreate(params, idempotencyKey);
				return { ...created, id: "cs_test_after_dismiss" };
			},
			retrieveCheckoutSession: async () => ({
				...session,
				metadata: fixture.stripe.checkoutSessionParams.at(-1)?.metadata,
			}),
		});
		const next = await success(
			await send(path, await select(), { ...actor(), "idempotency-key": "after-dismiss" }),
		);
		expect(next.id).not.toBe(data.id);
		expect(next.status).toBe("open");
	});
	it("caps alternate_keys at 32 entries on an open checkout", async () => {
		await enable();
		const selection = await select();
		const data = await success(
			await send(path, selection, { ...actor(), "idempotency-key": "k-0" }),
		);
		for (let i = 1; i <= 32; i++) {
			const res = await success(
				await send(path, selection, { ...actor(), "idempotency-key": `k-${i}` }),
			);
			expect(res.id).toBe(data.id);
		}
		const replay = await success(
			await send(path, selection, { ...actor(), "idempotency-key": "k-32" }),
		);
		expect(replay.id).toBe(data.id);
		const overflow = await send(path, selection, { ...actor(), "idempotency-key": "k-33" });
		expect(overflow.status).toBe(409);
		expect((await overflow.json()).error.code).toBe("PLAN_CHECKOUT_PENDING");
	});
	it("rejects unknown query parameters on query-less plan checkout routes", async () => {
		await enable();
		const res = await send(`${path}/current?extra=1`, undefined, actor());
		expect(res.status).toBe(400);
		expect((await res.json()).error.code).toBe("INVALID_REQUEST");
	});
});

localDescribe("self-service plan changes", () => {
	const base = `${trusted()}/plan-changes`,
		admin = "/v1/admin/catalog/plan-changes";
	const actor = (name = "buyer", key = "change-one") => ({
		...fixture.authHeaders(),
		"x-billing-actor": name,
		"idempotency-key": key,
	});
	const operator = () => ({
		...actor(),
		"x-billing-operator-key": "billing-integration-operator-key",
	});
	const select = { ...request, quantities: { licensed_seats: 7 } };
	const enable = (version: number, enabled = true) =>
		send(admin, { planKey, version, enabled }, operator());
	const quote = async () => success(await send(`${base}/preview`, select, actor()));
	const confirm = (quoteId: string) => send(base, { quoteId }, actor());
	const customer = "cus_migration-stripe",
		external = "sub_migrate_stripe";
	const renewal = Math.floor(Date.now() / 1000) + 86400 * 20;
	const price = (id: string) => ({
		id,
		active: true,
		product: id.replace("price_", "prod_"),
		currency: "usd",
		billing_scheme: "per_unit",
		unit_amount: id.includes("v1")
			? id.endsWith("base")
				? 1000
				: 100
			: id.endsWith("base")
				? 1500
				: 150,
		recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
	});
	const lines = (v: number) =>
		["base", "seats"].map((kind) => ({
			id: `si_migrate_${kind}`,
			quantity: kind === "base" ? 1 : 7,
			price: price(`price_migrate_v${v}_${kind}`),
			current_period_end: renewal,
			current_period_start: renewal - 2592000,
		}));
	let sub: Record<string, unknown>, due: number, calls: Stripe.SubscriptionUpdateParams[];
	const invoice = (status: string) => ({
		id: "in_switch",
		created: Math.floor(Date.now() / 1000),
		billing_reason: "subscription_update",
		subscription: external,
		customer,
		status,
		amount_due: due,
		amount_paid: status === "paid" ? due : 0,
		amount_remaining: status === "paid" ? 0 : due,
		currency: "usd",
		hosted_invoice_url: "https://invoice.stripe.com/i/pay",
	});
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
		await ctx.sql`UPDATE subscriptions SET current_period_end=to_timestamp(${renewal}) WHERE external_subscription_id='sub_migrate_stripe'`;
		fixture = createIntegrationApp(ctx);
		due = 425;
		calls = [];
		sub = {
			id: external,
			customer,
			currency: "usd",
			status: "active",
			created: renewal - 2592000,
			items: { data: lines(1) },
			metadata: { billingAccountId: account },
			collection_method: "charge_automatically",
			latest_invoice: { id: "in_before", status: "paid", amount_remaining: 0, customer },
		};
		Object.assign(fixture.stripe.client, {
			prices: { retrieve: async (id: string) => price(id) },
			retrieveSubscription: async () => sub,
			previewPlanInvoice: async (i: Stripe.InvoiceCreatePreviewParams) => ({
				amount_due: due,
				starting_balance: 0,
				collection_method: "charge_automatically",
				due_date: null,
				automatic_tax: { enabled: false },
				customer,
				currency: "usd",
				lines: {
					data: [-75, 500].map((amount) => ({
						amount,
						period: { start: i.subscription_details?.proration_date },
						parent: { subscription_item_details: { proration: true, subscription: external } },
					})),
				},
			}),
			updateSubscription: async (_: string, p: Stripe.SubscriptionUpdateParams) => {
				calls.push(p);
				Object.assign(sub, {
					metadata: { billingAccountId: account, ...p.metadata },
					pending_update: { subscription_items: lines(2) },
					latest_invoice: invoice("open"),
				});
				throw Error("Response lost");
			},
		});
		await success(await enable(2));
	});
	it("serializes subscription discount reservations with change confirmation in both orders", async () => {
		await success(await enable(1));
		const project = integrationProjectContext();
		const promotions = ctx.repository.promotions;
		const q = await quote();
		await promotions.createPromotion(project, {
			key: "referral-discount",
			name: "Referral",
			actor: "backend",
			codes: [{ code: "REFERRAL" }],
			effect: {
				kind: "discount",
				discount: { type: "percent", percentOffBps: 1000, duration: "once", durationMonths: null },
			},
			targets: [{ kind: "plan", key: planKey }],
		});
		const codes = await promotions.listPromotionCodes(project, "referral-discount", { limit: 100 });
		const [row] = await ctx.sql`SELECT customer_id FROM plan_changes WHERE id=${q.id}`;
		const reserve = (key: string) =>
			promotions.reservePromotionRedemption(project, {
				customerId: String(row.customer_id),
				billingAccountId: account,
				promotionCodeId: String(codes.items[0]?.id),
				channel: "web",
				provider: "stripe",
				source: "commercial_action",
				idempotencyKey: key,
				requestHash: "a".repeat(64),
				reservedUntil: new Date(Date.now() + 60000),
				effectSnapshot: { kind: "discount" },
				actor: "backend",
				externalSubscriptionId: external,
			});
		const { redemption } = await reserve("discount-before");
		expect((await confirm(q.id)).status).toBe(409);
		expect(calls).toHaveLength(0);
		await promotions.releasePromotionRedemption(project, redemption.id);
		const next = await quote();
		expect((await success(await confirm(next.id))).status).toBe("payment_required");
		await expect(reserve("discount-after")).rejects.toMatchObject({
			code: "SUBSCRIPTION_CHANGE_PENDING",
		});
	});
	it("requires both permissions, preserved seats and a fresh quote", async () => {
		expect((await send(`${base}/preview`, select, actor())).status).toBe(409);
		expect(await success(await send(admin, undefined, operator()))).toContainEqual({
			planKey,
			version: 1,
			sourceOnly: true,
			enabled: false,
		});
		await success(await enable(1));
		expect((await send(`${base}/preview`, request, actor())).status).toBe(409);
		const q = await quote();
		expect(q).toMatchObject({
			status: "quoted",
			action: "upgrade",
			sourceVersion: 1,
			recurringMinor: 2550,
			prorationMinor: 425,
			dueNowMinor: 425,
		});
		expect((await send(base, { quoteId: q.id }, actor("other"))).status).toBe(403);
		due = 444;
		expect((await confirm(q.id)).status).toBe(409);
		due = 425;
		await success(await enable(1, false));
		expect((await confirm(q.id)).status).toBe(409);
		expect(calls).toHaveLength(0);
	});
	it("recovers a lost response when only pending update metadata identifies the quote", async () => {
		await success(await enable(1));
		const q = await quote();
		fixture.stripe.client.updateSubscription = async () => {
			Object.assign(sub, {
				pending_update: { metadata: { quotum_plan_change: q.id }, subscription_items: lines(2) },
				latest_invoice: invoice("open"),
			});
			throw Error("Lost after dispatch");
		};
		expect(await success(await confirm(q.id))).toMatchObject({
			status: "payment_required",
			canResume: true,
		});
		expect((await success(await send(`${base}/${q.id}/resume`, {}, actor()))).url).toBe(
			"https://invoice.stripe.com/i/pay",
		);
	});
	it("applies source renewals while an undispatched change awaits review", async () => {
		await success(await enable(1));
		const q = await quote();
		fixture.stripe.client.updateSubscription = async () => {
			throw Error("No response");
		};
		await success(await confirm(q.id));
		await ctx.sql`UPDATE plan_changes SET status='requires_review',reason='provider_outcome_unknown' WHERE id=${q.id}`;
		const event = stripeEvent(
			"invoice.paid",
			{
				...invoice("paid"),
				id: "in_renewal",
				billing_reason: "subscription_cycle",
				period_start: renewal,
				period_end: renewal + 2592000,
				metadata: {
					billingAccountId: account,
					externalProductId: "prod_migrate_v1_base",
					externalPriceId: "price_migrate_v1_base",
				},
			},
			"evt_renewal",
			renewal + 1,
		);
		fixture.stripe.setWebhookEvent(event);
		expect(
			(
				await testRequest(fixture.app, "/v1/projects/acme/webhooks/stripe", {
					method: "POST",
					headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=test" },
					body: JSON.stringify(event),
				})
			).status,
		).toBe(200);
		await runStoreEventReplayWorkerOnce({
			env: ctx.env,
			repository: ctx.repository,
			providers: {
				stripe: fixture.projectProviderServices.acme?.stripeBillingService ?? null,
				apple: null,
				google: null,
			},
		});
		expect(
			await ctx.sql`SELECT id FROM billing_invoices WHERE external_invoice_id='in_renewal' AND status='paid'`,
		).toHaveLength(1);
	});
	it("recovers a lost update response, keeps old access until payment, and pins exactly once", async () => {
		await ctx.sql`INSERT INTO plan_items(project_id, plan_version_id, feature_id, item_kind, quantity)
			SELECT s.project_id,s.plan_version_id,f.id,'allocation',100
			FROM subscriptions s JOIN features f ON f.project_id=s.project_id AND f.key='ai_credits'
			WHERE s.external_subscription_id='sub_migrate_stripe'`;
		await ctx.sql`INSERT INTO balance_allocations(project_id,customer_id,feature_id,plan_item_id,subscription_id,source_kind,source_key,quantity,period_start_at,period_end_at)
			SELECT s.project_id,s.customer_id,i.feature_id,i.id,s.id,'subscription','old-allowance',100,s.current_period_start,s.current_period_end
			FROM subscriptions s JOIN plan_items i ON i.project_id=s.project_id AND i.plan_version_id=s.plan_version_id
			WHERE s.external_subscription_id='sub_migrate_stripe' AND i.item_kind='allocation'`;
		expect(
			await ctx.sql`SELECT id FROM balance_allocations WHERE source_key='old-allowance'`,
		).toHaveLength(1);
		await success(await enable(1));
		const q = await quote();
		const r = await success(await confirm(q.id));
		expect(r).toMatchObject({
			status: "payment_required",
			canResume: true,
			url: "https://invoice.stripe.com/i/pay",
		});
		expect(calls[0]).toMatchObject({
			proration_date: Date.parse(q.effectiveAt) / 1000,
			payment_behavior: "pending_if_incomplete",
			proration_behavior: "always_invoice",
		});
		await success(await enable(2, false));
		expect(await success(await confirm(q.id))).toEqual(r);
		const path = `${base}/${q.id}/resume`;
		expect((await send(path, {}, actor("second"))).status).toBe(403);
		expect((await success(await send(path, {}, actor()))).url).toBe(
			"https://invoice.stripe.com/i/pay",
		);
		expect(
			(await success(await send(`${base}/current`, undefined, actor("second")))).canResume,
		).toBe(false);
		const version = async () =>
			(
				await ctx.sql`SELECT v.version FROM subscriptions s JOIN plan_versions v ON v.id=s.plan_version_id WHERE s.external_subscription_id='sub_migrate_stripe'`
			)[0]?.version;
		expect(await version()).toBe(1);
		Object.assign(sub, {
			items: { data: lines(2) },
			pending_update: null,
			latest_invoice: invoice("paid"),
		});
		const applied = await success(await send(path, {}, actor()));
		expect(applied.status).toBe("applied");
		expect(await version()).toBe(2);
		expect(
			await ctx.sql`SELECT id FROM balance_allocations WHERE source_key='old-allowance' AND expires_at<=now() AND rollover_processed_at IS NOT NULL`,
		).toHaveLength(1);
		expect(
			await ctx.sql`SELECT id FROM billing_invoices WHERE external_invoice_id='in_switch' AND provider_created_at=to_timestamp(${(sub.latest_invoice as Stripe.Invoice).created})`,
		).toHaveLength(1);
		expect(
			await ctx.sql`SELECT 1 FROM billing_invoices WHERE raw_payload::text LIKE '%invoice.stripe.com%'`,
		).toHaveLength(0);
		expect(
			await ctx.sql`SELECT 1 FROM store_events WHERE raw_payload::text LIKE '%invoice.stripe.com%'`,
		).toHaveLength(0);
		const delayed = stripeEvent(
			"invoice.payment_failed",
			{
				...invoice("open"),
				period_start: renewal - 2592000,
				period_end: renewal,
				metadata: {
					billingAccountId: account,
					externalProductId: "prod_migrate_v1_base",
					externalPriceId: "price_migrate_v1_base",
				},
			},
			"evt_old_failure",
			Math.floor(Date.now() / 1000) + 10,
		);
		fixture.stripe.setWebhookEvent(delayed);
		expect(
			(
				await testRequest(fixture.app, "/v1/projects/acme/webhooks/stripe", {
					method: "POST",
					headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=test" },
					body: JSON.stringify(delayed),
				})
			).status,
		).toBe(200);
		await runStoreEventReplayWorkerOnce({
			env: ctx.env,
			repository: ctx.repository,
			providers: {
				stripe: fixture.projectProviderServices.acme?.stripeBillingService ?? null,
				apple: null,
				google: null,
			},
		});
		expect(
			await ctx.sql`SELECT id FROM subscriptions WHERE status='active' AND external_subscription_id='sub_migrate_stripe'`,
		).toHaveLength(1);
		expect(await success(await confirm(q.id))).toEqual(applied);
		expect(calls).toHaveLength(1);
		expect(await success(await send(`${base}/current`, undefined, actor()))).toBeNull();
	});
	it("blocks a trial, open invoices, discounts and external schedules without dispatch", async () => {
		await success(await enable(1));
		for (const field of [
			{ trial_end: renewal },
			{ discounts: ["di_1"] },
			{ schedule: "sched_external" },
			{ pending_update: {} },
		]) {
			const previous = sub;
			sub = { ...sub, ...field };
			expect((await send(`${base}/preview`, select, actor())).status).toBe(409);
			sub = previous;
		}
		const q = await quote();
		Object.assign(fixture.stripe.client, { hasOpenInvoice: async () => true });
		expect((await confirm(q.id)).status).toBe(409);
		expect(calls).toHaveLength(0);
	});
	it("closes a voided pending invoice, never stores its payment link and permits a fresh quote", async () => {
		await success(await enable(1));
		const q = await quote();
		await success(await confirm(q.id));
		const event = stripeEvent(
			"customer.subscription.updated",
			sub,
			"evt_change_waiting",
			Math.floor(Date.now() / 1000),
		);
		fixture.stripe.setWebhookEvent(event);
		const webhook = () =>
			testRequest(fixture.app, "/v1/projects/acme/webhooks/stripe", {
				method: "POST",
				headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=test" },
				body: JSON.stringify(event),
			});
		expect((await webhook()).status).toBe(200);
		expect((await webhook()).status).toBe(200);
		const replay = () =>
			runStoreEventReplayWorkerOnce({
				env: ctx.env,
				repository: ctx.repository,
				providers: {
					stripe: fixture.projectProviderServices.acme?.stripeBillingService ?? null,
					apple: null,
					google: null,
				},
			});
		await replay();
		expect(
			await ctx.sql`SELECT 1 FROM store_events WHERE raw_payload::text LIKE '%invoice.stripe.com%'`,
		).toHaveLength(0);
		expect((await success(await send(`${base}/current`, undefined, actor()))).status).toBe(
			"payment_required",
		);
		Object.assign(sub, { pending_update: null, latest_invoice: invoice("void") });
		await ctx.sql`UPDATE store_events SET next_attempt_at=now() WHERE event_type='quotum.plan_change.reconcile'`;
		await replay();
		expect((await success(await send(`${base}/${q.id}`, undefined, actor()))).status).toBe(
			"expired",
		);
		expect(await success(await send(`${base}/current`, undefined, actor()))).toBeNull();
		expect(calls).toHaveLength(1);
		expect((await quote()).status).toBe("quoted");
	});
	it("quarantines a paid invoice with incorrect seats and emits only one review episode", async () => {
		await success(await enable(1));
		await ctx.sql`INSERT INTO webhook_endpoints(project_id,url,event_types,secret_envelope,created_by,idempotency_key,request_hash) SELECT id,'https://example.test/endpoint',ARRAY['plan_change.requires_review'],'{}','admin','alert',repeat('a',64) FROM projects WHERE key='acme'`;
		const q = await quote();
		await success(await confirm(q.id));
		Object.assign(sub, {
			items: { data: lines(2).map((i) => ({ ...i, quantity: 8 })) },
			pending_update: null,
			latest_invoice: invoice("paid"),
		});
		const inspect = `/v1/admin/billing-accounts/${account}/plan-changes/${q.id}`;
		for (let i = 0; i < 2; i++)
			expect((await success(await send(`${inspect}/reconcile`, {}, operator()))).status).toBe(
				"requires_review",
			);
		expect(
			await ctx.sql`SELECT 1 FROM subscriptions s JOIN plan_versions v ON s.plan_version_id=v.id WHERE s.external_subscription_id='sub_migrate_stripe' AND v.version=1`,
		).toHaveLength(1);
		expect((await (await send(inspect, undefined, operator())).json()).data.reason).toBe(
			"payment_unverified",
		);
		expect(
			await ctx.sql`SELECT id FROM domain_events WHERE type='plan_change.requires_review'`,
		).toHaveLength(1);
	});
	it("matches quarterly prices to Stripe three-month intervals on both versions", async () => {
		await success(await enable(1));
		await ctx.sql`UPDATE price_components SET billing_interval='quarter' WHERE plan_version_id IN (SELECT v.id FROM plan_versions v JOIN plans p ON v.plan_id=p.id WHERE p.key='migration-plan')`;
		const quarterly = (p: ReturnType<typeof price>) => ({
			...p,
			recurring: { ...p.recurring, interval_count: 3 },
		});
		sub.items = { data: lines(1).map((line) => ({ ...line, price: quarterly(line.price) })) };
		expect((await send(`${base}/preview`, select, actor())).status).toBe(409);
		Object.assign(fixture.stripe.client, {
			prices: { retrieve: async (id: string) => quarterly(price(id)) },
		});
		expect((await quote()).interval).toBe("quarter");
	});
	it("serializes competing quotes, and never dispatches after quote expiry", async () => {
		await success(await enable(1));
		const first = await quote();
		await ctx.sql`UPDATE plan_changes SET expires_at=now() WHERE id=${first.id}`;
		expect((await confirm(first.id)).status).toBe(409);
		const [one, two] = await Promise.all([quote(), quote()]);
		const results = await Promise.all([
			confirm(one.id),
			send(base, { quoteId: two.id }, actor("buyer", "second-key")),
		]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(calls).toHaveLength(1);
	});
	it.each(["undo", "renewal"])(
		"verifies a downgrade and handles %s without cancelling",
		async (outcome) => {
			await ctx.sql`UPDATE plan_versions SET tier_rank=5 WHERE version=2`;
			await success(await enable(1));
			let releases = 0;
			const remote = {
				id: "sub_sched_x",
				status: "active",
				customer,
				subscription: external,
				metadata: { quotum_schedule: "" },
				current_phase: { start_date: renewal - 2592000, end_date: renewal },
				phases: [{ start_date: renewal - 2592000, end_date: renewal, items: lines(1) }],
				end_behavior: "release",
			};
			Object.assign(fixture.stripe.client, {
				schedules: {
					create: async (params: Stripe.SubscriptionScheduleCreateParams) => {
						expect(params.from_subscription).toBe(external);
						sub.schedule = remote.id;
						return remote;
					},
					update: async (id: string, params: Stripe.SubscriptionScheduleUpdateParams) => {
						expect(id).toBe(remote.id);
						expect(params.proration_behavior).toBe("none");
						expect(params.phases).toHaveLength(2);
						expect(params.phases?.[0]?.end_date).toBe(renewal);
						expect(params.phases?.[1]?.start_date).toBe(renewal);
						expect(params.phases?.[1]?.items).toContainEqual({
							price: "price_migrate_v2_seats",
							quantity: 7,
						});
						return Object.assign(remote, params);
					},
					retrieve: async () => remote,
					release: async () => {
						releases++;
						sub.schedule = null;
						return { ...remote, status: "released", released_subscription: external };
					},
				},
			});
			const q = await quote();
			expect(q).toMatchObject({ action: "downgrade", dueNowMinor: 0, prorationMinor: 0 });
			await success(await confirm(q.id));
			const [job] = await ctx.repository.schedules.claim(1);
			if (!job) throw Error("Missing schedule");
			await fixture.projectProviderServices.acme?.stripeBillingService?.processSchedule?.(job);
			expect(remote.metadata.quotum_schedule).toBe(job.schedule_id);

			const inspect = `/v1/admin/billing-accounts/${account}/plan-changes/${q.id}`;
			expect((await success(await send(`${inspect}/reconcile`, {}, operator()))).status).toBe(
				"scheduled",
			);
			if (outcome === "renewal") {
				const clock = spyOn(Date, "now").mockReturnValue((renewal + 1) * 1000);
				const stripeClock = spyOn(ctx.repository, "readStripeClock").mockResolvedValue(
					new Date((renewal + 1) * 1000),
				);
				try {
					const next = {
						...invoice("paid"),
						billing_reason: "subscription_cycle",
						amount_due: 2550,
						amount_paid: 2550,
						created: renewal,
					};
					sub.items = {
						data: lines(2).map((i) => ({
							...i,
							current_period_start: renewal,
							current_period_end: renewal + 2592000,
						})),
					};
					sub.latest_invoice = { ...next, status: "draft" };
					expect((await success(await send(`${inspect}/reconcile`, {}, operator()))).status).toBe(
						"processing",
					);
					expect(releases).toBe(0);
					sub.latest_invoice = next;
					expect((await success(await send(`${inspect}/reconcile`, {}, operator()))).status).toBe(
						"applied",
					);
					expect(
						await ctx.sql`SELECT 1 FROM subscription_changes WHERE id=${q.id} AND status='applied' AND change_kind='downgrade'`,
					).toHaveLength(1);
					expect(releases).toBe(1);
				} finally {
					stripeClock.mockRestore();
					clock.mockRestore();
				}
				return;
			}
			for (let i = 0; i < 2; i++)
				expect(
					(await success(await send(`${base}/${q.id}/undo`, {}, actor("manager", "undo")))).status,
				).toBe("cancelled");
			expect(releases).toBe(1);
			expect(calls).toHaveLength(0);
		},
	);
	it("reconciles a downgrade renewal paid with customer credit balance", async () => {
		await ctx.sql`UPDATE plan_versions SET tier_rank=5 WHERE version=2`;
		await success(await enable(1));
		let releases = 0;
		const remote = {
			id: "sub_sched_credit",
			status: "active",
			customer,
			subscription: external,
			metadata: { quotum_schedule: "" },
			current_phase: { start_date: renewal - 2592000, end_date: renewal },
			phases: [{ start_date: renewal - 2592000, end_date: renewal, items: lines(1) }],
			end_behavior: "release",
		};
		Object.assign(fixture.stripe.client, {
			schedules: {
				create: async () => {
					sub.schedule = remote.id;
					return remote;
				},
				update: async (_id: string, params: Stripe.SubscriptionScheduleUpdateParams) =>
					Object.assign(remote, params),
				retrieve: async () => remote,
				release: async () => {
					releases++;
					sub.schedule = null;
					return { ...remote, status: "released", released_subscription: external };
				},
			},
		});
		const q = await quote();
		await success(await confirm(q.id));
		const [job] = await ctx.repository.schedules.claim(1);
		if (!job) throw Error("Missing schedule");
		await fixture.projectProviderServices.acme?.stripeBillingService?.processSchedule?.(job);
		const inspect = `/v1/admin/billing-accounts/${account}/plan-changes/${q.id}`;
		const clock = spyOn(Date, "now").mockReturnValue((renewal + 1) * 1000);
		const stripeClock = spyOn(ctx.repository, "readStripeClock").mockResolvedValue(
			new Date((renewal + 1) * 1000),
		);
		try {
			sub.items = {
				data: lines(2).map((i) => ({
					...i,
					current_period_start: renewal,
					current_period_end: renewal + 2592000,
				})),
			};
			sub.latest_invoice = {
				...invoice("paid"),
				billing_reason: "subscription_cycle",
				starting_balance: -1000,
				subtotal: 2550,
				total: 2550,
				amount_due: 1550,
				amount_paid: 1550,
				amount_remaining: 0,
				created: renewal,
			};
			expect((await success(await send(`${inspect}/reconcile`, {}, operator()))).status).toBe(
				"applied",
			);
			expect(releases).toBe(1);
		} finally {
			stripeClock.mockRestore();
			clock.mockRestore();
		}
	});
	it("immediately releases local schedule state on downgrade undo so follow-up changes work", async () => {
		await ctx.sql`UPDATE plan_versions SET tier_rank=5 WHERE version=2`;
		await success(await enable(1));
		const remote = {
			id: "sub_sched_undo_clean",
			status: "active",
			customer,
			subscription: external,
			metadata: { quotum_schedule: "" },
			current_phase: { start_date: renewal - 2592000, end_date: renewal },
			phases: [{ start_date: renewal - 2592000, end_date: renewal, items: lines(1) }],
			end_behavior: "release",
		};
		Object.assign(fixture.stripe.client, {
			schedules: {
				create: async () => {
					sub.schedule = remote.id;
					return remote;
				},
				update: async (_id: string, params: Stripe.SubscriptionScheduleUpdateParams) =>
					Object.assign(remote, params),
				retrieve: async () => remote,
				release: async () => {
					sub.schedule = null;
					return { ...remote, status: "released", released_subscription: external };
				},
			},
		});
		const q = await quote();
		await success(await confirm(q.id));
		const [job] = await ctx.repository.schedules.claim(1);
		if (!job) throw Error("Missing schedule");
		await fixture.projectProviderServices.acme?.stripeBillingService?.processSchedule?.(job);
		const inspect = `/v1/admin/billing-accounts/${account}/plan-changes/${q.id}`;
		expect((await success(await send(`${inspect}/reconcile`, {}, operator()))).status).toBe(
			"scheduled",
		);
		expect(
			(await success(await send(`${base}/${q.id}/undo`, {}, actor("manager", "undo-now")))).status,
		).toBe("cancelled");
		expect([
			...(await ctx.sql`SELECT status FROM subscription_schedule_steps WHERE schedule_id=${job.schedule_id} ORDER BY id DESC LIMIT 1`),
		]).toEqual([{ status: "released" }]);
		expect([
			...(await ctx.sql`SELECT provider_schedule_id FROM subscriptions WHERE external_subscription_id=${external}`),
		]).toEqual([{ provider_schedule_id: null }]);
		const plans = (await success(await send(`${trusted(account)}/plans`))).plans;
		expect(plans.some((p: { changeEligible: boolean }) => p.changeEligible)).toBe(true);
		expect((await quote()).status).toBe("quoted");
	});
	it("resets dispatched_at on downgrade undo so transient Stripe errors stay processing", async () => {
		await ctx.sql`UPDATE plan_versions SET tier_rank=5 WHERE version=2`;
		await success(await enable(1));
		const remote = {
			id: "sub_sched_transient",
			status: "active",
			customer,
			subscription: external,
			metadata: { quotum_schedule: "" },
			current_phase: { start_date: renewal - 2592000, end_date: renewal },
			phases: [{ start_date: renewal - 2592000, end_date: renewal, items: lines(1) }],
			end_behavior: "release",
		};
		let failRetrieve = false;
		Object.assign(fixture.stripe.client, {
			schedules: {
				create: async () => {
					sub.schedule = remote.id;
					return remote;
				},
				update: async (_id: string, params: Stripe.SubscriptionScheduleUpdateParams) =>
					Object.assign(remote, params),
				retrieve: async () => {
					if (failRetrieve) throw new Error("transient network error");
					return remote;
				},
				release: async () => {
					sub.schedule = null;
					return { ...remote, status: "released", released_subscription: external };
				},
			},
		});
		const q = await quote();
		await success(await confirm(q.id));
		const [job] = await ctx.repository.schedules.claim(1);
		if (!job) throw Error("Missing schedule");
		await fixture.projectProviderServices.acme?.stripeBillingService?.processSchedule?.(job);
		const inspect = `/v1/admin/billing-accounts/${account}/plan-changes/${q.id}`;
		expect((await success(await send(`${inspect}/reconcile`, {}, operator()))).status).toBe(
			"scheduled",
		);
		await ctx.sql`UPDATE plan_changes SET dispatched_at = now() - interval '10 minutes' WHERE id=${q.id}`;
		failRetrieve = true;
		const res = await success(
			await send(`${base}/${q.id}/undo`, {}, actor("manager", "undo-transient")),
		);
		expect(res.status).toBe("processing");
	});
	it("returns IDEMPOTENCY_CONFLICT when reusing a confirm key across quotes even if expired", async () => {
		await success(await enable(1));
		const first = await quote();
		const second = await quote();
		await success(await confirm(first.id));
		await ctx.sql`UPDATE plan_changes SET expires_at = now() - interval '1 minute' WHERE id=${second.id}`;
		const reused = await confirm(second.id);
		expect(reused.status).toBe(409);
		expect((await reused.json()).error.code).toBe("IDEMPOTENCY_CONFLICT");
	});
	it("refuses downgrade quotes within the 300-second renewal lead-time window", async () => {
		await ctx.sql`UPDATE plan_versions SET tier_rank=5 WHERE version=2`;
		await success(await enable(1));
		const soon = Math.floor(Date.now() / 1000) + 120;
		await ctx.sql`UPDATE subscriptions SET current_period_end=to_timestamp(${soon}) WHERE external_subscription_id=${external}`;
		sub.items = {
			data: lines(1).map((i) => ({ ...i, current_period_end: soon })),
		};
		const res = await send(`${base}/preview`, select, actor());
		expect(res.status).toBe(409);
		expect((await res.json()).error.code).toBe("PLAN_CHANGE_UNAVAILABLE");
	});
	it("dismisses a stuck requires_review downgrade change and clears its schedule step", async () => {
		await ctx.sql`UPDATE plan_versions SET tier_rank=5 WHERE version=2`;
		await success(await enable(1));
		const remote = {
			id: "sub_sched_dismiss",
			status: "active",
			customer,
			subscription: external,
			metadata: { quotum_schedule: "" },
			current_phase: { start_date: renewal - 2592000, end_date: renewal },
			phases: [{ start_date: renewal - 2592000, end_date: renewal, items: lines(1) }],
			end_behavior: "release",
		};
		Object.assign(fixture.stripe.client, {
			schedules: {
				create: async () => {
					sub.schedule = remote.id;
					return remote;
				},
				update: async (_id: string, params: Stripe.SubscriptionScheduleUpdateParams) =>
					Object.assign(remote, params),
				retrieve: async () => remote,
				release: async () => {
					sub.schedule = null;
					return { ...remote, status: "released", released_subscription: external };
				},
			},
		});
		const q = await quote();
		await success(await confirm(q.id));
		const [job] = await ctx.repository.schedules.claim(1);
		if (!job) throw Error("Missing schedule");
		await fixture.projectProviderServices.acme?.stripeBillingService?.processSchedule?.(job);
		await ctx.sql`UPDATE plan_changes SET status='requires_review', reason='schedule_unverified' WHERE id=${q.id}`;
		await ctx.sql`UPDATE subscription_schedule_steps SET status='requires_review' WHERE schedule_id=${job.schedule_id}`;
		remote.status = "released";
		sub.schedule = null;
		const inspect = `/v1/admin/billing-accounts/${account}/plan-changes/${q.id}`;
		for (let i = 0; i < 2; i++)
			expect((await success(await send(`${inspect}/dismiss`, {}, operator()))).status).toBe(
				"failed",
			);
		expect([
			...(await ctx.sql`SELECT status, reason, jsonb_array_length(reviews) > 0 AS audited FROM plan_changes WHERE id=${q.id}`),
		]).toEqual([{ status: "failed", reason: "operator_dismissed", audited: true }]);
		expect([
			...(await ctx.sql`SELECT status FROM subscription_schedule_steps WHERE schedule_id=${job.schedule_id} ORDER BY id DESC LIMIT 1`),
		]).toEqual([{ status: "cancelled" }]);
		expect([
			...(await ctx.sql`SELECT provider_schedule_id FROM subscriptions WHERE external_subscription_id=${external}`),
		]).toEqual([{ provider_schedule_id: null }]);
		expect((await quote()).status).toBe("quoted");
	});
	it("serializes concurrent reserve/accept with queueSchedules without deadlocking", async () => {
		await ctx.sql`UPDATE plan_versions SET tier_rank=5 WHERE version=2`;
		await success(await enable(1));
		Object.assign(fixture.stripe.client, {
			schedules: {
				create: async () => ({ id: "sub_sched_race" }),
				update: async () => ({ id: "sub_sched_race" }),
				retrieve: async () => ({ id: "sub_sched_race", status: "active" }),
				release: async () => ({ id: "sub_sched_race", status: "released" }),
			},
		});
		const project = integrationProjectContext();
		const q = await quote();
		const changeRow = await ctx.repository.planChanges.scope(project).get(q.id, account, true);
		const scheduleCtx = {
			reference: Math.floor(Date.now() / 1000),
			revision: "stale-revision",
			requests: [
				{
					quote: {
						scheduleId: crypto.randomUUID(),
						externalSubscriptionId: external,
						planKind: "base" as const,
						currency: "USD",
					} as unknown as Parameters<typeof queueSchedules>[3]["requests"][number]["quote"],
					customer,
					identity: null,
					providerScheduleId: null,
					phases: [],
					snapshot: null,
					scheduleSnapshot: null,
				},
			],
		};
		const outcomes = await Promise.allSettled([
			ctx.repository.planChanges.scope(project).accept(changeRow, "race-confirm", scheduleCtx),
			ctx.db.transaction((tx) =>
				queueSchedules(
					tx as unknown as Parameters<typeof queueSchedules>[0],
					project.projectInstanceId,
					account,
					scheduleCtx,
				),
			),
			ctx.repository.planCheckouts.scope(project).reserve(
				account,
				"buyer",
				"race-checkout",
				{
					planKey,
					version: 1,
					currency: "USD",
					includePrivatePlans: false,
					quantities: { licensed_seats: 7 },
					reviewFingerprint: "a".repeat(64),
				},
				{
					success: "https://example.test/ok",
					cancel: "https://example.test/cancel",
					tax: false,
					identity: null,
				},
			),
		]);
		for (const outcome of outcomes) {
			if (outcome.status === "rejected") {
				const err = outcome.reason as { code?: string; cause?: { code?: string } };
				expect(err?.code).not.toBe("40P01");
				expect(err?.cause?.code).not.toBe("40P01");
			}
		}
	});
	it("purges expired quoted plan_changes during runMeteringMaintenance", async () => {
		await success(await enable(1));
		const expired = await quote();
		const fresh = await quote();
		const active = await quote();
		await ctx.sql`UPDATE plan_changes SET expires_at = now() - interval '5 minutes' WHERE id=${expired.id}`;
		await ctx.sql`UPDATE plan_changes SET status='failed', expires_at = now() - interval '5 minutes' WHERE id=${active.id}`;
		await ctx.repository.runMeteringMaintenance(50);
		const remaining =
			await ctx.sql`SELECT id FROM plan_changes WHERE id IN (${expired.id}, ${fresh.id}, ${active.id})`;
		const ids = remaining.map((r: { id: unknown }) => String(r.id));
		expect(ids).not.toContain(expired.id);
		expect(ids).toContain(fresh.id);
		expect(ids).toContain(active.id);
	});
	it("rejects unknown query parameters on query-less plan change routes", async () => {
		await success(await enable(1));
		const res = await send(`${base}/current?extra=1`, undefined, actor());
		expect(res.status).toBe(400);
		expect((await res.json()).error.code).toBe("INVALID_REQUEST");
	});
});
