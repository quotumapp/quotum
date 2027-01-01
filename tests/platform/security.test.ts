import { describe, expect, it } from "bun:test";
import { billingOperation } from "../../src/platform/application/billing-port";
import { merchantBillingRoute, withheldSecret } from "../../src/platform/billing";
import { loadMerchantConfig } from "../../src/platform/config";
import {
	assertCsrf,
	CSRF_COOKIE,
	canProposeBillingChanges,
	capabilitiesFor,
	idempotencyKey,
	maskEmail,
	randomToken,
	safeReturnTo,
	secureEqual,
	sessionCookie,
	tokenHash,
} from "../../src/platform/security";
import { actionCapability, canonicalJson, mutationTarget } from "../../src/platform/step-up";

describe("customer permissions", () => {
	it("keeps the admin route and recovery approval for schedule retries", () => {
		const id = crypto.randomUUID();
		for (const env of ["sandbox", "production"] as const) {
			const route = merchantBillingRoute(
				"POST",
				`/api/billing/admin/billing-accounts/acct/schedule-operations/${id}/retry`,
				env,
			);
			expect(route).toMatchObject({
				capability: "operations.recover",
				action: "operations.recover",
				sensitive: true,
				readOnly: false,
			});
			expect(billingOperation("POST", route?.path ?? "")).toEqual({
				operation: "schedules.retry",
				parameters: ["acct", id],
			});
		}
	});
	it("requires operator access to billing details and step-up for production edits", () => {
		const root = "/api/billing/admin/billing-accounts/customer";
		for (const [method, suffix] of [
			["PATCH", ""],
			["PUT", ""],
			["POST", "/entities"],
			["PATCH", "/entities/workspace"],
			["PUT", "/invoice-preferences"],
		] as const) {
			expect(merchantBillingRoute(method, root + suffix, "production")).toMatchObject({
				capability: "operations.write",
				sensitive: true,
				action: "operations.write",
			});
			expect(merchantBillingRoute(method, root + suffix, "sandbox")).toMatchObject({
				capability: "operations.write",
				sensitive: false,
			});
		}
		expect(merchantBillingRoute("GET", `${root}/invoice-preferences`, "production")).toMatchObject({
			capability: "operations.write",
			readOnly: true,
		});
	});
});
describe("merchant security boundaries", () => {
	it("uses unpredictable opaque tokens and keyed hashes", () => {
		const first = randomToken();
		const second = randomToken();
		expect(first).toHaveLength(43);
		expect(first).not.toBe(second);
		expect(tokenHash(first, "a")).not.toBe(tokenHash(first, "b"));
		expect(tokenHash(first, "a")).toHaveLength(64);
		expect(secureEqual(first, first)).toBe(true);
		expect(secureEqual(first, second)).toBe(false);
		expect(secureEqual(first, "")).toBe(false);
	});
	it("requires exact origin plus matching CSRF cookie/header", () => {
		const csrf = randomToken();
		const headers = {
			origin: "https://app.quotum.dev",
			cookie: `${CSRF_COOKIE}=${csrf}`,
			"x-csrf-token": csrf,
		};
		expect(() =>
			assertCsrf(
				new Request("https://app.quotum.dev/action", { method: "POST", headers }),
				"https://app.quotum.dev",
			),
		).not.toThrow();
		for (const [changed, code] of [
			[{ origin: "https://app.quotum.dev.evil.test" }, "ORIGIN_REJECTED"],
			[{ "x-csrf-token": "different" }, "CSRF_REJECTED"],
			[{ cookie: "" }, "CSRF_REJECTED"],
		] as const)
			expect(() =>
				assertCsrf(
					new Request("https://app.quotum.dev/action", {
						method: "POST",
						headers: { ...headers, ...changed },
					}),
					"https://app.quotum.dev",
				),
			).toThrow(expect.objectContaining({ code, status: 403 }));
		expect(sessionCookie("opaque")).toContain(
			"__Host-quotum_session=opaque; Path=/; HttpOnly; Secure; SameSite=Lax",
		);
	});
	it("only preserves approved local return paths", () => {
		expect(safeReturnTo("/orgs/acme/projects/example/sandbox/customers?q=test%40example.com")).toBe(
			"/orgs/acme/projects/example/sandbox/customers?q=test%40example.com",
		);
		expect(safeReturnTo("/orgs/acme/projects/example/sandbox/customers?q=test")).toBe(
			"/orgs/acme/projects/example/sandbox/customers?q=test",
		);
		// The organizations list and one organization's overview, which names its organization.
		expect(safeReturnTo("/organizations")).toBe("/organizations");
		expect(safeReturnTo("/organization?organization=acme")).toBe("/organization?organization=acme");
		for (const value of [
			"https://evil.test",
			"//evil.test",
			"/\\evil.test",
			"/%2f%2fevil.test",
			"/api/auth/sign-out",
			"/sign-in",
			"javascript:alert(1)",
			"/team\r\nlocation:evil",
			null,
		])
			expect(safeReturnTo(value)).toBe("/");
	});
	it("enforces role-specific capabilities", () => {
		expect(capabilitiesFor("Viewer")).toEqual(["billing.read"]);
		expect(capabilitiesFor("Operator")).toContain("operations.recover");
		expect(capabilitiesFor("Operator")).not.toContain("catalog.author");
		expect(capabilitiesFor("Developer")).toContain("catalog.publish.sandbox");
		expect(capabilitiesFor("Developer")).not.toContain("catalog.publish.production");
		for (const role of ["Owner", "Admin"] as const)
			expect(capabilitiesFor(role)).toContain("catalog.publish.production");
	});
	it("lets every role but Viewer connect an MCP client that proposes changes", () => {
		expect(canProposeBillingChanges("Viewer")).toBe(false);
		for (const role of ["Owner", "Admin", "Developer", "Operator"] as const)
			expect(canProposeBillingChanges(role)).toBe(true);
	});
	it("requires merchant idempotency keys of 8 to 128 safe characters", () => {
		const request = (key: string) =>
			new Request("https://app.example.test/api/platform/projects", {
				method: "POST",
				headers: { "idempotency-key": key },
			});
		for (const key of ["a".repeat(8), "a".repeat(128), "order-1._:key"])
			expect(idempotencyKey(request(key))).toBe(key);
		for (const key of ["a".repeat(7), "a".repeat(129), "with space", "slash/key!"])
			expect(() => idempotencyKey(request(key)), key).toThrow(
				expect.objectContaining({ code: "IDEMPOTENCY_KEY_REQUIRED" }),
			);
	});
	it("binds confirmation to the canonical payload and HTTP method/path", () => {
		expect(canonicalJson({ b: 2, a: [1, { z: null }] })).toBe('{"a":[1,{"z":null}],"b":2}');
		let deep: unknown = 0;
		for (let depth = 0; depth < 50_000; depth += 1) deep = [deep];
		expect(canonicalJson(deep)).toHaveLength(100_001);
		expect(mutationTarget("POST", "/api/billing/x", deep)).toMatch(
			/^POST \/api\/billing\/x [a-f0-9]{64}$/,
		);
		expect(mutationTarget("POST", "/api/billing/admin/catalog/publish", { b: 2, a: 1 })).toBe(
			mutationTarget("POST", "/api/billing/admin/catalog/publish", { a: 1, b: 2 }),
		);
		expect(mutationTarget("POST", "/api/billing/admin/catalog/publish", { a: 1 })).not.toBe(
			mutationTarget("POST", "/api/billing/admin/catalog/publish", { a: 2 }),
		);
	});
	it("exposes project usage events to merchants as a billing read", () => {
		for (const environment of ["sandbox", "production"] as const) {
			expect(
				merchantBillingRoute("GET", "/api/billing/admin/usage-events", environment),
			).toMatchObject({ capability: "billing.read", sensitive: false });
		}
	});
	it("exposes invoice reads to merchants as billing reads and nothing else under invoices", () => {
		const invoiceId = "0198f2a4-6b1c-7a3e-8d5f-123456789abc";
		for (const environment of ["sandbox", "production"] as const) {
			expect(
				merchantBillingRoute(
					"GET",
					"/api/billing/admin/billing-accounts/acct_1/invoices",
					environment,
				),
			).toEqual({
				path: "/v1/billing-accounts/acct_1/invoices",
				readOnly: true,
				capability: "billing.read",
				action: null,
				sensitive: false,
			});
			expect(
				merchantBillingRoute(
					"GET",
					`/api/billing/admin/billing-accounts/acct_1/invoices/${invoiceId}`,
					environment,
				),
			).toMatchObject({ readOnly: true, capability: "billing.read" });
		}
		expect(billingOperation("GET", "/v1/billing-accounts/acct%201/invoices")).toEqual({
			operation: "account.invoices",
			parameters: ["acct 1"],
		});
		expect(billingOperation("GET", `/v1/billing-accounts/acct_1/invoices/${invoiceId}`)).toEqual({
			operation: "account.invoice",
			parameters: ["acct_1", invoiceId],
		});
		expect(
			merchantBillingRoute(
				"POST",
				"/api/billing/admin/billing-accounts/acct_1/invoices",
				"sandbox",
			),
		).toBeNull();
		for (const path of [
			"/api/billing/admin/billing-accounts/acct_1/invoices/in_1",
			`/api/billing/admin/billing-accounts/acct_1/invoices/${invoiceId}/pay`,
			"/api/billing/admin/billing-accounts/acct_1/invoices/",
		])
			expect(merchantBillingRoute("GET", path, "sandbox")).toBeNull();
	});
	it("marks the admitted read-only POST explicitly without relaxing audited previews", () => {
		for (const environment of ["sandbox", "production"] as const) {
			expect(
				merchantBillingRoute(
					"POST",
					"/api/billing/admin/billing-accounts/account/usage/check",
					environment,
				),
			).toMatchObject({ readOnly: true, capability: "billing.read", action: null });
			expect(
				merchantBillingRoute("POST", "/api/billing/admin/catalog/preview", environment),
			).toMatchObject({ readOnly: false, capability: "catalog.author" });
			expect(
				merchantBillingRoute(
					"POST",
					"/api/billing/admin/billing-accounts/account/commercial-actions/preview",
					environment,
				),
			).toMatchObject({ readOnly: false, capability: "operations.write" });
		}
	});
	it("exposes the capability reads to merchants as billing reads", () => {
		for (const environment of ["sandbox", "production"] as const) {
			expect(
				merchantBillingRoute("GET", "/api/billing/admin/providers/capabilities", environment),
			).toEqual({
				path: "/v1/admin/providers/capabilities",
				readOnly: true,
				capability: "billing.read",
				action: null,
				sensitive: false,
			});
			expect(
				merchantBillingRoute(
					"GET",
					"/api/billing/admin/billing-accounts/acct_1/available-actions",
					environment,
				),
			).toEqual({
				path: "/v1/billing-accounts/acct_1/available-actions",
				readOnly: true,
				capability: "billing.read",
				action: null,
				sensitive: false,
			});
		}
		expect(billingOperation("GET", "/v1/admin/providers/capabilities")).toEqual({
			operation: "providers.capabilities",
			parameters: [],
		});
		expect(billingOperation("GET", "/v1/billing-accounts/acct%201/available-actions")).toEqual({
			operation: "account.actions",
			parameters: ["acct 1"],
		});
		// A malformed escape is the caller's error, as on /v1, never an unexpected failure.
		for (const segment of ["%E0%A4%A", "%ZZ", "%"])
			expect(() =>
				billingOperation("GET", `/v1/billing-accounts/${segment}/available-actions`),
			).toThrow(
				expect.objectContaining({ code: "INVALID_REQUEST", status: 400 }) as unknown as Error,
			);
		for (const path of [
			"/api/billing/admin/providers/capabilities",
			"/api/billing/admin/billing-accounts/acct_1/available-actions",
		])
			expect(merchantBillingRoute("POST", path, "sandbox")).toBeNull();
		for (const path of [
			"/api/billing/admin/providers/capabilities/stripe",
			"/api/billing/admin/providers",
			"/api/billing/admin/billing-accounts/acct_1/available-actions/extra",
			"/api/billing/billing-accounts/acct_1/available-actions",
		])
			expect(merchantBillingRoute("GET", path, "sandbox")).toBeNull();
	});
	it("guards the payment setup session read as a write, because it exposes an actionable link", () => {
		for (const environment of ["sandbox", "production"] as const) {
			expect(
				merchantBillingRoute(
					"GET",
					"/api/billing/admin/billing-accounts/acct_1/payment-setup-sessions/cs_1",
					environment,
				),
			).toEqual({
				path: "/v1/billing-accounts/acct_1/payment-setup-sessions/cs_1",
				readOnly: false,
				capability: "operations.write",
				action: null,
				sensitive: false,
			});
		}
		expect(
			billingOperation("GET", "/v1/billing-accounts/acct%201/payment-setup-sessions/cs_1"),
		).toEqual({ operation: "account.payment-setup", parameters: ["acct 1", "cs_1"] });
		for (const path of [
			"/api/billing/admin/billing-accounts/acct_1/payment-setup-sessions",
			"/api/billing/admin/billing-accounts/acct_1/payment-setup-sessions/cs_1/extra",
		])
			expect(merchantBillingRoute("GET", path, "sandbox")).toBeNull();
		expect(
			merchantBillingRoute(
				"POST",
				"/api/billing/admin/billing-accounts/acct_1/payment-setup-sessions/cs_1",
				"sandbox",
			),
		).toBeNull();
	});

	it("limits checkout permission changes to catalog publishers with production step-up", () => {
		const path = "/api/billing/admin/catalog/self-service";
		for (const env of ["sandbox", "production"] as const) {
			expect(merchantBillingRoute("GET", path, env)?.readOnly).toBe(true);
			const publish = merchantBillingRoute("POST", "/api/billing/admin/catalog/publish", env);
			expect(merchantBillingRoute("POST", path, env)).toMatchObject({
				action: "catalog.publish",
				capability: publish?.capability,
				sensitive: env === "production",
			});
			expect(
				merchantBillingRoute(
					"POST",
					"/api/billing/admin/billing-accounts/acme/plan-checkouts/orders/reconcile",
					env,
				),
			).toBeNull();
		}
	});
	it("does not expose global reconciliation or provider routes to merchants", () => {
		for (const path of [
			"/api/billing/admin/reconciliation/subscriptions/run",
			"/api/billing/projects/foo/webhooks/stripe",
			"/api/billing/admin/customers/%2e%2e",
			"/api/billing/admin/catalog/publish/extra",
		])
			expect(merchantBillingRoute("POST", path, "production")).toBeNull();
		expect(
			merchantBillingRoute("POST", "/api/billing/admin/catalog/publish", "production")?.sensitive,
		).toBe(true);
		expect(
			merchantBillingRoute("POST", "/api/billing/admin/catalog/publish", "sandbox")?.sensitive,
		).toBe(false);
		expect(
			merchantBillingRoute(
				"GET",
				"/api/billing/admin/billing-accounts/customer/controls",
				"sandbox",
			)?.path,
		).toBe("/v1/billing-accounts/customer/controls");
	});
	it("maps promotion management to read and audited write capabilities", () => {
		for (const path of [
			"/api/billing/admin/promotions",
			"/api/billing/admin/promotions/spring-sale",
			"/api/billing/admin/promotions/spring-sale/codes",
			"/api/billing/admin/promotions/spring-sale/redemptions",
			"/api/billing/admin/billing-accounts/acct_1/promotion-redemptions",
			"/api/billing/admin/billing-accounts/acct_1/referrals",
		])
			expect(merchantBillingRoute("GET", path, "production")).toMatchObject({
				capability: "billing.read",
				sensitive: false,
			});
		for (const path of [
			"/api/billing/admin/promotions",
			"/api/billing/admin/promotions/spring-sale/archive",
			"/api/billing/admin/promotions/spring-sale/terms",
			"/api/billing/admin/promotions/spring-sale/provider-sync",
			"/api/billing/admin/promotions/spring-sale/codes",
			"/api/billing/admin/promotions/spring-sale/codes/22222222-2222-4222-8222-222222222222/deactivate",
			"/api/billing/admin/promotion-redemptions/33333333-3333-4333-8333-333333333333/revoke",
		]) {
			expect(merchantBillingRoute("POST", path, "production")).toMatchObject({
				capability: "operations.write",
				action: "operations.write",
				sensitive: true,
				path: path.replace("/api/billing/", "/v1/"),
			});
			expect(merchantBillingRoute("POST", path, "sandbox")?.sensitive).toBe(false);
		}
		for (const path of [
			"/api/billing/admin/promotions/spring-sale/redemptions",
			"/api/billing/admin/promotions/spring-sale/codes/extra/segments/deactivate",
			"/api/billing/admin/promotions/spring-sale/codes/abc/deactivate/extra",
			"/api/billing/admin/billing-accounts/acct_1/promotion-redemptions",
			"/api/billing/admin/promotion-redemptions/a/b/revoke",
		])
			expect(merchantBillingRoute("POST", path, "sandbox")).toBeNull();
		expect(
			merchantBillingRoute("GET", "/api/billing/admin/promotions/a/codes/b", "sandbox"),
		).toBeNull();
	});
	it("gates webhook endpoints like the projection connection", () => {
		const endpoint = "/api/billing/admin/webhook-endpoints/11111111-1111-4111-8111-111111111111";
		const delivery = "/api/billing/admin/webhook-deliveries/22222222-2222-4222-8222-222222222222";
		for (const path of [
			"/api/billing/admin/webhook-endpoints",
			endpoint,
			"/api/billing/admin/webhook-deliveries",
			"/api/billing/admin/webhook-event-types",
		])
			for (const environment of ["sandbox", "production"] as const)
				expect(merchantBillingRoute("GET", path, environment)).toMatchObject({
					readOnly: true,
					capability: "billing.read",
					sensitive: false,
					path: path.replace("/api/billing/", "/v1/"),
				});
		const writes: [string, string, boolean][] = [
			["POST", "/api/billing/admin/webhook-endpoints", true],
			["PATCH", endpoint, false],
			["DELETE", endpoint, false],
			["POST", `${endpoint}/rotate-secret`, true],
			["POST", `${endpoint}/test`, false],
			["POST", `${endpoint}/replay`, false],
			["POST", `${delivery}/retry`, false],
		];
		for (const [method, path, discloses] of writes) {
			expect(merchantBillingRoute(method, path, "sandbox")).toMatchObject({
				readOnly: false,
				capability: "sandbox.configure",
				action: "webhooks.manage",
				sensitive: false,
			});
			const production = merchantBillingRoute(method, path, "production");
			expect(production).toMatchObject({
				capability: "production.connections.manage",
				action: "webhooks.manage",
				sensitive: true,
				path: path.replace("/api/billing/", "/v1/"),
			});
			expect(production?.disclosesSecret ?? false).toBe(discloses);
			expect(billingOperation(method, production?.path ?? "")).not.toBeNull();
		}
		expect(capabilitiesFor("Developer")).toContain("sandbox.configure");
		expect(capabilitiesFor("Developer")).not.toContain("production.connections.manage");
		for (const [method, path] of [
			["PUT", endpoint],
			["PATCH", "/api/billing/admin/webhook-endpoints"],
			["DELETE", `${endpoint}/test`],
			["POST", "/api/billing/admin/webhook-endpoints/not-a-uuid/test"],
			["POST", `${endpoint}/rotate-secret/extra`],
			["POST", "/api/billing/admin/webhook-deliveries"],
			["POST", "/api/billing/admin/webhook-event-types"],
		] as const)
			expect(merchantBillingRoute(method, path, "sandbox")).toBeNull();
		expect(
			merchantBillingRoute("GET", "/api/billing/admin/webhook-endpoints/not-a-uuid", "sandbox"),
		).toBeNull();
	});
	it("answers a repeat of a disclosing webhook write without the secret", () => {
		const endpoint = { id: "11111111-1111-4111-8111-111111111111", url: "https://hooks.test" };
		const disclosed = {
			status: 201,
			body: {
				success: true,
				data: { duplicate: false, endpoint, secret: "whsec_c2VjcmV0", secretDisclosed: true },
			},
		};
		const stored = withheldSecret(disclosed);
		expect(stored).toEqual({
			status: 200,
			body: {
				success: true,
				data: { duplicate: true, endpoint, secret: null, secretDisclosed: false },
			},
		});
		expect(JSON.stringify(stored)).not.toContain("whsec_");
		// The live answer is left as it was.
		expect(disclosed.body.data.secret).toBe("whsec_c2VjcmV0");
		const refused = {
			status: 409,
			body: { success: false, error: { code: "WEBHOOK_ENDPOINT_LIMIT_REACHED" } },
		};
		expect(withheldSecret(refused)).toBe(refused);
	});
	it("binds webhook step-up grants to the connection capabilities and billing requests", () => {
		expect(actionCapability("webhooks.manage", "sandbox")).toBe("sandbox.configure");
		expect(actionCapability("webhooks.manage", "production")).toBe("production.connections.manage");
		expect(
			mutationTarget(
				"PATCH",
				"/api/billing/admin/webhook-endpoints/11111111-1111-4111-8111-111111111111",
				{ enabled: false },
			),
		).toMatch(/^PATCH \/api\/billing\/admin\/webhook-endpoints\/[0-9a-f-]{36} [a-f0-9]{64}$/);
	});
	it("requires merchant configuration everywhere and rejects draft signup policies", () => {
		expect(() => loadMerchantConfig({})).toThrow("MERCHANT_ORIGIN is required in production");
		expect(() => loadMerchantConfig({ BILLING_ENV: "test" })).toThrow(
			"QUOTUM_AUTH_SECRET is required",
		);
		expect(() => loadMerchantConfig({ BILLING_ENV: "development" })).toThrow(
			"QUOTUM_AUTH_SECRET is required",
		);
		expect(
			loadMerchantConfig({
				BILLING_ENV: "test",
				QUOTUM_AUTH_SECRET: "test-secret-that-is-at-least-32-characters",
				MERCHANT_TERMS_VERSION: "test-2026-09-10",
				MERCHANT_PRIVACY_VERSION: "test-2026-09-10",
			}),
		).toMatchObject({ signupEnabled: true, testMode: true, email: null });
		expect(() =>
			loadMerchantConfig({
				MERCHANT_ORIGIN: "https://app.example.com",
				MERCHANT_PUBLIC_URL: "https://example.com",
				QUOTUM_AUTH_SECRET: "test-secret-that-is-at-least-32-characters",
				MERCHANT_TERMS_VERSION: "2026-09-01",
				MERCHANT_PRIVACY_VERSION: "2026-09-01",
			}),
		).toThrow("QUOTUM_EMAIL_PROVIDER is required");
		expect(() =>
			loadMerchantConfig({
				MERCHANT_ORIGIN: "https://app.example.com",
				MERCHANT_PUBLIC_URL: "https://example.com",
				QUOTUM_AUTH_SECRET: "test-secret-that-is-at-least-32-characters",
				MERCHANT_SIGNUP_ENABLED: "true",
				MERCHANT_TERMS_VERSION: "draft-2026-09-05",
				MERCHANT_PRIVACY_VERSION: "draft-2026-09-05",
			}),
		).toThrow("Approve legal versions");
		expect(maskEmail("merchant@example.com")).toBe("m***@example.com");
	});
});
it("resolves invoice operations with production step-up only for execution", () => {
	for (const environment of ["sandbox", "production"] as const) {
		const base = "/api/billing/admin/billing-accounts/acct%201/invoice-actions";
		for (const [method, path, operation] of [
			["GET", "/api/billing/admin/invoices", "invoices.list"],
			["GET", "/api/billing/admin/invoice-templates", "invoices.templates"],
			["POST", `${base}/preview`, "invoices.preview"],
			["POST", base, "invoices.execute"],
		] as const) {
			const route = merchantBillingRoute(method, path, environment);
			expect(route?.capability).toBe(method === "GET" ? "billing.read" : "operations.write");
			expect(route?.sensitive).toBe(
				operation === "invoices.execute" && environment === "production",
			);
			expect(billingOperation(method, route?.path ?? "")).toEqual({
				operation,
				parameters: method === "POST" ? ["acct 1"] : [],
			});
		}
		expect(merchantBillingRoute("GET", base, environment)).toBeNull();
	}
});
