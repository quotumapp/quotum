import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { exportJWK, generateKeyPair, type JSONWebKeySet, SignJWT } from "jose";
import { createRemoteMcpApp } from "../../src/composition/remote-mcp";
import type { MerchantBillingPort } from "../../src/platform/application/billing-port";
import type { MerchantAuth } from "../../src/platform/auth";
import { MCP_GRANT_CLAIM } from "../../src/platform/mcp/authorization";
import type { MerchantStore } from "../../src/platform/store";

const origin = "https://api.example.test";
const audience = `${origin}/mcp`;

async function signer(kid: string) {
	const { publicKey, privateKey } = await generateKeyPair("EdDSA");
	const key = { ...(await exportJWK(publicKey)), alg: "EdDSA", kid };
	// A verified token without a read scope gets a 403 before any grant lookup.
	const token = (issuer = origin, target = audience, expiry = "1h") =>
		new SignJWT({ [MCP_GRANT_CLAIM]: "grant" })
			.setProtectedHeader({ alg: "EdDSA", kid })
			.setSubject("user")
			.setIssuer(issuer)
			.setAudience(target)
			.setExpirationTime(expiry)
			.sign(privateKey);
	return { key, token };
}

function verifier(load: () => JSONWebKeySet) {
	let reads = 0;
	const app = createRemoteMcpApp({
		store: {
			config: { origin, mcp: { origin } },
			async rateLimit() {},
		} as unknown as MerchantStore,
		auth: {
			api: {
				async getJwks() {
					reads++;
					return load();
				},
			},
		} as unknown as MerchantAuth,
		port: {} as MerchantBillingPort,
	});
	const request = (token: string) =>
		app.handle(new Request(audience, { headers: { authorization: `Bearer ${token}` } }));
	return { request, reads: () => reads };
}

describe("remote MCP signing keys", () => {
	afterEach(() => setSystemTime());

	it("coalesces reads, limits misses, picks up rotated keys and retires old keys", async () => {
		const now = Date.now();
		setSystemTime(now);
		const first = await signer("first");
		const second = await signer("second");
		const oldToken = await first.token();
		const newToken = await second.token();
		let keys = [first.key];
		const app = verifier(() => ({ keys }));
		const burst = async (token: string, status: number) => {
			const replies = await Promise.all(Array.from({ length: 30 }, () => app.request(token)));
			expect(replies.every((reply) => reply.status === status)).toBe(true);
		};
		await burst(oldToken, 403);
		keys = [first.key, second.key];
		await burst(newToken, 401);
		expect(app.reads()).toBe(1);
		setSystemTime(now + 5_001);
		await burst(newToken, 403);
		expect(app.reads()).toBe(2);
		keys = [second.key];
		setSystemTime(now + 65_002);
		await burst(oldToken, 401);
		expect((await app.request(newToken)).status).toBe(403);
		expect(app.reads()).toBe(3);
	});

	it("keeps app keys isolated and validates every signature, issuer, audience and expiry", async () => {
		const a = await signer("shared-id");
		const b = await signer("shared-id");
		const first = verifier(() => ({ keys: [a.key] }));
		const second = verifier(() => ({ keys: [b.key] }));
		const valid = await a.token();
		expect((await first.request(valid)).status).toBe(403);
		expect((await second.request(valid)).status).toBe(401);
		expect((await second.request(await b.token())).status).toBe(403);
		expect((await first.request(await a.token("wrong"))).status).toBe(401);
		expect((await first.request(await a.token(origin, "wrong"))).status).toBe(401);
		expect((await first.request(await a.token(origin, audience, "-1h"))).status).toBe(401);
		expect((await first.request("malformed")).status).toBe(401);
		expect(first.reads()).toBe(1);
		expect(second.reads()).toBe(1);
	});

	it("rejects expired cache entries during a key outage and retries after recovery", async () => {
		const a = await signer("first");
		const token = await a.token();
		let state = "ready";
		const app = verifier(() => {
			if (state === "unavailable") throw new Error("private diagnostic");
			if (state === "malformed") return { keys: [{ ...a.key, x: "" }] };
			return { keys: state === "empty" ? [] : [a.key] };
		});
		expect((await app.request(token)).status).toBe(403);
		setSystemTime(Date.now() + 61_000);
		for (state of ["unavailable", "empty", "malformed"]) {
			const response = await app.request(token);
			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({
				error: "temporarily_unavailable",
				error_description: "Quotum is temporarily unavailable.",
			});
		}
		state = "ready";
		expect((await app.request(token)).status).toBe(403);
		expect(app.reads()).toBe(5);
	});
});
