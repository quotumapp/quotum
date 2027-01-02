import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import { stripeEvent } from "./helpers/fake-provider-clients";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import {
	linkStripeCustomer,
	seedPhase3CatalogMigration,
	seedPhase3ControlCatalog,
} from "./helpers/phase3-fixtures";
import { integrationProjectReadOnlyCredential } from "./helpers/platform-fixture";

import { runStoreEventReplayWorkerOnce } from "./helpers/worker-fixture";

const localDescribe = describeLocalPostgres(describe, describe.skip);
let ctx: LocalPostgresContext, f: ReturnType<typeof createIntegrationApp>;
const account = "migration-stripe",
	customer = "cus_" + account;
const root = "/v1/billing-accounts/" + account,
	methods = root + "/payment-methods";
const admin = "/v1/admin/catalog/customer-billing";
const auth = (who = "alice", key = "save") => ({
	...f.authHeaders(),
	"x-billing-actor": who,
	"idempotency-key": key,
});
const operator = () => ({
	...auth(),
	"x-billing-operator-key": "billing-integration-operator-key",
});
const send = (path: string, body?: object, headers: HeadersInit = auth()) =>
	testRequest(f.app, path, {
		method: body ? "POST" : "GET",
		headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
		body: body ? JSON.stringify(body) : undefined,
	});
async function ok(response: Response) {
	const json = await response.json();
	expect(json).toMatchObject({ success: true });
	return json.data;
}
const allow = async (enabled = true) =>
	ok(await send(admin, { action: "payment_methods", enabled }, operator()));
const preview = async (who = "alice") =>
	ok(await send(methods + "/preview", { currency: "usd" }, auth(who)));
const save = (reviewFingerprint: string, who = "alice", key = "save") =>
	send(methods, { currency: "usd", reviewFingerprint }, auth(who, key));
