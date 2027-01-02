import type { Elysia } from "elysia";
import type {
	OpenAPIObject,
	OperationObject,
	ParameterObject,
	PathItemObject,
} from "openapi3-ts/oas31";
import { z } from "zod";
import { createApp } from "../app";
import * as adminResponses from "../app/contracts/admin-responses";
import * as catalogResponses from "../app/contracts/catalog-responses";
import * as controlsResponses from "../app/contracts/controls-responses";
import * as customerResponses from "../app/contracts/customer-responses";
import * as insightsResponses from "../app/contracts/insights-responses";
import * as meteringResponses from "../app/contracts/metering-responses";
import * as promotionResponses from "../app/contracts/promotion-responses";
import * as providerResponses from "../app/contracts/provider-responses";
import type { BillingEnv } from "../env";
import { createMerchantApp } from "../platform/app";
import { createMerchantAuth } from "../platform/auth";
import type { MerchantConnections } from "../platform/connections/service";
import * as platformResponses from "../platform/platform-responses";
import * as platformSchemas from "../platform/schemas";
import { MerchantStore } from "../platform/store";
import type { ProjectInstanceContextResolver } from "../projects/context";
import { ERROR_SCHEMA_REF, errorSchema, OPERATION_DOC, type OperationDoc } from "../shared/http";
import { operatorKeyPaths } from "../shared/operator-key-paths";
import { generateAuthOpenApi } from "./auth-openapi";
import { connectionEventDetail } from "./connection-events";
import { rewriteStaffOperationsForMerchantBilling } from "./merchant-openapi";
import {
	MERCHANT_IDEMPOTENCY_KEY_SCHEMA,
	REQUEST_ID_HEADER,
	RETRY_AFTER_HEADER,
	rateLimitResponseHeaders,
	requestIdHeader,
	retryAfterHeader,
	STANDARD_ERROR_STATUSES,
	standardErrorResponse,
	V1_CHECKOUT_IDEMPOTENCY_KEY_SCHEMA,
	V1_IDEMPOTENCY_KEY_SCHEMA,
} from "./openapi-shared";
import { remoteMcpOpenApi } from "./remote-mcp-openapi";
import { stripeAppEventDetail } from "./stripe-app-events";

/** Registration-only environment: doc generation never touches the database or network. */
function documentEnv(): BillingEnv {
	return {
		postgresUri: "",
		postgresPreparedStatements: true,
		authMode: "api_key",
		operatorApiKey: null,
		trustGatewayProjectHeader: false,
		runtimeEnvironment: "test",
		workerId: "openapi-document",
		workerPollIntervalMs: 60_000,
		projectionSyncMaxAttempts: 1,
		storeEventReplayMaxAttempts: 1,
		storeEventReplayPollIntervalMs: 60_000,
		subscriptionReconciliationMaxAttempts: 1,
		subscriptionReconciliationPollIntervalMs: 60_000,
		providerReconciliationStaleAfterMs: 60_000,
		meteringMaintenancePollIntervalMs: 60_000,
		rateLimit: {
			windowMs: 60_000,
			verifyLimit: 120,
			webhookLimit: 120,
			adminLimit: 120,
			meteringLimit: 120,
			trustProxyHeaders: false,
		},
		sentry: {
			dsn: null,
			environment: "test",
			release: null,
			enableLogs: false,
			tracesSampleRate: 0,
			logLevel: "error",
			captureExpectedErrors: false,
		},
	};
}

const unavailable = async (): Promise<never> => {
	throw new Error("OpenAPI export must not access persistence or send email");
};

