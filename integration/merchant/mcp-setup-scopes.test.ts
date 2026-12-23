import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { MerchantBrowser, merchantFixture, merchantTestScope, onboard } from "./fixture";

const f = merchantFixture({
	mcp: {
		origin: "https://api.example.test",
		writesEnabled: true,
		sandboxExecutionEnabled: true,
	},
});
beforeEach(() => f.reset());
afterAll(() => f.sql.close());

const scope = { organizationSlug: merchantTestScope.organizationSlug };

async function list(browser: MerchantBrowser) {
	return browser.json<{
		mcpUrl: string | null;
		availableScopes: string[];
		connections: unknown[];
	}>("/api/platform/mcp/connections/list", { scope });
}

describe("MCP setup available scopes", () => {
	it("lists only the current member's eligible scope groups in order", async () => {
		const browser = new MerchantBrowser(f);
		await onboard(browser);
		expect(await list(browser)).toEqual({
			mcpUrl: "https://api.example.test/mcp",
			availableScopes: [
				"quotum.read",
				"offline_access",
				"quotum.billing.write",
				"quotum.management",
				"quotum.sandbox.execute",
			],
			connections: [],
		});
		await f.sql`UPDATE platform_memberships SET role='Developer'`;
		expect((await list(browser)).availableScopes).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
			"quotum.management",
			"quotum.sandbox.execute",
		]);
		await f.sql`UPDATE platform_memberships SET role='Operator'`;
		expect((await list(browser)).availableScopes).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
		]);
		await f.sql`UPDATE platform_memberships SET role='Viewer'`;
		expect((await list(browser)).availableScopes).toEqual(["quotum.read", "offline_access"]);
		await f.sql`UPDATE platform_memberships SET role='Admin'`;
		expect((await list(browser)).availableScopes).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
			"quotum.management",
			"quotum.sandbox.execute",
		]);
	});

	it("hides disabled deployment scope groups and omits everything without the MCP URL", async () => {
		const browser = new MerchantBrowser(f);
		await onboard(browser);
		const config = f.store.config.mcp;
		if (!config) throw new Error("MCP configuration missing");
		config.sandboxExecutionEnabled = false;
		expect((await list(browser)).availableScopes).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
			"quotum.management",
		]);
		config.writesEnabled = false;
		config.sandboxExecutionEnabled = true;
		expect((await list(browser)).availableScopes).toEqual(["quotum.read", "offline_access"]);
		config.writesEnabled = true;
		config.sandboxExecutionEnabled = true;
		f.store.config.mcp = null;
		try {
			expect(await list(browser)).toEqual({
				mcpUrl: null,
				availableScopes: [],
				connections: [],
			});
		} finally {
			f.store.config.mcp = config;
		}
	});
});
