import { describe, expect, it } from "bun:test";
import type { StoredBuyerInvoice } from "../../../src/db/repository/buyer-invoices";
import {
	hostedInvoicePayment,
	paymentCandidate,
} from "../../../src/providers/stripe/buyer-invoice-payment";

const hosted = "https://invoice.stripe.com/i/secure";
const active = {
	is_default: true,
	invoice: "in_1",
	livemode: false,
	status: "open",
	currency: "jpy",
	amount_requested: 700,
};
const intent = {
	id: "pi_1",
	object: "payment_intent",
	livemode: false,
	customer: "cus_a",
	currency: "jpy",
	amount: 700,
	status: "requires_action",
};
const open = (params: object = {}) => ({
	...active,
	payment: { type: "payment_intent", payment_intent: { ...intent, ...params } },
});
const payments = (...data: object[]) => ({ data, has_more: false });
const payload = {
	id: "in_1",
	livemode: false,
	customer: "cus_a",
	currency: "jpy",
	status: "open",
	collection_method: "charge_automatically",
	attempt_count: 2,
	amount_paid: 300,
	amount_due: 1000,
	amount_remaining: 700,
	hosted_invoice_url: hosted,
	status_transitions: { finalized_at: 1700000000 },
	payments: payments({ status: "paid" }, open()),
};
const row: StoredBuyerInvoice = {
	id: "invoice",
	external: "in_1",
	status: "open",
	currency: "jpy",
	payload,
	paid: "300",
	reversed: "0",
	created: "t",
	updated: "u",
	paidAt: null,
	attempt: 2,
	sent: false,
	managed: false,
};
describe("hosted payment eligibility", () => {
	it("only considers a matching failure or action event, separately from delivery", () => {
		expect(paymentCandidate(row)).toBe(true);
		for (const changes of [
			{ attempt: null },
			{ attempt: 1 },
			{ managed: true },
			{ paid: "400" },
			{ external: "receipt" },
			{ status: "uncollectible" as const },
		])
			expect(paymentCandidate({ ...row, ...changes })).toBe(false);
		for (const change of [
			{ amount_remaining: 0 },
			{ amount_due: -1 },
			{ billing_reason: "subscription_update" },
			{ billing_reason: "subscription_create" },
			{ metadata: { autoTopupJobId: "private" } },
			{ status_transitions: { finalized_at: null } },
		])
			expect(paymentCandidate({ ...row, payload: { ...payload, ...change } })).toBe(false);
		const manual = { ...row, payload: { ...payload, collection_method: "send_invoice" } };
		expect(paymentCandidate(manual)).toBe(false);
		expect(paymentCandidate({ ...manual, sent: true })).toBe(true);
	});
	it("accepts a failed or authentication-required default intent for exactly the unpaid amount", () => {
		expect(hostedInvoicePayment(row, payload)).toBe(hosted);
		expect(
			hostedInvoicePayment(row, {
				...payload,
				payments: payments(open({ status: "requires_payment_method" })),
			}),
		).toBe(hosted);
	});
	it("refuses ambiguous, stale or already processing payments and unsafe redirects", () => {
		for (const status of [
			"processing",
			"requires_capture",
			"succeeded",
			"requires_confirmation",
			"canceled",
			"unknown",
		])
			expect(
				hostedInvoicePayment(row, { ...payload, payments: payments(open({ status })) }),
			).toBeNull();
		for (const bad of [
			{ customer: "cus_b" },
			{ livemode: true },
			{ currency: "usd" },
			{ amount: 1000 },
		])
			expect(hostedInvoicePayment(row, { ...payload, payments: payments(open(bad)) })).toBeNull();
		for (const invalid of [
			payments(),
			payments(open(), open()),
			payments({ status: "canceled" }),
			payments({ ...open(), invoice: "in_other" }),
			payments({ ...open(), is_default: false }),
			payments({ ...open(), payment: { type: "payment_intent", payment_intent: "pi_a" } }),
			payments({ ...open(), amount_requested: 1000 }),
		])
			expect(hostedInvoicePayment(row, { ...payload, payments: invalid })).toBeNull();
		for (const change of [
			{ collection_method: "send_invoice" },
			{ attempt_count: 1 },
			{ amount_remaining: 800 },
			{ amount_due: 1200 },
			{ billing_reason: "subscription_update" },
			{ payments: null },
			{ payments: { has_more: true, data: [open()] } },
		])
			expect(hostedInvoicePayment(row, { ...payload, ...change })).toBeNull();
		for (const hosted_invoice_url of [
			"http://invoice.stripe.com/i/token",
			"https://buyer@invoice.stripe.com/i/token",
			"https://invoice.stripe.com/i/token/pdf",
			"https://invoice.stripe.com.evil.test/i/token",
			"https://invoice.stripe.com/other",
			"invalid",
		])
			expect(hostedInvoicePayment(row, { ...payload, hosted_invoice_url })).toBeNull();
	});
});
