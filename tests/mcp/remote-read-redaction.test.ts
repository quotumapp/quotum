import { afterEach, describe, expect, it } from "bun:test";
import type { MerchantMcpReads } from "../../src/mcp/merchant-reads";
import type { McpOrganizationTools } from "../../src/mcp/tools";
import { BillingClient } from "../../src/sdk/client";
import { connectMcp, type McpTestConnection, toolJson, toolText } from "../helpers/mcp";

let connection: McpTestConnection | undefined;

afterEach(async () => {
	await connection?.close();
	connection = undefined;
});

function organizationWith(respond: (request: Request) => Response | Promise<Response>): {
	organization: McpOrganizationTools;
	redaction: unknown[];
} {
	const redaction: unknown[] = [];
	const organization: McpOrganizationTools = {
		async listProjects() {
			return { organizationSlug: "acme", projects: [] };
		},
		async client(_target, options) {
			redaction.push(options);
			return new BillingClient({
				baseUrl: "http://billing.internal",
				fetch: async (input, init) => respond(new Request(input, init)),
			});
		},
	};
	return { organization, redaction };
}

function okPage(data: unknown[], nextCursor: string | null = "next-page") {
	return Response.json({ success: true, data, pagination: { nextCursor } });
}

const target = { projectKey: "example", environment: "sandbox" } as const;

async function call(name: string, args: Record<string, unknown>) {
	if (!connection) throw new Error("Missing MCP connection");
	const result = await connection.client.callTool({ name, arguments: { ...target, ...args } });
	return { result, json: toolJson(result) as Record<string, unknown> };
}

