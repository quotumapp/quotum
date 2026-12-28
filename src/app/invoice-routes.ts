import { z } from "zod";
import { preferenceEdit, preferences } from "../billing/customer-management";
import { requireIdempotencyKey } from "../billing/idempotency-key";
import { invoiceAction } from "../billing/invoicing";
import type { StripeInvoicing } from "../providers/stripe/invoicing";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { decimalDigitsQuery, storableDateTimeSchema } from "../shared/input-bounds";
import { operatorKeyPaths } from "../shared/operator-key-paths";
import { operatorApiKeyGuard } from "./admin-routes";
import { privateProject, rejectCallerProjectSelectorBody, requireActor } from "./request-context";
import type { BillingElysia, PostAuthGuard } from "./types";

const id = z.string().trim().min(1).max(200);
const params = z.object({ billingAccountId: id }).strict();
export const receivablesQuery = z
	.object({
		billingAccountId: id.optional(),
		subscriptionId: id.optional(),
		status: z.enum(["open", "draft", "paid", "void", "uncollectible"]).optional(),
		overdue: z.enum(["true", "false"]).optional(),
		from: storableDateTimeSchema().optional(),
		to: storableDateTimeSchema().optional(),
		cursor: z.uuid().optional(),
		limit: decimalDigitsQuery(z.coerce.number().int().positive().max(100).default(25)),
	})
	.strict();
export const previewBody = z.object({ action: invoiceAction }).strict();
export const executeBody = previewBody.extend({ previewToken: z.string().regex(/^[a-f0-9]{64}$/) });
const json = z.record(z.string(), z.unknown());
const response = (data: z.ZodType) => z.object({ success: z.literal(true), data });
const summary = z.object({
	currency: id,
	outstanding: z.number(),
	overdue: z.number(),
	days1to30: z.number(),
	days31to60: z.number(),
	days61to90: z.number(),
	days91plus: z.number(),
});
const item = z.object({
	id: z.uuid(),
	billingAccountId: id,
	externalInvoiceId: id,
	subscriptionId: id.nullable(),
	number: z.string().nullable(),
	status: id,
	currency: id,
	amountPaidMinor: z.number(),
	totalMinor: z.number().nullable(),
	amountDueMinor: z.number().nullable(),
	createdAt: z.string(),
	lines: z.array(json),
	history: z.array(json),
	details: json,
});
const quote = z.object({
	planVersionId: z.string().optional(),
	netTermsDays: z.number(),
	issueMethod: z.string().optional(),
	previewToken: z.string(),
	lines: z.array(json),
	subtotalMinor: z.number(),
	totalMinor: z.number(),
	creditMinor: z.number().optional(),
	remainingMinor: z.number().optional(),
	currency: id.optional(),
	automaticTax: z.boolean(),
	taxRateIds: z.array(id),
	template: json.optional(),
	previousStatus: z.string().nullable().optional(),
});
const receipt = z.object({
	id: z.uuid(),
	provider: z.literal("stripe"),
	operation: id,
	status: id,
	providerObjectId: id.nullable(),
	errorCode: id.nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
});
export function registerInvoiceRoutes({
	app,
	operatorApiKey,
	service,
	registerPostAuthGuard,
}: {
	app: BillingElysia;
	operatorApiKey: string | null;
	service: StripeInvoicing;
	registerPostAuthGuard: (guard: PostAuthGuard) => void;
}) {
	registerPostAuthGuard(operatorApiKeyGuard(operatorApiKey, operatorKeyPaths.invoices));
	const path = "/v1/admin/billing-accounts/:billingAccountId/invoice-preferences";
	const saved = z.object({ version: z.number(), preferences });
	const details = saved.extend({
		contact: z
			.object({
				name: z.string().nullable(),
				email: z.string().nullable(),
				address: z.record(z.string(), z.string().nullable()).nullable(),
				taxExempt: z.string(),
				taxIds: z.array(z.object({ type: z.string(), last4: z.string() })),
			})
			.nullable(),
	});
	app.get(
		path,
		async ({ project, params }) => ({
			success: true,
			data: await service.details(privateProject(project), params.billingAccountId),
		}),
		{
			params,
			detail: operationDetail({
				path,
				operationId: "getV1CustomerBillingDetails",
				tags: ["invoices"],
				responses: { 200: response(details) },
			}),
		},
	);
	app.put(
		path,
		async ({ project, params, body, request }) => ({
			success: true,
			data: await service.savePreferences(
				privateProject(project),
				params.billingAccountId,
				body,
				requireActor(request.headers),
			),
		}),
		{
			params,
			body: preferenceEdit,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				path,
				operationId: "putV1CustomerInvoicePreferences",
				tags: ["invoices"],
				responses: { 200: response(saved) },
			}),
		},
	);
	app.get(
		"/v1/admin/invoices",
		async ({ project, query }) => ({
			success: true,
			data: {
				invoicingEnabled: service.enabled.includes(privateProject(project).projectInstanceId),
				...(await service.repo.list(privateProject(project).projectInstanceId, query)),
			},
		}),
		{
			query: receivablesQuery,
			detail: operationDetail({
				path: "/v1/admin/invoices",
				operationId: "getV1AdminInvoices",
				tags: ["invoices"],
				responses: {
					200: response(
						z.object({
							invoicingEnabled: z.boolean(),
							items: z.array(item),
							nextCursor: z.uuid().nullable(),
							summary: z.array(summary),
						}),
					),
				},
			}),
		},
	);
	app.get(
		"/v1/admin/invoice-templates",
		async ({ project }) => ({
			success: true,
			data: await service.templates(privateProject(project)),
		}),
		{
			detail: operationDetail({
				path: "/v1/admin/invoice-templates",
				operationId: "getV1AdminInvoiceTemplates",
				tags: ["invoices"],
				responses: {
					200: response(
						z.array(z.object({ id, name: z.string().nullable(), version: z.number() })),
					),
				},
			}),
		},
	);
	app.post(
		"/v1/admin/billing-accounts/:billingAccountId/invoice-actions/preview",
		async ({ project, params, body }) => ({
			success: true,
			data: (await service.review(privateProject(project), params.billingAccountId, body.action))
				.preview,
		}),
		{
			params,
			body: previewBody,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				path: "/v1/admin/billing-accounts/:billingAccountId/invoice-actions/preview",
				operationId: "postV1AdminInvoicePreview",
				tags: ["invoices"],
				responses: { 200: response(quote) },
			}),
		},
	);
	app.post(
		"/v1/admin/billing-accounts/:billingAccountId/invoice-actions",
		async ({ project, params, body, request }) => ({
			success: true,
			data: await service.execute(
				privateProject(project),
				params.billingAccountId,
				body.action,
				body.previewToken,
				requireIdempotencyKey(request.headers.get("idempotency-key")),
				requireActor(request.headers),
			),
		}),
		{
			params,
			body: executeBody,
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				path: "/v1/admin/billing-accounts/:billingAccountId/invoice-actions",
				operationId: "postV1AdminInvoiceExecute",
				tags: ["invoices"],
				responses: { 200: response(receipt) },
			}),
		},
	);
}
