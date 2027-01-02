import { z } from "zod";
import { BillingError } from "../../billing/errors";
import { encodeInvoiceCursor } from "../../billing/insights";
import type { BuyerStore } from "../../db/repository/buyer-billing";
import {
	type InvoiceSelection,
	issuedStates,
	type StoredBuyerInvoice,
} from "../../db/repository/buyer-invoices";
import { hostedInvoicePayment, paymentCandidate } from "./buyer-invoice-payment";
import { stripeInvoiceView } from "./invoice-view";

export type InvoiceRequest = { account: string } & (
	| ({ kind: "list" } & Exclude<InvoiceSelection, { id: string }>)
	| { kind: "get" | "pdf" | "pay"; id: string }
);
export type InvoiceCommand = InvoiceRequest & { mirror: boolean };
const record = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === "object" && !Array.isArray(v);
const minor = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);
const label = (v: string | null) =>
	v && !/https?:|@|\b(?:cus|sub|in|il|pi|pm|ch|price|prod|sk|seti|cs)_[a-z0-9]/iu.test(v)
		? v
		: null;
function sum(amounts: unknown) {
	if (!Array.isArray(amounts)) return null;
	let total = 0;
	for (const n of amounts) {
		if (minor(n) === null) return null;
		total += n;
	}
	return minor(total);
}
function total(items: unknown, credit = false) {
	if (!Array.isArray(items)) return null;
	return sum(
		items.map((item) => {
			if (!record(item)) return null;
			if (credit && item.type === "discount") return 0;
			if (credit && item.type !== "credit_balance_transaction") return null;
			return item.amount;
		}),
	);
}
function date(seconds: unknown) {
	if (typeof seconds !== "number" || !Number.isSafeInteger(seconds)) return null;
	const time = new Date(seconds * 1000);
	return Number.isFinite(time.getTime()) ? time.toISOString() : null;
}
function invoiceSummary(row: StoredBuyerInvoice) {
	// Never fill absent fields from an older receivables snapshot after a newer webhook.
	const p = row.payload;
	const view = stripeInvoiceView(p);
	const collection = p.collection_method;
	return {
		id: row.id,
		status: row.status,
		number: label(view.number),
		currency: row.currency.toLowerCase(),
		createdAt: row.created,
		paidAt: row.paidAt ? new Date(row.paidAt).toISOString() : null,
		dueAt: date(p.due_date),
		periodStart: view.periodStart,
		periodEnd: view.periodEnd,
		collectionMethod:
			collection === "charge_automatically" || collection === "send_invoice" ? collection : null,
		totalMinor: view.totalMinor,
		amountDueMinor: view.amountDueMinor,
		amountPaidMinor: minor(Number(row.paid)),
		amountRemainingMinor: minor(p.amount_remaining),
	};
}
function invoiceDetail(row: StoredBuyerInvoice) {
	const p = row.payload;
	const { lines, linesTruncated } = stripeInvoiceView(p);
	return {
		...invoiceSummary(row),
		subtotalMinor: minor(p.subtotal),
		taxMinor: total(p.total_taxes ?? p.total_tax_amounts),
		discountMinor: total(p.total_discount_amounts),
		creditNoteMinor: sum([p.pre_payment_credit_notes_amount, p.post_payment_credit_notes_amount]),
		creditBalanceMinor: total(p.total_pretax_credit_amounts, true),
		refundedMinor: minor(Number(row.reversed)),
		linesTruncated:
			linesTruncated ||
			!record(p.lines) ||
			p.lines.has_more !== false ||
			!Array.isArray(p.lines.data) ||
			lines.length !== p.lines.data.length,
		lines: lines.map(
			({ description, quantity, amountMinor, periodStart, periodEnd, proration }) => ({
				description: label(description),
				quantity,
				amountMinor,
				periodStart,
				periodEnd,
				proration,
			}),
		),
		canPay: false,
		canDownloadPdf:
			(row.status === "paid" || row.status === "void") &&
			row.external.startsWith("in_") &&
			p.source !== "auto_topup",
	};
}
function invoiceNotFound(): never {
	throw new BillingError("Invoice not found", "INVOICE_NOT_FOUND", 404);
}
function unavailable(): never {
	throw new BillingError(
		"Invoice link unavailable. Refresh the invoice and try again.",
		"INVOICE_LINK_UNAVAILABLE",
		409,
	);
}
const currentInvoice = z.object({
	object: z.literal("invoice"),
	id: z.string(),
	customer: z.union([z.string(), z.object({ id: z.string() }).transform((c) => c.id)]),
	livemode: z.boolean(),
	status: z.enum(issuedStates),
	currency: z.string(),
	amount_paid: z.number().int().nonnegative(),
	invoice_pdf: z.string().nullish(),
});
function verifiedPdf(raw: string | null | undefined) {
	if (!raw) return null;
	const url = URL.parse(raw);
	if (
		url?.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.port ||
		!["invoice.stripe.com", "pay.stripe.com"].includes(url.hostname) ||
		!url.pathname.endsWith("/pdf")
	)
		return null;
	return raw;
}

