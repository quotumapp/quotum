import type { Elysia } from "elysia";
import { z } from "zod";
import { operationDetail } from "../../shared/http";
import type { MerchantAuth } from "../auth";
import { MerchantRoleSchema, MerchantScopeSchema } from "../schemas";
import { idempotencyKey, MERCHANT_JSON_PARSE, MerchantError } from "../security";
import type { MerchantStepUp } from "../step-up";
import type { MerchantStore } from "../store";
import { McpAuthorizations } from "./authorization";
import { changeDisclosureKinds } from "./change-disclosure";
import type { McpChanges } from "./changes";
import { McpPermissionSchema } from "./permissions";
import { preferencesInput, preferencesTarget, preferencesView } from "./preferences";

const queryBody = z.strictObject({ oauth_query: z.string().min(1).max(8192) });
const organizationScope = z.strictObject({ organizationSlug: z.string().min(1).max(100) });
const organizationChangeScope = z.strictObject({
	kind: z.literal("organization"),
	organizationSlug: z.string().min(1).max(100),
});
const changeScope = z.union([MerchantScopeSchema, organizationChangeScope]);
const selectionBody = queryBody.extend({ scope: organizationScope });
const scopeBody = z.strictObject({ scope: organizationScope });
const revokeBody = scopeBody.extend({ id: z.uuid() });
const success = (data: z.ZodType) => z.object({ success: z.literal(true), data });
const route = (operationId: string, path: string, body: z.ZodType, response: z.ZodType) => ({
	parse: [MERCHANT_JSON_PARSE],
	body,
	detail: operationDetail({
		operationId,
		tags: ["platform"],
		path,
		responses: { 200: success(response) },
	}),
});