function documentStore(): MerchantStore {
	const sql = Object.assign(unavailable, {
		query: unavailable,
		begin: unavailable,
		instances: {
			forProject: unavailable,
			forPrincipal: unavailable,
			create: unavailable,
			suspend: unavailable,
			resume: unavailable,
			renameForProject: unavailable,
		},
	});
	return new MerchantStore(sql, {
		projectLimit: 5,
		organizationLimit: 5,
		signupEnabled: true,
		origin: "https://app.quotum.invalid",
		publicUrl: "https://quotum.invalid",
		secret: "openapi-generation-only-not-a-runtime-secret",
		termsVersion: "current",
		privacyVersion: "current",
		google: { clientId: "openapi-generation-only", clientSecret: "openapi-generation-only" },
		email: null,
		testMode: true,
	});
}

const stubResolver: ProjectInstanceContextResolver = {
	resolveCredential: unavailable,
	resolveInstanceKey: unavailable,
	resolveInstanceId: unavailable,
};

type JsonSchema = Record<string, unknown>;
type SchemaIo = "input" | "output";

const COMPONENT_REF = "#/components/schemas/";
/** Wildcard mounts that forward to Better Auth and the merchant billing proxy; documented separately. */
const DELEGATED_ROUTES = new Set(["/api/auth/*", "/api/billing/*"]);

/**
 * Shared wire schemas become named components. Response modules export one
 * `<operationId>Response<status>Schema` per operation; merchant view and provider result schemas
 * keep their domain names. Downstream clients import these names, so they are part of the contract.
 */
function schemaNames(): Map<z.ZodType, string> {
	const names = new Map<z.ZodType, string>();
	const add = (module: Record<string, unknown>, exportName: RegExp) => {
		for (const [name, value] of Object.entries(module)) {
			if (value instanceof z.ZodType && exportName.test(name) && !names.has(value))
				names.set(value, name.replace(/Schema$/, ""));
		}
	};
	const domainSchema = /^[A-Z][A-Za-z0-9]*Schema$/;
	add(platformSchemas, domainSchema);
	add(providerResponses, domainSchema);
	for (const module of [
		adminResponses,
		catalogResponses,
		controlsResponses,
		customerResponses,
		insightsResponses,
		meteringResponses,
		platformResponses,
		promotionResponses,
	])
		add(module, /^[A-Za-z][A-Za-z0-9]*Response\d{3}Schema$/);
	return names;
}

/** Renders Zod schemas into OpenAPI 3.1 JSON Schema and collects the named components they use. */
class SchemaRenderer {
	readonly components: Record<string, JsonSchema> = {};
	private readonly registry = z.registry<{ id: string; description?: string }>();

	constructor(names: ReadonlyMap<z.ZodType, string>) {
		for (const [schema, id] of names) {
			const description = schema.meta()?.description;
			this.registry.add(schema, { id, ...(description === undefined ? {} : { description }) });
		}
	}

	render(schema: z.ZodType, io: SchemaIo): JsonSchema {
		const rendered = z.toJSONSchema(schema, {
			metadata: this.registry,
			io,
			unrepresentable: "any",
			override: ({ zodSchema, jsonSchema }) => {
				const def = zodSchema._zod.def as {
					type: string;
					catchall?: unknown;
					shape?: Record<string, z.ZodType>;
				};
				if (def.type !== "object") return;
				// Zod closes every output object; responses only close objects declared strict.
				if (io === "output" && def.catchall === undefined) delete jsonSchema.additionalProperties;
				// unknown/any members accept undefined, so the key may be absent on the wire.
				const optional = Object.entries(def.shape ?? {})
					.filter(([, member]) => ["unknown", "any"].includes(member._zod.def.type))
					.map(([name]) => name);
				if (Array.isArray(jsonSchema.required) && optional.length > 0) {
					jsonSchema.required = jsonSchema.required.filter((name) => !optional.includes(name));
					if (jsonSchema.required.length === 0) delete jsonSchema.required;
				}
			},
		}) as JsonSchema;
		const { $defs, ...root } = rendered;
		for (const [name, definition] of Object.entries(($defs ?? {}) as Record<string, JsonSchema>))
			this.addComponent(name, definition);
		return rewriteSchema(root) as JsonSchema;
	}

