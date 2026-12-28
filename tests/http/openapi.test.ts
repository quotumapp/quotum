import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type { OpenAPIObject, OperationObject } from "openapi3-ts/oas31";
import { generateOpenApi } from "../../src/composition/openapi";
import { MERCHANT_AUTH_POST_PATHS } from "../../src/platform/app";
import { merchantBillingOperations } from "../../src/platform/application/billing-port";
import { TeamViewSchema } from "../../src/platform/schemas";
import { plannedProviders } from "../../src/shared/provider-capabilities";

const METHODS = ["get", "post", "put", "delete", "patch"] as const;

function operations(document: OpenAPIObject) {
	return Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
		METHODS.flatMap((method) => {
			const operation = (item as Record<string, OperationObject | undefined> | undefined)?.[method];
			return operation ? [{ path, method, operation }] : [];
		}),
	);
}

/** The BFF surface the merchant billing rewrites must land on, in OpenAPI path syntax. */
function merchantDocumentPath(suffix: string): string {
	return `/api/billing${suffix.startsWith("/billing-accounts/") ? "/admin" : ""}${suffix}`.replace(
		/:([A-Za-z][A-Za-z0-9]*)/g,
		"{$1}",
	);
}

test("exports each declared operation once, including delegated auth and billing", async () => {
	const document = await generateOpenApi("0.0.0-test");
	const all = operations(document);
	// Registration-only generation: the generator refuses routes without operationDetail metadata.
	for (const { path, method, operation } of all) {
		const label = `${method.toUpperCase()} ${path}`;
		expect(operation.operationId, label).toBeString();
		expect(operation.tags?.join(","), label).toBeString();
		expect(Object.keys(operation.responses ?? {}).join(","), label).toBeString();
	}
	expect(new Set(all.map((entry) => entry.operation.operationId)).size).toBe(all.length);

	const pricingPost = (prefix: string, action: string) =>
		all.find((entry) => entry.path === `${prefix}/admin/catalog/pricing/${action}`)?.operation;
	expect(pricingPost("/api/billing", "execute")?.requestBody).toMatchObject({
		content: { "application/json": { schema: { required: ["previewToken"] } } },
	});
	expect(pricingPost("/v1", "execute")?.requestBody).toMatchObject({
		content: { "application/json": { schema: { required: ["reviewHash"] } } },
	});
	expect(pricingPost("/api/billing", "preview")?.responses?.["200"]).toMatchObject({
		content: {
			"application/json": {
				schema: { properties: { data: { properties: { previewToken: { minLength: 64 } } } } },
			},
		},
	});
	const merchantPaths = Object.entries(document.paths ?? {}).filter(([path]) =>
		path.startsWith("/api/billing"),
	);
	const merchantOperations = merchantPaths.flatMap(([path, item]) =>
		operations({ paths: { [path]: item } } as OpenAPIObject).map(
			(entry) => `${entry.method} ${path}`,
		),
	);
	expect(merchantOperations.sort()).toEqual(
		merchantBillingOperations
			.map(([method, suffix]) => `${method.toLowerCase()} ${merchantDocumentPath(suffix)}`)
			.sort(),
	);
	for (const [path, item] of merchantPaths)
		for (const entry of operations({ paths: { [path]: item } } as OpenAPIObject)) {
			const label = `${entry.method.toUpperCase()} ${path}`;
			expect(entry.operation.tags, label).toEqual(["merchant-billing"]);
			expect(entry.operation.operationId?.startsWith("merchant"), label).toBe(true);
			expect(entry.operation.security, label).toEqual([{ serviceToken: [], merchantSession: [] }]);
		}

	expect(
		all
			.filter((entry) => entry.path.startsWith("/api/auth/") && entry.method === "post")
			.map((entry) => entry.path.slice("/api/auth".length))
			.sort(),
	).toEqual([...MERCHANT_AUTH_POST_PATHS].sort());

	expect(all.find((entry) => entry.operation.operationId === "getApiPlatformConfig")?.path).toBe(
		"/api/platform/config",
	);
	const health = document.paths?.["/health"] as
		| Record<string, { operationId?: string }>
		| undefined;
	expect(health?.get?.operationId).toBe("getHealth");

	expect(document.paths?.["/openapi.json"]).toBeUndefined();
	expect(document.paths?.["/api/auth/reference"]).toBeUndefined();
	expect(document.paths?.["/api/billing/admin/reconciliation/subscriptions/run"]).toBeUndefined();
	expect(document.info.version).toBe("0.0.0-test");

	expect(await generateOpenApi("0.0.0-test")).toEqual(document);
});

