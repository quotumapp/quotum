import { z } from "zod";
import {
	customerProfile,
	directoryPage,
	directoryQuery,
	entityEdit,
	managedEntity,
	profileEdit,
} from "../billing/customer-management";
import type { CustomerManagement } from "../db/repository/customer-management";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { accountParamsSchema, publicIdSchema } from "./contracts/usage-api";
import { privateProject, rejectCallerProjectSelectorBody } from "./request-context";
import type { BillingElysia } from "./types";

const response = (data: z.ZodType) => ({ 200: z.object({ success: z.literal(true), data }) });
export function registerCustomerManagementRoutes(
	app: BillingElysia,
	customers: CustomerManagement,
) {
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
