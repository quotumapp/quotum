import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { MerchantSessionView } from "../../src/platform/contracts";
import { CSRF_COOKIE, SESSION_COOKIE } from "../../src/platform/security";
import { MerchantBrowser, merchantFixture, testConfig } from "./fixture";

const minute = 60_000;
const day = 1440 * minute;
const start = new Date();
const f = merchantFixture({ now: () => start });
const path = "/api/platform/organizations/session-timeout";
const session = "/api/platform/session";
const passive = `${session}?activity=passive`;
beforeEach(() => f.reset());
afterAll(() => f.sql.close());

async function organization() {
	const owner = new MerchantBrowser(f);
	await owner.signup();
	await owner.json("/api/platform/organizations", { name: "Acme", slug: "acme" });
	return owner;
}
function setTimeoutFor(
	browser: MerchantBrowser,
	idleTimeoutMinutes: number,
	organizationSlug = "acme",
) {
	return browser.json(path, { organizationSlug, idleTimeoutMinutes });
}
async function secondSession() {
	const second = new MerchantBrowser(f);
	await second.login("owner@example.com");
	return second;
}

describe("merchant session policy", () => {
	it("defaults to one idle day without a membership, revalidates passively and caps at seven days", async () => {
		const browser = new MerchantBrowser(f);
		await browser.register();
		await browser.secondFactorSignIn("owner@example.com");
		const response = await browser.request(`${session}/exchange`, {});
		for (const cookie of [SESSION_COOKIE, CSRF_COOKIE]) {
			expect(
				response.headers
					.getSetCookie()
					.some((value) => value.startsWith(`${cookie}=`) && value.includes("Max-Age=604800")),
			).toBe(true);
		}
		f.advance(day - 1);
		expect(await browser.json(passive)).toMatchObject({
			idleTimeoutMinutes: 1440,
			idleExpiresAt: new Date(start.getTime() + day).toISOString(),
			absoluteExpiresAt: new Date(start.getTime() + 7 * day).toISOString(),
		});
		f.advance(1);
		expect((await browser.request(session)).status).toBe(401);
	});

	it("accepts exactly the presets, shows the configured value and audits only changes", async () => {
		const owner = await organization();
		const read = () => owner.json("/api/platform/team?organization=acme");
		expect((await read()).idleTimeoutMinutes).toBe(1440);
		const body = { organizationSlug: "acme", idleTimeoutMinutes: 15 };
		const options = { key: "session-timeout-1" };
		expect(await owner.json<typeof body>(path, body, options)).toEqual(body);
		expect(await owner.json<typeof body>(path, body, options)).toEqual(body);
		expect((await owner.request(path, { ...body, idleTimeoutMinutes: 60 }, options)).status).toBe(
			409,
		);
		for (const minutes of [15, 30, 60, 240, 480, 720, 1440, 4320, 10080]) {
			await setTimeoutFor(owner, minutes);
			expect((await read()).idleTimeoutMinutes).toBe(minutes);
			expect((await owner.json(session)).idleTimeoutMinutes).toBe(minutes);
		}
		for (const invalid of [0, 14, 16, 30.5, 10081, "15", null]) {
			expect((await owner.request(path, { ...body, idleTimeoutMinutes: invalid })).status).toBe(
				400,
			);
		}
		const changes =
			await f.sql`SELECT metadata FROM platform_audit_events WHERE action='organization.session_timeout_updated'`;
		expect(changes).toHaveLength(9);
		expect(changes).toContainEqual({
			metadata: { previousIdleTimeoutMinutes: 1440, idleTimeoutMinutes: 15 },
		});
		f.advance(6 * day);
		const active = await owner.json<MerchantSessionView>(session);
		expect(active.idleExpiresAt).toBe(active.absoluteExpiresAt);
		f.advance(day);
		expect((await owner.request(session)).status).toBe(401);
	});

	it("checks the current role, tenant, CSRF and idempotency key before changing the timeout", async () => {
		const owner = await organization();
		const body = { organizationSlug: "acme", idleTimeoutMinutes: 480 };
		for (const [header, status] of [
			["x-csrf-token", 403],
			["idempotency-key", 400],
			["origin", 403],
		] as const) {
			expect((await owner.request(path, body, { headers: { [header]: "" } })).status).toBe(status);
		}
		expect((await owner.request(path, { ...body, organizationSlug: "elsewhere" })).status).toBe(
			403,
		);
		for (const role of ["Developer", "Operator", "Viewer"]) {
			await f.sql`UPDATE platform_memberships SET role=${role}`;
			expect((await owner.request(path, body)).status).toBe(403);
		}
		await f.sql`UPDATE platform_memberships SET role='Admin'`;
		expect(await owner.json<typeof body>(path, body)).toEqual(body);
	});

	it("uses only active memberships in active organizations and keeps the configured values independent", async () => {
		const owner = await organization();
		await setTimeoutFor(owner, 4320);
		await owner.json("/api/platform/organizations", { name: "Bravo", slug: "bravo" });
		await setTimeoutFor(owner, 30, "bravo");
		expect((await owner.json(session)).idleTimeoutMinutes).toBe(30);
		expect((await owner.json("/api/platform/team?organization=acme")).idleTimeoutMinutes).toBe(
			4320,
		);
		await f.sql`UPDATE platform_organizations SET status='suspended' WHERE slug='bravo'`;
		expect((await owner.json(session)).idleTimeoutMinutes).toBe(4320);
		await f.sql`UPDATE platform_organizations SET status='active' WHERE slug='bravo'`;
		await f.sql`UPDATE platform_memberships SET status='removed' WHERE organization_id=(SELECT id FROM platform_organizations WHERE slug='bravo')`;
		expect((await owner.json(session)).idleTimeoutMinutes).toBe(4320);
	});

	it("shortens an existing session immediately and never resurrects an expired sign-in", async () => {
		const owner = await organization();
		const expired = await secondSession();
		const silent = await secondSession();
		f.advance(30 * minute);
		await setTimeoutFor(owner, 30);
		expect((await expired.request(session)).status).toBe(401);
		f.advance(10 * minute);
		await setTimeoutFor(owner, 1440);
		for (const browser of [expired, silent])
			expect((await browser.request(session)).status).toBe(401);
		expect((await owner.request(session)).status).toBe(200);
	});

	it("extends live sessions from their last activity and enforces the cutoff on locked writes", async () => {
		const owner = await organization();
		await setTimeoutFor(owner, 30);
		const other = await secondSession();
		const identity = await f.store.authenticate(
			new Request(testConfig.origin, {
				headers: { cookie: `${SESSION_COOKIE}=${other.cookies.get(SESSION_COOKIE)}` },
			}),
		);
		f.advance(29 * minute);
		await setTimeoutFor(owner, 60);
		f.advance(minute);
		expect((await other.json(passive)).idleExpiresAt).toBe(
			new Date(start.getTime() + 60 * minute).toISOString(),
		);
		await setTimeoutFor(owner, 15);
		await expect(
			f.store.idempotent(identity, "locked-test", {}, async () => true),
		).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
		await setTimeoutFor(owner, 10080);
		expect((await other.request(passive)).status).toBe(401);
	});
});
