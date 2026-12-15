import { describe, expect, it } from "bun:test";
import type { MerchantSql } from "../../src/platform/database";
import { MerchantSecondFactor, type SecretSealer } from "../../src/platform/second-factor";
import type { MerchantStore } from "../../src/platform/store";

const now = new Date("2026-06-01T00:00:00.000Z");

function row(overrides: Record<string, unknown> = {}) {
	return {
		id: "factor-1",
		secret: "sealed-secret",
		backup_codes: "sealed-codes",
		verified: true,
		failed_verification_count: 0,
		locked_until: null,
		pending_secret: null,
		pending_secret_expires_at: null,
		last_used_step: null,
		backup_codes_remaining: 2,
		...overrides,
	};
}

function fakeFactor(options: {
	row?: Record<string, unknown> | null;
	updates?: unknown[][];
	open?: (sealed: string) => Promise<string>;
}) {
	const statements: string[] = [];
	const updates = options.updates ?? [];
	const sql = Object.assign(
		async (strings: TemplateStringsArray) => {
			const text = strings.join("?");
			statements.push(text);
			if (text.includes("SELECT id,secret,backup_codes")) {
				return options.row ? [options.row] : [];
			}
			if (text.includes("UPDATE platform_auth_two_factors")) {
				return updates.shift() ?? [];
			}
			return [];
		},
		{
			begin: (work: (tx: MerchantSql) => Promise<unknown>) => work(sql as unknown as MerchantSql),
			query: async () => [],
		},
	) as unknown as MerchantSql;
	const sealer: SecretSealer = {
		async seal(value: string) {
			return `sealed:${value}`;
		},
		async open(sealed: string) {
			if (options.open) return options.open(sealed);
			return sealed.replace(/^sealed:/, "");
		},
	};
	const store = {
		sql,
		now: () => now,
		hash: (value: string) => value,
		rateLimit: async () => undefined,
	};
	const factor = new MerchantSecondFactor(store as unknown as MerchantStore, sealer);
	return { factor, statements };
}

describe("MerchantSecondFactor coverage", () => {
	it("handles unreadable and invalid recovery-code storage", async () => {
		const unreadable = fakeFactor({
			row: row(),
			open: async () => {
				throw new Error("cannot open");
			},
		});
		expect(await unreadable.factor.claimRecoveryCode("user-1", "AAAAA-BBBBB")).toBe(false);
		await unreadable.factor.syncRecoveryCount("user-1");
		expect(
			unreadable.statements.some((text) => text.includes("UPDATE platform_auth_two_factors")),
		).toBe(false);

		const notArray = fakeFactor({ row: row(), open: async () => "{}" });
		expect(await notArray.factor.claimRecoveryCode("user-1", "AAAAA-BBBBB")).toBe(false);

		const notFound = fakeFactor({ row: row(), open: async () => '["CCCCC-DDDDD"]' });
		expect(await notFound.factor.claimRecoveryCode("user-1", "AAAAA-BBBBB")).toBe(false);

		const raced = fakeFactor({
			row: row(),
			open: async () => '["AAAAA-BBBBB","CCCCC-DDDDD"]',
			updates: [[]],
		});
		expect(await raced.factor.claimRecoveryCode("user-1", "AAAAA-BBBBB")).toBe(false);

		const claimed = fakeFactor({
			row: row(),
			open: async () => '["AAAAA-BBBBB","CCCCC-DDDDD"]',
			updates: [[{ id: "factor-1" }]],
		});
		expect(await claimed.factor.claimRecoveryCode("user-1", "AAAAA-BBBBB")).toBe(true);
	});

	it("rejects malformed codes and invalid recovery codes after counting failures", async () => {
		const malformed = fakeFactor({ row: row() });
		await expect(malformed.factor.verifyCode("user-1", "invalid")).rejects.toMatchObject({
			code: "INVALID_CODE",
			message: "Enter the 6-digit code shown in your authenticator app, or a recovery code.",
		});

		const wrongRecovery = fakeFactor({
			row: row(),
			open: async () => '["CCCCC-DDDDD"]',
			updates: [[]],
		});
		await expect(wrongRecovery.factor.verifyCode("user-1", "AAAAA-BBBBB")).rejects.toMatchObject({
			code: "INVALID_CODE",
		});
		expect(
			wrongRecovery.statements.some((text) => text.includes("failed_verification_count+1")),
		).toBe(true);
	});

	it("clears lapsed locks, rejects missing enrolments and wrong enrolment codes", async () => {
		const lapsed = fakeFactor({
			row: row({ locked_until: new Date(now.getTime() - 1000) }),
			open: async () => "secret",
		});
		expect(await lapsed.factor.claimTotp("user-1", "not-a-code", now)).toEqual({
			status: "mismatch",
		});
		expect(
			lapsed.statements.some((text) =>
				text.includes("SET failed_verification_count=0,locked_until=NULL"),
			),
		).toBe(true);

		const missingPending = fakeFactor({
			row: row({ verified: false, pending_secret: null }),
		});
		await expect(
			missingPending.factor.confirmEnrolment("user-1", "session-1", "123456", undefined, now),
		).rejects.toMatchObject({
			code: "ENROLMENT_NOT_STARTED",
			status: 409,
		});

		await expect(
			missingPending.factor.confirmEnrolment("user-1", "session-1", "bad", undefined, now),
		).rejects.toMatchObject({ code: "INVALID_CODE" });

		const wrongCode = fakeFactor({
			row: row({
				verified: false,
				pending_secret: "sealed-pending",
				pending_session_id: "session-1",
				pending_secret_expires_at: new Date(now.getTime() + 60_000),
			}),
			open: async () => "secret",
		});
		await expect(
			wrongCode.factor.confirmEnrolment("user-1", "session-1", "123456", undefined, now),
		).rejects.toMatchObject({ code: "INVALID_CODE" });
	});
});