	/** Registers a named schema even when no operation references it. */
	include(schema: z.ZodType, name: string): void {
		if (this.components[name] !== undefined) return;
		// A registered schema renders as a reference and adds itself; anything else is added here.
		const rendered = this.render(schema, "output");
		if (this.components[name] === undefined) this.addComponent(name, rendered);
	}

	private addComponent(name: string, definition: JsonSchema): void {
		if (name.startsWith("__schema"))
			throw new Error(`Unnamed recursive schema "${name}"; name it in schemaNames()`);
		const schema = rewriteSchema(definition) as JsonSchema;
		const existing = this.components[name];
		if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(schema))
			throw new Error(`Component ${name} renders differently for request and response use`);
		this.components[name] = schema;
	}
}

/**
 * Drops generator noise, points local `$defs` references at the shared components, and keeps the
 * published spelling stable for generated clients: literals as single-value enums and nullable
 * scalars as type unions.
 */
function rewriteSchema(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(rewriteSchema);
	if (typeof value !== "object" || value === null) return value;
	const record = nullableScalar(value as Record<string, unknown>);
	const output: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(record)) {
		if (key === "$schema") continue;
		// Formats already say this; z.iso.datetime's pattern is also UTC-only while the wire accepts offsets.
		if (key === "pattern" && ["date-time", "uuid", "email"].includes(String(record.format)))
			continue;
		// Zod spells out bounds the published contract never carried: safe integers and record keys.
		// Record keys are still validated at runtime; oasdiff treats a new key constraint as breaking.
		if (key === "maximum" && child === Number.MAX_SAFE_INTEGER) continue;
		if (key === "minimum" && child === Number.MIN_SAFE_INTEGER) continue;
		if (key === "propertyNames") continue;
		if (key === "$ref" && typeof child === "string" && child.startsWith("#/$defs/")) {
			output[key] = `${COMPONENT_REF}${child.slice("#/$defs/".length)}`;
			continue;
		}
		if (key === "const") {
			output.enum = [child];
			continue;
		}
		output[key] = rewriteSchema(child);
	}
	return output;
}

/**
 * `anyOf: [{ type: "string", ... }, { type: "null" }]` becomes `type: ["string", "null"]`, as the
 * published contract always spelled inline nullable schemas; references keep the `anyOf` form.
 */
function nullableScalar(record: Record<string, unknown>): Record<string, unknown> {
	const { anyOf, ...rest } = record;
	if (!Array.isArray(anyOf) || anyOf.length !== 2) return record;
	const isNull = (entry: unknown) => JSON.stringify(entry) === '{"type":"null"}';
	const nullIndex = anyOf.findIndex(isNull);
	const scalar = anyOf[1 - nullIndex] as Record<string, unknown> | undefined;
	if (nullIndex === -1 || scalar === undefined || typeof scalar.type !== "string") return record;
	const merged: Record<string, unknown> = { ...rest, ...scalar, type: [scalar.type, "null"] };
	if (Array.isArray(scalar.enum)) merged.enum = [...scalar.enum, null];
	if ("const" in scalar) {
		merged.enum = [scalar.const, null];
		delete merged.const;
	}
	return merged;
}

interface DocumentedRoute {
	method: string;
	path: string;
	detail: Record<string, unknown>;
	doc: OperationDoc;
	params?: z.ZodType;
	query?: z.ZodType;
	body?: z.ZodType;
	/** Setup-only ingress apps have their own rate limiter and no request-id middleware. */
	ingress?: boolean;
}

