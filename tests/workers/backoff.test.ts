import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import {
	calculateNextAttemptAt,
	calculateNextRetryAt,
	calculateNextRetryDelayMs,
	calculateRetryDelayMs,
	normalizeWorkerError,
} from "../../src/workers/backoff";
import { PROPERTY_SEED } from "../helpers/property";

describe("projection worker backoff", () => {
	it("rounds relative retry jitter up without reviving exhausted attempts", () => {
		expect(calculateRetryDelayMs({ attempts: 0, maxAttempts: 10, jitterMs: 0.25 })).toBe(60_001);
		expect(calculateRetryDelayMs({ attempts: 9, maxAttempts: 10, jitterMs: 0.25 })).toBeNull();
		expect(calculateNextRetryDelayMs({ attempts: 9, maxAttempts: 10, jitterMs: 0.25 })).toBe(
			86_400_001,
		);
	});

	it("uses capped exponential backoff", () => {
		const now = new Date("2026-05-31T00:00:00.000Z");

		expect(calculateNextAttemptAt({ attempts: 0, maxAttempts: 10, now, jitterMs: 0 })).toEqual(
			new Date("2026-05-31T00:01:00.000Z"),
		);
		expect(calculateNextAttemptAt({ attempts: 4, maxAttempts: 10, now, jitterMs: 0 })).toEqual(
			new Date("2026-05-31T00:16:00.000Z"),
		);
	});

	it("returns null after the final attempt", () => {
		const now = new Date("2026-05-31T00:00:00.000Z");
		expect(calculateNextAttemptAt({ attempts: 9, maxAttempts: 10, now, jitterMs: 0 })).toBeNull();
		expect(calculateNextAttemptAt({ attempts: 10, maxAttempts: 10, now, jitterMs: 0 })).toBeNull();
	});

	it("applies the 24h cap at the overflow boundary", () => {
		const now = new Date("2026-05-31T00:00:00.000Z");
		expect(calculateNextAttemptAt({ attempts: 8, maxAttempts: 10, now, jitterMs: 0 })).toEqual(
			new Date("2026-05-31T04:16:00.000Z"),
		);
		expect(calculateNextAttemptAt({ attempts: 10, maxAttempts: 100, now, jitterMs: 0 })).toEqual(
			new Date("2026-05-31T17:04:00.000Z"),
		);
		expect(calculateNextAttemptAt({ attempts: 11, maxAttempts: 100, now, jitterMs: 0 })).toEqual(
			new Date("2026-06-01T00:00:00.000Z"),
		);
		expect(calculateNextAttemptAt({ attempts: 1100, maxAttempts: 2000, now, jitterMs: 0 })).toEqual(
			new Date("2026-06-01T00:00:00.000Z"),
		);
	});

	it("adds explicit jitter and keeps default jitter in range", () => {
		const now = new Date("2026-05-31T00:00:00.000Z");
		expect(calculateNextAttemptAt({ attempts: 0, maxAttempts: 10, now, jitterMs: 999 })).toEqual(
			new Date(now.getTime() + 60_999),
		);
		const delays = Array.from({ length: 200 }, () => {
			const next = calculateNextAttemptAt({ attempts: 0, maxAttempts: 10, now });
			if (next === null) {
				throw new Error("expected a retry delay");
			}
			return next.getTime() - now.getTime();
		});
		expect(
			delays.every((delay) => delay >= 60_000 && delay < 61_000 && Number.isInteger(delay)),
		).toBe(true);
	});

	it("is null exactly at the maxAttempts boundary and otherwise monotonic", () => {
		const now = new Date("2026-05-31T00:00:00.000Z");
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 60 }),
				fc.integer({ min: 2, max: 100 }),
				(attempts, maxAttempts) => {
					const next = calculateNextAttemptAt({
						attempts,
						maxAttempts,
						now,
						jitterMs: 0,
					});
					const exhausted = attempts + 1 >= maxAttempts;
					expect(next === null).toBe(exhausted);
					if (next === null) return;
					const delay = next.getTime() - now.getTime();
					expect(delay).toBeGreaterThanOrEqual(60_000);
					expect(delay).toBeLessThanOrEqual(86_400_000);
					const later = calculateNextAttemptAt({
						attempts: attempts + 1,
						maxAttempts,
						now,
						jitterMs: 0,
					});
					expect(later === null || later.getTime() >= next.getTime()).toBe(true);
				},
			),
			{ seed: PROPERTY_SEED },
		);
	});

	it("keeps retrying at the longest delay once the attempts are spent", () => {
		const now = new Date("2026-05-31T00:00:00.000Z");
		const day = new Date("2026-06-01T00:00:00.000Z");
		// Before the budget is spent it is the same capped exponential backoff.
		expect(calculateNextRetryAt({ attempts: 0, maxAttempts: 10, now, jitterMs: 0 })).toEqual(
			calculateNextAttemptAt({ attempts: 0, maxAttempts: 10, now, jitterMs: 0 }) as Date,
		);
		expect(calculateNextRetryAt({ attempts: 8, maxAttempts: 10, now, jitterMs: 0 })).toEqual(
			new Date("2026-05-31T04:16:00.000Z"),
		);
		// The attempt that spends the budget, and every later one, waits 24 hours.
		for (const attempts of [9, 10, 25, 1100, 100_000]) {
			expect(calculateNextAttemptAt({ attempts, maxAttempts: 10, now, jitterMs: 0 })).toBeNull();
			expect(calculateNextRetryAt({ attempts, maxAttempts: 10, now, jitterMs: 0 })).toEqual(day);
		}
		expect(calculateNextRetryAt({ attempts: 9, maxAttempts: 10, now, jitterMs: 750 })).toEqual(
			new Date(day.getTime() + 750),
		);
	});

	it("never returns a missing or past retry time", () => {
		const now = new Date("2026-05-31T00:00:00.000Z");
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 5000 }),
				fc.integer({ min: 1, max: 100 }),
				fc.integer({ min: 0, max: 999 }),
				(attempts, maxAttempts, jitterMs) => {
					const next = calculateNextRetryAt({ attempts, maxAttempts, now, jitterMs });
					const delay = next.getTime() - now.getTime();
					expect(delay).toBeGreaterThanOrEqual(60_000);
					expect(delay).toBeLessThanOrEqual(86_400_000 + jitterMs);
				},
			),
			{ seed: PROPERTY_SEED },
		);
	});

	it("normalizes worker errors", () => {
		expect(normalizeWorkerError(new Error("failed"))).toBe("failed");
		expect(normalizeWorkerError("string error")).toBe("string error");
		expect(normalizeWorkerError({ reason: "bad" })).toBe('{"reason":"bad"}');
	});

	it("falls back when worker errors cannot be stringified", () => {
		expect(normalizeWorkerError(undefined)).toBe("Unknown worker error");
		expect(normalizeWorkerError(Symbol("x"))).toBe("Unknown worker error");
		expect(normalizeWorkerError(() => undefined)).toBe("Unknown worker error");
	});
});
