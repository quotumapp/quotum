import { describe, expect, it } from "bun:test";
import type { MerchantSql } from "../../src/platform/database";
import type { MerchantSecondFactor } from "../../src/platform/second-factor";
import { actionCapability, MerchantStepUp } from "../../src/platform/step-up";
import type { MerchantIdentity, MerchantStore } from "../../src/platform/store";

const now = new Date("2026-06-01T00:00:00.000Z");
const identity = {
	principalId: "principal-1",
	authUserId: "auth-user-1",
	sessionId: "session-1",
	email: "owner@example.test",
} as MerchantIdentity;
const scope = {
	kind: "merchant" as const,
	organizationSlug: "acme",
	projectKey: "app",
	environment: "sandbox",
} as const;

function sqlWith(handler: (text: string) => unknown[]): MerchantSql {
	const sql = Object.assign(async (strings: TemplateStringsArray) => handler(strings.join("?")), {
		begin: (work: (tx: MerchantSql) => Promise<unknown>) => work(sql as unknown as MerchantSql),
		query: async () => [],
	});
	return sql as unknown as MerchantSql;
}

function challengeRow(overrides: Record<string, unknown> = {}) {
	return {
		id: "challenge-1",
		session_id: identity.sessionId,
		scope,
		action: "operations.recover",
		target: "POST /api/billing/recover",
		return_to: "/",
		request: null,
		expires_at: new Date(now.getTime() + 60_000),
		created_at: now,
		verified_at: null,
		consumed_at: null,
		failed_attempts: 0,
		...overrides,
	};
}

function stepUpStore(sql: MerchantSql, secondFactor: Partial<MerchantSecondFactor> = {}) {
	const store = {
		sql,
		now: () => now,
		hash: (value: string) => `hash(${value})`,
		rateLimit: async () => undefined,
		audit: async () => undefined,
		async idempotent(
			_identity: MerchantIdentity,
			_key: string,
			_parts: unknown[],
			work: (tx: MerchantSql) => Promise<unknown>,
		) {
			return work(sql);
		},
		async membership() {
			return {
				id: "member-1",
				organization_id: "organization-1",
				principal_id: identity.principalId,
				role: "Owner",
				revision: 1,
				name: "Acme",
				slug: "acme",
				member_limit: 5,
			};
		},
	};
	const factor = {
		isEnrolled: async () => true,
		verifyCode: async () => "totp",
		...secondFactor,
	};
	return new MerchantStepUp(
		store as unknown as MerchantStore,
		factor as unknown as MerchantSecondFactor,
	);
}

describe("MerchantStepUp coverage", () => {
	it("maps actions and rejects unsupported step-up actions", () => {
		expect(actionCapability("connections.manage", "sandbox")).toBe("sandbox.configure");
		expect(actionCapability("credentials.rotate", "sandbox")).toBe("sandbox.credentials.rotate");
		expect(actionCapability("operations.recover", "sandbox")).toBe("operations.recover");
		expect(() => actionCapability("unknown.action", "sandbox")).toThrow(
			"This action does not support step-up authentication.",
		);
	});

	it("rejects invalid targets, saved-credential requests and mismatched payloads", async () => {
		const stepUp = stepUpStore(sqlWith(() => []));
		await expect(
			stepUp.create(identity, "key-1", {
				scope,
				action: "connections.manage",
				target: "not-a-target",
				returnTo: "/",
			}),
		).rejects.toMatchObject({ code: "ACTION_REJECTED" });
		await expect(
			stepUp.create(identity, "key-2", {
				scope,
				action: "connections.manage",
				target: "00000000-0000-4000-8000-000000000001",
				returnTo: "/",
				request: { method: "POST", path: "/api/x", body: {}, idempotencyKey: "idem" },
			}),
		).rejects.toMatchObject({ code: "REQUEST_REJECTED" });
		await expect(
			stepUp.create(identity, "key-3", {
				scope,
				action: "operations.recover",
				target: `POST /api/billing/recover ${"0".repeat(64)}`,
				returnTo: "/",
				request: { method: "POST", path: "/api/billing/other", body: {}, idempotencyKey: "idem" },
			}),
		).rejects.toMatchObject({ code: "ACTION_MISMATCH", status: 409 });
	});

	it("rejects already-completed and expired challenges", async () => {
		const alreadyCompleted = stepUpStore(
			sqlWith((text) =>
				text.includes("SELECT * FROM platform_step_up_grants")
					? [challengeRow({ verified_at: now })]
					: [],
			),
		);
		await expect(
			alreadyCompleted.complete(identity, "challenge-1", "123456"),
		).rejects.toMatchObject({ code: "STEP_UP_USED", status: 409 });

		const expired = stepUpStore(
			sqlWith((text) => {
				if (text.includes("SELECT * FROM platform_step_up_grants")) return [challengeRow()];
				return [];
			}),
		);
		await expect(expired.complete(identity, "challenge-1", "123456")).rejects.toMatchObject({
			code: "SESSION_EXPIRED",
			status: 401,
		});

		let grantReads = 0;
		const raced = stepUpStore(
			sqlWith((text) => {
				if (text.includes("SELECT * FROM platform_step_up_grants")) {
					grantReads += 1;
					return [challengeRow({ verified_at: grantReads > 1 ? now : null })];
				}
				if (text.includes("SELECT id FROM platform_merchant_sessions"))
					return [{ id: "session-1" }];
				return [];
			}),
		);
		await expect(raced.complete(identity, "challenge-1", "123456")).rejects.toMatchObject({
			code: "STEP_UP_USED",
			status: 409,
		});
	});
});
