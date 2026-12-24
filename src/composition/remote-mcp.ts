import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { type DocumentDecoration, Elysia } from "elysia";
import { createLocalJWKSet, createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";
import { requestIp } from "../http/rate-limit";
import { createContractStore } from "../mcp/contracts";
import { createGuardedFetch } from "../mcp/guarded-fetch";
import { createMcpGuidanceToolSet } from "../mcp/guidance-tools";
import type { McpReadToolDescriptor } from "../mcp/read-inventory";
import { createQuotumMcpServer } from "../mcp/server";
import type { McpTarget } from "../mcp/target";
import type { MerchantBillingPort } from "../platform/application/billing-port";
import type { MerchantAuth } from "../platform/auth";
import {
	MCP_GRANT_CLAIM,
	MCP_ORGANIZATION_CLAIM,
	McpAuthorizations,
} from "../platform/mcp/authorization";
import { McpChanges } from "../platform/mcp/changes";
import type { McpManagement } from "../platform/mcp/management";
import {
	effectivePermissionsForToken,
	MCP_READ_SCOPE,
	mcpEnabledScopes,
	mcpResourceScopes,
} from "../platform/mcp/permissions";
import { authRateLimitError, MerchantError } from "../platform/security";
import type { MerchantStore } from "../platform/store";
import { BillingApiError, BillingClient } from "../sdk/client";
import { readCappedText } from "../shared/body-limit";
import { type ElysiaPluginLike, HTTP_APP_CONFIG } from "../shared/http";
import { hasUnstorableText, urlHasEncodedNul } from "../shared/input-bounds";
import { hasMediaType } from "../shared/media-type";
import { routeMethodIndex } from "../shared/route-methods";
import { createBillingMcpChangeTools } from "./mcp-billing-tools";
import { createMcpGuidanceTools, type McpGuidanceManagement } from "./mcp-guidance";
import { createMcpPortFetch } from "./mcp-port-fetch";
import { createMcpWorkflowTools } from "./mcp-workflow";
import { createMerchantMcpReads } from "./merchant-mcp-reads";
import { remoteMcpOpenApi } from "./remote-mcp-openapi";

export interface McpUnexpectedErrorReport {
	/** Method and path only: no original body, query, headers or credentials. */
	request: Request;
	requestId: string;
	method: string;
	path: string;
	route: string;
	status: number;
	code: string;
}

const managementDependentGuidance: ReadonlySet<string> = new Set([
	"get_organization",
	"get_environment_readiness",
	"list_connections",
	"get_credential_status",
	"list_team",
	"get_provisioning_operation",
	"prepare_catalog_promotion",
]);

const unavailableManagementMethod = async (): Promise<never> => {
	throw new MerchantError("NOT_CONFIGURED", "Management is not configured.", 503);
};

class SigningKeysUnavailable extends Error {}

const unavailableGuidanceManagement: McpGuidanceManagement = {
	listTeam: unavailableManagementMethod,
	getProvisioning: unavailableManagementMethod,
	listConnections: unavailableManagementMethod,
	readiness: unavailableManagementMethod,
	credentialStatus: unavailableManagementMethod,
	preparePromotion: unavailableManagementMethod,
};

export function createRemoteMcpApp(options: {
	auth: MerchantAuth;
	store: MerchantStore;
	port: MerchantBillingPort;
	/** Native management port; when absent, only management-dependent tools are disabled. */
	management?: McpManagement;
	requestObservabilityMiddleware?: ElysiaPluginLike;
	onUnexpectedError?: (error: unknown, report: McpUnexpectedErrorReport) => void;
	/** `BILLING_TRUST_PROXY_HEADERS`: key the per-client limits on the forwarded client. */
	trustProxyHeaders?: boolean;
}) {
	const { auth, store, port } = options;
	const keyOptions = { trustProxyHeaders: options.trustProxyHeaders };
	const origin = store.config.mcp?.origin;
	if (!origin) throw new Error("Remote MCP is not enabled");
	const resource = `${origin}/mcp`;
	const metadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
	const authBase = `${store.config.origin}/api/auth`;
	// Use jose's per-app cache and coalesced refresh, but read in-process. Routing these
	// reads through auth.handler would spend a shared, IP-less HTTP rate limit.
	const keySet = createRemoteJWKSet(new URL(`${authBase}/jwks`), {
		cacheMaxAge: 60_000,
		cooldownDuration: 5_000,
		[customFetch]: async () => {
			try {
				const jwks = await auth.api.getJwks();
				if (jwks.keys.length > 0) {
					// jose imports keys lazily. Check the provider's public keys before committing
					// the cache so a damaged entry cannot mask a repair until expiry.
					const resolveKey = createLocalJWKSet(jwks);
					await Promise.all(jwks.keys.map(({ alg, kid }) => resolveKey({ alg, kid })));
					return Response.json(jwks);
				}
			} catch {
				// Keep the underlying storage failure out of the OAuth response.
			}
			throw new SigningKeysUnavailable("MCP signing keys unavailable");
		},
	});
	const verifiedClaims = async (token: string) => {
		try {
			return (await jwtVerify(token, keySet, { issuer: origin, audience: resource })).payload;
		} catch (error) {
			if (error instanceof SigningKeysUnavailable || error instanceof errors.JWKSInvalid)
				throw error;
			return null;
		}
	};
	const grants = new McpAuthorizations(store);
	const directory = resolve(import.meta.dir, "../../contracts/v1");
	const contracts = existsSync(resolve(directory, "openapi.json"))
		? createContractStore(directory)
		: undefined;
	const app = new Elysia(HTTP_APP_CONFIG);
	if (options.requestObservabilityMiddleware) app.use(options.requestObservabilityMiddleware);
	const requestIds = new WeakMap<Request, string>();
	const report = (request: Request, route: string, status: number, code: string) => {
		try {
			const url = new URL(request.url);
			const path = url.pathname;
			const safeRequest = new Request(`${url.origin}${path}`, { method: request.method });
			const diagnostic = new Error(code);
			diagnostic.name = "McpDiagnosticError";
			options.onUnexpectedError?.(diagnostic, {
				request: safeRequest,
				requestId: requestIds.get(request) ?? crypto.randomUUID(),
				method: request.method,
				path,
				route: route || path,
				status,
				code,
			});
		} catch {
			// Reporting must not change the response or expose diagnostics to clients.
		}
	};
	// Elysia types metadata as OpenAPI 3.0; our exporter owns the same JSON as OpenAPI 3.1.
	const docs = remoteMcpOpenApi() as unknown as Record<
		string,
		{ get?: DocumentDecoration; post?: DocumentDecoration }
	>;
	const routeMethods = routeMethodIndex(() => app.routes);
	app.onError(({ error, request, route, set, code }) => {
		if (code === "NOT_FOUND" && !(error instanceof MerchantError)) {
			// A scanner's wrong method or unknown path is the caller's mistake, not an outage.
			const allowed = routeMethods.allowed(
				URL.parse(request.url, "http://unknown.invalid")?.pathname ?? "/",
			);
			if (allowed.length === 0) {
				set.status = 404;
				return { error: "not_found", error_description: "Route not found." };
			}
			set.status = 405;
			set.headers.allow = allowed.join(", ");
			return {
				error: "invalid_request",
				error_description: `This endpoint accepts ${allowed.join(", ")}.`,
			};
		}
		const known = error instanceof MerchantError;
		set.status = known ? error.status : 503;
		if (known && error.retryAfter !== undefined)
			set.headers["retry-after"] = String(error.retryAfter);
		if (!known) report(request, route, 503, "temporarily_unavailable");
		return {
			error: known ? error.code : "temporarily_unavailable",
			error_description: known ? error.message : "Quotum is temporarily unavailable.",
		};
	});
	const challenge = (status = 401, error = "invalid_token") =>
		Response.json(
			{ error },
			{
				status,
				headers: {
					"www-authenticate": `Bearer resource_metadata="${metadataUrl}", scope="quotum.read", error="${error}"`,
					"cache-control": "no-store",
				},
			},
		);
	app.onRequest(async ({ request, server, set }) => {
		const requestId = crypto.randomUUID();
		requestIds.set(request, requestId);
		set.headers["x-request-id"] = requestId;
		set.headers["cache-control"] = "no-store";
		set.headers["referrer-policy"] = "no-referrer";
		set.headers["x-content-type-options"] = "nosniff";
		const host = request.headers.get("host") ?? new URL(request.url).host;
		if (host !== new URL(origin).host) return new Response("Invalid Host", { status: 403 });
		const requestOrigin = request.headers.get("origin");
		if (requestOrigin && requestOrigin !== origin && requestOrigin !== store.config.origin)
			return new Response("Invalid Origin", { status: 403 });
		if (urlHasEncodedNul(request.url))
			return Response.json({ error: "invalid_request" }, { status: 400 });
		await store.rateLimit(`mcp:ip:${requestIp({ request, server }, keyOptions)}`, 300, 60_000);
	});
	app.all(
		"/mcp",
		async ({ request }) => {
			if (request.headers.has("dpop")) return challenge();
			const bearer = /^Bearer ([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
			if (!bearer) return challenge();
			const claims = await verifiedClaims(bearer);
			if (
				!claims ||
				claims.cnf ||
				typeof claims.sub !== "string" ||
				typeof claims[MCP_GRANT_CLAIM] !== "string"
			)
				return challenge();
			const tokenScopes = String(claims.scope ?? "").split(" ");
			if (!tokenScopes.includes(MCP_READ_SCOPE)) return challenge(403, "insufficient_scope");
			let grant: Awaited<ReturnType<McpAuthorizations["byId"]>>;
			try {
				grant = await grants.byId(String(claims[MCP_GRANT_CLAIM]));
			} catch (error) {
				if (error instanceof MerchantError) return challenge(error.status === 401 ? 401 : 403);
				throw error;
			}
			if (!grant.scopes.includes(MCP_READ_SCOPE)) return challenge(403, "insufficient_scope");
			if (
				grant.userId !== claims.sub ||
				grant.organization_id !== claims[MCP_ORGANIZATION_CLAIM] ||
				grant.client_id !== (claims.client_id ?? claims.azp)
			)
				return challenge();
			await store.rateLimit(`mcp:principal:${grant.principal_id}`, 120, 60_000);
			const body =
				request.method === "GET" || request.method === "HEAD"
					? undefined
					: await readCappedText(
							request,
							256 * 1024,
							() => new MerchantError("REQUEST_TOO_LARGE", "The request is too large.", 413),
						);
			const effectivePermissions = effectivePermissionsForToken(
				grant,
				tokenScopes,
				grant.member.role,
				store.config,
			);
			const management = options.management;
			const changes = port.changes
				? new McpChanges(store, port.changes, tokenScopes, management)
				: undefined;
			const billingTools = changes
				? createBillingMcpChangeTools({
						authorizationId: grant.id,
						changes,
						effectivePermissions,
					})
				: undefined;
			const guidance = createMcpGuidanceTools({
				store,
				port,
				management: management ?? unavailableGuidanceManagement,
				authorizations: grants,
				authorizationId: grant.id,
				tokenScopes,
				grant,
			});
			const guidanceTools = management
				? guidance
				: createMcpGuidanceToolSet(
						guidance.descriptors.filter(
							(descriptor) => !managementDependentGuidance.has(descriptor.name),
						),
					);
			const workflowActions = [...(port.changes?.actions ?? []), ...(management?.actions ?? [])];
			const createWorkflowTools = (readTools: () => readonly McpReadToolDescriptor[]) =>
				createMcpWorkflowTools({
					store,
					grant,
					authorizations: grants,
					tokenScopes,
					managementEnabled: management !== undefined,
					actions: workflowActions,
					readTools,
					...(changes === undefined ? {} : { changes }),
				});
			const reads = createMerchantMcpReads(
				port,
				async (target) => (await grants.target(grant.id, target)).context,
			);
			const scopedClient = async (
				target: McpTarget,
				options?: { includeEmail?: boolean; includeMetadata?: boolean },
			) => {
				try {
					const access = await grants.target(grant.id, target);
					return new BillingClient({
						baseUrl: "http://billing.internal",
						fetch: createGuardedFetch({
							baseUrl: "http://billing.internal",
							fetch: createMcpPortFetch({
								port,
								projectInstanceId: access.context.projectInstanceId,
								principalId: grant.principal_id,
								includeEmail: options?.includeEmail === true,
								includeMetadata: options?.includeMetadata === true,
							}),
						}),
					});
				} catch (error) {
					if (error instanceof MerchantError)
						throw new BillingApiError(error.message, error.code, error.status);
					throw error;
				}
			};
			const handler = createMcpHandler(() =>
				createQuotumMcpServer({
					organization: {
						client: scopedClient,
						listProjects: () => grants.projects(grant.id),
					},
					merchantReads: reads,
					changes: billingTools,
					guidanceTools,
					workflowTools: createWorkflowTools,
					contracts,
					version: process.env.BUILD_VERSION ?? "0.0.0-dev",
					log: () => report(request, "/mcp", 200, "tool_failure"),
				}),
			);
			return handler.fetch(
				new Request(resource, { method: request.method, headers: request.headers, body }),
			);
		},
		{ parse: "none", detail: docs["/mcp"]?.post },
	);

	app.get(
		"/oauth/jwks",
		({ request, server }) =>
			auth.handler(
				new Request(`${authBase}/jwks`, {
					headers: { "x-quotum-client-ip": requestIp({ request, server }, keyOptions) },
				}),
			),
		{ detail: docs["/oauth/jwks"]?.get },
	);
	for (const endpoint of ["token", "revoke"] as const)
		app.post(
			`/oauth/${endpoint}`,
			async ({ request, server }) => {
				if (!hasMediaType(request.headers.get("content-type"), "application/x-www-form-urlencoded"))
					return Response.json({ error: "invalid_request" }, { status: 415 });
				const body = await readCappedText(
					request,
					16 * 1024,
					() => new MerchantError("REQUEST_TOO_LARGE", "The request is too large.", 413),
				);
				const submitted = new URLSearchParams(body);
				if (hasUnstorableText([...submitted.keys(), ...submitted.values()]))
					return Response.json({ error: "invalid_request" }, { status: 400 });
				if (endpoint === "revoke") {
					const form = new URLSearchParams(body);
					const token = form.get("token"),
						clientId = form.get("client_id");
					if (
						!token ||
						!clientId ||
						form.getAll("token").length !== 1 ||
						form.getAll("client_id").length !== 1 ||
						request.headers.has("authorization") ||
						request.headers.has("dpop") ||
						form.has("client_assertion") ||
						form.has("client_secret")
					)
						return Response.json({ error: "invalid_request" }, { status: 400 });
					// Provider family revocation is user/client-wide. Keep revocation tied to one grant.
					await grants.revokeToken(token, clientId);
					if (token.split(".").length === 3) {
						const claims = await verifiedClaims(token);
						if (
							claims &&
							!claims.cnf &&
							claims.client_id === clientId &&
							typeof claims[MCP_GRANT_CLAIM] === "string"
						) {
							try {
								const grant = await grants.byId(String(claims[MCP_GRANT_CLAIM]));
								if (
									grant.client_id === clientId &&
									grant.userId === claims.sub &&
									grant.organization_id === claims[MCP_ORGANIZATION_CLAIM]
								)
									await grants.revoke(grant.id, grant.principal_id, "client");
							} catch (error) {
								if (!(error instanceof MerchantError)) throw error;
							}
						}
					}
					return new Response(null, { status: 200 });
				}
				const headers = new Headers({
					"content-type": "application/x-www-form-urlencoded",
					"x-quotum-client-ip": requestIp({ request, server }, keyOptions),
				});
				for (const name of ["authorization", "dpop"]) {
					const value = request.headers.get(name);
					if (value) headers.set(name, value);
				}
				const response = await auth.handler(
					new Request(`${authBase}/oauth2/${endpoint}`, { method: "POST", headers, body }),
				);
				const rateLimited = authRateLimitError(response);
				if (rateLimited !== null) throw rateLimited;
				const safe = new Headers(response.headers);
				safe.delete("set-cookie");
				safe.set("cache-control", "no-store");
				return new Response(response.body, { status: response.status, headers: safe });
			},
			{ parse: "none", detail: docs[`/oauth/${endpoint}`]?.post },
		);
	app.get(
		"/.well-known/oauth-authorization-server",
		() =>
			Response.json({
				issuer: origin,
				authorization_endpoint: `${store.config.origin}/oauth/authorize`,
				token_endpoint: `${origin}/oauth/token`,
				revocation_endpoint: `${origin}/oauth/revoke`,
				jwks_uri: `${origin}/oauth/jwks`,
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				token_endpoint_auth_methods_supported: ["none"],
				revocation_endpoint_auth_methods_supported: ["none"],
				code_challenge_methods_supported: ["S256"],
				// The authorization endpoint is on the UI origin, so clients that bind a callback to
				// its issuer (RFC 9207) need this before they accept the split; every callback carries `iss`.
				authorization_response_iss_parameter_supported: true,
				scopes_supported: mcpEnabledScopes(store.config),
				client_id_metadata_document_supported: true,
			}),
		{ detail: docs["/.well-known/oauth-authorization-server"]?.get },
	);
	for (const path of [
		"/.well-known/oauth-protected-resource",
		"/.well-known/oauth-protected-resource/mcp",
	])
		app.get(
			path,
			() =>
				Response.json({
					resource,
					authorization_servers: [origin],
					scopes_supported: mcpResourceScopes(store.config),
					bearer_methods_supported: ["header"],
				}),
			{ detail: docs[path]?.get },
		);
	return app;
}
