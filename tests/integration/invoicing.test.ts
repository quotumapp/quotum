import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import Stripe from "stripe";
import type { InvoiceAction } from "../../src/billing/invoicing";
import { reconcileProviderOperation } from "../../src/billing/provider-operations";
import { PlanGrantRepository } from "../../src/db/repository/plan-grants";
import type { TransactionalQueryExecutor } from "../../src/db/repository/types";
import type { RuntimeConnectionResolver } from "../../src/projects/connections";
import { buyerInvoice } from "../../src/providers/stripe/buyer-invoices";
import {
	maintainInvoices,
	observeInvoiceEvent,
	recoverInvoice,
} from "../../src/providers/stripe/invoice-maintenance";

import { StripeInvoicing } from "../../src/providers/stripe/invoicing";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import { subscribeToEveryEvent } from "./helpers/domain-event-fixtures";
import {
	stripeSubscriptionItemObject,
	stripeSubscriptionObject,
} from "./helpers/fake-provider-clients";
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
	const customer = {
		id: "cus_a",
		balance: 0,
		email: "test@example.com",
		address: { country: "US", state: null },
		invoice_settings: {},
	};
	const notes: { id: string; invoice: string; amount: number; status: string }[] = [];
	let lostPaymentResponse = false;
	let lostSendResponse = false;
	let lostFinalizeResponse = false;
	const prorations: (number | undefined)[] = [];
	let authenticationRequired = false;
	let taxMode = "disabled";
	const price = {
		id: "price_premium_monthly",
		product: "prod_stripe_premium",
		recurring: { interval: "month" as const, interval_count: 1 },
		currency: "usd",
	};
	let metadata: Record<string, string> = {};
	const stripe = {
		prices: { retrieve: async () => price },
		paymentMethods: {
			retrieve: async (id: string) => ({ id, customer: id === "pm_a" ? "cus_a" : "cus_b" }),
		},
		invoiceRenderingTemplates: {
			list: () => ({
				autoPagingToArray: async () => [
					{ id: "live", status: "active", nickname: "Q", version: 1 },
					{ id: "old", status: "archived", nickname: "Q", version: 2 },
				],
			}),
			retrieve: async (id: string) => ({
				id,
				nickname: "Custom",
				status: id === "old" ? "archived" : "active",
				version: 2,
			}),
		},
		taxRates: { retrieve: async (id: string) => ({ id, active: true }) },
		subscriptions: {
			retrieve: async (id: string) =>
				stripeSubscriptionObject({
					id,
					customer: "cus_a",
					metadata,
					collection_method: "send_invoice",
					default_tax_rates: [{ id: "txr_original" }],
					automatic_tax: { enabled: false },
					items: {
						data: [
							stripeSubscriptionItemObject({
								price: { ...price, unit_amount_decimal: Stripe.Decimal.from("1200") },
								quantity: 1,
								current_period_start: Math.floor(Date.now() / 1000) - 3600,
								current_period_end: Math.floor(Date.now() / 1000) + 3600,
							}),
						],
						has_more: false,
					},
				}),
			update: async (id: string, input: Stripe.SubscriptionUpdateParams) => {
				expect(input.proration_behavior).toBe("none");
				calls.push("change");
				metadata = input.metadata as Record<string, string>;
				return { id };
			},
			create: async (input: Stripe.SubscriptionCreateParams) => {
				expect(input.collection_method).toBe("send_invoice");
				expect(input.days_until_due).toBe(45);
				metadata = input.metadata as Record<string, string>;
				calls.push("subscribe");
				invoices.set("in_trial", {
					...invoice("in_trial", "draft"),
					...{
						parent: { subscription_details: { subscription: "sub_trial" } },
						billing_reason: "subscription_create",
					},
				});
				return { id: "sub_trial", latest_invoice: "in_trial" };
			},
		},
		customers: {
			listTaxIds: () => ({
				autoPagingToArray: async () => [{ type: "eu_vat", value: "FR001234" }],
			}),
			create: async () => ({ id: "cus_new" }),
			retrieve: async () => customer,
			update: async () => {
				calls.push("details");
				return customer;
			},
			createTaxId: async () => {
				calls.push("tax");
				return { id: "txi_a" };
			},
		},
		invoices: {
			retrieve: async (id: string) => structuredClone(invoices.get(id)),
			removeLines: async () => calls.push("remove"),
			createPreview: async ({
				subscription,
				subscription_details,
				discounts,
			}: Stripe.InvoiceCreatePreviewParams) => {
				if (subscription) prorations.push(subscription_details?.proration_date);
				if (!subscription_details) expect(discounts).toBe("");
				return {
					automatic_tax: { status: "complete" },
					total: 1200,
					lines: {
						data: [
							{
								amount: 1200,
								description: "Monthly plan",
								parent: { subscription_item_details: { proration: true } },
							},
							...(subscription
								? [
										{
											amount: 1200,
											description: "Next renewal",
											parent: { subscription_item_details: { proration: false } },
										},
									]
								: []),
						],
					},
				};
			},
			update: async (id: string) => invoices.get(id),
			voidInvoice: async (id: string) => {
				calls.push("void");
				const i = invoices.get(id);
				if (!i) throw new Error("Unknown invoice");
				i.status = "void";
				return i;
			},
			create: async (input: Stripe.InvoiceCreateParams) => {
				expect(input.discounts).toBe("");
				calls.push("create");
				const draft = invoice("in_new", "draft");
				draft.metadata = input.metadata ?? {};
				invoices.set(draft.id, draft);
				return draft;
			},
			addLines: async () => calls.push("add"),
			finalizeInvoice: async (id: string) => {
				calls.push("finalize");
				const i = invoices.get(id);
				if (!i) throw new Error("Unknown invoice");
				Object.assign(i, { starting_balance: customer.balance, ending_balance: 0 });
				i.status = customer.balance ? "paid" : "open";
				i.amount_remaining += customer.balance;
				customer.balance = 0;
				if (lostFinalizeResponse) throw new Error("Finalization response lost");
				return i;
			},
			sendInvoice: async () => {
				calls.push("send");
				if (lostSendResponse) throw new Error("Delivery response lost");
			},
			pay: async (id: string, params: Stripe.InvoicePayParams) => {
				calls.push(params.paid_out_of_band ? "external" : "charge");
				if (authenticationRequired)
					throw new Stripe.errors.StripeCardError({
						code: "authentication_required",
						message: "Authentication required",
						type: "card_error",
					});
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
			retrieve: async (id: string) => ({
				...notes.find((n) => n.id === id),
				customer: "cus_a",
				currency: "usd",
				customer_balance_transaction: "cbtxn_fixture",
			}),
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
		await subscribeToEveryEvent(context.sql, pid);
		invoices.clear();
		notes.length = 0;
		calls.length = 0;
		lostPaymentResponse = false;
		lostSendResponse = false;
		lostFinalizeResponse = false;
		prorations.length = 0;
		authenticationRequired = false;
		taxMode = "disabled";
		customer.balance = 0;
		customer.email = "test@example.com";
		const resolver = {
			resolve: async () => ({
				accountIdentity: "acct_ar",
				versionId: "11111111-1111-4111-8111-111111111111",
				taxMode,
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
	it("keeps verified delivery and current attempt evidence across refreshes and replay, scoped to the Stripe link", async () => {
		const livemode = project.environment === "production";
		const emit = (type: string, attempt_count = 0, mode = livemode) =>
			observeInvoiceEvent(service, project, {
				type,
				livemode: mode,
				data: { object: { id: "in_a", customer: "cus_a", attempt_count } },
			});
		const signals = async () =>
			context.sql`SELECT sent,attempt FROM buyer_invoice_payment_signals WHERE project_id=${pid}`;
		invoices.set("in_a", Object.assign(invoice("in_a"), { livemode }));
		await emit("invoice.updated");
		await emit("invoice.sent", 0, !livemode);
		await emit("invoice.payment_failed");
		expect(await signals()).toHaveLength(0);
		await emit("invoice.sent");
		await emit("invoice.sent");
		await emit("invoice.updated");
		expect([...(await signals())]).toEqual([{ sent: true, attempt: null }]);
		invoices.set(
			"in_a",
			Object.assign(invoice("in_a"), {
				livemode,
				collection_method: "charge_automatically",
				attempt_count: 2,
			}),
		);
		await emit("invoice.payment_failed", 1);
		expect([...(await signals())]).toEqual([{ sent: true, attempt: null }]);
		await emit("invoice.payment_action_required", 2);
		expect([...(await signals())]).toEqual([{ sent: true, attempt: 2 }]);
		invoices.set(
			"in_a",
			Object.assign(invoice("in_a"), {
				livemode,
				collection_method: "charge_automatically",
				attempt_count: 3,
			}),
		);
		await emit("invoice.payment_failed", 3);
		await emit("invoice.payment_action_required", 2);
		expect([...(await signals())]).toEqual([{ sent: true, attempt: 3 }]);
		await context.sql`DELETE FROM provider_customers WHERE project_id=${pid} AND provider='stripe' AND external_customer_id='cus_a'`;
		expect(await signals()).toHaveLength(0);
	});

	it("requires the verified automatic failure and stops offering payment during processing or after settlement", async () => {
		const livemode = project.environment === "production";
		const store = context.repository.buyerBilling.scope(project);
		await store.setPermission({ action: "invoice_history", enabled: true }, "publisher", true);
		await store.setPermission({ action: "invoice_payments", enabled: true }, "publisher", true);
		const id = (await list()).items[0]?.id ?? "";
		const hosted = "https://invoice.stripe.com/i/receipt";
		const automatic = Object.assign(invoice("in_a"), {
			livemode,
			collection_method: "charge_automatically",
			billing_reason: "subscription_cycle",
			attempted: true,
			attempt_count: 2,
			hosted_invoice_url: hosted,
			invoice_pdf: "https://invoice.stripe.com/i/receipt/pdf",
		});
		invoices.set("in_a", automatic);
		const emit = (type: string) =>
			observeInvoiceEvent(service, project, {
				type,
				livemode,
				data: { object: { id: "in_a", customer: "cus_a", attempt_count: 2 } },
			});
		let status = "requires_payment_method";
		const read = async (external: string, expand: boolean) => {
			expect(external).toBe("in_a");
			expect(expand).toBe(true);
			return {
				...automatic,
				payments: {
					has_more: false,
					data: [
						{
							is_default: true,
							invoice: "in_a",
							currency: "usd",
							livemode,
							status: "open",
							amount_requested: 1200,
							payment: {
								type: "payment_intent",
								payment_intent: {
									id: "pi_fixture",
									object: "payment_intent",
									customer: "cus_a",
									currency: "usd",
									livemode,
									amount: 1200,
									status,
								},
							},
						},
					],
				},
			};
		};
		const request = (kind: "get" | "pdf" | "pay") =>
			buyerInvoice(store, "acct_ar", { account, kind, id, mirror: true }, read);
		await emit("invoice.updated");
		await expect(request("pay")).rejects.toMatchObject({ code: "INVOICE_LINK_UNAVAILABLE" });
		await emit("invoice.payment_failed");
		expect(await request("get")).toMatchObject({
			canPay: true,
			canDownloadPdf: true,
			status: "open",
		});
		expect(await request("pay")).toEqual({ url: hosted });
		status = "processing";
		for (const action of ["pay", "pdf"] as const)
			await expect(request(action)).rejects.toMatchObject({ code: "INVOICE_LINK_UNAVAILABLE" });
		expect(await request("get")).toMatchObject({
			canPay: false,
			canDownloadPdf: false,
			status: "open",
		});
		const paid = {
			...automatic,
			status: "paid",
			amount_paid: 1200,
			amount_remaining: 0,
			status_transitions: { ...automatic.status_transitions, paid_at: 1700000300 },
		};
		invoices.set("in_a", paid);
		await emit("invoice.paid");
		expect(await request("get")).toMatchObject({
			canPay: false,
			status: "paid",
			amountRemainingMinor: 0,
		});
		await expect(request("pay")).rejects.toMatchObject({ code: "INVOICE_LINK_UNAVAILABLE" });
	});

	it("keeps contacts separate and resolves customer defaults only for new documents", async () => {
		const saved = { version: 1, preferences: { netTermsDays: 15, invoiceTemplateId: "live" } };
		expect(await service.details(project, account)).toMatchObject({
			version: 1,
			preferences: {},
			contact: { email: customer.email, taxIds: [{ type: "eu_vat", last4: "1234" }] },
		});
		await expect(
			service.savePreferences(
				project,
				account,
				{ version: 1, preferences: { invoiceTemplateId: "old" } },
				"operator",
			),
		).rejects.toThrow("archived");
		expect(await service.savePreferences(project, account, saved, "operator")).toMatchObject({
			...saved,
			version: 2,
		});
		await expect(service.savePreferences(project, account, saved, "operator")).rejects.toThrow(
			"Reload",
		);
		const action = {
			kind: "create",
			reason: "Test defaults",
			currency: "usd",
			addLines: [{ amountMinor: 1200, description: "Service" }],
		} as const;
		expect(
			(await service.review(project, account, { ...action, addLines: [...action.addLines] }))
				.preview,
		).toMatchObject({ netTermsDays: 15, template: { id: "live" } });
		expect(
			(
				await service.review(project, account, {
					...action,
					addLines: [...action.addLines],
					netTermsDays: 60,
				})
			).preview.netTermsDays,
		).toBe(60);
		expect((await list()).items[0]?.status).toBe("open");
		expect(calls).not.toContain("details");
	});
	const list = () => service.repo.list(pid, { billingAccountId: account, limit: 5 });
	async function perform(action: InvoiceAction, key: string) {
		const { preview } = await service.review(project, account, action);
		const execute = () =>
			service.execute(project, account, action, preview.previewToken, key, "merchant");
		const receipt = await execute();
		expect(receipt.status).toBe("succeeded");
		expect((await execute()).id).toBe(receipt.id);
		return service.operations.get(project, account, receipt.id);
	}
	async function seedPlan() {
		const sql = context.sql;
		await seedPhase3ControlCatalog(sql);
		await sql`INSERT INTO plans(project_id,key,name) VALUES(${pid},'ar','AR')`;
		await sql`INSERT INTO plan_versions(project_id,plan_id,catalog_revision_id,version,status,currency,base_amount_minor,billing_interval) SELECT p.project_id,p.id,r.id,1,'published','USD',1200,'month' FROM plans p JOIN catalog_revisions r ON r.project_id=p.project_id WHERE p.key='ar'`;
		await sql`UPDATE plans p SET active_version_id=v.id FROM plan_versions v WHERE v.plan_id=p.id AND p.key='ar'`;
		await sql`INSERT INTO price_components(project_id,plan_version_id,key,component_kind,charge_timing,currency,unit_amount_minor,billing_units,billing_interval,minimum_quantity,maximum_quantity) SELECT project_id,active_version_id,'base','base','in_advance','USD',1200,1,'month',1,1 FROM plans WHERE key='ar'`;
		await sql`INSERT INTO provider_price_bindings(project_id,price_component_id,store_product_id,provider,channel,status) SELECT pc.project_id,pc.id,sp.id,'stripe','web','published' FROM price_components pc JOIN store_products sp ON sp.project_id=pc.project_id WHERE sp.external_price_id='price_premium_monthly'`;
		await sql`
			INSERT INTO provider_plan_bindings (
				project_id, plan_version_id, store_product_id, provider, channel, status
			)
			SELECT price.project_id, price.plan_version_id, binding.store_product_id,
				'stripe', 'web', 'published'
			FROM price_components price
			JOIN provider_price_bindings binding
				ON binding.project_id = price.project_id AND binding.price_component_id = price.id
			WHERE price.key = 'base'
		`;
	}
	it("bills a no-card trial once after expiry, using the reviewed terms", async () => {
		const sql = context.sql;
		await seedPlan();
		const op = await perform(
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
		expect(
			(
				await sql`SELECT invoice_conversion->>'currency' AS currency FROM plan_grants WHERE origin='trial'`
			)[0].currency,
		).toBe("usd");
		expect(await recoverInvoice(service, project, op)).toMatchObject({
			status: "succeeded",
			result: { status: "trialing" },
		});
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
		// A second worker can still see a pending grant after the first worker claimed it.
		await sql`UPDATE plan_grants SET invoice_conversion=invoice_conversion||'{"status":"pending"}'::jsonb WHERE origin='trial'`;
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
		const preferencesPath = `/v1/admin/billing-accounts/${account}/invoice-preferences`;
		const details = await testRequest(app, preferencesPath, { headers });
		expect((await details.json()).data.contact.email).toBe(customer.email);
		const saved = await testRequest(app, preferencesPath, {
			method: "PUT",
			headers: {
				"X-Billing-Actor": "agent",
				"content-type": "application/json",
				...Object.fromEntries(headers),
			},
			body: JSON.stringify({ version: 1, preferences: { netTermsDays: 45 } }),
		});
		expect((await saved.json()).data).toEqual({ version: 2, preferences: { netTermsDays: 45 } });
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
	it("mirrors verified events, paginates payments and lines, and reconciles open invoices", async () => {
		const live = project.environment === "production";
		const signal = {
			type: "invoice.finalized",
			livemode: live,
			data: { object: { id: "in_pages", customer: "cus_a" } },
		};
		const page = {
			...invoice("in_pages"),
			lines: { data: [], has_more: true },
			payments: { has_more: true, data: [] },
			metadata: { quotum_threshold: "true" },
		};
		const expanded = {
			...stripe,
			invoices: {
				...stripe.invoices,
				retrieve: async () => structuredClone(page),
				listLineItems: () => ({ autoPagingToArray: async () => invoice("in_pages").lines.data }),
			},
			invoicePayments: {
				list: () => ({
					autoPagingToArray: async () => [
						{ id: "ip_1", status: "paid", amount_paid: 100, currency: "usd" },
					],
				}),
			},
		};
		const receiver = new StripeInvoicing(
			service.database,
			service.connections,
			[pid],
			() => expanded as unknown as Stripe,
		);
		await observeInvoiceEvent(receiver, project, { ...signal, livemode: !live });
		await observeInvoiceEvent(receiver, project, { unexpected: true });
		expect((await list()).items).toHaveLength(1);
		await observeInvoiceEvent(receiver, project, signal);
		const row = (await list()).items.find((i) => i.externalInvoiceId === "in_pages");
		expect(row?.lines).toHaveLength(1);
		expect(row?.details).toMatchObject({
			kind: "threshold",
			payments: [{ id: "ip_1", status: "paid", amountPaid: 100, currency: "usd" }],
		});
		await observeInvoiceEvent(receiver, project, {
			...signal,
			type: "credit_note.created",
			data: { object: { id: "cn_2", invoice: "in_pages", customer: "cus_a" } },
		});
		await context.sql`UPDATE billing_invoices SET updated_at=now()-interval '10 minutes' WHERE external_invoice_id='in_a'`;
		invoices.set("in_a", { ...invoice("in_a"), amount_remaining: 400 });
		await maintainInvoices(service, context.projectContextResolver);
		expect(
			(await list()).items.find((i) => i.externalInvoiceId === "in_a")?.details.remaining,
		).toBe(400);
	});
	it("recovers only a checkpointed payment on the same Stripe identity and version", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		const op = await perform(
			{
				kind: "pay",
				invoiceId,
				reason: "collect",
				payment: { mode: "charge", paymentMethodId: "pm_a" },
			},
			"recover",
		);
		expect(await recoverInvoice(service, project, op)).toMatchObject({
			status: "succeeded",
			providerObjectId: "in_a",
		});
		expect(
			await recoverInvoice(service, project, { ...op, connectionVersionId: crypto.randomUUID() }),
		).toMatchObject({ status: "requires_review", errorCode: "INVOICE_CONNECTION_CHANGED" });
		await context.sql`UPDATE provider_operations SET checkpoint='{}' WHERE id=${op.id}`;
		expect(await recoverInvoice(service, project, op)).toMatchObject({
			status: "requires_review",
			errorCode: "INVOICE_RECONCILIATION_REQUIRED",
		});
		expect(calls).toEqual(["charge"]);
	});
	it("lists active templates and checks customer and catalog references", async () => {
		const { app, authHeaders } = createIntegrationApp({
			env: context.env,
			repository: context.repository,
			invoicing: service,
		});
		const headers = new Headers(authHeaders());
		headers.set("X-Billing-Operator-Key", context.env.operatorApiKey ?? "");
		const result = await testRequest(app, "/v1/admin/invoice-templates", { headers });
		expect((await result.json()).data).toEqual([{ id: "live", name: "Q", version: 1 }]);
		await perform(
			{
				kind: "billing_details",
				reason: "tax details",
				details: {
					email: "test@example.com",
					name: "Customer",
					address: { country: "GB", city: "London", line1: "1 Example", postal_code: "SW1A 1AA" },
					taxIds: [{ type: "gb_vat", value: "GB123456789" }],
				},
			},
			"details",
		);
		expect(calls).toEqual(["details", "tax"]);
		await seedPlan();
		const create: InvoiceAction = {
			kind: "create",
			currency: "usd",
			reason: "quote",
			catalogLines: [{ planKey: "ar", version: 1, priceKey: "base", quantity: "1" }],
		};
		expect((await service.review(project, account, create)).preview.subtotalMinor).toBe(1200);
		await expect(service.review(project, account, { ...create, currency: "eur" })).rejects.toThrow(
			"Catalog price unavailable",
		);
		const invoiceId = (await list()).items[0]?.id ?? "";
		await expect(
			service.review(project, account, {
				kind: "pay",
				invoiceId,
				reason: "collect",
				payment: { mode: "charge", paymentMethodId: "pm_b" },
			}),
		).rejects.toThrow("not owned");
	});
	it("changes an invoice subscription after issuance without a second proration", async () => {
		await seedPlan();
		await perform(
			{
				kind: "subscribe",
				planKey: "ar",
				netTermsDays: 45,
				issueMethod: "finalize",
				reason: "approved",
				customLineItems: [{ amountMinor: 1200, description: "Pilot" }],
			},
			"subscribe",
		);
		const change: InvoiceAction = {
			kind: "change",
			subscriptionId: "sub_trial",
			planKey: "ar",
			netTermsDays: 45,
			reason: "update",
			issueMethod: "finalize",
			customLineItems: [{ amountMinor: 1200, description: "Upgrade" }],
		};
		await expect(
			service.review(project, account, { ...change, issueMethod: "draft" }),
		).rejects.toThrow("must be finalized");
		await expect(
			service.review(project, account, { kind: "subscribe", planKey: "ar", reason: "duplicate" }),
		).rejects.toThrow("active base plan");
		const subscription = await stripe.subscriptions.retrieve("sub_trial");
		for (const [overrides, message] of [
			[{ status: "canceled" }, "cannot be changed"],
			[{ schedule: "sub_sched" }, "Resolve schedules"],
		] as const) {
			const blocked = new StripeInvoicing(
				service.database,
				service.connections,
				[pid],
				() =>
					({
						...stripe,
						subscriptions: { retrieve: async () => ({ ...subscription, ...overrides }) },
					}) as unknown as Stripe,
			);
			await expect(blocked.review(project, account, change)).rejects.toThrow(message);
		}
		const annual = new StripeInvoicing(
			service.database,
			service.connections,
			[pid],
			() =>
				({
					...stripe,
					prices: {
						retrieve: async () => ({
							...price,
							recurring: { interval: "year", interval_count: 1 },
						}),
					},
				}) as unknown as Stripe,
		);
		await expect(annual.review(project, account, change)).rejects.toThrow(
			"same currency and billing interval",
		);
		const prorated = await service.review(project, account, {
			...change,
			customLineItems: undefined,
		});
		expect(prorated.preview.subtotalMinor).toBe(1200);
		expect(prorated.preview.taxRateIds).toEqual(["txr_original"]);
		expect(prorations[0]).toEqual(Number.parseInt(prorated.preview.previewToken.slice(0, 8), 16));
		await expect(
			service.execute(project, account, change, "0".repeat(64), "stale-change", "merchant"),
		).rejects.toThrow("preview changed");
		prorations.length = 0;
		await perform(change, "change");
		expect(prorations).toHaveLength(3);
		expect(new Set(prorations).size).toBe(1);
		expect(calls).toEqual([
			"subscribe",
			"remove",
			"add",
			"finalize",
			"create",
			"add",
			"finalize",
			"change",
		]);
		expect((await list()).items.find((i) => i.externalInvoiceId === "in_new")?.subscriptionId).toBe(
			"sub_trial",
		);
		await perform(
			{
				kind: "pay",
				invoiceId: (await list()).items.find((i) => i.externalInvoiceId === "in_new")?.id ?? "",
				reason: "collect",
				payment: { mode: "charge" },
			},
			"change-payment",
		);
		expect(
			await context.sql`SELECT id FROM domain_events WHERE type='invoice.paid' AND data->'invoice'->>'externalInvoiceId'='in_new'`,
		).toHaveLength(1);
	});
	it("limits draft payment methods, replaces its lines and sends after finalization", async () => {
		invoices.set("in_a", {
			...invoice("in_a", "draft"),
			payment_settings: { payment_method_types: ["card", "us_bank_account"] },
		});
		const invoiceId = (await list()).items[0]?.id ?? "";
		await perform(
			{
				kind: "update",
				invoiceId,
				reason: "revised",
				excludedPaymentMethodTypes: ["card"],
				customLineItems: [{ amountMinor: 1200, description: "Revised" }],
			},
			"revise",
		);
		await perform({ kind: "finalize", invoiceId, reason: "approve", send: true }, "finalize");
		await perform({ kind: "send", invoiceId, reason: "resend" }, "resend");
		expect(calls).toEqual(["remove", "add", "finalize", "send", "send"]);
	});
	it("checks Stripe Tax prerequisites and customer setup before charging", async () => {
		const action: InvoiceAction = {
			kind: "create",
			reason: "tax",
			tax: { mode: "automatic" },
			currency: "usd",
			addLines: [{ description: "Service", amountMinor: 1200 }],
		};
		await expect(service.review(project, account, action)).rejects.toThrow(
			"Automatic tax requires",
		);
		taxMode = "registered";
		expect((await service.review(project, account, action)).preview.automaticTax).toBe(true);
		const other = "unlinked";
		await context.sql`INSERT INTO customers(project_id,billing_account_id) VALUES(${pid},${other})`;
		await expect(service.review(project, other, action)).rejects.toThrow(
			"Save billing details first",
		);
		const details: InvoiceAction = {
			kind: "billing_details",
			reason: "new",
			details: {
				name: "New",
				email: "new@example.com",
				address: { country: "US", line1: "1 Example", city: "Austin", postal_code: "78701" },
			},
		};
		const review = await service.review(project, other, details);
		expect(
			(
				await service.execute(
					project,
					other,
					details,
					review.preview.previewToken,
					"customer",
					"merchant",
				)
			).status,
		).toBe("succeeded");
		expect((await service.repo.owner(pid, other, "acct_ar")).external).toBe("cus_new");
	});
	it("reports required card authentication without recording payment", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		const pay: InvoiceAction = {
			kind: "pay",
			invoiceId,
			reason: "charge",
			payment: { mode: "charge" },
		};
		authenticationRequired = true;
		const { preview } = await service.review(project, account, pay);
		const result = await service.execute(
			project,
			account,
			pay,
			preview.previewToken,
			"challenge",
			"merchant",
		);
		expect(result).toMatchObject({
			status: "failed",
			errorCode: "INVOICE_AUTHENTICATION_REQUIRED",
		});
		expect((await list()).items[0]?.status).toBe("open");
	});
	it("voids only an unpaid original after staging its replacement", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		await perform({ kind: "reissue", invoiceId, reason: "correct references" }, "replace-open");
		expect(calls).toEqual(["create", "add", "void", "finalize"]);
		expect(
			await context.sql`SELECT id FROM domain_events WHERE type='invoice.replaced'`,
		).toHaveLength(1);
		expect((await list()).items.find((i) => i.id === invoiceId)?.status).toBe("void");
	});
	it("routes a line credit and a separately recorded external settlement", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		await perform(
			{ kind: "pay", invoiceId, reason: "collect", payment: { mode: "charge" } },
			"settle",
		);
		await perform(
			{
				kind: "issue_credit_note",
				reason: "transfer",
				invoiceId,
				amountMinor: 100,
				destination: "external",
				externalReference: "bank-2",
			},
			"refund-bank",
		);
		const preview = await service.review(project, account, {
			kind: "issue_credit_note",
			reason: "partial",
			invoiceId,
			destination: "refund",
			lines: [{ lineId: "il_1", amountMinor: 100 }],
		});
		expect(preview.preview.previousStatus).toBe("paid");
		expect(calls).toEqual(["charge", "credit"]);
	});
	it("refuses missing connection evidence, invalid email delivery and cross-customer edits", async () => {
		const disabled = new StripeInvoicing(
			service.database,
			{ resolve: async () => null } as unknown as RuntimeConnectionResolver,
			[pid],
		);
		await expect(disabled.context(project)).rejects.toThrow("verified Stripe connection");
		const invoiceId = (await list()).items[0]?.id ?? "";
		const send: InvoiceAction = { kind: "send", invoiceId, reason: "deliver" };
		customer.email = "";
		await expect(service.review(project, account, send)).rejects.toThrow("Billing email required");
		customer.email = "test@example.com";
		await expect(
			service.review(project, account, {
				kind: "update",
				reason: "terms",
				invoiceId,
				excludedPaymentMethodTypes: ["card"],
			}),
		).rejects.toThrow("configured payment method");
		invoices.set("in_a", { ...invoice("in_a"), customer: "cus_different" });
		await expect(service.review(project, account, send)).rejects.toThrow("another customer");
		expect(calls).toEqual([]);
	});
	it("rejects invalid subscription requests before creating a document", async () => {
		await seedPlan();
		await expect(
			service.review(project, account, {
				kind: "start_trial",
				reason: "test",
				onEnd: "bill",
				planKey: "ar",
			}),
		).rejects.toThrow("Trial is unavailable");
		await expect(
			service.review(project, account, {
				kind: "change",
				reason: "test",
				subscriptionId: "sub_mismatch",
				planKey: "ar",
			}),
		).rejects.toThrow("Unknown subscription");
		customer.email = "";
		await expect(
			service.review(project, account, {
				kind: "start_trial",
				durationDays: 7,
				reason: "test",
				onEnd: "bill",
				planKey: "ar",
			}),
		).rejects.toThrow("Billing email required");
		expect(calls).toEqual([]);
	});
	it("requires completed tax calculation for both subscriptions and standalone invoices", async () => {
		await seedPlan();
		taxMode = "registered";
		const incomplete = {
			...stripe,
			invoices: {
				...stripe.invoices,
				createPreview: async () => ({
					automatic_tax: { status: "requires_location_inputs" },
					lines: { data: [] },
				}),
			},
		};
		const billing = new StripeInvoicing(
			service.database,
			service.connections,
			[pid],
			() => incomplete as unknown as Stripe,
		);
		await expect(
			billing.review(project, account, { kind: "subscribe", reason: "quote", planKey: "ar" }),
		).rejects.toThrow("subscription tax");
		await expect(
			billing.review(project, account, {
				kind: "create",
				reason: "quote",
				currency: "usd",
				addLines: [{ description: "Service", amountMinor: 1200 }],
			}),
		).rejects.toThrow("could not calculate tax");
		expect(calls).toEqual([]);
	});
	it("tracks usage, top-up and failed automatic collection without charging again", async () => {
		const owner = await service.repo.owner(pid, account, "acct_ar");
		for (const [id, tag, kind] of [
			["in_usage", "usageInvoicePeriodId", "usage"],
			["in_topup", "autoTopupJobId", "auto_topup"],
		] as const) {
			invoices.set(id, {
				...invoice(id),
				metadata: { [tag]: "job" },
				collection_method: "charge_automatically",
				...{ attempted: true },
			});
			await service.sync(pid, owner, stripe as unknown as Stripe, id);
			expect((await list()).items.find((i) => i.externalInvoiceId === id)?.details).toMatchObject({
				kind,
				failed: true,
			});
		}
		expect(calls).toEqual([]);
	});
	it("binds the execution key to the exact terms and actor", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		const action: InvoiceAction = { kind: "update", reason: "extend", invoiceId, netTermsDays: 45 };
		const { preview } = await service.review(project, account, action);
		await perform(action, "extend");
		await expect(
			service.execute(project, account, action, preview.previewToken, "extend", "other"),
		).rejects.toThrow("request changed");
	});
	it("requires a credit destination if Stripe detects a payment during preview", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		await expect(
			service.review(project, account, {
				kind: "issue_credit_note",
				invoiceId,
				reason: "discount",
				amountMinor: 300,
			}),
		).rejects.toThrow("Credit requires a destination");
		expect(calls).toEqual([]);
	});
	it("stops a paid correction when other customer credit is present", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		await perform(
			{ kind: "pay", reason: "collect", invoiceId, payment: { mode: "charge" } },
			"collect",
		);
		customer.balance = -500;
		await expect(
			service.review(project, account, { kind: "reissue", invoiceId, reason: "correction" }),
		).rejects.toThrow("existing balance");
		expect(calls).toEqual(["charge"]);
	});
	it("stops if the draft total or source changes during a reissue", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		const action: InvoiceAction = { kind: "reissue", reason: "address", invoiceId };
		const mutated = new StripeInvoicing(
			service.database,
			service.connections,
			[pid],
			() =>
				({
					...stripe,
					invoices: {
						...stripe.invoices,
						addLines: async () => {
							invoices.set("in_a", { ...invoice("in_a"), amount_remaining: 0, status: "paid" });
						},
					},
				}) as unknown as Stripe,
		);
		const { preview } = await mutated.review(project, account, action);
		const result = await mutated.execute(
			project,
			account,
			action,
			preview.previewToken,
			"changed",
			"merchant",
		);
		expect(result.status).toBe("reconciling");
		expect(calls).toEqual(["create"]);
		expect(
			await context.sql`SELECT id FROM domain_events WHERE type='invoice.replaced'`,
		).toHaveLength(0);
	});
	it("stops before dispatch if a second read loses the reviewed customer", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		const action: InvoiceAction = {
			kind: "pay",
			invoiceId,
			reason: "charge",
			payment: { mode: "charge" },
		};
		const { preview } = await service.review(project, account, action);
		let checked = false;
		const changed = new StripeInvoicing(
			service.database,
			service.connections,
			[pid],
			() =>
				({
					...stripe,
					customers: {
						retrieve: async () => {
							if (checked) return { deleted: true };
							checked = true;
							return customer;
						},
					},
				}) as unknown as Stripe,
		);
		const result = await changed.execute(
			project,
			account,
			action,
			preview.previewToken,
			"moved",
			"merchant",
		);
		expect(result).toMatchObject({ status: "failed", errorCode: "INVOICE_PREVIEW_STALE" });
		expect(calls).toEqual([]);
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
	it("releases a paid correction hold only on operator review of the exact balance allocation", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		await perform(
			{ kind: "pay", invoiceId, reason: "charge", payment: { mode: "charge" } },
			"paid",
		);
		const action: InvoiceAction = { kind: "reissue", invoiceId, reason: "correction" };
		const { preview } = await service.review(project, account, action);
		lostFinalizeResponse = true;
		const receipt = await service.execute(
			project,
			account,
			action,
			preview.previewToken,
			"repair",
			"merchant",
		);
		expect(receipt.status).toBe("reconciling");
		const reconcile = () =>
			reconcileProviderOperation({
				project,
				store: service.operations,
				billingAccountId: account,
				operationId: receipt.id,
				resolve: async () => ({
					provider: "stripe",
					providerAccountId: "acct_ar",
					observe: (op) => recoverInvoice(service, project, op),
				}),
			});
		expect((await reconcile()).status).toBe("requires_review");
		await service.operations.requestReview(project, account, receipt.id, "merchant");
		const replacement = invoices.get("in_new");
		if (!replacement) throw new Error("Missing replacement");
		Object.assign(replacement, { starting_balance: -1199 });
		expect((await reconcile()).status).toBe("requires_review");
		Object.assign(replacement, { starting_balance: -1200 });
		await service.operations.requestReview(project, account, receipt.id, "merchant");
		expect((await reconcile()).status).toBe("succeeded");
		expect(calls).toEqual(["charge", "create", "add", "credit", "finalize"]);
		expect(
			await context.sql`SELECT id FROM domain_events WHERE type='invoice.replaced'`,
		).toHaveLength(1);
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
	it("requires a new payment preview when Stripe changes only the default payment source", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		const action: InvoiceAction = {
			kind: "pay",
			invoiceId,
			reason: "collect",
			payment: { mode: "charge" },
		};
		const { preview } = await service.review(project, account, action);
		for (const key of ["default_payment_method", "default_source"]) {
			invoices.set("in_a", { ...invoice("in_a"), [key]: "changed" });
			await expect(
				service.execute(project, account, action, preview.previewToken, "new-default", "merchant"),
			).rejects.toThrow("preview changed");
		}
		expect(calls).toEqual([]);
	});
	it("does not infer delivery from finalization when a send response is lost", async () => {
		const invoiceId = (await list()).items[0]?.id ?? "";
		invoices.set("in_a", invoice("in_a", "draft"));
		const action: InvoiceAction = { kind: "finalize", invoiceId, reason: "issue", send: true };
		const { preview } = await service.review(project, account, action);
		lostSendResponse = true;
		const receipt = await service.execute(
			project,
			account,
			action,
			preview.previewToken,
			"lost-send",
			"merchant",
		);
		expect(receipt.status).toBe("reconciling");
		const operation = await service.operations.get(project, account, receipt.id);
		expect((await recoverInvoice(service, project, operation)).status).toBe("requires_review");
		expect(calls).toEqual(["finalize", "send"]);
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