function documentedRoutes(apps: readonly Elysia[]): DocumentedRoute[] {
	const routes: DocumentedRoute[] = [];
	for (const app of apps)
		for (const route of app.routes) {
			if (DELEGATED_ROUTES.has(route.path)) continue;
			const hooks = route.hooks as Record<string, unknown>;
			const detail = hooks.detail as Record<string, unknown> | undefined;
			const doc = detail?.[OPERATION_DOC] as OperationDoc | undefined;
			if (detail === undefined || doc === undefined)
				throw new Error(`${route.method} ${route.path} has no operationDetail metadata`);
			if (doc.path !== route.path)
				throw new Error(`${route.method} ${route.path} documents a different path: ${doc.path}`);
			routes.push({
				method: route.method.toLowerCase(),
				path: route.path,
				detail,
				doc,
				params: (hooks.params as z.ZodType | undefined) ?? doc.request?.params,
				query: (hooks.query as z.ZodType | undefined) ?? doc.request?.query,
				body: (hooks.body as z.ZodType | undefined) ?? doc.request?.body,
			});
		}
	return routes;
}

function objectParameters(
	renderer: SchemaRenderer,
	schema: z.ZodType | undefined,
	location: "path" | "query",
): ParameterObject[] {
	if (schema === undefined) return [];
	const rendered = renderer.render(schema, "input");
	const properties = (rendered.properties ?? {}) as Record<string, JsonSchema>;
	const required = new Set((rendered.required ?? []) as string[]);
	return Object.entries(properties).map(([name, property]) => ({
		in: location,
		name,
		required: location === "path" || required.has(name),
		schema: property,
	}));
}

/**
 * Headers every client must send, derived from the surface: merchant mutations carry the browser
 * origin, CSRF token and idempotency key; audited /v1 mutations carry an actor, and durable /v1
 * mutations an idempotency key. The runtime enforces each of these.
 */
