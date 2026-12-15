import { describe, expect, it } from "bun:test";
import { createOTP } from "@better-auth/utils/otp";
import {
	codeKind,
	generateRecoveryCodes,
	MerchantSecondFactor,
	matchTotpStep,
	RECOVERY_CODE_COUNT,
	SECOND_FACTOR_ENROLMENT_MS,
	type SecretSealer,
	UNENROLLED_SECRET,
} from "../../src/platform/second-factor";
import type { MerchantStore } from "../../src/platform/store";

// RFC 6238 appendix B: SHA-1, secret "12345678901234567890". A 6-digit code is the last six digits
// of the published 8-digit value, because both truncate the same 31-bit integer.
const rfcSecret = "12345678901234567890";
const vectors: readonly [number, string][] = [
	[59, "287082"],
	[1111111109, "081804"],
	[1111111111, "050471"],
	[1234567890, "005924"],
	[2000000000, "279037"],
	[20000000000, "353130"],
];

describe("TOTP step matching", () => {
	for (const [seconds, code] of vectors)
		it(`accepts the RFC 6238 vector at ${seconds} s and names its step`, async () => {
			expect(await matchTotpStep(rfcSecret, code, new Date(seconds * 1000))).toBe(
				Math.floor(seconds / 30),
			);
		});

	it("accepts a code one step either side of now and nothing further", async () => {
		// The 59 s vector belongs to step 1; it is checked at the step before, at, and after it.
		const code = "287082";
		expect(await matchTotpStep(rfcSecret, code, new Date(1_000))).toBe(1); // now is step 0
		expect(await matchTotpStep(rfcSecret, code, new Date(59_000))).toBe(1); // now is step 1
		expect(await matchTotpStep(rfcSecret, code, new Date(89_000))).toBe(1); // now is step 2
		expect(await matchTotpStep(rfcSecret, code, new Date(90_000))).toBeNull(); // now is step 3
	});

	it("does not accept a code for another secret", async () => {
		expect(await matchTotpStep("another secret entirely", "287082", new Date(59_000))).toBeNull();
	});

	it("refuses anything that is not six digits without computing a code", async () => {
		for (const code of ["", "12345", "1234567", "12345a", " 287082", "287082 ", "２８７０８２"])
			expect(await matchTotpStep(rfcSecret, code, new Date(59_000))).toBeNull();
	});
});

describe("code shapes", () => {
	it("tells an authenticator code from a recovery code and rejects the rest", () => {
		expect(codeKind("287082")).toBe("totp");
		expect(codeKind("aB3dE-9fGh1")).toBe("recovery_code");
		for (const input of ["", "28708", "2870820", "abcde12345", "abcde-1234", "abcde_12345"])
			expect(codeKind(input)).toBeNull();
	});
});

describe("recovery codes", () => {
	it("issues a full set of distinct codes in the form people can type", () => {
		const codes = generateRecoveryCodes();
		expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
		expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
		for (const code of codes) expect(codeKind(code)).toBe("recovery_code");
	});
});