test("documents nullable onboarding and refuses a missing role policy", async () => {
	const document = await generateOpenApi("0.0.0-test");
	const onboarding = document.paths?.["/api/platform/onboarding"] as
		| Record<
				string,
				{ responses: Record<string, { content?: Record<string, { schema: unknown }> }> }
		  >
		| undefined;
	const schema = onboarding?.get?.responses["200"]?.content?.["application/json"]?.schema;
	expect(schema, "GET /api/platform/onboarding must document its 200 payload").toBeDefined();
	const ajv = new Ajv({ strict: false, allErrors: true });
	addFormats(ajv);
	ajv.addSchema(document, "quotum");
	const validate = ajv.compile({
		$ref: "quotum#/paths/~1api~1platform~1onboarding/get/responses/200/content/application~1json/schema",
	});
	expect(validate({ success: true, data: null })).toBe(true);
	expect(
		TeamViewSchema.safeParse({
			organizationSlug: "acme",
			members: [],
			invitations: [],
			canManage: false,
		}).success,
	).toBe(false);
});

test("documents request bodies, required headers and the named schemas clients import", async () => {
	const document = await generateOpenApi("0.0.0-test");
	const operation = (path: string, method: (typeof METHODS)[number]) => {
		const found = (document.paths?.[path] as Record<string, OperationObject> | undefined)?.[method];
		if (found === undefined) throw new Error(`missing ${method} ${path}`);
		return found;
	};
	const jsonBody = (entry: OperationObject) =>
		(entry.requestBody as { content?: Record<string, { schema?: unknown }> } | undefined)
			?.content?.["application/json"]?.schema;
	const headers = (entry: OperationObject) =>
		(entry.parameters ?? [])
			.map((parameter) => parameter as { in: string; name: string; required?: boolean })
			.filter((parameter) => parameter.in === "header")
			.map((parameter) => `${parameter.name}${parameter.required ? "!" : "?"}`);

	const consume = operation("/v1/billing-accounts/{billingAccountId}/usage/consume", "post");
	expect(jsonBody(consume)).toMatchObject({ required: ["featureId", "value"] });
	expect(headers(consume)).toEqual(["Idempotency-Key!"]);
	const publish = operation("/v1/admin/catalog/publish", "post");
	expect(jsonBody(publish)).toMatchObject({
		required: ["expectedRevision", "previewToken", "catalog"],
	});
	expect(headers(publish)).toEqual(["X-Billing-Actor!"]);
	expect(headers(operation("/v1/admin/promotions", "post"))).toEqual(["X-Billing-Actor!"]);
	expect(headers(operation("/v1/admin/promotions/{promotionKey}", "get"))).toEqual([]);
	expect(
		headers(operation("/v1/billing-accounts/{billingAccountId}/promotion-codes/validate", "post")),
	).toEqual([]);
	for (const path of [
		"/v1/billing-accounts/{billingAccountId}/trials",
		"/v1/billing-accounts/{billingAccountId}/trials/{trialId}/end",
	])
		expect(headers(operation(path, "post")), path).toEqual([
			"X-Billing-Actor?",
			"Idempotency-Key!",
		]);
	expect(
		headers(operation("/v1/billing-accounts/{billingAccountId}/trial-eligibility", "get")),
	).toEqual([]);
	// Both refuse a request without the key at runtime, so a generated client must be told to send it.
	expect(
		headers(
			operation(
				"/v1/billing-accounts/{billingAccountId}/promotion-redemptions/{redemptionId}/apple-signatures",
				"post",
			),
		),
	).toEqual(["Idempotency-Key!"]);
	expect(headers(operation("/v1/admin/catalog/bindings/adopt", "post"))).toEqual([
		"X-Billing-Actor!",
		"Idempotency-Key!",
	]);
	// The recovery mutations sit behind the operator key and require an actor like other operator writes.
	for (const path of [
		"/v1/admin/store-events/{eventId}/replay",
		"/v1/admin/reconciliation/subscriptions/run",
		"/v1/admin/projection-jobs/{jobId}/retry",
		"/v1/admin/subscription-changes/{changeId}/retry",
		"/v1/admin/usage-invoice-periods/{periodId}/retry",
		"/v1/admin/usage-invoice-adjustments/{adjustmentId}/retry",
	]) {
		expect(headers(operation(path, "post")), path).toEqual(["X-Billing-Actor!"]);
		expect(operation(path, "post").security, path).toEqual([
			{ projectKey: [], operatorKey: [] },
			{ gatewayProject: [], operatorKey: [] },
		]);
	}
	expect(jsonBody(operation("/v1/purchases/verify", "post"))).toBeDefined();
	expect(consume.parameters).toContainEqual({
		in: "header",
		name: "Idempotency-Key",
		required: true,
		schema: { type: "string", minLength: 1, maxLength: 200 },
	});
	const checkoutKeySchema = {
		type: "string",
		minLength: 1,
		maxLength: 200,
		pattern: "^[A-Za-z0-9._:-]{1,200}$",
	} as const;
	for (const path of [
		"/v1/billing-accounts/{billingAccountId}/providers/paddle/checkout-sessions",
		"/v1/billing-accounts/{billingAccountId}/providers/stripe/checkout-sessions",
	]) {
		expect(operation(path, "post").parameters, path).toContainEqual({
			in: "header",
			name: "Idempotency-Key",
			required: path.includes("/paddle/"),
			schema: checkoutKeySchema,
		});
	}
	const merchantKeySchema = {
		type: "string",
		minLength: 8,
		maxLength: 128,
		pattern: "^[A-Za-z0-9._:-]{8,128}$",
	};
	for (const [path, method] of [
		["/api/platform/signup-intent", "post"],
		["/api/billing/admin/catalog/publish", "post"],
		["/api/auth/sign-in/email", "post"],
	] as const) {
		const parameter = (operation(path, method).parameters ?? []).find(
			(entry) =>
				(entry as { in?: string; name?: string }).in === "header" &&
				(entry as { name?: string }).name === "Idempotency-Key",
		) as { required?: boolean; schema?: unknown } | undefined;
		expect({ path, required: parameter?.required, schema: parameter?.schema }).toEqual({
			path,
			required: true,
			schema: merchantKeySchema,
		});
	}
	const responseHeaders = (entry: OperationObject, status: string) =>
		entry.responses?.[status] as { headers?: Record<string, unknown> } | undefined;
	const quota = responseHeaders(consume, "200")?.headers ?? {};
	expect(quota).toHaveProperty("X-Request-Id");
	expect(quota).toHaveProperty("RateLimit-Remaining");
	expect(quota).toHaveProperty("RateLimit-Reset");
	const limited = responseHeaders(consume, "429")?.headers ?? {};
	expect(limited).toHaveProperty("X-Request-Id");
	expect(limited).toHaveProperty("Retry-After");
	expect(limited).toHaveProperty("RateLimit-Remaining");
	expect(limited).toHaveProperty("RateLimit-Reset");
	expect(responseHeaders(consume, "503")?.headers).toHaveProperty("Retry-After");
	// The Stripe portal route is not behind a project limiter; only the common request ID applies.
	const portalOperation = operation(
		"/v1/billing-accounts/{billingAccountId}/providers/stripe/portal-sessions",
		"post",
	);
	const portalOk = responseHeaders(portalOperation, "200")?.headers ?? {};
	expect(portalOk).toHaveProperty("X-Request-Id");
	expect(portalOk).not.toHaveProperty("RateLimit-Remaining");
	const signupHeaders =
		responseHeaders(operation("/api/platform/signup-intent", "post"), "429")?.headers ?? {};
	expect(signupHeaders).toHaveProperty("X-Request-Id");
	expect(signupHeaders).toHaveProperty("Retry-After");
	const merchantBilling = operation("/api/billing/admin/catalog/publish", "post");
	const merchantOk = responseHeaders(merchantBilling, "200")?.headers ?? {};
	expect(merchantOk).toHaveProperty("X-Request-Id");
	expect(merchantOk).not.toHaveProperty("RateLimit-Remaining");
	expect(responseHeaders(merchantBilling, "429")?.headers).toHaveProperty("Retry-After");
	expect(responseHeaders(operation("/health", "get"), "200")?.headers).toHaveProperty(
		"X-Request-Id",
	);
	// Setup-only ingress apps are rate limited but have no request-id middleware.
	const ingressHeaders =
		responseHeaders(
			operation("/v1/projects/{projectKey}/connections/{versionId}/webhooks/{provider}", "post"),
			"200",
		)?.headers ?? {};
	expect(ingressHeaders).toHaveProperty("RateLimit-Remaining");
	expect(ingressHeaders).not.toHaveProperty("X-Request-Id");
	// The portal session body is optional; only a present body must match its schema.
	expect(portalOperation.requestBody).toMatchObject({ required: false });
	expect(consume.requestBody).toMatchObject({ required: true });
	const queryNames = (entry: OperationObject) =>
		(entry.parameters ?? [])
			.map((parameter) => parameter as { in: string; name: string; required?: boolean })
			.filter((parameter) => parameter.in === "query")
			.map((parameter) => `${parameter.name}${parameter.required ? "!" : "?"}`);
	expect(queryNames(operation("/v1/admin/customers/search", "get"))).toEqual([
		"limit?",
		"cursor?",
		"q!",
	]);
	expect(queryNames(operation("/v1/admin/store-events/{eventId}", "get"))).toEqual([
		"includeRawPayload?",
	]);
	expect(queryNames(operation("/v1/admin/customers/{customerId}/purchases", "get"))).not.toContain(
		"customerId?",
	);
	expect(queryNames(operation("/v1/admin/purchases", "get"))).toContain("customerId?");
	const alertEvents = operation(
		"/v1/billing-accounts/{billingAccountId}/usage-alert-events",
		"get",
	);
	expect(alertEvents.parameters).toContainEqual({
		in: "query",
		name: "limit",
		required: false,
		schema: { type: "integer", minimum: 1, maximum: 500, default: 100 },
	});

	const signup = operation("/api/platform/signup-intent", "post");
	expect(jsonBody(signup)).toMatchObject({
		required: ["accepted", "termsVersion", "privacyVersion"],
	});
	expect(headers(signup)).toEqual([
		"X-CSRF-Token!",
		"Idempotency-Key!",
		"X-Quotum-Step-Up-Grant?",
		"Origin!",
	]);
	expect(headers(operation("/api/billing/admin/catalog/publish", "post"))).toContain("Origin!");

	for (const name of [
		"MerchantSessionView",
		"MerchantErrorBody",
		"EntitlementSnapshot",
		"QuotumError",
		"ReadinessBlockerDetail",
	])
		expect(document.components?.schemas?.[name], name).toBeDefined();
	expect(document.components?.schemas?.MerchantErrorBody).toMatchObject({
		properties: {
			error: {
				properties: {
					details: { type: "object", additionalProperties: {} },
				},
			},
		},
	});
	const adoption = jsonBody(operation("/v1/admin/catalog/bindings/adopt", "post")) as
		| { anyOf?: unknown[]; oneOf?: unknown[] }
		| undefined;
	expect(adoption?.anyOf).toHaveLength(3);
	expect(adoption?.oneOf).toBeUndefined();
	const capabilityVerdict = document.components?.schemas?.CapabilityVerdict as
		| { description?: string }
		| undefined;
	const runtimeCapabilityVerdict = document.components?.schemas?.RuntimeCapabilityVerdict as
		| { description?: string }
		| undefined;
	expect(capabilityVerdict?.description).toContain("declaration vocabulary");
	expect(runtimeCapabilityVerdict?.description).toContain("runtime reads");
	const readiness = operation("/api/platform/environments/readiness", "post");
	expect(
		(
			readiness.responses?.["200"] as
				| {
						content: Record<
							string,
							{ schema: { properties: { data: { properties: Record<string, unknown> } } } }
						>;
				  }
				| undefined
		)?.content["application/json"]?.schema.properties.data.properties.blockerDetails,
	).toEqual({ type: "array", items: { $ref: "#/components/schemas/ReadinessBlockerDetail" } });
	const check = operation("/v1/billing-accounts/{billingAccountId}/usage/check", "post");
	expect(
		(check.responses?.["200"] as { content: Record<string, { schema: unknown }> } | undefined)
			?.content["application/json"]?.schema,
	).toEqual({
		$ref: "#/components/schemas/postV1BillingAccountsByBillingAccountIdUsageCheckResponse200",
	});
	// Success payloads stay open for additive fields unless their schema is declared strict.
	expect(
		document.components?.schemas?.postV1BillingAccountsByBillingAccountIdUsageCheckResponse200,
	).not.toHaveProperty("additionalProperties");
});

