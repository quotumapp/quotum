import { describe, expect, it } from "bun:test";
import {
	ageReceivables,
	composeInvoice,
	type InvoiceSource,
	invoiceAction,
} from "../../src/billing/invoicing";

const ref = { invoiceId: crypto.randomUUID(), reason: "correct order" };
const source: InvoiceSource = {
	currency: "usd",
	status: "open",
	collectionMethod: "send_invoice",
	total: 1200,
	remaining: 1200,
	credited: 0,
	lines: [
		{ id: "il_one", description: "usage", amountMinor: 900 },
		{ id: "il_two", description: "setup", amountMinor: 300 },
	],
};
describe("Invoice safeguards", () => {
	it("requires explicit settlement, a reference for offline payments, and positive minor units", () => {
		for (const payment of [
			{ mode: "external" },
			{ mode: "charge", reference: "x" },
			{ mode: "offline" },
		])
			expect(invoiceAction.safeParse({ ...ref, kind: "pay", payment }).success).toBe(false);
		expect(
			invoiceAction.safeParse({ ...ref, kind: "issue_credit_note", amountMinor: 0.5 }).success,
		).toBe(false);
		expect(
			invoiceAction.safeParse({
				kind: "start_trial",
				planKey: "pro",
				onEnd: "bill",
				reason: "test",
				durationDays: 7,
				netTermsDays: 366,
			}).success,
		).toBe(false);
	});
	it("edits only drafts and rejects automatic collection line overrides", () => {
		const change = {
			kind: "update" as const,
			...ref,
			removeLines: ["il_one"],
			addLines: [{ amountMinor: 540, description: "usage" }],
		};
		expect(() => composeInvoice(change, source)).toThrow("Reissue");
		expect(() =>
			composeInvoice(change, {
				...source,
				status: "draft",
				collectionMethod: "charge_automatically",
			}),
		).toThrow("invoice collection");
		expect(composeInvoice(change, { ...source, status: "draft" }).subtotalMinor).toBe(840);
		expect(() =>
			composeInvoice({ ...change, customLineItems: source.lines }, { ...source, status: "draft" }),
		).toThrow("Replacement");
	});
	it("rejects duplicate and excessive line credits and ambiguous destinations", () => {
		const credit = { kind: "issue_credit_note" as const, ...ref };
		const line = { lineId: "il_two", amountMinor: 200 };
		expect(() => composeInvoice({ ...credit, lines: [line, line] }, source)).toThrow(
			"Invalid credit line",
		);
		expect(() =>
			composeInvoice({ ...credit, lines: [{ ...line, amountMinor: 301 }] }, source),
		).toThrow("Invalid credit line");
		expect(() =>
			composeInvoice({ ...credit, amountMinor: 1200 }, { ...source, credited: 1 }),
		).toThrow("exceeds");
		expect(() =>
			composeInvoice({ ...credit, amountMinor: 400 }, { ...source, remaining: 399 }),
		).toThrow("destination");
		expect(() =>
			composeInvoice(
				{ ...credit, amountMinor: 400, destination: "external" },
				{ ...source, remaining: 0 },
			),
		).toThrow("reference");
	});
	it("requires paid corrections to be finalized and stops replacement of partly paid originals", () => {
		expect(() =>
			composeInvoice(
				{ ...ref, kind: "reissue", issueMethod: "draft" },
				{ ...source, status: "paid", remaining: 0 },
			),
		).toThrow("finalization");
		expect(() =>
			composeInvoice({ ...ref, kind: "reissue" }, { ...source, remaining: 500 }),
		).toThrow("partial payments");
	});
	it("keeps aging buckets separate across exact cutoffs and currencies", () => {
		const now = 200 * 86400;
		const rows = [0, 1, 30, 31, 60, 61, 90, 91].map((d) => ({
			currency: "usd",
			remaining: 5,
			due: now - d * 86400,
		}));
		const result = ageReceivables([...rows, { currency: "eur", remaining: 1, due: null }], now);
		expect(result[0]).toMatchObject({
			outstanding: 40,
			overdue: 35,
			days1to30: 10,
			days31to60: 10,
			days61to90: 10,
			days91plus: 5,
		});
		expect(result[1]).toMatchObject({ currency: "eur", outstanding: 1, overdue: 0 });
	});
});
