import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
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

const account = "future-account";
let context: LocalPostgresContext;

type Fixture = ReturnType<typeof createIntegrationApp>;

describeLocalPostgres(describe, describe.skip)("reviewed subscription schedules", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
		await seedPhase3ControlCatalog(context.sql);
		await seedPhase3CatalogMigration(context.sql);
		await context.sql`
			INSERT INTO provider_plan_bindings (
				project_id, plan_version_id, store_product_id, provider, channel, status
			)
			SELECT price.project_id, price.plan_version_id, binding.store_product_id,
				'stripe', 'web', 'published'
			FROM price_components price
			JOIN provider_price_bindings binding
				ON binding.project_id = price.project_id AND binding.price_component_id = price.id
			WHERE price.key = 'base'
		`;
		// A seat price with no configured maximum is what the integer bound has to cover.
		await context.sql`UPDATE price_components SET maximum_quantity = NULL WHERE key = 'seats'`;
	});
	afterAll(async () => {
		await context.sql.close();
	});

	function fixture(): Fixture {
		return createIntegrationApp({ env: context.env, repository: context.repository });
	}

	function post(
		{ app, authHeaders }: Fixture,
		path: string,
		body: unknown,
		headers: Record<string, string> = {},
	) {
		return testRequest(app, path, {
			method: "POST",
			headers: {
				...(authHeaders("acme") as Record<string, string>),
				"content-type": "application/json",
				...headers,
			},
			body: JSON.stringify(body),
		});
	}

	const previewPath = (account: string) =>
		`/v1/billing-accounts/${account}/commercial-actions/preview`;
	const executePath = (account: string) => `/v1/billing-accounts/${account}/commercial-actions`;
	const intent = {
		kind: "subscription_schedule",
		change: {
			action: "set",
			phases: [
				{
					startsAt: "2036-01-31T10:00:00Z",
					planKey: "migration-plan",
					quantities: { licensed_seats: 7 },
				},
				{
					startsAt: { afterPeriods: 1 },
					planKey: "migration-plan",
					quantities: { licensed_seats: 10 },
				},
			],
		},
	};
	function client() {
		const app = fixture();
		const created = new Map<string, Record<string, unknown>>();
		function selected(id: string) {
			const state = created.get(id);
			if (!state) throw Error("Unknown schedule");
			return state;
		}
		const writes: string[] = [];
		const stripe = Object.assign(app.stripe.client, {
			prices: {
				retrieve: async (id: string) => ({
					id,
					product: id.replace("price_", "prod_"),
					active: true,
					currency: "usd",
					recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
					unit_amount: id.endsWith("seats")
						? id.includes("v2")
							? 150
							: 100
						: id.includes("v2")
							? 1500
							: 1000,
				}),
			},
			schedules: {
				async create(params: Record<string, unknown>) {
					writes.push("create");
					const id = `sub_sched_${created.size + 1}`;
					const schedule = { ...params, id, status: "not_started", subscription: null };
					created.set(id, schedule);
					return schedule;
				},
				async update(id: string, params: Record<string, unknown>) {
					writes.push("update");
					return Object.assign(selected(id), params);
				},
				async retrieve(id: string) {
					return selected(id);
				},
				async release(id: string) {
					writes.push("release");
					return Object.assign(selected(id), { status: "released" });
				},
			},
		});
		async function get(path: string, a = account) {
			return testRequest(app.app, `/v1/billing-accounts/${a}/${path}`, {
				headers: app.authHeaders("acme"),
			});
		}
		async function preview(change: unknown = intent) {
			const res = await post(app, previewPath(account), { intent: change });
			const body = await res.json();
			expect(res.status, JSON.stringify(body)).toBe(200);
			return body.data;
		}
		async function execute(previewToken: string, key = "schedule") {
			const res = await post(
				app,
				executePath(account),
				{ previewToken },
				{ "idempotency-key": key },
			);
			const body = await res.json();
			expect(res.status, JSON.stringify(body)).toBe(200);
			return body.data;
		}
		async function run() {
			const [job] = await context.repository.schedules.claim(10);
			if (!job) throw Error("Missing job");
			await app.projectProviderServices.acme?.stripeBillingService?.processSchedule?.(job);
		}
		return { app, writes, get, preview, execute, run, schedules: stripe.schedules };
	}
	it("queues a reviewed schedule once, reconciles it without early access and releases it", async () => {
		await linkStripeCustomer(context.sql, account);
		const { get, preview, execute, writes, run } = client();
		const quote = await preview();
		expect(quote.schedules[0].phases[1].startsAt).toBe("2036-02-29T10:00:00.000Z");
		const pending = await execute(quote.previewToken);
		expect(pending.status).toBe("pending");
		expect(await execute(quote.previewToken)).toEqual(pending);
		expect(writes).toEqual([]);
		await run();
		const list = await (await get("subscription-schedules")).json();
		expect(list.data.schedules[0]).toMatchObject({
			status: "scheduled",
			externalSubscriptionId: null,
			providerScheduleId: "sub_sched_1",
		});
		expect(
			await context.sql`SELECT 1 FROM subscriptions s JOIN customers c ON c.id=s.customer_id WHERE c.billing_account_id=${account}`,
		).toHaveLength(0);
		const [scheduleId] = pending.scheduleIds;
		const path = `subscription-schedules/${scheduleId}`;
		expect((await get(path, "migration-stripe")).status).toBe(404);
		expect(
			(await get(`schedule-operations/${pending.operationId}`, "migration-stripe")).status,
		).toBe(404);
		const op = await (await get(`schedule-operations/${pending.operationId}`)).json();
		expect(op.data.status).toBe("applied");
		const edit = await preview({
			...intent,
			change: { ...intent.change, scheduleId, endsAt: "2037-01-01T00:00:00Z" },
		});
		await execute(edit.previewToken, "edit");
		await run();
		const release = await preview({ ...intent, change: { action: "release", scheduleId } });
		await execute(release.previewToken, "release");
		await run();
		expect((await (await get(path)).json()).data.status).toBe("released");
		expect(writes).toEqual(["create", "update", "release"]);
	});
	it("processes the reviewed base and add-on in order and resumes only the uncertain step", async () => {
		await linkStripeCustomer(context.sql, account);
		await context.sql`INSERT INTO plans(project_id,key,name) SELECT id,'storage','Storage' FROM projects WHERE key='acme'`;
		await context.sql`UPDATE plan_versions v SET plan_kind='addon',plan_id=p.id FROM plans p,plans source WHERE p.project_id=v.project_id AND p.key='storage' AND v.version=1 AND source.id=v.plan_id AND source.key='migration-plan'`;
		await context.sql`UPDATE plans p SET active_version_id=v.id FROM plan_versions v WHERE p.key='storage' AND v.plan_id=p.id`;
		const { app, preview, execute, run, get, writes, schedules } = client();
		const storage = {
			...intent.change,
			phases: [{ ...intent.change.phases[0], planKey: "storage" }],
		};
		const draft = await preview({
			kind: "subscription_composite",
			changes: [storage, intent.change],
		});
		expect(draft.schedules.map((s: { planKind: string }) => s.planKind)).toEqual(["base", "addon"]);
		const pending = await execute(draft.previewToken);
		expect(pending.scheduleIds).toHaveLength(2);
		await run();

		if (!schedules) throw Error("Stripe schedules unavailable");
		const create = schedules.create;
		Object.assign(schedules, {
			create: async () => {
				throw Error("lost");
			},
		});
		await run();
		const path = `schedule-operations/${pending.operationId}`;
		const read = async () => (await (await get(path)).json()).data;
		expect((await read()).status).toBe("partial");
		expect(writes).toHaveLength(1);
		Object.assign(schedules, { create });
		const retry = await testRequest(
			app.app,
			`/v1/admin/billing-accounts/${account}/${path}/retry`,
			{
				method: "POST",
				headers: {
					...app.authHeaders(),
					"x-billing-operator-key": context.env.operatorApiKey ?? "",
					"x-billing-actor": "support",
					"idempotency-key": "partial",
				},
			},
		);
		expect(retry.status).toBe(200);
		await run();
		expect((await read()).status).toBe("applied");
		expect(writes).toHaveLength(2);
		const page = (await (await get("subscription-schedules?limit=1")).json()).data;
		expect(page.schedules.map((s: { scheduleId: string }) => s.scheduleId)).toEqual([
			pending.scheduleIds[1],
		]);
		const second = (
			await (await get(`subscription-schedules?limit=1&cursor=${page.nextCursor}`)).json()
		).data;
		expect(second.schedules.map((s: { scheduleId: string }) => s.scheduleId)).toEqual([
			pending.scheduleIds[0],
		]);
		expect(second.nextCursor).toBeNull();
		for (const [i, id] of pending.scheduleIds.entries()) {
			const remoteId = `sub_sched_${i + 1}`;
			expect((await read()).steps[i].providerScheduleId).toBe(remoteId);
			expect(await schedules.retrieve(remoteId)).toMatchObject({
				metadata: { quotum_schedule: id },
			});
		}
		expect(await context.repository.schedules.claim(2)).toHaveLength(0);
	});
	it("blocks ordinary cancellation when the Stripe subscription arrives before the schedule refresh", async () => {
		await linkStripeCustomer(context.sql, account);
		const { preview, execute, run } = client();
		await execute((await preview()).previewToken);
		await run();
		await context.sql`UPDATE subscriptions s SET customer_id=c.id,provider_schedule_id='sub_sched_1' FROM customers c WHERE s.external_subscription_id='sub_migrate_stripe' AND c.project_id=s.project_id AND c.billing_account_id=${account}`;
		const cancel = () =>
			context.repository.previewSubscriptionCancellation(integrationProjectContext(), {
				billingAccountId: account,
				externalSubscriptionId: "sub_migrate_stripe",
			});
		await expect(cancel()).rejects.toMatchObject({ code: "COMMERCIAL_EXECUTION_CONFLICT" });
		await context.sql`UPDATE subscription_schedule_steps SET status='released'`;
		expect(await cancel()).toBeDefined();
	});
	it("treats duplicate schedule events as refresh hints and trusts only the provider read", async () => {
		await linkStripeCustomer(context.sql, account);
		const { app, preview, execute, run, get, schedules, writes } = client();
		const pending = await execute((await preview()).previewToken);
		await run();
		expect(await context.repository.schedules.claim(2)).toHaveLength(0);
		const event = stripeEvent("subscription_schedule.updated", {
			object: "subscription_schedule",
			id: "sub_sched_1",
			status: "canceled",
		});
		app.stripe.setWebhookEvent(event);
		const hook = () =>
			testRequest(app.app, "/v1/projects/acme/webhooks/stripe", {
				method: "POST",
				headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=test" },
				body: JSON.stringify(event),
			});
		expect((await hook()).status).toBe(200);
		expect((await hook()).status).toBe(200);
		const current = await schedules.retrieve("sub_sched_1");
		current.status = "active";
		current.subscription = "sub_later";
		await run();
		const record = await (await get(`subscription-schedules/${pending.scheduleIds[0]}`)).json();
		expect(record.data).toMatchObject({ status: "active", externalSubscriptionId: "sub_later" });
		expect(writes).toEqual(["create"]);
	});
	it("rejects an archived price and never queues a partial binding", async () => {
		await linkStripeCustomer(context.sql, account);
		const { app } = client();
		Object.assign(app.stripe.client, { prices: { retrieve: async () => ({ active: false }) } });
		expect((await post(app, previewPath(account), { intent })).status).toBe(409);
		expect(await context.repository.schedules.claim(10)).toHaveLength(0);
	});
	it("serializes parallel executions and rejects stale reviews and competing leases", async () => {
		await linkStripeCustomer(context.sql, account);
		const { app, execute, preview } = client();
		const a = await preview(),
			b = await preview();
		const [r1, r2] = await Promise.all([execute(a.previewToken), execute(a.previewToken)]);
		expect(r1).toEqual(r2);
		expect(
			(
				await post(
					app,
					executePath(account),
					{ previewToken: b.previewToken },
					{ "idempotency-key": "stale" },
				)
			).status,
		).toBe(409);
		expect(
			(
				await post(
					app,
					executePath(account),
					{ previewToken: a.previewToken },
					{ "idempotency-key": "another" },
				)
			).status,
		).toBe(409);
		const jobs = await Promise.all([
			context.repository.schedules.claim(1),
			context.repository.schedules.claim(1),
		]);
		expect(jobs.flat()).toHaveLength(1);
		const job = jobs.flat()[0];
		if (!job) throw Error("Missing lease");
		await context.sql`UPDATE subscription_schedule_steps SET updated_at=now()-interval '10 minutes'`;
		const [again] = await context.repository.schedules.claim(1);
		expect(again?.id).toBe(job.id);
		expect(again?.lease).not.toBe(job.lease);
	});
	it("requires an operator, records only a key digest and never requeues a replayed retry", async () => {
		await linkStripeCustomer(context.sql, account);
		const { app, execute, preview, run, get } = client();
		const { operationId } = await execute((await preview()).previewToken);
		Object.assign(app.stripe.client, {
			schedules: {
				create: async () => {
					throw Error("timeout");
				},
			},
		});
		await run();
		const path = `schedule-operations/${operationId}`;
		const read = async () => (await (await get(path)).json()).data;
		expect((await read()).status).toBe("requires_review");
		const route = `/v1/admin/billing-accounts/${account}/${path}/retry`;
		const headers = {
			"x-billing-operator-key": context.env.operatorApiKey ?? "",
			"x-billing-actor": "support",
			"idempotency-key": "sensitive-recovery-key",
		};
		const retry = (values: Record<string, string>) =>
			testRequest(app.app, route, { method: "POST", headers: { ...app.authHeaders(), ...values } });
		expect((await retry({})).ok).toBe(false);
		const res = await retry(headers);
		expect(res.status, await res.clone().text()).toBe(200);
		expect((await read()).status).toBe("pending");
		await run();
		expect((await retry(headers)).status).toBe(200);
		expect((await read()).status).toBe("requires_review");
		const audit = JSON.stringify(
			await context.sql`SELECT recovery_log FROM subscription_schedule_steps`,
		);
		expect(audit).toContain("support");
		expect(audit).not.toContain("sensitive-recovery-key");
	});
	it("refuses unlinked accounts, alternative providers and bad quantities before queuing", async () => {
		const { app } = client();
		expect((await post(app, previewPath(account), { intent })).status).toBe(409);
		expect((await post(app, previewPath(account), { intent, provider: "paddle" })).status).toBe(
			409,
		);
		await linkStripeCustomer(context.sql, account);
		expect(
			(
				await post(app, previewPath(account), {
					intent: {
						...intent,
						change: {
							action: "set",
							phases: [
								{
									startsAt: "now",
									planKey: "migration-plan",
									quantities: { licensed_seats: 2147483648 },
								},
							],
						},
					},
				})
			).status,
		).toBe(400);
		expect(await context.repository.schedules.claim(10)).toHaveLength(0);
	});
});
