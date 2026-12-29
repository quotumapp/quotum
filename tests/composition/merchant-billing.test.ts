import { describe, expect, it } from "bun:test";
import type { AdminBillingReader } from "../../src/admin/types";
import type { StripeBillingServiceLike } from "../../src/app/types";
import { BillingError, CapabilityError } from "../../src/billing/errors";
import { encodeUsageCursor } from "../../src/billing/insights";
import { createMerchantBillingPort } from "../../src/composition/merchant-billing";
import type { BillingRepository } from "../../src/db/repository";
import type { MerchantBillingCommand } from "../../src/platform/application/billing-port";
import { appleCapabilities } from "../../src/providers/apple/capabilities";
import type { ProviderCapabilityReads } from "../../src/providers/capability-read-types";
import { evaluateCapability } from "../../src/shared/provider-capabilities";
import { storedCommercialPreview } from "../helpers/commercial-preview";
import { projectContextResolver, projectInstanceContext } from "../helpers/project-context";

const project = projectInstanceContext("acme");
const inactive = projectInstanceContext("globex", { lifecycleStatus: "inactive" });

function requiredOnlyStripeService(): StripeBillingServiceLike {
	return {
		async createCheckoutSession() {
			return { sessionId: "cs_test", url: "https://checkout.stripe.com/c/pay/cs_test" };
		},
		async createPortalSession() {
			return { url: "https://billing.stripe.com/p/session" };
		},
		async getCheckoutSessionStatus(input) {
			return {
				sessionId: input.sessionId,
				status: "open",
				paymentStatus: "unpaid",
				customerEmail: null,
				productKey: null,
			};
		},
		async handleWebhook() {
			return { status: "processed" };
		},
	};
}

/** Records each read and answers with an empty view. */
function recordingCapabilityReads(calls: string[][] = []): ProviderCapabilityReads {
	return {
		async environment(context) {
			calls.push(["environment", context.projectInstanceId]);
			return { schemaVersion: 1, generatedAt: "2026-09-18T12:00:00.000Z", providers: [] };
		},
		async availableActions(context, billingAccountId) {
			calls.push(["availableActions", context.projectInstanceId, billingAccountId]);
			return {
				schemaVersion: 1,
				billingAccountId,
				customerExists: false,
				generatedAt: "2026-09-18T12:00:00.000Z",
				account: [],
				subscriptions: [],
			};
		},
	};
}

function port({
	stripe = requiredOnlyStripeService(),
	paddle = null,
	repository = {},
	capabilityReads = recordingCapabilityReads(),
}: {
	stripe?: StripeBillingServiceLike | null;
	paddle?: StripeBillingServiceLike | null;
	repository?: Partial<BillingRepository>;
	capabilityReads?: ProviderCapabilityReads;
} = {}) {
	return createMerchantBillingPort({
		repository: repository as BillingRepository,
		reader: {} as AdminBillingReader,
		resolver: projectContextResolver({ contexts: [project, inactive] }),
		providers: {
			appleStoreKitService: async () => null,
			googlePlayBillingService: async () => null,
			stripeBillingService: async () => stripe,
			paddleBillingService: async () => paddle,
		},
		capabilityReads,
	});
}

function command(
	operation: MerchantBillingCommand["operation"],
	overrides: Partial<MerchantBillingCommand> = {},
): MerchantBillingCommand {
	return {
		operation,
		parameters: ["user_1"],
		projectInstanceId: project.projectInstanceId,
		actor: "merchant@example.com",
		query: {},
		body: undefined,
		idempotencyKey: null,
		...overrides,
	};
}

