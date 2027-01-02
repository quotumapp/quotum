import { z } from "zod";
import { issuedStates } from "../db/repository/buyer-invoices";
import type { ProjectInstanceContext } from "../projects/context";
import type { ProviderRegistry } from "../providers/registry";
import type { InvoiceCommand } from "../providers/stripe/buyer-invoices";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { accountParamsSchema } from "./contracts/usage-api";
import { invoicesQuerySchema, parseInvoiceCursor } from "./insights-routes";
import { stripeNotConfigured } from "./provider-services";
import { privateProject, rejectCallerProjectSelectorBody, requireActor } from "./request-context";
import type { BillingElysia } from "./types";

const base = "/v1/billing-accounts/:billingAccountId/self-service/invoices";
const item = `${base}/:invoiceId`;
const params = accountParamsSchema.extend({ invoiceId: z.uuid() });
const optionalNumber = z.number().int().nullable();
const optionalText = z.string().nullable();
const summary = z.strictObject({
	id: z.uuid(),
	status: z.enum(issuedStates),
	number: optionalText,
	currency: z.string(),
	createdAt: z.string(),
	paidAt: optionalText,
	dueAt: optionalText,
	periodStart: optionalText,
	periodEnd: optionalText,
	collectionMethod: z.enum(["charge_automatically", "send_invoice"]).nullable(),
	totalMinor: optionalNumber,
	amountDueMinor: optionalNumber,
	amountPaidMinor: optionalNumber,
	amountRemainingMinor: optionalNumber,
});
const line = z.strictObject({
	description: optionalText,
	quantity: optionalNumber,
	amountMinor: optionalNumber,
	periodStart: optionalText,
	periodEnd: optionalText,
	proration: z.boolean().nullable(),
});
const invoice = summary.extend({
	subtotalMinor: optionalNumber,
	taxMinor: optionalNumber,
	discountMinor: optionalNumber,
	creditNoteMinor: optionalNumber,
	creditBalanceMinor: optionalNumber,
	refundedMinor: optionalNumber,
	linesTruncated: z.boolean(),
	lines: line.array(),
	canDownloadPdf: z.boolean(),
});
const link = z.strictObject({ url: z.string() });
function detail(path: string, operationId: string, schema: z.ZodType) {
	return operationDetail({
		path,
		operationId,
		tags: ["customer"],
		description:
			"Trusted backend only. Authorize a billing manager and supply X-Billing-Actor. Issued invoices use minor units and null for unknown amounts. Bearer links require an explicit action and must never be logged or stored.",
		responses: { 200: z.object({ success: z.literal(true), data: schema }) },
	});
}
export function registerBuyerInvoiceRoutes(app: BillingElysia, registry: ProviderRegistry) {
	async function execute(
		p: ProjectInstanceContext,
		request: Request,
		set: { headers: Record<string, unknown> },
		cmd: InvoiceCommand,
	) {
		set.headers["cache-control"] = "no-store";
		requireActor(request.headers);
		const stripe = await registry.service(p, "stripe", "new");
		if (!stripe?.buyerInvoice) throw stripeNotConfigured();
		return { success: true, data: await stripe.buyerInvoice(cmd) };
	}
	app.get(
		base,
		({ project, params, query, request, set }) =>
			execute(privateProject(project), request, set, {
				kind: "list",
				account: params.billingAccountId,
				limit: query.limit,
				cursor: parseInvoiceCursor(query.cursor),
				status: query.status,
			}),
		{
			parse: "none",
			params: accountParamsSchema,
			query: invoicesQuerySchema.extend({ status: z.enum(issuedStates).optional() }),
			detail: detail(
				base,
				"listBuyerInvoices",
				z.strictObject({ items: summary.array(), nextCursor: optionalText }),
			),
		},
	);
	app.get(
		item,
		({ project, params, request, set }) =>
			execute(privateProject(project), request, set, {
				kind: "get",
				account: params.billingAccountId,
				id: params.invoiceId,
			}),
		{ parse: "none", params, detail: detail(item, "getBuyerInvoice", invoice) },
	);
	app.post(
		`${item}/pdf`,
		({ project, params, request, set }) =>
			execute(privateProject(project), request, set, {
				kind: "pdf",
				account: params.billingAccountId,
				id: params.invoiceId,
			}),
		{
			parse: [LENIENT_JSON_PARSE],
			transform: rejectCallerProjectSelectorBody,
			body: z.strictObject({}),
			params,
			detail: detail(`${item}/pdf`, "getBuyerInvoicePdf", link),
		},
	);
}
