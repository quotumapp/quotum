import { describe, expect, it, spyOn } from "bun:test";
import Ajv from "ajv/dist/2020";
import { z } from "zod";
import { commercialActionPreviewBodySchema } from "../../src/app/customer-routes";
import { BillingError } from "../../src/billing/errors";
import {
	billingChangeActions,
	prepareBillingChangeSchema,
} from "../../src/composition/billing-change-actions";
import {
	commercialFailureResult,
	merchantCommercialActionBodySchema,
	sanitizeCommercialMutationResult,
	sanitizeRecoveredCommercialResult,
} from "../../src/composition/billing-change-commercial";
import { createBillingChangesPort } from "../../src/composition/billing-changes";
import { prepareBillingChangeSchemaFor } from "../../src/composition/mcp-action-policy";
import type { BillingRepository } from "../../src/db/repository";
import type {
	MerchantBillingCommand,
	MerchantBillingPort,
} from "../../src/platform/application/billing-port";

const context = {
	projectInstanceId: "00000000-0000-4000-8000-000000000001",
	actor: "reviewer",
	environment: "production" as const,
};
const previewToken = "11111111-1111-4111-8111-111111111111";
const hostedCheckoutUrl = "https://checkout.stripe.test/session/cs_hosted";
const hostedSetupUrl = "https://checkout.stripe.test/setup/cs_setup";
const ajv = new Ajv({ strict: false, allErrors: true });
const commercialInput = {
	action: "commercial.execute",
	parameters: ["customer-a"],
	body: { intent: { kind: "checkout_product", productKey: "credits" } },
};
const checkoutBody = (overrides: Record<string, unknown> = {}) => ({
	kind: "checkout",
	sessionId: "cs_hosted",
	duplicate: false,
	url: hostedCheckoutUrl,
	clientSecret: "cs_embedded_secret",
	secret: "checkout-extra-secret",
	...overrides,
});
const paymentSetupBody = (overrides: Record<string, unknown> = {}) => ({
	kind: "payment_setup",
	setupId: "setup-1",
	status: "awaiting_customer",
	sessionId: "cs_setup",
	url: hostedSetupUrl,
	expiresAt: "2099-01-01T00:00:00.000Z",
	reused: false,
	plan: {
		planKey: "pro",
		planVersionId: "plan-version-1",
		status: "pending",
		secret: "plan-secret",
	},
	secret: "setup-extra-secret",
	...overrides,
});

function fakeCommercialChanges(options: {
	read?: (
		command: MerchantBillingCommand,
	) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
	execute: (
		command: MerchantBillingCommand,
	) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
	preview?: (
		command: MerchantBillingCommand,
	) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
	recoverResult?: { status: number; body: unknown } | null;
}) {
	const dispatched: MerchantBillingCommand[] = [];
	let receiptWrites = 0;
	let recoverCalls = 0;
	const port = {
		dispatch: async (command: MerchantBillingCommand) => {
			dispatched.push(command);
			if (command.operation === "account.summary") {
				if (options.read) return await options.read(command);
				return {
					status: 200,
					body: {
						success: true,
						data: { billingAccountId: command.parameters[0], balances: [] },
					},
				};
			}
			if (command.operation === "commercial.preview") {
				if (options.preview) return await options.preview(command);
				return {
					status: 200,
					body: {
						success: true,
						data: {
							previewToken,
							expiresAt: "2099-01-01T00:00:00.000Z",
						},
					},
				};
			}
			if (command.operation === "commercial.execute") return await options.execute(command);
			throw new Error(`Unexpected operation ${command.operation}`);
		},
	} as unknown as MerchantBillingPort;
	const repository = {
		administrationTarget: async () => null,
		previewAdministration: async () => {
			throw new Error("Commercial previews must not apply through validation");
		},
		withAdministrationReceipt: async () => {
			receiptWrites += 1;
			throw new Error("Commercial provider results must keep their provider idempotency");
		},
		administrationReceipt: async () => {
			recoverCalls += 1;
			return options.recoverResult ?? null;
		},
	} as unknown as BillingRepository;
	const changes = createBillingChangesPort(repository, () => port);
	return {
		changes,
		dispatched,
		counts: () => ({ receiptWrites, recoverCalls }),
	};
}

