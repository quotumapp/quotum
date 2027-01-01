import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql";
import { configureErasureKeyring } from "../../src/db/erasure-keyring";

import { queueSchedules } from "../../src/db/repository/schedules";
import { guardCommercialWrite } from "../../src/db/repository/self-service";
import type { TransactionalQueryExecutor } from "../../src/db/repository/types";
import { erasureKeyFromBase64 } from "../../src/shared/erasure-digest";

import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import { stripeEvent, stripeRefundObject } from "./helpers/fake-provider-clients";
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
	seedSelfServicePurchases,
} from "./helpers/phase3-fixtures";

const localDescribe = describeLocalPostgres(describe, describe.skip);
const account = "migration-stripe",
	customer = `cus_${account}`,
	root = `/v1/billing-accounts/${account}`;
const base = `${root}/purchases`,
	admin = "/v1/admin/catalog/purchases";
const operatorPath = `/v1/admin/billing-accounts/${account}/purchases`;
const pack = { kind: "credit_pack", key: "credits_10", version: 1 };
const addon = { kind: "addon", key: "reports", version: 1 };
let ctx: LocalPostgresContext, fixture: ReturnType<typeof createIntegrationApp>;
const actor = (who = "buyer", key = "buy-once") => ({
	...fixture.authHeaders(),
	"x-billing-actor": who,
	"idempotency-key": key,
});
const operator = () => ({
	...actor("operator"),
	"x-billing-operator-key": "billing-integration-operator-key",
});
const send = (path: string, body?: object, headers: HeadersInit = actor()) =>
	testRequest(fixture.app, path, {
		method: body ? "POST" : "GET",
		headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
		body: body ? JSON.stringify(body) : undefined,
	});
async function data(res: Response) {
	const value = await res.json();
	expect(value).toMatchObject({ success: true });
	return value.data;
}
const allow = async (selection = pack, enabled = true) =>
	data(await send(admin, { ...selection, enabled }, operator()));
const preview = async (selection = pack) => data(await send(`${base}/preview`, selection));
const buy = (quoteId: string, who = "buyer", key = "buy-once") =>
	send(base, { quoteId }, actor(who, key));
const resume = async (id: string) => data(await send(`${base}/${id}/resume`, {}));
const allocations =
	() => ctx.sql`SELECT trim_scale(quantity)::text AS quantity,expires_at IS NOT NULL AS expires
    FROM balance_allocations WHERE source_kind='topup'`;
const now = Math.floor(Date.now() / 1000),
	renewal = now + 20 * 86400;
const creditPrice = {
	active: true,
	billing_scheme: "per_unit",
	type: "one_time",
	id: "price_credits_10",
	product: "prod_stripe_credits_10",
	currency: "usd",
	unit_amount: 499,
	recurring: null,
};
const addonPrice = {
	active: true,
	billing_scheme: "per_unit",
	type: "recurring",
	id: "price_premium_monthly",
	product: "prod_stripe_premium",
	currency: "usd",
	unit_amount: 999,
	recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
};
let session: Record<string, unknown>,
	baseSub: Record<string, unknown>,
	paidSub: Record<string, unknown>;
