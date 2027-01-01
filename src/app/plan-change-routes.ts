import { z } from "zod";
import { requireIdempotencyKey } from "../billing/idempotency-key";
import type { BillingRepository } from "../db/repository";
import { changeStates } from "../db/repository/plan-changes";
import { type BillingMetrics, safelyIncrementBillingMetric } from "../observability/metrics";
import type { ProjectInstanceContext } from "../projects/context";
import type { ProviderRegistry } from "../providers/registry";
import { type ChangeCommand, changeReceipt } from "../providers/stripe/plan-changes";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { accountParamsSchema } from "./contracts/usage-api";
import { planCheckoutPermission as planChangePermission } from "./plan-checkout-routes";
import { planBody } from "./plan-routes";
import { stripeNotConfigured } from "./provider-services";
import { privateProject, rejectCallerProjectSelectorBody, requireActor } from "./request-context";
import type { BillingElysia } from "./types";

const planResult = z.object({
	id: z.uuid(),
	quoteId: z.uuid(),
	status: z.enum(["quoted", ...changeStates]),
	action: z.enum(["upgrade", "downgrade"]),
	sourcePlanKey: z.string(),
	sourceVersion: z.number(),
	planKey: z.string(),
	version: z.number(),
	quantities: z.record(z.string(), z.number()),
	currency: z.string(),
	prorationMinor: z.number(),
	dueNowMinor: z.number(),
	recurringMinor: z.number(),
	interval: z.string(),
	intervalCount: z.number(),
	effectiveMode: z.enum(["immediate", "period_end"]),
	effectiveAt: z.string(),
	renewalAt: z.string(),
	expiresAt: z.string(),
	allowanceEffect: z.literal("reset_plan_keep_purchases"),
	canResume: z.boolean(),
	canUndo: z.boolean(),
	url: z.string().nullable(),
});
const params = accountParamsSchema.extend({ changeId: z.uuid() });
const seatResult = planResult.extend({
	featureKey: z.string(),
	quantity: z.number(),
	previousQuantity: z.number(),
	assigned: z.number(),
	action: z.enum(["increase", "decrease"]),
	allowanceEffect: z.literal("preserve"),
});
const seatOption = z.object({
	planKey: z.string(),
	version: z.number(),
	featureKey: z.string(),
	quantity: z.number(),
	assigned: z.number(),
	minimumQuantity: z.number(),
	maximumQuantity: z.number().nullable(),
	currency: z.string(),
	unitAmountMinor: z.number(),
	interval: z.string(),
	intervalCount: z.number(),
	renewalAt: z.string(),
	blockedReason: z.string().nullable(),
});

