import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { type SQL as DrizzleSQL, sql as drizzleSql } from "drizzle-orm";
import { executeRows } from "../../src/db/repository/query";
import type { TransactionalQueryExecutor } from "../../src/db/repository/types";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import { publishAiCreditsCatalog } from "./helpers/metering-catalog";

const localDescribe = describeLocalPostgres(describe, describe.skip);
let context: LocalPostgresContext;

/**
 * Plans a statement with sequential scans off, so the plan names an index only when the predicate
 * matches the index's expression and opclass.
 */
async function plan(statement: DrizzleSQL): Promise<string> {
	const database = context.db as unknown as TransactionalQueryExecutor;
	const lines = await database.transaction(async (tx) => {
		await tx.execute(drizzleSql`SET LOCAL enable_seqscan = off`);
		return await executeRows<Record<string, string>>(
			tx,
			drizzleSql`EXPLAIN (COSTS OFF) ${statement}`,
		);
	});
	return lines.map((line) => Object.values(line).join("")).join("\n");
}

localDescribe("Prefix search B-tree index use (no pg_trgm)", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});

	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
		await publishAiCreditsCatalog(context.repository);
	});

	afterAll(async () => {
		await context.sql.close();
	});

	it("plans tenant-scoped text_pattern_ops index scans including 1-character prefixes", async () => {
		const [project] = await context.sql<Array<{ id: string }>>`
			SELECT id FROM projects WHERE key = 'acme'
		`;
		const projectId = project?.id ?? "";

		// Populate mostly non-matching noise rows plus a few target rows so 1-char prefix probes
		// are selective enough for PostgreSQL to prefer the text_pattern_ops B-tree indexes.
		await context.sql`
			INSERT INTO customers (project_id, billing_account_id, name)
			SELECT ${projectId}::uuid,
				CASE WHEN series.n <= 5 THEN concat('acct_', series.n) ELSE concat('zz_noise_', series.n) END,
				CASE WHEN series.n <= 5 THEN concat('Alice ', series.n) ELSE concat('Zed ', series.n) END
			FROM generate_series(1, 2000) AS series(n)
		`;
		await context.sql`
			INSERT INTO provider_customers (project_id, customer_id, provider, external_customer_id)
			SELECT c.project_id, c.id, 'stripe',
				CASE WHEN c.billing_account_id LIKE 'acct_%' THEN concat('cus_', c.billing_account_id)
				     ELSE concat('zz_cus_', c.billing_account_id) END
			FROM customers c
			WHERE c.project_id = ${projectId}::uuid
		`;
		await context.sql`
			INSERT INTO purchases (
				project_id, customer_id, product_id, provider, channel, purchase_kind,
				transaction_id, original_transaction_id, status
			)
			SELECT c.project_id, c.id, p.id, 'apple', 'ios', 'consumable',
				CASE WHEN c.billing_account_id LIKE 'acct_%' THEN concat('txn_', c.billing_account_id)
				     ELSE concat('zz_txn_', c.billing_account_id) END,
				CASE WHEN c.billing_account_id LIKE 'acct_%' THEN concat('orig_', c.billing_account_id)
				     ELSE concat('zz_orig_', c.billing_account_id) END,
				'completed'
			FROM customers c
			JOIN products p ON p.project_id = c.project_id AND p.key = 'echo_credits_10'
			WHERE c.project_id = ${projectId}::uuid
		`;
		await context.sql`
			INSERT INTO entitlements (project_id, customer_id, entitlement_key, active)
			SELECT c.project_id, c.id,
				CASE WHEN c.billing_account_id LIKE 'acct_%' THEN concat('plan_', c.billing_account_id)
				     ELSE concat('zz_plan_', c.billing_account_id) END,
				true
			FROM customers c
			WHERE c.project_id = ${projectId}::uuid
		`;
		await context.sql`ANALYZE customers, provider_customers, purchases, entitlements`;

		const accountPlan = await plan(drizzleSql`
			SELECT id FROM customers
			WHERE project_id = ${projectId}::uuid AND lower(billing_account_id) LIKE lower(${"a%"})
		`);
		expect(accountPlan).toContain("idx_billing_customers_billing_account_id_prefix");

		const namePlan = await plan(drizzleSql`
			SELECT id FROM customers
			WHERE project_id = ${projectId}::uuid AND erased_at IS NULL AND lower(name) LIKE lower(${"a%"})
		`);
		expect(namePlan).toContain("idx_customer_name_prefix");

		const providerCustomerPlan = await plan(drizzleSql`
			SELECT id FROM provider_customers
			WHERE project_id = ${projectId}::uuid AND lower(external_customer_id) LIKE lower(${"c%"})
		`);
		expect(providerCustomerPlan).toContain("idx_billing_provider_customers_external_id_prefix");

		const transactionPlan = await plan(drizzleSql`
			SELECT id FROM purchases
			WHERE project_id = ${projectId}::uuid AND lower(transaction_id) LIKE lower(${"t%"})
		`);
		expect(transactionPlan).toContain("idx_billing_purchases_transaction_id_prefix");

		const originalTransactionPlan = await plan(drizzleSql`
			SELECT id FROM purchases
			WHERE project_id = ${projectId}::uuid AND lower(original_transaction_id) LIKE lower(${"o%"})
		`);
		expect(originalTransactionPlan).toContain(
			"idx_billing_purchases_original_transaction_id_prefix",
		);

		const entitlementPlan = await plan(drizzleSql`
			SELECT id FROM entitlements
			WHERE project_id = ${projectId}::uuid AND lower(entitlement_key) LIKE lower(${"p%"})
		`);
		expect(entitlementPlan).toContain("idx_billing_entitlements_entitlement_key_prefix");
	});
});
