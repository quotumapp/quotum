import { z } from "zod";
import { requireIdempotencyKey } from "../billing/idempotency-key";
import type { BillingRepository } from "../db/repository";
import { renewalStates } from "../db/repository/renewal-changes";
import { type BillingMetrics, safelyIncrementBillingMetric } from "../observability/metrics";
import type { ProjectInstanceContext } from "../projects/context";
import type { ProviderRegistry } from "../providers/registry";
import { type RenewalCommand, renewalReceipt } from "../providers/stripe/renewal-changes";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { accountParamsSchema } from "./contracts/usage-api";
import { planCheckoutPermission as renewalChangePermission } from "./plan-checkout-routes";

import { stripeNotConfigured } from "./provider-services";
import { privateProject, rejectCallerProjectSelectorBody, requireActor } from "./request-context";
import type { BillingElysia } from "./types";

const input = z.strictObject({ subscriptionId: z.uuid(), action: z.enum(["cancel", "resume"]) });
const offer = input.extend({
	planKey: z.string(),
	version: z.number(),
	kind: z.enum(["base", "addon"]),
	periodEnd: z.string().nullable(),
	blockedReason: z.string().nullable(),
	postpaidUsageSettlesAt: z.string().nullable(),
});
const result = offer.omit({ blockedReason: true }).extend({
	id: z.uuid(),
	quoteId: z.uuid(),
	status: z.enum(renewalStates),
	periodEnd: z.string(),
	accessEndsAt: z.string().nullable(),
	keepsGrantedAllocations: z.literal(true),
	expiresAt: z.string(),
});
const params = accountParamsSchema.extend({ changeId: z.uuid() });
const base = "/v1/billing-accounts/:billingAccountId/renewal-changes";
const item = `${base}/:changeId`;
const admin = "/v1/admin/catalog/renewal-changes";
const review = "/v1/admin/billing-accounts/:billingAccountId/renewal-changes/:changeId";
function detail(path: string, operationId: string, schema: z.ZodType = result) {
	return operationDetail({
		path,
		operationId,
		tags: [path.includes("/admin/") ? "admin" : "customer"],
		description: path.startsWith(base)
			? "Trusted backend only. Supply X-Billing-Actor from the authenticated billing user. Confirming a change also requires Idempotency-Key."
			: undefined,
		responses: { 200: z.object({ success: z.literal(true), data: schema }) },
	});
}
export function registerRenewalChangeRoutes(
	app: BillingElysia,
	repo: BillingRepository,
	registry: ProviderRegistry,
	metrics: BillingMetrics,
) {
	const execute = async (p: ProjectInstanceContext, cmd: RenewalCommand) => {
		const stripe = await registry.service(
			p,
			"stripe",
			cmd.kind === "preview" || cmd.kind === "confirm" ? "new" : "recovery",
		);
		if (!stripe?.renewalChange) throw stripeNotConfigured();
		const data = await stripe.renewalChange(cmd);
		safelyIncrementBillingMetric(metrics, "billing_renewal_changes_total", {
			operation: cmd.kind,
			result: data.status,
		});
		return { success: true, data };
	};
	app.get(
		admin,
		async ({ project }) => ({
			success: true,
			data: await repo.renewalChanges.scope(privateProject(project)).permissions(),
		}),
		{
			parse: "none",
			detail: detail(
				admin,
				"listRenewalChangePermissions",
				z.array(
					renewalChangePermission.extend({
						sourceOnly: z.boolean(),
						kind: z.enum(["base", "addon"]),
					}),
				),
			),
		},
	);
	app.post(
		admin,
		async ({ project, body, request }) => ({
			success: true,
			data: await repo.renewalChanges
				.scope(privateProject(project))
				.permission(body, requireActor(request.headers)),
		}),
		{
			body: renewalChangePermission,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: detail(admin, "setRenewalChangePermission", renewalChangePermission),
		},
	);
	app.get(
		base,
		async ({ project, params, request }) => {
			requireActor(request.headers);
			return {
				success: true,
				data: await repo.renewalChanges
					.scope(privateProject(project))
					.list(params.billingAccountId),
			};
		},
		{
			params: accountParamsSchema,
			parse: "none",
			detail: detail(base, "listRenewalOptions", z.array(offer)),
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
			body: input,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: detail(`${base}/preview`, "previewRenewalChange"),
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
			detail: detail(base, "confirmRenewalChange"),
		},
	);
	app.get(
		`${base}/current`,
		async ({ project, params, request }) => {
			requireActor(request.headers);
			const row = await repo.renewalChanges
				.scope(privateProject(project))
				.current(params.billingAccountId);
			return { success: true, data: row ? renewalReceipt(row) : null };
		},
		{
			params: accountParamsSchema,
			parse: "none",
			detail: detail(`${base}/current`, "currentRenewalChange", result.nullable()),
		},
	);
	app.get(
		item,
		async ({ project, params, request }) => {
			requireActor(request.headers);
			const row = await repo.renewalChanges
				.scope(privateProject(project))
				.get(params.changeId, params.billingAccountId);
			return { success: true, data: renewalReceipt(row) };
		},
		{ params, parse: "none", detail: detail(item, "getRenewalChange") },
	);
	app.get(
		review,
		async ({ project, params }) => {
			const row = await repo.renewalChanges
				.scope(privateProject(project))
				.get(params.changeId, params.billingAccountId);
			return {
				success: true,
				data: {
					...renewalReceipt(row),
					reason: row.reason,
					externalSubscriptionId: row.terms.external,
				},
			};
		},
		{
			params,
			parse: "none",
			detail: detail(
				review,
				"inspectRenewalChange",
				result.extend({ reason: z.string().nullable(), externalSubscriptionId: z.string() }),
			),
		},
	);
	app.post(
		`${review}/reconcile`,
		({ project, params, request }) =>
			execute(privateProject(project), {
				kind: "reconcile",
				account: params.billingAccountId,
				id: params.changeId,
				actor: requireActor(request.headers),
			}),
		{ params, parse: "none", detail: detail(`${review}/reconcile`, "reconcileRenewalChange") },
	);
}
