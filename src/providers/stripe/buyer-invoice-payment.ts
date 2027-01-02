import { z } from "zod";
import type { StoredBuyerInvoice } from "../../db/repository/buyer-invoices";

const candidate = z.object({
	status: z.literal("open"),
	collection_method: z.enum(["send_invoice", "charge_automatically"]),
	attempt_count: z.number().int().nonnegative(),
	amount_due: z.number().int().positive(),
	amount_paid: z.number().int().nonnegative(),
	amount_remaining: z.number().int().positive(),
	status_transitions: z.object({ finalized_at: z.number().int().positive() }),
	billing_reason: z.string().nullish(),
	metadata: z.record(z.string(), z.unknown()).nullish(),
});
const activePayment = z.object({
	is_default: z.literal(true),
	invoice: z.string(),
	livemode: z.boolean(),
	currency: z.string(),
	amount_requested: z.number().int().positive(),
	payment: z.object({
		type: z.literal("payment_intent"),
		payment_intent: z.object({
			object: z.literal("payment_intent"),
			id: z.string().startsWith("pi_"),
			livemode: z.boolean(),
			customer: z.string(),
			currency: z.string(),
			amount: z.number().int().positive(),
			status: z.enum(["requires_payment_method", "requires_action"]),
		}),
	}),
});
const current = candidate.extend({
	id: z.string(),
	livemode: z.boolean(),
	customer: z.union([z.string(), z.object({ id: z.string() }).transform((c) => c.id)]),
	currency: z.string(),
	payments: z.object({
		has_more: z.literal(false),
		data: z.array(z.looseObject({ status: z.enum(["canceled", "paid", "open"]) })),
	}),
	hosted_invoice_url: z.string(),
});

function independent(invoice: z.infer<typeof candidate>) {
	// Invoices for pending subscription changes and purchases have their own recovery paths.
	return (
		invoice.billing_reason !== "subscription_update" &&
		invoice.billing_reason !== "subscription_create" &&
		!invoice.metadata?.quotum_plan_change &&
		!invoice.metadata?.quotum_checkout &&
		!invoice.metadata?.autoTopupJobId
	);
}
export function paymentCandidate(row: StoredBuyerInvoice) {
	if (row.status !== "open" || row.managed || !row.external.startsWith("in_")) return false;
	const parsed = candidate.safeParse(row.payload);
	if (!parsed.success || !independent(parsed.data) || parsed.data.amount_paid !== Number(row.paid))
		return false;
	const stored = parsed.data;
	return stored.collection_method === "send_invoice"
		? row.sent
		: row.attempt === stored.attempt_count;
}

export function hostedInvoicePayment(row: StoredBuyerInvoice, value: unknown) {
	const parsed = current.safeParse(value);
	if (!parsed.success || !independent(parsed.data)) return null;
	const invoice = parsed.data;
	const stored = row.payload;
	if (
		invoice.collection_method !== stored.collection_method ||
		invoice.attempt_count !== stored.attempt_count ||
		invoice.amount_due !== stored.amount_due ||
		invoice.amount_remaining !== stored.amount_remaining ||
		invoice.amount_paid !== stored.amount_paid
	)
		return null;
	const url = URL.parse(invoice.hosted_invoice_url);
	if (
		url?.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.port ||
		url.hash ||
		!["invoice.stripe.com", "pay.stripe.com"].includes(url.hostname) ||
		!/^\/(?:i|invoice)\/[^/]/u.test(url.pathname) ||
		url.pathname.endsWith("/pdf")
	)
		return null;
	const open = invoice.payments.data.filter((p) => p.status === "open");
	if (open.length === 0)
		return invoice.collection_method === "send_invoice" && invoice.payments.data.length === 0
			? invoice.hosted_invoice_url
			: null;
	if (open.length !== 1) return null;
	const attempt = activePayment.safeParse(open[0]);
	if (!attempt.success) return null;
	const item = attempt.data;
	const intent = item.payment.payment_intent;
	if (
		item.invoice !== invoice.id ||
		item.livemode !== invoice.livemode ||
		item.currency !== invoice.currency ||
		item.amount_requested !== invoice.amount_remaining ||
		intent.livemode !== invoice.livemode ||
		intent.customer !== invoice.customer ||
		intent.currency !== invoice.currency ||
		intent.amount !== invoice.amount_remaining
	)
		return null;
	return invoice.hosted_invoice_url;
}
