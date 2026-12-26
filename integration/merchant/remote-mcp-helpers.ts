import { createHash, randomBytes } from "node:crypto";
import type { createRemoteMcpApp } from "../../src/composition/remote-mcp";
import type { MerchantScope, OnboardingDraftView } from "../../src/platform/contracts";
import { MCP_BILLING_PERMISSIONS } from "../../src/platform/mcp/permissions";
import { CSRF_COOKIE } from "../../src/platform/security";
import { assertOpenApiResponse } from "../../tests/helpers/openapi";
import {
	MerchantBrowser,
	type MerchantFixture,
	password,
	serviceToken,
	testConfig,
	totpCode,
} from "./fixture";

export const remoteOrigin = "https://api.example.test";
export const remoteResource = `${remoteOrigin}/mcp`;
export const remoteRedirect = "http://localhost:8788/callback";
export const remoteClientId = "quotum-claude-code";
export const remoteEmail = "owner@example.com";

export type RemoteMcpApp = ReturnType<typeof createRemoteMcpApp>;

export interface RemoteTokens {
	access_token: string;
	refresh_token: string;
	expires_in: number;
	scope?: string;
}

export interface RemoteTool {
	name: string;
	title?: string;
	description?: string;
	inputSchema: Record<string, unknown>;
	annotations?: Record<string, unknown>;
}

export interface RemoteToolResult {
	isError?: boolean;
	content: Array<{ type?: string; text?: string }>;
}