export function registerMcpRoutes(
	app: Elysia,
	store: MerchantStore,
	auth: MerchantAuth,
	changes?: McpChanges,
	stepUp?: MerchantStepUp,
) {
	{
		const enabled = () => {
			if (!changes) throw new MerchantError("NOT_FOUND", "MCP changes are unavailable.", 404);
			return changes;
		};
		const base = "/api/platform/mcp/connections/preferences";
		app.post(
			base,
			async ({ request, body }) => ({
				success: true,
				data: await enabled().preferences.read(
					await store.authenticate(request),
					preferencesTarget.parse(body),
				),
			}),
			route("getMcpPreferences", base, preferencesTarget, preferencesView),
		);
		app.post(
			`${base}/challenge`,
			async ({ request, body }) => {
				if (!stepUp) throw new MerchantError("NOT_FOUND", "Confirmation unavailable.", 404);
				return {
					success: true,
					data: await enabled().preferences.challenge(
						await store.authenticate(request),
						preferencesInput.parse(body),
						idempotencyKey(request),
						stepUp,
					),
				};
			},
			route(
				"challengeMcpPreferences",
				`${base}/challenge`,
				preferencesInput,
				z.object({ id: z.uuid() }),
			),
		);
		app.post(
			`${base}/update`,
			async ({ request, body }) => ({
				success: true,
				data: await enabled().preferences.update(
					await store.authenticate(request),
					preferencesInput.parse(body),
					idempotencyKey(request),
					request.headers.get("x-quotum-step-up-grant"),
				),
			}),
			route(
				"updateMcpPreferences",
				`${base}/update`,
				preferencesInput,
				z.object({ revision: z.uuid() }),
			),
		);
		const params = z.object({ id: z.uuid() });
		const view = z.object({
			id: z.uuid(),
			action: z.string(),
			parameters: z.array(z.string()),
			reason: z.string(),
			requestHash: z.string(),
			scope: changeScope,
			status: z.string(),
			before: z.unknown(),
			after: z.unknown(),
			// What the app asked for, as the action's request body: `after` is the preview for an action
			// that has one, which says what it would do and not what it was asked to do.
			body: z.unknown().optional(),
			result: z.unknown(),
			expiresAt: z.string(),
			createdAt: z.string(),
			approvalUrl: z.string(),
			stepUp: z.object({ action: z.string(), target: z.string() }).nullable(),
			directEligible: z.boolean(),
			pickupRequired: z.boolean().optional(),
		});
		const disclosure = z.object({
			kind: z.enum(changeDisclosureKinds),
			value: z.string(),
		});
		app.get(
			"/api/platform/mcp/changes/:id",
			async ({ request, params }) => ({
				success: true,
				data: await enabled().browserGet(await store.authenticate(request), params.id),
			}),
			{
				params,
				detail: operationDetail({
					operationId: "getMcpBillingChange",
					tags: ["platform"],
					path: "/api/platform/mcp/changes/:id",
					responses: { 200: success(view) },
				}),
			},
		);
		for (const decision of ["approve", "reject", "pickup"] as const) {
			const path = `/api/platform/mcp/changes/:id/${decision}`;
			const body = z.object({ requestHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
			const response =
				decision !== "reject" ? view.extend({ disclosure: disclosure.optional() }) : view;
			app.post(
				path,
				async ({ request, params, body: raw }) => {
					const identity = await store.authenticate(request);
					const input = body.parse(raw);
					return {
						success: true,
						data: await enabled().decide(
							identity,
							params.id,
							decision === "approve",
							request.headers.get("x-quotum-step-up-grant"),
							input.requestHash,
							decision === "pickup",
						),
					};
				},
				{
					...route(
						decision === "pickup"
							? "pickupMcpChange"
							: decision === "approve"
								? "approveMcpBillingChange"
								: "rejectMcpBillingChange",
						path,
						body,
						response,
					),
					params,
				},
			);
		}
	}

	const grants = new McpAuthorizations(store);
	const proof = async (request: Request) => {
		if (!store.config.mcp) throw new MerchantError("NOT_FOUND", "Remote MCP is not enabled.", 404);
		const session = await auth.api.getSession({ headers: request.headers });
		if (!session)
			throw new MerchantError(
				"AUTHENTICATION_INCOMPLETE",
				"Sign in again to authorize access.",
				401,
			);
		return session.session.id;
	};
	app.post(
		"/api/platform/oauth/context",
		async ({ request, body }) => {
			const input = queryBody.parse(body);
			return { success: true, data: await grants.context(await proof(request), input.oauth_query) };
		},
		route(
			"getMcpAuthorizationContext",
			"/api/platform/oauth/context",
			queryBody,
			z.object({
				principal: z.object({ id: z.uuid(), name: z.string(), email: z.string() }),
				client: z.object({ id: z.string(), name: z.string() }),
				scopes: z.array(z.string()),
				organizations: z.array(
					z.object({
						scope: organizationScope,
						organizationName: z.string(),
						role: MerchantRoleSchema,
						availablePermissions: z.array(McpPermissionSchema),
						canPropose: z.boolean(),
					}),
				),
				selection: organizationScope.nullable(),
			}),
		),
	);
	app.post(
		"/api/platform/oauth/selection",
		async ({ request, body }) => {
			const input = selectionBody.parse(body);
			return {
				success: true,
				data: await grants.select(await proof(request), input.oauth_query, input.scope),
			};
		},
		route(
			"selectMcpOrganization",
			"/api/platform/oauth/selection",
			selectionBody,
			z.object({ organizationId: z.uuid() }),
		),
	);
	app.post(
		"/api/platform/mcp/connections/list",
		async ({ request, body }) => {
			const identity = await store.authenticate(request);
			return {
				success: true,
				data: await grants.list(identity.principalId, scopeBody.parse(body).scope),
			};
		},
		route(
			"listMcpConnections",
			"/api/platform/mcp/connections/list",
			scopeBody,
			z.object({
				mcpUrl: z.string().nullable(),
				availableScopes: z.array(z.string()),
				connections: z.array(
					z.object({
						id: z.uuid(),
						clientId: z.string(),
						clientName: z.string(),
						role: MerchantRoleSchema,
						scopes: z.array(z.string()),
						grantedPermissions: z.array(McpPermissionSchema),
						effectivePermissions: z.array(McpPermissionSchema),
						sandboxExecution: z.boolean(),
						legacyWrite: z.boolean(),
						createdAt: z.string(),
						expiresAt: z.string(),
					}),
				),
			}),
		),
	);
	app.post(
		"/api/platform/mcp/connections/revoke",
		async ({ request, body }) => {
			const identity = await store.authenticate(request);
			const input = revokeBody.parse(body);
			const access = await grants.authorizeOrganization(identity.principalId, input.scope);
			// A replay only ever affects this immutable grant, including after reconnecting.
			return {
				success: true,
				data: await grants.revoke(input.id, identity.principalId, "user", access.organizationId),
			};
		},
		route(
			"revokeMcpConnection",
			"/api/platform/mcp/connections/revoke",
			revokeBody,
			z.object({ revoked: z.boolean() }),
		),
	);
}
