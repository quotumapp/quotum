import { z } from "zod";
import { currencyReport, currencyReview } from "../billing/currency";
import {
	customerProfile,
	directoryPage,
	directoryQuery,
	entityEdit,
	managedEntity,
	profileEdit,
} from "../billing/customer-management";
import { requireIdempotencyKey } from "../billing/idempotency-key";
import { simulatePricing, simulationInput, simulationResult } from "../catalog/pricing-simulation";
import type { CustomerManagement } from "../db/repository/customer-management";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { accountParamsSchema, publicIdSchema } from "./contracts/usage-api";
import { privateProject, rejectCallerProjectSelectorBody, requireActor } from "./request-context";
import type { BillingElysia } from "./types";

const response = (data: z.ZodType) => ({ 200: z.object({ success: z.literal(true), data }) });
export function registerCustomerManagementRoutes(
	app: BillingElysia,
	customers: CustomerManagement,
) {
	app.get(
		"/v1/pricing",
		async ({ project, query }) => ({
			success: true,
			data: await customers.pricing(privateProject(project), "inspection", query),
		}),
		{
			query: currencyReview.pick({ billingAccountId: true }),
			detail: operationDetail({
				operationId: "getPricing",
				credentialAccess: "read_only",
				tags: ["catalog"],
				path: "/v1/pricing",
				responses: response(currencyReport),
			}),
		},
	);
	app.post("/v1/pricing/simulate", ({ body }) => ({ success: true, data: simulatePricing(body) }), {
		body: simulationInput,
		parse: [LENIENT_JSON_PARSE],
		transform: rejectCallerProjectSelectorBody,
		detail: operationDetail({
			operationId: "simulatePricing",
			credentialAccess: "read_only",
			tags: ["catalog"],
			path: "/v1/pricing/simulate",
			responses: response(simulationResult),
		}),
	});
	app.post(
		"/v1/admin/catalog/pricing/preview",
		async ({ project, body, request }) => ({
			success: true,
			data: await customers.pricing(privateProject(project), requireActor(request.headers), body),
		}),
		{
			body: currencyReview,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "previewPricing",
				tags: ["catalog"],
				path: "/v1/admin/catalog/pricing/preview",
				responses: response(currencyReport),
			}),
		},
	);
	app.post(
		"/v1/admin/catalog/pricing/execute",
		async ({ project, body, request }) => {
			const { reviewHash, ...decision } = body;
			return {
				success: true,
				data: await customers.pricing(
					privateProject(project),
					requireActor(request.headers),
					decision,
					{ reviewHash, key: requireIdempotencyKey(request.headers.get("idempotency-key")) },
				),
			};
		},
		{
			body: currencyReview.extend({ reviewHash: z.string().length(64) }),
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "executePricing",
				tags: ["catalog"],
				path: "/v1/admin/catalog/pricing/execute",
				responses: response(currencyReport),
			}),
		},
	);
	app.get(
		"/v1/admin/customers",
		async ({ query, project }) => ({
			success: true,
			data: await customers.directory(privateProject(project), query),
		}),
		{
			query: directoryQuery,
			detail: operationDetail({
				operationId: "getV1AdminCustomers",
				credentialAccess: "read_only",
				tags: ["admin"],
				path: "/v1/admin/customers",
				responses: response(directoryPage),
			}),
		},
	);
	app.get(
		"/v1/billing-accounts/:billingAccountId/profile",
		async ({ project, params }) => ({
			success: true,
			data: await customers.profile(privateProject(project), params.billingAccountId),
		}),
		{
			params: accountParamsSchema,
			detail: operationDetail({
				operationId: "getV1CustomerProfile",
				credentialAccess: "read_only",
				tags: ["accounts"],
				path: "/v1/billing-accounts/:billingAccountId/profile",
				responses: response(customerProfile),
			}),
		},
	);
	app.patch(
		"/v1/billing-accounts/:billingAccountId",
		async ({ project, params, body }) => ({
			success: true,
			data: await customers.update(
				privateProject(project),
				params.billingAccountId,
				body,
				"application",
			),
		}),
		{
			params: accountParamsSchema,
			body: profileEdit,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "patchV1CustomerProfile",
				tags: ["accounts"],
				path: "/v1/billing-accounts/:billingAccountId",
				responses: response(customerProfile),
			}),
		},
	);
	app.patch(
		"/v1/billing-accounts/:billingAccountId/entities/:entityId",
		async ({ project, params, body }) => ({
			success: true,
			data: await customers.entity(
				privateProject(project),
				params.billingAccountId,
				params.entityId,
				body,
				"application",
			),
		}),
		{
			params: accountParamsSchema.extend({ entityId: publicIdSchema }),
			body: entityEdit,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "patchV1CustomerEntity",
				tags: ["controls"],
				path: "/v1/billing-accounts/:billingAccountId/entities/:entityId",
				responses: response(managedEntity),
			}),
		},
	);
}