function headerParameters(route: DocumentedRoute): ParameterObject[] {
	const tags = (route.detail.tags ?? []) as string[];
	const mutation = route.method !== "get";
	const header = (name: string, required: boolean, schema: JsonSchema = { type: "string" }) => ({
		in: "header" as const,
		name,
		required,
		schema,
	});
	const headers: ParameterObject[] = [];
	if (route.method === "options")
		headers.push(
			header("Access-Control-Request-Method", true),
			header("Access-Control-Request-Headers", true),
		);
	if (route.path.startsWith("/v1/customer-sessions/")) headers.push(header("Origin", true));
	if (route.path.startsWith("/api/platform/"))
		headers.push(
			header("X-CSRF-Token", mutation),
			header("Idempotency-Key", mutation, MERCHANT_IDEMPOTENCY_KEY_SCHEMA),
			header("X-Quotum-Step-Up-Grant", false),
		);
	if (
		route.path.startsWith("/v1/billing-accounts/") &&
		(route.path.includes("/plan-checkouts") ||
			route.path.includes("/self-service/invoices") ||
			route.path.includes("/payment-methods") ||
			route.path.includes("/seat-changes") ||
			(route.path.includes("/billing-accounts/") && route.path.includes("/purchases")) ||
			route.path.endsWith("/catalog/customer-billing") ||
			route.path.endsWith("/catalog/purchases") ||
			route.path.includes("/renewal-changes") ||
			route.path.includes("/plan-changes")) &&
		!mutation
	)
		headers.push(header("X-Billing-Actor", true, { type: "string", minLength: 1, maxLength: 200 }));
	if (route.path.startsWith("/v1/") && mutation) {
		const actor =
			route.path.includes("/self-service/invoices") ||
			route.path.includes("/payment-methods") ||
			route.path.includes("/seat-changes") ||
			(route.path.includes("/billing-accounts/") && route.path.includes("/purchases")) ||
			route.path.endsWith("/catalog/customer-billing") ||
			route.path.endsWith("/catalog/purchases") ||
			route.path.includes("/renewal-changes") ||
			route.path.includes("/plan-changes") ||
			route.path.includes("/plan-checkouts") ||
			route.path.endsWith("/catalog/self-service") ||
			route.path.endsWith("/schedule-operations/:operationId/retry") ||
			route.path.endsWith("/provider-operations/:operationId/reconcile") ||
			((tags.includes("catalog") || tags.includes("controls")) &&
				!route.path.endsWith("/pricing/simulate") &&
				!route.path.endsWith("/entities") &&
				!route.path.endsWith("/entities/:entityId")) ||
			(tags.includes("promotions") && route.path.startsWith("/v1/admin/")) ||
			(tags.includes("referrals") && route.path.startsWith("/v1/admin/")) ||
			tags.includes("balance-adjustments") ||
			tags.includes("provider-customers") ||
			tags.includes("customer-erasures") ||
			tags.includes("webhooks") ||
			route.path.endsWith("/corrections") ||
			operatorKeyPaths.admin(route.path) ||
			route.path.endsWith("/invoice-actions") ||
			route.path.endsWith("/invoice-preferences");
		const paddleCheckout = route.path.endsWith("/providers/paddle/checkout-sessions");
		const stripeCheckout = route.path.endsWith("/providers/stripe/checkout-sessions");
		const idempotent =
			(route.path.startsWith("/v1/billing-accounts/") &&
				(route.path.endsWith("/payment-methods") ||
					route.path.endsWith("/purchases") ||
					route.path.endsWith("/seat-changes") ||
					route.path.endsWith("/renewal-changes") ||
					route.path.endsWith("/plan-changes") ||
					route.path.endsWith("/undo"))) ||
			route.path.endsWith("/plan-checkouts") ||
			route.path.endsWith("/schedule-operations/:operationId/retry") ||
			route.path.endsWith("/invoice-actions") ||
			paddleCheckout ||
			stripeCheckout ||
			(tags.includes("metering") && !route.path.endsWith("/check")) ||
			tags.includes("balance-adjustments") ||
			tags.includes("provider-customers") ||
			route.path.endsWith("/customer-erasures") ||
			route.path.endsWith("/webhook-endpoints") ||
			route.path.endsWith("/webhook-endpoints/:endpointId/rotate-secret") ||
			route.path.endsWith("/commercial-actions") ||
			route.path.endsWith("/changes") ||
			route.path.endsWith("/promotion-redemptions") ||
			route.path.endsWith("/promotion-redemptions/:redemptionId/revoke") ||
			route.path.endsWith("/promotion-redemptions/:redemptionId/apple-signatures") ||
			route.path.endsWith("/promotions/:promotionKey/codes/generate") ||
			route.path.endsWith("/catalog/bindings/adopt") ||
			route.path.endsWith("/catalog/pricing/execute") ||
			route.path.endsWith("/trials") ||
			route.path.endsWith("/trials/:trialId/end");
		if (actor)
			headers.push(
				header("X-Billing-Actor", true, { type: "string", minLength: 1, maxLength: 200 }),
			);
		if (
			route.path.endsWith("/promotion-redemptions") ||
			route.path.endsWith("/trials") ||
			route.path.endsWith("/trials/:trialId/end")
		)
			headers.push(
				header("X-Billing-Actor", false, { type: "string", minLength: 1, maxLength: 200 }),
			);
		if (idempotent)
			headers.push(
				header(
					"Idempotency-Key",
					!stripeCheckout,
					paddleCheckout || stripeCheckout
						? V1_CHECKOUT_IDEMPOTENCY_KEY_SCHEMA
						: V1_IDEMPOTENCY_KEY_SCHEMA,
				),
			);
	}
	if (route.path.startsWith("/api/") && mutation) headers.push(header("Origin", true));
	return headers;
}

/** `/v1` operations behind a project-scoped limiter mirror its headers on every answer they give. */
function hasRateLimitHeaders(route: DocumentedRoute): boolean {
	if (route.ingress === true) return true;
	if (!route.path.startsWith("/v1/")) return false;
	return (
		route.path.startsWith("/v1/admin/") ||
		/^\/v1\/billing-accounts\/[^/]+\/(?:usage|balances)\//.test(route.path) ||
		route.path === "/v1/purchases/verify" ||
		/^\/v1\/billing-accounts\/[^/]+\/promotion-(?:codes\/validate|redemptions(?:\/[^/]+\/apple-signatures)?)$/.test(
			route.path,
		) ||
		/^\/v1\/billing-accounts\/[^/]+\/referral-redemptions$/.test(route.path) ||
		/^\/v1\/projects\/[^/]+\/webhooks\/(?:apple|google|stripe|paddle)$/.test(route.path)
	);
}