/** Declaration-level schemas that name planned providers; no operation may reach them. */
const DECLARATION_ONLY_SCHEMAS = [
	"CapabilityVerdict",
	"ProviderCapabilityDeclaration",
	"ProviderCapabilityMatrix",
];

/** Runtime capability schemas: admitted providers only, embedded by the capability reads. */
const RUNTIME_CAPABILITY_SCHEMAS = [
	"RuntimeCapabilityVerdict",
	"ProviderConnectionSummary",
	"ProviderEnvironmentCapabilities",
	"SubscriptionAvailableActions",
	"BillingAccountAvailableActions",
];

/**
 * Walks every operation's parameters, request body and responses, following `$ref`, and returns
 * the named schemas it reaches plus every planned-provider value found on the way.
 */
function operationReach(document: OpenAPIObject) {
	const schemas = new Set<string>();
	const planned: string[] = [];
	const plannedValues = new Set<string>(plannedProviders);
	const resolved = new Set<string>();
	const visit = (node: unknown, trail: string): void => {
		if (typeof node === "string") {
			if (plannedValues.has(node)) planned.push(`${trail}: ${node}`);
			return;
		}
		if (Array.isArray(node)) {
			node.forEach((item, index) => {
				visit(item, `${trail}/${index}`);
			});
			return;
		}
		if (typeof node !== "object" || node === null) return;
		for (const [key, value] of Object.entries(node)) {
			if (plannedValues.has(key)) planned.push(`${trail}: ${key}`);
			if (key === "$ref" && typeof value === "string") {
				if (resolved.has(value)) continue;
				resolved.add(value);
				const name = /^#\/components\/schemas\/([^/]+)$/.exec(value)?.[1];
				if (name !== undefined) schemas.add(name);
				const target = value
					.slice(2)
					.split("/")
					.reduce<unknown>(
						(parent, segment) =>
							(parent as Record<string, unknown> | undefined)?.[
								segment.replaceAll("~1", "/").replaceAll("~0", "~")
							],
						document,
					);
				if (target === undefined) throw new Error(`${trail}: unresolved ${value}`);
				visit(target, value);
				continue;
			}
			visit(value, `${trail}/${key}`);
		}
	};
	for (const { path, method, operation } of operations(document)) {
		const trail = `${method.toUpperCase()} ${path}`;
		visit(operation.parameters, `${trail} parameters`);
		visit(operation.requestBody, `${trail} requestBody`);
		visit(operation.responses, `${trail} responses`);
	}
	return { schemas, planned };
}

