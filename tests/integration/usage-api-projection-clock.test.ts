import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	setSystemTime,
} from "bun:test";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	databaseNow,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import { publishAiCreditsCatalog } from "./helpers/metering-catalog";

const localDescribe = describeLocalPostgres(describe, describe.skip);
let context: LocalPostgresContext;
const project = () => integrationProjectContext();

function expectDatabaseInstant(value: string, before: Date, after: Date): void {
	const instant = Date.parse(value);
	expect(Number.isFinite(instant)).toBe(true);
	// The database clock brackets the call; allow only millisecond truncation, not host skew.
	expect(instant).toBeGreaterThanOrEqual(before.getTime() - 2);
	expect(instant).toBeLessThanOrEqual(after.getTime() + 2);
}

localDescribe("usage API and projection clock", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});

	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
		await publishAiCreditsCatalog(context.repository);
		await context.repository.usageApi.createAccount(project(), "clock-api");
		await context.repository.grantAllocation(project(), {
			billingAccountId: "clock-api",
			featureKey: "ai_credits",
			quantity: "1000",
			sourceKind: "credit_grant",
			sourceKey: "clock-api:wallet",
		});
	});

	afterEach(() => setSystemTime());

	afterAll(() => context.sql.close());

	it("stamps metered and boolean usage checks from the database clock under host skew", async () => {
		await context.sql`
			INSERT INTO features (project_id, key, name, kind, unit, credit_scale)
			VALUES (${project().projectInstanceId}, 'premium_access', 'Access', 'boolean', 'access', 0)
		`;
		const hostNow = Date.now();
		for (const skewMs of [-24 * 60 * 60_000, 24 * 60 * 60_000]) {
			setSystemTime(new Date(hostNow + skewMs));
			const before = await databaseNow(context.sql);
			const metered = await context.repository.usageApi.check(project(), {
				billingAccountId: "clock-api",
				featureId: "ai_credits",
				value: "1",
			});
			const after = await databaseNow(context.sql);

			expect(metered.kind).toBe("metered");
			expectDatabaseInstant(metered.checkedAt, before, after);
			expect(Math.abs(Date.parse(metered.checkedAt) - Date.now())).toBeGreaterThan(60 * 60_000);

			const booleanBefore = await databaseNow(context.sql);
			const boolean = await context.repository.usageApi.check(project(), {
				billingAccountId: "clock-api",
				featureId: "premium_access",
			});
			const booleanAfter = await databaseNow(context.sql);
			expect(boolean.kind).toBe("boolean");
			expectDatabaseInstant(boolean.checkedAt, booleanBefore, booleanAfter);
		}
	});

	it("stamps entitlement snapshots and usage projections from the database clock", async () => {
		const [customer] = await context.sql<Array<{ id: string }>>`
			SELECT id FROM customers
			WHERE project_id = ${project().projectInstanceId} AND billing_account_id = 'clock-api'
		`;
		if (customer === undefined) throw new Error("Missing customer");

		setSystemTime(new Date(Date.now() - 24 * 60 * 60_000));
		const before = await databaseNow(context.sql);
		const projection = await context.repository.buildUsageProjection(
			project().projectInstanceId,
			customer.id,
		);
		const after = await databaseNow(context.sql);

		expect(projection.entitlements.generatedAt).toBe(projection.generatedAt);
		expectDatabaseInstant(projection.generatedAt, before, after);
		expect(Math.abs(Date.parse(projection.generatedAt) - Date.now())).toBeGreaterThan(60 * 60_000);

		const snapshotBefore = await databaseNow(context.sql);
		const snapshot = await context.repository.getEntitlementSnapshot(project(), "clock-api");
		const snapshotAfter = await databaseNow(context.sql);
		expectDatabaseInstant(snapshot.generatedAt, snapshotBefore, snapshotAfter);
	});
});
