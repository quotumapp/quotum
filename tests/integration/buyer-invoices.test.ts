import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import {
	linkStripeCustomer,
	seedPhase3CatalogMigration,
	seedPhase3ControlCatalog,
} from "./helpers/phase3-fixtures";
import { integrationProjectReadOnlyCredential } from "./helpers/platform-fixture";

const localDescribe = describeLocalPostgres(describe, describe.skip);
let ctx: LocalPostgresContext, f: ReturnType<typeof createIntegrationApp>;
const account = "migration-stripe",
	customer = `cus_${account}`;
const root = `/v1/billing-accounts/${account}/self-service/invoices`;
const headers = () => ({ ...f.authHeaders(), "x-billing-actor": "manager" });
const send = (path: string, body?: object, h: HeadersInit = headers()) =>
	testRequest(f.app, path, {
		method: body ? "POST" : "GET",
		headers: { ...h, ...(body ? { "content-type": "application/json" } : {}) },
		body: body ? JSON.stringify(body) : undefined,
	});
const enable = (enabled = true) =>
	ctx.repository.buyerBilling
		.scope(integrationProjectContext())
		.setPermission({ action: "invoice_history", enabled }, "publisher");
async function ok(r: Response) {
	const body = await r.json();
	expect(body).toMatchObject({ success: true });
	expect(r.headers.get("cache-control")).toContain("no-store");
	return body.data;
}
const pdf = "https://invoice.stripe.com/i/secure/fresh/pdf?s=token";
const template = {
	id: "in_complete",
	object: "invoice",
	customer,
	livemode: true,
	number: "Q-103",
	currency: "jpy",
	status: "paid",
	created: 1760000000,
	collection_method: "charge_automatically",
	amount_remaining: 0,
	amount_due: 1000,
	amount_paid: 1000,
	total: 1100,
	subtotal: 1100,
	pre_payment_credit_notes_amount: 100,
	post_payment_credit_notes_amount: 0,
	total_discount_amounts: [{ amount: 100, discount: "di_internal" }],
	total_taxes: [{ amount: 100, tax_rate: "txr_internal" }],
	total_pretax_credit_amounts: [
		{ amount: 100, type: "discount" },
		{ amount: 50, type: "credit_balance_transaction" },
	],
	due_date: null,
	lines: {
		has_more: true,
		data: [
			{
				description: "Professional",
				quantity: 2,
				amount: 1100,
				period: { start: 1759999000, end: 1760001000 },
				price: { id: "price_hidden" },
				metadata: { private: true },
			},
			{ description: "https://invoice.stripe.com/secret", amount: null },
		],
	},
	invoice_pdf: "https://invoice.stripe.com/i/stale/pdf",
	hosted_invoice_url: "https://invoice.stripe.com/i/private",
	customer_email: "hidden@example.test",
	metadata: { key: "private" },
};
let live: Record<string, unknown>, calls: number, id: string;
async function seed(
	status: string,
	external: string,
	body: object,
	created = 1760000000,
	owner = account,
) {
	const [row] =
		await ctx.sql`INSERT INTO billing_invoices(project_id,customer_id,external_invoice_id,status,currency,amount_paid,provider_created_at,raw_payload)
 SELECT project_id,id,${external},${status},'jpy',${status === "paid" ? 1000 : 0},to_timestamp(${created}),${JSON.stringify(body)}::text::jsonb
 FROM customers WHERE project_id=${integrationProjectContext().projectInstanceId} AND billing_account_id=${owner} RETURNING id`;
	return String(row.id);
}
localDescribe("manager invoice history", () => {
	beforeAll(async () => {
		ctx = await createLocalPostgresContext();
	});
	afterAll(async () => {
		await ctx.sql.close();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(ctx.sql);
		await seedPhase3ControlCatalog(ctx.sql);
		await seedPhase3CatalogMigration(ctx.sql);
		await linkStripeCustomer(ctx.sql, account);
		f = createIntegrationApp(ctx);
		calls = 0;
		live = { ...template, invoice_pdf: pdf };
		Object.assign(f.stripe.client, {
			async retrieveBuyerInvoice(external: string) {
				calls++;
				expect(external).toBe("in_complete");
				return live;
			},
		});
		id = await seed("paid", "in_complete", template);
	});
	it("requires an opted-in environment, full backend key and a billing actor on each action", async () => {
		expect((await send(root)).status).toBe(403);
		await enable();
		for (const [path, body] of [
			[root, undefined],
			[`${root}/${id}`, undefined],
			[`${root}/${id}/pdf`, {}],
		] as const) {
			expect((await send(path, body, f.authHeaders())).status).toBe(400);
			expect(
				(
					await send(path, body, {
						...headers(),
						authorization: `Bearer ${integrationProjectReadOnlyCredential("acme")}`,
					})
				).status,
			).toBe(403);
			expect((await send(path.replace(account, "no-such-account"), body)).status).toBe(404);
		}
		expect((await send(`${root}?cursor=oops`)).status).toBe(400);
		expect((await send(`${root}?status=draft`)).status).toBe(400);
		expect((await send(`${root}/${id}/pdf`, { url: pdf })).status).toBe(400);
		expect(calls).toBe(0);
	});
	it("uses a stable newest-first cursor and filters issued documents, including incomplete mirrors", async () => {
		await enable();
		await seed("draft", "in_secret", {});
		const other = await seed(
			"void",
			"in_void",
			{ id: "in_void", customer, livemode: true },
			1759999999,
		);
		await seed("open", "in_other", { id: "in_other", customer: "cus_other", livemode: true });
		await seed("paid", "in_test", { id: "in_test", customer, livemode: false });
		const first = await ok(await send(`${root}?limit=1`));
		expect(first.items.map((row: { id: string }) => row.id)).toEqual([id]);
		expect(JSON.stringify(first)).not.toMatch(
			/https:|invoice_pdf|private|cus_|in_complete|lines|price_|@/,
		);
		const second = await ok(await send(`${root}?limit=1&cursor=${first.nextCursor}`));
		expect(second.nextCursor).toBeNull();
		expect(second.items).toMatchObject([
			{ id: other, status: "void", totalMinor: null, amountRemainingMinor: null },
		]);
		expect((await ok(await send(`${root}?status=paid`))).items).toHaveLength(1);
		const sparse = await ok(await send(`${root}/${other}`));
		expect(sparse).toMatchObject({
			taxMinor: null,
			discountMinor: null,
			lines: [],
			linesTruncated: true,
		});
		expect(calls).toBe(0);
	});
	it("keeps all provider identifiers, URLs and internal metadata outside summary and detail", async () => {
		await enable();
		const detail = await ok(await send(`${root}/${id}`));
		expect(detail).toMatchObject({
			id,
			number: "Q-103",
			currency: "jpy",
			amountPaidMinor: 1000,
			totalMinor: 1100,
			amountRemainingMinor: 0,
			discountMinor: 100,
			taxMinor: 100,
			creditNoteMinor: 100,
			creditBalanceMinor: 50,
			canDownloadPdf: true,
			linesTruncated: true,
		});
		expect(detail.lines).toMatchObject([
			{ description: "Professional", amountMinor: 1100, quantity: 2 },
			{ description: null, amountMinor: null },
		]);
		expect(JSON.stringify(detail)).not.toMatch(
			/https:|invoice_pdf|private|cus_|in_complete|di_internal|price_|txr_|@/,
		);
		expect(calls).toBe(0);
		expect(await ok(await send(`${root}/${id}/pdf`, {}))).toEqual({ url: pdf });
		expect(calls).toBe(1);
	});
	it("rechecks the customer and connection, blocks unavailable PDFs and stale provider links", async () => {
		await enable();
		const path = `${root}/${id}/pdf`;
		for (const changes of [
			{ id: "in_other" },
			{ customer: "cus_other" },
			{ livemode: false },
			{ status: "draft" },
			{ status: "open" },
			{ currency: "usd" },
			{ invoice_pdf: null },
			{ invoice_pdf: "https://invoice.stripe.com.evil.test/i/foo/pdf" },
			{ invoice_pdf: "https://invoice.stripe.com/i/foo" },
			{ invoice_pdf: "https://buyer@invoice.stripe.com/i/foo/pdf" },
		]) {
			live = { ...template, invoice_pdf: pdf, ...changes };
			const r = await send(path, {});
			expect(r.status).toBe(409);
			expect(await r.text()).not.toContain("https:");
		}
		await ctx.sql`UPDATE provider_customers SET provider_account_id='acct_changed' WHERE external_customer_id=${customer}`;
		expect((await send(path, {})).status).toBe(409);
	});
	it("refuses PDFs for open or uncollectible invoices and never publishes draft invoices", async () => {
		await enable();
		for (const status of ["open", "uncollectible", "draft"]) {
			const target = await seed(status, `in_${status}`, {
				...template,
				id: `in_${status}`,
				status,
				amount_remaining: 900,
				amount_paid: 100,
			});
			const res = await send(`${root}/${target}`);
			if (status === "draft") expect(res.status).toBe(404);
			else expect((await ok(res)).canDownloadPdf).toBe(false);
			expect((await send(`${root}/${target}/pdf`, {})).status).toBe(
				status === "draft" ? 404 : status === "open" ? 403 : 409,
			);
		}
		expect(calls).toBe(0);
	});
	it("isolates another existing customer, erased accounts and the wrong environment", async () => {
		await enable();
		await linkStripeCustomer(ctx.sql, "foreign");
		const foreign = await seed(
			"paid",
			"in_foreign",
			{ ...template, customer: "cus_foreign", id: "in_foreign" },
			1760000000,
			"foreign",
		);
		const wrong = await seed("paid", "in_other_mode", {
			...template,
			livemode: false,
			id: "in_other_mode",
		});
		for (const target of [foreign, wrong]) {
			expect((await send(`${root}/${target}`)).status).toBe(404);
			expect((await send(`${root}/${target}/pdf`, {})).status).toBe(404);
		}
		expect((await ok(await send(root))).items).toHaveLength(1);
		await ctx.sql`UPDATE customers SET erased_at=now() WHERE billing_account_id=${account}`;
		expect((await send(`${root}/${id}/pdf`, {})).status).toBe(404);
		expect(calls).toBe(0);
	});
	it("keeps historical receipts readable, with no stale fields or impossible PDFs", async () => {
		await enable();
		const topup = await seed("paid", "receipt_topup", { source: "auto_topup" });
		await ctx.sql`UPDATE billing_invoices SET ar='{"remaining":299,"due":1760000000}' WHERE id=${topup}`;
		expect(await ok(await send(`${root}/${topup}`))).toMatchObject({
			amountPaidMinor: 1000,
			amountRemainingMinor: null,
			dueAt: null,
			canDownloadPdf: false,
		});
		expect((await send(`${root}/${topup}/pdf`, {})).status).toBe(409);
		const zero = await seed("void", "in_zero", {
			id: "in_zero",
			amount_remaining: 0,
			due_date: 1760000000,
			total_tax_amounts: [],
			total_discount_amounts: [null],
			total_pretax_credit_amounts: [{ type: "unsupported", amount: 5 }],
			lines: { has_more: false, data: [] },
		});
		expect(await ok(await send(`${root}/${zero}`))).toMatchObject({
			amountRemainingMinor: 0,
			dueAt: new Date(1760000000000).toISOString(),
			taxMinor: 0,
			discountMinor: null,
			creditBalanceMinor: null,
			linesTruncated: false,
			canDownloadPdf: true,
		});
		expect(calls).toBe(0);
	});
	it("preserves Checkout and subscription receipts without projecting their unrelated payload fields", async () => {
		await enable();
		const checkout = {
			...template,
			id: "cs_purchase",
			object: "checkout.session",
			status: "complete",
			number: "wrong",
			total: 99,
		};
		const subscription = {
			...checkout,
			id: "sub_verified",
			object: "subscription",
			status: "active",
		};
		const receipt = await seed("paid", "cs_purchase", checkout);
		const verified = await seed("paid", "in_verified", subscription);
		await seed("paid", "cs_other", { ...checkout, id: "cs_other", customer: "cus_other" });
		await seed("paid", "in_wrong_mode", { ...subscription, livemode: false });
		await seed("paid", "in_wrong_id", template);
		await seed("paid", "in_wrong_status", { ...template, id: "in_wrong_status", status: "draft" });
		const { items } = await ok(await send(root));
		expect(items).toHaveLength(3);
		expect(items.map((item: { id: string }) => item.id)).toContain(receipt);
		for (const target of [receipt, verified]) {
			const detail = await ok(await send(`${root}/${target}`));
			expect(detail).toMatchObject({
				status: "paid",
				currency: "jpy",
				amountPaidMinor: 1000,
				number: null,
				totalMinor: null,
				lines: [],
				canDownloadPdf: target === verified,
			});
			expect(JSON.stringify(detail)).not.toMatch(
				/cs_purchase|sub_verified|wrong|Professional|stripe\.com/,
			);
		}
		expect((await send(`${root}/${receipt}/pdf`, {})).status).toBe(409);
		expect(calls).toBe(0);
		Object.assign(f.stripe.client, {
			async retrieveBuyerInvoice(external: string) {
				expect(external).toBe("in_verified");
				return { ...live, id: external };
			},
		});
		expect(await ok(await send(`${root}/${verified}/pdf`, {}))).toEqual({ url: pdf });
	});

	it("never leaks a provider error, changed permission revision or concurrent invoice update", async () => {
		await enable();
		const path = `${root}/${id}/pdf`;
		Object.assign(f.stripe.client, {
			async retrieveBuyerInvoice() {
				throw new Error(pdf);
			},
		});
		const r = await send(path, {});
		expect(r.status).toBe(503);
		expect(await r.text()).not.toContain("https:");
		Object.assign(f.stripe.client, {
			async retrieveBuyerInvoice() {
				await enable(false);
				await enable();
				return live;
			},
		});
		expect((await send(path, {})).status).toBe(409);
		Object.assign(f.stripe.client, {
			async retrieveBuyerInvoice() {
				await ctx.sql`UPDATE billing_invoices SET updated_at=updated_at+interval '1 second' WHERE id=${id}`;
				return live;
			},
		});
		expect((await send(path, {})).status).toBe(409);
	});

	it("requires invoice history and a configured invoice mirror, and never restores payment permission implicitly", async () => {
		const store = ctx.repository.buyerBilling.scope(integrationProjectContext());
		const allow = { action: "invoice_payments", enabled: true } as const;
		await expect(store.setPermission(allow, "publisher", true)).rejects.toThrow("history");
		await enable();
		await expect(store.setPermission(allow, "publisher", false)).rejects.toThrow("mirror");
		await store.setPermission(allow, "publisher", true);
		expect(await store.permissions(true)).toContainEqual({ ...allow, available: true });
		await enable(false);
		await enable();
		expect(await store.permissions(true)).toContainEqual({
			...allow,
			available: true,
			enabled: false,
		});
	});
	it("verifies the live outstanding invoice on each explicit action, including unpaid PDFs", async () => {
		const project = integrationProjectContext();
		const store = ctx.repository.buyerBilling.scope(project);
		f = createIntegrationApp({
			...ctx,
			env: { ...ctx.env, invoiceProjects: [project.projectInstanceId] },
		});
		await enable();
		const open = {
			...template,
			status: "open",
			collection_method: "send_invoice",
			attempt_count: 0,
			amount_due: 1000,
			amount_paid: 100,
			amount_remaining: 900,
			hosted_invoice_url: "https://invoice.stripe.com/i/stale",
			status_transitions: { finalized_at: 1760000000 },
			payments: { has_more: false, data: [] },
		};
		const url = "https://invoice.stripe.com/i/fresh";
		live = { ...open, invoice_pdf: pdf, hosted_invoice_url: url };
		await ctx.sql`UPDATE billing_invoices SET amount_paid=100,status='open',raw_payload=${JSON.stringify(open)}::text::jsonb WHERE id=${id}`;
		const path = `${root}/${id}`;
		const pay = `${path}/payment-link`;
		Object.assign(f.stripe.client, {
			async retrieveBuyerInvoice() {
				calls++;
				return live;
			},
		});
		expect((await send(pay, {})).status).toBe(403);
		await store.setPermission({ action: "invoice_payments", enabled: true }, "publisher", true);
		expect((await send(pay, {})).status).toBe(409);
		expect((await send(`${path}/pdf`, {})).status).toBe(409);
		expect(calls).toBe(0);
		await ctx.sql`INSERT INTO buyer_invoice_payment_signals(project_id,invoice_id,provider_customer_id,sent)
 SELECT project_id,${id},id,true FROM provider_customers WHERE external_customer_id=${customer}`;
		expect((await send(pay, { amount: 1 })).status).toBe(400);
		expect((await send(pay, {}, f.authHeaders())).status).toBe(400);
		const detail = await ok(await send(path));
		expect(detail).toMatchObject({ canPay: true, canDownloadPdf: true, amountRemainingMinor: 900 });
		expect(JSON.stringify(detail)).not.toContain("stripe.com");
		expect(await ok(await send(pay, {}))).toEqual({ url });
		expect(await ok(await send(`${path}/pdf`, {}))).toEqual({ url: pdf });
		expect(calls).toBe(3);
		for (const change of [
			{ amount_remaining: 899 },
			{ amount_paid: 200 },
			{ customer: "cus_wrong" },
			{ status: "paid" },
			{ livemode: false },
			{ currency: "usd" },
			{ hosted_invoice_url: null },
			{ hosted_invoice_url: "https://invoice.stripe.com.evil.test/i/private" },
			{ payments: { has_more: true, data: [] } },
		]) {
			live = { ...open, ...change };
			expect((await send(pay, {})).status).toBe(409);
			expect((await ok(await send(path))).canPay).toBe(false);
		}
		live = { ...open, hosted_invoice_url: url };
		Object.assign(f.stripe.client, {
			async retrieveBuyerInvoice() {
				await store.setPermission({ action: "invoice_payments", enabled: false }, "publisher");
				return live;
			},
		});
		expect((await send(pay, {})).status).toBe(403);
		expect((await send(`${path}/pdf`, {})).status).toBe(403);
		expect((await ok(await send(path))).canDownloadPdf).toBe(false);
	});

	it("rechecks permission and refuses an invoice after concurrent unlink or revocation", async () => {
		await enable();
		Object.assign(f.stripe.client, {
			async retrieveBuyerInvoice() {
				await enable(false);
				return live;
			},
		});
		expect((await send(`${root}/${id}/pdf`, {})).status).toBe(403);
		await enable();
		Object.assign(f.stripe.client, {
			async retrieveBuyerInvoice() {
				await ctx.sql`DELETE FROM provider_customers WHERE external_customer_id=${customer}`;
				return live;
			},
		});
		expect((await send(`${root}/${id}/pdf`, {})).status).toBe(404);
	});
});
