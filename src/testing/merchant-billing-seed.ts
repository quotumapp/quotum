import type { SQL } from "bun";
import { seedIntegrationProjectsAndCatalog } from "../../tests/integration/helpers/catalog-fixtures";
import {
	aiCreditsCatalog,
	publishAiCreditsCatalog,
} from "../../tests/integration/helpers/metering-catalog";
import { seedPhase3CatalogMigration } from "../../tests/integration/helpers/phase3-fixtures";
import type { AppDependencies } from "../app/types";
import { PostgresProjectInstanceContextResolver } from "../composition/project-instance-persistence";
import { BillingRepository } from "../db/repository";
import { buildStripeConfig } from "../providers/stripe/client";
import { StripeBillingService } from "../providers/stripe/service";
import { FakeStripeBillingClient } from "../providers/stripe/testing/fake-client";
import type { FixtureBillingEnv as BillingEnv } from "./connection-fixtures";

/** Only imported by the guarded, loopback-only merchant integration entrypoint. */
export async function seedMerchantBilling(
	database: SQL,
	env: BillingEnv,
	services: NonNullable<AppDependencies["projectProviderServices"]>,
	scope: { organizationSlug: string; projectKey: string; environment: "sandbox" | "production" },
	options: { configureFixtures?: boolean; schedulePrices?: boolean } = {},
) {
	const [instance] = await database<
		{ id: string; key: string; name: string }[]
	>`SELECT i.id,i.key,i.name FROM projects i JOIN platform_projects p ON p.id=i.platform_project_id JOIN platform_organizations o ON o.id=p.organization_id WHERE o.slug=${scope.organizationSlug} AND p.key=${scope.projectKey} AND i.environment=${scope.environment} AND i.lifecycle_status='active'`;
	if (!instance) throw new Error("Synthetic scenario requires an active merchant instance");
	const resolved = await new PostgresProjectInstanceContextResolver(database).resolveInstanceId(
		instance.id,
	);
	if (resolved.kind !== "resolved") throw new Error("Synthetic project context missing");
	const context = resolved.context;
	const template = env.connectionFixtures.find((project) => project.stripe);
	if (!template?.stripe) throw new Error("Synthetic Stripe template is missing");
	const billingAccountId = "merchant-synthetic-account";
	const repository = new BillingRepository();
	const existing =
		await database`SELECT id FROM customers WHERE project_id=${instance.id} AND billing_account_id=${billingAccountId}`;
	if (!existing.length) {
		await seedIntegrationProjectsAndCatalog(database, [
			{
				projectInstanceKey: instance.key,
				name: instance.name,
				projectionUrl: template.projectionUrl,
				projectionSecret: template.projectionSecret,
			},
		]);
		if (options.schedulePrices) {
			const catalog = structuredClone(aiCreditsCatalog);
			const premium = catalog.plans.find((p) => p.key === "premium");
			if (!premium) throw Error("Missing premium plan");
			premium.providerPriced = null;
			premium.basePrice = {
				key: "premium_monthly",
				currency: "USD",
				unitAmountMinor: 999,
				billingUnits: "1",
				billingInterval: "month",
				minimumQuantity: 1,
				maximumQuantity: 1,
				taxBehavior: "exclusive",
				providerBindings: [{ productKey: "premium_monthly", provider: "stripe", channel: "web" }],
			};
			const input = { expectedRevision: null, actor: "merchant-synthetic-seed", catalog };
			const preview = await repository.previewCatalog(context, input);
			await repository.publishCatalog(context, { ...input, previewToken: preview.previewToken });
		} else await publishAiCreditsCatalog(repository, context);
		await seedPhase3CatalogMigration(database, instance.key);
		if (options.schedulePrices)
			await database`
WITH account AS (INSERT INTO customers(project_id,billing_account_id) VALUES(${instance.id},'schedule-e2e') RETURNING id,project_id)
INSERT INTO provider_customers(project_id,customer_id,provider,external_customer_id)
SELECT project_id,id,'stripe','cus_schedule_e2e' FROM account`;
		await repository.balanceAdjustments.grantOperatorBalance(context, {
			billingAccountId,
			featureKey: "ai_credits",
			quantity: "20",
			entityId: null,
			expiresAt: null,
			reason: "Synthetic merchant scenario credit",
			actor: "merchant-synthetic-seed",
			idempotencyKey: "merchant:synthetic:grant",
		});
		await repository.usageApi.consume(context, {
			billingAccountId,
			featureId: "model_tokens",
			value: "400",
			operationId: "merchant:synthetic:consume",
		});
		await database`UPDATE projection_sync_jobs SET status='failed',attempts=10,last_error='Synthetic receiver unavailable' WHERE project_id=${instance.id}`;
		const payload = {
			id: "evt_merchant_synthetic",
			type: "customer.created",
			data: { object: { id: "cus_merchant_synthetic" } },
		};
		await database`INSERT INTO store_events(project_id,provider,channel,external_event_id,event_type,processing_status,processing_error,raw_payload) VALUES(${instance.id},'stripe','web','evt_merchant_synthetic','customer.created','failed','Synthetic processing failure',${JSON.stringify(payload)}::text::jsonb)`;
	}
	// Reuse only the runner's fake Stripe/loopback projection configuration. No provider secrets leave this process.
	if (
		options.configureFixtures !== false &&
		!env.connectionFixtures.some((project) => project.projectInstanceKey === instance.key)
	) {
		env.connectionFixtures.push({
			...template,
			projectInstanceKey: instance.key,
		});
		const stripeConfig = buildStripeConfig(template.stripe);
		services[instance.key] = {
			stripeBillingService: new StripeBillingService({
				config: {
					...stripeConfig,
					projectKey: instance.key,
					projectionContract: "billing_state_v1",
				},
				client: options.schedulePrices
					? scheduleFixture(new FakeStripeBillingClient(stripeConfig))
					: new FakeStripeBillingClient(stripeConfig),
				repository: repository.forProject(context),
			}),
		};
	}
	const [event] = await database<
		{ id: string }[]
	>`SELECT id FROM store_events WHERE project_id=${instance.id} AND external_event_id='evt_merchant_synthetic'`;
	const [job] = await database<
		{ id: string }[]
	>`SELECT id FROM projection_sync_jobs WHERE project_id=${instance.id} ORDER BY created_at LIMIT 1`;
	const [usage] = await database<
		{ id: string; recorded_at: Date }[]
	>`SELECT id,recorded_at FROM usage_events WHERE project_id=${instance.id} AND operation='consume' ORDER BY recorded_at LIMIT 1`;
	if (!event || !job || !usage) throw new Error("Synthetic billing seed did not complete");
	const [subscription] = await database<
		{ id: string }[]
	>`SELECT id FROM subscriptions WHERE project_id=${instance.id} AND external_subscription_id='sub_migrate_stripe'`;
	return {
		billingAccountId,
		usageEventId: usage.id,
		originalRecordedAt: usage.recorded_at.toISOString(),
		eventId: event.id,
		jobId: job.id,
		subscriptionId: subscription?.id,
		externalSubscriptionId: "sub_migrate_stripe",
		commercialAccountId: "migration-stripe",
		planKey: "migration-plan",
	};
}

