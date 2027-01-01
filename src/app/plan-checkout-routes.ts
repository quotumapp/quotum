import { z } from "zod";
import { requireIdempotencyKey } from "../billing/idempotency-key";
import type { BillingRepository } from "../db/repository";
import { checkoutStates } from "../db/repository/plan-checkouts";
import type { ProjectInstanceContext } from "../projects/context";
import type { ProviderRegistry } from "../providers/registry";
import { type CheckoutCommand, receipt } from "../providers/stripe/plan-checkouts";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { accountParamsSchema, publicIdSchema } from "./contracts/usage-api";
import { planBody } from "./plan-routes";
import { stripeNotConfigured } from "./provider-services";
import { privateProject, rejectCallerProjectSelectorBody, requireActor } from "./request-context";
import type { BillingElysia } from "./types";

const result = z.object({
	id: z.string(),
	status: z.enum(checkoutStates),
	expiresAt: z.string(),
	planKey: z.string(),
	version: z.number(),
	canResume: z.boolean(),
	url: z.string().nullable(),
});
export const planCheckoutPermission = z.strictObject({
	planKey: publicIdSchema,
	version: z.number().int().positive(),
	enabled: z.boolean(),
});
const empty = z.strictObject({});
const params = accountParamsSchema.extend({ checkoutId: z.uuid() });
const base = "/v1/billing-accounts/:billingAccountId/plan-checkouts";
const item = `${base}/:checkoutId`;
const admin = "/v1/admin/catalog/self-service";
const review = "/v1/admin/billing-accounts/:billingAccountId/plan-checkouts/:checkoutId";
function detail(path: string, operationId: string, schema: z.ZodType = result) {
	return operationDetail({
		path,
		operationId,
		tags: [path.includes("/admin/") ? "admin" : "customer"],
		description: path.startsWith(base)
			? "Trusted backend only. Supply X-Billing-Actor from the authenticated billing user. Starting checkout also requires Idempotency-Key."
			: undefined,
		responses: { 200: z.object({ success: z.literal(true), data: schema }) },
	});
}
export function registerPlanCheckoutRoutes(
	app: BillingElysia,
	repo: BillingRepository,
	registry: ProviderRegistry,
) {
	const execute = async (p: ProjectInstanceContext, cmd: CheckoutCommand) => {
		const stripe = await registry.service(p, "stripe", cmd.kind === "start" ? "new" : "recovery");
		if (!stripe?.planCheckout) throw stripeNotConfigured();
		return { success: true, data: await stripe.planCheckout(cmd) };
	};
	app.get(
		admin,
		async ({ project }) => ({
			success: true,
			data: await repo.planCheckouts.scope(privateProject(project)).permissions(),
		}),
		{
			query: empty,
			parse: "none",
			detail: detail(admin, "listPlanCheckoutPermissions", z.array(planCheckoutPermission)),
		},
	);
	app.post(
		admin,
		async ({ project, body, request }) => ({
			success: true,
			data: await repo.planCheckouts
				.scope(privateProject(project))
				.permission(body, requireActor(request.headers)),
		}),
		{
			query: empty,
			body: planCheckoutPermission,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: detail(admin, "setPlanCheckoutPermission", planCheckoutPermission),
		},
	);
	app.post(
		base,
		({ project, request, params, body }) =>
			execute(privateProject(project), {
				kind: "start",
				account: params.billingAccountId,
				actor: requireActor(request.headers),
				key: requireIdempotencyKey(request.headers.get("idempotency-key")),
				input: body,
			}),
		{
			params: accountParamsSchema,
			query: empty,
			body: planBody.extend({
				includePrivatePlans: z.boolean().optional(),
				reviewFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
			}),
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: detail(base, "startPlanCheckout"),
		},
	);
	app.get(
		`${base}/current`,
		async ({ project, params, request }) => {
			const actor = requireActor(request.headers);
			const row = await repo.planCheckouts
				.scope(privateProject(project))
				.current(params.billingAccountId);
			return { success: true, data: row ? receipt(row, actor) : null };
		},
		{
			params: accountParamsSchema,
			query: empty,
			parse: "none",
			detail: detail(`${base}/current`, "currentPlanCheckout", result.nullable()),
		},
	);
	app.get(
		item,
		async ({ project, params, request }) => {
			const actor = requireActor(request.headers);
			return {
				success: true,
				data: receipt(
					await repo.planCheckouts
						.scope(privateProject(project))
						.get(params.checkoutId, params.billingAccountId),
					actor,
				),
			};
		},
		{ params, query: empty, parse: "none", detail: detail(item, "getPlanCheckout") },
	);
	for (const [path, kind, operation] of [
		[`${item}/resume`, "resume", "resumePlanCheckout"],
		[`${item}/expire`, "expire", "expirePlanCheckout"],
		[`${review}/reconcile`, "reconcile", "reconcilePlanCheckout"],
		[`${review}/dismiss`, "dismiss", "dismissPlanCheckout"],
	] as const) {
		app.post(
			path,
			({ project, request, params }) =>
				execute(privateProject(project), {
					kind,
					id: params.checkoutId,
					account: params.billingAccountId,
					actor: requireActor(request.headers),
				}),
			{ params, query: empty, parse: "none", detail: detail(path, operation) },
		);
	}
	app.get(
		review,
		async ({ project, params }) => {
			const row = await repo.planCheckouts
				.scope(privateProject(project))
				.get(params.checkoutId, params.billingAccountId);
			return {
				success: true,
				data: {
					...receipt(row),
					reason: row.reason,
					sessionId: row.session_id,
					subscriptionId: row.subscription_id,
					invoiceId: row.invoice_id,
				},
			};
		},
		{
			params,
			query: empty,
			parse: "none",
			detail: detail(
				review,
				"inspectPlanCheckout",
				result.extend({
					reason: z.string().nullable(),
					sessionId: z.string().nullable(),
					subscriptionId: z.string().nullable(),
					invoiceId: z.string().nullable(),
				}),
			),
		},
	);
}