function responseHeadersFor(
	route: DocumentedRoute,
	status: number,
): Record<string, Record<string, unknown>> {
	const headers: Record<string, Record<string, unknown>> = {};
	if (route.ingress !== true) headers[REQUEST_ID_HEADER] = requestIdHeader();
	if (hasRateLimitHeaders(route) || (status === 429 && route.path.startsWith("/v1/")))
		Object.assign(headers, rateLimitResponseHeaders());
	if (status === 429) headers[RETRY_AFTER_HEADER] = retryAfterHeader();
	else if (status === 503 && (route.path.startsWith("/v1/") || route.path.startsWith("/api/")))
		headers[RETRY_AFTER_HEADER] = retryAfterHeader(
			"Present when a provider outage supplied a retry window.",
		);
	return headers;
}

function pathParameters(renderer: SchemaRenderer, route: DocumentedRoute): ParameterObject[] {
	if (route.params !== undefined) return objectParameters(renderer, route.params, "path");
	return [...route.path.matchAll(/:([A-Za-z][A-Za-z0-9]*)/g)].map((match) => ({
		in: "path" as const,
		name: match[1] ?? "",
		required: true,
		schema: { type: "string" },
	}));
}

function operationObject(renderer: SchemaRenderer, route: DocumentedRoute): OperationObject {
	const { doc, detail } = route;
	const parameters = [
		...pathParameters(renderer, route),
		...objectParameters(renderer, route.query, "query"),
		...headerParameters(route),
	];
	const responses: Record<string, unknown> = {};
	if (route.path.startsWith("/v1/") || route.path.startsWith("/api/"))
		for (const status of STANDARD_ERROR_STATUSES) responses[status] = standardErrorResponse(status);
	for (const [status, schema] of Object.entries(doc.responses))
		responses[status] =
			schema instanceof z.ZodVoid
				? { description: Number(status) < 400 ? "Successful preflight" : "Preflight denied" }
				: {
						description: Number(status) < 400 ? "Successful response" : "Error response",
						headers: responseHeadersFor(route, Number(status)),
						content: {
							[doc.contentType ?? "application/json"]: {
								schema: renderer.render(schema, "output"),
							},
						},
					};
	const { [OPERATION_DOC]: _doc, ...operation } = detail;
	return {
		...operation,
		...(parameters.length > 0 ? { parameters } : {}),
		...(route.body !== undefined && route.method !== "get"
			? {
					requestBody: {
						// A body declared `.optional()`, such as the portal session's, may be left out.
						required: !(route.body instanceof z.ZodOptional),
						content: { "application/json": { schema: renderer.render(route.body, "input") } },
					},
				}
			: {}),
		responses,
	} as OperationObject;
}

/**
 * The staff and merchant apps with every route registered against registration-only stubs. The
 * contract is rendered from these apps, and route-table tests inspect the same instances.
 */
export function buildDocumentedApps(): readonly Elysia[] {
	const staff = createApp({ env: documentEnv(), projectContextResolver: stubResolver });
	const store = documentStore();
	// Registration-only stubs: routes are registered against these but never invoked.
	const stubConnections = {} as MerchantConnections;
	const merchant = createMerchantApp({
		store,
		mailer: { send: unavailable },
		auth: createMerchantAuth(store, { send: unavailable }, undefined),
		connections: stubConnections,
	});
	return [staff, merchant];
}

