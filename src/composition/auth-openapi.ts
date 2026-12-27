import { betterAuth } from "better-auth";
import { openAPI } from "better-auth/plugins";
import type { OpenAPIObject, SchemaObject } from "openapi3-ts/oas31";
import { z } from "zod";
import { MERCHANT_AUTH_POST_PATHS, resetPasswordBodySchema, userNameSchema } from "../platform/app";
import { createMerchantAuth } from "../platform/auth";
import { createMcpAuthProvider } from "../platform/mcp/auth-provider";
import { MCP_PERMISSIONS } from "../platform/mcp/permissions";
import { MerchantStore } from "../platform/store";
import { MERCHANT_IDEMPOTENCY_KEY_SCHEMA } from "./openapi-shared";

/** Export-only configuration: real auth options/plugins, no persistence or external effects. */
export async function generateAuthOpenApi(): Promise<OpenAPIObject> {
	const unavailable = async (): Promise<never> => {
		throw new Error("OpenAPI export must not access persistence or send email");
	};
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
	const store = new MerchantStore(sql, {
		mcp: { origin: "https://api.quotum.invalid" },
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
	const configured = createMerchantAuth(store, { send: unavailable }, undefined);
	const exporter = betterAuth({
		...configured.options,
		// CIMD registers into its provider instance during initialization; never reuse that instance.
		plugins: [
			...(configured.options.plugins ?? []).filter(
				(p) => !["oauth-provider", "cimd", "jwt"].includes(p.id),
			),
			...createMcpAuthProvider(store).plugins,
			openAPI({ disableDefaultReference: true }),
		],
	});
	const generated = await exporter.api.generateOpenAPISchema();
	// Better Auth and Hono expose different OpenAPI interface packages for the same JSON document.
	const doc: OpenAPIObject = JSON.parse(JSON.stringify(generated));
	const paths: OpenAPIObject["paths"] = {};
	const continuation: SchemaObject = {
		type: "object",
		required: ["url", "redirect"],
		properties: { url: { type: "string" }, redirect: { const: true } },
	};
	const oauthError: SchemaObject = {
		type: "object",
		required: ["error"],
		properties: { error: { type: "string" }, error_description: { type: "string" } },
	};
	for (const [path, item] of Object.entries(doc.paths ?? {})) {
		const suffix = path.replace(/^\/api\/auth/, "");
		if (!item) continue;
		if (suffix === "/oauth2/authorize" && item.get) {
			paths[`/api/auth${suffix}`] = {
				get: {
					...item.get,
					operationId: "authOauth2Authorize",
					tags: ["authentication"],
					security: [{ serviceToken: [] }],
					responses: {
						200: {
							description: "Browser authorization continuation",
							content: { "application/json": { schema: continuation } },
						},
						302: {
							description: "Browser redirect",
							headers: { Location: { schema: { type: "string" } } },
						},
						default: { description: "Invalid authorization request" },
					},
				},
			};
		}
		if (MERCHANT_AUTH_POST_PATHS.has(suffix) && item.post) {
			const operation = item.post;
			operation.operationId =
				"auth" +
				suffix
					.split(/[^A-Za-z0-9]+/)
					.filter(Boolean)
					.map((x) => x[0]?.toUpperCase() + x.slice(1))
					.join("");
			operation.tags = ["authentication"];
			if (suffix === "/reset-password")
				operation.requestBody = {
					required: true,
					content: {
						"application/json": {
							schema: JSON.parse(JSON.stringify(z.toJSONSchema(resetPasswordBodySchema))),
						},
					},
				};
			if (suffix === "/sign-up/email") {
				const body = operation.requestBody;
				const schema =
					body && "content" in body ? body.content["application/json"]?.schema : undefined;
				if (schema && "properties" in schema && schema.properties?.name) {
					const { $schema: _, ...bounds } = JSON.parse(
						JSON.stringify(z.toJSONSchema(userNameSchema)),
					);
					schema.properties.name = { ...schema.properties.name, ...bounds };
				}
			}
			operation.security = [{ serviceToken: [] }];
			operation.parameters = [
				{ in: "header", name: "Origin", required: true, schema: { type: "string" } },
				...(operation.parameters ?? []),
				{ in: "header", name: "X-CSRF-Token", required: true, schema: { type: "string" } },
				{
					in: "header",
					name: "Idempotency-Key",
					required: true,
					schema: MERCHANT_IDEMPOTENCY_KEY_SCHEMA,
				},
			];
			// Quotum deliberately returns a non-enumerating acknowledgement for these endpoints.
			if (
				["/sign-up/email", "/request-password-reset", "/send-verification-email"].includes(suffix)
			)
				operation.responses = {
					...operation.responses,
					200: {
						description: "Non-enumerating acknowledgement",
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["status"],
									properties: { status: { const: true } },
								},
							},
						},
					},
				};

			if (suffix === "/sign-in/email") {
				// The configured two-factor plugin intercepts successful password sign-in.
				operation.responses = {
					...operation.responses,
					200: {
						description:
							"Continue with an authenticator code or a recovery code, or with the emailed code that starts setting up an authenticator",
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["twoFactorRedirect"],
									properties: {
										twoFactorRedirect: { const: true },
										twoFactorMethods: {
											type: "array",
											items: { enum: ["totp", "backup_code", "email_enrolment"] },
										},
									},
								},
							},
						},
					},
				};
			}
			if (
				[
					"/sign-in/email",
					"/sign-in/social",
					"/two-factor/verify-otp",
					"/two-factor/verify-totp",
					"/two-factor/verify-backup-code",
				].includes(suffix)
			) {
				const body = operation.requestBody;
				if (body && "content" in body) {
					const schema = body.content["application/json"]?.schema;
					if (schema && !("$ref" in schema))
						schema.properties = {
							...schema.properties,
							oauth_query: {
								type: "string",
								maxLength: 8192,
								description: "Signed OAuth authorization continuation",
							},
						};
				}
			}
			if (suffix === "/oauth2/consent") {
				const body = operation.requestBody;
				if (body && "content" in body) {
					const schema = body.content["application/json"]?.schema;
					if (schema && !("$ref" in schema) && "properties" in schema) {
						schema.properties = {
							...schema.properties,
							permissions: {
								type: "array",
								items: { type: "string", enum: [...MCP_PERMISSIONS] },
								uniqueItems: true,
								description: "Explicitly selected organization permissions.",
							},
							autoExecution: {
								type: "boolean",
								description:
									"Allow the connection owner to configure Auto actions. All start on Ask.",
							},
							sandboxExecution: {
								type: "boolean",
								description: "Explicit consent to direct sandbox execution.",
							},
						};
					}
				}
			}
			if (
				[
					"/two-factor/verify-otp",
					"/two-factor/verify-totp",
					"/two-factor/verify-backup-code",
					"/oauth2/continue",
					"/oauth2/consent",
				].includes(suffix)
			) {
				const response = operation.responses?.[200];
				if (response && "content" in response) {
					const media = response.content?.["application/json"];
					if (media)
						media.schema = media.schema ? { anyOf: [media.schema, continuation] } : continuation;
				}
			}
			for (const status of [400, 401, 403, 404, 409, 410, 413, 415, 422, 429, 500, 503]) {
				const previous = operation.responses?.[status];
				const content =
					previous && "content" in previous
						? previous.content?.["application/json"]?.schema
						: undefined;
				operation.responses = {
					...operation.responses,
					[status]: {
						description: "Authentication or Quotum boundary error",
						content: {
							"application/json": {
								schema: content
									? { anyOf: [content, oauthError, { $ref: "#/components/schemas/QuotumError" }] }
									: { anyOf: [oauthError, { $ref: "#/components/schemas/QuotumError" }] },
							},
						},
					},
				};
			}
			paths[`/api/auth${suffix}`] = { post: operation };
		}
	}
	// The library documents each second-factor verification differently, but all three answer with
	// the same body: the person, and a session token that Quotum removes.
	const verified = paths["/api/auth/two-factor/verify-otp"]?.post?.responses?.[200];
	for (const sibling of [
		"/api/auth/two-factor/verify-totp",
		"/api/auth/two-factor/verify-backup-code",
	]) {
		const operation = paths[sibling]?.post;
		if (operation && verified) operation.responses = { ...operation.responses, 200: verified };
	}
	paths["/api/auth/callback/google"] = {
		get: {
			operationId: "authCallbackGoogle",
			tags: ["authentication"],
			security: [{ serviceToken: [] }],
			parameters: [
				{ in: "query", name: "code", schema: { type: "string" } },
				{ in: "query", name: "state", schema: { type: "string" } },
				{ in: "query", name: "error", schema: { type: "string" } },
			],
			responses: {
				302: {
					description: "OAuth completion redirect",
					headers: { Location: { schema: { type: "string" } } },
				},
				default: { description: "OAuth failure" },
			},
		},
	};
	// The app recursively removes these fields from auth JSON. Reflect that boundary in every schema.
	const privateFields = new Set([
		"token",
		"accessToken",
		"refreshToken",
		"idToken",
		"password",
		"secret",
		"backupCodes",
	]);
	function redact(value: unknown): void {
		if (!value || typeof value !== "object") return;
		if (Array.isArray(value)) {
			for (const item of value) redact(item);
			return;
		}
		const node = value as Record<string, unknown>;
		if (node.properties && typeof node.properties === "object")
			for (const field of privateFields) delete (node.properties as Record<string, unknown>)[field];
		if (Array.isArray(node.required))
			node.required = node.required.filter((x) => typeof x !== "string" || !privateFields.has(x));
		for (const child of Object.values(node)) redact(child);
	}
	// Do not redact request schemas: passwords and verification tokens remain valid inputs.
	for (const item of Object.values(paths)) if (item?.post) redact(item.post.responses);
	// Better Auth's shared User/Session response components may contain credential fields.
	redact(doc.components?.schemas);

	// Better Auth emits some OpenAPI 3.0 nullable fields. Normalize them to 3.1 JSON Schema.
	function normalize(value: unknown): void {
		if (!value || typeof value !== "object") return;
		if (Array.isArray(value)) {
			for (const item of value) normalize(item);
			return;
		}
		const node = value as Record<string, unknown>;
		if (node.nullable === true) {
			delete node.nullable;
			if (typeof node.type === "string") node.type = [node.type, "null"];
		}
		for (const child of Object.values(node)) normalize(child);
	}
	normalize(paths);
	normalize(doc.components);
	// Provider model schemas describe private persistence. Publish only referenced HTTP types.
	const referenced = new Set<string>();
	function collectReferences(value: unknown): void {
		if (!value || typeof value !== "object") return;
		const reference = (value as { $ref?: unknown }).$ref;
		if (typeof reference === "string" && reference.startsWith("#/components/schemas/")) {
			const name = reference.slice("#/components/schemas/".length);
			if (!referenced.has(name)) {
				referenced.add(name);
				collectReferences(doc.components?.schemas?.[name]);
			}
		}
		for (const child of Object.values(value)) collectReferences(child);
	}
	collectReferences(paths);
	if (doc.components?.schemas)
		doc.components.schemas = Object.fromEntries(
			Object.entries(doc.components.schemas).filter(([name]) => referenced.has(name)),
		);
	return { ...doc, paths };
}
