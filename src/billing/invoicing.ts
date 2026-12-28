import { createHash } from "node:crypto";
import { z } from "zod";
import { stableJson } from "./decimal";
import { BillingError } from "./errors";

const key = z.string().trim().min(1).max(200);
const money = z.number().int().positive().max(99999999);
const period = z
	.object({ start: z.number().int().nonnegative(), end: z.number().int().positive() })
	.strict();
const line = z.object({ description: key, amountMinor: money, period: period.optional() }).strict();
const catalogLine = z
	.object({
		planKey: key,
		version: z.number().int().positive(),
		priceKey: key,
		quantity: z.string().regex(/^\d{1,19}(\.\d{1,9})?$/),
	})
	.strict();
export const invoiceTax = z.discriminatedUnion("mode", [
	z.object({ mode: z.literal("inherit") }).strict(),
	z.object({ mode: z.literal("automatic") }).strict(),
	z.object({ mode: z.literal("rate"), rateId: z.string().regex(/^txr_[a-zA-Z0-9]+$/) }).strict(),
]);
const termsFields = {
	netTermsDays: z.number().int().min(1).max(365).optional(),
	invoiceTemplateId: key.optional(),
	tax: invoiceTax.optional(),
	issueMethod: z.enum(["draft", "finalize", "send"]).optional(),
};
export const collectionTerms = z.discriminatedUnion("collectionMethod", [
	z.object({ collectionMethod: z.literal("charge_automatically") }).strict(),
	z.object({ collectionMethod: z.literal("send_invoice"), ...termsFields }).strict(),
]);
export const changes = {
	customLineItems: z.array(line).min(1).max(50).optional(),
	addLines: z.array(line).min(1).max(50).optional(),
	removeLines: z.array(key).min(1).max(50).optional(),
	memo: z.string().trim().max(500).optional(),
};
const ref = { invoiceId: z.uuid(), reason: key };
const billingDetails = z
	.object({
		email: z.email(),
		name: key,
		address: z
			.object({
				line1: key,
				city: key,
				country: z.string().regex(/^[A-Z]{2}$/),
				postal_code: key,
				state: key.optional(),
			})
			.strict(),
		taxExempt: z.enum(["none", "exempt", "reverse"]).optional(),
		taxIds: z
			.array(z.object({ type: key, value: key }).strict())
			.max(5)
			.optional(),
	})
	.strict();
export const invoiceAction = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("create"),
			reason: key,
			currency: z.string().regex(/^[a-zA-Z]{3}$/),
			catalogLines: z.array(catalogLine).max(50).optional(),
			...changes,
			...termsFields,
		})
		.strict(),
	z
		.object({
			kind: z.literal("start_trial"),
			currency: z
				.string()
				.regex(/^[a-zA-Z]{3}$/)
				.optional(),
			reason: key,
			planKey: key,
			onEnd: z.literal("bill"),
			durationDays: z.number().int().positive().max(730).optional(),
			netTermsDays: termsFields.netTermsDays,
			tax: termsFields.tax,
			invoiceTemplateId: termsFields.invoiceTemplateId,
		})
		.strict(),
	z
		.object({
			kind: z.literal("subscribe"),
			currency: z
				.string()
				.regex(/^[a-zA-Z]{3}$/)
				.optional(),
			reason: key,
			planKey: key,
			quantities: z.record(key, z.number().int().positive()).optional(),
			...termsFields,
			...changes,
		})
		.strict(),
	z
		.object({
			kind: z.literal("change"),
			currency: z
				.string()
				.regex(/^[a-zA-Z]{3}$/)
				.optional(),
			reason: key,
			subscriptionId: key,
			planKey: key,
			quantities: z.record(key, z.number().int().positive()).optional(),
			...termsFields,
			...changes,
		})
		.strict(),
	z.object({ kind: z.literal("billing_details"), reason: key, details: billingDetails }).strict(),
	z
		.object({
			kind: z.literal("update"),
			...ref,
			...changes,
			netTermsDays: termsFields.netTermsDays,
			invoiceTemplateId: termsFields.invoiceTemplateId,
			tax: termsFields.tax,
			excludedPaymentMethodTypes: z.array(key).max(20).optional(),
		})
		.strict(),
	z.object({ kind: z.literal("finalize"), ...ref, send: z.boolean().optional() }).strict(),
	z.object({ kind: z.literal("send"), ...ref }).strict(),
	z
		.object({
			kind: z.literal("pay"),
			...ref,
			payment: z.discriminatedUnion("mode", [
				z.object({ mode: z.literal("charge"), paymentMethodId: key.optional() }).strict(),
				z.object({ mode: z.literal("external"), reference: key }).strict(),
			]),
		})
		.strict(),
	z.object({ kind: z.literal("void"), ...ref }).strict(),
	z.object({ kind: z.literal("reissue"), ...ref, ...changes, ...termsFields }).strict(),
	z
		.object({
			kind: z.literal("issue_credit_note"),
			...ref,
			amountMinor: money.optional(),
			lines: z
				.array(z.object({ lineId: key, amountMinor: money }).strict())
				.min(1)
				.max(50)
				.optional(),
			destination: z.enum(["balance", "refund", "external"]).optional(),
			externalReference: key.optional(),
		})
		.strict(),
]);
export type InvoiceAction = z.infer<typeof invoiceAction>;
export type ChargeLine = z.infer<typeof line>;
export type InvoiceTerms = Extract<
	z.infer<typeof collectionTerms>,
	{ collectionMethod: "send_invoice" }
