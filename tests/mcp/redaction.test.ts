import { describe, expect, it } from "bun:test";
import { redactMcpResult } from "../../src/mcp/redaction";

function expectNotPresent(value: unknown, secret: string): void {
	expect(JSON.stringify(value).includes(secret)).toBe(false);
}

describe("MCP result redaction", () => {
	it("drops nested mixed-case, snake_case, hyphenated and uppercase secret keys", () => {
		const value = {
			client_secret: "secret-1",
			"client-secret": "secret-2",
			CLIENT_SECRET: "secret-3",
			clientSecret: "secret-4",
			api_key: "secret-5",
			"api-key": "secret-6",
			API_KEY: "secret-7",
			apiKey: "secret-8",
			access_token: "secret-9",
			"access-token": "secret-10",
			ACCESS_TOKEN: "secret-11",
			accessToken: "secret-12",
			refreshToken: "secret-13",
			Authorization: "Bearer secret-14",
			request_headers: { "x-api-key": "secret-15" },
			"set-cookie": "session=secret-16",
			headers: { accept: "*/*" },
			idempotency_key: "secret-17",
			providerIdempotencyKey: "secret-18",
			request_hash: "secret-19",
			preview_token: "secret-20",
			providerAccountId: "secret-21",
			rawPayload: { nested: "secret-22" },
			payload: "secret-23",
			stored_request: { body: "secret-24" },
			result: { value: "secret-25" },
			safe: { productKey: "tokens", featureKey: "credits", note: "kept" },
		};
		const result = redactMcpResult(value);
		expect(result).toEqual({
			safe: { productKey: "tokens", featureKey: "credits", note: "kept" },
		});
		expect(JSON.stringify(result)).not.toContain("secret-");
	});

	it("keeps harmless metadata only with opt-in while still dropping nested secrets and emails", () => {
		const value = {
			metadata: {
				plan: "pro",
				source: "merchant",
				email_address: "nested@example.com",
				"client-secret": "metadata-secret",
				headers: { authorization: "Bearer metadata-token" },
				link: "https://checkout.example.com/session/live",
				download_url:
					"https://files.example.com/download/AbCdEf1234567890XYZ/file?X-Amz-Signature=signed-secret#frag-secret",
			},
			customerEmail: "payer@example.com",
			note: "safe",
		};
		expect(redactMcpResult(value)).toEqual({ note: "safe" });
		expect(redactMcpResult(value, { includeMetadata: true })).toEqual({
			metadata: {
				plan: "pro",
				source: "merchant",
				download_url: "https://files.example.com/download/[redacted]/file",
			},
			note: "safe",
		});
		expect(redactMcpResult(value, { includeMetadata: true, includeEmail: true })).toEqual({
			metadata: {
				plan: "pro",
				source: "merchant",
				email_address: "nested@example.com",
				download_url: "https://files.example.com/download/[redacted]/file",
			},
			customerEmail: "payer@example.com",
			note: "safe",
		});
	});

	it("drops actionable URLs under generic keys and sanitizes signed or malformed URLs", () => {
		const value = {
			link: "https://checkout.example.com/session/live",
			location: "https://portal.example.com/account",
			resource: "https://pay.example.com/payment/live",
			checkoutUrl: "https://example.com/cs_live",
			signed:
				"https://cdn.example.com/object/AbCdEf1234567890XYZ/file?X-Amz-Signature=secret#token-fragment",
			fragmentOnly: "https://example.com/file#access_token=secret",
			malformed: "https://[bad-host/path?token=malformed-secret#frag",
			malformedRelative: "https://example.com/%E0%A4%A?token=percent-secret",
		};
		expect(redactMcpResult(value)).toEqual({
			signed: "https://cdn.example.com/object/[redacted]/file",
			fragmentOnly: "https://example.com/file",
			malformed: "[redacted-url]",
			malformedRelative: "https://example.com/%E0%A4%A",
		});
	});

	it("reduces unsafe destination URLs to their origin and keeps clean ones", () => {
		const value = [
			{ id: "query", url: "https://hooks.example.com/hook?token=secret" },
			{ id: "fragment", url: "https://hooks.example.com/hook#fragment-secret" },
			{ id: "path", url: "https://hooks.example.com/services/AbCdEf1234567890XYZ" },
			{ id: "credentials", url: "https://user:pass@hooks.example.com/hook" },
			{ id: "malformed", url: "https://[bad-host/hook?token=secret" },
			{ id: "clean", url: "https://hooks.example.com/events" },
		];
		expect(redactMcpResult(value)).toEqual([
			{ id: "query", url: "https://hooks.example.com" },
			{ id: "fragment", url: "https://hooks.example.com" },
			{ id: "path", url: "https://hooks.example.com" },
			{ id: "credentials", url: "https://hooks.example.com" },
			{ id: "malformed", url: "[redacted-url]" },
			{ id: "clean", url: "https://hooks.example.com/events" },
		]);
	});

	it("does not copy object-pollution keys", () => {
		const value = JSON.parse(
			'{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"x":1}},"prototype":true,"safe":{"__proto__":{"nested":"yes"},"value":"ok"}}',
		) as unknown;
		const result = redactMcpResult(value);
		expect(result).toEqual({ safe: { value: "ok" } });
		expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
		expect("polluted" in {}).toBe(false);
	});

	it("redacts complete credentials embedded in text, arrays, keys and opted-in metadata", () => {
		const projectKeys = ["sqpk_", "sqrk_", "pqpk_", "pqrk_"].map(
			(prefix) => `${prefix}${"A".repeat(43)}`,
		);
		const webhookSecret = `whsec_${"B".repeat(43)}=`;
		const stripeSecret = `sk_live_${"C".repeat(24)}`;
		const restrictedKey = `rk_test_${"D".repeat(24)}`;
		const paddleSecret = `pdl_sdbx_${"E".repeat(24)}`;
		const bearerCredential = "Bearer synthetic-credential-123";
		const textSecret = "synthetic-password-value";
		const inlineUrl = "https://example.com/cb?token=test-token";
		const value = {
			note: `leaked ${projectKeys[0]} here; signed ${webhookSecret} and ${stripeSecret} and ${restrictedKey} and ${paddleSecret}`,
			message: `failed with ${bearerCredential}: password=${textSecret} api_key='synthetic-key' clientSecret="synthetic-client" token=test-token`,
			items: [`array ${projectKeys[1]} item`, { nested: `deep ${projectKeys[2]}` }],
			[`key ${projectKeys[3]}`]: "kept beside sanitized key",
			metadata: {
				plan: "pro",
				note: `metadata ${projectKeys[0]} see ${inlineUrl} end`,
				embedded: `metadata ${webhookSecret}`,
			},
			customerEmail: "payer@example.com",
		};
		const result = redactMcpResult(value, {
			includeMetadata: true,
			includeEmail: true,
		});
		const text = JSON.stringify(result);
		for (const secret of [
			...projectKeys,
			webhookSecret,
			stripeSecret,
			restrictedKey,
			paddleSecret,
			bearerCredential,
			textSecret,
			"synthetic-key",
			"synthetic-client",
			"test-token",
			inlineUrl,
		]) {
			expectNotPresent(result, secret);
		}
		expect(text.includes('"plan":"pro"')).toBe(true);
		expect(text.includes("payer@example.com")).toBe(true);
		expect(text.includes("key [redacted]")).toBe(true);
		expect(text.includes("metadata [redacted]")).toBe(true);
		expect(text.includes("leaked [redacted] here")).toBe(true);
		expect(text.includes("see https://example.com/cb end")).toBe(true);
		expect(text.includes("array [redacted] item")).toBe(true);
		expect(text.includes("synthetic-password-value")).toBe(false);
	});

	it("redacts PEM private keys and truncated PEM key material", () => {
		const body = "U1lOVEhFVElDUFJJVkFURUtFWU1BVEVSSUFM";
		const fullPem = `-----BEGIN RSA PRIVATE KEY-----\r\n${body}\r\n-----END RSA PRIVATE KEY-----`;
		const value = {
			note: `before ${fullPem} after`,
			truncated: `before -----BEGIN PRIVATE KEY-----\n${body}\nafter`,
			ordinary: "private key documentation link https://example.com/docs",
		};
		const result = redactMcpResult(value);
		expectNotPresent(result, body);
		const text = JSON.stringify(result);
		expect(text.includes("before [redacted] after")).toBe(true);
		expect(text.includes("private key documentation link https://example.com/docs")).toBe(true);
	});

	it("redacts credentials in embedded URLs with common forms and line endings", () => {
		const value = {
			inline: "see https://example.com/cb?token=test-token now",
			mixed: "call HTTPS://EXAMPLE.COM/cb?TOKEN=test-token now",
			crlf: "line1\r\nhttps://example.com/cb?token=test-token\r\nline2",
			userinfo: "see https://user:pass@example.com/cb?token=test-token now",
			malformedHost: "see https://[bad/cb?token=test-token now",
			malformedSlash: "see https:/example.com/cb?token=test-token now",
			relative:
				"see //example.com/cb?token=test-token and www.example.com/cb?token=test-token2 now",
			actionable: "open https://checkout.example.com/session/abc now",
			trailing: "see https://example.com/cb?token=test-token.",
			safe: "see https://example.com/docs for details",
		};
		const result = redactMcpResult(value) as Record<string, string>;
		for (const secret of [
			"test-token",
			"test-token2",
			"pass@example.com",
			"session/abc",
			"user:pass",
		]) {
			expectNotPresent(result, secret);
		}
		expect(result.inline).toBe("see https://example.com/cb now");
		expect(result.mixed).toBe("call https://example.com/cb now");
		expect(result.crlf).toBe("line1\r\nhttps://example.com/cb\r\nline2");
		expect(result.userinfo).toBe("see https://example.com/cb now");
		expect(result.malformedHost).toBe("see [redacted-url] now");
		expect(result.malformedSlash).toBe("see [redacted-url] now");
		expect(result.relative).toBe("see //example.com/cb and www.example.com/cb now");
		expect(result.actionable).toBe("open [redacted-url] now");
		expect(result.trailing).toBe("see https://example.com/cb.");
		expect(result.safe).toBe("see https://example.com/docs for details");
	});

	it("preserves ordinary billing metadata, wording, public ids and non-secret URLs", () => {
		const value = {
			subscriptionId: "sub_1234567890",
			customerId: "cus_1234567890",
			productKey: "tokens",
			featureKey: "credits",
			planKey: "pro",
			provider: "stripe",
			status: "active",
			eventType: "invoice.paid",
			code: "K7Q2M9XD",
			amountMinor: 1900,
			note: "The token bucket refills monthly; password reset wording is ordinary; Bearer authentication is documented at https://example.com/docs.",
			metadata: {
				plan: "pro",
				source: "merchant",
				note: "ordinary merchant text and code ABC123",
			},
		};
		const before = structuredClone(value);
		const result = redactMcpResult(value, { includeMetadata: true });
		expect(result).toEqual(before);
		expect(value).toEqual(before);
	});

	it("handles long text without mutating inputs or leaking embedded credentials", () => {
		const projectKey = `sqpk_${"F".repeat(43)}`;
		const padding = "ordinary billing note text ".repeat(2000);
		const value = {
			note: `${padding}${projectKey}`,
			nested: [{ text: `${padding}password=${"G".repeat(64)}` }],
		};
		const noteBefore = value.note;
		const result = redactMcpResult(value);
		expectNotPresent(result, projectKey);
		expectNotPresent(result, "G".repeat(64));
		expect(value.note === noteBefore).toBe(true);
		const text = JSON.stringify(result);
		expect(text.includes("ordinary billing note text")).toBe(true);
	});
});
