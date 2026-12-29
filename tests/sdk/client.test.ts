import { describe, expect, it } from "bun:test";
import type { GiftRecord } from "../../src/billing/promotions";
import { BillingApiError, BillingClient } from "../../src/sdk/client";

describe("BillingClient", () => {
	it("sends explicit gateway access beside the project key", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example",
			projectKey: "acme",
			fetch: async (input, init) => {
				calls.push(new Request(input, init));
				return Response.json({ success: true, data: {} });
			},
		});
		await client.admin.statsSummary();
		expect(calls).toHaveLength(1);
		expect(calls[0]?.headers.get("x-billing-project-key")).toBe("acme");
		expect(calls[0]?.headers.get("x-billing-credential-access")).toBe("full");
	});

	it("preserves Paddle checkout keys and scopes audited observation requests", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example",
			apiKey: "project",
			operatorKey: "operator",
			actor: "tester",
			fetch: async (input, init) => {
				calls.push(new Request(input, init));
				return Response.json({ success: true, data: {} });
			},
		});
		await client.commercial.createPaddleCheckout(
			"payer/one",
			{ productKey: "pro", email: "test@example.com" },
			"stable",
		);
		await client.commercial.reconcileOperation("payer/one", "operation/one");
		expect(calls).toHaveLength(2);
		expect(calls[0]?.headers.get("idempotency-key")).toBe("stable");
		expect(calls[0]?.url).toEndWith(
			"/v1/billing-accounts/payer%2Fone/providers/paddle/checkout-sessions",
		);
		expect(await calls[0]?.json()).toEqual({ productKey: "pro", email: "test@example.com" });
		expect(calls[1]?.url).toEndWith(
			"/v1/admin/billing-accounts/payer%2Fone/provider-operations/operation%2Fone/reconcile",
		);
		expect(calls[1]?.headers.get("x-billing-actor")).toBe("tester");
		expect(calls[1]?.headers.get("x-billing-operator-key")).toBe("operator");
	});

	it("sends an affiliate key on purchases and reads an affiliate's totals", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example",
			apiKey: "project",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				return request.url.includes("/customers")
					? Response.json({ success: true, data: [], pagination: { nextCursor: null } })
					: Response.json({ success: true, data: {} });
			},
		});
		const affiliateKey = "acme-partner";
		await client.commercial.createPaddleCheckout(
			"account_1",
			{ productKey: "pro", affiliateKey },
			"stable",
		);
		await client.purchases.verify({
			provider: "apple",
			billingAccountId: "account_1",
			transactionId: "1000",
			affiliateKey,
		});
		await client.affiliates.summary(affiliateKey);
		expect(await client.affiliates.customers(affiliateKey, { limit: 5 })).toEqual({
			data: [],
			nextCursor: null,
		});

		expect(await calls[0]?.json()).toMatchObject({ affiliateKey });
		expect(await calls[1]?.json()).toMatchObject({ affiliateKey });
		expect(calls[2]?.url).toEndWith("/v1/affiliates/acme-partner/summary");
		expect(calls[3]?.url).toEndWith("/v1/affiliates/acme-partner/customers?limit=5");
	});

	it("selects Paddle only in the preview request and preserves the default Stripe wire shape", async () => {
		const bodies: unknown[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "test",
			fetch: async (_url, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				return Response.json({ success: true, data: {} });
			},
		});
		const intent = { kind: "checkout_plan" as const, planKey: "fixed", quantities: {} };
		await client.commercial.preview("account", intent);
		await client.commercial.preview("account", intent, "paddle");
		await client.commercial.execute("account", "11111111-1111-4111-8111-111111111111", "purchase");
		expect(bodies).toEqual([
			{ intent },
			{ provider: "paddle", intent },
			{ previewToken: "11111111-1111-4111-8111-111111111111" },
		]);
	});

	it("reads a provider operation receipt without retrying a commercial mutation", async () => {
		const calls: Request[] = [];
		const receipt = {
			id: "00000000-0000-4000-8000-000000000099",
			status: "requires_review",
			provider: "stripe",
			operation: "checkout.create",
			providerObjectId: null,
			errorCode: "PROVIDER_OPERATION_UNCERTAIN",
			createdAt: "2026-10-01T00:00:00.000Z",
			updatedAt: "2026-10-01T00:00:00.000Z",
		} as const;
		const client = new BillingClient({
			baseUrl: "https://billing.example",
			apiKey: "read-only-test-key",
			fetch: async (input, init) => {
				calls.push(new Request(input, init));
				return Response.json({ success: true, data: receipt });
			},
		});
		expect(await client.commercial.getOperation("payer/one", receipt.id)).toEqual(receipt);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.method).toBe("GET");
		expect(calls[0]?.url).toBe(
			`https://billing.example/v1/billing-accounts/payer%2Fone/provider-operations/${receipt.id}`,
		);
	});
	it("looks up recovery with encoded account/operation IDs and no replacement mutation", async () => {
		const calls: Request[] = [];
		const expected = {
			operation: "consume",
			operationId: "job/1?retry#stable",
			status: "processing",
			completedAt: null,
			outcome: null,
		} as const;
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			fetch: async (input, init) => {
				calls.push(new Request(input, init));
				return Response.json({ success: true, data: expected });
			},
		});
		expect(
			await client.usage.getOperation({
				billingAccountId: "account/one",
				operation: "consume",
				operationId: expected.operationId,
			}),
		).toEqual(expected);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.method).toBe("GET");
		expect(calls[0]?.url).toBe(
			"https://billing.example.com/v1/billing-accounts/account%2Fone/usage/operations/consume/job%2F1%3Fretry%23stable",
		);
		expect(calls[0]?.headers.get("authorization")).toBe("Bearer project-secret");
		expect(calls[0]?.headers.has("idempotency-key")).toBe(false);
	});
	it("keeps credentials in backend requests and returns typed commercial previews", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com/",
			apiKey: "project-secret",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				return Response.json({
					success: true,
					data: {
						schemaVersion: 1,
						previewToken: "11111111-1111-4111-8111-111111111111",
					},
				});
			},
		});
		const preview = await client.commercial.preview("account 1", {
			kind: "checkout_product",
			productKey: "credits_100",
		});
		expect(preview.previewToken).toBe("11111111-1111-4111-8111-111111111111");
		expect(calls[0]?.url).toBe(
			"https://billing.example.com/v1/billing-accounts/account%201/commercial-actions/preview",
		);
		expect(calls[0]?.headers.get("authorization")).toBe("Bearer project-secret");
		expect(calls[0]?.headers.get("content-type")).toBe("application/json");
	});

	it("adds operator identity for catalog publication and surfaces typed API errors", async () => {
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			operatorKey: "operator-secret",
			actor: "deploy@example.com",
			fetch: async (_input, init) => {
				const headers = new Headers(init?.headers);
				expect(headers.get("x-billing-operator-key")).toBe("operator-secret");
				expect(headers.get("x-billing-actor")).toBe("deploy@example.com");
				return Response.json(
					{ success: false, error: { code: "CATALOG_REVISION_CONFLICT", message: "stale" } },
					{ status: 409 },
				);
			},
		});
		await expect(
			client.catalog.preview({
				expectedRevision: 1,
				catalog: { features: [], plans: [], topups: [], rateCards: [] },
			}),
		).rejects.toEqual(
			expect.objectContaining({
				code: "CATALOG_REVISION_CONFLICT",
				status: 409,
			}),
		);
	});

	it("reads the versioned catalog with project credentials only", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			operatorKey: "operator-secret",
			actor: "deploy@example.com",
			fetch: async (input, init) => {
				calls.push(new Request(input, init));
				return Response.json({ success: true, data: { revision: 3 } });
			},
		});
		expect((await client.catalog.status()).revision).toBe(3);
		expect(`${calls[0]?.method} ${calls[0]?.url}`).toBe(
			"GET https://billing.example.com/v1/admin/catalog",
		);
		expect(calls[0]?.headers.get("authorization")).toBe("Bearer project-secret");
		expect(calls[0]?.headers.has("x-billing-operator-key")).toBe(false);
		expect(calls[0]?.headers.has("x-billing-actor")).toBe(false);
	});

	it("carries envelope details on API errors, for single and paged requests", async () => {
		const details = {
			providerCompatibility: [
				{ target: { kind: "plan", key: "pro" }, provider: "apple", compatible: false },
			],
		};
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			operatorKey: "operator-secret",
			actor: "deploy@example.com",
			fetch: async () =>
				Response.json(
					{
						success: false,
						error: { code: "PROVIDER_CAPABILITY_UNSUPPORTED", message: "no trials", details },
					},
					{ status: 400 },
				),
		});

		for (const request of [() => client.catalog.status(), () => client.usage.events("account_1")]) {
			const error = await request().then(
				() => null,
				(failure: unknown) => failure,
			);
			expect(error).toBeInstanceOf(BillingApiError);
			const apiError = error as BillingApiError;
			expect(apiError.code).toBe("PROVIDER_CAPABILITY_UNSUPPORTED");
			expect(apiError.status).toBe(400);
			expect(apiError.message).toBe("no trials");
			expect(apiError.details).toEqual(details);
		}
	});

	it("turns a response that is not JSON into a typed error with its status", async () => {
		for (const [body, status, contentType] of [
			["Bad Gateway", 502, "text/plain"],
			["", 502, "text/plain"],
			["<html>upstream unavailable</html>", 503, "text/html"],
			["ok", 200, "text/plain"],
		] as const) {
			const client = new BillingClient({
				baseUrl: "https://billing.example.com",
				apiKey: "project-secret",
				fetch: async () => new Response(body, { status, headers: { "content-type": contentType } }),
			});
			for (const request of [
				() => client.catalog.status(),
				() => client.usage.events("account_1"),
			]) {
				const error = await request().then(
					() => null,
					(failure: unknown) => failure,
				);
				expect(error).toBeInstanceOf(BillingApiError);
				expect(error).toMatchObject({
					code: "HTTP_ERROR",
					status,
					message: `Billing request failed with ${status}`,
				});
			}
		}
	});

	it("omits details when the envelope has none or they are not an object", async () => {
		for (const error of [
			{ code: "NOT_FOUND", message: "missing" },
			{ code: "NOT_FOUND", message: "missing", details: null },
			{ code: "NOT_FOUND", message: "missing", details: ["unexpected"] },
			{ code: "NOT_FOUND", message: "missing", details: "unexpected" },
		]) {
			const client = new BillingClient({
				baseUrl: "https://billing.example.com",
				apiKey: "project-secret",
				fetch: async () => Response.json({ success: false, error }, { status: 404 }),
			});
			const failure = await client.usage.events("account_1").then(
				() => null,
				(reason: unknown) => reason,
			);
			expect(failure).toBeInstanceOf(BillingApiError);
			expect(Object.hasOwn(failure as BillingApiError, "details")).toBe(false);
			expect((failure as BillingApiError).details).toBeUndefined();
		}
	});

	it("reports scoped usage to the track endpoint with a stable key", async () => {
		const requests: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example",
			apiKey: "test",
			fetch: async (input, init) => {
				requests.push(new Request(input, init));
				return Response.json({ success: true, data: {} });
			},
		});
		const body = {
			entityId: "seat",
			featureId: "tokens",
			value: "125",
			dimensions: { gpu: "H100" },
		};
		const occurredAt = new Date("2026-12-30T02:00:00.000Z");
		await client.usage.track({ ...body, billingAccountId: "a/b", occurredAt }, "job");
		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toEndWith("/v1/billing-accounts/a%2Fb/usage/track");
		expect(requests[0]?.headers.get("idempotency-key")).toBe("job");
		expect(await requests[0]?.json()).toEqual({ ...body, occurredAt: occurredAt.toISOString() });
	});

	it("covers reservation lifecycles and native purchase verification with caller-owned keys", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			fetch: async (input, init) => {
				calls.push(new Request(input, init));
				return Response.json({ success: true, data: {} });
			},
		});
		await client.usage.reserve(
			{
				billingAccountId: "account_1",
				featureId: "model_tokens",
				value: "100",
				expiresInSeconds: 300,
			},
			"reserve:job:1",
		);
		await client.usage.confirm(
			{
				billingAccountId: "account_1",
				reservationId: "11111111-1111-4111-8111-111111111111",
				value: "80",
			},
			"confirm:job:1",
		);
		await client.usage.release(
			{
				billingAccountId: "account_1",
				reservationId: "22222222-2222-4222-8222-222222222222",
			},
			"release:job:2",
		);
		await client.purchases.verify({
			provider: "google",
			billingAccountId: "account_1",
			purchaseKind: "consumable",
			purchaseToken: "purchase-token",
			productId: "credits_100",
		});

		expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
			"/v1/billing-accounts/account_1/usage/reservations",
			"/v1/billing-accounts/account_1/usage/reservations/11111111-1111-4111-8111-111111111111/confirm",
			"/v1/billing-accounts/account_1/usage/reservations/22222222-2222-4222-8222-222222222222/release",
			"/v1/purchases/verify",
		]);
		expect(calls.slice(0, 3).map((call) => call.headers.get("idempotency-key"))).toEqual([
			"reserve:job:1",
			"confirm:job:1",
			"release:job:2",
		]);
		expect(await calls[0]?.json()).toEqual({
			featureId: "model_tokens",
			value: "100",
			expiresInSeconds: 300,
		});
		expect(await calls[3]?.json()).toMatchObject({
			provider: "google",
			purchaseToken: "purchase-token",
		});
	});

	it("serializes commercial execution and bounded usage insight queries exactly", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				if (new URL(request.url).pathname.endsWith("/usage/events")) {
					return Response.json({
						success: true,
						data: [],
						pagination: { nextCursor: "next-page" },
					});
				}
				return Response.json({ success: true, data: {} });
			},
		});

		await client.commercial.execute(
			"account/one",
			"11111111-1111-4111-8111-111111111111",
			"commercial:change:1",
		);
		const page = await client.usage.events("account/one", {
			featureKey: "model tokens",
			operation: "correction",
			from: "2026-08-01T00:00:00.000Z",
			to: "2026-08-30T00:00:00.000Z",
			limit: 25,
			cursor: "opaque-cursor",
		});
		await client.usage.series("account/one", {
			featureKey: "model tokens",
			interval: "hour",
		});
		await client.usage.summary("account/one");
		await client.usage.seriesPage("account/one", { limit: undefined });
		await client.usage.seriesPage("account/one", { limit: 7 });
		expect(new URL(calls[4]?.url ?? "").searchParams.get("limit")).toBe("100");
		expect(new URL(calls[5]?.url ?? "").searchParams.get("limit")).toBe("7");

		expect(calls[0]?.headers.get("idempotency-key")).toBe("commercial:change:1");
		expect(await calls[0]?.json()).toEqual({
			previewToken: "11111111-1111-4111-8111-111111111111",
		});
		expect(new URL(calls[1]?.url ?? "").pathname).toBe(
			"/v1/billing-accounts/account%2Fone/usage/events",
		);
		expect(new URL(calls[1]?.url ?? "").searchParams.toString()).toBe(
			"featureKey=model+tokens&operation=correction&from=2026-08-01T00%3A00%3A00.000Z&to=2026-08-30T00%3A00%3A00.000Z&limit=25&cursor=opaque-cursor",
		);
		expect(new URL(calls[2]?.url ?? "").searchParams.toString()).toBe(
			"featureKey=model+tokens&interval=hour",
		);
		expect(new URL(calls[3]?.url ?? "").pathname).toBe(
			"/v1/billing-accounts/account%2Fone/billing-summary",
		);
		expect(page).toEqual({ data: [], nextCursor: "next-page" });
	});

	it("lists and reads invoices with encoded identifiers and a bounded query", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				return new URL(request.url).pathname.endsWith("/invoices")
					? Response.json({ success: true, data: [], pagination: { nextCursor: "next-page" } })
					: Response.json({ success: true, data: { id: "invoice-1", lines: [] } });
			},
		});

		const page = await client.invoices.list("account/one", {
			status: "paid",
			limit: 10,
			cursor: "opaque-cursor",
		});
		const invoice = await client.invoices.get("account/one", "invoice/1");

		expect(new URL(calls[0]?.url ?? "").pathname).toBe(
			"/v1/billing-accounts/account%2Fone/invoices",
		);
		expect(new URL(calls[0]?.url ?? "").searchParams.toString()).toBe(
			"status=paid&limit=10&cursor=opaque-cursor",
		);
		expect(new URL(calls[1]?.url ?? "").pathname).toBe(
			"/v1/billing-accounts/account%2Fone/invoices/invoice%2F1",
		);
		expect(calls.map((call) => call.method)).toEqual(["GET", "GET"]);
		expect(page).toEqual({ data: [], nextCursor: "next-page" });
		expect(invoice).toMatchObject({ id: "invoice-1" });
	});

	it("manages promotions with operator identity and validates codes with project credentials", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			operatorKey: "operator-secret",
			actor: "growth@example.com",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				return new URL(request.url).pathname.endsWith("/codes") && request.method === "GET"
					? Response.json({ success: true, data: [], pagination: { nextCursor: "next" } })
					: Response.json({ success: true, data: {} });
			},
		});

		await client.promotions.create({
			key: "spring/sale",
			name: "Spring sale",
			effect: {
				kind: "discount",
				discount: { type: "percent", percentOffBps: 2000, duration: "once", durationMonths: null },
			},
			codes: [{ code: "SPRING" }],
		});
		const codes = await client.promotions.listCodes("spring/sale", { active: true, limit: 10 });
		await client.promotions.deactivateCode("spring/sale", "22222222-2222-4222-8222-222222222222");
		await client.promotions.updateTerms("spring/sale", {
			name: "Spring sale 2",
			discount: { type: "percent", percentOffBps: 1500, duration: "once", durationMonths: null },
		});
		await client.promotions.archive("spring/sale");
		await client.promotions.validate("account 1", { code: "SPRING", channel: "web" });

		expect(codes).toEqual({ data: [], nextCursor: "next" });
		expect(
			calls.map(
				(call) => `${call.method} ${new URL(call.url).pathname}${new URL(call.url).search}`,
			),
		).toEqual([
			"POST /v1/admin/promotions",
			"GET /v1/admin/promotions/spring%2Fsale/codes?active=true&limit=10",
			"POST /v1/admin/promotions/spring%2Fsale/codes/22222222-2222-4222-8222-222222222222/deactivate",
			"POST /v1/admin/promotions/spring%2Fsale/terms",
			"POST /v1/admin/promotions/spring%2Fsale/archive",
			"POST /v1/billing-accounts/account%201/promotion-codes/validate",
		]);
		for (const call of calls.slice(0, 5)) {
			expect(call.headers.get("x-billing-operator-key")).toBe("operator-secret");
			expect(call.headers.get("x-billing-actor")).toBe("growth@example.com");
		}
		expect(await calls[3]?.json()).toEqual({
			name: "Spring sale 2",
			discount: { type: "percent", percentOffBps: 1500, duration: "once", durationMonths: null },
		});
		expect(calls[5]?.headers.has("x-billing-operator-key")).toBe(false);
		expect(await calls[5]?.json()).toEqual({ code: "SPRING", channel: "web" });
	});

	it("starts, reads, ends and checks trials with the project credential", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				return request.method === "GET" && new URL(request.url).pathname.endsWith("/trials")
					? Response.json({ success: true, data: [], pagination: { nextCursor: null } })
					: Response.json({ success: true, data: {} });
			},
		});
		const trialId = "33333333-3333-4333-8333-333333333333";

		await client.trials.start("account 1", { planKey: "pro", durationDays: 14 }, "start-1");
		expect(await client.trials.list("account 1", { limit: 5 })).toEqual({
			data: [],
			nextCursor: null,
		});
		await client.trials.get("account 1", trialId);
		await client.trials.end("account 1", trialId, { reason: "Converted offline" }, "end-1");
		await client.trials.eligibility("account 1", "pro");

		expect(
			calls.map(
				(call) => `${call.method} ${new URL(call.url).pathname}${new URL(call.url).search}`,
			),
		).toEqual([
			"POST /v1/billing-accounts/account%201/trials",
			"GET /v1/billing-accounts/account%201/trials?limit=5",
			`GET /v1/billing-accounts/account%201/trials/${trialId}`,
			`POST /v1/billing-accounts/account%201/trials/${trialId}/end`,
			"GET /v1/billing-accounts/account%201/trial-eligibility?planKey=pro",
		]);
		expect(calls[0]?.headers.get("idempotency-key")).toBe("start-1");
		expect(await calls[0]?.json()).toEqual({ planKey: "pro", durationDays: 14 });
		expect(calls[3]?.headers.get("idempotency-key")).toBe("end-1");
		expect(calls.some((call) => call.headers.has("x-billing-operator-key"))).toBe(false);
	});

	it("reads the gifts an account bought with a project key", async () => {
		const calls: Request[] = [];
		const gift: GiftRecord = {
			purchaseId: "44444444-4444-4444-8444-444444444444",
			productKey: "gift_12m",
			purchasedAt: "2026-10-12T12:00:00.000Z",
			reversedAt: null,
			reversalReason: null,
			codes: [
				{
					code: "K7Q2-M9XD-4TRW-P8HB-3NCF",
					status: "available",
					expiresAt: "2028-10-12T12:00:00.000Z",
					redeemedAt: null,
				},
			],
		};
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				return Response.json({ success: true, data: [gift], pagination: { nextCursor: "next" } });
			},
		});

		const page = await client.promotions.accountGifts("account 1", { limit: 10, cursor: "abc" });

		expect(page).toEqual({ data: [gift], nextCursor: "next" });
		expect(`${calls[0]?.method} ${new URL(calls[0]?.url ?? "").pathname}`).toBe(
			"GET /v1/billing-accounts/account%201/gifts",
		);
		expect(new URL(calls[0]?.url ?? "").search).toBe("?limit=10&cursor=abc");
		expect(calls[0]?.headers.has("x-billing-operator-key")).toBe(false);
	});

	it("gets a referral code, redeems one and lists an account's referrals", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				return request.url.includes("/referrals")
					? Response.json({ success: true, data: [], pagination: { nextCursor: null } })
					: Response.json({ success: true, data: { ok: true } });
			},
		});

		await client.referrals.code("account 1", "refer a friend");
		await client.referrals.redeem("account 2", { code: "K7Q2M9XD", channel: "web" });
		await client.referrals.list("account 1", { role: "referrer", limit: 5 });

		expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
			"PUT /v1/billing-accounts/account%201/referral-codes/refer%20a%20friend",
			"POST /v1/billing-accounts/account%202/referral-redemptions",
			"GET /v1/billing-accounts/account%201/referrals",
		]);
		expect(await calls[1]?.json()).toEqual({ code: "K7Q2M9XD", channel: "web" });
		expect(new URL(calls[2]?.url ?? "").search).toBe("?role=referrer&limit=5");
		expect(calls.every((call) => !call.headers.has("x-billing-operator-key"))).toBe(true);
	});

	it("redeems codes, reads the account ledger and revokes redemptions", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			operatorKey: "operator-secret",
			actor: "support@example.com",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				return request.method === "GET"
					? Response.json({ success: true, data: [], pagination: { nextCursor: null } })
					: Response.json({ success: true, data: {} });
			},
		});

		await client.promotions.redeem("account 1", { code: "LAUNCH", channel: "android" }, "redeem-1");
		const page = await client.promotions.accountRedemptions("account 1", { limit: 5 });
		await client.promotions.revokeRedemption(
			"33333333-3333-4333-8333-333333333333",
			"Fraudulent signup",
			"revoke-1",
		);

		expect(page).toEqual({ data: [], nextCursor: null });
		expect(
			calls.map(
				(call) => `${call.method} ${new URL(call.url).pathname}${new URL(call.url).search}`,
			),
		).toEqual([
			"POST /v1/billing-accounts/account%201/promotion-redemptions",
			"GET /v1/billing-accounts/account%201/promotion-redemptions?limit=5",
			"POST /v1/admin/promotion-redemptions/33333333-3333-4333-8333-333333333333/revoke",
		]);
		expect(calls[0]?.headers.get("idempotency-key")).toBe("redeem-1");
		expect(calls[0]?.headers.has("x-billing-operator-key")).toBe(false);
		expect(await calls[0]?.json()).toEqual({ code: "LAUNCH", channel: "android" });
		expect(calls[2]?.headers.get("idempotency-key")).toBe("revoke-1");
		expect(calls[2]?.headers.get("x-billing-operator-key")).toBe("operator-secret");
		expect(await calls[2]?.json()).toEqual({ reason: "Fraudulent signup" });
	});

	it("grants, revokes and debits balances with operator identity on every call", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			operatorKey: "operator-secret",
			actor: "support@example.com",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				return request.method === "GET" && !new URL(request.url).pathname.endsWith("/grant-1")
					? Response.json({ success: true, data: [], pagination: { nextCursor: null } })
					: Response.json({ success: true, data: {} });
			},
		});

		await client.adjustments.grant(
			"account 1",
			{ featureKey: "ai_credits", quantity: "25", reason: "Outage goodwill" },
			"grant-1",
		);
		const grants = await client.adjustments.grants("account 1", { limit: 5 });
		await client.adjustments.getGrant("account 1", "grant-1");
		await client.adjustments.revokeGrant("account 1", "grant-1", "Granted in error", "revoke-1");
		await client.adjustments.debit(
			"account 1",
			{ allocations: [{ allocationId: "17", quantity: "5" }], reason: "Duplicate credit" },
			"debit-1",
		);
		const debits = await client.adjustments.debits("account 1", { cursor: "next" });

		expect(grants).toEqual({ data: [], nextCursor: null });
		expect(debits).toEqual({ data: [], nextCursor: null });
		expect(
			calls.map(
				(call) => `${call.method} ${new URL(call.url).pathname}${new URL(call.url).search}`,
			),
		).toEqual([
			"POST /v1/admin/operator-grants/account%201",
			"GET /v1/admin/operator-grants/account%201?limit=5",
			"GET /v1/admin/operator-grants/account%201/grant-1",
			"POST /v1/admin/operator-grants/account%201/grant-1/revoke",
			"POST /v1/admin/administrative-debits/account%201",
			"GET /v1/admin/administrative-debits/account%201?cursor=next",
		]);
		for (const call of calls) {
			expect(call.headers.get("x-billing-operator-key")).toBe("operator-secret");
			expect(call.headers.get("x-billing-actor")).toBe("support@example.com");
		}
		expect(calls.map((call) => call.headers.get("idempotency-key"))).toEqual([
			"grant-1",
			null,
			null,
			"revoke-1",
			"debit-1",
			null,
		]);
		expect(await calls[3]?.json()).toEqual({ reason: "Granted in error" });
		expect(await calls[4]?.json()).toEqual({
			allocations: [{ allocationId: "17", quantity: "5" }],
			reason: "Duplicate credit",
		});
	});

	it("reads operator records with the operator key alone and needs an actor only for changes", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			operatorKey: "operator-secret",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				const path = new URL(request.url).pathname;
				return path.endsWith("/grant-1") || path.endsWith("/launch")
					? Response.json({ success: true, data: {} })
					: Response.json({ success: true, data: [], pagination: { nextCursor: null } });
			},
		});

		await client.adjustments.grants("account 1");
		await client.adjustments.getGrant("account 1", "grant-1");
		await client.adjustments.debits("account 1");
		await client.promotions.list();
		await client.promotions.get("launch");
		await client.promotions.listCodes("launch");
		await client.promotions.listRedemptions("launch");

		expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
			"/v1/admin/operator-grants/account%201",
			"/v1/admin/operator-grants/account%201/grant-1",
			"/v1/admin/administrative-debits/account%201",
			"/v1/admin/promotions",
			"/v1/admin/promotions/launch",
			"/v1/admin/promotions/launch/codes",
			"/v1/admin/promotions/launch/redemptions",
		]);
		for (const call of calls) {
			expect(call.method).toBe("GET");
			expect(call.headers.get("x-billing-operator-key")).toBe("operator-secret");
			expect(call.headers.has("x-billing-actor")).toBe(false);
		}

		calls.length = 0;
		await expect(
			client.adjustments.grant(
				"account 1",
				{ featureKey: "ai_credits", quantity: "25", reason: "Outage goodwill" },
				"grant-1",
			),
		).rejects.toThrow("operatorKey and actor are required for operator changes");
		await expect(
			client.adjustments.revokeGrant("account 1", "grant-1", "Error", "revoke-1"),
		).rejects.toThrow("operatorKey and actor are required for operator changes");
		await expect(client.promotions.archive("launch")).rejects.toThrow(
			"operatorKey and actor are required for operator changes",
		);
		expect(calls).toEqual([]);

		const withoutOperatorKey = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			actor: "support@example.com",
			fetch: async () => Response.json({ success: true, data: {} }),
		});
		await expect(withoutOperatorKey.adjustments.grants("account 1")).rejects.toThrow(
			"operatorKey is required for operator requests",
		);
	});

	it("uses the reviewed catalog body for preview and publication", async () => {
		const calls: Request[] = [];
		const catalog = { features: [], plans: [], topups: [], rateCards: [] };
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			operatorKey: "operator-secret",
			actor: "release@example.com",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				return Response.json({ success: true, data: {} });
			},
		});

		await client.catalog.preview({ expectedRevision: 7, catalog });
		await client.catalog.publish({
			expectedRevision: 7,
			previewToken: "preview-token",
			catalog,
		});

		expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
			"/v1/admin/catalog/preview",
			"/v1/admin/catalog/publish",
		]);
		expect(await calls[0]?.json()).toEqual({ expectedRevision: 7, catalog });
		expect(await calls[1]?.json()).toEqual({
			expectedRevision: 7,
			previewToken: "preview-token",
			catalog,
		});
		for (const call of calls) {
			expect(call.headers.get("x-billing-operator-key")).toBe("operator-secret");
			expect(call.headers.get("x-billing-actor")).toBe("release@example.com");
		}
	});

	it("reads provider capabilities and available actions with project credentials only", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			operatorKey: "operator-secret",
			actor: "support@example.com",
			fetch: async (input, init) => {
				calls.push(new Request(input, init));
				return Response.json({ success: true, data: { schemaVersion: 1 } });
			},
		});

		expect((await client.providers.capabilities()).schemaVersion).toBe(1);
		expect((await client.commercial.availableActions("account/one")).schemaVersion).toBe(1);

		expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
			"GET https://billing.example.com/v1/admin/providers/capabilities",
			"GET https://billing.example.com/v1/billing-accounts/account%2Fone/available-actions",
		]);
		for (const call of calls) {
			expect(call.headers.get("authorization")).toBe("Bearer project-secret");
			expect(call.headers.has("x-billing-operator-key")).toBe(false);
			expect(call.headers.has("x-billing-actor")).toBe(false);
		}
	});

	it("reads project-auth admin routes without the operator key, even when one is configured", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			operatorKey: "operator-secret",
			actor: "support@example.com",
			fetch: async (input, init) => {
				const request = new Request(input, init);
				calls.push(request);
				const paged = /\/(search|store-events|projection-jobs)(\?|$)/.test(request.url);
				return Response.json(
					paged
						? { success: true, data: [], pagination: { nextCursor: "next" } }
						: { success: true, data: [] },
				);
			},
		});

		await client.admin.customer("account/one");
		expect(await client.admin.searchCustomers("cus_1", { limit: 5, cursor: "c1" })).toEqual({
			data: [],
			nextCursor: "next",
		});
		await client.admin.storeEvents({
			billingAccountId: "account/one",
			processingStatus: "failed",
			limit: 10,
		});
		await client.admin.storeEvent("4d0c2e0e-5a63-4a4e-9c53-0d5f4b6f7a11");
		await client.admin.projectionJobs({ status: "failed", reason: "usage_changed", cursor: "c2" });
		await client.admin.statsSummary({ provider: "stripe", from: "2026-09-01T00:00:00.000Z" });
		await client.accounts.controls("account/one", "seat 1");
		await client.catalog.get();

		expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
			"GET https://billing.example.com/v1/admin/customers/by-billing-account/account%2Fone",
			"GET https://billing.example.com/v1/admin/customers/search?q=cus_1&limit=5&cursor=c1",
			"GET https://billing.example.com/v1/admin/store-events?billingAccountId=account%2Fone&processingStatus=failed&limit=10",
			"GET https://billing.example.com/v1/admin/store-events/4d0c2e0e-5a63-4a4e-9c53-0d5f4b6f7a11",
			"GET https://billing.example.com/v1/admin/projection-jobs?status=failed&reason=usage_changed&cursor=c2",
			"GET https://billing.example.com/v1/admin/stats/summary?provider=stripe&from=2026-09-01T00%3A00%3A00.000Z",
			"GET https://billing.example.com/v1/billing-accounts/account%2Fone/controls?entityId=seat+1",
			"GET https://billing.example.com/v1/catalog",
		]);
		for (const call of calls) {
			expect(call.headers.get("authorization")).toBe("Bearer project-secret");
			expect(call.headers.has("x-billing-operator-key")).toBe(false);
			expect(call.headers.has("x-billing-actor")).toBe(false);
			expect(call.url).not.toContain("includeRawPayload");
		}
	});

	it("carries the rate-limit reset time and retry delay on a 429 and nowhere else", async () => {
		const responses = [
			new Response(
				JSON.stringify({
					success: false,
					error: { code: "RATE_LIMITED", message: "Too many requests" },
				}),
				{
					status: 429,
					headers: {
						"content-type": "application/json",
						"ratelimit-reset": "2026-09-21T10:00:30.000Z",
						"retry-after": "30",
					},
				},
			),
			new Response(
				JSON.stringify({ success: false, error: { code: "NOT_FOUND", message: "Missing" } }),
				{
					status: 404,
					headers: {
						"content-type": "application/json",
						"ratelimit-reset": "2026-09-21T10:00:30.000Z",
						"retry-after": "30",
					},
				},
			),
		];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project-secret",
			fetch: async () => responses.shift() as Response,
		});

		const limited = await client.admin.projectionJobs().catch((error: unknown) => error);
		expect(limited).toBeInstanceOf(BillingApiError);
		expect((limited as BillingApiError).code).toBe("RATE_LIMITED");
		expect((limited as BillingApiError).rateLimitResetAt).toBe("2026-09-21T10:00:30.000Z");
		expect((limited as BillingApiError).retryAfterSeconds).toBe(30);

		const missing = await client.admin.customer("unknown").catch((error: unknown) => error);
		expect(missing).toBeInstanceOf(BillingApiError);
		expect("rateLimitResetAt" in (missing as BillingApiError)).toBe(false);
		expect("retryAfterSeconds" in (missing as BillingApiError)).toBe(false);
	});
	it("links Apple offers with operator identity and refreshes account signatures with idempotency", async () => {
		const calls: Request[] = [];
		const client = new BillingClient({
			baseUrl: "https://billing.example.com",
			apiKey: "project",
			operatorKey: "operator",
			actor: "merchant",
			fetch: async (input, init) => {
				calls.push(new Request(input, init));
				return Response.json({ success: true, data: {} });
			},
		});
		await client.promotions.linkAppleOffer("spring sale", {
			objectKind: "apple_promotional_offer",
			productExternalId: "monthly",
			offerIdentifier: "spring",
		});
		await client.promotions.retireAppleOffer("spring sale", "offer-id");
		await client.promotions.refreshAppleSignature("account 1", "redemption-id", "refresh-1");
		expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
			"/v1/admin/promotions/spring%20sale/apple-offers",
			"/v1/admin/promotions/spring%20sale/apple-offers/offer-id/retire",
			"/v1/billing-accounts/account%201/promotion-redemptions/redemption-id/apple-signatures",
		]);
		expect(calls[0]?.headers.has("x-billing-operator-key")).toBe(true);
		expect(calls[2]?.headers.has("x-billing-operator-key")).toBe(false);
		expect(calls[2]?.headers.get("idempotency-key")).toBe("refresh-1");
	});
});
