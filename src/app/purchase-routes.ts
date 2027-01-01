import { z } from "zod";
import { requireIdempotencyKey } from "../billing/idempotency-key";
import type { BillingRepository } from "../db/repository";
import { checkoutStates } from "../db/repository/plan-checkouts";
import { type BillingMetrics, safelyIncrementBillingMetric } from "../observability/metrics";
import type { ProjectInstanceContext } from "../projects/context";
import type { ProviderRegistry } from "../providers/registry";
import { type CheckoutCommand, receipt } from "../providers/stripe/plan-checkouts";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { accountParamsSchema, publicIdSchema } from "./contracts/usage-api";
import { planQuery } from "./plan-routes";
import { stripeNotConfigured } from "./provider-services";
import { privateProject, rejectCallerProjectSelectorBody, requireActor } from "./request-context";
import type { BillingElysia } from "./types";

const selection = z.strictObject({
	kind: z.enum(["addon", "credit_pack"]),
	key: publicIdSchema,
	version: z.number().int().positive(),
});
export const purchasePermission = selection.extend({ enabled: z.boolean() });
const offer = selection.extend({
	name: z.string(),
	currency: z.string(),
	unitAmountMinor: z.number().int().positive(),
	interval: z.string().nullable(),
	intervalCount: z.number().int().positive().nullable(),
	credits: z
		.strictObject({
			featureKey: z.string(),
			quantity: z.string(),
			expiresAfterSeconds: z.number().int().positive().nullable(),
			expiryInterval: z.string().nullable(),
			expiryIntervalCount: z.number().int().positive(),
		})
		.nullable(),
});
const result = z.object({
	id: z.uuid(),
	status: z.enum(checkoutStates),
	expiresAt: z.string(),
	offer,
	canResume: z.boolean(),
	url: z.string().nullable(),
});
function purchaseReceipt(value: ReturnType<typeof receipt>) {
	const { id, status, expiresAt, offer, canResume, url } = value;
	if (!offer) throw new Error("Expected a purchase receipt");
	return { id, status, expiresAt, offer, canResume, url };
}
const params = accountParamsSchema.extend({ purchaseId: z.uuid() });
const base = "/v1/billing-accounts/:billingAccountId/purchases";
const item = `${base}/:purchaseId`;
const admin = "/v1/admin/catalog/purchases";
const review = "/v1/admin/billing-accounts/:billingAccountId/purchases/:purchaseId";
function detail(path: string, operationId: string, schema: z.ZodType = result) {
	return operationDetail({
		path,
		operationId,
		tags: [path.includes("/admin/") ? "admin" : "customer"],
		description: path.startsWith(base)
			? "Trusted backend only. Supply X-Billing-Actor from the authenticated billing user. Confirming a purchase also requires Idempotency-Key."
			: undefined,
		responses: { 200: z.object({ success: z.literal(true), data: schema }) },
	});
}
export function registerPurchaseRoutes(
	app: BillingElysia,
	repo: BillingRepository,
	registry: ProviderRegistry,
	metrics: BillingMetrics,
) {
	const execute = async (p: ProjectInstanceContext, cmd: CheckoutCommand) => {
		const stripe = await registry.service(
			p,
			"stripe",
			cmd.kind === "purchase" ? "new" : "recovery",
		);
		if (!stripe?.planCheckout) throw stripeNotConfigured();
		const data = purchaseReceipt(await stripe.planCheckout(cmd));
		safelyIncrementBillingMetric(metrics, "billing_purchases_total", {
			operation: cmd.kind,
			result: data.status,
		});
		return { success: true, data };
	};
	app.get(
		admin,
		async ({ project }) => ({
			success: true,
			data: await repo.planCheckouts.scope(privateProject(project)).purchasePermissions(),
		}),
		{
			parse: "none",
			detail: detail(admin, "listPurchasePermissions", z.array(purchasePermission)),
		},
	);
	app.post(
		admin,
		async ({ project, body, request }) => ({
			success: true,
			data: await repo.planCheckouts
				.scope(privateProject(project))
				.setPurchasePermission(body, requireActor(request.headers)),
		}),
		{
			body: purchasePermission,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: detail(admin, "setPurchasePermission", purchasePermission),
		},
	);

	const settings = async (p: ProjectInstanceContext) => {
		const stripe = await registry.service(p, "stripe", "new");
		if (!stripe?.purchaseConfig) throw stripeNotConfigured();
		return stripe.purchaseConfig();
	};
	app.get(
		base,
		async ({ project, params, query, request }) => {
			requireActor(request.headers);
			const p = privateProject(project),
				config = await settings(p);
			return {
				success: true,
				data: await repo.planCheckouts
					.scope(p)
					.purchaseOffers(params.billingAccountId, config.identity, query.currency),
			};
		},
		{
			params: accountParamsSchema,
			query: planQuery,
			parse: "none",
			detail: detail(base, "listPurchaseOptions", z.array(offer)),
		},
	);
	app.post(
		`${base}/preview`,
		async ({ project, params, body, request }) => {
			const p = privateProject(project),
				actor = requireActor(request.headers);
			return {
				success: true,
				data: await repo.planCheckouts
					.scope(p)
					.previewPurchase(params.billingAccountId, actor, body, await settings(p)),
			};
		},
		{
			params: accountParamsSchema,
			body: selection.extend(planQuery.shape),
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: detail(
				`${base}/preview`,
				"previewPurchase",
				z.object({ quoteId: z.uuid(), expiresAt: z.string(), offer, automaticTax: z.boolean() }),
			),
		},
	);
	app.post(
		base,
		({ project, request, params, body }) =>
			execute(privateProject(project), {
				kind: "purchase",
				account: params.billingAccountId,
				actor: requireActor(request.headers),
				key: requireIdempotencyKey(request.headers.get("idempotency-key")),
				id: body.quoteId.toLowerCase(),
			}),
		{
			params: accountParamsSchema,
			body: z.strictObject({ quoteId: z.uuid() }),
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: detail(base, "confirmPurchase"),
		},
	);
	app.get(
		`${base}/current`,
		async ({ project, params, request }) => {
			const actor = requireActor(request.headers);
			const row = await repo.planCheckouts
				.scope(privateProject(project))
				.current(params.billingAccountId, true);
			return { success: true, data: row ? purchaseReceipt(receipt(row, actor)) : null };
		},
		{
			params: accountParamsSchema,
			parse: "none",
			detail: detail(`${base}/current`, "currentPurchase", result.nullable()),
		},
	);
	app.get(
		item,
		async ({ project, params, request }) => {
			const actor = requireActor(request.headers);
			return {
				success: true,
				data: purchaseReceipt(
					receipt(
						await repo.planCheckouts
							.scope(privateProject(project))
							.get(params.purchaseId, params.billingAccountId, true),
						actor,
					),
				),
			};
		},
		{ params, parse: "none", detail: detail(item, "getPurchase") },
	);
	for (const [path, kind, operation] of [
		[`${item}/resume`, "resume", "resumePurchase"],
		[`${item}/expire`, "expire", "expirePurchase"],
		[`${review}/reconcile`, "reconcile", "reconcilePurchase"],
	] as const) {
		app.post(
			path,
			({ project, request, params }) =>
				execute(privateProject(project), {
					kind,
					id: params.purchaseId,
					purchase: true,
					account: params.billingAccountId,
					actor: requireActor(request.headers),
				}),
			{ params, parse: "none", detail: detail(path, operation) },
		);
	}
	app.get(
		review,
		async ({ project, params }) => {
			const row = await repo.planCheckouts
				.scope(privateProject(project))
				.get(params.purchaseId, params.billingAccountId, true);
			return {
				success: true,
				data: {
					...purchaseReceipt(receipt(row)),
					paymentIntentId: row.payment_intent_id,
					reason: row.reason,
					sessionId: row.session_id,
					subscriptionId: row.subscription_id,
					invoiceId: row.invoice_id,
				},
			};
		},
		{
			params,
			parse: "none",
			detail: detail(
				review,
				"inspectPurchase",
				result.extend({
					reason: z.string().nullable(),
					paymentIntentId: z.string().nullable(),
					sessionId: z.string().nullable(),
					subscriptionId: z.string().nullable(),
					invoiceId: z.string().nullable(),
				}),
			),
		},
	);
}