function paidPack() {
	Object.assign(session, {
		status: "complete",
		payment_status: "paid",
		currency: "usd",
		amount_total: 499,
		amount_subtotal: 499,
		payment_intent: {
			id: "pi_once",
			latest_charge: {
				id: "ch_once",
				customer,
				payment_intent: "pi_once",
				currency: "usd",
				status: "succeeded",
				amount: 499,
				amount_captured: 499,
				amount_refunded: 0,
				captured: true,
				paid: true,
				refunded: false,
				disputed: false,
			},
			customer,
			status: "succeeded",
			amount_received: 499,
			currency: "usd",
			created: now,
			client_secret: "must-not-persist",
		},
		line_items: { has_more: false, data: [{ quantity: 1, price: creditPrice }] },
	});
}
function paidAddon() {
	Object.assign(session, {
		mode: "subscription",
		status: "complete",
		payment_status: "paid",
		currency: "usd",
		amount_total: 999,
		amount_subtotal: 999,
		subscription: "sub_extra",
	});
	paidSub = {
		id: "sub_extra",
		object: "subscription",
		created: now,
		status: "active",
		customer,
		cancel_at_period_end: false,
		metadata: fixture.stripe.checkoutSessionParams[0]?.metadata,
		latest_invoice: {
			id: "in_extra",
			created: now,
			status_transitions: { paid_at: now },
			status: "paid",
			customer,
			currency: "usd",
			billing_reason: "subscription_create",
			amount_paid: 999,
			amount_due: 999,
			amount_remaining: 0,
		},
		items: {
			data: [
				{
					id: "si_extra",
					current_period_start: now,
					current_period_end: now + 2592000,
					quantity: 1,
					price: addonPrice,
				},
			],
		},
	};
}
async function republishPack() {
	await ctx.sql`INSERT INTO catalog_revisions(project_id,revision,status,intent_hash,created_by,published_at)
        SELECT id,2,'published',repeat('b',64),'qa',now() FROM projects WHERE key='acme'`;
	await ctx.sql`UPDATE projects p SET published_catalog_revision_id=r.id FROM catalog_revisions r
        WHERE p.id=r.project_id AND r.revision=2`;
	await ctx.sql`INSERT INTO topup_options(project_id,catalog_revision_id,key,feature_id,quantity)
        SELECT o.project_id,p.published_catalog_revision_id,o.key,o.feature_id,99 FROM topup_options o JOIN projects p ON p.id=o.project_id`;
	await ctx.sql`UPDATE provider_topup_bindings b SET topup_option_id=o.id FROM topup_options o
        WHERE o.project_id=b.project_id AND o.quantity=99`;
}
async function task(id: string) {
	const [job] =
		await ctx.sql`SELECT * FROM store_events WHERE event_type='quotum.plan_checkout.reconcile' AND transaction_id=${id}`;
	return fixture.projectProviderServices.acme?.stripeBillingService?.replayStoreEvent(job);
}
localDescribe("self-service add-ons and credit packs", () => {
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
		await seedSelfServicePurchases(ctx.sql);
		fixture = createIntegrationApp(ctx);
		session = {
			id: "cs_test_integration",
			mode: "payment",
			status: "open",
			payment_status: "unpaid",
			client_reference_id: account,
			customer,
			url: "https://checkout.stripe.test/only-buyer",
		};
		baseSub = {
			id: "sub_migrate_stripe",
			customer,
			status: "active",
			cancel_at_period_end: false,
			items: { data: [{ current_period_end: renewal }] },
		};
		paidSub = {};
		Object.assign(fixture.stripe.client, {
			prices: {
				retrieve: async (id: string) => (id === creditPrice.id ? creditPrice : addonPrice),
			},
			retrieveSubscription: async (id: string) => (id === baseSub.id ? baseSub : paidSub),
			retrieveCheckoutSession: async () => ({
				...session,
				mode: fixture.stripe.checkoutSessionParams[0]?.mode,
				metadata: fixture.stripe.checkoutSessionParams[0]?.metadata,
			}),
			expireCheckoutSession: async () => {
				session.status = "expired";
			},
		});
	});
	it("excludes a pending purchase from competing commercial commands and schedules until expired", async () => {
		const db = drizzle({ client: ctx.sql }) as unknown as TransactionalQueryExecutor;
		const pid = integrationProjectContext().projectInstanceId;
		const commercial = () => db.transaction((tx) => guardCommercialWrite(tx, pid, account));
		await allow(addon);
		const q = await preview(addon);
		await commercial();
		const r = await data(await buy(q.quoteId));
		await expect(commercial()).rejects.toMatchObject({ code: "COMMERCIAL_EXECUTION_CONFLICT" });
		await expect(
			db.transaction((tx) =>
				queueSchedules(tx, pid, account, {
					reference: now,
					revision: "reviewed",
					requests: [
						{
							quote: {
								action: "end",
								scheduleId: null,
								externalSubscriptionId: "sub_migrate_stripe",
								planKind: "base",
								currency: "USD",
								phases: [],
								endsAt: null,
							},
							customer,
							identity: null,
							providerScheduleId: null,
							phases: [],
							snapshot: null,
							scheduleSnapshot: null,
						},
					],
				}),
			),
		).rejects.toMatchObject({ code: "COMMERCIAL_EXECUTION_CONFLICT" });
		expect((await data(await send(`${base}/${r.id}/expire`, {}))).status).toBe("expired");
		await commercial();
		expect(await ctx.sql`SELECT id FROM subscription_schedule_steps`).toHaveLength(0);
	});
	it("refuses an unprojected duplicate subscription found on the live customer", async () => {
		await allow(addon);
		const q = await preview(addon);
		Object.assign(fixture.stripe.client, {
			listCustomerSubscriptions: async () => [
				baseSub,
				{ id: "sub_missing", status: "active", items: { data: [{ price: addonPrice }] } },
			],
		});
		expect((await data(await buy(q.quoteId))).status).toBe("failed");
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(0);
	});

	it("starts disabled, authorizes the exact versions and quotes no provider identifiers", async () => {
		expect(await data(await send(base))).toEqual([]);
		expect(await data(await send(admin, undefined, operator()))).toEqual([
			{ ...addon, enabled: false },
			{ ...pack, enabled: false },
		]);
		expect((await send(admin, { ...pack, enabled: true })).status).toBe(403);
		expect((await send(admin, { ...pack, enabled: true, version: 2 }, operator())).status).toBe(
			409,
		);
		expect((await send(`${base}/preview`, pack)).status).toBe(409);
		await allow();
		await allow(addon);
		const list = await data(await send(base));
		expect(list).toMatchObject([
			{ ...addon, interval: "month", unitAmountMinor: 999, credits: null },
			{
				...pack,
				interval: null,
				unitAmountMinor: 499,
				credits: { quantity: "10", featureKey: "ai_credits", expiresAfterSeconds: 86400 },
			},
		]);
		expect(JSON.stringify(list)).not.toMatch(/price_|prod_|cus_|sub_migrate|checkout\.stripe/);
		expect((await send(`${base}/preview`, { ...pack, quantity: 12 })).status).toBe(400);
		expect((await send(base, undefined, fixture.authHeaders())).status).toBeGreaterThanOrEqual(400);
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(0);
	});
	it("honors currency activation, existing obligations and the exact book price at confirmation", async () => {
		await allow();
		await linkStripeCustomer(ctx.sql, "starter");
		const starter = "/v1/billing-accounts/starter/purchases";
		const eur = { ...pack, currency: "EUR" };
		expect((await send(`${starter}?currency=EUR`)).status).toBe(409);
		await ctx.sql`INSERT INTO pricing_reviews(project_id,actor,request_hash,idempotency_hash,receipt)
			SELECT id,'qa',repeat('a',64),repeat('b',64),'{}' FROM projects WHERE key='acme'`;
		await ctx.sql`UPDATE topup_options SET price_book='[{"currency":"EUR","unitAmountMinor":450}]' WHERE key='credits_10'`;
		await ctx.sql`INSERT INTO store_products(project_id,product_id,provider,channel,external_product_id,external_price_id,
				billing_period,currency,price_amount)
			SELECT project_id,product_id,provider,channel,external_product_id,'price_credits_10_eur',
				billing_period,'EUR',450 FROM store_products WHERE external_price_id='price_credits_10'`;
		await ctx.sql`INSERT INTO provider_topup_bindings(project_id,topup_option_id,store_product_id,provider,channel,status)
			SELECT t.project_id,t.id,sp.id,'stripe','web','published' FROM topup_options t
			JOIN store_products sp ON sp.project_id=t.project_id WHERE t.key='credits_10' AND sp.external_price_id='price_credits_10_eur'`;
		expect(await data(await send(starter))).toMatchObject([
			{ ...pack, currency: "USD", unitAmountMinor: 499 },
		]);
		expect((await send(`${base}/preview`, eur)).status).toBe(409);
		const quote = await data(await send(`${starter}/preview`, eur));
		expect(quote.offer).toMatchObject({ ...eur, unitAmountMinor: 450 });
		await ctx.sql`UPDATE store_products SET price_amount=460 WHERE external_price_id='price_credits_10_eur'`;
		expect(
			(await send(starter, { quoteId: quote.quoteId }, actor("buyer", "book-test"))).status,
		).toBe(409);
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(0);
	});

	it("records one credit allocation, receipt and purchase at the original expiry through publication and retries", async () => {
		await allow();
		const q = await preview();
		const r = await data(await buy(q.quoteId));
		expect(r).toMatchObject({
			id: q.quoteId,
			offer: q.offer,
			status: "open",
			canResume: true,
			url: session.url,
		});
		expect(await allocations()).toHaveLength(0);
		expect(fixture.stripe.checkoutSessionParams[0]).toMatchObject({
			mode: "payment",
			line_items: [{ price: creditPrice.id, quantity: 1 }],
		});
		await republishPack();
		paidPack();
		expect(await task(r.id)).toMatchObject({ status: "processed" });
		expect(await task(r.id)).toMatchObject({ status: "processed" });
		expect((await resume(r.id)).status).toBe("activated");
		expect((await data(await buy(q.quoteId))).status).toBe("activated");
		expect([...(await allocations())]).toEqual([{ quantity: "10", expires: true }]);
		expect(
			await ctx.sql`SELECT id FROM purchases WHERE transaction_id='pi_once' AND original_transaction_id='ch_once'`,
		).toHaveLength(1);
		expect(
			await ctx.sql`SELECT id FROM purchases WHERE raw_payload::text LIKE '%must-not-persist%' OR raw_payload::text LIKE '%only-buyer%'`,
		).toHaveLength(0);
		expect(await data(await send(base))).toEqual([]);
	});
	it("activates a separate paid add-on once without switching the base or selling a duplicate", async () => {
		await allow(addon);
		const q = await preview(addon);
		expect((await data(await buy(q.quoteId))).status).toBe("open");
		paidAddon();
		expect((await resume(q.quoteId)).status).toBe("activated");
		expect(
			await ctx.sql`SELECT a.id FROM balance_allocations a JOIN subscriptions s ON s.id=a.subscription_id
            AND a.project_id=s.project_id WHERE s.external_subscription_id='sub_extra' AND a.quantity=25`,
		).toHaveLength(1);

		expect(await data(await send(base))).toEqual([]);
		expect(
			await ctx.sql`SELECT id FROM subscriptions WHERE external_subscription_id IN ('sub_migrate_stripe','sub_extra') AND status='active'`,
		).toHaveLength(2);
		expect(
			await ctx.sql`SELECT s.id FROM subscriptions s JOIN plan_versions v ON v.project_id=s.project_id
            AND v.id=s.plan_version_id WHERE s.external_subscription_id='sub_extra' AND v.plan_kind='addon'`,
		).toHaveLength(1);
	});

	it("protects a standalone pack buyer from erasure and Stripe unlink only while Checkout is unresolved", async () => {
		await allow();
		await linkStripeCustomer(ctx.sql, "starter");
		const path = "/v1/billing-accounts/starter/purchases";
		const quote = await data(await send(`${path}/preview`, pack));
		const current = erasureKeyFromBase64("purchases-test", Buffer.alloc(32, 5).toString("base64"));
		configureErasureKeyring({ current, previous: null }, 30);
		try {
			const blockers = async () => {
				const response = await send(
					"/v1/admin/customer-erasures/preview",
					{ billingAccountId: "starter" },
					operator(),
				);
				return (await data(response)).blockers;
			};
			expect(await blockers()).toEqual([]);
			session.customer = "cus_starter";
			session.client_reference_id = "starter";
			const r = await data(await send(path, { quoteId: quote.quoteId }));
			expect(r.status).toBe("open");
			const unlink = await send(
				"/v1/admin/provider-customer-unlinks/starter",
				{ provider: "stripe", externalCustomerId: "cus_starter", reason: "Check purchase blocker" },
				operator(),
			);
			expect(unlink.status).toBe(409);
			expect((await unlink.json()).error.details.blockers).toEqual([
				{ kind: "plan_checkout", count: 1 },
			]);
			expect(await blockers()).toEqual([{ kind: "checkout", count: 1 }]);
			expect((await data(await send(`${path}/${r.id}/expire`, {}))).status).toBe("expired");
			expect(await blockers()).toEqual([]);
		} finally {
			configureErasureKeyring(null);
		}
	});

	it("blocks concurrent seat and renewal changes during Checkout, then enforces add-on coverage", async () => {
		const requested = { planKey: "migration-plan", version: 1, enabled: true };
		for (const path of ["renewal-changes", "seat-changes"])
			await data(await send(`/v1/admin/catalog/${path}`, requested, operator()));
		const seats = async () => data(await send(`${root}/seat-changes`));
		const renewals = async () => data(await send(`${root}/renewal-changes`));
		await allow(addon);
		expect(await seats()).toMatchObject([{ quantity: 7, blockedReason: null }]);
		expect(await renewals()).toMatchObject([{ action: "cancel", blockedReason: null }]);
		const q = await preview(addon);
		const checkout = await data(await buy(q.quoteId));
		expect(checkout.status).toBe("open");
		expect(await seats()).toMatchObject([{ quantity: 7, blockedReason: "pending_change" }]);
		expect(await renewals()).toMatchObject([{ blockedReason: "pending_change" }]);
		paidAddon();
		expect((await resume(checkout.id)).status).toBe("activated");
		expect(await seats()).toMatchObject([{ quantity: 7, blockedReason: null }]);
		expect(await renewals()).toMatchObject([{ blockedReason: "cancel_addons_first" }]);
		await data(
			await send(
				"/v1/admin/catalog/renewal-changes",
				{ ...requested, planKey: addon.key },
				operator(),
			),
		);
		expect(await renewals()).toContainEqual(
			expect.objectContaining({ planKey: addon.key, action: "cancel", blockedReason: null }),
		);
	});

	it("expires an unpaid session for a manager, isolates other domains and never replays a paid link", async () => {
		await allow();
		const q = await preview();
		expect((await buy(q.quoteId, "other")).status).toBe(409);
		expect((await send(`${base}/${q.quoteId}`)).status).toBe(404);
		const r = await data(await buy(q.quoteId));
		expect(await data(await send(`${base}/current`, undefined, actor("other")))).toMatchObject({
			id: r.id,
			canResume: false,
			url: null,
		});
		expect((await send(`${base}/${r.id}/resume`, {}, actor("other"))).status).toBe(403);
		expect((await send(`${root}/plan-checkouts/${r.id}`)).status).toBe(404);
		expect((await send(`${root}/plan-checkouts/${r.id}/resume`, {})).status).toBe(404);
		expect(await data(await send(`${root}/plan-checkouts/current`))).toBeNull();
		expect((await send(`/v1/billing-accounts/other/purchases/${r.id}`)).status).toBe(404);
		expect((await send(`${operatorPath}/${r.id}`)).status).toBe(403);
		expect((await data(await send(`${base}/${r.id}/expire`, {}, actor("other")))).status).toBe(
			"expired",
		);
		expect(await data(await buy(q.quoteId))).toMatchObject({ status: "expired", url: null });
		expect(await data(await send(`${base}/current`))).toBeNull();
		expect(await allocations()).toHaveLength(0);
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(1);
	});
	it("invalidates stale permissions, expired quotes and replacements before dispatch", async () => {
		await allow();
		const a = await preview();
		await allow(pack, false);
		await allow();
		expect((await buy(a.quoteId)).status).toBe(409);
		const b = await preview();
		await ctx.sql`UPDATE plan_checkouts SET expires_at=now() WHERE id=${b.quoteId}`;
		expect((await buy(b.quoteId)).status).toBe(409);
		const c = await preview();
		await republishPack();
		expect((await buy(c.quoteId)).status).toBe(409);
		expect(await data(await send(base))).toEqual([]);
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(0);
	});
	it("serializes two quotes on the same account, binds alternate retry keys and rejects changed requests", async () => {
		await allow();
		const a = await preview(),
			b = await preview();
		const results = await Promise.all([buy(a.quoteId), buy(b.quoteId, "buyer", "other-key")]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		const winner = results[0]?.status === 200 ? a : b,
			other = winner === a ? b : a;
		const r = await data(await buy(winner.quoteId, "buyer", "another-tab"));
		expect(r.id).toBe(winner.quoteId);
		expect((await buy(other.quoteId, "buyer", "another-tab")).status).toBe(409);
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(1);
		expect(await data(await send(base))).toEqual([]);
	});
	it("offers credits without a subscription and excludes add-ons when the base is ending", async () => {
		await allow();
		await allow(addon);
		await linkStripeCustomer(ctx.sql, "starter");
		const options = await data(await send("/v1/billing-accounts/starter/purchases"));
		expect(options).toMatchObject([pack]);
		await ctx.sql`UPDATE subscriptions SET cancel_at_period_end=true WHERE external_subscription_id='sub_migrate_stripe'`;
		expect(await data(await send(base))).toMatchObject([pack]);
		expect((await send(`${base}/preview`, addon)).status).toBe(409);
	});
	it("checks provider price and base state before dispatch and rechecks the base after payment", async () => {
		await allow(addon);
		const q = await preview(addon);
		baseSub.cancel_at_period_end = true;
		expect((await data(await buy(q.quoteId))).status).toBe("failed");
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(0);
		baseSub.cancel_at_period_end = false;
		const r = await data(await buy((await preview(addon)).quoteId, "buyer", "retry"));
		paidAddon();
		baseSub.cancel_at_period_end = true;
		expect((await resume(r.id)).status).toBe("requires_review");
		expect(
			await ctx.sql`SELECT id FROM subscriptions WHERE external_subscription_id='sub_extra'`,
		).toHaveLength(0);
	});
	it("fails closed on a mismatched Stripe price before connecting the customer to Checkout", async () => {
		await allow();
		const q = await preview();
		Object.assign(fixture.stripe.client, {
			prices: { retrieve: async () => ({ ...creditPrice, unit_amount: 500 }) },
		});
		expect((await data(await buy(q.quoteId))).status).toBe("failed");
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(0);
	});
	it("requires a matching paid add-on invoice after a new publication", async () => {
		await allow(addon);
		const r = await data(await buy((await preview(addon)).quoteId));
		paidAddon();
		const invoice = paidSub.latest_invoice as Record<string, unknown>;
		invoice.status = "open";
		expect((await resume(r.id)).status).toBe("processing");
		expect(
			await ctx.sql`SELECT id FROM subscriptions WHERE external_subscription_id='sub_extra'`,
		).toHaveLength(0);
		invoice.status = "paid";
		await ctx.sql`UPDATE plans SET active=false WHERE key='reports'`;
		expect((await resume(r.id)).status).toBe("activated");
	});
	it("excludes a gift product bound to a credit pack even when the pack has a positive quantity", async () => {
		await allow();
		const q = await preview();
		await ctx.sql`UPDATE products SET credit_amount=0 WHERE id IN
			(SELECT product_id FROM store_products WHERE external_price_id='price_credits_10')`;
		expect(await data(await send(base))).toEqual([]);
		expect(await data(await send(admin, undefined, operator()))).toEqual([
			{ ...addon, enabled: false },
		]);
		expect((await send(`${base}/preview`, pack)).status).toBe(409);
		expect((await buy(q.quoteId)).status).toBe(409);
		expect(fixture.stripe.checkoutSessionParams).toHaveLength(0);
	});
	it("does not allocate credits when a paid checkout points to a product that lost its credit backing", async () => {
		await allow();
		const q = await preview();
		await buy(q.quoteId);
		await ctx.sql`UPDATE products SET credit_amount=0 WHERE id IN
			(SELECT product_id FROM store_products WHERE external_price_id='price_credits_10')`;
		paidPack();
		expect((await resume(q.quoteId)).status).toBe("requires_review");
		expect(await allocations()).toHaveLength(0);
	});
	it("releases an unfulfilled checkout after a confirmed full refund even with a line mismatch", async () => {
		await allow();
		const q = await preview();
		await buy(q.quoteId);
		paidPack();
		session.line_items = { has_more: false, data: [{ price: creditPrice, quantity: 2 }] };
		expect((await resume(q.quoteId)).status).toBe("requires_review");
		const payment = session.payment_intent as { latest_charge: Record<string, unknown> };
		Object.assign(payment.latest_charge, { refunded: true, amount_refunded: 499 });
		const result = await data(await send(`${operatorPath}/${q.quoteId}/reconcile`, {}, operator()));
		expect(result.status).toBe("failed");
		expect(
			(await data(await send(`${operatorPath}/${q.quoteId}`, undefined, operator()))).reason,
		).toBe("payment_refunded");
		expect(await data(await send(`${base}/current`))).toBeNull();
		expect(await allocations()).toHaveLength(0);
		expect(await ctx.sql`SELECT id FROM purchases WHERE transaction_id='pi_once'`).toHaveLength(0);
		expect(await data(await send(base))).toMatchObject([pack]);
	});
	it("does not credit a refunded or disputed charge even if the PaymentIntent succeeded", async () => {
		await allow();
		const q = await preview();
		await buy(q.quoteId);
		paidPack();
		const payment = session.payment_intent as { latest_charge: Record<string, unknown> };
		payment.latest_charge.amount_refunded = 200;
		expect((await resume(q.quoteId)).status).toBe("requires_review");
		const path = `${operatorPath}/${q.quoteId}`;
		const inspect = async () => data(await send(path, undefined, operator()));
		const reconcile = async () => data(await send(`${path}/reconcile`, {}, operator()));
		expect((await inspect()).reason).toBe("payment_partially_refunded");
		Object.assign(payment.latest_charge, { disputed: true, amount_refunded: 0 });
		expect((await reconcile()).status).toBe("requires_review");
		expect((await inspect()).reason).toBe("payment_disputed");
		Object.assign(payment.latest_charge, { disputed: false, refunded: true, amount_refunded: 499 });
		expect((await reconcile()).status).toBe("failed");
		expect(await allocations()).toHaveLength(0);
	});
	it("skips a late fulfillment task if Stripe already refunded the charge", async () => {
		await allow();
		const q = await preview();
		await buy(q.quoteId);
		paidPack();
		const payment = session.payment_intent as { latest_charge: Record<string, unknown> };
		Object.assign(payment.latest_charge, { refunded: true, amount_refunded: 499 });
		const stripe = fixture.projectProviderServices.acme?.stripeBillingService;
		if (!stripe) throw new Error("Missing Stripe fixture");
		await stripe.handleVerifiedAppEvent(
			stripeEvent(
				"refund.created",
				stripeRefundObject({
					charge: "ch_once",
					payment_intent: "pi_once",
					created: now + 15,
					metadata: { billingAccountId: account, productKey: "echo_credits_10" },
				}),
				"evt_early_refund",
			),
		);
		await task(q.quoteId);
		expect((await data(await send(`${base}/${q.quoteId}`))).status).toBe("failed");
		expect((await data(await buy(q.quoteId))).status).toBe("failed");
		expect(await allocations()).toHaveLength(0);
	});

	it("quarantines mismatched paid evidence, audits reconciliation and credits only after a fresh verified read", async () => {
		await allow();
		await ctx.sql`INSERT INTO webhook_endpoints(project_id,url,event_types,secret_envelope,created_by,idempotency_key,request_hash)
            SELECT id,'https://example.test/hooks',ARRAY['purchase.requires_review'],'{}','admin','alert',repeat('c',64) FROM projects WHERE key='acme'`;
		const q = await preview();
		await buy(q.quoteId);
		paidPack();
		session.line_items = { has_more: false, data: [{ price: creditPrice, quantity: 2 }] };
		expect((await resume(q.quoteId)).status).toBe("requires_review");
		expect((await resume(q.quoteId)).status).toBe("requires_review");
		const inspection = await data(
			await send(`${operatorPath}/${q.quoteId}`, undefined, operator()),
		);
		expect(inspection).toMatchObject({
			status: "requires_review",
			url: null,
			reason: "payment_mismatch",
			sessionId: session.id,
		});
		expect(
			await ctx.sql`SELECT id FROM domain_events WHERE type='purchase.requires_review'`,
		).toHaveLength(1);
		expect(await allocations()).toHaveLength(0);
		paidPack();
		expect(
			(await data(await send(`${operatorPath}/${q.quoteId}/reconcile`, {}, operator()))).status,
		).toBe("activated");
		expect(await allocations()).toHaveLength(1);
		expect(
			await ctx.sql`SELECT id FROM plan_checkouts WHERE jsonb_array_length(reviews)=1 AND payment_intent_id='pi_once'`,
		).toHaveLength(1);
	});
	it("ignores an unverified payment notification, supports delayed payment, deduplicates replays and reverses a full refund", async () => {
		await allow();
		const r = await data(await buy((await preview()).quoteId));
		const service = fixture.projectProviderServices.acme?.stripeBillingService;
		if (!service) throw Error("stripe fixture missing");
		paidPack();
		const metadata = fixture.stripe.checkoutSessionParams[0]?.metadata;
		const event = stripeEvent("checkout.session.completed", { ...session, metadata }, "evt_pack");
		session.payment_status = "unpaid";
		await service.handleVerifiedAppEvent(event);
		expect(await allocations()).toHaveLength(0);
		expect((await data(await send(`${base}/current`))).status).toBe("processing");
		expect(await task(r.id)).toMatchObject({ status: "deferred" });
		session.payment_status = "paid";
		await service.handleVerifiedAppEvent(
			stripeEvent(
				"checkout.session.async_payment_succeeded",
				{ ...session, metadata },
				"evt_verified",
			),
		);
		expect(await allocations()).toHaveLength(1);
		await republishPack();
		await service.handleVerifiedAppEvent(event);
		await service.handleVerifiedAppEvent(
			stripeEvent(
				"checkout.session.completed",
				{ ...session, metadata: { ...metadata, quotumPlanCheckoutId: undefined } },
				"evt_no_marker",
			),
		);
		expect([...(await allocations())]).toEqual([{ quantity: "10", expires: true }]);
		await service.handleVerifiedAppEvent(
			stripeEvent(
				"refund.created",
				stripeRefundObject({
					charge: "ch_once",
					payment_intent: "pi_once",
					created: now + 15,
					metadata: { billingAccountId: account, productKey: "echo_credits_10" },
				}),
				"evt_refund_pack",
			),
		);
		expect(
			await ctx.sql`SELECT id FROM purchases WHERE transaction_id='pi_once' AND status='refunded'`,
		).toHaveLength(1);
		expect(
			await ctx.sql`SELECT id FROM balance_allocations WHERE source_kind='topup' AND reversed_quantity=quantity`,
		).toHaveLength(1);
	});
});