describe("pending enrolment expiry", () => {
	const future = new Date("2026-01-01T00:05:00.000Z");

	async function codeAt(secret: string, now: Date): Promise<string> {
		const otp = createOTP(secret, { digits: 6, period: 30 });
		return await otp.hotp(Math.floor(now.getTime() / 30_000));
	}

	function fixture() {
		const row = {
			id: "factor-1",
			secret: UNENROLLED_SECRET,
			backup_codes: "[]",
			verified: false as boolean | null,
			failed_verification_count: 0,
			locked_until: null as Date | null,
			pending_secret: null as string | null,
			pending_secret_expires_at: null as Date | null,
			pending_session_id: null as string | null,
			last_used_step: null as number | null,
			backup_codes_remaining: 0,
		};
		const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
			const text = strings.join("?");
			if (text.includes("SELECT id,secret,backup_codes")) return [{ ...row }];
			if (text.includes("INSERT INTO platform_auth_two_factors")) return [];
			if (text.includes("UPDATE platform_auth_two_factors SET pending_secret=")) {
				row.pending_secret = values[0] as string;
				row.pending_secret_expires_at = values[1] as Date;
				row.pending_session_id = values[2] as string;
				return [];
			}
			if (text.includes("UPDATE platform_auth_two_factors SET failed_verification_count")) {
				row.failed_verification_count += 1;
				return [];
			}
			if (text.includes("UPDATE platform_auth_two_factors SET secret=pending_secret")) {
				const [step, _now, sealedCodes, remaining, id, pending, expiresAt, expiresAfter] =
					values as [number, Date, string, number, string, string, Date, Date];
				if (
					id !== row.id ||
					pending !== row.pending_secret ||
					values[8] !== row.pending_session_id ||
					expiresAt?.getTime() !== row.pending_secret_expires_at?.getTime() ||
					!(expiresAt.getTime() > expiresAfter.getTime())
				)
					return [];
				row.secret = row.pending_secret as string;
				row.pending_secret = null;
				row.pending_session_id = null;
				row.pending_secret_expires_at = null;
				row.verified = true;
				row.last_used_step = step;
				row.backup_codes = sealedCodes;
				row.backup_codes_remaining = remaining;
				row.failed_verification_count = 0;
				row.locked_until = null;
				return [{ id: row.id }];
			}
			throw new Error(`Unscripted second-factor query: ${text}`);
		};
		const store = {
			sql: Object.assign(sql, {
				begin: async (callback: (tx: typeof sql) => Promise<unknown>) => await callback(sql),
			}),
			rateLimit: async () => {},
		} as unknown as MerchantStore;
		const sealer: SecretSealer = {
			seal: async (plain) => `sealed:${plain}`,
			open: async (sealed) => sealed.replace(/^sealed:/, ""),
		};
		return { factor: new MerchantSecondFactor(store, sealer), row };
	}

	it("promotes a fresh pending secret and clears its deadline", async () => {
		const { factor, row } = fixture();
		await factor.beginEnrolment(
			{ id: "user-1", email: "owner@example.com", sessionId: "session-1" },
			future,
		);
		expect(row.pending_secret_expires_at).toEqual(
			new Date(future.getTime() + SECOND_FACTOR_ENROLMENT_MS),
		);
		const pending = (row.pending_secret ?? "").replace(/^sealed:/, "");
		const result = await factor.confirmEnrolment(
			"user-1",
			"session-1",
			await codeAt(pending, future),
			undefined,
			future,
		);
		expect(result.replaced).toBe(false);
		expect(result.recoveryCodes).toHaveLength(RECOVERY_CODE_COUNT);
		expect(row).toMatchObject({
			verified: true,
			pending_session_id: null,
			pending_secret: null,
			pending_secret_expires_at: null,
		});
	});

	it("rejects an expired or undated pending secret without promoting it", async () => {
		const { factor, row } = fixture();
		await factor.beginEnrolment(
			{ id: "user-1", email: "owner@example.com", sessionId: "session-1" },
			future,
		);
		const pending = (row.pending_secret ?? "").replace(/^sealed:/, "");
		const expiredNow = new Date(future.getTime() + SECOND_FACTOR_ENROLMENT_MS + 1_000);
		await expect(
			factor.confirmEnrolment(
				"user-1",
				"session-1",
				await codeAt(pending, expiredNow),
				undefined,
				expiredNow,
			),
		).rejects.toMatchObject({ code: "ENROLMENT_NOT_STARTED", status: 409 });
		expect(row).toMatchObject({
			verified: false,
			pending_secret: row.pending_secret,
			pending_secret_expires_at: new Date(future.getTime() + SECOND_FACTOR_ENROLMENT_MS),
		});
		row.pending_secret_expires_at = null;
		await expect(
			factor.confirmEnrolment(
				"user-1",
				"session-1",
				await codeAt(pending, future),
				undefined,
				future,
			),
		).rejects.toMatchObject({ code: "ENROLMENT_NOT_STARTED", status: 409 });
		expect(row.verified).toBe(false);
	});
});
