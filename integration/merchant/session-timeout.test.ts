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

async function waitForBlockedChange(blocker: number) {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const rows = await f.sql`SELECT 1 FROM pg_stat_activity
			WHERE datname=current_database() AND wait_event_type='Lock'
				AND ${blocker}=ANY(pg_blocking_pids(pid))`;
		if (rows.length) return;
		await Bun.sleep(20);
	}
	throw new Error("The timeout change did not reach the held lock");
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

	for (const lock of ["principal", "audit"] as const) {
		it(`preserves idle expiry when a timeout increase waits for the ${lock} lock`, async () => {
			const owner = await organization();
			await setTimeoutFor(owner, 30);
			const rejected = await secondSession();
			const silent = await secondSession();
			f.advance(29 * minute);
			let change!: Promise<unknown>;
			await f.sql.begin(async (tx) => {
				if (lock === "principal") await tx`SELECT id FROM platform_principals FOR NO KEY UPDATE`;
				else await tx`LOCK TABLE platform_audit_events IN SHARE MODE`;
				const [blocker] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
				if (!blocker) throw new Error("Missing blocking connection");
				change = setTimeoutFor(owner, 60);
				await waitForBlockedChange(blocker.pid);
				f.advance(minute);
				expect((await rejected.request(passive)).status).toBe(401);
			});
			await change;
			expect((await rejected.request(session)).status).toBe(401);
			expect((await silent.request(session)).status).toBe(401);
			expect((await owner.json(session)).idleTimeoutMinutes).toBe(60);
		});
	}

	it("keeps an idle rejection final even if the longer limit becomes visible just afterwards", async () => {
		const owner = await organization();
		await setTimeoutFor(owner, 30);
		const idle = await secondSession();
		f.advance(29 * minute);
		await owner.json(session);
		await f.sql.begin(async (tx) => {
			await tx`UPDATE platform_organizations SET session_idle_timeout_minutes=60 WHERE slug='acme'`;
			// Hold the commit open after PostgreSQL has calculated the outgoing cutoff.
			await tx`SET CONSTRAINTS platform_finalize_session_expiry IMMEDIATE`;
			f.advance(minute);
			expect((await idle.request(passive)).status).toBe(401);
		});
		expect((await idle.request(session)).status).toBe(401);
		expect((await owner.json(session)).idleTimeoutMinutes).toBe(60);
	});

	it("retains the strictest outgoing cutoff across multiple operator changes at commit", async () => {
		const owner = await organization();
		await setTimeoutFor(owner, 30);
		await f.sql.begin(async (tx) => {
			await tx`UPDATE platform_organizations SET session_idle_timeout_minutes=60`;
			await tx`UPDATE platform_organizations SET session_idle_timeout_minutes=1440`;
			await tx`UPDATE platform_merchant_sessions SET last_seen_at=clock_timestamp()-interval '31 minutes'`;
		});
		const [principal] = await f.sql`SELECT session_idle_pending_minutes FROM platform_principals`;
		expect(principal?.session_idle_pending_minutes).toBeNull();
		expect((await owner.request(session)).status).toBe(401);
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
