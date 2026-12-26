import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { projectProviderServiceResolver } from "../../src/app/provider-services";
import { createMerchantBillingPort } from "../../src/composition/merchant-billing";
import { AdminBillingRepository } from "../../src/db/admin-repository";
import { BillingAdminOperations } from "../../src/operations/admin";
import { MerchantError } from "../../src/platform/security";
import { createProviderCapabilityReads } from "../../src/providers/capability-reads";
import { createProviderRegistry } from "../../src/providers/registry";
import { StripeBillingService } from "../../src/providers/stripe/service";
import { fixtureConnections } from "../../src/testing/connection-fixtures";
import type { SubscriptionReconciliationRunResult } from "../../src/workers/subscription-reconciliation";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import { createFakeStripeBillingClient } from "./helpers/fake-provider-clients";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import { publishAiCreditsCatalog } from "./helpers/metering-catalog";

const localDescribe = describeLocalPostgres(describe, describe.skip);
const project = integrationProjectContext();
const operationContext = {
	projectInstanceId: project.projectInstanceId,
	actor: "external-change-test",
	environment: "production" as const,
};
const emptyReconciliation: SubscriptionReconciliationRunResult = {
	outcome: "succeeded",
	expiredSubscriptions: 0,
	affectedCustomers: 0,
	expiredPlanGrants: 0,
	defaultPlanGrants: 0,
	defaultPlanSkipped: 0,
	defaultPlanFailedSlices: 0,
	trialEndingNotices: 0,
	providerClaimed: 0,
	providerProcessed: 0,
	providerSkipped: 0,
	providerFailed: 0,
};
let context: LocalPostgresContext;

function billingChanges() {
	const registry = createProviderRegistry({
		connections: fixtureConnections(context.env.connectionFixtures),
		getRepository: () => context.repository,
	});
	const base = projectProviderServiceResolver(registry);
	const replayCalls: string[] = [];
	const stripe = createFakeStripeBillingClient();
	const stripeService = new StripeBillingService({
		config: {
			projectKey: project.projectInstanceKey,
			checkoutSuccessUrl:
				"https://app.integration.test/billing/success?session_id={CHECKOUT_SESSION_ID}",
			checkoutCancelUrl: "https://app.integration.test/billing",
			portalReturnUrl: "https://app.integration.test/account/billing",
		},
		client: stripe.client,
		repository: context.repository.forProject(project),
	});
	const operations = new BillingAdminOperations({
		replayWorker: {
			async runOne(_project, eventId) {
				replayCalls.push(eventId);
				return { eventId, status: "processed" as const };
			},
		},
		reconciliationWorker: {
			async runOnce() {
				return emptyReconciliation;
			},
		},
	});
	const port = createMerchantBillingPort({
		repository: context.repository,
		autoSql: context.sql,
		reader: new AdminBillingRepository(
			{
				providerReconciliationStaleAfterMs: context.env.providerReconciliationStaleAfterMs,
			},
			context.db as never,
		),
		resolver: context.projectContextResolver,
		providers: {
			...base,
			async stripeBillingService() {
				return stripeService;
			},
		},
		capabilityReads: createProviderCapabilityReads({ registry, facts: context.repository }),
		operations,
	});
	if (!port.changes) throw new Error("Billing changes port missing");
	return { changes: port.changes, replayCalls, stripeCalls: stripe.calls };
}

