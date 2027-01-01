import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { ensureCustomer } from "../../src/db/repository/identities";
import { selectWebCurrency } from "../../src/db/repository/web-currency";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";

const localDescribe = describeLocalPostgres(describe, describe.skip);

localDescribe("paused trial web currency obligations", () => {
	let ctx: LocalPostgresContext;
	const project = integrationProjectContext();
	const projectId = project.projectInstanceId;

	beforeAll(async () => {
		ctx = await createLocalPostgresContext();
	});

	afterAll(async () => {
		await ctx.sql.close();
	});

	beforeEach(async () => {
		await resetAndSeedIntegrationData(ctx.sql);
	});

	it("blocks switching web currency while a paused web subscription exists", async () => {
		const customer = await ensureCustomer(ctx.db as never, projectId, "paused_currency_user");
		await ctx.sql`
			INSERT INTO pricing_reviews(project_id, customer_id, actor, request_hash, idempotency_hash, currency, receipt)
			VALUES (${projectId}, NULL, 'operator', repeat('a', 64), repeat('b', 64), NULL, '{}'::jsonb)
		`;
		await ctx.sql`
			INSERT INTO subscriptions (
				project_id, customer_id, product_id, store_product_id, provider, channel,
				external_subscription_id, external_product_id, status, provider_status, expires_at
			)
			SELECT sp.project_id, ${customer.id}, sp.product_id, sp.id, 'stripe', 'web', 'sub_paused_currency',
				sp.external_product_id, 'expired', 'paused', now() - interval '1 day'
			FROM store_products sp
			JOIN products p ON p.id = sp.product_id
			WHERE sp.project_id = ${projectId} AND sp.provider = 'stripe'
				AND p.key = 'premium_monthly'
			LIMIT 1
		`;

		await expect(
			selectWebCurrency(ctx.db as never, projectId, "paused_currency_user", "EUR", false),
		).rejects.toMatchObject({ status: 409 });

		expect(
			await selectWebCurrency(ctx.db as never, projectId, "paused_currency_user", "USD", false),
		).toBe("USD");
	});
});