export function registerPlanChangeRoutes(
	app: BillingElysia,
	repo: BillingRepository,
	registry: ProviderRegistry,
	metrics: BillingMetrics,
) {
	for (const seat of [false, true]) {
		const collection = seat ? "seat-changes" : "plan-changes";
		const result = seat ? seatResult : planResult;
		const base = `/v1/billing-accounts/:billingAccountId/${collection}`;
		const item = `${base}/:changeId`;
		const admin = `/v1/admin/catalog/${collection}`;
		const review = `/v1/admin/billing-accounts/:billingAccountId/${collection}/:changeId`;
		function detail(path: string, operationId: string, schema: z.ZodType = result) {
			return operationDetail({
				path,
				operationId: seat ? operationId.replace("PlanChange", "SeatChange") : operationId,
				tags: [path.includes("/admin/") ? "admin" : "customer"],
				description: path.startsWith(base)
					? "Trusted backend only. Supply X-Billing-Actor from the authenticated billing user. Confirming or undoing a change also requires Idempotency-Key."
					: undefined,
				responses: { 200: z.object({ success: z.literal(true), data: schema }) },
			});
		}
		if (seat)
			app.get(
				base,
				async ({ project, params, request }) => {
					requireActor(request.headers);
					return {
						success: true,
						data: await repo.planChanges
							.scope(privateProject(project))
							.seatOptions(params.billingAccountId),
					};
				},
				{
					params: accountParamsSchema,
					parse: "none",
					detail: detail(base, "listSeatOptions", z.array(seatOption)),
				},
			);
		const execute = async (p: ProjectInstanceContext, cmd: ChangeCommand) => {
			const stripe = await registry.service(
				p,
				"stripe",
				cmd.kind === "preview" || cmd.kind === "confirm" ? "new" : "recovery",
			);
			if (!stripe?.planChange) throw stripeNotConfigured();
			const data = await stripe.planChange({ ...cmd, seat });
			safelyIncrementBillingMetric(
				metrics,
				seat ? "billing_seat_changes_total" : "billing_plan_changes_total",
				{
					operation: cmd.kind,
					result: data.status,
				},
			);
			return { success: true, data };
		};
		app.get(
			admin,
			async ({ project }) => ({
				success: true,
				data: seat
					? await repo.planChanges.scope(privateProject(project)).seatPermissions()
					: await repo.planChanges.scope(privateProject(project)).permissions(),
			}),
			{
				parse: "none",
				detail: detail(
					admin,
					"listPlanChangePermissions",
					z.array(
						seat
							? planChangePermission.extend({ sourceOnly: z.boolean(), kind: z.literal("base") })
							: planChangePermission.extend({ sourceOnly: z.boolean() }),
					),
				),
			},
		);
		app.post(
			admin,
			async ({ project, body, request }) => ({
				success: true,
				data: seat
					? await repo.planChanges
							.scope(privateProject(project))
							.seatPermission(body, requireActor(request.headers))
					: await repo.planChanges
							.scope(privateProject(project))
							.permission(body, requireActor(request.headers)),
			}),
			{
				body: planChangePermission,
				parse: [LENIENT_JSON_PARSE],
				transform: rejectCallerProjectSelectorBody,
				detail: detail(admin, "setPlanChangePermission", planChangePermission),
			},
		);
		app.post(
			`${base}/preview`,
			({ project, request, params, body }) =>
				execute(privateProject(project), {
					kind: "preview",
					account: params.billingAccountId,
					actor: requireActor(request.headers),
					input: body,
				}),
			{
				params: accountParamsSchema,
				body: seat
					? z.strictObject({
							featureKey: z.string().trim().min(1).max(200),
							quantity: z.number().int().min(1).max(1_000_000),
						})
					: planBody.extend({ includePrivatePlans: z.boolean().optional() }),
				parse: [LENIENT_JSON_PARSE],
				transform: rejectCallerProjectSelectorBody,
				detail: detail(`${base}/preview`, "previewPlanChange"),
			},
		);
		app.post(
			base,
			({ project, request, params, body }) =>
				execute(privateProject(project), {
					kind: "confirm",
					account: params.billingAccountId,
					actor: requireActor(request.headers),
					id: body.quoteId,
					key: requireIdempotencyKey(request.headers.get("idempotency-key")),
				}),
			{
				params: accountParamsSchema,
				body: z.strictObject({ quoteId: z.uuid() }),
				parse: [LENIENT_JSON_PARSE],
				transform: rejectCallerProjectSelectorBody,
				detail: detail(base, "confirmPlanChange"),
			},
		);
		app.post(
			`${item}/undo`,
			({ project, request, params }) =>
				execute(privateProject(project), {
					kind: "undo",
					account: params.billingAccountId,
					actor: requireActor(request.headers),
					id: params.changeId,
					key: requireIdempotencyKey(request.headers.get("idempotency-key")),
				}),
			{ params, parse: "none", detail: detail(`${item}/undo`, "undoPlanChange") },
		);
		app.get(
			`${base}/current`,
			async ({ project, params, request }) => {
				const actor = requireActor(request.headers);
				const row = await repo.planChanges
					.scope(privateProject(project))
					.current(params.billingAccountId, seat);
				return { success: true, data: row ? changeReceipt(row, actor) : null };
			},
			{
				params: accountParamsSchema,
				parse: "none",
				detail: detail(`${base}/current`, "currentPlanChange", result.nullable()),
			},
		);
		app.get(
			item,
			async ({ project, params, request }) => {
				const actor = requireActor(request.headers);
				return {
					success: true,
					data: changeReceipt(
						await repo.planChanges
							.scope(privateProject(project))
							.get(params.changeId, params.billingAccountId, false, seat),
						actor,
					),
				};
			},
			{ params, parse: "none", detail: detail(item, "getPlanChange") },
		);
		for (const [path, kind, operation] of [
			[`${item}/resume`, "resume", "resumePlanChange"],

			[`${review}/reconcile`, "reconcile", "reconcilePlanChange"],
		] as const) {
			app.post(
				path,
				({ project, request, params }) =>
					execute(privateProject(project), {
						kind,
						id: params.changeId,
						account: params.billingAccountId,
						actor: requireActor(request.headers),
					}),
				{ params, parse: "none", detail: detail(path, operation) },
			);
		}
		app.get(
			review,
			async ({ project, params }) => {
				const row = await repo.planChanges
					.scope(privateProject(project))
					.get(params.changeId, params.billingAccountId, false, seat);
				return {
					success: true,
					data: {
						...changeReceipt(row),
						reason: row.reason,
						scheduleId: row.schedule_id,
						subscriptionId: row.terms.external,
						invoiceId: row.invoice_id,
					},
				};
			},
			{
				params,
				parse: "none",
				detail: detail(
					review,
					"inspectPlanChange",
					result.extend({
						reason: z.string().nullable(),
						scheduleId: z.string().nullable(),
						subscriptionId: z.string().nullable(),
						invoiceId: z.string().nullable(),
					}),
				),
			},
		);
	}
}