export class RemoteOAuthBrowser extends MerchantBrowser {
	async raw(path: string, body?: unknown) {
		const response = await this.fixture.app.handle(
			new Request(new URL(path, testConfig.origin), {
				method: body === undefined ? "GET" : "POST",
				headers: {
					accept: "application/json",
					"content-type": "application/json",
					"x-quotum-service-token": serviceToken,
					origin: testConfig.origin,
					"x-quotum-client-ip": "192.0.2.10",
					cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
					"x-csrf-token": this.cookies.get(CSRF_COOKIE) ?? "",
					"idempotency-key": crypto.randomUUID(),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
		for (const cookie of response.headers.getSetCookie()) {
			const [pair = ""] = cookie.split(";");
			const index = pair.indexOf("=");
			const name = pair.slice(0, index);
			const value = pair.slice(index + 1);
			if (value) this.cookies.set(name, value);
			else this.cookies.delete(name);
		}
		await assertOpenApiResponse(body === undefined ? "GET" : "POST", path, response, {
			requestBody: body,
			requestContentType: body === undefined ? null : "application/json",
		});
		return response;
	}

	async native<T = Record<string, unknown>>(path: string, body?: unknown): Promise<T> {
		const response = await this.raw(path, body);
		const result = (await response.json()) as T & { error?: unknown };
		if (!response.ok)
			throw new Error(`${path}: ${response.status} ${JSON.stringify(result.error ?? result)}`);
		return result;
	}
}

export function browserFor(fixture: MerchantFixture): RemoteOAuthBrowser {
	return new RemoteOAuthBrowser(fixture);
}

export async function createOwner(
	fixture: MerchantFixture,
	options: { email?: string; withProject?: boolean } = {},
): Promise<RemoteOAuthBrowser> {
	const email = options.email ?? remoteEmail;
	const browser = browserFor(fixture);
	await browser.signup(email);
	const organization = await browser.json<OnboardingDraftView>(
		"/api/platform/onboarding/organization",
		{ name: "Acme Company", slug: "acme" },
	);
	if (options.withProject === false) return browser;
	const project = await browser.json<OnboardingDraftView>("/api/platform/onboarding/project", {
		name: "Example Project",
		key: "example",
		revision: organization.revision,
	});
	await browser.json("/api/platform/onboarding/provision", { revision: project.revision });
	return browser;
}

export interface RemoteSignInOptions {
	write?: boolean;
	extraScopes?: readonly string[];
	scopes?: readonly string[];
	email?: string;
}

export async function signIn(
	fixture: MerchantFixture,
	browser: RemoteOAuthBrowser,
	options: RemoteSignInOptions = {},
) {
	await fixture.sql`DELETE FROM platform_rate_limits`;
	const email = options.email ?? remoteEmail;
	const verifier = randomBytes(32).toString("base64url");
	const scopes =
		options.scopes === undefined
			? [
					"quotum.read",
					"offline_access",
					...(options.write ? ["quotum.billing.write"] : []),
					...(options.extraScopes ?? []),
				]
			: [...options.scopes];
	const query = new URLSearchParams({
		response_type: "code",
		client_id: remoteClientId,
		redirect_uri: remoteRedirect,
		scope: scopes.join(" "),
		state: crypto.randomUUID(),
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
		resource: remoteResource,
	});
	const started = await browser.native<{ url: string }>(`/api/auth/oauth2/authorize?${query}`);
	const login = new URL(started.url, testConfig.origin);
	if (login.pathname !== "/sign-in") throw new Error(`Unexpected login redirect ${login.pathname}`);
	const oauth_query = login.search.slice(1);
	await browser.native("/api/auth/sign-in/email", { email, password, oauth_query });
	await fixture.sql`UPDATE platform_auth_two_factors SET last_used_step=NULL,failed_verification_count=0,locked_until=NULL`;
	const verified = await browser.native<{ url: string }>("/api/auth/two-factor/verify-totp", {
		code: await totpCode(fixture.authenticators.get(email) ?? ""),
		trustDevice: false,
		oauth_query,
	});
	const selection = new URL(verified.url, testConfig.origin);
	if (selection.pathname !== "/oauth/select")
		throw new Error(`Unexpected selection redirect ${selection.pathname}`);
	return { verifier, query: selection.search.slice(1), state: query.get("state") };
}

export interface RemoteAuthorizeOptions extends RemoteSignInOptions {
	scope?: MerchantScope;
	consentScope?: string;
	permissions?: readonly string[];
	sandboxExecution?: boolean;
	autoExecution?: boolean;
	omitNewFields?: boolean;
	beforeConsent?: () => Promise<void>;
}

export async function authorize(
	fixture: MerchantFixture,
	browser: RemoteOAuthBrowser,
	options: RemoteAuthorizeOptions = {},
) {
	const scope = options.scope ?? {
		organizationSlug: "acme",
		projectKey: "example",
		environment: "sandbox",
	};
	const pending = await signIn(fixture, browser, options);
	const context = await browser.json<{ principal: { email: string }; organizations: unknown[] }>(
		"/api/platform/oauth/context",
		{ oauth_query: pending.query },
	);
	if (!context.organizations.length) throw new Error("No eligible organization for authorization");
	await browser.json("/api/platform/oauth/selection", {
		oauth_query: pending.query,
		scope: { organizationSlug: scope.organizationSlug },
	});
	const continued = await browser.native<{ redirect_uri?: string; url?: string }>(
		"/api/auth/oauth2/continue",
		{ oauth_query: pending.query, postLogin: true },
	);
	const consent = new URL(continued.redirect_uri ?? continued.url ?? "", testConfig.origin);
	if (consent.pathname !== "/oauth/consent")
		throw new Error(`Unexpected consent redirect ${consent.pathname}`);
	await options.beforeConsent?.();
	const includesWrite =
		options.consentScope === undefined ||
		options.consentScope.split(" ").includes("quotum.billing.write");
	const permissions =
		options.permissions !== undefined
			? [...options.permissions]
			: options.write && includesWrite
				? [...MCP_BILLING_PERMISSIONS]
				: [];
	const accepted = await browser.native<{ redirect_uri?: string; url?: string }>(
		"/api/auth/oauth2/consent",
		{
			oauth_query: consent.search.slice(1),
			accept: true,
			...(options.consentScope === undefined ? {} : { scope: options.consentScope }),
			...(options.omitNewFields
				? {}
				: {
						...(options.write || options.permissions !== undefined ? { permissions } : {}),
						...(options.autoExecution ? { autoExecution: true } : {}),
						...(options.sandboxExecution === undefined
							? {}
							: { sandboxExecution: options.sandboxExecution }),
					}),
		},
	);
	const callback = new URL(accepted.redirect_uri ?? accepted.url ?? "", testConfig.origin);
	if (callback.origin + callback.pathname !== remoteRedirect)
		throw new Error(`Unexpected OAuth callback ${callback.origin}${callback.pathname}`);
	if (callback.searchParams.get("state") !== pending.state)
		throw new Error("OAuth callback state mismatch");
	if (callback.searchParams.get("iss") !== remoteOrigin)
		throw new Error("OAuth callback issuer mismatch");
	return {
		code: callback.searchParams.get("code") ?? "",
		verifier: pending.verifier,
		query: consent.search.slice(1),
	};
}

export async function token(remote: RemoteMcpApp, body: Record<string, string>): Promise<Response> {
	const response = await remote.handle(
		new Request(`${remoteOrigin}/oauth/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ client_id: remoteClientId, resource: remoteResource, ...body }),
		}),
	);
	await assertOpenApiResponse("POST", "/oauth/token", response);
	return response;
}

export async function redeem(
	fixture: MerchantFixture,
	remote: RemoteMcpApp,
	browser: RemoteOAuthBrowser,
	options: RemoteAuthorizeOptions = {},
): Promise<RemoteTokens> {
	const code = await authorize(fixture, browser, options);
	const response = await token(remote, {
		grant_type: "authorization_code",
		code: code.code,
		code_verifier: code.verifier,
		redirect_uri: remoteRedirect,
	});
	const result = (await response.json()) as RemoteTokens;
	if (!response.ok) throw new Error(`Token failed: ${JSON.stringify(result)}`);
	return result;
}

export function rpc(
	remote: RemoteMcpApp,
	accessToken?: string,
	method = "tools/list",
	params: Record<string, unknown> = {},
	protocolVersion = "2026-07-28",
) {
	return remote.handle(
		new Request(remoteResource, {
			method: "POST",
			headers: {
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
				"mcp-protocol-version": protocolVersion,
				"mcp-method": method,
				...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
				...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				params: {
					...params,
					...(protocolVersion === "2026-07-28"
						? {
								_meta: {
									"io.modelcontextprotocol/protocolVersion": protocolVersion,
									"io.modelcontextprotocol/clientCapabilities": {},
									"io.modelcontextprotocol/clientInfo": {
										name: "quotum-test",
										version: "1",
									},
								},
							}
						: {}),
				},
			}),
		}),
	);
}

export async function toolList(remote: RemoteMcpApp, accessToken: string): Promise<RemoteTool[]> {
	const reply = (await (await rpc(remote, accessToken)).json()) as {
		result: { tools: RemoteTool[] };
	};
	return reply.result.tools;
}

export async function toolNames(remote: RemoteMcpApp, accessToken: string): Promise<string[]> {
	return (await toolList(remote, accessToken)).map((tool) => tool.name);
}

export async function callTool(
	remote: RemoteMcpApp,
	accessToken: string,
	name: string,
	args: Record<string, unknown> = {},
): Promise<RemoteToolResult> {
	const response = await rpc(remote, accessToken, "tools/call", { name, arguments: args });
	if (response.status !== 200)
		throw new Error(`tools/call ${name} returned HTTP ${response.status}`);
	const payload = (await response.json()) as {
		result?: RemoteToolResult;
		error?: unknown;
	};
	if (payload.result) return payload.result;
	return {
		isError: true,
		content: [{ type: "text", text: JSON.stringify(payload.error ?? {}) }],
	};
}

export function toolText(result: RemoteToolResult): string {
	return (result.content ?? []).map((item) => item.text ?? "").join("");
}

export function toolJson<T = unknown>(result: RemoteToolResult): T {
	return JSON.parse(toolText(result)) as T;
}

export async function approvedGrantId(fixture: MerchantFixture): Promise<string> {
	const [grant] = await fixture.sql<{ id: string }[]>`
		SELECT id FROM platform_mcp_authorizations
		WHERE approved_at IS NOT NULL AND revoked_at IS NULL
		ORDER BY created_at DESC, id DESC LIMIT 1`;
	if (!grant) throw new Error("Missing approved MCP grant");
	return grant.id;
}

export async function createBillingAccount(
	fixture: MerchantFixture,
	environment: "sandbox" | "production" = "sandbox",
	billingAccountId = "customer-a",
): Promise<void> {
	const rows = await fixture.sql`
		INSERT INTO customers(project_id,billing_account_id)
		SELECT id,${billingAccountId} FROM projects WHERE environment=${environment}
		RETURNING id`;
	if (rows.length !== 1) throw new Error("Expected one billing account row");
}
