import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { OnboardingDraftView } from "../../src/platform/contracts";
import { authorizationFingerprint } from "../../src/platform/mcp/authorization";
import { FakeMerchantGoogle } from "../../src/testing/merchant-fakes";
import {
	authenticatorSecret,
	MerchantBrowser,
	merchantFixture,
	merchantTestScope,
	testConfig,
	totpCode,
} from "./fixture";

const google = new FakeMerchantGoogle();
const f = merchantFixture({
	google: { clientId: google.clientId, clientSecret: google.clientSecret },
	mcp: { origin: "https://api.example.test" },
});
const restore = google.install();
beforeEach(async () => {
	await f.reset();
	google.reset();
	google.profile = {
		subject: "synthetic-google-subject",
		email: "google@example.com",
		name: "Google Merchant",
		verified: true,
	};
});
afterAll(async () => {
	restore();
	await f.sql.close();
});
async function oauth(browser: MerchantBrowser, signup = true, cancelled = false) {
	await browser.json("/api/platform/config");
	if (signup)
		await browser.json("/api/platform/signup-intent", {
			accepted: true,
			termsVersion: testConfig.termsVersion,
			privacyVersion: testConfig.privacyVersion,
		});
	const response = await browser.json<{ url: string }>("/api/auth/sign-in/social", {
		provider: "google",
		requestSignUp: signup,
		callbackURL: `${testConfig.origin}/auth/callback`,
		errorCallbackURL: `${testConfig.origin}/auth/error`,
	});
	const callback = google.authorize(response.url, cancelled);
	const result = await browser.request(`${callback.pathname}${callback.search}`);
	return { result, callback };
}
describe("Google OAuth using signed local provider tokens", () => {
	it("binds MCP Google proof before any platform call and completes login and consent once", async () => {
		const browser = new MerchantBrowser(f);
		await oauth(browser);
		await browser.json("/api/platform/session/exchange", {});
		const organization = await browser.json<OnboardingDraftView>(
			"/api/platform/onboarding/organization",
			{ name: "Acme Company", slug: "acme" },
		);
		const project = await browser.json<OnboardingDraftView>("/api/platform/onboarding/project", {
			name: "Example Project",
			key: "example",
			revision: organization.revision,
		});
		await browser.json("/api/platform/onboarding/provision", { revision: project.revision });
		const query = new URLSearchParams({
			response_type: "code",
			client_id: "quotum-claude-code",
			redirect_uri: "http://localhost:8788/callback",
			scope: "quotum.read offline_access",
			resource: "https://api.example.test/mcp",
			state: crypto.randomUUID(),
			code_challenge: createHash("sha256")
				.update(randomBytes(32).toString("base64url"))
				.digest("base64url"),
			code_challenge_method: "S256",
		});
		const json = { headers: { accept: "application/json" } };
		const started = await browser.json<{ url: string }>(
			`/api/auth/oauth2/authorize?${query}`,
			undefined,
			json,
		);
		const login = new URL(started.url, testConfig.origin);
		expect(login.pathname).toBe("/sign-in");
		const oauthQuery = login.search.slice(1);
		const social = await browser.json<{ url: string }>("/api/auth/sign-in/social", {
			provider: "google",
			callbackURL: `${testConfig.origin}/auth/callback`,
			errorCallbackURL: `${testConfig.origin}/auth/error`,
			oauth_query: oauthQuery,
		});
		const callback = google.authorize(social.url);
		const response = await browser.request(`${callback.pathname}${callback.search}`, undefined, {
			headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
		});
		expect(response.status).toBe(302);
		const selection = new URL(response.headers.get("location") ?? "", testConfig.origin);
		expect(selection.pathname).toBe("/oauth/select");
		// These checks deliberately precede /oauth/context, which must not be what
		// first assigns purpose to the callback's already-usable fresh proof.
		const [proof] = await f.sql`SELECT mcp_request_hash,auth_method FROM platform_auth_sessions`;
		expect(proof.mcp_request_hash).toBe(authorizationFingerprint(oauthQuery));
		expect(proof.auth_method).toBe("google");
		expect((await browser.request("/api/platform/session/exchange", {})).status).toBe(401);
		// The MCP proof is not a console sign-in, so it cannot set an authenticator up either.
		const enrol = await browser.request("/api/platform/second-factor/enrolment", {});
		expect([enrol.status, (await enrol.json()).error.code]).toEqual([
			403,
			"FRESH_SIGN_IN_REQUIRED",
		]);
		await browser.json("/api/platform/oauth/selection", {
			oauth_query: selection.search.slice(1),
			scope: { organizationSlug: merchantTestScope.organizationSlug },
		});
		const continued = await browser.json<{ url: string }>(
			"/api/auth/oauth2/continue",
			{ oauth_query: selection.search.slice(1), postLogin: true },
			json,
		);
		const consent = new URL(continued.url, testConfig.origin);
		expect(consent.pathname).toBe("/oauth/consent");
		const accepted = await browser.json<{ url?: string; redirect_uri?: string }>(
			"/api/auth/oauth2/consent",
			{ oauth_query: consent.search.slice(1), accept: true },
			json,
		);
		const clientCallback = new URL(accepted.redirect_uri ?? accepted.url ?? "");
		expect(clientCallback.origin + clientCallback.pathname).toBe("http://localhost:8788/callback");
		expect(clientCallback.searchParams.get("code")).toBeTruthy();
		expect(clientCallback.searchParams.get("state")).toBe(query.get("state"));
	});
	it("rechecks the Google sign-in proof when confirming a first authenticator", async () => {
		const browser = new MerchantBrowser(f);
		await oauth(browser);
		await browser.json("/api/platform/session/exchange", {});
		await oauth(browser, false);
		const setup = await browser.json<{ secret: string }>(
			"/api/platform/second-factor/enrolment",
			{},
		);
		f.advance(5 * 60_000 + 1);
		const result = await browser.request("/api/platform/second-factor/enrolment/confirm", {
			code: await totpCode(authenticatorSecret(setup.secret)),
		});
		expect([result.status, (await result.json()).error.code]).toEqual([
			403,
			"FRESH_SIGN_IN_REQUIRED",
		]);
	});
	it("sets an authenticator up on a live Google session only after a fresh Google sign-in", async () => {
		const browser = new MerchantBrowser(f);
		await oauth(browser);
		await browser.json("/api/platform/session/exchange", {});
		// Signed in with Google and no authenticator: the cookie alone cannot enrol one.
		const bare = await browser.request("/api/platform/second-factor/enrolment", {});
		expect([bare.status, (await bare.json()).error.code]).toEqual([403, "FRESH_SIGN_IN_REQUIRED"]);
		// A fresh Google sign-in leaves a proof, which is not exchanged for another session.
		await oauth(browser, false);
		const setup = await browser.json<{ secret: string }>(
			"/api/platform/second-factor/enrolment",
			{},
		);
		const confirmed = await browser.json<{ recoveryCodes: string[] }>(
			"/api/platform/second-factor/enrolment/confirm",
			{ code: await totpCode(authenticatorSecret(setup.secret)) },
		);
		expect(confirmed.recoveryCodes).toHaveLength(10);
		const view = await browser.json<{ secondFactor: unknown; authMethod: string }>(
			"/api/platform/session",
		);
		expect(view.authMethod).toBe("google");
		expect(view.secondFactor).toEqual({ enrolled: true, recoveryCodesRemaining: 10 });
	});
	it("requires state, PKCE and verified nonce-bound Google identity, without email OTP", async () => {
		const browser = new MerchantBrowser(f);
		const { result, callback } = await oauth(browser);
		expect(result.status).toBe(302);
		expect(result.headers.get("location")).toBe(`${testConfig.origin}/auth/callback`);
		await browser.json("/api/platform/session/exchange", {});
		expect((await browser.json("/api/platform/session")).authMethod).toBe("google");
		expect((await f.sql`SELECT issuer FROM platform_external_identities`)[0].issuer).toBe(
			"https://accounts.google.com",
		);
		expect(f.mailer.messages.filter((message) => message.kind === "otp")).toHaveLength(0);
		const [account] =
			await f.sql`SELECT provider_id,account_id,access_token,id_token FROM platform_auth_accounts`;
		expect(account.provider_id).toBe("google");
		expect(account.account_id).toBe("synthetic-google-subject");
		expect(account.access_token).toBeNull();
		expect(account.id_token).toBeNull();
		const replay = await browser.request(`${callback.pathname}${callback.search}`);
		expect(replay.headers.get("location")).toContain("error=");
		expect(google.externalRequests.every((url) => url.includes("googleapis.com"))).toBe(true);
	});
	it("keeps control and text-direction characters out of a Google profile name", async () => {
		google.profile = { ...google.profile, name: "  Google\r\nMerchant\u202e  " };
		const browser = new MerchantBrowser(f);
		await oauth(browser);
		await browser.json("/api/platform/session/exchange", {});
		expect(await f.sql`SELECT name FROM platform_auth_users`).toEqual([
			{ name: "Google Merchant" },
		]);
	});
	it("does not create an account on an implicit sign-in", async () => {
		const browser = new MerchantBrowser(f);
		const { result } = await oauth(browser, false);
		expect(result.headers.get("location")).toContain("error=");
		expect(await f.sql`SELECT id FROM platform_auth_users`).toHaveLength(0);
	});
	it("applies the shared daily signup email limit to verified Google callbacks", async () => {
		for (let attempt = 0; attempt < 3; attempt++)
			await f.store.rateLimit("signup:email:google@example.com", 3, 24 * 60 * 60_000);
		const { result } = await oauth(new MerchantBrowser(f));
		expect(result.headers.get("location")).toContain("error=");
		expect(await f.sql`SELECT id FROM platform_auth_users`).toHaveLength(0);
		expect(await f.sql`SELECT id FROM platform_auth_sessions`).toHaveLength(0);
	});
	it("does not add a password identity through Google account recovery", async () => {
		const browser = new MerchantBrowser(f);
		await oauth(browser);
		await browser.json("/api/platform/session/exchange", {});
		await browser.json("/api/auth/request-password-reset", { email: "google@example.com" });
		expect(f.mailer.messages.filter((message) => message.kind === "reset")).toHaveLength(0);
		expect(await f.sql`SELECT token_hash FROM platform_auth_links WHERE kind='reset'`).toHaveLength(
			0,
		);
		expect(
			await f.sql`SELECT id FROM platform_auth_accounts WHERE provider_id='credential'`,
		).toHaveLength(0);
	});
	it("does not link a Google subject to an existing password account by email", async () => {
		const existing = new MerchantBrowser(f);
		await existing.signup("google@example.com");
		const browser = new MerchantBrowser(f);
		const { result } = await oauth(browser);
		expect(result.headers.get("location")).toContain("account_not_linked");
		expect(
			await f.sql`SELECT id FROM platform_auth_accounts WHERE provider_id='google'`,
		).toHaveLength(0);
	});
	it.each([
		["unverified email", { verified: false }],
		["wrong issuer", { issuer: "https://attacker.example" }],
		["wrong nonce", { nonce: "wrong" }],
		["expired token", { expiresIn: -60 }],
	] as const)("rejects %s", async (_name, changes) => {
		google.profile = { ...google.profile, ...changes };
		const browser = new MerchantBrowser(f);
		const { result } = await oauth(browser);
		expect(result.headers.get("location")).toContain("error=");
		expect(await f.sql`SELECT id FROM platform_auth_sessions`).toHaveLength(0);
		expect((await browser.request("/api/platform/session/exchange", {})).status).toBe(401);
	});
	it("refuses a foreign or malformed sign-in destination as a bad request", async () => {
		for (const callbackURL of [
			`${testConfig.origin}/elsewhere`,
			"https://attacker.example/auth/callback",
			"http://[",
			"https://%zz",
			"//[::1",
		]) {
			const browser = new MerchantBrowser(f);
			await browser.json("/api/platform/config");
			const response = await browser.request("/api/auth/sign-in/social", {
				provider: "google",
				callbackURL,
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				success: false,
				error: { code: "RETURN_URL_REJECTED" },
			});
		}
	});

	it("returns cancellation without creating a session", async () => {
		const browser = new MerchantBrowser(f);
		const { result } = await oauth(browser, true, true);
		expect(result.headers.get("location")).toContain("access_denied");
		expect(await f.sql`SELECT id FROM platform_auth_sessions`).toHaveLength(0);
	});
});