export async function generateOpenApi(version: string) {
	const names = schemaNames();
	const renderer = new SchemaRenderer(names);
	const paths: Record<string, PathItemObject> = {};
	for (const route of [...documentedRoutes(buildDocumentedApps()), ...documentedIngressRoutes()]) {
		const path = route.path.replace(/:([A-Za-z][A-Za-z0-9]*)/g, "{$1}");
		paths[path] ??= {};
		const item = paths[path] as Record<string, unknown>;
		if (item[route.method] !== undefined)
			throw new Error(`Duplicate operation: ${route.method.toUpperCase()} ${path}`);
		item[route.method] = operationObject(renderer, route);
	}
	// Merchant views and provider capability schemas are part of the published vocabulary even
	// where no operation embeds them.
	for (const module of [platformSchemas, providerResponses])
		for (const [name, schema] of Object.entries(module))
			if (schema instanceof z.ZodType) renderer.include(schema, name.replace(/Schema$/, ""));

	const document = {
		openapi: "3.1.2",
		info: {
			title: "Quotum API",
			version,
			description: "Complete implemented HTTP contract. Pre-GA; no stable v1 guarantee is implied.",
			license: { name: "Apache-2.0", identifier: "Apache-2.0" },
		},
		paths,
		components: {
			securitySchemes: {
				customerSession: {
					type: "http",
					scheme: "bearer",
					description:
						"Customer access token bound to this session and the required Origin header.",
				},
				mcpBearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
				projectKey: {
					type: "http",
					scheme: "bearer",
					description: "Project-environment API credential; trusted backends only.",
				},
				gatewayProject: {
					type: "apiKey",
					in: "header",
					name: "X-Billing-Project-Key",
					description:
						"Only accepted from the configured trusted gateway. The gateway must also send X-Billing-Credential-Access: full or read_only; read_only restricts the request to the operations marked x-quotum-credential-access. A missing or any other value is a 400.",
				},
				merchantSession: {
					type: "apiKey",
					in: "cookie",
					name: "__Host-quotum_session",
				},
				serviceToken: {
					type: "apiKey",
					in: "header",
					name: "X-Quotum-Service-Token",
					description: "Added by the server-side BFF, never a browser credential.",
				},
				operatorKey: {
					type: "apiKey",
					in: "header",
					name: "X-Billing-Operator-Key",
				},
				paddleSignature: { type: "apiKey", in: "header", name: "Paddle-Signature" },
				stripeSignature: {
					type: "apiKey",
					in: "header",
					name: "Stripe-Signature",
				},
				googleOidc: {
					type: "http",
					scheme: "bearer",
					bearerFormat: "JWT",
				},
			},
			schemas: {
				...renderer.components,
				QuotumError: renderer.render(errorSchema, "output"),
			},
		},
	} as unknown as OpenAPIObject;
	const auth = await generateAuthOpenApi();
	document.paths = { ...document.paths, ...remoteMcpOpenApi() };
	for (const [path, operation] of Object.entries(auth.paths ?? {})) {
		if (document.paths?.[path]) throw new Error(`Duplicate auth path: ${path}`);
		document.paths = { ...document.paths, [path]: operation };
	}
	for (const [name, schema] of Object.entries(auth.components?.schemas ?? {})) {
		if (document.components?.schemas?.[name]) throw new Error(`Duplicate auth schema: ${name}`);
		document.components = {
			...document.components,
			schemas: { ...document.components?.schemas, [name]: schema },
		};
	}
	for (const [path, item] of Object.entries(
		rewriteStaffOperationsForMerchantBilling(document, renderer) as Record<string, PathItemObject>,
	)) {
		if (document.paths?.[path]) throw new Error(`Duplicate merchant billing path: ${path}`);
		document.paths = { ...document.paths, [path]: item };
	}
	addDocumentedResponseHeaders(document);

	document.servers = [
		{
			url: "/",
			description:
				"Relative to the configured API origin; merchant paths are accessed through the BFF.",
		},
	];
	const tags = new Set<string>();
	for (const [path, item] of Object.entries(document.paths ?? {}))
		for (const method of ["get", "post", "put", "delete", "patch", "options"] as const) {
			const operation = item?.[method];
			if (!operation) continue;
			operation.summary ??= `${method.toUpperCase()} ${path}`;
			for (const tag of operation.tags ?? []) tags.add(tag);
		}
	document.tags = [...tags]
		.sort()
		.map((name) => ({ name, description: `Implemented ${name} operations.` }));
	return document;
}

