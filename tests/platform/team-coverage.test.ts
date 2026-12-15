import { describe, expect, it } from "bun:test";
import type { MerchantSql } from "../../src/platform/database";
import type { MerchantMailer } from "../../src/platform/email";
import type { MerchantIdentity, MerchantStore } from "../../src/platform/store";
import { MerchantTeam } from "../../src/platform/team";

const now = new Date("2026-06-01T00:00:00.000Z");
const future = new Date("2026-06-02T00:00:00.000Z");
const past = new Date("2026-05-31T00:00:00.000Z");
const identity = {
	principalId: "principal-1",
	email: "member@example.test",
} as MerchantIdentity;
const member = {
	id: "member-1",
	organization_id: "organization-1",
	revision: 1,
	role: "Admin",
	status: "active",
	member_limit: 5,
};
const inviteRow = {
	id: "invite-1",
	organization_id: "organization-1",
	name: "Acme",
	slug: "acme",
	email: identity.email,
	role: "Developer",
	status: "valid",
	expires_at: future,
	inviter_membership_id: "inviter-1",
	inviter_revision: 1,
	accepted_by: null,
};

function fakeSql(handler: (text: string) => unknown[]) {
	const sql = Object.assign(async (strings: TemplateStringsArray) => handler(strings.join("?")), {
		begin: (work: (tx: MerchantSql) => Promise<unknown>) => work(sql as unknown as MerchantSql),
		query: async () => [],
	});
	return sql as unknown as MerchantSql;
}

function fakeTeam(
	options: {
		member?: typeof member | undefined;
		mailerError?: Error;
		sql?: MerchantSql;
		send?: MerchantMailer["send"];
	} = {},
) {
	const sends: unknown[] = [];
	const audits: unknown[] = [];
	const rateLimits: unknown[] = [];
	const store = {
		sql: options.sql ?? fakeSql(() => []),
		config: { origin: "https://app.quotum.test" },
		hash: (value: string) => `hash(${value})`,
		now: () => now,
		async membership() {
			return options.member ?? member;
		},
		async idempotent(
			_identity: MerchantIdentity,
			_key: string,
			_parts: unknown[],
			work: (tx: MerchantSql) => Promise<unknown>,
		) {
			return work(store.sql);
		},
		async audit(...args: unknown[]) {
			audits.push(args);
		},
		async rateLimit(...args: unknown[]) {
			rateLimits.push(args);
		},
	};
	const mailer = {
		async send(message: unknown) {
			sends.push(message);
			if (options.mailerError) throw options.mailerError;
			if (options.send) await options.send(message as never);
		},
	};
	return {
		audits,
		rateLimits,
		sends,
		team: new MerchantTeam(store as unknown as MerchantStore, mailer as unknown as MerchantMailer),
	};
}

