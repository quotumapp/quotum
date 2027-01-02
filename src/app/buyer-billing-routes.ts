import { z } from "zod";
import { requireIdempotencyKey } from "../billing/idempotency-key";
import { paymentSetupStatuses } from "../billing/payment-setup";
import { currencyCode } from "../billing/price-books";
import type { BillingRepository } from "../db/repository";
import { buyerActions } from "../db/repository/buyer-billing";
import type { ProjectInstanceContext } from "../projects/context";
import type { ProviderRegistry } from "../providers/registry";
import type { MethodCommand } from "../providers/stripe/buyer-payment-methods";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { accountParamsSchema } from "./contracts/usage-api";
import { stripeNotConfigured } from "./provider-services";
import { privateProject, rejectCallerProjectSelectorBody, requireActor } from "./request-context";
import type { BillingElysia } from "./types";

export const buyerPermissionBody = z.strictObject({
	action: z.enum(buyerActions),
	enabled: z.boolean(),
});
const admin = "/v1/admin/catalog/customer-billing";
const base = "/v1/billing-accounts/:billingAccountId/payment-methods";
const item = `${base}/:setupId`;
const params = accountParamsSchema.extend({ setupId: z.uuid() });
const masked = z.strictObject({
	brand: z.string(),
	last4: z.string(),
	expMonth: z.number().int(),
	expYear: z.number().int(),
});
const summary = z.strictObject({
	card: masked.nullable(),
	hasDefault: z.boolean(),
	overrides: z.array(z.strictObject({ subscriptionId: z.uuid(), planKey: z.string() })),
	overrideCount: z.number().int().nonnegative(),
});
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const previewBody = z.strictObject({ currency: currencyCode.toLowerCase() });
const result = z.strictObject({
	id: z.uuid(),
	status: z.enum(paymentSetupStatuses),
	expiresAt: z.string(),
	canResume: z.boolean(),
	url: z.string().nullable(),
	card: z
		.strictObject({
			brand: z.string().nullable(),
			last4: z.string().nullable(),
			expMonth: z.number().int().nullable(),
			expYear: z.number().int().nullable(),
		})
		.nullable(),
});
function detail(path: string, operationId: string, schema: z.ZodType) {
	return operationDetail({
		path,
		operationId,
		tags: [path === admin ? "admin" : "customer"],
		description:
			path === admin
				? "Invoice payments require invoice history and a configured invoice mirror. Set customer billing permissions for this project environment. All actions default to off."
				: "Trusted backend only. Authorize a billing manager and supply their stable X-Billing-Actor. Only confirmation (with Idempotency-Key) and resume return a Stripe setup URL. Saving a card updates the account default for future charges. Subscription overrides remain in place.",
		responses: { 200: z.object({ success: z.literal(true), data: schema }) },
	});
}

export function registerBuyerBillingRoutes(
	app: BillingElysia,
	repo: BillingRepository,
	registry: ProviderRegistry,
	mirror: readonly string[],
) {
	app.get(
		admin,
		async ({ project }) => ({
			success: true,
			data: await repo.buyerBilling
				.scope(privateProject(project))
				.permissions(mirror.includes(privateProject(project).projectInstanceId)),
		}),
		{
			parse: "none",
			detail: detail(
				admin,
				"listBuyerBillingPermissions",
				buyerPermissionBody.extend({ available: z.boolean().optional() }).array(),
			),
		},
	);
	app.post(
		admin,
		async ({ project, body, request }) => ({
			success: true,
			data: await repo.buyerBilling
				.scope(privateProject(project))
				.setPermission(
					body,
					requireActor(request.headers),
					mirror.includes(privateProject(project).projectInstanceId),
				),
		}),
		{
			parse: [LENIENT_JSON_PARSE],
			body: buyerPermissionBody,
			transform: rejectCallerProjectSelectorBody,
			detail: detail(
				admin,
				"setBuyerBillingPermission",
				buyerPermissionBody.extend({ available: z.boolean().optional() }).array(),
			),
		},
	);

	async function execute(p: ProjectInstanceContext, cmd: MethodCommand) {
		const stripe = await registry.service(
			p,
			"stripe",
			["summary", "preview", "confirm"].includes(cmd.kind) ? "new" : "recovery",
		);
		if (!stripe?.paymentMethods) throw stripeNotConfigured();
		return { success: true, data: await stripe.paymentMethods(cmd) };
	}
	function identity(request: Request, set: { headers: Record<string, unknown> }, account: string) {
		set.headers["cache-control"] = "no-store";
		return { account, actor: requireActor(request.headers) };
	}
	app.get(
		base,
		({ project, request, set, params }) =>
			execute(privateProject(project), {
				kind: "summary",
				...identity(request, set, params.billingAccountId),
			}),
		{
			parse: "none",
			params: accountParamsSchema,
			detail: detail(base, "getPaymentMethodSummary", summary),
		},
	);
	app.post(
		`${base}/preview`,
		({ project, request, set, params, body }) =>
			execute(privateProject(project), {
				kind: "preview",
				...identity(request, set, params.billingAccountId),
				...body,
			}),
		{
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			body: previewBody,
			params: accountParamsSchema,
			detail: detail(
				`${base}/preview`,
				"previewPaymentMethodUpdate",
				summary.extend({ currency: currencyCode, reviewFingerprint: fingerprint }),
			),
		},
	);
	app.post(
		base,
		({ project, request, set, params, body }) =>
			execute(privateProject(project), {
				kind: "confirm",
				...identity(request, set, params.billingAccountId),
				...body,
				key: requireIdempotencyKey(request.headers.get("idempotency-key")),
			}),
		{
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			body: previewBody.extend({ reviewFingerprint: fingerprint }),
			params: accountParamsSchema,
			detail: detail(base, "confirmPaymentMethodUpdate", result),
		},
	);
	app.get(
		`${base}/current`,
		({ project, request, set, params }) =>
			execute(privateProject(project), {
				kind: "current",
				...identity(request, set, params.billingAccountId),
			}),
		{
			parse: "none",
			params: accountParamsSchema,
			detail: detail(`${base}/current`, "currentPaymentMethodUpdate", result.nullable()),
		},
	);
	app.get(
		item,
		({ project, request, set, params }) =>
			execute(privateProject(project), {
				kind: "get",
				...identity(request, set, params.billingAccountId),
				id: params.setupId,
			}),
		{ parse: "none", params, detail: detail(item, "getPaymentMethodUpdate", result) },
	);
	app.post(
		`${item}/resume`,
		({ project, request, set, params }) =>
			execute(privateProject(project), {
				kind: "resume",
				...identity(request, set, params.billingAccountId),
				id: params.setupId,
			}),
		{
			parse: [LENIENT_JSON_PARSE],
			body: z.strictObject({}),
			transform: rejectCallerProjectSelectorBody,
			params,
			detail: detail(`${item}/resume`, "resumePaymentMethodUpdate", result),
		},
	);
}
