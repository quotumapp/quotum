import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { InvitationView, TeamView } from "../../src/platform/contracts";
import { MerchantBrowser, merchantFixture } from "./fixture";

const f = merchantFixture();
beforeEach(() => f.reset());
afterAll(() => f.sql.close());

async function teamScenario() {
	const owner = new MerchantBrowser(f);
	await owner.signup();
	await owner.json("/api/platform/onboarding/organization", {
		name: "Acme Company",
		slug: "acme",
	});
	const addMember = async (email: string, role: "Admin" | "Viewer") => {
		await f.sql`DELETE FROM platform_rate_limits`;
		const member = new MerchantBrowser(f);
		await member.signup(email);
		await owner.json("/api/platform/team/invitations", {
			organizationSlug: "acme",
			email,
			role,
		});
		await member.json("/api/platform/invitations/accept", {
			token: f.mailer.link("invitation", email),
		});
		return member;
	};
	const admin = await addMember("admin@example.com", "Admin");
	const viewer = await addMember("viewer@example.com", "Viewer");
	const pending = await owner.json<InvitationView>("/api/platform/team/invitations", {
		organizationSlug: "acme",
		email: "pending@example.com",
		role: "Developer",
	});
	return { owner, admin, viewer, pending };
}

describe("team list visibility", () => {
	it("gives Owner and Admin full member and pending-invite emails with management enabled", async () => {
		const { owner, admin, pending } = await teamScenario();
		for (const browser of [owner, admin]) {
			const team = await browser.json<TeamView>("/api/platform/team?organization=acme");
			expect(team.canManage).toBe(true);
			expect(team.members.map((member) => member.email).sort()).toEqual([
				"admin@example.com",
				"owner@example.com",
				"viewer@example.com",
			]);
			expect(team.invitations.find((invite) => invite.id === pending.id)?.email).toBe(
				"pending@example.com",
			);
		}
	});

	it("masks other members and pending invitees for a Viewer while keeping their own email", async () => {
		const { viewer, pending } = await teamScenario();
		const team = await viewer.json<TeamView>("/api/platform/team?organization=acme");
		expect(team.canManage).toBe(false);
		const emailByRole = Object.fromEntries(
			team.members.map((member) => [member.role, member.email]),
		);
		expect(emailByRole).toEqual({
			Owner: "o***@example.com",
			Admin: "a***@example.com",
			Viewer: "viewer@example.com",
		});
		expect(team.invitations.find((invite) => invite.id === pending.id)?.email).toBe(
			"p***@example.com",
		);
		const serialized = JSON.stringify(team);
		expect(serialized).not.toContain("owner@example.com");
		expect(serialized).not.toContain("admin@example.com");
		expect(serialized).not.toContain("pending@example.com");
	});
});
