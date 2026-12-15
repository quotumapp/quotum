import { describe, expect, it } from "bun:test";
import { parsePlatformBootstrapManifest } from "../../src/platform/bootstrap/manifest";
import { loadMerchantConfig } from "../../src/platform/config";
import { generateProjectApiCredential } from "../../src/platform/credentials/project-api-token";
import { proposalLimits } from "../../src/platform/mcp/proposal-limits";
import { withMcpRedirectPolicy } from "../../src/platform/mcp/redirect-policy";

const merchantEnv = {
	MERCHANT_ORIGIN: "https://app.example.com",
	MERCHANT_PUBLIC_URL: "https://example.com",
	QUOTUM_AUTH_SECRET: "test-secret-that-is-at-least-32-characters",
	MERCHANT_TERMS_VERSION: "2026-09-01",
	MERCHANT_PRIVACY_VERSION: "2026-09-01",
	QUOTUM_EMAIL_PROVIDER: "cloudflare",
	QUOTUM_EMAIL_CLOUDFLARE_ACCOUNT_ID: "test-account",
	QUOTUM_EMAIL_CLOUDFLARE_API_TOKEN: "test-token",
	QUOTUM_EMAIL_FROM: "mail@example.com",
	BILLING_ENV: "test",
};

function validManifest(): {
	version: 1;
	organizations: Array<{
		slug: string;
		name: string;
		projects: Array<{
			key: string;
			name: string;
			instances: Array<{
				key: string;
				environment: "sandbox" | "production";
				lifecycleStatus: "active";
				issueCredential: boolean;
			}>;
		}>;
	}>;
} {
	return {
		version: 1,
		organizations: [
			{
				slug: "acme",
				name: "Acme",
				projects: [
					{
						key: "app",
						name: "App",
						instances: [
							{
								key: "app-sandbox",
								environment: "sandbox",
								lifecycleStatus: "active",
								issueCredential: true,
							},
						],
					},
				],
			},
		],
	};
}

describe("platform coverage helpers", () => {
	it("rejects duplicate manifest environment instances, organization slugs and project keys", () => {
		const duplicateEnvironment = validManifest();
		duplicateEnvironment.organizations[0]?.projects[0]?.instances.push({
			key: "app-sandbox-2",
			environment: "sandbox",
			lifecycleStatus: "active",
			issueCredential: true,
		});
		expect(() => parsePlatformBootstrapManifest(JSON.stringify(duplicateEnvironment))).toThrow(
			"BILLING_PLATFORM_BOOTSTRAP_JSON is invalid",
		);

		const duplicateSlug = validManifest();
		duplicateSlug.organizations.push({
			slug: "acme",
			name: "Another Acme",
			projects: [
				{
					key: "other",
					name: "Other",
					instances: [
						{
							key: "other-sandbox",
							environment: "sandbox",
							lifecycleStatus: "active",
							issueCredential: true,
						},
					],
				},
			],
		});
		expect(() => parsePlatformBootstrapManifest(JSON.stringify(duplicateSlug))).toThrow(
			"BILLING_PLATFORM_BOOTSTRAP_JSON is invalid",
		);

		const duplicateProjectKey = validManifest();
		duplicateProjectKey.organizations[0]?.projects.push({
			key: "app",
			name: "Duplicate App",
			instances: [
				{
					key: "duplicate-production",
					environment: "production",
					lifecycleStatus: "active",
					issueCredential: true,
				},
			],
		});
		expect(() => parsePlatformBootstrapManifest(JSON.stringify(duplicateProjectKey))).toThrow(
			"BILLING_PLATFORM_BOOTSTRAP_JSON is invalid",
		);
	});

	it("validates proposal limits and accepts full Google OAuth credentials", () => {
		expect(() => proposalLimits({ maxPending: 2_147_483_648 })).toThrow(
			"proposal counts exceed the database integer range",
		);
		expect(() => proposalLimits({ maxProposalBytes: 65_536 + 1024 })).toThrow(
			"proposal bytes must leave room",
		);
		expect(() => proposalLimits({ maxRetainedBytes: 1024 })).toThrow(
			"retained bytes must cover one proposal",
		);
		const config = loadMerchantConfig({
			...merchantEnv,
			MERCHANT_GOOGLE_CLIENT_ID: "google-client",
			MERCHANT_GOOGLE_CLIENT_SECRET: "google-secret",
		});
		expect(config.google).toEqual({
			clientId: "google-client",
			clientSecret: "google-secret",
		});
		expect(() =>
			loadMerchantConfig({
				...merchantEnv,
				BILLING_ENV: "production",
				MERCHANT_ORIGIN: "http://app.example.com",
			}),
		).toThrow("MERCHANT_ORIGIN must be an HTTPS origin");
	});

	it("rejects invalid credential access and tolerates malformed redirect metadata", async () => {
		expect(() => generateProjectApiCredential("sandbox", "invalid" as never)).toThrow(
			"Project API credentials are either full or read_only",
		);
		const guarded = withMcpRedirectPolicy(async () => new Response("not json", { status: 200 }));
		const response = await guarded(new URL("https://client.example.test"), {});
		expect(await response.text()).toBe("not json");
	});
});