test("no operation reaches declaration-only capability schemas or a planned provider", async () => {
	const document = await generateOpenApi("0.0.0-test");
	for (const name of [...DECLARATION_ONLY_SCHEMAS, ...RUNTIME_CAPABILITY_SCHEMAS])
		expect(document.components?.schemas?.[name], name).toBeDefined();

	const reach = operationReach(document);
	expect(reach.schemas.has("QuotumError")).toBe(true);
	// The runtime capability reads embed verdicts, so the walk must cover them too.
	for (const name of RUNTIME_CAPABILITY_SCHEMAS)
		expect(reach.schemas.has(name), `${name} is reachable`).toBe(true);
	expect(DECLARATION_ONLY_SCHEMAS.filter((name) => reach.schemas.has(name))).toEqual([]);
	expect(reach.planned).toEqual([]);

	// The walk itself must see a declaration schema and its planned provider once a path refers to it.
	const leaked = structuredClone(document);
	const [first] = operations(leaked);
	if (first === undefined) throw new Error("The document has no operations");
	first.operation.responses = {
		...first.operation.responses,
		"299": {
			description: "leak",
			content: {
				"application/json": {
					schema: { $ref: "#/components/schemas/ProviderCapabilityMatrix" },
				},
			},
		},
	};
	const leakedReach = operationReach(leaked);
	expect(leakedReach.schemas.has("ProviderCapabilityMatrix")).toBe(true);
	expect(leakedReach.schemas.has("ProviderCapabilityDeclaration")).toBe(true);
	expect(leakedReach.planned.length > 0).toBe(plannedProviders.length > 0);
});