describe("MerchantTeam coverage", () => {
	it("reports a missing invitation for token preview", async () => {
		const { team } = fakeTeam({ sql: fakeSql(() => []) });
		await expect(team.preview("missing-token", null)).rejects.toMatchObject({
			code: "INVITATION_NOT_FOUND",
		});
	});

	it("rejects accepting an invitation addressed to another email", async () => {
		const sql = fakeSql((text) => {
			if (text.includes("platform_invitations i JOIN platform_organizations")) return [inviteRow];
			if (text.includes("platform_memberships m JOIN platform_organizations"))
				return [
					{
						role: "Owner",
						status: "active",
						revision: 1,
						organization_status: "active",
					},
				];
			return [];
		});
		const { team } = fakeTeam({ sql });
		await expect(
			team.accept({ ...identity, email: "other@example.test" }, "key", "token"),
		).rejects.toMatchObject({
			code: "INVITATION_WRONG_EMAIL",
			message: "Sign in with the invited email address.",
			status: 409,
		});
	});

	it("rejects invalid replacements and active or suspended members on invite", async () => {
		const invalidReplace = fakeTeam({
			sql: fakeSql((text) => {
				if (text.includes("FROM platform_invitations WHERE id=")) return [];
				return [];
			}),
		});
		await expect(
			invalidReplace.team.invite(
				identity,
				"key-1",
				{
					organizationSlug: "acme",
					email: identity.email,
					role: "Developer",
				},
				"old-invite",
			),
		).rejects.toMatchObject({ code: "INVITATION_NOT_FOUND" });

		const activeMember = fakeTeam({
			sql: fakeSql((text) => {
				if (text.includes("SELECT m.status FROM platform_memberships"))
					return [{ status: "active" }];
				return [];
			}),
		});
		await expect(
			activeMember.team.invite(identity, "key-2", {
				organizationSlug: "acme",
				email: identity.email,
				role: "Developer",
			}),
		).rejects.toMatchObject({ code: "ALREADY_MEMBER" });

		const suspendedMember = fakeTeam({
			sql: fakeSql((text) => {
				if (text.includes("SELECT m.status FROM platform_memberships"))
					return [{ status: "suspended" }];
				return [];
			}),
		});
		await expect(
			suspendedMember.team.invite(identity, "key-3", {
				organizationSlug: "acme",
				email: identity.email,
				role: "Developer",
			}),
		).rejects.toMatchObject({ code: "MEMBER_SUSPENDED" });
	});

	it("marks a saved invitation failed when mail delivery throws", async () => {
		const sql = fakeSql((text) => {
			if (text.includes("INSERT INTO platform_invitations")) return [{ id: "invite-1" }];
			if (text.includes("platform_invitations i JOIN platform_organizations")) return [inviteRow];
			if (text.includes("platform_memberships m JOIN platform_organizations"))
				return [{ role: "Owner", status: "active", revision: 1, organization_status: "active" }];
			if (text.includes("SELECT (SELECT count(*)")) return [{ used: 1, member_limit: 5 }];
			return [];
		});
		const { team } = fakeTeam({ sql, mailerError: new Error("smtp down") });
		await expect(
			team.invite(identity, "key-mail", {
				organizationSlug: "acme",
				email: identity.email,
				role: "Developer",
			}),
		).rejects.toMatchObject({ code: "EMAIL_DELIVERY_FAILED", status: 503 });
	});

	it("reports missing invitations on resend and protects owners and seats on updates", async () => {
		const missingResend = fakeTeam({ sql: fakeSql(() => []) });
		await expect(
			missingResend.team.resend(identity, "key-1", "invite-1", "acme"),
		).rejects.toMatchObject({ code: "INVITATION_NOT_FOUND" });

		const owner = fakeTeam({
			sql: fakeSql((text) => {
				if (text.includes("FROM platform_memberships WHERE id="))
					return [{ principal_id: "owner-1", role: "Owner", status: "active" }];
				return [];
			}),
		});
		await expect(
			owner.team.updateMember(identity, "key-2", "owner-1", {
				organizationSlug: "acme",
				role: "Admin",
			}),
		).rejects.toMatchObject({ code: "OWNER_PROTECTED", status: 403 });

		const full = fakeTeam({
			sql: fakeSql((text) => {
				if (text.includes("FROM platform_memberships WHERE id="))
					return [{ principal_id: "member-2", role: "Developer", status: "suspended" }];
				if (text.includes("count(*)::int AS used")) return [{ used: 5 }];
				return [];
			}),
		});
		await expect(
			full.team.updateMember(identity, "key-3", "member-2", {
				organizationSlug: "acme",
				status: "active",
			}),
		).rejects.toMatchObject({ code: "SEAT_LIMIT", status: 409 });
	});

	it("requests replacement only for expired invitations with an active inviter", async () => {
		const lookupSql = (row: typeof inviteRow | undefined) =>
			fakeSql((text) => {
				if (text.includes("platform_invitations i JOIN platform_organizations"))
					return row ? [row] : [];
				if (text.includes("SELECT u.email FROM platform_memberships"))
					return [{ email: "owner@example.test" }];
				return [];
			});
		const missing = fakeTeam({ sql: lookupSql(undefined) });
		expect(await missing.team.requestReplacement("token")).toEqual({ status: "requested" });
		expect(missing.rateLimits).toHaveLength(1);

		const stillValid = fakeTeam({ sql: lookupSql(inviteRow) });
		expect(await stillValid.team.requestReplacement("token", true)).toEqual({
			status: "requested",
		});

		const expired = fakeTeam({ sql: lookupSql({ ...inviteRow, expires_at: past }) });
		expect(await expired.team.requestReplacement("hashed-token", true)).toEqual({
			status: "requested",
		});
		expect(expired.sends).toHaveLength(1);
		expect(expired.sends[0]).toMatchObject({
			to: "owner@example.test",
			kind: "invite_request",
		});
	});
});