const start = async () => ok(await save((await preview()).reviewFingerprint));
const setupRow = async () => (await ctx.sql`SELECT * FROM payment_setup_sessions`)[0];
let card: string | null;
function setupClient() {
	Object.assign(f.stripe.client, {
		async retrieveBillingCustomer(id: string) {
			return {
				id,
				livemode: true,
				invoice_settings: {
					default_payment_method: card
						? {
								id: card,
								type: "card",
								customer: id,
								card: { brand: "visa", last4: "4242", exp_month: 3, exp_year: 2031 },
							}
						: null,
				},
			};
		},
		async listCustomerSubscriptions() {
			return [
				{
					id: "sub_migrate_stripe",
					livemode: true,
					customer,
					status: "active",
					default_payment_method: "pm_special",
				},
			];
		},
	});
}
localDescribe("customer payment method management", () => {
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
		f = createIntegrationApp(ctx);
		card = "pm_old";
		setupClient();
	});
	it("starts disabled, requires an authorized publisher and a buyer on every read", async () => {
		expect((await send(admin)).status).toBe(403);
		expect(await ok(await send(admin, undefined, operator()))).toContainEqual({
			action: "payment_methods",
			enabled: false,
		});
		expect((await send(methods)).status).toBe(403);
		await allow();
		expect((await send(methods, undefined, f.authHeaders())).status).toBe(400);
		expect(
			(
				await send(methods, undefined, {
					...auth(),
					authorization: "Bearer " + integrationProjectReadOnlyCredential("acme"),
				})
			).status,
		).toBe(403);
		const status = await ok(await send(methods));
		expect(status.card).toEqual({ brand: "visa", last4: "4242", expMonth: 3, expYear: 2031 });
		expect(status.overrides).toEqual([
			{ subscriptionId: expect.any(String), planKey: "migration-plan" },
		]);
		expect(JSON.stringify(status)).not.toMatch(/pm_|sub_migrate|cus_|checkout/);
		expect(
			(await send(methods + "/preview", { currency: "usd", plan: { planKey: "free" } })).status,
		).toBe(400);
	});
	it("binds consent to the actor, account default and permission revision", async () => {
		await allow();
		const { reviewFingerprint } = await preview();
		expect((await save(reviewFingerprint, "bob")).status).toBe(409);
		card = null;
		expect((await save(reviewFingerprint)).status).toBe(409);
		card = "pm_old";
		await allow(false);
		await allow();
		expect((await save(reviewFingerprint)).status).toBe(409);
		expect(f.stripe.checkoutSessionParams).toHaveLength(0);
	});
	it("returns one setup for a lost confirmation and never shares a link with another manager", async () => {
		await allow();
		const { reviewFingerprint } = await preview();
		const receipt = await ok(await save(reviewFingerprint));
		expect({ ...receipt }).toMatchObject({
			id: expect.any(String),
			status: "awaiting_customer",
			canResume: true,
			url: expect.stringContaining("https://checkout.stripe.test/"),
		});
		expect(await ok(await save(reviewFingerprint))).toEqual(receipt);
		expect(f.stripe.checkoutSessionParams).toHaveLength(1);
		const path = methods + "/" + receipt.id;
		expect((await ok(await send(path))).url).toBeNull();
		expect(await ok(await send(methods + "/current"))).toMatchObject({ id: receipt.id, url: null });
		expect(await ok(await send(methods + "/current", undefined, auth("bob")))).toBeNull();
		expect((await send(path, undefined, auth("bob"))).status).toBe(404);
		expect((await send(path + "/resume", {}, auth("bob"))).status).toBe(404);
		expect((await ok(await send(path + "/resume", {}))).url).toBe(receipt.url);
		expect((await ok(await send(root + "/payment-setup-sessions/" + receipt.id))).url).toBeNull();
		await allow(false);
		expect((await send(path + "/resume", {})).status).toBe(403);
		expect((await save(reviewFingerprint)).status).toBe(403);
	});
	it("serializes competing managers and refuses reuse with changed inputs", async () => {
		await allow();
		const a = await preview(),
			b = await preview("bob");
		const responses = await Promise.all([
			save(a.reviewFingerprint),
			save(b.reviewFingerprint, "bob", "another"),
		]);
		expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(f.stripe.checkoutSessionParams).toHaveLength(1);
		const owner = (await setupRow()).buyer_actor;
		const first = owner === "alice" ? a : b;
		expect(
			(
				await send(
					methods,
					{ currency: "eur", reviewFingerprint: first.reviewFingerprint },
					auth(owner, owner === "alice" ? "save" : "another"),
				)
			).status,
		).toBe(409);
	});
	async function deliverSetup(mismatch: "intent" | "customer" | "session" | null) {
		await allow();
		card = null;
		const receipt = await start();
		const row = await setupRow(),
			session = row.external_session_id;
		f.stripe.completeSetupSession(session);
		const evt = stripeEvent(
			"checkout.session.completed",
			{
				id: mismatch === "session" ? "cs_other" : session,
				mode: "setup",
				customer,
				setup_intent: "seti_" + session,
				metadata: { quotumPaymentSetupId: receipt.id },
			},
			"evt_buyer_card",
		);
		if (mismatch === "intent" || mismatch === "customer") {
			const intent = await f.stripe.client.retrieveSetupIntent("seti_" + session);
			Object.assign(f.stripe.client, {
				async retrieveSetupIntent() {
					return mismatch === "intent"
						? { ...intent, metadata: {} }
						: { ...intent, payment_method: { ...intent.payment_method, customer: "cus_other" } };
				},
			});
		}
		f.stripe.setWebhookEvent(evt);
		await allow(false);
		const res = await testRequest(f.app, "/v1/projects/acme/webhooks/stripe", {
			method: "POST",
			headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=test" },
			body: JSON.stringify(evt),
		});
		expect(res.status).toBe(200);
		expect(f.stripe.defaultPaymentMethodWrites).toHaveLength(0);
		await runStoreEventReplayWorkerOnce({
			env: ctx.env,
			repository: ctx.repository,
			providers: {
				apple: null,
				google: null,
				stripe: f.projectProviderServices.acme?.stripeBillingService ?? null,
			},
		});
		return receipt;
	}
	for (const mismatch of ["intent", "customer", "session"] as const) {
		it("rejects completion with a different Stripe " + mismatch, async () => {
			await deliverSetup(mismatch);
			expect(f.stripe.defaultPaymentMethodWrites).toHaveLength(0);
			expect((await setupRow()).status).not.toBe("completed");
		});
	}
	it("requires provider verification before exposing a saved card, even after disabling", async () => {
		const receipt = await deliverSetup(null);
		expect(f.stripe.defaultPaymentMethodWrites).toHaveLength(1);
		await allow();
		expect(await ok(await send(methods + "/" + receipt.id))).toMatchObject({
			status: "completed",
			canResume: false,
			url: null,
			card: { last4: "4242" },
		});
		expect(await ok(await send(methods + "/current"))).toBeNull();
	});

	it("refuses cross-account reads, unsafe links, stale or rotated connections", async () => {
		await allow();
		expect((await send(methods.replace(account, "no-such-account"))).status).toBe(404);
		const receipt = await start();
		const get = methods + "/" + receipt.id,
			resume = get + "/resume";
		const hidden = await send(get);
		expect(hidden.headers.get("cache-control")).toContain("no-store");
		expect((await send(get.replace(account, "no-such-account"))).status).toBe(404);
		const unsafe = "http://stripe.test/token";
		await ctx.sql`UPDATE payment_setup_sessions SET session_url=${unsafe}`;
		const refused = await send(resume, {});
		expect(refused.status).toBe(503);
		expect(await refused.text()).not.toContain(unsafe);
		await ctx.sql`UPDATE payment_setup_sessions SET expires_at=now()-interval '1 minute',session_url='https://checkout.stripe.test/expired'`;
		expect(await ok(await send(resume, {}))).toMatchObject({ url: null, canResume: false });
		await ctx.sql`UPDATE provider_customers SET provider_account_id='acct_changed' WHERE external_customer_id=${customer}`;
		expect((await send(resume, {})).status).toBe(409);
		await ctx.sql`DELETE FROM provider_customers WHERE external_customer_id=${customer}`;
		expect((await send(resume, {})).status).toBe(404);
		expect(await ok(await send(methods + "/current"))).toBeNull();
	});
	it("handles an account with no attached customer and preserves the Stripe setup terms", async () => {
		await allow();
		await ctx.sql`DELETE FROM provider_customers WHERE external_customer_id=${customer}`;
		expect(await ok(await send(methods))).toEqual({
			card: null,
			hasDefault: false,
			overrides: [],
			overrideCount: 0,
		});
		const review = await preview();
		expect(
			(
				await send(
					methods,
					{ currency: "usd", reviewFingerprint: review.reviewFingerprint },
					{ ...f.authHeaders(), "x-billing-actor": "alice" },
				)
			).status,
		).toBe(400);
		const saved = await ok(await save(review.reviewFingerprint));
		expect((await ok(await save(review.reviewFingerprint))).id).toBe(saved.id);
		expect(f.stripe.checkoutSessionParams).toHaveLength(1);
		expect(f.stripe.checkoutSessionParams[0]).toMatchObject({
			mode: "setup",
			allowed_payment_method_types: ["card"],
			currency: "usd",
		});
		expect((await setupRow()).plan_key).toBeNull();
		expect(f.stripe.defaultPaymentMethodWrites).toHaveLength(0);
	});
	it("checks provider customer, mode, payment method owner and subscription owner before revealing metadata", async () => {
		await allow();
		const valid = {
			id: customer,
			livemode: true,
			invoice_settings: { default_payment_method: null },
		};
		for (const invalid of [
			{ ...valid, id: "different" },
			{ ...valid, livemode: false },
			{ ...valid, deleted: true },
			{
				...valid,
				invoice_settings: {
					default_payment_method: { id: "pm_1", type: "card", customer: "cus_other" },
				},
			},
			{
				...valid,
				invoice_settings: { default_payment_method: { id: "pm_1", type: "card", customer } },
			},
		]) {
			Object.assign(f.stripe.client, {
				async retrieveBillingCustomer() {
					return invalid;
				},
			});
			expect((await send(methods)).status).toBe(503);
		}
		Object.assign(f.stripe.client, {
			async retrieveBillingCustomer() {
				return { ...valid, default_source: "legacy" };
			},
			async listCustomerSubscriptions() {
				return [{ id: "sub_other", status: "active", customer: "cus_other", livemode: true }];
			},
		});
		expect((await send(methods)).status).toBe(503);
		Object.assign(f.stripe.client, {
			async listCustomerSubscriptions() {
				return ["active", "canceled", "incomplete_expired"].map((status) => ({
					id: "sub_" + status,
					status,
					default_source: "card",
					customer,
					livemode: true,
				}));
			},
		});
		expect(await ok(await send(methods))).toEqual({
			card: null,
			hasDefault: true,
			overrides: [],
			overrideCount: 1,
		});
	});
	it("stops issuing links if publication is revoked during provider I/O", async () => {
		await allow();
		Object.assign(f.stripe.client, {
			async listCustomerSubscriptions() {
				await allow(false);
				return [];
			},
		});
		expect((await send(methods + "/preview", { currency: "usd" })).status).toBe(403);
		expect(f.stripe.checkoutSessionParams).toHaveLength(0);
	});
});