describe("merchant billing port", () => {
	it("keeps account and typed pricing filters when paging through usage events", async () => {
		const calls: unknown[] = [];
		const nextCursor = {
			recordedAt: "2026-09-18T12:00:00.000Z",
			id: "a5597357-f07e-41c3-86ed-48d6c5089177",
		};
		const billing = port({
			repository: {
				async listUsageEvents(context, input) {
					calls.push([context.projectInstanceId, input]);
					return { items: [], nextCursor: input.cursor ? null : nextCursor };
				},
			},
		});
		const query = {
			featureKey: "tokens",
			entityId: "workspace/1",
			walletFeatureKey: "credits",
			operation: "consume",
			dimensions: '{"spot":false,"gpu":"H100"}',
			from: "2026-09-18T00:00:00.000Z",
			to: "2026-09-19T00:00:00.000Z",
			limit: "10",
		};
		const cursor = encodeUsageCursor(nextCursor);
		for (const [page, expected] of [
			[query, cursor],
			[{ ...query, cursor }, null],
		] as const) {
			expect(await billing.dispatch(command("usage.events", { query: page }))).toEqual({
				status: 200,
				body: { success: true, data: [], pagination: { nextCursor: expected } },
			});
		}
		expect(
			await billing.dispatch(command("usage.events", { query: { ...query, dimensions: "{" } })),
		).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
		const filters = {
			...query,
			dimensions: { spot: false, gpu: "H100" },
			from: new Date(query.from),
			to: new Date(query.to),
			limit: 10,
			billingAccountId: "user_1",
			accountOnly: false,
		};
		expect(calls).toEqual([
			[project.projectInstanceId, { ...filters, cursor: null }],
			[project.projectInstanceId, { ...filters, cursor: nextCursor }],
		]);
	});

	it("replays a completed Paddle receipt without a provider and rejects a different key", async () => {
		const stored = storedCommercialPreview("paddle");
		stored.status = "executed";
		stored.executionIdempotencyKey = "purchase";
		stored.executionResult = {
			kind: "checkout",
			sessionId: "txn_test",
			url: "https://example.com/pay",
			duplicate: false,
		};
		stored.providerContext = {};
		const billing = port({
			stripe: null,
			paddle: null,
			repository: { getCommercialActionPreview: async () => stored },
		});
		const execute = (key: string) =>
			billing.dispatch(
				command("commercial.execute", {
					body: { previewToken: stored.preview.previewToken },
					idempotencyKey: key,
				}),
			);
		expect(await execute("purchase")).toEqual({
			status: 200,
			body: { success: true, data: stored.executionResult },
		});
		expect(await execute("different")).toMatchObject({
			status: 409,
			body: { error: { code: "IDEMPOTENCY_CONFLICT" } },
		});
	});
	it("refuses a missing or padded idempotency key as /v1 does, without trimming it", async () => {
		const stored = storedCommercialPreview("paddle");
		const billing = port({
			stripe: null,
			paddle: null,
			repository: { getCommercialActionPreview: async () => stored },
		});
		for (const idempotencyKey of [null, "", "\u00a0purchase", "purchase\u000b", "k".repeat(201)]) {
			expect(
				await billing.dispatch(
					command("commercial.execute", {
						body: { previewToken: stored.preview.previewToken },
						idempotencyKey,
					}),
				),
			).toMatchObject({
				status: 400,
				body: {
					error: {
						code: "INVALID_REQUEST",
						message:
							"Idempotency-Key header must contain between 1 and 200 characters with no surrounding whitespace",
					},
				},
			});
		}
	});

	it("preserves and strictly validates the entity scope of an operation lookup", async () => {
		const calls: unknown[] = [];
		const outcome = {
			operation: "consume" as const,
			operationId: "job-1",
			status: "processing" as const,
			completedAt: null,
			outcome: null,
		};
		const billing = port({
			repository: {
				async getUsageOperation(_project, input) {
					calls.push(input);
					return outcome;
				},
			},
		});
		const parameters = ["user_1", "consume", "job-1"];
		expect(
			await billing.dispatch(
				command("usage.operation", {
					parameters,
					query: { entityId: "workspace/1" },
				}),
			),
		).toEqual({ status: 200, body: { success: true, data: outcome } });
		const invalidQueries: Record<string, string>[] = [
			{ entityId: " workspace/1" },
			{ entityId: "workspace/1", extra: "no" },
		];
		for (const query of invalidQueries) {
			expect(
				await billing.dispatch(command("usage.operation", { parameters, query })),
			).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
		}
		// The refusal names what was refused, not only that something was.
		expect(
			await billing.dispatch(
				command("usage.operation", { parameters, query: { entityId: "w", extra: "no" } }),
			),
		).toMatchObject({
			body: {
				error: { message: 'Invalid billing operation input: request: Unrecognized key: "extra"' },
			},
		});
		expect(calls).toEqual([
			{
				billingAccountId: "user_1",
				operation: "consume",
				operationId: "job-1",
				entityId: "workspace/1",
			},
		]);
	});

	it("refuses an empty entity on a balance read instead of reading the account's", async () => {
		const calls: unknown[] = [];
		const balance = { featureKey: "credits", available: "10" };
		const billing = port({
			repository: {
				async getMeteringBalance(_project, billingAccountId, featureKey, entityId) {
					calls.push({ billingAccountId, featureKey, entityId });
					return balance as never;
				},
			},
		});
		const parameters = ["user_1", "credits"];
		const accepted: Record<string, string>[] = [
			{},
			{ entityId: "workspace/1" },
			{ entityId: " workspace/1 " },
		];
		for (const query of accepted) {
			expect(await billing.dispatch(command("usage.balance", { parameters, query }))).toEqual({
				status: 200,
				body: { success: true, data: balance },
			});
		}
		for (const query of [{ entityId: "" }, { entityId: "  " }, { entityId: "x".repeat(257) }]) {
			expect(await billing.dispatch(command("usage.balance", { parameters, query }))).toMatchObject(
				{ status: 400, body: { error: { code: "INVALID_REQUEST" } } },
			);
		}
		expect(calls).toEqual([
			{ billingAccountId: "user_1", featureKey: "credits", entityId: undefined },
			{ billingAccountId: "user_1", featureKey: "credits", entityId: "workspace/1" },
			{ billingAccountId: "user_1", featureKey: "credits", entityId: "workspace/1" },
		]);
	});

	it("rejects each operation whose Stripe service lacks the method as not configured", async () => {
		const billing = port({
			repository: { getCommercialActionPreview: async () => storedCommercialPreview() },
		});

		for (const [operation, adapterMethod, message, overrides] of [
			["account.billing", "reads.billingAccount", "Billing account is unavailable", {}],
			[
				"commercial.preview",
				"commercial.preview",
				"Commercial previews are not available",
				{ body: { intent: { kind: "checkout_product", productKey: "credits_100" } } },
			],
			[
				"commercial.execute",
				"commercial.execute",
				"Commercial actions are not available",
				{
					body: { previewToken: "11111111-1111-4111-8111-111111111111" },
					idempotencyKey: "execute-1",
				},
			],
			[
				"account.payment-setup",
				"paymentMethods.setupSession",
				"Payment method setup is unavailable",
				{ parameters: ["acct_1", "cs_setup_1"] as string[] },
			],
		] as const) {
			expect(await billing.dispatch(command(operation, overrides)), operation).toEqual({
				status: 503,
				body: {
					success: false,
					error: {
						code: "BILLING_PROVIDER_NOT_CONFIGURED",
						message,
						details: { provider: "stripe", adapterMethod },
					},
				},
			});
		}
	});

	it("uses the shared Paddle preview and account-scoped execution routing", async () => {
		const stored = storedCommercialPreview("paddle");
		const calls: unknown[] = [];
		const paddle = {
			...requiredOnlyStripeService(),
			previewCommercialAction: async (input: unknown) => {
				calls.push(input);
				return stored.preview;
			},
			executeCommercialAction: async (input: unknown) => {
				calls.push(input);
				return {
					kind: "checkout" as const,
					sessionId: "txn_test",
					url: "https://example.com/pay",
					duplicate: false,
				};
			},
		};
		const billing = port({
			stripe: null,
			paddle,
			repository: {
				getCommercialActionPreview: async (context, account, token) => {
					expect([context.projectInstanceId, account, token]).toEqual([
						project.projectInstanceId,
						"user_1",
						stored.preview.previewToken,
					]);
					return stored;
				},
			},
		});
		expect(
			await billing.dispatch(
				command("commercial.preview", { body: { provider: "paddle", intent: stored.intent } }),
			),
		).toMatchObject({ status: 200, body: { data: { provider: "paddle" } } });
		expect(
			await billing.dispatch(
				command("commercial.execute", {
					body: { previewToken: stored.preview.previewToken },
					idempotencyKey: "purchase",
				}),
			),
		).toMatchObject({ status: 200, body: { data: { kind: "checkout", sessionId: "txn_test" } } });
		expect(calls).toEqual([
			{ billingAccountId: "user_1", intent: stored.intent },
			{
				billingAccountId: "user_1",
				previewToken: stored.preview.previewToken,
				idempotencyKey: "purchase",
			},
		]);
	});

	it("refuses embedded Checkout, whose client secret the console and MCP changes would store", async () => {
		const stored = storedCommercialPreview();
		stored.intent = { kind: "checkout_product", productKey: "credits_100", uiMode: "embedded" };
		const calls: unknown[] = [];
		const stripe = {
			...requiredOnlyStripeService(),
			previewCommercialAction: async (input: unknown) => {
				calls.push(input);
				return stored.preview;
			},
			executeCommercialAction: async (input: unknown) => {
				calls.push(input);
				return {
					kind: "checkout" as const,
					sessionId: "cs_embedded",
					clientSecret: "cs_embedded_secret",
					duplicate: false,
				};
			},
		};
		const billing = port({
			stripe,
			repository: { getCommercialActionPreview: async () => stored },
		});

		for (const kind of ["checkout_plan", "checkout_product"] as const) {
			const intent =
				kind === "checkout_plan"
					? { kind, planKey: "pro", uiMode: "embedded" }
					: { kind, productKey: "credits_100", uiMode: "embedded" };
			expect(
				await billing.dispatch(command("commercial.preview", { body: { intent } })),
			).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
		}
		expect(
			await billing.dispatch(
				command("commercial.execute", {
					body: { previewToken: stored.preview.previewToken },
					idempotencyKey: "purchase",
				}),
			),
		).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
		expect(calls).toEqual([]);
		// A hosted intent still previews.
		expect(
			await billing.dispatch(
				command("commercial.preview", {
					body: {
						intent: { kind: "checkout_product", productKey: "credits_100", uiMode: "hosted" },
					},
				}),
			),
		).toMatchObject({ status: 200 });
	});

	it("refuses a refund, which the console and MCP review would describe as charging nothing", async () => {
		const stored = storedCommercialPreview();
		stored.intent = {
			kind: "refund",
			target: { type: "subscription_payment", externalSubscriptionId: "sub_1" },
			mode: "full",
			reason: "Customer asked for the money back",
		};
		const calls: unknown[] = [];
		const stripe = {
			...requiredOnlyStripeService(),
			previewCommercialAction: async (input: unknown) => {
				calls.push(input);
				return stored.preview;
			},
			executeCommercialAction: async (input: unknown) => {
				calls.push(input);
				return {
					kind: "refund_request" as const,
					refundRequestId: "00000000-0000-4000-8000-000000000001",
					status: "succeeded" as const,
					amountMinor: 1000,
					currency: "usd",
					providerRefundId: "re_1",
					cancellation: null,
				};
			},
		};
		const billing = port({
			stripe,
			repository: { getCommercialActionPreview: async () => stored },
		});

		expect(
			await billing.dispatch(command("commercial.preview", { body: { intent: stored.intent } })),
		).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
		// A refund previewed by a trusted backend cannot be executed through the console either.
		expect(
			await billing.dispatch(
				command("commercial.execute", {
					body: { previewToken: stored.preview.previewToken },
					idempotencyKey: "refund",
				}),
			),
		).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
		expect(calls).toEqual([]);
	});

	it("dispatches the capability reads for the environment and one billing account", async () => {
		const calls: string[][] = [];
		const billing = port({ capabilityReads: recordingCapabilityReads(calls) });

		expect(await billing.dispatch(command("providers.capabilities", { parameters: [] }))).toEqual({
			status: 200,
			body: {
				success: true,
				data: { schemaVersion: 1, generatedAt: "2026-09-18T12:00:00.000Z", providers: [] },
			},
		});
		expect(await billing.dispatch(command("account.actions"))).toEqual({
			status: 200,
			body: {
				success: true,
				data: {
					schemaVersion: 1,
					billingAccountId: "user_1",
					customerExists: false,
					generatedAt: "2026-09-18T12:00:00.000Z",
					account: [],
					subscriptions: [],
				},
			},
		});
		expect((await billing.dispatch(command("account.actions", { parameters: [" "] }))).status).toBe(
			400,
		);
		expect(calls).toEqual([
			["environment", project.projectInstanceId],
			["availableActions", project.projectInstanceId, "user_1"],
		]);
	});

	it("serves the capability reads to active environments only", async () => {
		const calls: string[][] = [];
		const published = {
			revisionId: null,
			revision: null,
			intentHash: null,
			publishedAt: null,
			catalog: null,
		};
		const billing = port({
			capabilityReads: recordingCapabilityReads(calls),
			repository: { getPublishedCatalog: async () => published },
		});

		for (const operation of ["catalog", "providers.capabilities", "account.actions"] as const) {
			expect(
				await billing.dispatch(
					command(operation, { projectInstanceId: inactive.projectInstanceId }),
				),
				operation,
			).toEqual({
				status: 404,
				body: {
					success: false,
					error: {
						code: "CONTEXT_UNAVAILABLE",
						message: "The selected environment is unavailable",
					},
				},
			});
		}
		expect(calls).toEqual([]);
	});

	it("serves invoice reads with a cursor and never hands out the bearer links", async () => {
		const invoiceId = "0198f2a4-6b1c-7a3e-8d5f-123456789abc";
		const listed: unknown[] = [];
		const item = {
			id: invoiceId,
			externalInvoiceId: "in_1",
			kind: "subscription" as const,
			subscriptionId: null,
			externalSubscriptionId: "sub_1",
			status: "paid",
			number: null,
			currency: "usd",
			amountPaidMinor: 999,
			totalMinor: null,
			amountDueMinor: null,
			periodStart: null,
			periodEnd: null,
			paidAt: null,
			createdAt: "2026-09-01T00:00:00.000Z",
		};
		const billing = port({
			repository: {
				async listInvoices(_project, input) {
					listed.push(input);
					return {
						items: [item],
						nextCursor: { createdAt: "2026-09-01T00:00:00.000000Z", id: invoiceId },
					};
				},
				async getInvoice() {
					return {
						...item,
						lines: [],
						linesTruncated: false,
						hostedInvoiceUrl: "https://invoice.stripe.com/i/acct/test",
						invoicePdfUrl: "https://pay.stripe.com/invoice/test/pdf",
					};
				},
			},
		});

		const list = await billing.dispatch(
			command("account.invoices", { query: { status: "paid", limit: "5" } }),
		);
		expect(list.status).toBe(200);
		expect(list.body).toMatchObject({ success: true, data: [item] });
		expect(listed).toEqual([
			{ billingAccountId: "user_1", status: "paid", limit: 5, cursor: null },
		]);
		const nextCursor = (list.body as { pagination: { nextCursor: string } }).pagination.nextCursor;
		expect(typeof nextCursor).toBe("string");

		const detail = await billing.dispatch(
			command("account.invoice", { parameters: ["user_1", invoiceId] }),
		);
		expect(detail.status).toBe(200);
		expect(detail.body).toMatchObject({
			success: true,
			data: { id: invoiceId, hostedInvoiceUrl: null, invoicePdfUrl: null },
		});

		const bad = await billing.dispatch(command("account.invoices", { query: { cursor: "nope" } }));
		expect(bad.status).toBe(400);
	});

	it("reads who an account referred and who referred it, by role", async () => {
		const listed: unknown[] = [];
		const billing = port({
			repository: {
				referrals: {
					async listAccountReferrals(_project: unknown, billingAccountId: string, input: unknown) {
						listed.push({ billingAccountId, input });
						return { items: [], nextCursor: null };
					},
				},
			} as unknown as Partial<BillingRepository>,
		});

		const list = await billing.dispatch(
			command("account.referrals", { query: { role: "referrer", limit: "5" } }),
		);

		expect(list.status).toBe(200);
		expect(list.body).toMatchObject({ success: true, data: [] });
		expect(listed).toEqual([
			{ billingAccountId: "user_1", input: { limit: 5, cursor: null, role: "referrer" } },
		]);
		const bad = await billing.dispatch(command("account.referrals", { query: { role: "nobody" } }));
		expect(bad.status).toBe(400);
	});

	it("keeps the envelope without details when an error carries none", async () => {
		expect(await port({ stripe: null }).dispatch(command("account.billing"))).toEqual({
			status: 503,
			body: {
				success: false,
				error: {
					code: "BILLING_PROVIDER_NOT_CONFIGURED",
					message: "Stripe provider is not configured",
				},
			},
		});
	});

	it("forwards exposed details and hides unexposed ones", async () => {
		const verdict = {
			...evaluateCapability(
				appleCapabilities,
				"checkout.hosted",
				{},
				{ through: "implementation" },
			),
			provider: "apple" as const,
		};
		const message = "Apple StoreKit provider does not support checkout.hosted";
		const capability = port({
			repository: {
				async getCustomerBillingSummary() {
					throw new CapabilityError(message, "provider", { verdict });
				},
			},
		});
		const hidden = port({
			repository: {
				async getCustomerBillingSummary() {
					throw new BillingError("Ledger replica is lagging", "SUMMARY_UNAVAILABLE", 500, {
						exposeMessage: false,
						details: { replica: "billing-2" },
					});
				},
			},
		});

		expect(await capability.dispatch(command("account.summary"))).toEqual({
			status: 400,
			body: {
				success: false,
				error: {
					code: "PROVIDER_CAPABILITY_UNSUPPORTED",
					message,
					details: { verdict },
				},
			},
		});
		expect(await hidden.dispatch(command("account.summary"))).toEqual({
			status: 500,
			body: {
				success: false,
				error: { code: "SUMMARY_UNAVAILABLE", message: "Billing request failed" },
			},
		});
	});
});