localDescribe("external billing changes", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
		await publishAiCreditsCatalog(context.repository, project);
		await context.sql`INSERT INTO customers (project_id, billing_account_id) VALUES (${project.projectInstanceId}, 'customer-a')`;
	});
	afterAll(async () => {
		await context.sql.close();
	});

	it("prepares events.replay without replaying and returns 409 stale without effects", async () => {
		const [event] = await context.sql<Array<{ id: string }>>`
			INSERT INTO store_events (project_id, provider, channel, event_type, raw_payload)
			VALUES (${project.projectInstanceId}, 'stripe', 'web', 'purchase_verified', '{}'::jsonb)
			RETURNING id`;
		if (!event) throw new Error("Missing store event");
		const { changes, replayCalls, stripeCalls } = billingChanges();
		const preview = await changes.prepare(operationContext, {
			action: "events.replay",
			parameters: [event.id],
			body: {},
		});
		expect(preview.after).toEqual({});
		expect(preview.before).toMatchObject({
			data: { id: event.id, processingStatus: "pending", attempts: 0 },
		});
		expect(replayCalls).toEqual([]);
		expect(stripeCalls).toEqual([]);
		expect(
			await context.sql<
				Array<{ processing_status: string; attempts: number }>
			>`SELECT processing_status, attempts FROM store_events WHERE id = ${event.id}`,
		).toEqual([{ processing_status: "pending", attempts: 0 }]);
		expect(
			await context.sql`SELECT operation_key FROM billing_administration_receipts`,
		).toHaveLength(0);

		await context.sql`UPDATE store_events SET attempts = 1 WHERE id = ${event.id}`;
		expect(await changes.apply(operationContext, preview, "mcp:events-stale")).toEqual({
			status: 409,
			body: {
				success: false,
				error: {
					code: "BILLING_CHANGE_STALE",
					message: "The reviewed state changed. Prepare a new proposal.",
				},
			},
		});
		expect(replayCalls).toEqual([]);
		expect(
			await context.sql<
				Array<{ processing_status: string; attempts: number }>
			>`SELECT processing_status, attempts FROM store_events WHERE id = ${event.id}`,
		).toEqual([{ processing_status: "pending", attempts: 1 }]);
	});

	it("stops a commercial Auto change before provider dispatch if authorization is withdrawn", async () => {
		const { changes, stripeCalls } = billingChanges();
		const preview = await changes.prepare(operationContext, {
			action: "commercial.execute",
			parameters: ["customer-a"],
			body: { intent: { kind: "setup_payment", currency: "usd" } },
		});
		const denied = new MerchantError("ACTION_REJECTED", "Auto was withdrawn.", 409);
		await expect(
			changes.apply(operationContext, preview, "mcp:commercial-withdrawn", {
				auto: {
					principalId: "owner",
					async authorizeAuto() {
						throw denied;
					},
				},
			}),
		).rejects.toBe(denied);
		expect(stripeCalls).toHaveLength(0);
	});

	it("prepares commercial.execute as preview-only and returns 409 stale without execution", async () => {
		const { changes, replayCalls, stripeCalls } = billingChanges();
		const preview = await changes.prepare(operationContext, {
			action: "commercial.execute",
			parameters: ["customer-a"],
			body: { intent: { kind: "setup_payment", currency: "usd" } },
		});
		expect(preview.previewToken).toMatch(/^[0-9a-f-]{36}$/);
		expect(preview.after).not.toHaveProperty("previewToken");
		expect(preview.before).toMatchObject({
			data: {
				billingAccountId: "customer-a",
				customerExists: true,
			},
		});
		expect(
			await context.sql<
				Array<{
					status: string;
					execution_idempotency_key: string | null;
					execution_result: unknown;
				}>
			>`SELECT status, execution_idempotency_key, execution_result FROM commercial_action_previews`,
		).toEqual([{ status: "previewed", execution_idempotency_key: null, execution_result: null }]);
		expect(await context.sql`SELECT id FROM payment_setup_sessions`).toHaveLength(0);
		expect(await context.sql`SELECT id FROM provider_customers`).toHaveLength(0);
		expect(stripeCalls).toEqual([]);
		expect(replayCalls).toEqual([]);
		expect(
			await context.sql`SELECT operation_key FROM billing_administration_receipts`,
		).toHaveLength(0);

		await context.repository.grantAllocation(project, {
			billingAccountId: "customer-a",
			featureKey: "ai_credits",
			quantity: "5",
			sourceKind: "credit_grant",
			sourceKey: "external-stale-prepare",
		});
		expect(await changes.apply(operationContext, preview, "mcp:commercial-stale")).toEqual({
			status: 409,
			body: {
				success: false,
				error: {
					code: "BILLING_CHANGE_STALE",
					message: "The reviewed state changed. Prepare a new proposal.",
				},
			},
		});
		expect(
			await context.sql<
				Array<{ status: string; execution_idempotency_key: string | null }>
			>`SELECT status, execution_idempotency_key FROM commercial_action_previews`,
		).toEqual([{ status: "previewed", execution_idempotency_key: null }]);
		expect(await context.sql`SELECT id FROM payment_setup_sessions`).toHaveLength(0);
		expect(stripeCalls).toEqual([]);
	});
});