>;
export type PricedLine = ChargeLine & { id?: string };
export type InvoiceSource = {
	status: string;
	collectionMethod: string;
	lines: PricedLine[];
	total: number;
	remaining: number;
	credited: number;
	currency: string;
};
export function invoiceHash(value: unknown) {
	return createHash("sha256").update(stableJson(value)).digest("hex");
}
export function refuse(message: string): never {
	throw new BillingError(message, "INVOICE_ACTION_INVALID", 409);
}
export function composeInvoice(
	action: InvoiceAction,
	source: InvoiceSource | null,
	catalog: PricedLine[] = [],
) {
	if ("invoiceId" in action && !source)
		throw new BillingError("Invoice not found", "INVOICE_NOT_FOUND", 404);
	const status = source?.status;
	const allowed: Record<string, string[]> = {
		update: ["draft", "open"],
		finalize: ["draft"],
		send: ["open"],
		pay: ["open"],
		void: ["open"],
		reissue: ["open", "paid"],
		issue_credit_note: ["open", "paid"],
	};
	if (status && !allowed[action.kind]?.includes(status))
		refuse("Action is unavailable for this invoice status");
	if (
		source &&
		source.collectionMethod !== "send_invoice" &&
		["update", "reissue", "send"].includes(action.kind)
	)
		refuse("Changes require invoice collection");
	if (action.kind === "issue_credit_note") {
		if (Boolean(action.amountMinor) === Boolean(action.lines))
			refuse("Choose an amount or invoice lines");
		const ids = new Set<string>();
		for (const item of action.lines ?? []) {
			const original = source?.lines.find((l) => l.id === item.lineId);
			if (!original || ids.has(item.lineId) || item.amountMinor > original.amountMinor)
				refuse("Invalid credit line");
			ids.add(item.lineId);
		}
		const credit =
			action.amountMinor ?? action.lines?.reduce((total, l) => total + l.amountMinor, 0) ?? 0;
		if (!source || credit > source.total - source.credited)
			refuse("Credit exceeds the uncredited amount");
		if (credit > source.remaining && !action.destination)
			refuse("Select a destination for the paid portion");
		if (action.destination === "external" && !action.externalReference)
			refuse("Record the external settlement reference");
	}
	let lines = source?.lines ?? catalog;
	if (
		action.kind === "create" ||
		action.kind === "reissue" ||
		action.kind === "update" ||
		action.kind === "subscribe" ||
		action.kind === "change"
	) {
		if (
			action.kind === "update" &&
			status === "open" &&
			(action.tax ||
				action.invoiceTemplateId ||
				action.customLineItems ||
				action.addLines ||
				action.removeLines)
		)
			refuse("Reissue a finalized invoice to change lines or tax");
		if (action.kind === "reissue" && source?.status === "paid" && action.issueMethod === "draft")
			refuse("A paid correction requires finalization");
		if (
			action.kind === "reissue" &&
			source &&
			(source.credited || (source.status === "open" && source.remaining !== source.total))
		)
			refuse("Resolve existing partial payments and credits before reissue");
		if (
			action.customLineItems &&
			(action.removeLines || action.addLines || (action.kind === "create" && catalog.length))
		)
			refuse("Replacement lines cannot be combined with line adjustments");
		const remove = new Set(action.removeLines);
		if (
			remove.size !== (action.removeLines?.length ?? 0) ||
			[...remove].some((id) => !lines.some((l) => l.id === id))
		)
			refuse("Unknown or duplicate line");
		lines = action.customLineItems ?? [
			...lines.filter((l) => !l.id || !remove.has(l.id)),
			...(action.addLines ?? []),
		];
		if (
			!lines.length ||
			lines.length > 100 ||
			lines.some((l) => l.period && l.period.end < l.period.start)
		)
			refuse("Invalid invoice lines or service period");
	}
	const subtotalMinor = lines.reduce((sum, l) => sum + l.amountMinor, 0);
	if (!Number.isSafeInteger(subtotalMinor) || subtotalMinor < 0) refuse("Invalid invoice total");
	return { lines, subtotalMinor };
}

export function ageReceivables(
	rows: { currency: string; remaining: number; due: number | null }[],
	now: number,
) {
	const groups = new Map<
		string,
		{
			currency: string;
			outstanding: number;
			overdue: number;
			days1to30: number;
			days31to60: number;
			days61to90: number;
			days91plus: number;
		}
	>();
	for (const { currency, remaining, due } of rows) {
		const group = groups.get(currency) ?? {
			currency,
			outstanding: 0,
			overdue: 0,
			days1to30: 0,
			days31to60: 0,
			days61to90: 0,
			days91plus: 0,
		};
		group.outstanding += remaining;
		if (due !== null && due < now) {
			const days = Math.ceil((now - due) / 86400);
			group.overdue += remaining;
			group[
				days <= 30
					? "days1to30"
					: days <= 60
						? "days31to60"
						: days <= 90
							? "days61to90"
							: "days91plus"
			] += remaining;
		}
		groups.set(currency, group);
	}
	return [...groups.values()];
}