// Never reuse stored provider URLs. Recheck authorization and the invoice after provider I/O.
export async function buyerInvoice(
	store: BuyerStore,
	identity: string | null,
	cmd: InvoiceCommand,
	fetchInvoice: (id: string, payments: boolean) => Promise<unknown>,
) {
	const permission = await store.permission("invoice_history");
	const owner = await store.owner(cmd.account, identity);
	const verify = async () => {
		const actual = await store.owner(cmd.account, identity);
		if (actual.id !== owner.id || actual.external !== owner.external) invoiceNotFound();
		if ((await store.permission("invoice_history")) !== permission) unavailable();
	};
	if (cmd.kind === "list") {
		const rows = await store.issued(owner, cmd);
		await verify();
		const page = rows.slice(0, cmd.limit);
		const last = page.at(-1);
		return {
			items: page.map(invoiceSummary),
			nextCursor:
				rows.length > cmd.limit && last
					? encodeInvoiceCursor({ createdAt: last.created, id: last.id })
					: null,
		};
	}
	const [row] = await store.issued(owner, { id: cmd.id });
	if (!row) invoiceNotFound();
	const detail = invoiceDetail(row);
	const outstanding = row.status === "open";
	const requested = cmd.kind === "pay" || (cmd.kind === "pdf" && outstanding);
	const payment =
		cmd.mirror && (requested || outstanding) ? await store.paymentPermission() : undefined;
	if (requested && !payment)
		throw new BillingError("Invoice payments are disabled", "BUYER_BILLING_DISABLED", 403);
	const candidate = !!payment && paymentCandidate(row);
	if (cmd.kind === "get" && !candidate) {
		await verify();
		return detail;
	}
	if (requested ? !candidate : cmd.kind === "pdf" && !detail.canDownloadPdf) unavailable();

	// Never infer settlement from a redirect. Every action performs a fresh read without charging.
	let result: unknown;
	try {
		result = await fetchInvoice(row.external, candidate);
	} catch {
		if (cmd.kind !== "get")
			throw new BillingError(
				"Stripe invoice could not be verified",
				"INVOICE_PROVIDER_UNAVAILABLE",
				503,
			);
	}
	const fresh = currentInvoice.safeParse(result).data;
	const matches =
		fresh &&
		fresh.id === row.external &&
		fresh.customer === owner.external &&
		fresh.livemode === store.livemode &&
		fresh.currency === row.currency &&
		fresh.status === row.status &&
		fresh.amount_paid === detail.amountPaidMinor;
	const [stored] = await store.issued(owner, { id: row.id });
	if (
		!stored ||
		stored.external !== row.external ||
		stored.updated !== row.updated ||
		stored.status !== row.status
	)
		unavailable();
	await verify();
	if (candidate && (await store.permission("invoice_payments")) !== payment) unavailable();
	const url =
		matches && candidate && paymentCandidate(stored) ? hostedInvoicePayment(stored, result) : null;
	if (cmd.kind === "get")
		return { ...detail, canPay: !!url, canDownloadPdf: !!url && !!verifiedPdf(fresh?.invoice_pdf) };
	if (!matches || !fresh || (requested && !url)) unavailable();
	if (cmd.kind === "pay") return { url };
	const pdf = verifiedPdf(fresh.invoice_pdf);
	if (!pdf) unavailable();
	return { url: pdf };
}