describe("commercial change schemas", () => {
	it("omits refunds and embedded Checkout from the advertised MCP schema without weakening the native schema", () => {
		const refund = {
			intent: {
				kind: "refund",
				target: {
					type: "purchase",
					purchaseId: "22222222-2222-4222-8222-222222222222",
				},
				mode: "full",
				reason: "Customer asked for a refund",
			},
		};
		const embeddedPlan = {
			intent: { kind: "checkout_plan", planKey: "pro", uiMode: "embedded" },
		};
		const embeddedProduct = {
			intent: { kind: "checkout_product", productKey: "credits", uiMode: "embedded" },
		};
		const returnUrlBodies = [
			{
				intent: {
					kind: "checkout_plan",
					planKey: "pro",
					successUrl: "https://evil.example.test/return",
				},
			},
			{
				intent: {
					kind: "checkout_product",
					productKey: "credits",
					cancelUrl: "https://evil.example.test/cancel",
				},
			},
			{
				intent: {
					kind: "setup_payment",
					currency: "usd",
					successUrl: "https://evil.example.test/setup",
					cancelUrl: "https://evil.example.test/cancel",
				},
			},
		];
		expect(commercialActionPreviewBodySchema.safeParse(refund).success).toBe(true);
		expect(commercialActionPreviewBodySchema.safeParse(embeddedPlan).success).toBe(true);
		expect(commercialActionPreviewBodySchema.safeParse(embeddedProduct).success).toBe(true);
		for (const body of returnUrlBodies)
			expect(commercialActionPreviewBodySchema.safeParse(body).success).toBe(true);

		const advertised = billingChangeActions.find(
			(action) => action.action === "commercial.execute",
		);
		expect(advertised?.body).toBe(merchantCommercialActionBodySchema);
		for (const invalid of [refund, embeddedPlan, embeddedProduct, ...returnUrlBodies]) {
			expect(merchantCommercialActionBodySchema.safeParse(invalid).success).toBe(false);
		}
		expect(
			prepareBillingChangeSchema.safeParse({
				requestKey: "refund-schema",
				reason: "Refunds stay on trusted backends",
				change: { action: "commercial.execute", parameters: ["customer-a"], body: refund },
			}).success,
		).toBe(false);
		expect(
			prepareBillingChangeSchema.safeParse({
				requestKey: "embedded-schema",
				reason: "Embedded Checkout stays on trusted backends",
				change: {
					action: "commercial.execute",
					parameters: ["customer-a"],
					body: embeddedProduct,
				},
			}).success,
		).toBe(false);
		for (const [index, body] of returnUrlBodies.entries()) {
			expect(
				prepareBillingChangeSchema.safeParse({
					requestKey: `return-url-schema-${index}`,
					reason: "Return URLs use configured defaults",
					change: { action: "commercial.execute", parameters: ["customer-a"], body },
				}).success,
			).toBe(false);
		}

		const valid = [
			{ intent: { kind: "checkout_plan", planKey: "pro" } },
			{ intent: { kind: "checkout_plan", planKey: "pro", uiMode: "hosted" } },
			{
				intent: { kind: "checkout_product", productKey: "credits", uiMode: "hosted" },
				provider: "paddle",
			},
			{
				intent: {
					kind: "subscription_change",
					externalSubscriptionId: "sub_1",
					targetPlanKey: "pro",
				},
			},
			{
				intent: {
					kind: "cancel",
					externalSubscriptionId: "sub_1",
					effectiveMode: "period_end",
				},
			},
			{ intent: { kind: "uncancel", externalSubscriptionId: "sub_1" } },
			{
				intent: {
					kind: "setup_payment",
					currency: "usd",
					plan: { planKey: "pro", quantities: { seats: 2 } },
				},
			},
		];
		for (const body of valid)
			expect(merchantCommercialActionBodySchema.safeParse(body).success, JSON.stringify(body)).toBe(
				true,
			);
		expect(
			merchantCommercialActionBodySchema.parse({
				intent: { kind: "checkout_plan", planKey: "pro" },
			}),
		).toEqual({ intent: { kind: "checkout_plan", planKey: "pro", quantities: {} } });
	});

	it("emits exact valid dereferenced JSON Schema without refund or embedded choices", () => {
		const json = z.toJSONSchema(prepareBillingChangeSchema, {
			target: "draft-2020-12",
			io: "input",
		}) as Record<string, unknown>;
		expect(ajv.validateSchema(json)).toBe(true);
		const serialized = JSON.stringify(json);
		expect(serialized).not.toContain('"refund"');
		expect(serialized).not.toContain('"embedded"');

		const bodyJson = z.toJSONSchema(merchantCommercialActionBodySchema, {
			target: "draft-2020-12",
			io: "input",
		}) as unknown as {
			properties: {
				intent: {
					oneOf: Array<{
						properties: {
							kind: { const: string };
							uiMode?: { enum?: string[]; const?: string };
							successUrl?: unknown;
							cancelUrl?: unknown;
						};
					}>;
				};
			};
		};
		expect(ajv.validateSchema(bodyJson)).toBe(true);
		const bodyJsonText = JSON.stringify(bodyJson);
		expect(bodyJsonText).not.toContain("successUrl");
		expect(bodyJsonText).not.toContain("cancelUrl");
		expect(bodyJson.properties.intent.oneOf.map((branch) => branch.properties.kind.const)).toEqual([
			"checkout_plan",
			"checkout_product",
			"subscription_schedule",
			"subscription_composite",
			"subscription_change",
			"cancel",
			"uncancel",
			"setup_payment",
		]);
		for (const branch of bodyJson.properties.intent.oneOf.slice(0, 2)) {
			const uiMode = branch.properties.uiMode;
			expect(uiMode?.enum ?? (uiMode?.const === undefined ? undefined : [uiMode.const])).toEqual([
				"hosted",
			]);
			expect(branch.properties.successUrl).toBeUndefined();
			expect(branch.properties.cancelUrl).toBeUndefined();
		}

		const schema = prepareBillingChangeSchemaFor(["operations.write"]);
		if (!schema) throw new Error("Expected a write schema");
		expect(
			ajv.validateSchema(z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" })),
		).toBe(true);
	});

	it("rejects return URL overrides in the change adapter before any provider call", async () => {
		const state = fakeCommercialChanges({
			execute: async () => {
				throw new Error("must not execute");
			},
		});
		for (const body of [
			{
				intent: {
					kind: "checkout_plan",
					planKey: "pro",
					successUrl: "https://evil.example.test/return",
				},
			},
			{
				intent: {
					kind: "checkout_product",
					productKey: "credits",
					cancelUrl: "https://evil.example.test/cancel",
				},
			},
			{
				intent: {
					kind: "setup_payment",
					currency: "usd",
					successUrl: "https://evil.example.test/setup",
				},
			},
		]) {
			await expect(
				state.changes.prepare(context, { ...commercialInput, body }),
			).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
		}
		expect(state.dispatched).toEqual([]);
	});
});

describe("commercial mutation sanitization", () => {
	it("delivers a hosted checkout URL only as disclosure and strips private fields from bodies and recoveries", async () => {
		const rawBody = {
			success: true,
			data: checkoutBody(),
			extra: "top-level-secret",
		};
		const state = fakeCommercialChanges({
			execute: async () => ({ status: 200, body: rawBody }),
			recoverResult: { status: 200, body: rawBody },
		});
		const preview = await state.changes.prepare(context, commercialInput);
		expect(JSON.stringify(preview)).not.toContain(hostedCheckoutUrl);
		const applied = await state.changes.apply(context, preview, "mcp:commercial-checkout");
		expect(applied).toEqual({
			status: 200,
			disclosure: { kind: "hostedUrl", value: hostedCheckoutUrl },
			body: {
				success: true,
				data: { kind: "checkout", duplicate: false },
			},
		});
		const serialized = JSON.stringify(applied.body);
		for (const forbidden of [
			hostedCheckoutUrl,
			"cs_hosted",
			"cs_embedded_secret",
			"checkout-extra-secret",
			"top-level-secret",
		])
			expect(serialized).not.toContain(forbidden);
		expect(state.counts().receiptWrites).toBe(0);
		expect(state.dispatched.at(-1)).toMatchObject({
			operation: "commercial.execute",
			idempotencyKey: "mcp:commercial-checkout",
			body: { previewToken },
		});

		const repeated = await state.changes.apply(context, preview, "mcp:commercial-checkout");
		expect(repeated.body).toEqual(applied.body);
		expect(state.dispatched.at(-1)).toMatchObject({
			operation: "commercial.execute",
			idempotencyKey: "mcp:commercial-checkout",
		});

		const recovered = await state.changes.recover(context, "mcp:commercial-checkout");
		expect(recovered).toEqual({
			status: 200,
			body: applied.body,
		});
		expect(recovered).not.toHaveProperty("disclosure");
		expect(JSON.stringify(recovered)).not.toContain(hostedCheckoutUrl);
		expect(JSON.stringify(recovered)).not.toContain("cs_hosted");
		expect(JSON.stringify(recovered)).not.toContain("cs_embedded_secret");
		expect(JSON.stringify(await state.changes.recover(context, "mcp:commercial-checkout"))).toEqual(
			JSON.stringify(recovered),
		);
		expect(state.counts()).toEqual({ receiptWrites: 0, recoverCalls: 2 });
	});

	it("sanitizes a hosted payment setup while preserving its safe fields and plan", async () => {
		const state = fakeCommercialChanges({
			execute: async () => ({
				status: 200,
				body: { success: true, data: paymentSetupBody() },
			}),
		});
		const preview = await state.changes.prepare(context, commercialInput);
		const applied = await state.changes.apply(context, preview, "mcp:commercial-setup");
		expect(applied).toEqual({
			status: 200,
			disclosure: { kind: "hostedUrl", value: hostedSetupUrl },
			body: {
				success: true,
				data: {
					kind: "payment_setup",
					setupId: "setup-1",
					status: "awaiting_customer",
					expiresAt: "2099-01-01T00:00:00.000Z",
					reused: false,
					plan: {
						planKey: "pro",
						planVersionId: "plan-version-1",
						status: "pending",
					},
				},
			},
		});
		expect(JSON.stringify(applied.body)).not.toContain(hostedSetupUrl);
		expect(JSON.stringify(applied.body)).not.toContain("cs_setup");
		expect(JSON.stringify(applied.body)).not.toContain("setup-extra-secret");
		expect(JSON.stringify(applied.body)).not.toContain("plan-secret");
	});

	it("does not redisclose duplicate checkout or reused payment setup hosted links", async () => {
		const duplicate = fakeCommercialChanges({
			execute: async () => ({
				status: 200,
				body: {
					success: true,
					data: checkoutBody({ duplicate: true }),
				},
			}),
			recoverResult: {
				status: 200,
				body: { success: true, data: checkoutBody({ duplicate: true }) },
			},
		});
		const duplicatePreview = await duplicate.changes.prepare(context, commercialInput);
		const duplicateApplied = await duplicate.changes.apply(
			context,
			duplicatePreview,
			"mcp:duplicate-checkout",
		);
		expect(duplicateApplied).toEqual({
			status: 200,
			body: { success: true, data: { kind: "checkout", duplicate: true } },
		});
		expect(JSON.stringify(duplicateApplied)).not.toContain(hostedCheckoutUrl);
		expect(JSON.stringify(duplicateApplied)).not.toContain("cs_hosted");
		expect(await duplicate.changes.recover(context, "mcp:duplicate-checkout")).toEqual({
			status: 200,
			body: duplicateApplied.body,
		});

		const reused = fakeCommercialChanges({
			execute: async () => ({
				status: 200,
				body: { success: true, data: paymentSetupBody({ reused: true }) },
			}),
		});
		const reusedPreview = await reused.changes.prepare(context, commercialInput);
		const reusedApplied = await reused.changes.apply(context, reusedPreview, "mcp:reused-setup");
		expect(reusedApplied).toEqual({
			status: 200,
			body: {
				success: true,
				data: {
					kind: "payment_setup",
					setupId: "setup-1",
					status: "awaiting_customer",
					expiresAt: "2099-01-01T00:00:00.000Z",
					reused: true,
					plan: {
						planKey: "pro",
						planVersionId: "plan-version-1",
						status: "pending",
					},
				},
			},
		});
		expect(JSON.stringify(reusedApplied)).not.toContain(hostedSetupUrl);
		expect(JSON.stringify(reusedApplied)).not.toContain("cs_setup");
	});

	it("skips disclosure on unsafe provider URLs without turning the successful action into a failure", async () => {
		const unsafeUrls: unknown[] = [
			"http://checkout.stripe.test/session/cs_hosted",
			"https://user:pass@checkout.stripe.test/session/cs_hosted",
			"https://checkout.stripe.test/session/\u0000cs_hosted",
			"https://checkout.stripe.test/session/cs\nhosted",
			" https://checkout.stripe.test/session/cs_hosted ",
			"https://checkout.stripe.test\\@evil.test/session/cs_hosted",
			"javascript:alert(1)",
			"",
			null,
			undefined,
			42,
		];
		for (const url of unsafeUrls) {
			const state = fakeCommercialChanges({
				execute: async () => ({
					status: 200,
					body: {
						success: true,
						data: paymentSetupBody({ url }),
					},
				}),
			});
			const preview = await state.changes.prepare(context, commercialInput);
			const applied = await state.changes.apply(context, preview, "mcp:commercial-unsafe-url");
			expect(applied.status, String(url)).toBe(200);
			expect(applied.disclosure, String(url)).toBeUndefined();
			expect(JSON.stringify(applied.body), String(url)).not.toContain("url");
			expect(JSON.stringify(applied.body), String(url)).not.toContain("cs_setup");
			expect(applied.body, String(url)).toMatchObject({
				success: true,
				data: { kind: "payment_setup", setupId: "setup-1" },
			});
		}
	});

	it("allowlists non-checkout results and strips unexpected url and secret fields", async () => {
		const state = fakeCommercialChanges({
			execute: async () => ({
				status: 202,
				body: {
					success: true,
					data: {
						kind: "subscription_change",
						changeId: "change-1",
						status: "pending",
						effectiveMode: "immediate",
						effectiveAt: "2099-01-01T00:00:00.000Z",
						promotionRedemption: {
							id: "redemption-1",
							status: "reserved",
							secret: "redemption-secret",
						},
						url: hostedCheckoutUrl,
						secret: "result-secret",
					},
				},
			}),
		});
		const preview = await state.changes.prepare(context, commercialInput);
		const applied = await state.changes.apply(context, preview, "mcp:commercial-change");
		expect(applied).toEqual({
			status: 202,
			body: {
				success: true,
				data: {
					kind: "subscription_change",
					changeId: "change-1",
					status: "pending",
					effectiveMode: "immediate",
					effectiveAt: "2099-01-01T00:00:00.000Z",
					promotionRedemption: { id: "redemption-1", status: "reserved" },
				},
			},
		});
		expect(JSON.stringify(applied)).not.toContain(hostedCheckoutUrl);
		expect(JSON.stringify(applied)).not.toContain("secret");
	});

	it("sanitizes failure envelopes, thrown errors and malformed successes without leaking raw fields", async () => {
		const rawLeak = "customer@example.test https://private.example.test/session/secret";
		const state = fakeCommercialChanges({
			execute: async () => ({
				status: 409,
				body: {
					success: false,
					error: {
						code: "IDEMPOTENCY_CONFLICT",
						message: rawLeak,
						details: { url: hostedCheckoutUrl, secret: "detail-secret" },
					},
				},
			}),
		});
		const preview = await state.changes.prepare(context, commercialInput);
		const conflict = await state.changes.apply(context, preview, "mcp:commercial-conflict");
		expect(conflict).toEqual({
			status: 409,
			body: {
				success: false,
				error: {
					code: "IDEMPOTENCY_CONFLICT",
					message: "Commercial execution is bound to another key.",
				},
			},
		});
		expect(JSON.stringify(conflict)).not.toContain("customer@example.test");
		expect(JSON.stringify(conflict)).not.toContain(hostedCheckoutUrl);
		expect(JSON.stringify(conflict)).not.toContain("detail-secret");

		const unknownCode = sanitizeCommercialMutationResult({
			status: 400,
			body: { success: false, error: { code: "customer-controlled code", message: rawLeak } },
		});
		expect(unknownCode).toEqual(commercialFailureResult(400, "COMMERCIAL_CHANGE_FAILED"));
		expect(unknownCode.body).toEqual({
			success: false,
			error: { code: "COMMERCIAL_CHANGE_FAILED", message: "The commercial action failed." },
		});
		const unknownUppercaseCode = sanitizeCommercialMutationResult({
			status: 400,
			body: {
				success: false,
				error: { code: "PROVIDER_SECRET_TOKEN_ABC123", message: rawLeak },
			},
		});
		expect(unknownUppercaseCode).toEqual(commercialFailureResult(400, "COMMERCIAL_CHANGE_FAILED"));
		expect(JSON.stringify(unknownUppercaseCode)).not.toContain("PROVIDER_SECRET_TOKEN_ABC123");
		expect(
			sanitizeCommercialMutationResult({
				status: 409,
				body: {
					success: false,
					error: {
						code: "PAYMENT_SETUP_ALREADY_ACTIVE",
						message: rawLeak,
						details: { url: hostedSetupUrl },
					},
				},
			}),
		).toEqual({
			status: 409,
			body: {
				success: false,
				error: {
					code: "PAYMENT_SETUP_ALREADY_ACTIVE",
					message: "A payment method setup is already active for this billing account.",
				},
			},
		});

		const malformed = sanitizeCommercialMutationResult({
			status: 200,
			body: { success: true, data: { kind: "unknown", url: hostedCheckoutUrl } },
		});
		expect(malformed).toEqual({
			status: 502,
			body: {
				success: false,
				error: { code: "COMMERCIAL_CHANGE_FAILED", message: "The commercial action failed." },
			},
		});

		const thrownState = fakeCommercialChanges({
			execute: async () => {
				throw new BillingError(rawLeak, "INVALID_REQUEST", 400, {
					details: { secret: "thrown-detail" },
				});
			},
		});
		const thrownPreview = await thrownState.changes.prepare(context, commercialInput);
		const thrown = await thrownState.changes.apply(context, thrownPreview, "mcp:commercial-thrown");
		expect(thrown).toEqual(commercialFailureResult(400, "INVALID_REQUEST"));
		expect(JSON.stringify(thrown)).not.toContain("customer@example.test");
		expect(JSON.stringify(thrown)).not.toContain("thrown-detail");
	});

	it("sanitizes preview errors and leaves non-commercial recovery results unchanged", async () => {
		const state = fakeCommercialChanges({
			execute: async () => ({ status: 200, body: { success: true, data: checkoutBody() } }),
			preview: async () => ({
				status: 400,
				body: {
					success: false,
					error: {
						code: "INVALID_REQUEST",
						message: "preview leaked customer@example.test",
						details: { url: hostedCheckoutUrl },
					},
				},
			}),
		});
		let caught: unknown;
		try {
			await state.changes.prepare(context, commercialInput);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(BillingError);
		expect(caught).toMatchObject({
			code: "BILLING_CHANGE_PREVIEW_FAILED",
			status: 400,
		});
		expect(JSON.stringify(caught)).not.toContain("customer@example.test");
		expect(JSON.stringify(caught)).not.toContain(hostedCheckoutUrl);
		expect(caught).not.toHaveProperty("details");

		const unchanged = {
			status: 200,
			body: { success: true, data: { kind: "team", id: "entity-1" } },
		};
		expect(sanitizeRecoveredCommercialResult(unchanged)).toEqual(unchanged);
	});

	it("rejects refund, malformed and non-2xx provider envelopes as sanitized 502", async () => {
		const failure = commercialFailureResult(502, "COMMERCIAL_CHANGE_FAILED");
		const sentinel = "synthetic-refund-provider-secret";
		const rejected = [
			{
				status: 200,
				body: {
					success: true,
					data: {
						kind: "refund_request",
						refundRequestId: "rr_1",
						status: "succeeded",
						amountMinor: 100,
						currency: "usd",
						providerRefundId: "re_1",
						secret: sentinel,
					},
				},
			},
			{
				status: 200,
				body: {
					success: true,
					data: { kind: "unknown", url: hostedCheckoutUrl, secret: sentinel },
				},
			},
			{ status: 200, body: { success: true, data: {} } },
			{ status: 200, body: { success: true, data: null } },
			{ status: 200, body: { success: true, data: [] } },
			{ status: 200, body: { success: true } },
			{ status: 200, body: { success: false, data: checkoutBody() } },
			{ status: 200, body: null },
		];
		for (const result of rejected) {
			const sanitized = sanitizeCommercialMutationResult(result);
			expect(sanitized).toEqual(failure);
			expect(sanitized).not.toHaveProperty("disclosure");
			const text = JSON.stringify(sanitized);
			expect(text).not.toContain(sentinel);
			expect(text).not.toContain(hostedCheckoutUrl);
			expect(text).not.toContain("refundRequestId");
		}

		for (const status of [
			0,
			99,
			100,
			199,
			200.5,
			299.5,
			300,
			301,
			302,
			307,
			399,
			400.5,
			499.5,
			Number.NaN,
		]) {
			const outcome = sanitizeCommercialMutationResult({
				status,
				body: { success: true, data: checkoutBody() },
			});
			expect(outcome, String(status)).toEqual(failure);
			expect(outcome, String(status)).not.toHaveProperty("disclosure");
			expect(JSON.stringify(outcome)).not.toContain(hostedCheckoutUrl);
		}

		expect(
			sanitizeCommercialMutationResult({
				status: 422,
				body: {
					success: false,
					error: {
						code: "PAYMENT_SETUP_ALREADY_ACTIVE",
						message: sentinel,
						details: { secret: sentinel },
					},
				},
			}),
		).toEqual(commercialFailureResult(422, "PAYMENT_SETUP_ALREADY_ACTIVE"));
		expect(
			sanitizeCommercialMutationResult({
				status: 500,
				body: {
					success: false,
					error: { code: "PROVIDER_OPERATION_PENDING", message: sentinel },
				},
			}),
		).toEqual(commercialFailureResult(500, "PROVIDER_OPERATION_PENDING"));

		const state = fakeCommercialChanges({
			execute: async () => ({
				status: 200,
				body: {
					success: true,
					data: {
						kind: "refund_request",
						refundRequestId: "rr_1",
						status: "succeeded",
						amountMinor: 100,
						currency: "usd",
						providerRefundId: "re_1",
						secret: sentinel,
					},
				},
			}),
		});
		const preview = await state.changes.prepare(context, commercialInput);
		const applied = await state.changes.apply(context, preview, "mcp:refund-result");
		expect(applied).toEqual(failure);
		expect(applied).not.toHaveProperty("disclosure");
		expect(JSON.stringify(applied)).not.toContain(sentinel);
		expect(JSON.stringify(applied)).not.toContain("refundRequestId");
	});

	it("sanitizes thrown provider failures on read, preview and execute with no logged secret", async () => {
		const sentinel = "synthetic-thrown-provider-secret";
		const logged: unknown[] = [];
		const errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			logged.push(...args);
		});
		const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			logged.push(...args);
		});
		const warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
			logged.push(...args);
		});
		const successExecution = async () => ({
			status: 200,
			body: { success: true, data: checkoutBody() },
		});
		try {
			const read = fakeCommercialChanges({
				read: async () => {
					throw new Error(sentinel);
				},
				execute: successExecution,
			});
			let caught: unknown;
			try {
				await read.changes.prepare(context, commercialInput);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(BillingError);
			expect(caught).toMatchObject({
				code: "BILLING_CHANGE_PREVIEW_FAILED",
				status: 502,
				message: "Cannot read the target of this change",
			});
			expect(JSON.stringify(caught)).not.toContain(sentinel);
			expect(caught).not.toHaveProperty("details");

			const preview = fakeCommercialChanges({
				preview: async () => {
					throw new Error(sentinel);
				},
				execute: successExecution,
			});
			caught = undefined;
			try {
				await preview.changes.prepare(context, commercialInput);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(BillingError);
			expect(caught).toMatchObject({
				code: "BILLING_CHANGE_PREVIEW_FAILED",
				status: 502,
				message: "The billing preview was rejected",
			});
			expect(JSON.stringify(caught)).not.toContain(sentinel);

			const previewFailure = fakeCommercialChanges({
				preview: async () => {
					throw new BillingError(sentinel, "INVALID_REQUEST", 503, {
						details: { secret: sentinel },
					});
				},
				execute: successExecution,
			});
			caught = undefined;
			try {
				await previewFailure.changes.prepare(context, commercialInput);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(BillingError);
			expect(caught).toMatchObject({
				code: "BILLING_CHANGE_PREVIEW_FAILED",
				status: 503,
				message: "The billing preview was rejected",
			});
			expect(JSON.stringify(caught)).not.toContain(sentinel);
			expect(caught).not.toHaveProperty("details");

			const execute = fakeCommercialChanges({
				execute: async () => {
					throw new Error(sentinel);
				},
			});
			const prepared = await execute.changes.prepare(context, commercialInput);
			const applied = await execute.changes.apply(context, prepared, "mcp:thrown-execute");
			expect(applied).toEqual(commercialFailureResult(502, "COMMERCIAL_CHANGE_FAILED"));
			expect(JSON.stringify(applied)).not.toContain(sentinel);
			expect(JSON.stringify(execute.dispatched)).not.toContain(sentinel);
			expect(logged.map((value) => String(value)).join(" ")).not.toContain(sentinel);
			expect(logged).toEqual([]);
		} finally {
			errorSpy.mockRestore();
			logSpy.mockRestore();
			warnSpy.mockRestore();
		}
	});

	it("sanitizes returned preview error statuses across 400-599", async () => {
		const sentinel = "synthetic-preview-error-secret";
		for (const status of [400, 401, 403, 404, 409, 422, 429, 500, 502, 503, 599]) {
			const state = fakeCommercialChanges({
				preview: async () => ({
					status,
					body: {
						success: false,
						error: {
							code: "INVALID_REQUEST",
							message: sentinel,
							details: { secret: sentinel },
						},
					},
				}),
				execute: async () => ({ status: 200, body: { success: true, data: checkoutBody() } }),
			});
			let caught: unknown;
			try {
				await state.changes.prepare(context, commercialInput);
			} catch (error) {
				caught = error;
			}
			expect(caught, String(status)).toBeInstanceOf(BillingError);
			expect(caught, String(status)).toMatchObject({
				code: "BILLING_CHANGE_PREVIEW_FAILED",
				status,
				message: "The billing preview was rejected",
			});
			expect(JSON.stringify(caught)).not.toContain(sentinel);
			expect(caught).not.toHaveProperty("details");
		}
	});

	it("fails closed for impossible merchant refund recovery without discarding non-commercial receipts", () => {
		const sentinel = "synthetic-recovery-refund-secret";
		const refundRecovery = sanitizeRecoveredCommercialResult({
			status: 200,
			body: {
				success: true,
				data: {
					kind: "refund_request",
					refundRequestId: "rr_1",
					status: "succeeded",
					amountMinor: 100,
					currency: "usd",
					providerRefundId: "re_1",
					secret: sentinel,
					url: hostedCheckoutUrl,
				},
			},
		});
		expect(refundRecovery).toEqual(commercialFailureResult(502, "COMMERCIAL_CHANGE_FAILED"));
		expect(refundRecovery).not.toHaveProperty("disclosure");
		expect(JSON.stringify(refundRecovery)).not.toContain(sentinel);
		expect(JSON.stringify(refundRecovery)).not.toContain("refundRequestId");
		expect(JSON.stringify(refundRecovery)).not.toContain(hostedCheckoutUrl);

		expect(
			sanitizeRecoveredCommercialResult({
				status: 302,
				body: { success: true, data: { kind: "refund_request", refundRequestId: "rr_1" } },
			}),
		).toEqual(commercialFailureResult(502, "COMMERCIAL_CHANGE_FAILED"));

		expect(
			sanitizeRecoveredCommercialResult({
				status: 200,
				body: {
					success: true,
					data: {
						kind: "subscription_cancellation",
						action: "uncancel",
						externalSubscriptionId: "sub_1",
						effectiveMode: null,
						effectiveAt: null,
						cancelAtPeriodEnd: false,
						supersededChangeId: null,
						url: hostedCheckoutUrl,
						secret: sentinel,
					},
				},
			}),
		).toEqual({
			status: 200,
			body: {
				success: true,
				data: {
					kind: "subscription_cancellation",
					action: "uncancel",
					externalSubscriptionId: "sub_1",
					effectiveMode: null,
					effectiveAt: null,
					cancelAtPeriodEnd: false,
					supersededChangeId: null,
				},
			},
		});

		const nonCommercialReceipts = [
			{ status: 200, body: { success: true, data: { kind: "team", id: "entity-1" } } },
			{
				status: 201,
				body: {
					success: true,
					data: {
						duplicate: false,
						endpoint: { id: "endpoint-1" },
						secret: null,
						secretDisclosed: false,
					},
				},
			},
			{ status: 200, body: { success: true, data: { access: "read_only" } } },
			{
				status: 409,
				body: {
					success: false,
					error: { code: "IDEMPOTENCY_CONFLICT", message: "Synthetic conflict" },
				},
			},
		];
		for (const receipt of nonCommercialReceipts)
			expect(sanitizeRecoveredCommercialResult(receipt)).toEqual(receipt);
	});
});
