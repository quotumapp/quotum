import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type Stripe from "stripe";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import {
	linkStripeCustomer,
	seedActiveAddOnSubscription,
	seedPhase3CatalogMigration,
	seedPhase3ControlCatalog,
} from "./helpers/phase3-fixtures";
import { runStoreEventReplayWorkerOnce } from "./helpers/worker-fixture";

const localDescribe = describeLocalPostgres(describe, describe.skip);
localDescribe("self-service renewal changes", () => {
	const account = "migration-stripe",
		planKey = "migration-plan",
		external = "sub_migrate_stripe";
	const base = `/v1/billing-accounts/${account}/renewal-changes`;
	const admin = "/v1/admin/catalog/renewal-changes";
	const review = base.replace("/v1/", "/v1/admin/");
	const renewal = Math.floor(Date.now() / 1000) + 86400 * 10;
	let ctx: LocalPostgresContext, fixture: ReturnType<typeof createIntegrationApp>;
	let live: Record<string, unknown>, id: string, writes: Stripe.SubscriptionUpdateParams[];
	function send(path: string, body?: object, actor = "buyer", key = "first", operator = false) {
		return testRequest(fixture.app, path, {
			method: body ? "POST" : "GET",
			headers: {
				...fixture.authHeaders(),
				...(actor ? { "x-billing-actor": actor } : {}),
				...(key ? { "idempotency-key": key } : {}),
				...(operator ? { "x-billing-operator-key": "billing-integration-operator-key" } : {}),
				...(body ? { "content-type": "application/json" } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
		});
	}
	async function ok(r: Promise<Response>) {
		const payload = await (await r).json();
		expect(payload).toMatchObject({ success: true });
		expect(JSON.stringify(payload.data)).not.toMatch(
			/cus_|sub_migrate|price_migrate|si_migrate|customerId/,
		);
		return payload.data;
	}
	const options = () => ok(send(base));
	const enable = (enabled = true, version = 1) =>
		ok(send(admin, { planKey, version, enabled }, "publisher", "", true));
	const preview = (action = "cancel", subscriptionId = id) =>
		send(`${base}/preview`, { subscriptionId, action });
	const confirm = (quoteId: string, key = "first", actor = "buyer") =>
		send(base, { quoteId }, actor, key);
	const read = (changeId: string) => ok(send(`${base}/${changeId}`));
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
		const [row] =
			await ctx.sql`UPDATE subscriptions SET current_period_end=to_timestamp(${renewal}) WHERE external_subscription_id=${external} RETURNING id`;
		id = String(row.id);
		fixture = createIntegrationApp(ctx);
		writes = [];
		live = {
			id: external,
			customer: "cus_migration-stripe",
			currency: "usd",
			status: "active",
			created: renewal - 2592000,
			cancel_at_period_end: false,
			metadata: { billingAccountId: account },
			items: {
				data: ["base", "seats"].map((k) => ({
					id: `si_migrate_${k}`,
					quantity: k === "base" ? 1 : 7,
					current_period_end: renewal,
					current_period_start: renewal - 2592000,
					price: {
						id: `price_migrate_v1_${k}`,
						product: `prod_migrate_v1_${k}`,
						currency: "usd",
						unit_amount: k === "base" ? 1000 : 100,
					},
				})),
			},
		};
		Object.assign(fixture.stripe.client, {
			retrieveSubscription: async () => live,
			listCustomerSubscriptions: async () => [live],
			updateSubscription: async (target: string, p: Stripe.SubscriptionUpdateParams) => {
				if (target !== external) throw new Error("wrong target");
				writes.push(p);
				Object.assign(live, p);
				throw new Error("response lost");
			},
		});
	});
	it("requires independent permission on the subscribed version, actor, account and fresh consent", async () => {
		expect(await options()).toEqual([]);
		expect((await send(base, undefined, "")).status).toBe(400);
		expect((await preview()).status).toBe(409);
		expect((await send(admin)).status).toBe(403);
		expect(await ok(send(admin, undefined, "publisher", "", true))).toContainEqual({
			planKey,
			version: 1,
			kind: "base",
			enabled: false,
			sourceOnly: true,
		});
		await enable();
		const q = await ok(preview());
		expect(q).toMatchObject({
			status: "quoted",
			action: "cancel",
			periodEnd: new Date(renewal * 1000).toISOString(),
			accessEndsAt: new Date(renewal * 1000).toISOString(),
			keepsGrantedAllocations: true,
		});
		expect((await confirm(q.id, "first", "other")).status).toBe(403);
		expect((await send(base.replace(account, "migration-apple"), { quoteId: q.id })).status).toBe(
			404,
		);
		expect((await confirm(q.id, "")).status).toBe(400);
		await enable(false);
		await enable();
		expect((await confirm(q.id)).status).toBe(409);
		expect(writes).toHaveLength(0);
	});
	it("verifies a lost response once, keeps access, then resumes renewal before expiration", async () => {
		await enable();
		const q = await ok(preview());
		const stale = await ok(preview());
		const receipt = await ok(confirm(q.id));
		expect(receipt.status).toBe("applied");
		expect(await ok(confirm(q.id))).toEqual(receipt);
		expect((await confirm(q.id, "other")).status).toBe(409);
		expect(await read(q.id)).toEqual(receipt);
		expect(await ok(send(`${base}/current`))).toBeNull();
		expect(await options()).toMatchObject([{ action: "resume", blockedReason: null }]);
		expect(
			(await ctx.sql`SELECT cancel_at_period_end,status FROM subscriptions WHERE id=${id}`)[0],
		).toMatchObject({ cancel_at_period_end: true, status: "active" });
		const resume = await ok(preview("resume"));
		expect(await ok(confirm(resume.id, "resume"))).toMatchObject({
			status: "applied",
			accessEndsAt: null,
		});
		expect(writes).toEqual([{ cancel_at_period_end: true }, { cancel_at_period_end: false }]);
		expect(await options()).toMatchObject([{ action: "cancel" }]);
		expect((await confirm(stale.id, "stale")).status).toBe(409);
		// Identical provider payload, same billing period, distinct confirmed decision.
		expect((await ok(confirm((await ok(preview())).id, "second-cancel"))).status).toBe("applied");
		expect(await options()).toMatchObject([{ action: "resume" }]);
	});
	it("rejects provider drift and an expired preview", async () => {
		await enable();
		const q = await ok(preview());
		live.pending_update = {};
		expect((await confirm(q.id)).status).toBe(409);
		live.pending_update = null;
		await ctx.sql`UPDATE renewal_changes SET expires_at=now() WHERE id=${q.id}`;
		expect((await confirm(q.id)).status).toBe(409);
		live.customer = "wrong";
		expect((await preview()).status).toBe(409);
		expect(writes).toHaveLength(0);
	});
	it("keeps an unresolved attempt across re-login and disabling, then recovers in the replay worker", async () => {
		await enable();
		const q = await ok(preview());
		Object.assign(fixture.stripe.client, {
			updateSubscription: async () => {
				throw new Error("lost");
			},
		});
		expect((await ok(confirm(q.id))).status).toBe("processing");
		expect((await ok(send(`${base}/current`))).id).toBe(q.id);
		expect((await preview()).status).toBe(409);
		await enable(false);
		live.cancel_at_period_end = true;
		await ctx.sql`UPDATE store_events SET next_attempt_at=now() WHERE transaction_id=${q.id}`;
		await runStoreEventReplayWorkerOnce({
			env: ctx.env,
			repository: ctx.repository,
			providers: {
				stripe: fixture.projectProviderServices.acme?.stripeBillingService ?? null,
				apple: null,
				google: null,
			},
		});
		expect((await read(q.id)).status).toBe("applied");
	});
	it("escalates an unverified update and allows an audited operator check only", async () => {
		await enable();
		const q = await ok(preview());
		Object.assign(fixture.stripe.client, {
			updateSubscription: async () => {
				throw new Error("lost");
			},
		});
		await ok(confirm(q.id));
		await ctx.sql`UPDATE renewal_changes SET updated_at=now()-interval '4 minutes' WHERE id=${q.id}`;
		expect((await ok(confirm(q.id))).status).toBe("requires_review");
		expect((await send(`${review}/${q.id}`)).status).toBe(403);
		expect((await send(`${review}/${q.id}`, undefined, "ops", "", true)).status).toBe(200);
		expect(await ok(send(`${review}/${q.id}/reconcile`, {}, "ops", "", true))).toMatchObject({
			status: "failed",
		});
		expect(
			(await ctx.sql`SELECT reviews FROM renewal_changes WHERE id=${q.id}`)[0].reviews,
		).toMatchObject([{ actor: "ops" }]);
	});
	it("only closes an obsolete review after the current provider and projected lifecycle agree", async () => {
		await enable();
		const q = await ok(preview());
		Object.assign(fixture.stripe.client, {
			updateSubscription: async () => {
				throw new Error("lost");
			},
		});
		await ok(confirm(q.id));
		await ctx.sql`UPDATE renewal_changes SET terms=jsonb_set(terms,'{periodEnd}',to_jsonb(now()-interval '1 day')) WHERE id=${q.id}`;
		const reconcile = () => ok(send(`${review}/${q.id}/reconcile`, {}, "ops", "", true));
		expect((await reconcile()).status).toBe("requires_review");
		live.status = "canceled";
		expect((await reconcile()).status).toBe("requires_review");
		live.status = "active";
		expect((await reconcile()).status).toBe("failed");
		expect(await ok(send(`${base}/current`))).toBeNull();
	});
	it("requires independently verified add-on end dates and rechecks them at confirmation", async () => {
		await enable();
		const old = await ok(preview());
		await seedActiveAddOnSubscription(ctx.sql, external, "sub_addon");
		expect((await confirm(old.id)).status).toBe(409);
		expect(await options()).toMatchObject([{ blockedReason: "cancel_addons_first" }]);
		await ctx.sql`UPDATE subscriptions SET cancel_at_period_end=true,current_period_end=to_timestamp(${renewal + 1}) WHERE external_subscription_id='sub_addon'`;
		expect(await options()).toMatchObject([{ blockedReason: "addon_ends_later" }]);
		await ctx.sql`UPDATE subscriptions SET current_period_end=to_timestamp(${renewal}) WHERE external_subscription_id='sub_addon'`;
		expect((await preview()).status).toBe(409);
		const addon = { ...live, id: "sub_addon", cancel_at_period_end: true };
		Object.assign(fixture.stripe.client, { listCustomerSubscriptions: async () => [live, addon] });
		const q = await ok(preview());
		addon.cancel_at_period_end = false;
		expect((await confirm(q.id)).status).toBe(409);
		expect(writes).toHaveLength(0);
		addon.cancel_at_period_end = true;
		expect((await ok(confirm(q.id))).status).toBe("applied");
		expect(writes).toEqual([{ cancel_at_period_end: true }]);
	});
	it("replays a concurrent copy even if the first request has already changed Stripe", async () => {
		await enable();
		const q = await ok(preview());
		const readStarted = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		let delayed = true;
		Object.assign(fixture.stripe.client, {
			retrieveSubscription: async () => {
				if (delayed) {
					delayed = false;
					readStarted.resolve();
					await proceed.promise;
				}
				return live;
			},
		});
		const replay = ok(confirm(q.id));
		await readStarted.promise;
		const first = await ok(confirm(q.id));
		proceed.resolve();
		expect(await replay).toEqual(first);
		expect(writes).toHaveLength(1);
	});
	it("refuses unsettled schedules, changed periods and unknown provider subscriptions", async () => {
		await enable();
		await ctx.sql`UPDATE subscriptions SET provider_schedule_id='sched_123' WHERE id=${id}`;
		expect(await options()).toMatchObject([{ blockedReason: "pending_change" }]);
		await ctx.sql`UPDATE subscriptions SET provider_schedule_id=NULL WHERE id=${id}`;
		const q = await ok(preview());
		await ctx.sql`UPDATE subscriptions SET current_period_end=to_timestamp(${renewal - 1}) WHERE id=${id}`;
		expect((await confirm(q.id)).status).toBe(409);
		await ctx.sql`UPDATE subscriptions SET current_period_end=to_timestamp(${renewal}) WHERE id=${id}`;
		Object.assign(fixture.stripe.client, {
			listCustomerSubscriptions: async () => [live, { ...live, id: "sub_missing" }],
		});
		expect((await confirm(q.id)).status).toBe(409);
		expect(writes).toHaveLength(0);
	});
	it("rejects overlapping confirmation of competing quotes", async () => {
		await enable();
		const a = await ok(preview()),
			b = await ok(preview());
		const results = await Promise.all([confirm(a.id), confirm(b.id, "two")]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(writes).toHaveLength(1);
	});
});
