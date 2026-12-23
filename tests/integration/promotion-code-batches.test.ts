import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as giftCodes from "../../src/billing/gift-codes";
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
const actor = "operator@example.com";
const offer = {
	name: "Half price",
	effect: {
		kind: "discount",
		discount: { type: "percent", percentOffBps: 5000, duration: "once", durationMonths: null },
	},
	targets: [{ kind: "product", key: "echo_credits_10" }],
	allowedChannels: ["web"],
} as const;
const path = "/v1/admin/promotions/half-off";
let context: LocalPostgresContext;

localDescribe("generated promotion codes", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
	});
	afterAll(async () => {
		await context.sql.close();
	});

	function operator() {
		const { app, authHeaders } = createIntegrationApp({
			env: context.env,
			repository: context.repository,
		});
		const headers = {
			...authHeaders("acme"),
			"x-billing-operator-key": context.env.operatorApiKey ?? "",
			"x-billing-actor": actor,
			"content-type": "application/json",
			"idempotency-key": "summer-1",
		};
		return {
			app,
			headers,
			get: async (suffix: string) => {
				const response = await testRequest(app, path + suffix, { headers });
				expect(response.status).toBe(200);
				return response.json();
			},
			generate: (input: unknown, key = "summer-1") =>
				testRequest(app, `${path}/codes/generate`, {
					method: "POST",
					headers: { ...headers, "idempotency-key": key },
					body: JSON.stringify(input),
				}),
		};
	}

	it("mints the maximum batch and prefix without changing the manual code limit", async () => {
		const { generate, app, headers } = operator();
		const prefix = "Z".repeat(40);
		const response = await generate({ quantity: 10_000, createPromotion: offer, prefix });
		expect(response.status).toBe(200);
		const batch = (await response.json()).data;
		const [check] = await context.sql<{ total: number; shortest: number }[]>`
			SELECT count(DISTINCT normalized_code)::int AS total, min(length(code)) AS shortest
			FROM promotion_codes WHERE project_id=${project.projectInstanceId} AND batch_id=${batch.batchId}
		`;
		expect(check).toEqual({ total: 10_000, shortest: 64 });
		const manual = await testRequest(app, `${path}/codes`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				codes: Array.from({ length: 101 }, (_, index) => ({ code: `CODE-${index}` })),
			}),
		});
		expect(manual.status).toBe(400);
	});

	it("replaces collisions, then rolls back a whole batch when it runs out of attempts", async () => {
		const { generate } = operator();
		const draw = spyOn(giftCodes, "generateGiftCode");
		try {
			draw.mockReturnValueOnce("FIXED").mockReturnValueOnce("FIXED").mockReturnValueOnce("FRESH");
			const first = await generate({ quantity: 2, createPromotion: offer });
			expect(first.status).toBe(200);
			expect(draw).toHaveBeenCalledTimes(3);
			draw.mockReturnValueOnce("NEW").mockReturnValue("FIXED");
			const failed = await generate({ quantity: 2 }, "another-batch");
			expect(failed.status).toBe(409);
			expect((await failed.json()).error.code).toBe("PROMOTION_CODE_CONFLICT");
			expect(await context.sql`SELECT id FROM promotion_code_batches`).toHaveLength(1);
			expect(await context.sql`SELECT id FROM promotion_codes`).toHaveLength(2);
			expect(
				await context.sql`SELECT id FROM promotion_audit_events WHERE action='codes_added'`,
			).toHaveLength(1);
		} finally {
			draw.mockRestore();
		}
	});

	it("creates a product offer and 1,000 single-use codes in one request with a compact replayable receipt", async () => {
		const { generate } = operator();
		const body = { quantity: 1000, prefix: "summer-", createPromotion: offer };
		const post = (input = body) => generate(input);
		const first = await post();
		expect(first.status).toBe(200);
		const { data } = await first.json();
		expect(data).toMatchObject({
			promotionKey: "half-off",
			prefix: "SUMMER-",
			quantity: 1000,
			createdBy: actor,
		});
		expect(data.batchId).toBeString();
		expect(data.codes).toBeUndefined();
		expect((await (await post()).json()).data).toEqual(data);
		const changed = await post({ ...body, quantity: 2 });
		expect(changed.status).toBe(409);
		expect((await changed.json()).error.code).toBe("IDEMPOTENCY_CONFLICT");
		expect(await context.repository.promotions.getPromotion(project, "half-off")).toMatchObject({
			...offer,
			codeCounts: { total: 1000, active: 1000 },
		});
		const codes = await context.sql<
			{
				code: string;
				max_redemptions: number;
				max_redemptions_per_customer: number;
				hosted_checkout_enabled: boolean;
			}[]
		>`
			SELECT code, max_redemptions, max_redemptions_per_customer, hosted_checkout_enabled
			FROM promotion_codes WHERE project_id = ${project.projectInstanceId} AND batch_id = ${data.batchId}
		`;
		expect(new Set(codes.map((row) => row.code)).size).toBe(1000);
		expect(
			codes.every(
				(row) =>
					/^SUMMER-([A-Z2-9]{4}-){4}[A-Z2-9]{4}$/.test(row.code) &&
					row.max_redemptions === 1 &&
					row.max_redemptions_per_customer === 1 &&
					!row.hosted_checkout_enabled,
			),
		).toBe(true);
		const audit = await context.sql`
			SELECT actor, details FROM promotion_audit_events WHERE project_id = ${project.projectInstanceId} AND action='codes_added'
		`;
		expect(audit).toEqual([{ actor, details: { count: 1000, batchId: data.batchId } }]);
	});

	it("paginates batch history and exports only codes from the requested batch, even with identical prefixes", async () => {
		const { generate, get } = operator();
		const settings = {
			quantity: 101,
			prefix: "VIP-",
			firstPurchaseOnly: true,
			expiresAt: "2099-12-01T00:00:00Z",
		};
		const first = (await (await generate({ ...settings, createPromotion: offer })).json()).data;
		const second = (
			await (
				await generate({ ...settings, quantity: 3, hostedCheckoutEnabled: true }, "summer-2")
			).json()
		).data;
		await context.repository.promotions.addPromotionCodes(
			project,
			"half-off",
			[{ code: "VIP-MANUAL" }],
			actor,
		);
		const history = await get("/code-batches?limit=1");
		expect(history.data).toEqual([second]);
		expect((await get(`/code-batches?batchId=${first.batchId}`)).data).toEqual([first]);
		expect((await get(`/code-batches?batchId=${crypto.randomUUID()}`)).data).toEqual([]);
		const more = await get(
			`/code-batches?limit=1&cursor=${encodeURIComponent(history.pagination.nextCursor)}`,
		);
		expect(more.data).toEqual([first]);
		expect(more.pagination.nextCursor).toBeNull();
		const url = `/codes?limit=100&batchId=${first.batchId}`;
		const page = await get(url);
		expect(page.data).toHaveLength(100);
		for (const item of page.data) expect(item.batchId).toBe(first.batchId);
		const tail = await get(`${url}&cursor=${encodeURIComponent(page.pagination.nextCursor)}`);
		expect(tail.data).toHaveLength(1);
		expect(tail.pagination.nextCursor).toBeNull();
		const exported = new Set([...page.data, ...tail.data].map((item) => item.code));
		expect(exported.has("VIP-MANUAL")).toBe(false);
		expect(exported.size).toBe(101);
		const separate = await get(`/codes?batchId=${second.batchId}`);
		expect(separate.data).toHaveLength(3);
		for (const code of separate.data) {
			expect(exported.has(code.code)).toBe(false);
			expect(code).toMatchObject({
				batchId: second.batchId,
				maxRedemptions: 1,
				maxRedemptionsPerCustomer: null,
				hostedCheckoutEnabled: true,
				firstPurchaseOnly: true,
				expiresAt: "2099-12-01T00:00:00.000Z",
			});
		}
		expect((await get(`/codes?batchId=${crypto.randomUUID()}`)).data).toEqual([]);
	});

	it("refuses invalid settings, an expired window and hand-written overrides without creating an offer", async () => {
		const { generate, headers, app } = operator();
		for (const invalid of [
			{ quantity: 0 },
			{ quantity: 10001 },
			{ quantity: 1.5 },
			{ quantity: "1000" },
			{ prefix: "-unsafe" },
			{ prefix: "=A1" },
			{ prefix: "a".repeat(41) },
			{ prefix: "a,b" },
			{ maxRedemptions: 2 },
			{ codes: [{ code: "OTHER" }] },
			{ createPromotion: { ...offer, allowedChannels: ["ios"] }, hostedCheckoutEnabled: true },
			{ createPromotion: { ...offer, key: "other" } },
			{ createPromotion: { ...offer, codes: [{ code: "EXTRA" }] } },
			{ startsAt: "2099-12-01T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z" },
			{ expiresAt: "2000-01-01T00:00:00Z" },
		]) {
			const rejected = await generate({ quantity: 1, createPromotion: offer, ...invalid });
			expect(rejected.status, JSON.stringify(invalid)).toBe(400);
		}
		const missingKey = await testRequest(app, `${path}/codes/generate`, {
			method: "POST",
			headers: { ...headers, "idempotency-key": "" },
			body: JSON.stringify({ quantity: 1 }),
		});
		expect(missingKey.status).toBe(400);
		expect((await generate({ quantity: 1 })).status).toBe(404);
		expect(await context.sql`SELECT id FROM promotions`).toHaveLength(0);
		expect(await context.sql`SELECT id FROM promotion_code_batches`).toHaveLength(0);
	});

	it("serializes concurrent retries and replays after archival without reopening the offer", async () => {
		const { generate } = operator();
		const body = { quantity: 20, createPromotion: offer };
		const replies = await Promise.all(
			Array.from({ length: 6 }, async () => {
				const response = await generate(body);
				expect(response.status).toBe(200);
				return (await response.json()).data.batchId;
			}),
		);
		expect(new Set(replies).size).toBe(1);
		expect((await generate(body, "new-attempt")).status).toBe(409);
		await context.repository.promotions.archivePromotion(project, "half-off", actor);
		expect((await (await generate(body)).json()).data.batchId).toBe(replies[0]);
		expect((await (await generate({ quantity: 2 }, "archived")).json()).error.code).toBe(
			"PROMOTION_ARCHIVED",
		);
		expect(await context.sql`SELECT id FROM promotion_codes`).toHaveLength(20);
	});

	it("does not reuse a request key or expose batches across project instances", async () => {
		const { generate } = operator();
		const { data } = await (await generate({ quantity: 1, createPromotion: offer })).json();
		const other = integrationProjectContext("globex");
		const repo = context.repository.promotions;
		const second = await repo.generatePromotionCodes(
			other,
			"half-off",
			{
				quantity: 1,
				createPromotion: {
					name: offer.name,
					effect: offer.effect,
					allowedChannels: ["web"],
				},
			},
			actor,
			"summer-1",
		);
		expect(second.batchId).not.toBe(data.batchId);
		expect(
			(await repo.listPromotionCodes(other, "half-off", { limit: 5, batchId: data.batchId })).items,
		).toHaveLength(0);
		expect((await repo.listPromotionCodeBatches(other, "half-off", { limit: 5 })).items).toEqual([
			second,
		]);
	});

	it("enforces single use across customers while leaving the other generated codes available", async () => {
		const { generate } = operator();
		const { data } = await (await generate({ quantity: 2, createPromotion: offer })).json();
		const repo = context.repository.promotions;
		const [first, second] = (
			await repo.listPromotionCodes(project, "half-off", { batchId: data.batchId, limit: 10 })
		).items;
		if (!first || !second) throw new Error("Missing codes");
		const reserve = async (billingAccountId: string, promotionCodeId: string) => {
			const [customer] = await context.sql<
				{ id: string }[]
			>`INSERT INTO customers(project_id,billing_account_id) VALUES(${project.projectInstanceId},${billingAccountId}) RETURNING id`;
			if (!customer) throw new Error("Missing user");
			return repo.reservePromotionRedemption(project, {
				customerId: customer.id,
				billingAccountId,
				promotionCodeId,
				channel: "web",
				provider: "stripe",
				source: "commercial_action",
				idempotencyKey: billingAccountId,
				requestHash: "a".repeat(64),
				reservedUntil: null,
				effectSnapshot: offer.effect,
				actor,
			});
		};
		const attempts = await Promise.allSettled([
			reserve("buyer-a", first.id),
			reserve("buyer-b", first.id),
		]);
		expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect(attempts.find((result) => result.status === "rejected")?.reason.code).toBe(
			"PROMOTION_CODE_EXHAUSTED",
		);
		expect((await reserve("buyer-c", second.id)).redemption.status).toBe("applied");
	});
});