test("new literal routes must register OpenAPI detail metadata", async () => {
	const expectedMounts: Record<string, string[]> = {
		"src/composition/merchant-runtime.ts": ["/api/*", "/*"],
		"src/platform/app.ts": ["/api/auth/*", "/api/billing/*"],
		"src/composition/remote-mcp.ts": ["/mcp"],
	};
	// Scan from the repository root, not the working directory, which may be anywhere.
	const root = fileURLToPath(new URL("../../", import.meta.url));
	const scanned: string[] = [];
	for await (const path of new Bun.Glob("src/**/*.ts").scan(root)) {
		scanned.push(path);
		const source = await readFile(join(root, path), "utf8");
		const wildcardMounts = [...source.matchAll(/\bapp\.all\(\s*"([^"]+)"/g)].map(
			(match) => match[1],
		);
		expect(wildcardMounts, path).toEqual(expectedMounts[path] ?? []);
		for (const match of source.matchAll(/\bapp\.(?:get|post|put|patch|delete)\s*\(/g)) {
			const openParen = source.indexOf("(", match.index);
			const span = callArguments(source, openParen);
			expect(
				/\bdetail\s*:/.test(span) || /\broute\s*\(/.test(span),
				`${path}: ${source.slice(match.index, openParen + 40).replaceAll("\n", " ")} must register detail metadata`,
			).toBe(true);
		}
	}
	expect(scanned).toEqual(expect.arrayContaining(Object.keys(expectedMounts)));
});

function callArguments(source: string, openParen: number): string {
	let depth = 0;
	for (let index = openParen; index < source.length; index += 1) {
		if (source[index] === "(") depth += 1;
		if (source[index] === ")") {
			depth -= 1;
			if (depth === 0) return source.slice(openParen, index + 1);
		}
	}
	return source.slice(openParen);
}
