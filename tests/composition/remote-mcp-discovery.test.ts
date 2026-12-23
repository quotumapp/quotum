import { describe, expect, it } from "bun:test";
import { createRemoteMcpApp } from "../../src/composition/remote-mcp";
import type { MerchantBillingPort } from "../../src/platform/application/billing-port";
import type { MerchantAuth } from "../../src/platform/auth";
import type { MerchantStore } from "../../src/platform/store";

const origin = "https://api.example.test";

function appWith(mcp: {
	origin: string;
	writesEnabled?: boolean;
	sandboxExecutionEnabled?: boolean;
}) {
	const store = {
		config: { origin: "https://app.example.test", mcp },
		async rateLimit() {},
	} as unknown as MerchantStore;
	return createRemoteMcpApp({
		store,
		auth: {} as MerchantAuth,
		port: {} as MerchantBillingPort,
	});
}

async function metadata(mcp: {
	origin: string;
	writesEnabled?: boolean;
	sandboxExecutionEnabled?: boolean;
}) {
	const app = appWith(mcp);
	const read = async (path: string) => {
		const response = await app.handle(new Request(`${origin}${path}`));
		expect(response.status).toBe(200);
		return (await response.json()) as { scopes_supported: string[] };
	};
	return {
		authorizationServer: await read("/.well-known/oauth-authorization-server"),
		protectedResource: await read("/.well-known/oauth-protected-resource/mcp"),
	};
}

describe("remote MCP scope discovery", () => {
	it("advertises management without writes and adds billing writes only when enabled", async () => {
		const disabled = await metadata({ origin });
		expect(disabled.authorizationServer.scopes_supported).toEqual([
			"quotum.read",
			"offline_access",
		]);
		expect(disabled.protectedResource.scopes_supported).toEqual(["quotum.read"]);
		const writes = await metadata({ origin, writesEnabled: true });
		expect(writes.authorizationServer.scopes_supported).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
			"quotum.management",
		]);
		expect(writes.protectedResource.scopes_supported).toEqual([
			"quotum.read",
			"quotum.billing.write",
			"quotum.management",
		]);
	});

	it("advertises sandbox execution only when its deployment flag is on", async () => {
		const enabled = await metadata({
			origin,
			writesEnabled: true,
			sandboxExecutionEnabled: true,
		});
		expect(enabled.authorizationServer.scopes_supported).toContain("quotum.sandbox.execute");
		expect(enabled.protectedResource.scopes_supported).toContain("quotum.sandbox.execute");
		const off = await metadata({ origin, writesEnabled: true, sandboxExecutionEnabled: false });
		expect(off.authorizationServer.scopes_supported).not.toContain("quotum.sandbox.execute");
		expect(off.protectedResource.scopes_supported).not.toContain("quotum.sandbox.execute");
	});
});
