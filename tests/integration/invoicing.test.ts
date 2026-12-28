import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type Stripe from "stripe";
import type { InvoiceAction } from "../../src/billing/invoicing";
import { PlanGrantRepository } from "../../src/db/repository/plan-grants";
import type { TransactionalQueryExecutor } from "../../src/db/repository/types";
import type { RuntimeConnectionResolver } from "../../src/projects/connections";
import { maintainInvoices } from "../../src/providers/stripe/invoice-maintenance";
import { StripeInvoicing } from "../../src/providers/stripe/invoicing";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import { seedPhase3ControlCatalog } from "./helpers/phase3-fixtures";

const project = integrationProjectContext();
const pid = project.projectInstanceId;
const account = "ar-merchant";
function invoice(id: string, status = "open") {
	return {
		id,
		object: "invoice",
		hosted_invoice_url: "https://invoice.stripe.com/synthetic",
		invoice_pdf: "https://invoice.stripe.com/synthetic.pdf",
		number: `INV-${id}`,
		customer: "cus_a",
		collection_method: "send_invoice",
		currency: "usd",
		created: 1700000000,
		amount_due: 1200,
		total: 1200,
		subtotal: 1200,
		amount_remaining: 1200,
		amount_paid: 0,
		status,
		status_transitions: { paid_at: null as number | null, finalized_at: 1700000001 },
		due_date: 1700000002,
		metadata: {},
		pre_payment_credit_notes_amount: 0,
		post_payment_credit_notes_amount: 0,
		lines: { has_more: false, data: [{ id: "il_1", amount: 1200, description: "Service" }] },
		automatic_tax: { enabled: false },
		default_tax_rates: [],
		payment_settings: {},
		attempt_count: 0,
	};
}
describeLocalPostgres(describe, describe.skip)("Stripe receivables", () => {
	let context: LocalPostgresContext;
	let service: StripeInvoicing;
	const invoices = new Map<string, ReturnType<typeof invoice>>();
	const calls: string[] = [];
	const customer = { id: "cus_a", balance: 0, email: "test@example.com", invoice_settings: {} };
	const notes: { id: string; invoice: string; amount: number; status: string }[] = [];
	let lostPaymentResponse = false;
	const stripe = {
		invoiceRenderingTemplates: {
			retrieve: async (id: string) => ({ id, nickname: "Custom", status: "active", version: 2 }),
		},
		taxRates: { retrieve: async (id: string) => ({ id, active: true }) },
		subscriptions: {
			create: async (input: Stripe.SubscriptionCreateParams) => {
				expect(input.collection_method).toBe("send_invoice");
				expect(input.days_until_due).toBe(45);
				calls.push("subscribe");
				invoices.set("in_trial", invoice("in_trial", "draft"));
				return { id: "sub_trial", latest_invoice: "in_trial" };
			},
		},
		customers: { retrieve: async () => customer },
		invoices: {
			retrieve: async (id: string) => structuredClone(invoices.get(id)),
			createPreview: async () => ({
				total: 1200,
				lines: { data: [{ amount: 1200, description: "Monthly plan" }] },
			}),
			update: async (id: string) => invoices.get(id),
			voidInvoice: async (id: string) => {
				calls.push("void");
				const i = invoices.get(id);
				if (!i) throw new Error("Unknown invoice");
				i.status = "void";
				return i;
			},
			create: async () => {
				calls.push("create");
				const draft = invoice("in_new", "draft");
				invoices.set(draft.id, draft);
				return draft;
			},
			addLines: async () => calls.push("add"),
			finalizeInvoice: async (id: string) => {
				calls.push("finalize");
				const i = invoices.get(id);
				if (!i) throw new Error("Unknown invoice");
				i.status = customer.balance ? "paid" : "open";
				i.amount_remaining += customer.balance;
				customer.balance = 0;
				return i;
			},
			sendInvoice: async () => calls.push("send"),
			pay: async (id: string, params: Stripe.InvoicePayParams) => {
				calls.push(params.paid_out_of_band ? "external" : "charge");
				const i = invoices.get(id);
				if (!i) throw new Error("Unknown invoice");
				i.amount_paid = i.amount_remaining;
				i.amount_remaining = 0;
				i.status = "paid";
				i.status_transitions.paid_at = 1700000003;
				if (lostPaymentResponse) throw new Error("Response lost");
				return i;
			},
		},
		creditNotes: {
			list: ({ invoice }: { invoice: string }) => ({
				autoPagingToArray: async () => notes.filter((n) => n.invoice === invoice),
			}),
			preview: async ({ amount }: { amount: number }) => ({ amount, post_payment_amount: amount }),
			create: async (input: Stripe.CreditNoteCreateParams) => {
				calls.push("credit");
				customer.balance -= input.credit_amount ?? 0;
				const i = invoices.get(input.invoice);
				if (!i) throw new Error("Unknown invoice");
				i.post_payment_credit_notes_amount += input.amount ?? 0;
				const note = {
					id: "cn_1",
					invoice: input.invoice,
					amount: input.amount ?? 0,
					status: "issued",
				};
				notes.push(note);
				return note;
			},
		},
	};
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});
	afterAll(async () => {
		await context.sql.close();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
		invoices.clear();
		notes.length = 0;
		calls.length = 0;
		lostPaymentResponse = false;
		customer.balance = 0;
		const resolver = {
			resolve: async () => ({
				accountIdentity: "acct_ar",
				versionId: "11111111-1111-4111-8111-111111111111",
				taxMode: "disabled",
			}),
		};
		service = new StripeInvoicing(
			context.db as unknown as TransactionalQueryExecutor,
			resolver as unknown as RuntimeConnectionResolver,
			[pid],
			() => stripe as unknown as Stripe,
		);
		await context.sql`INSERT INTO customers(project_id,billing_account_id) VALUES(${pid},${account})`;
		const owner = await service.repo.owner(pid, account, "acct_ar");
		await service.repo.link(pid, owner, "acct_ar", "cus_a");
		invoices.set("in_a", invoice("in_a"));
		await service.sync(pid, { ...owner, external: "cus_a" }, stripe as unknown as Stripe, "in_a");
	});
	const list = () => service.repo.list(pid, { billingAccountId: account, limit: 5 });
	async function perform(action: InvoiceAction, key: string) {
		const { preview } = await service.review(project, account, action);
		const execute = () =>
			service.execute(project, account, action, preview.previewToken, key, "merchant");
		const receipt = await execute();
		expect(receipt.status).toBe("succeeded");
		expect((await execute()).id).toBe(receipt.id);
	}
	it("bills a no-card trial once after expiry, using the reviewed terms", async () => {
		const sql = context.sql;
		await seedPhase3ControlCatalog(sql);
		await sql`INSERT INTO plans(project_id,key,name) VALUES(${pid},'ar','AR')`;
		await sql`INSERT INTO plan_versions(project_id,plan_id,catalog_revision_id,version,status,currency,base_amount_minor,billing_interval) SELECT p.project_id,p.id,r.id,1,'published','USD',1200,'month' FROM plans p JOIN catalog_revisions r ON r.project_id=p.project_id WHERE p.key='ar'`;
		await sql`UPDATE plans p SET active_version_id=v.id FROM plan_versions v WHERE v.plan_id=p.id AND p.key='ar'`;
		await sql`INSERT INTO price_components(project_id,plan_version_id,key,component_kind,charge_timing,currency,unit_amount_minor,billing_units,billing_interval,minimum_quantity,maximum_quantity) SELECT project_id,active_version_id,'base','base','in_advance','USD',1200,1,'month',1,1 FROM plans WHERE key='ar'`;
		await sql`INSERT INTO provider_price_bindings(project_id,price_component_id,store_product_id,provider,channel,status) SELECT pc.project_id,pc.id,sp.id,'stripe','web','published' FROM price_components pc JOIN store_products sp ON sp.project_id=pc.project_id WHERE sp.external_price_id='price_premium_monthly'`;
		await perform(
			{
				kind: "start_trial",
				planKey: "ar",
				onEnd: "bill",
				reason: "approved",
				durationDays: 3,
				netTermsDays: 45,
			},
			"trial",
		);
		await maintainInvoices(service, context.projectContextResolver);
		expect(calls).toEqual([]);
		await sql`UPDATE plan_grants SET starts_at=starts_at-interval '5 days',ends_at=ends_at-interval '5 days' WHERE origin='trial'`;
		await new PlanGrantRepository(service.database).reconcilePlanGrants(10);
		await maintainInvoices(service, context.projectContextResolver);
		await maintainInvoices(service, context.projectContextResolver);
		expect(
			(
				await sql`SELECT invoice_conversion->>'status' AS status FROM plan_grants WHERE origin='trial'`
			)[0].status,
		).toBe("converted");
		expect(calls).toEqual(["subscribe", "finalize", "send"]);
	});
	it("requires an operator and executes a reviewed invoice through the HTTP contract", async () => {
		const { app, authHeaders } = createIntegrationApp({
			env: context.env,
			repository: context.repository,
			invoicing: service,
		});
		const headers = new Headers(authHeaders());
		expect((await testRequest(app, "/v1/admin/invoices", { headers })).status).toBe(403);
		headers.set("X-Billing-Operator-Key", context.env.operatorApiKey ?? "");
		const read = await testRequest(app, "/v1/admin/invoices", { headers });
		expect(read.status).toBe(200);
		expect((await read.json()).data).toMatchObject({
			invoicingEnabled: true,
			items: [{ billingAccountId: account }],
		});
		const path = `/v1/admin/billing-accounts/${account}/invoice-actions`;
		const action = {
			kind: "create",
			reason: "test",
			currency: "usd",
			addLines: [{ amountMinor: 1200, description: "Service" }],
		};
		headers.set("Content-Type", "application/json");
		const response = await testRequest(app, `${path}/preview`, {
			headers,
			method: "POST",
			body: JSON.stringify({ action }),
		});
		expect(response.status).toBe(200);
		const previewToken = (await response.json()).data.previewToken;
		headers.set("Idempotency-Key", "merchant-test");
		headers.set("X-Billing-Actor", "http-operator");
		const receipt = await testRequest(app, path, {
			headers,
			method: "POST",
			body: JSON.stringify({ action, previewToken }),
		});
		expect(receipt.status).toBe(200);
		expect((await receipt.json()).data.status).toBe("succeeded");
		expect(calls).toEqual(["create", "add"]);
	});
	it("previews an isolated draft, finalizes, sends and replays without duplicate delivery", async () => {
		await perform(
			{
				kind: "create",
				reason: "services",
				currency: "usd",
				addLines: [{ amountMinor: 1200, description: "Service" }],
				issueMethod: "send",
			},
			"create",
		);
		expect(calls).toEqual(["create", "add", "finalize", "send"]);
		expect((await list()).items.length).toBe(2);
	});
	it("keeps external settlement distinct from charging and mirrors credit history", async () => {
		const before = await list();
		expect(before.summary[0]?.days91plus).toBe(1200);
		expect(JSON.stringify(before)).not.toContain("invoice.stripe.com");
		const id = before.items[0]?.id ?? "";
		await perform(
			{
				kind: "pay",
				invoiceId: id,
				reason: "wire",
				payment: { mode: "external", reference: "wire_1" },
			},
			"paid",
		);
		await perform(
			{
				kind: "issue_credit_note",
				invoiceId: id,
				reason: "discount",
				amountMinor: 300,
				destination: "balance",
			},
			"credit",
		);
		const after = await list();
		expect(after.summary).toEqual([]);
		expect(after.items[0]?.history).toHaveLength(2);
		expect(after.items[0]?.details.credits).toHaveLength(1);
		expect(calls).toEqual(["external", "credit"]);
	});
	it("credits a paid replacement once and never issues a second charge", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		await perform(
			{ kind: "pay", invoiceId, reason: "collect", payment: { mode: "charge" } },
			"paid",
		);
		await perform({ kind: "reissue", invoiceId, reason: "new memo", memo: "corrected" }, "replace");
		expect(calls).toEqual(["charge", "create", "add", "credit", "finalize"]);
		expect((await list()).summary).toEqual([]);
	});
	it("reviews a template and rate, edits a draft and voids the issued invoice", async () => {
		const create: InvoiceAction = {
			kind: "create",
			currency: "usd",
			reason: "template review",
			invoiceTemplateId: "inr_t",
			tax: { mode: "rate", rateId: "txr_demo" },
			addLines: [{ description: "Service", amountMinor: 1200 }],
		};
		const { preview } = await service.review(project, account, create);
		expect(preview).toMatchObject({
			template: { id: "inr_t", version: 2 },
			automaticTax: false,
			taxRateIds: ["txr_demo"],
		});
		await perform(create, "draft");
		const invoiceId = (await list()).items.find((i) => i.status === "draft")?.id ?? "";
		await perform({ kind: "update", invoiceId, reason: "reference", memo: "PO 123" }, "edit");
		await perform({ kind: "finalize", invoiceId, reason: "approve" }, "approve");
		await perform({ kind: "void", invoiceId, reason: "cancel" }, "cancel");
		expect(calls).toEqual(["create", "add", "finalize", "void"]);
		expect((await list()).items.find((i) => i.id === invoiceId)?.status).toBe("void");
	});
	it("never charges twice on an ambiguous payment response", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		const action: InvoiceAction = {
			kind: "pay",
			invoiceId,
			reason: "charge",
			payment: { mode: "charge" },
		};
		const { preview } = await service.review(project, account, action);
		lostPaymentResponse = true;
		const run = () =>
			service.execute(project, account, action, preview.previewToken, "timeout", "merchant");
		expect((await run()).status).toBe("reconciling");
		expect((await run()).status).toBe("reconciling");
		expect(calls).toEqual(["charge"]);
	});
	it("rejects stale previews, account mismatches and disabled environments before writing", async () => {
		const id = (await list()).items[0]?.id ?? "";
		const action: InvoiceAction = {
			kind: "pay",
			invoiceId: id,
			reason: "wire",
			payment: { mode: "external", reference: "wire_2" },
		};
		const review = await service.review(project, account, action);
		invoices.set("in_a", { ...invoice("in_a"), amount_remaining: 1000 });
		await expect(
			service.execute(project, account, action, review.preview.previewToken, "stale", "merchant"),
		).rejects.toThrow("preview changed");
		await expect(service.review(project, "other", action)).rejects.toThrow("not found");
		await expect(
			service.review({ ...project, projectInstanceId: crypto.randomUUID() }, account, action),
		).rejects.toThrow("disabled");
		expect(calls).toEqual([]);
	});
});
