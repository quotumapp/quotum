import { describe, expect, it } from "bun:test";
import type { UsageInvoiceJob } from "../../../src/billing/recurring";
import { buildStripeConfig } from "../../../src/providers/stripe/client";
import { StripeBillingService } from "../../../src/providers/stripe/service";
import { FakeStripeBillingClient } from "../../../src/providers/stripe/testing/fake-client";

const config = buildStripeConfig({
	secretKey: "sk_test_usage_recovery",
	webhookSecret: "whsec_test_usage_recovery",
	checkoutSuccessUrl: "https://app.example.test/success",
	checkoutCancelUrl: "https://app.example.test/cancel",
	portalReturnUrl: "https://app.example.test/billing",
});

function usageJob(overrides: Partial<UsageInvoiceJob> = {}): UsageInvoiceJob {
	return {
		jobKind: "period",
		jobId: "period-1",
		periodId: "period-1",
		adjustmentId: null,
		projectInstanceId: "00000000-0000-4000-8000-000000000003",
		projectKey: "acme",
		provider: "stripe",
		providerAccountId: null,
		billingAccountId: "user_1",
		externalCustomerId: "cus_usage",
		externalSubscriptionId: "sub_usage",
		subscriptionStatus: "active",
		externalProductId: "prod_usage",
		featureKey: "api_calls",
		periodStartAt: "2026-01-01T00:00:00.000Z",
		periodEndAt: "2026-02-01T00:00:00.000Z",
		usageQuantity: "1250",
		adjustmentQuantity: null,
		includedQuantity: "1000",
		billableQuantity: "250",
		amountMinor: 125,
		currency: "usd",
		...overrides,
	};
}

function fixture() {
	const client = new FakeStripeBillingClient(config, { defaultPaymentMethod: "pm_saved" });
	const service = new StripeBillingService({
		config: {
			checkoutSuccessUrl: config.checkoutSuccessUrl,
			checkoutCancelUrl: config.checkoutCancelUrl,
			portalReturnUrl: config.portalReturnUrl,
		},
		client,
		repository: {} as never,
	});
	const counts = { create: 0, line: 0, finalize: 0, pay: 0, retrieve: 0 };
	const create = client.createInvoice.bind(client);
	client.createInvoice = async (...args) => {
		counts.create += 1;
		return await create(...args);
	};
	const addLine = client.addInvoiceLines.bind(client);
	client.addInvoiceLines = async (...args) => {
		counts.line += 1;
		return await addLine(...args);
	};
	const finalize = client.finalizeInvoice.bind(client);
	client.finalizeInvoice = async (...args) => {
		counts.finalize += 1;
		return await finalize(...args);
	};
	const pay = client.payInvoice.bind(client);
	client.payInvoice = async (...args) => {
		counts.pay += 1;
		return await pay(...args);
	};
	const retrieve = client.retrieveInvoice.bind(client);
	client.retrieveInvoice = async (...args) => {
		counts.retrieve += 1;
		return await retrieve(...args);
	};
	return { client, service, counts };
}

describe("Stripe usage invoice recovery", () => {
	it("resumes a confirmed invoice after idempotency keys expire without creating or paying again", async () => {
		const { client, service, counts } = fixture();
		const checkpoints: string[] = [];
		const firstId = await service.createUsageInvoice(usageJob(), async ({ invoiceId }) => {
			checkpoints.push(invoiceId);
		});
		expect(checkpoints).toEqual([firstId]);
		expect(counts).toMatchObject({ create: 1, line: 1, finalize: 1, pay: 1 });

		// >24h later Stripe has forgotten every key; the confirmed id still resumes the same invoice.
		client.expireIdempotencyKeys();
		const resumedId = await service.createUsageInvoice(
			usageJob({
				externalInvoiceId: firstId,
				attemptedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
			}),
			async ({ invoiceId }) => {
				checkpoints.push(invoiceId);
			},
		);

		expect(resumedId).toBe(firstId);
		expect(counts).toMatchObject({ create: 1, line: 1, finalize: 1, pay: 1 });
		expect(counts.retrieve).toBeGreaterThanOrEqual(1);
		expect(checkpoints).toEqual([firstId]);
	});

	it("finds and resumes an unconfirmed invoice by metadata after the idempotency window", async () => {
		const { client, service, counts } = fixture();
		const create = client.createInvoice.bind(client);
		let createdId = "";
		client.createInvoice = async (...args) => {
			const invoice = await create(...args);
			createdId = invoice.id;
			throw new Error("process died after create");
		};
		await expect(service.createUsageInvoice(usageJob(), async () => {})).rejects.toThrow(
			"process died after create",
		);
		expect(createdId).not.toBe("");
		expect(counts).toMatchObject({ create: 1, line: 0, finalize: 0, pay: 0 });

		client.expireIdempotencyKeys();
		const checkpoints: string[] = [];
		const resumedId = await service.createUsageInvoice(
			usageJob({ attemptedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }),
			async ({ invoiceId }) => {
				checkpoints.push(invoiceId);
			},
		);

		expect(resumedId).toBe(createdId);
		expect(checkpoints).toEqual([createdId]);
		expect(counts).toMatchObject({ create: 1, line: 1, finalize: 1, pay: 1 });
	});

	it("refuses to create when an old unconfirmed attempt has no matching invoice", async () => {
		const { service, counts } = fixture();
		await expect(
			service.createUsageInvoice(
				usageJob({ attemptedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }),
				async () => {},
			),
		).rejects.toThrow("could not be confirmed after its idempotency window");
		expect(counts.create).toBe(0);
	});

	it("aborts before line, finalization or payment when checkpointing loses ownership", async () => {
		const { service, counts } = fixture();
		await expect(
			service.createUsageInvoice(usageJob(), async () => {
				throw new Error("Usage invoice checkpoint lost ownership or changed identity");
			}),
		).rejects.toThrow("Usage invoice checkpoint lost ownership or changed identity");
		expect(counts).toMatchObject({ create: 1, line: 0, finalize: 0, pay: 0 });
	});
});