describe("remote old-tool result sanitization", () => {
	it("scrubs secrets and unsafe links from remote reads while preserving email opt-in and pagination", async () => {
		const sensitive = {
			id: "customer-1",
			email: "payer@example.com",
			metadata: {
				plan: "pro",
				note: "metadata-note",
				secret: "metadata-secret",
				link: "https://checkout.example.com/session/live",
			},
			secret: "top-secret",
			adminSecret: "admin-secret",
			signingSecret: "signing-secret",
			customerCode: "customer-code-secret",
			externalCustomerId: "ext-customer-secret",
			providerCustomerId: "provider-customer-secret",
			privateNote: "private-note-secret",
			disclosure: { kind: "webhookSecret", value: "disclosure-secret" },
			checkoutUrl: "https://checkout.example.com/session/live",
			paymentUrl: "https://pay.example.com/payment/live",
			hostedInvoiceUrl: "https://invoice.example.com/i/live_secret",
			safeUrl: "https://example.com/events",
			notes: "safe-notes",
		};
		const { organization, redaction } = organizationWith((request) => {
			const path = new URL(request.url).pathname;
			if (path.endsWith("/customers/search")) {
				return okPage([
					{
						customer: sensitive,
						matchType: "customer_id",
						matchedValue: "customer-1",
					},
				]);
			}
			if (path.endsWith("/usage/events")) {
				return okPage([
					{
						id: "event-1",
						quantity: "1",
						metadata: {
							note: "event-metadata-note",
							secret: "event-metadata-secret",
							link: "https://checkout.example.com/session/live",
						},
						secret: "event-top-secret",
						paymentUrl: "https://pay.example.com/payment/live",
						url: "https://hooks.example.com/hook?token=hook-token",
					},
				]);
			}
			return Response.json({ success: true, data: {} });
		});
		connection = await connectMcp(() => Response.json({ success: true, data: {} }), {
			organization,
		});

		const defaultFound = await call("find_customer", { query: "customer-1" });
		expect(defaultFound.result.isError).not.toBe(true);
		expect(JSON.stringify(defaultFound.json)).not.toContain("payer@example.com");
		expect(JSON.stringify(defaultFound.json)).not.toContain("metadata-note");
		for (const secret of [
			"top-secret",
			"admin-secret",
			"signing-secret",
			"customer-code-secret",
			"ext-customer-secret",
			"provider-customer-secret",
			"private-note-secret",
			"disclosure-secret",
			"checkout.example.com",
			"pay.example.com",
			"invoice.example.com",
		]) {
			expect(toolText(defaultFound.result)).not.toContain(secret);
		}
		expect(defaultFound.json).toEqual({
			data: [
				{
					customer: {
						id: "customer-1",
						safeUrl: "https://example.com/events",
						notes: "safe-notes",
					},
					matchType: "customer_id",
					matchedValue: "customer-1",
				},
			],
			nextCursor: "next-page",
		});
		expect(redaction.at(-1)).toEqual({ includeEmail: false, includeMetadata: false });

		const emailFound = await call("find_customer", {
			query: "customer-1",
			includeEmail: true,
		});
		expect(emailFound.json).toMatchObject({
			data: [
				{
					customer: {
						id: "customer-1",
						email: "payer@example.com",
						safeUrl: "https://example.com/events",
					},
				},
			],
			nextCursor: "next-page",
		});
		expect(toolText(emailFound.result)).not.toContain("admin-secret");
		expect(toolText(emailFound.result)).not.toContain("checkout.example.com");
		expect(redaction.at(-1)).toEqual({ includeEmail: true, includeMetadata: false });

		const defaultEvents = await call("list_usage_events", { billingAccountId: "account-1" });
		expect(JSON.stringify(defaultEvents.json)).not.toContain("event-metadata-note");
		expect(JSON.stringify(defaultEvents.json)).not.toContain("event-metadata-secret");
		expect(defaultEvents.json).toEqual({
			data: [
				{
					id: "event-1",
					quantity: "1",
					url: "https://hooks.example.com",
				},
			],
			nextCursor: "next-page",
		});
		expect(redaction.at(-1)).toEqual({ includeEmail: false, includeMetadata: false });

		const metadataEvents = await call("list_usage_events", {
			billingAccountId: "account-1",
			includeMetadata: true,
		});
		expect(metadataEvents.json).toEqual({
			data: [
				{
					id: "event-1",
					quantity: "1",
					metadata: { note: "event-metadata-note" },
					url: "https://hooks.example.com",
				},
			],
			nextCursor: "next-page",
		});
		expect(toolText(metadataEvents.result)).not.toContain("event-metadata-secret");
		expect(toolText(metadataEvents.result)).not.toContain("checkout.example.com");
		expect(toolText(metadataEvents.result)).not.toContain("event-top-secret");
		expect(toolText(metadataEvents.result)).not.toContain("pay.example.com");
		expect(redaction.at(-1)).toEqual({ includeEmail: false, includeMetadata: true });
	});

	it("canonicalizes structured and nested errors and hides unexpected error text from results and logs", async () => {
		const adminSecret = "synthetic-admin-secret-value";
		const { organization } = organizationWith((request) => {
			const path = new URL(request.url).pathname;
			if (path.endsWith("/admin/catalog")) {
				return Response.json(
					{
						success: false,
						error: {
							code: "INVALID_REQUEST",
							message: `upstream message ${adminSecret}`,
							details: { adminSecret, note: adminSecret },
						},
					},
					{ status: 400 },
				);
			}
			if (path.endsWith("/admin/stats/summary")) {
				return Response.json(
					{
						success: false,
						error: {
							code: "SYNTHETIC_SECRET_CODE",
							message: `unknown upstream error ${adminSecret}`,
							details: { adminSecret },
						},
					},
					{ status: 502 },
				);
			}
			if (path.endsWith("/admin/store-events")) {
				throw new Error(`unexpected secret ${adminSecret}`);
			}
			if (path.endsWith("/customers/by-billing-account/account-1")) {
				return Response.json({ success: true, data: { customer: { id: "customer-1" } } });
			}
			if (path.endsWith("/billing-summary")) {
				return Response.json(
					{
						success: false,
						error: {
							code: "BILLING_ACCOUNT_NOT_FOUND",
							message: `section error ${adminSecret}`,
							details: { adminSecret },
						},
					},
					{ status: 404 },
				);
			}
			if (path.endsWith("/controls")) {
				return Response.json({ success: true, data: [{ controlKind: "spend_limit" }] });
			}
			return Response.json({ success: true, data: {} });
		});
		connection = await connectMcp(() => Response.json({ success: true, data: {} }), {
			organization,
		});

		const known = await call("get_catalog", {});
		expect(known.result.isError).toBe(true);
		expect(known.json).toEqual({
			error: {
				code: "INVALID_REQUEST",
				status: 400,
				message: "The request is invalid.",
				hint: "Check the tool arguments and try again.",
			},
		});
		expect(toolText(known.result)).not.toContain(adminSecret);

		const unknown = await call("get_project_stats", {});
		expect(unknown.result.isError).toBe(true);
		expect(unknown.json).toEqual({
			error: {
				code: "BILLING_API_UNAVAILABLE",
				message: "The billing API could not be reached or returned an unreadable response.",
			},
		});
		expect(toolText(unknown.result)).not.toContain(adminSecret);

		const unexpected = await call("list_store_events", {});
		expect(unexpected.result.isError).toBe(true);
		expect(unexpected.json).toEqual({
			error: {
				code: "BILLING_API_UNAVAILABLE",
				message: "The billing API could not be reached or returned an unreadable response.",
			},
		});
		expect(toolText(unexpected.result)).not.toContain(adminSecret);
		expect(connection.logs.join("\n")).not.toContain(adminSecret);
		expect(connection.logs.every((line) => !line.includes("synthetic"))).toBe(true);
		expect(connection.logs).toContain("tool failure");

		const overview = await call("get_customer_overview", { billingAccountId: "account-1" });
		expect(overview.result.isError).not.toBe(true);
		expect(overview.json).toEqual({
			customer: { customer: { id: "customer-1" } },
			billingSummary: {
				error: {
					code: "BILLING_ACCOUNT_NOT_FOUND",
					status: 404,
					message: "Billing account was not found.",
					hint: "Use find_customer to look the account up by another identifier.",
				},
			},
			controls: [{ controlKind: "spend_limit" }],
		});
		expect(toolText(overview.result)).not.toContain(adminSecret);
	});

	it("filters disclosure and private fields from merchant read results while honoring opt-in flags", async () => {
		const secret = "synthetic-merchant-admin-secret";
		const reads: MerchantMcpReads = {
			async read() {
				return {
					id: "customer-1",
					email: "payer@example.com",
					metadata: { note: "merchant-metadata-note", secret },
					secret,
					adminSecret: secret,
					signingSecret: secret,
					customerCode: "customer-code-secret",
					privateNote: "private-note-secret",
					disclosure: { kind: "credential", value: secret },
					checkoutUrl: "https://checkout.example.com/session/live",
					url: "https://hooks.example.com/events",
				};
			},
		};
		const { organization } = organizationWith(() => Response.json({ success: true, data: {} }));
		connection = await connectMcp(() => Response.json({ success: true, data: {} }), {
			organization,
			merchantReads: reads,
		});
		const customerId = "11111111-1111-4111-8111-111111111111";
		const minimal = await connection.client.callTool({
			name: "get_customer_detail",
			arguments: { ...target, customerId },
		});
		expect(toolJson(minimal)).toEqual({
			id: "customer-1",
			url: "https://hooks.example.com/events",
		});
		const optedIn = await connection.client.callTool({
			name: "get_customer_detail",
			arguments: { ...target, customerId, includeEmail: true, includeMetadata: true },
		});
		const optedText = toolText(optedIn);
		expect(optedText).toContain("payer@example.com");
		expect(optedText).toContain("merchant-metadata-note");
		for (const forbidden of [
			secret,
			"customer-code-secret",
			"ext-customer-secret",
			"provider-customer-secret",
			"private-note-secret",
			"checkout.example.com",
			'"disclosure"',
		]) {
			expect(optedText).not.toContain(forbidden);
		}
	});

	it("bounds malformed old remote tool validation without echoing input secrets", async () => {
		const secret = "synthetic-validation-secret";
		const { organization } = organizationWith(() => Response.json({ success: true, data: {} }));
		connection = await connectMcp(() => Response.json({ success: true, data: {} }), {
			organization,
		});
		const malformed = await connection.client.callTool({
			name: "find_customer",
			arguments: {
				...target,
				query: "x".repeat(500),
				[`x-${"k".repeat(4000)}`]: secret,
			},
		});
		expect(malformed.isError).toBe(true);
		const text = toolText(malformed);
		expect(text.length).toBeLessThan(500);
		expect(text).not.toContain(secret);
		expect(text).not.toContain("kkkk");
		expect(connection.logs).toEqual([]);
	});
});
