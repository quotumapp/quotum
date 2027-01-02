import { describe, expect, it } from "bun:test";
import { CustomerPlanRepository } from "../../src/db/repository/customer-plans";
import { projectInstanceContext } from "../helpers/project-context";
import { FakeDatabase } from "./repository-fixture";

describe("CustomerPlanRepository active item bindings", () => {
	it("filters provider_price_bindings to published web bindings", async () => {
		const project = projectInstanceContext("acme");
		const database = new FakeDatabase(
			[
				// SET TRANSACTION ISOLATION LEVEL
				[],
				// owner query
				[
					{
						id: "cust-1",
						grant: null,
						protectedGrant: false,
						pendingCheckout: false,
						pendingChange: false,
					},
				],
				// pricingEnabled
				[],
				// subscriptions
				[
					{
						id: "sub-1",
						identity: "acct_1",
						sourceVersion: 1,
						sourceKey: "pro",
						permission: null,
						eligible: true,
						external: "sub_stripe_1",
						customer: "cus_1",
						provider: "stripe",
						version: "1",
						privatePlan: false,
						updated: "2027-01-01T00:00:00Z",
						rank: 10,
						state: "active",
						cancelling: false,
						renewal: "2027-02-01T00:00:00Z",
						pending: null,
						pendingAt: null,
					},
				],
				// schedules
				[],
				// plans
				[],
				// active items
				[],
			],
			{ strict: true },
		);

		await new CustomerPlanRepository(database as never).snapshot(project, "acct-1", false);
		database.assertConsumed();
		const itemsQuery = database.queries.at(-1) ?? "";
		expect(itemsQuery).toContain("FROM provider_price_bindings b");
		expect(itemsQuery).toContain("b.channel='web'");
		expect(itemsQuery).toContain("b.status='published'");
	});
});