/**
 * The two setup-only webhook ingresses are mounted by the merchant runtime, which needs a
 * database; the document reads their exported metadata instead.
 */
function documentedIngressRoutes(): DocumentedRoute[] {
	return [connectionEventDetail(), stripeAppEventDetail()].map((detail) => {
		const doc = detail[OPERATION_DOC] as OperationDoc;
		return {
			method: "post",
			path: doc.path,
			detail,
			doc,
			params: doc.request?.params,
			body: doc.request?.body,
			ingress: true,
		};
	});
}

const INGRESS_PATHS = new Set([
	"/v1/projects/{projectKey}/connections/{versionId}/webhooks/{provider}",
	"/v1/stripe-app/webhooks/{mode}",
]);
const OPERATIONAL_PATHS = new Set(["/health", "/livez", "/ready", "/metrics"]);
type JsonObject = Record<string, unknown>;

function ensureResponseHeader(response: JsonObject, name: string, value: JsonObject): void {
	const headers = (response.headers ?? {}) as JsonObject;
	if (!(name in headers)) headers[name] = value;
	response.headers = headers;
}

/** Adds runtime headers to hand-written Better Auth, MCP and operational responses too. */
function addDocumentedResponseHeaders(document: OpenAPIObject): void {
	for (const [path, item] of Object.entries(document.paths ?? {})) {
		if (!item) continue;
		const merchant = path.startsWith("/api/");
		const staff = path.startsWith("/v1/") && !INGRESS_PATHS.has(path);
		const operational = OPERATIONAL_PATHS.has(path);
		const remoteMcp = !merchant && !path.startsWith("/v1/") && !operational;
		const ingress = INGRESS_PATHS.has(path);
		if (!merchant && !staff && !operational && !remoteMcp && !ingress) continue;
		for (const method of ["get", "post", "put", "delete", "patch", "options"] as const) {
			const operation = item[method];
			const responses = operation?.responses as Record<string, JsonObject> | undefined;
			if (!responses) continue;
			for (const [status, response] of Object.entries(responses)) {
				if (!response || typeof response !== "object" || "$ref" in response) continue;
				const content = response.content as
					| Record<string, { schema?: { $ref?: string } }>
					| undefined;
				const isStandardError =
					content?.["application/json"]?.schema?.$ref === ERROR_SCHEMA_REF &&
					typeof response.description === "string" &&
					response.description.startsWith("Request failed (");
				// Shared error responses keep one canonical shape so the publisher can reference them.
				if (isStandardError) continue;
				if (staff || merchant || operational || remoteMcp)
					ensureResponseHeader(response, REQUEST_ID_HEADER, requestIdHeader());
				if (ingress || (staff && hasRateLimitHeaders({ path, method } as DocumentedRoute))) {
					// Ingress gates and `/v1` project limiters attach the limiter headers to every answer.
					for (const [name, value] of Object.entries(rateLimitResponseHeaders()))
						ensureResponseHeader(response, name, value);
				}
				if (status === "429") {
					ensureResponseHeader(response, RETRY_AFTER_HEADER, retryAfterHeader());
					if (staff || ingress)
						for (const [name, value] of Object.entries(rateLimitResponseHeaders()))
							ensureResponseHeader(response, name, value);
				} else if (status === "503" && (staff || merchant)) {
					ensureResponseHeader(
						response,
						RETRY_AFTER_HEADER,
						retryAfterHeader("Present when a provider outage supplied a retry window."),
					);
				}
			}
		}
	}
}