// Only the synthetic premium plan and the disposable customer's future starts are modeled.
function scheduleFixture(client: FakeStripeBillingClient): FakeStripeBillingClient {
	const byId = new Map<string, Record<string, unknown>>();
	const get = async (id: string) => {
		const found = byId.get(id);
		if (!found) throw Error("Unseeded synthetic schedule");
		return found;
	};
	const write = async (id: string, params: Record<string, unknown>) => {
		const saved = { ...(await get(id)), ...params };
		byId.set(id, saved);
		return saved;
	};
	return Object.assign(client, {
		prices: {
			async retrieve(id: string) {
				if (id !== "price_premium_monthly") throw Error("Unseeded synthetic price");
				return {
					id,
					product: "prod_stripe_premium",
					active: true,
					currency: "usd",
					unit_amount: 999,
					recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
				};
			},
		},
		schedules: {
			retrieve: get,
			async create(input: Record<string, unknown>, options: { idempotencyKey: string }) {
				if (input.customer !== "cus_schedule_e2e" || typeof input.start_date !== "number")
					throw Error("Unseeded synthetic subscription");
				const id = `sub_sched_${options.idempotencyKey.split(":")[2]}`;
				if (!byId.has(id))
					byId.set(id, { ...input, id, subscription: null, status: "not_started" });
				return get(id);
			},
			update: write,
			release: (id: string) => write(id, { status: "released" }),
			list: async () => ({ data: [...byId.values()], has_more: false }),
		},
	});
}
