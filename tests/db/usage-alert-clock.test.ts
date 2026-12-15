import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import {
	recordUsageAlertDelta,
	type UsageAlertRow,
} from "../../src/db/repository/controls-runtime";
import { FakeDatabase } from "./repository-fixture";

const alert: UsageAlertRow = {
	id: "5",
	entity_id: null,
	interval: "day",
	interval_count: 1,
	threshold_type: "absolute",
	threshold_value: "1",
	feature_key: "api_requests",
};

describe("usage alert database clock", () => {
	afterEach(() => setSystemTime());

	it("records a day-window delta on the database clock when the host clock runs ahead", async () => {
		const dbNow = new Date("2026-10-31T12:00:00.000Z");
		const dbWindowStart = "2026-10-31T00:00:00.000Z";
		setSystemTime(new Date(dbNow.getTime() + 2 * 86_400_000));
		const database = new FakeDatabase(
			[
				[{ current_time: dbNow.toISOString() }],
				[],
				[
					{
						window_start_at: dbWindowStart,
						current_value: "0",
						threshold_value: "1",
						crossed: false,
						crossing_sequence: 0,
					},
				],
				[{ alert_id: "5" }],
				[],
				[{ subscribed: false }],
			],
			{ strict: true },
		);

		await recordUsageAlertDelta(database as never, {
			projectId: "project-1",
			customerId: "customer-1",
			entityId: null,
			featureId: "7",
			delta: "1",
			alerts: [alert],
		});

		expect(database.queries[0]).toContain("CURRENT_TIMESTAMP");
		expect(database.params[1]).toContain(dbWindowStart);
		expect(database.params[1]).not.toContain("2026-11-02T00:00:00.000Z");
		expect(database.params[3]).toContain(dbNow.toISOString());
		expect(database.params[3]).toContain(dbWindowStart);
		expect(database.params[4]).toContain(dbWindowStart);
		database.assertConsumed();
	});
});
