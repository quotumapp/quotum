import { describe, expect, it } from "bun:test";
import {
	type ApprovalDisclosureInput,
	changeDisclosureKinds,
	disclosureMatchesApproval,
	parseApprovalDisclosure,
} from "../../../src/platform/mcp/change-disclosure";

const hostedCheckoutUrl = "https://checkout.stripe.test/session/cs_synthetic_1";
const hostedSetupUrl = "https://checkout.stripe.test/setup/cs_setup_synthetic_1";

function approval(
	overrides: Partial<ApprovalDisclosureInput> & Pick<ApprovalDisclosureInput, "disclosure">,
): ApprovalDisclosureInput {
	return {
		registry: "billing",
		action: "commercial.execute",
		previewBody: { intent: { kind: "checkout_product", productKey: "credits" } },
		result: { status: 200, body: { success: true, data: { kind: "checkout", duplicate: false } } },
		...overrides,
	};
}

describe("MCP approval disclosures", () => {
	it("declares only credential, webhookSecret and hostedUrl and parses unsupported kinds closed", () => {
		expect(changeDisclosureKinds).toEqual(["credential", "webhookSecret", "hostedUrl"]);
		expect(parseApprovalDisclosure({ kind: "credential", value: "synthetic-credential" })).toEqual({
			kind: "credential",
			value: "synthetic-credential",
		});
		expect(
			parseApprovalDisclosure({ kind: "webhookSecret", value: "whsec_synthetic_1" })?.kind,
		).toBe("webhookSecret");
		expect(parseApprovalDisclosure({ kind: "hostedUrl", value: hostedCheckoutUrl })?.kind).toBe(
			"hostedUrl",
		);
		for (const value of [
			undefined,
			null,
			"credential",
			[],
			{},
			{ kind: "projectionSecret", value: "synthetic-rejected" },
			{ kind: "credential", value: "" },
			{ kind: "credential", value: 7 },
			{ kind: "credential", value: "x".repeat(16_385) },
			{ kind: "hostedUrl", value: "http://checkout.stripe.test/session/cs_1" },
			{ kind: "hostedUrl", value: `${hostedCheckoutUrl}?with space` },
			{ kind: "hostedUrl", value: "https://user:pass@checkout.stripe.test/session/cs_1" },
			{ kind: "hostedUrl", value: "https://checkout.stripe.test\\session\\cs_1" },
			{ kind: "hostedUrl", value: "javascript:alert(1)" },
		])
			expect(parseApprovalDisclosure(value)).toBeUndefined();
	});

	it("matches credentials only for the native rotate action and matching sanitized access", () => {
		const previewBody = { access: "full" };
		const result = { status: 200, body: { success: true, data: { access: "full" } } };
		const disclosure = { kind: "credential" as const, value: "synthetic-credential" };
		expect(
			disclosureMatchesApproval({
				registry: "management",
				action: "credentials.rotate",
				previewBody,
				result,
				disclosure,
			}),
		).toBe(true);
		expect(
			disclosureMatchesApproval({
				registry: "management",
				action: "credentials.rotate",
				previewBody: { access: "read_only" },
				result: { status: 200, body: { success: true, data: { access: "read_only" } } },
				disclosure,
			}),
		).toBe(true);
		for (const input of [
			approval({
				registry: "billing",
				action: "credentials.rotate",
				previewBody,
				result,
				disclosure,
			}),
			approval({
				registry: "management",
				action: "credentials.revoke",
				previewBody,
				result,
				disclosure,
			}),
			approval({
				registry: "management",
				action: "credentials.rotate",
				previewBody: { access: "read_only" },
				result,
				disclosure,
			}),
			approval({
				registry: "management",
				action: "credentials.rotate",
				previewBody: { access: "full", extra: true },
				result,
				disclosure,
			}),
			approval({
				registry: "management",
				action: "credentials.rotate",
				previewBody,
				result: { status: 200, body: { success: true, data: { access: "full", extra: true } } },
				disclosure,
			}),
			approval({
				registry: "management",
				action: "credentials.rotate",
				previewBody,
				result: { status: 409, body: { success: true, data: { access: "full" } } },
				disclosure,
			}),
			approval({
				registry: "management",
				action: "credentials.rotate",
				previewBody,
				result: { status: 200, body: { success: true, data: { access: "full" } } },
				disclosure: { kind: "webhookSecret", value: "whsec_synthetic_wrong_kind" },
			}),
		])
			expect(disclosureMatchesApproval(input)).toBe(false);
	});

	it("matches webhook secrets only for fresh sanitized create and rotate results", () => {
		const result = {
			status: 201,
			body: {
				success: true,
				data: {
					duplicate: false,
					secret: null,
					secretDisclosed: false,
					endpoint: { id: "endpoint-synthetic" },
				},
			},
		};
		const disclosure = { kind: "webhookSecret" as const, value: "whsec_synthetic_1" };
		for (const [action, previewBody] of [
			["webhooks.endpoints.create", { url: "https://hooks.example.test/events" }],
			["webhooks.endpoints.rotate-secret", { overlapHours: 0 }],
		] as const)
			expect(
				disclosureMatchesApproval({
					registry: "billing",
					action,
					previewBody,
					result,
					disclosure,
				}),
			).toBe(true);
		for (const input of [
			approval({
				registry: "billing",
				action: "webhooks.endpoints.update",
				previewBody: { url: "https://hooks.example.test/events" },
				result,
				disclosure,
			}),
			approval({
				registry: "management",
				action: "webhooks.endpoints.create",
				previewBody: { url: "https://hooks.example.test/events" },
				result,
				disclosure,
			}),
			approval({
				registry: "billing",
				action: "webhooks.endpoints.create",
				previewBody: null,
				result,
				disclosure,
			}),
			approval({
				registry: "billing",
				action: "webhooks.endpoints.create",
				previewBody: { url: "https://hooks.example.test/events" },
				result: {
					...result,
					body: { success: true, data: { ...result.body.data, duplicate: true } },
				},
				disclosure,
			}),
			approval({
				registry: "billing",
				action: "webhooks.endpoints.create",
				previewBody: { url: "https://hooks.example.test/events" },
				result: {
					...result,
					body: { success: true, data: { ...result.body.data, secret: "failed" } },
				},
				disclosure,
			}),
			approval({
				registry: "billing",
				action: "webhooks.endpoints.create",
				previewBody: { url: "https://hooks.example.test/events" },
				result: {
					...result,
					body: { success: true, data: { ...result.body.data, secretDisclosed: true } },
				},
				disclosure,
			}),
			approval({
				registry: "billing",
				action: "webhooks.endpoints.create",
				previewBody: { url: "https://hooks.example.test/events" },
				result: {
					...result,
					body: { success: true, data: { ...result.body.data, endpoint: null } },
				},
				disclosure,
			}),
			approval({
				registry: "billing",
				action: "webhooks.endpoints.create",
				previewBody: { url: "https://hooks.example.test/events" },
				result: { ...result, status: 302 },
				disclosure,
			}),
		])
			expect(disclosureMatchesApproval(input)).toBe(false);
	});

	it("matches hosted URLs only for hosted checkout or setup intents and fresh matching result kinds", () => {
		const disclosure = { kind: "hostedUrl" as const, value: hostedCheckoutUrl };
		const checkoutResult = {
			status: 200,
			body: { success: true, data: { kind: "checkout", duplicate: false } },
		};
		const setupResult = {
			status: 201,
			body: {
				success: true,
				data: {
					kind: "payment_setup",
					setupId: "setup-synthetic",
					status: "awaiting_customer",
					expiresAt: "2099-01-01T00:00:00.000Z",
					reused: false,
					plan: null,
				},
			},
		};
		for (const [previewBody, result] of [
			[{ intent: { kind: "checkout_plan", planKey: "pro", uiMode: "hosted" } }, checkoutResult],
			[{ intent: { kind: "checkout_product", productKey: "credits" } }, checkoutResult],
			[{ intent: { kind: "setup_payment", currency: "usd" } }, setupResult],
		] as const)
			expect(
				disclosureMatchesApproval({
					registry: "billing",
					action: "commercial.execute",
					previewBody,
					result,
					disclosure,
				}),
			).toBe(true);
		for (const input of [
			approval({
				registry: "management",
				action: "commercial.execute",
				disclosure,
			}),
			approval({ action: "catalog.publish", disclosure }),
			approval({
				previewBody: {
					intent: { kind: "checkout_product", productKey: "credits", uiMode: "embedded" },
				},
				disclosure,
			}),
			approval({
				previewBody: {
					intent: {
						kind: "checkout_product",
						productKey: "credits",
						successUrl: "https://caller.example.test/return",
					},
				},
				disclosure,
			}),
			approval({
				previewBody: {
					intent: {
						kind: "setup_payment",
						currency: "usd",
						cancelUrl: "https://caller.example.test/cancel",
					},
				},
				result: setupResult,
				disclosure,
			}),
			approval({
				previewBody: {
					intent: {
						kind: "subscription_change",
						externalSubscriptionId: "sub-synthetic",
						targetPlanKey: "pro",
					},
				},
				disclosure,
			}),
			approval({ previewBody: { intent: { kind: "setup_payment", currency: "usd" } }, disclosure }),
			approval({
				previewBody: { intent: { kind: "checkout_product", productKey: "credits" } },
				result: setupResult,
				disclosure,
			}),
			approval({
				result: {
					status: 200,
					body: { success: true, data: { kind: "checkout", duplicate: true } },
				},
				disclosure,
			}),
			approval({
				previewBody: { intent: { kind: "setup_payment", currency: "usd" } },
				result: {
					...setupResult,
					body: { success: true, data: { ...setupResult.body.data, reused: true } },
				},
				disclosure,
			}),
			approval({
				result: {
					status: 200,
					body: {
						success: true,
						data: { kind: "checkout", duplicate: false, url: hostedCheckoutUrl },
					},
				},
				disclosure,
			}),
			approval({
				previewBody: { intent: { kind: "setup_payment", currency: "usd" } },
				result: {
					...setupResult,
					body: { success: true, data: { ...setupResult.body.data, url: hostedSetupUrl } },
				},
				disclosure,
			}),
			approval({
				result: {
					status: 409,
					body: { success: true, data: { kind: "checkout", duplicate: false } },
				},
				disclosure,
			}),
			approval({
				result: { status: 200, body: { success: false, data: { kind: "checkout" } } },
				disclosure,
			}),
			approval({
				disclosure: { kind: "webhookSecret", value: "whsec_synthetic_wrong_kind" },
			}),
		])
			expect(disclosureMatchesApproval(input)).toBe(false);
	});
});
