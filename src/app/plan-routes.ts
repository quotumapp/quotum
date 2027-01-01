import { z } from "zod";
import { describePlan, displayQuote, quoteRequest } from "../billing/customer-plans";
import { BillingError } from "../billing/errors";
import { currencyCode } from "../billing/price-books";
import type { BillingRepository } from "../db/repository";
import type { ProjectInstanceContext } from "../projects/context";
import type { ProviderRegistry } from "../providers/registry";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { accountParamsSchema, publicIdSchema } from "./contracts/usage-api";
import { stripeNotConfigured } from "./provider-services";
import { privateProject, rejectCallerProjectSelectorBody } from "./request-context";
import type { BillingElysia } from "./types";

export const planQuery = z.strictObject({ currency: currencyCode.optional() });
export const planBody = planQuery.extend({
	planKey: publicIdSchema,
	version: z.number().int().positive(),
	quantities: z.record(publicIdSchema, z.number().int().positive().max(2147483647)).optional(),
});
const minor = z.number().int().nullable();
const action = z.enum(["none", "activate", "upgrade", "downgrade"]);
const timing = z.enum(["immediate", "period_end"]).nullable();
const plan = z.object({
	planKey: z.string(),
	name: z.string(),
	version: z.number(),
	current: z.boolean(),
	scheduledAt: z.string().nullable(),
	action,
	reason: z
		.enum([
			"multiple_subscriptions",
			"meter_limit_conflict",
			"externally_managed",
			"pending_change",
			"schedule_managed",
			"subscription_unavailable",
			"provider_unavailable",
			"currency_unavailable",
			"price_unavailable",
			"period_missing",
		])
		.nullable(),
	effectiveMode: timing,
	trialAvailable: z.boolean(),
	checkoutEligible: z.boolean(),
	changeEligible: z.boolean(),
	changeBlockedReason: z.string().nullable(),
	changeQuantities: z.record(z.string(), z.number()),
	trialEndBehavior: z.enum(["pause", "cancel"]),
	trialDays: z.number().nullable(),
	trialRequiresPaymentMethod: z.boolean(),
	currency: z.string().nullable(),
	metered: z.boolean(),
	prices: z.array(
		z.object({
			kind: z.enum(["base", "licensed"]),
			featureKey: z.string().nullable(),
			minimumQuantity: z.number(),
			maximumQuantity: z.number().nullable(),
			unitAmountMinor: minor,
			pricingModel: z.enum(["flat", "graduated", "volume"]),
			interval: z.string(),
			intervalCount: z.number(),
		}),
	),
});
export const plansResponse = z.object({
	success: z.literal(true),
	data: z.object({
		plans: z.array(plan),
		externallyManaged: z.boolean(),
	}),
});
export const planPreviewResponse = z.object({
	success: z.literal(true),
	data: z.object({
		planKey: z.string(),
		version: z.number(),
		action,
		currency: z.string(),
		trialDays: z.number().nullable(),
		checkoutEligible: z.boolean(),
		changeEligible: z.boolean(),
		changeBlockedReason: z.string().nullable(),
		changeQuantities: z.record(z.string(), z.number()),
		reviewFingerprint: z.string(),
		effectiveMode: timing,
		effectiveAt: z.string().nullable(),
		prorationBehavior: z.enum(["always_invoice", "create_prorations", "none"]).nullable(),
		prorationMinor: minor,
		dueNowMinor: minor,
		amountStatus: z.enum(["estimate", "no_charge", "unavailable"]),
		recurringMinor: minor,
		interval: z.string().nullable(),
		intervalCount: z.number().nullable(),
	}),
});

async function stripeAvailable(
	registry: Pick<ProviderRegistry, "describe">,
	project: ProjectInstanceContext,
) {
	// Listing plans is read-only. Resolving a service can refresh OAuth credentials.
	try {
		const { connection } = await registry.describe(project, "stripe");
		return Boolean(connection?.configured && connection.enabled && connection.validated);
	} catch (error) {
		if (error instanceof BillingError && error.code === "CONNECTION_UNAVAILABLE") return false;
		throw error;
	}
}

export function planReads(
	repo: BillingRepository,
	registry: Pick<ProviderRegistry, "describe" | "service">,
) {
	return {
		async list(
			p: ProjectInstanceContext,
			account: string,
			includePrivate: boolean,
			query: z.infer<typeof planQuery>,
		) {
			const state = await repo.customerPlans.snapshot(p, account, includePrivate, query.currency);
			const connected = await stripeAvailable(registry, p);
			return plansResponse.parse({
				success: true,
				data: {
					plans: state.plans.map((plan) => describePlan(state, plan, connected)),
					externallyManaged: state.subscriptions.some((s) => s.provider !== "stripe"),
				},
			});
		},
		async preview(
			p: ProjectInstanceContext,
			account: string,
			includePrivate: boolean,
			input: z.infer<typeof planBody>,
		) {
			const resolve = async () =>
				quoteRequest(
					await repo.customerPlans.snapshot(
						p,
						account,
						includePrivate,
						input.currency,
						input.planKey,
					),
					account,
					input,
				);
			const before = await resolve();
			const stripe = await registry.service(p, "stripe", "new");
			if (!stripe?.previewCustomerPlan) throw stripeNotConfigured();
			const quote = await stripe.previewCustomerPlan(before.request);
			// A publication, reassignment, scheduled change or loss of eligibility can race provider I/O.
			const after = await resolve();
			if (before.fingerprint !== after.fingerprint)
				throw new BillingError("Refresh the available plans", "PLAN_NOT_AVAILABLE", 409);
			return planPreviewResponse.parse({
				success: true,
				data: {
					...displayQuote(before.offer, quote),
					checkoutEligible: after.offer.checkoutEligible,
					changeEligible: after.offer.changeEligible,
					changeBlockedReason: after.offer.changeBlockedReason,
					changeQuantities: after.offer.changeQuantities,
					reviewFingerprint: before.reviewFingerprint,
				},
			});
		},
	};
}

export function registerPlanRoutes(
	app: BillingElysia,
	repo: BillingRepository,
	registry: ProviderRegistry,
) {
	const reads = planReads(repo, registry);
	const path = "/v1/billing-accounts/:billingAccountId/plans";
	const tags = ["customer"];
	app.get(
		path,
		({ params, project, query }) =>
			reads.list(
				privateProject(project),
				params.billingAccountId,
				query.includePrivatePlans === "true",
				query,
			),
		{
			params: accountParamsSchema,
			query: planQuery.extend({ includePrivatePlans: z.enum(["true", "false"]).optional() }),
			parse: "none",
			detail: operationDetail({
				path,
				tags,
				credentialAccess: "read_only",
				operationId: "listAccountPlans",
				responses: { 200: plansResponse },
			}),
		},
	);
	app.post(
		`${path}/preview`,
		({ params, project, body }) =>
			reads.preview(
				privateProject(project),
				params.billingAccountId,
				body.includePrivatePlans ?? false,
				body,
			),
		{
			params: accountParamsSchema,
			query: z.strictObject({}),
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			body: planBody.extend({ includePrivatePlans: z.boolean().optional() }),
			detail: operationDetail({
				path: `${path}/preview`,
				tags,
				operationId: "previewAccountPlan",
				responses: { 200: planPreviewResponse },
			}),
		},
	);
}
