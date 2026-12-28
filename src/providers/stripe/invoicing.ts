import { sql } from "drizzle-orm";
import Stripe from "stripe";
import type { InvoicePreferences } from "../../billing/customer-management";
import { BillingError } from "../../billing/errors";
import {
	composeInvoice,
	type InvoiceAction,
	invoiceHash,
	type PricedLine,
	refuse,
} from "../../billing/invoicing";
import {
	executeProviderOperation,
	type ProviderOperation,
	providerOperationReceipt,
	RejectedProviderWrite,
} from "../../billing/provider-operations";
import { CustomerManagement } from "../../db/repository/customer-management";
import {
	type DocumentKind,
	type InvoiceOwner,
	InvoiceRepository,
} from "../../db/repository/invoicing";
import { PlanGrantRepository } from "../../db/repository/plan-grants";
import { ProviderOperationRepository } from "../../db/repository/provider-operations";
import { executeOne } from "../../db/repository/query";
import { StripeBillingRepository } from "../../db/repository/stripe";
import type { TransactionalQueryExecutor } from "../../db/repository/types";
import { pricingEnabled, selectWebCurrency } from "../../db/repository/web-currency";
import type { StripeBillingEnv } from "../../env";
import type { RuntimeConnectionResolver } from "../../projects/connections";
import type { ProjectInstanceContext } from "../../projects/context";
import { STRIPE_API_VERSION } from "./client";
import { normalizeStripeSubscription, stripeLiveReadOrder } from "./normalizer";
import {
	recurringCheckoutLines,
	recurringCheckoutMetadata,
	toStripeSubscriptionRepositoryInput,
} from "./service";

type Config = StripeBillingEnv & { accountIdentity: string; versionId: string };
export type InvoiceClientFactory = (config: StripeBillingEnv) => Stripe;
export function invoiceClient(config: StripeBillingEnv) {
	return new Stripe(config.secretKey, {
		apiVersion: STRIPE_API_VERSION,
		timeout: 10000,
		maxNetworkRetries: 0,
	});
}
function lineInput(l: PricedLine) {
	return { amount: l.amountMinor, description: l.description, period: l.period };
}
function snapshot(invoice: Stripe.Invoice) {
	return {
		status: invoice.status ?? "",
		collectionMethod: invoice.collection_method,
		lines: invoice.lines.data.map((l) => ({
			id: l.id,
			amountMinor: l.amount,
			description: l.description ?? "Invoice item",
			period: l.period,
		})),
		total: invoice.total,
		remaining: invoice.amount_remaining,
		credited: invoice.pre_payment_credit_notes_amount + invoice.post_payment_credit_notes_amount,
		currency: invoice.currency,
	};
}
export async function completeInvoice(stripe: Stripe, id: string) {
	const i = await stripe.invoices.retrieve(id, { expand: ["payments"] });
	if (i.lines.has_more) {
		i.lines.data = await stripe.invoices
			.listLineItems(id, { limit: 100 })
			.autoPagingToArray({ limit: 10000 });
		if (i.lines.data.length >= 10000) refuse("Invoice exceeds the line limit");
		i.lines.has_more = false;
	}
	if (i.payments?.has_more) {
		i.payments.data = await stripe.invoicePayments
			.list({ invoice: id, limit: 100 })
			.autoPagingToArray({ limit: 10000 });
		i.payments.has_more = false;
	}
	return i;
}
function creditParams(
	action: Extract<InvoiceAction, { kind: "issue_credit_note" }>,
	invoice: Stripe.Invoice,
): Stripe.CreditNoteCreateParams {
	const amount = action.amountMinor ?? action.lines?.reduce((s, l) => s + l.amountMinor, 0) ?? 0;
	const excess = Math.max(0, amount - invoice.amount_remaining);
	return {
		invoice: invoice.id,
		amount: action.amountMinor,
		lines: action.lines?.map((l) => ({
			type: "invoice_line_item",
			invoice_line_item: l.lineId,
			amount: l.amountMinor,
		})),
		memo: action.reason,
		...(excess > 0
			? {
					[action.destination === "balance"
						? "credit_amount"
						: action.destination === "refund"
							? "refund_amount"
							: "out_of_band_amount"]: excess,
				}
			: {}),
	};
}
export class StripeInvoicing {
	readonly repo: InvoiceRepository;
	readonly operations: ProviderOperationRepository;
	constructor(
		readonly database: TransactionalQueryExecutor,
		readonly connections: RuntimeConnectionResolver,
		readonly enabled: readonly string[],
		readonly client: InvoiceClientFactory = invoiceClient,
	) {
		this.repo = new InvoiceRepository(database);
		this.operations = new ProviderOperationRepository(database);
	}
	async context(project: ProjectInstanceContext, recovery = false) {
		if (!this.enabled.includes(project.projectInstanceId))
			throw new BillingError(
				"Stripe invoicing is disabled for this project environment",
				"INVOICING_DISABLED",
				403,
			);
		const c = await this.connections.resolve(project, "stripe", recovery ? "recovery" : "new");
		if (!c?.accountIdentity || !c.versionId)
			throw new BillingError(
				"A verified Stripe connection is required",
				"INVOICE_CONNECTION_REQUIRED",
				409,
			);
		return { config: c as Config, stripe: this.client(c) };
	}
	async activate(project: ProjectInstanceContext, stripe: Stripe, id: string, identity: string) {
		const now = new Date();
		const subscription = await stripe.subscriptions.retrieve(id);
		if (!subscription.metadata.quotum_invoice_intent || subscription.status !== "active") return;
		const command = normalizeStripeSubscription({
			eventId: `invoice_activation:${id}`,
			eventType: "provider_reconciliation",
			eventCreated: stripeLiveReadOrder(now),
			subscription: subscription as unknown as Record<string, unknown>,
			now,
			projectionReason: "provider_reconciliation",
		});
		await new StripeBillingRepository(this.database).recordStripeSubscriptionAndEnqueueProjection(
			project,
			{
				...toStripeSubscriptionRepositoryInput(command, {
					externalEventId: null,
					projectionContract: "billing_state_v1",
				}),
				providerAccountId: identity,
			},
		);
	}
	async activateInvoice(
		project: ProjectInstanceContext,
		stripe: Stripe,
		i: Stripe.Invoice,
		identity: string,
	) {
		const sub = i.parent?.subscription_details?.subscription;
		if (
			sub &&
			i.billing_reason === "subscription_create" &&
			(i.status === "paid" || i.status === "open")
		)
			await this.activate(project, stripe, typeof sub === "string" ? sub : sub.id, identity);
	}
	async templates(project: ProjectInstanceContext) {
		const { stripe } = await this.context(project);
		const rows = await stripe.invoiceRenderingTemplates
			.list({ limit: 100 })
			.autoPagingToArray({ limit: 1000 });
		return rows
			.filter((t) => t.status === "active")
			.map((t) => ({ id: t.id, name: t.nickname, version: t.version }));
	}
	private async defaults(pid: string, id: string) {
		const row = await executeOne<{ version: number; preferences: InvoicePreferences }>(
			this.database,
			sql`SELECT profile_version AS version,invoice_preferences AS preferences FROM customers WHERE project_id=${pid} AND id=${id} AND erased_at IS NULL`,
		);
		if (!row) refuse("Billing account unavailable");
		return row;
	}
	async details(project: ProjectInstanceContext, account: string) {
		const { stripe, config } = await this.context(project);
		const pid = project.projectInstanceId;
		const owner = await this.repo.owner(pid, account, config.accountIdentity);

		const row = await this.defaults(pid, owner.id);
		if (!owner.external) return { ...row, contact: null };
		const customer = await stripe.customers.retrieve(owner.external);
		if (customer.deleted) refuse("Stripe customer was deleted");
		const taxIds = await stripe.customers
			.listTaxIds(owner.external, { limit: 100 })
			.autoPagingToArray({ limit: 1000 });
		return {
			...row,
			contact: {
				name: customer.name ?? null,
				email: customer.email ?? null,
				address: customer.address ?? null,
				taxExempt: customer.tax_exempt ?? "none",
				taxIds: taxIds.map((t) => ({ type: t.type, last4: t.value.slice(-4) })),
			},
		};
	}
	async savePreferences(
		project: ProjectInstanceContext,
		account: string,
		edit: { version: number; preferences: InvoicePreferences },
		actor: string,
	) {
		const { stripe, config } = await this.context(project);
		await this.repo.owner(project.projectInstanceId, account, config.accountIdentity);
		const template = edit.preferences.invoiceTemplateId;
		if (template && (await stripe.invoiceRenderingTemplates.retrieve(template)).status !== "active")
			refuse("Invoice template is archived");
		return new CustomerManagement(this.database).savePreferences(
			project,
			account,
			edit.version,
			edit.preferences,
			actor,
		);
	}
	async review(
		project: ProjectInstanceContext,
		account: string,
		action: InvoiceAction,
		tokenToVerify?: string,
		pinnedTrial = false,
	) {
		// Pin Stripe's proration calculation for both execution reviews. The timestamp
		// occupies eight hex digits of the 64-digit token and is bound into its digest.
		const now = Math.floor(Date.now() / 1000);
		const prorationDate =
			action.kind === "change"
				? tokenToVerify
					? Number.parseInt(tokenToVerify.slice(0, 8), 16)
					: now
				: undefined;
		if (
			prorationDate !== undefined &&
			(!Number.isInteger(prorationDate) || prorationDate > now + 30 || now - prorationDate > 900)
		)
			throw new BillingError("Invoice preview changed", "INVOICE_PREVIEW_STALE", 409);
		const { stripe, config } = await this.context(project);
		const pid = project.projectInstanceId;
		const owner = await this.repo.owner(pid, account, config.accountIdentity);
		if (action.kind === "create" && (await pricingEnabled(this.database, pid)))
			await selectWebCurrency(this.database, pid, account, action.currency);
		const customer = owner.external ? await stripe.customers.retrieve(owner.external) : null;
		if (customer?.deleted) refuse("Stripe customer was deleted");
		if (action.kind !== "billing_details" && !customer) refuse("Save billing details first");
		if (
			(action.kind === "send" ||
				("issueMethod" in action && action.issueMethod === "send") ||
				(action.kind === "finalize" && action.send)) &&
			!customer?.email
		)
			refuse("Billing email required");
		const original =
			"invoiceId" in action
				? await completeInvoice(stripe, await this.repo.externalId(pid, owner.id, action.invoiceId))
				: null;
		if (original && original.customer !== owner.external)
			refuse("Invoice belongs to another customer");
		const source = original ? snapshot(original) : null;
		const recurring =
			action.kind === "start_trial" || action.kind === "subscribe" || action.kind === "change"
				? action
				: null;
		const store = new StripeBillingRepository(this.database);
		const plan = recurring
			? await store.getStripeRecurringCheckoutPlanByKey(
					project,
					recurring.planKey,
					account,
					recurring.currency,
				)
			: null;
		if (action.kind === "start_trial") {
			const eligibility = await new PlanGrantRepository(this.database).trialEligibility(
				project,
				account,
				action.planKey,
			);
			if (!eligibility.eligible || !(action.durationDays ?? eligibility.defaultDurationDays))
				refuse("Trial is unavailable for this plan, account or duration");
		}
		const items =
			plan && recurring
				? recurringCheckoutLines(
						plan,
						recurring.kind === "start_trial" ? {} : (recurring.quantities ?? {}),
					)
				: [];
		if (
			recurring?.kind === "change" &&
			!(await executeOne(
				this.database,
				sql`SELECT id FROM subscriptions WHERE project_id=${pid} AND customer_id=${owner.id} AND provider='stripe' AND external_subscription_id=${recurring.subscriptionId}`,
			))
		)
			refuse("Unknown subscription");
		const existing =
			recurring?.kind === "change"
				? await stripe.subscriptions.retrieve(recurring.subscriptionId)
				: null;
		if (existing && recurring?.kind === "change" && recurring.issueMethod === "draft")
			refuse("An immediate change must be finalized");
		if (
			existing &&
			(existing.customer !== owner.external ||
				existing.collection_method !== "send_invoice" ||
				existing.items.has_more ||
				existing.status !== "active")
		)
			refuse("Subscription cannot be changed in invoice mode");
		// A cadence change can cause Stripe to generate a second full invoice even with prorations off.
		if (existing) {
			const first = existing.items.data[0]?.price;
			if (!first?.recurring || existing.schedule || existing.pending_update)
				refuse("Resolve schedules or pending changes before changing this subscription");
			const next = await Promise.all(items.map((item) => stripe.prices.retrieve(item.price)));
			if (
				[...existing.items.data.map((item) => item.price), ...next].some(
					(price) =>
						price.currency !== first.currency ||
						price.recurring?.interval !== first.recurring?.interval ||
						price.recurring?.interval_count !== first.recurring?.interval_count,
				)
			)
				refuse("An immediate invoice change requires the same currency and billing interval");
		}
		if (
			(recurring?.kind === "subscribe" || recurring?.kind === "start_trial") &&
			plan?.kind === "base" &&
			(await store.hasActiveBasePlan(project, account))
		)
			refuse("An active base plan already exists");
		const contract =
			plan && !pinnedTrial
				? await executeOne<{ terms: import("../../billing/invoicing").InvoiceTerms }>(
						this.database,
						sql`SELECT terms->'terms'->'collection' terms FROM enterprise_contracts WHERE project_id=${pid} AND customer_id=${owner.id} AND plan_version_id=${plan.planVersionId}::bigint AND terms->'collectionApproved'='true'::jsonb AND status='published' AND effective_at<=now() AND (expires_at IS NULL OR expires_at>now()) ORDER BY effective_at DESC, version DESC,id DESC LIMIT 1`,
					)
				: null;
		if (contract?.terms && contract.terms.collectionMethod !== "send_invoice")
			refuse("Contract requires automatic collection");
		const defaults =
			!pinnedTrial && (recurring || action.kind === "create" || action.kind === "reissue")
				? (await this.defaults(pid, owner.id)).preferences
				: {};
		const terms = recurring ? { ...contract?.terms, ...recurring } : null;
		if (existing && terms?.issueMethod === "draft") refuse("An immediate change must be finalized");
		if ((terms?.issueMethod === "send" || recurring?.kind === "start_trial") && !customer?.email)
			refuse("Billing email required");
		const currency =
			action.kind === "create"
				? action.currency.toLowerCase()
				: (plan?.components[0]?.currency.toLowerCase() ?? source?.currency);
		const tax = terms?.tax ?? ("tax" in action ? action.tax : undefined);
		const automatic =
			tax?.mode === "automatic" ||
			(tax?.mode !== "rate" &&
				(original?.automatic_tax.enabled ??
					existing?.automatic_tax?.enabled ??
					(config.taxMode === "registered" || config.taxMode === "test")));
		if (
			automatic &&
			["subscribe", "start_trial", "change", "create", "update", "reissue"].includes(action.kind) &&
			(!customer?.address?.country ||
				!(
					config.taxMode === "registered" ||
					(config.taxMode === "test" && project.environment === "sandbox")
				))
		)
			refuse("Automatic tax requires a configured tax connection and customer location");
		const rate = tax?.mode === "rate" ? await stripe.taxRates.retrieve(tax.rateId) : null;
		if (rate && !rate.active) refuse("Tax rate is inactive");
		const rates = rate
			? [rate.id]
			: automatic
				? []
				: ((original?.default_tax_rates ?? existing?.default_tax_rates)?.map((r) => r.id) ?? []);
		const templateId =
			terms?.invoiceTemplateId ??
			("invoiceTemplateId" in action ? action.invoiceTemplateId : undefined) ??
			defaults.invoiceTemplateId;
		const template = templateId
			? await stripe.invoiceRenderingTemplates.retrieve(templateId)
			: null;
		if (template && template.status !== "active") refuse("Invoice template is archived");
		if (
			action.kind === "pay" &&
			action.payment.mode === "charge" &&
			action.payment.paymentMethodId
		) {
			const method = await stripe.paymentMethods.retrieve(action.payment.paymentMethodId);
			if (method.customer !== owner.external)
				refuse("Payment method is not owned by this customer");
		}
		if (action.kind === "update" && action.excludedPaymentMethodTypes) {
			const methods = original?.payment_settings.payment_method_types;
			if (
				!methods?.length ||
				!methods.some((method) => !action.excludedPaymentMethodTypes?.includes(method))
			)
				refuse("Keep at least one configured payment method");
		}
		const catalog = await this.repo.catalog(pid, action, owner.id);
		const subItems = [
			...(existing?.items.data ?? []).map((item) => ({ id: item.id, deleted: true as const })),
			...items,
		];
		const recurringQuote =
			recurring && owner.external
				? await stripe.invoices.createPreview({
						customer: owner.external,
						subscription: existing?.id,
						subscription_details: {
							items: subItems,
							default_tax_rates: rates,
							proration_behavior: existing ? "always_invoice" : "none",
							proration_date: prorationDate,
						},
						automatic_tax: { enabled: automatic },
					})
				: null;
		if (automatic && recurringQuote && recurringQuote.automatic_tax.status !== "complete")
			refuse("Stripe could not calculate subscription tax");
		if (recurringQuote?.lines.has_more) refuse("Preview exceeds supported subscription line count");
		if (recurringQuote)
			for (const [index, line] of recurringQuote.lines.data.entries()) {
				if (
					existing &&
					!line.parent?.subscription_item_details?.proration &&
					!line.parent?.invoice_item_details?.proration
				)
					continue;
				catalog.push({
					id: `plan:${index}`,
					description: line.description ?? "Subscription",
					amountMinor: line.amount,
				});
			}
		const { lines, subtotalMinor } = composeInvoice(action, source, catalog);
		let totalMinor = original?.total ?? recurringQuote?.total ?? subtotalMinor;
		let creditMinor: number | undefined;
		if (action.kind === "issue_credit_note" && original) {
			const credit = await stripe.creditNotes.preview(creditParams(action, original));
			creditMinor = credit.amount;
			if (credit.post_payment_amount && !action.destination)
				refuse("Credit requires a destination");
		}
		const editing =
			Boolean(
				existing ||
					(recurring &&
						recurring.kind !== "start_trial" &&
						(recurring.customLineItems || recurring.addLines || recurring.removeLines)),
			) ||
			action.kind === "create" ||
			action.kind === "reissue" ||
			(action.kind === "update" && original?.status === "draft");
		if (editing && owner.external && currency) {
			const quote = await stripe.invoices.createPreview({
				// Supplying customer here can pull in its unrelated next subscription.
				// Keep custom charges isolated from inherited customer discounts in both calls.
				discounts: "",
				customer_details: {
					address: customer?.address
						? Object.fromEntries(
								Object.entries(customer.address).filter(
									(entry): entry is [string, string] => typeof entry[1] === "string",
								),
							)
						: undefined,
					tax_exempt: customer?.tax_exempt ?? undefined,
				},
				currency,
				automatic_tax: { enabled: automatic },
				invoice_items: lines.map((l) => ({
					...lineInput(l),
					currency,
					tax_rates: rates.length ? rates : undefined,
				})),
				preview_mode: "next",
			});
			if (automatic && quote.automatic_tax.status !== "complete")
				refuse("Stripe could not calculate tax");
			totalMinor = quote.total;
		}
		const replacementCredit =
			action.kind === "reissue" && original?.status === "paid" ? original.total : undefined;
		const preview = {
			planVersionId: plan?.planVersionId,
			netTermsDays:
				terms?.netTermsDays ??
				("netTermsDays" in action ? action.netTermsDays : undefined) ??
				defaults.netTermsDays ??
				existing?.days_until_due ??
				30,
			issueMethod:
				terms?.issueMethod ??
				("issueMethod" in action ? action.issueMethod : undefined) ??
				(action.kind === "create"
					? "draft"
					: action.kind === "start_trial"
						? "send"
						: recurring || action.kind === "reissue"
							? "finalize"
							: undefined),
			currency,
			lines,
			subtotalMinor,
			totalMinor,
			creditMinor: replacementCredit ?? creditMinor,
			remainingMinor:
				action.kind === "reissue"
					? Math.max(0, totalMinor - (replacementCredit ?? 0))
					: original?.amount_remaining,
			automaticTax: automatic,
			taxRateIds: rates,
			template: template
				? { id: template.id, version: template.version, name: template.nickname }
				: undefined,
			previousStatus: original?.status,
		};
		if (
			action.kind === "reissue" &&
			original?.status === "paid" &&
			(customer?.balance !== 0 || original.amount_paid !== original.total || original.total <= 0)
		)
			refuse("Resolve existing balance and previous payments before replacing this invoice");
		const digest = invoiceHash({
			prorationDate,
			terms,
			items,
			existing: existing?.items.data.map((i) => i.id),
			pid,
			account,
			action,
			preview,
			connection: config.versionId,
			customer: customer && [
				customer.id,
				customer.balance,
				customer.address,
				customer.tax_exempt,
				customer.email,
				customer.invoice_settings.default_payment_method,
				customer.default_source,
			],
			source,
			original: original && [
				original.id,
				original.due_date,
				original.description,
				original.payment_settings,
				original.default_payment_method,
				original.default_source,
				original.rendering,
				original.attempt_count,
			],
		});
		const token =
			prorationDate === undefined
				? digest
				: prorationDate.toString(16).padStart(8, "0") + digest.slice(8);
		return {
			stripe,
			config,
			owner,
			original,
			plan,
			subItems,
			terms,
			preview: { ...preview, previewToken: token },
		};
	}
	async sync(
		project: string,
		owner: InvoiceOwner,
		stripe: Stripe,
		id: string,
		kind?: DocumentKind,
		failed = false,
	) {
		const at = Date.now();
		const invoice = await completeInvoice(stripe, id);
		if (invoice.customer !== owner.external) refuse("Invoice does not match billing account");
		const notes = await stripe.creditNotes
			.list({ invoice: id, limit: 100 })
			.autoPagingToArray({ limit: 10000 });
		await this.repo.mirror(
			project,
			owner,
			invoice,
			notes,
			at,
			kind ??
				(invoice.metadata?.quotum_threshold
					? "threshold"
					: invoice.metadata?.usageInvoicePeriodId
						? "usage"
						: invoice.metadata?.autoTopupJobId
							? "auto_topup"
							: undefined),
			failed ||
				(invoice.collection_method === "charge_automatically" &&
					invoice.attempted &&
					invoice.amount_remaining > 0),
		);
		return invoice;
	}
	async execute(
		project: ProjectInstanceContext,
		account: string,
		action: InvoiceAction,
		previewToken: string,
		key: string,
		actor: string,
		pinnedTrial = false,
	) {
		const pid = project.projectInstanceId;
		const { config } = await this.context(project);
		const requestHash = invoiceHash({ action, previewToken, actor });
		const previous = await executeOne<{ id: string; request_hash: string }>(
			this.database,
			sql`SELECT id,request_hash FROM provider_operations WHERE project_id=${pid} AND billing_account_id=${account} AND provider='stripe' AND idempotency_key=${key}`,
		);
		if (previous) {
			if (previous.request_hash !== requestHash)
				throw new BillingError("Invoice request changed", "IDEMPOTENCY_CONFLICT", 409);
			return providerOperationReceipt(await this.operations.get(project, account, previous.id));
		}
		const review = await this.review(project, account, action, previewToken, pinnedTrial);
		if (
			review.preview.previewToken !== previewToken ||
			review.config.versionId !== config.versionId
		)
			throw new BillingError("Invoice preview changed", "INVOICE_PREVIEW_STALE", 409);
		const receipt = await executeProviderOperation({
			project,
			store: this.operations,
			intent: {
				billingAccountId: account,
				provider: "stripe",
				providerAccountId: config.accountIdentity,
				connectionVersionId: config.versionId,
				idempotencyKey: key,
				resourceKey: `invoicing:${review.owner.id}`,
				operation: `invoice.${action.kind}`,
				requestHash,
				request: {
					...(action.kind === "subscribe" ||
					action.kind === "create" ||
					action.kind === "change" ||
					action.kind === "start_trial"
						? { purchaseCurrency: review.preview.currency }
						: {}),
					actor,
					reason: action.reason,
					...(action.kind === "change" ? { subscriptionId: action.subscriptionId } : {}),
					...(action.kind === "subscribe" || action.kind === "change"
						? {
								terms: {
									collectionMethod: "send_invoice",
									netTermsDays: review.preview.netTermsDays,
									tax: review.preview.automaticTax
										? { mode: "automatic" }
										: review.preview.taxRateIds.length === 1
											? { mode: "rate", rateId: review.preview.taxRateIds[0] }
											: review.terms?.tax,
									invoiceTemplateId: review.preview.template?.id,
									issueMethod: review.preview.issueMethod,
								},
							}
						: {}),
					...("invoiceId" in action ? { invoiceId: action.invoiceId } : {}),
					...(action.kind === "finalize" ? { send: action.send === true } : {}),
					...(action.kind === "reissue" && review.original?.status === "paid"
						? {
								creditMinor: review.original.total,
								totalMinor: review.preview.totalMinor,
								currency: review.preview.currency,
								send: review.preview.issueMethod === "send",
							}
						: {}),
					...(action.kind === "pay" && action.payment.mode === "external"
						? { reference: action.payment.reference }
						: {}),
					...(action.kind === "issue_credit_note" && action.externalReference
						? { reference: action.externalReference }
						: {}),
				},
			},
			write: async (op) => {
				const current = await this.review(
					project,
					account,
					action,
					previewToken,
					pinnedTrial,
				).catch(() => {
					throw new RejectedProviderWrite("INVOICE_PREVIEW_STALE");
				});
				if (current.preview.previewToken !== previewToken)
					throw new RejectedProviderWrite("INVOICE_PREVIEW_STALE");
				return this.dispatch(project, op, action, current);
			},
		});
		return providerOperationReceipt(receipt);
	}
	async dispatch(
		project: ProjectInstanceContext,
		op: ProviderOperation,
		a: InvoiceAction,
		review: Awaited<ReturnType<StripeInvoicing["review"]>>,
	) {
		const { stripe, owner, original, preview, plan, subItems, terms } = review;
		const pid = project.projectInstanceId;
		const options = (step: string) => ({ idempotencyKey: `ar:${op.id}:${step}` });
		const save = (step: string, id: string) => this.repo.checkpoint(pid, op.id, step, id);
		if (a.kind === "start_trial" && plan) {
			const started = await new PlanGrantRepository(this.database).startTrial(project, {
				billingAccountId: owner.account,
				planKey: a.planKey,
				durationDays: a.durationDays ?? null,
				metadata: {},
				actor: String(op.request.actor),
				idempotencyKey: `ar:${op.id}`,
				conversion: {
					currency: preview.currency ?? undefined,
					planVersionId: plan.planVersionId,
					providerAccountId: op.providerAccountId,
					terms: {
						collectionMethod: "send_invoice",
						issueMethod: "send",
						netTermsDays: preview.netTermsDays,
						tax: terms?.tax,
						invoiceTemplateId: preview.template?.id,
					},
				},
			});
			await save("trial", started.trial.id);
			return { providerObjectId: started.trial.id, result: { status: "trialing" } };
		}
		if (a.kind === "billing_details") {
			const d = a.details;
			const attrs = { address: d.address, email: d.email, name: d.name, tax_exempt: d.taxExempt };
			const customer = owner.external
				? await stripe.customers.update(owner.external, attrs, options("details"))
				: await stripe.customers.create(
						{ ...attrs, metadata: { quotum_operation: op.id } },
						options("details"),
					);
			await save("customer", customer.id);
			if (!owner.external) await this.repo.link(pid, owner, op.providerAccountId, customer.id);
			for (const [index, tax] of (d.taxIds ?? []).entries()) {
				const t = await stripe.customers.createTaxId(
					customer.id,
					{ type: tax.type as Stripe.CustomerCreateTaxIdParams.Type, value: tax.value },
					options(`tax${index}`),
				);
				await save(`tax${index}`, t.id);
			}
			return { providerObjectId: customer.id, result: { updated: true } };
		}
		if (!owner.external) throw new RejectedProviderWrite("INVOICE_CUSTOMER_REQUIRED");
		let id = original?.id;
		const common = {
			description: "memo" in a ? a.memo : undefined,
			rendering: preview.template
				? { template: preview.template.id, template_version: preview.template.version }
				: undefined,
			automatic_tax: { enabled: preview.automaticTax },
			default_tax_rates: preview.taxRateIds,
		};
		if (a.kind === "subscribe" && plan) {
			const sub = await stripe.subscriptions.create(
				{
					customer: owner.external,
					collection_method: "send_invoice",
					days_until_due: preview.netTermsDays,
					items: recurringCheckoutLines(plan, a.quantities ?? {}),
					automatic_tax: common.automatic_tax,
					default_tax_rates: common.default_tax_rates,
					metadata: {
						...recurringCheckoutMetadata(owner.account, plan),
						quotum_invoice_intent: op.id,
					},
				},
				options("subscribe"),
			);
			await save("subscription", sub.id);
			if (typeof sub.latest_invoice !== "string") throw new Error("Missing initial invoice");
			id = sub.latest_invoice;
			const draft = await stripe.invoices.update(
				id,
				{ ...common, auto_advance: false },
				options("hold"),
			);
			await save("draft", id);
			if (draft.status !== "draft") throw new Error("Initial invoice already advanced");
			if (
				draft.lines.has_more ||
				draft.lines.data.some((l) => l.parent?.type === "invoice_item_details")
			)
				throw new Error("Inspect additional pending subscription items");
			if (a.removeLines || a.customLineItems) {
				const remove = draft.lines.data.filter(
					(_, n) => a.customLineItems || a.removeLines?.includes(`plan:${n}`),
				);
				if (remove.length) {
					await stripe.invoices.removeLines(
						id,
						{ lines: remove.map((l) => ({ id: l.id, behavior: "delete" })) },
						options("remove"),
					);
					await save("removed", id);
				}
			}
			if (a.customLineItems || a.addLines) {
				await stripe.invoices.addLines(
					id,
					{ lines: (a.customLineItems ?? a.addLines ?? []).map(lineInput) },
					options("add"),
				);
				await save("added", id);
			}
		}
		if (a.kind === "create" || a.kind === "reissue" || a.kind === "change") {
			const draft = await stripe.invoices.create(
				{
					...common,
					discounts: "",
					customer: owner.external,
					currency: preview.currency,
					collection_method: "send_invoice",
					auto_advance: false,
					pending_invoice_items_behavior: "exclude",
					days_until_due: preview.netTermsDays,
					metadata: {
						quotum_operation: op.id,
						...(a.kind === "change" ? { quotum_change: a.subscriptionId } : {}),
						...(original ? { quotum_replaces: original.id } : {}),
					},
				},
				options("draft"),
			);
			id = draft.id;
			await save("draft", id);
			await stripe.invoices.addLines(id, { lines: preview.lines.map(lineInput) }, options("lines"));
			await save("lines", id);
		}
		if (!id) throw new Error("Missing invoice identity");
		const currentId = id;
		const fresh = () => this.sync(pid, owner, stripe, currentId);
		const finalize = async () => {
			const current = await fresh();
			if (current.total !== preview.totalMinor || current.status !== "draft")
				throw new Error("Review changed draft");
			const finalized = await stripe.invoices.finalizeInvoice(
				currentId,
				{ auto_advance: false },
				options("finalize"),
			);
			await save("finalized", finalized.id);
			return finalized;
		};
		const send = async () => {
			await stripe.invoices.sendInvoice(currentId, {}, options("send"));
			await save("sent", currentId);
		};
		if (a.kind === "reissue" && original) {
			const updated = await fresh();
			const beforeReplacement = await completeInvoice(stripe, original.id);
			if (
				beforeReplacement.customer !== owner.external ||
				invoiceHash(snapshot(original)) !== invoiceHash(snapshot(beforeReplacement))
			)
				throw new Error("Source invoice changed during replacement");
			if (updated.total !== preview.totalMinor || updated.status !== "draft")
				throw new Error("Replacement requires review");
			if (original.status === "paid") {
				if (a.issueMethod === "draft") throw new Error("Paid replacements require finalization");
				const note = await stripe.creditNotes.create(
					{
						invoice: original.id,
						amount: original.total,
						credit_amount: original.total,
						memo: a.reason,
					},
					options("replace-credit"),
				);
				await save("credit", note.id);
				const customer = await stripe.customers.retrieve(owner.external);
				if (customer.deleted || customer.balance !== -original.total)
					throw new Error("Replacement credit was not available in full");
			} else {
				const voided = await stripe.invoices.voidInvoice(original.id, {}, options("void"));
				await save("void", voided.id);
			}
			await this.sync(pid, owner, stripe, original.id);
		}
		if (
			a.kind === "create" ||
			a.kind === "reissue" ||
			a.kind === "subscribe" ||
			a.kind === "change"
		) {
			const issue =
				terms?.issueMethod ?? a.issueMethod ?? (a.kind === "create" ? "draft" : "finalize");
			if (issue !== "draft") {
				const issued = await finalize();
				if (a.kind === "change" && plan) {
					const subscription = await stripe.subscriptions.update(
						a.subscriptionId,
						{
							items: subItems,
							proration_behavior: "none",
							automatic_tax: common.automatic_tax,
							default_tax_rates: common.default_tax_rates,
							days_until_due: preview.netTermsDays,
							metadata: {
								...recurringCheckoutMetadata(owner.account, plan),
								quotum_invoice_intent: op.id,
							},
						},
						options("change"),
					);
					await save("subscription", subscription.id);
					await this.activate(project, stripe, subscription.id, op.providerAccountId);
				}
				if (a.kind === "subscribe")
					await this.activateInvoice(project, stripe, issued, op.providerAccountId);
				if (
					original?.status === "paid" &&
					issued.amount_remaining !== Math.max(0, issued.total - original.total)
				)
					throw new Error("Unexpected credit allocation");
				if (issue === "send" && issued.status === "open") await send();
			}
		} else if (a.kind === "update" && original) {
			const update: Stripe.InvoiceUpdateParams = { description: a.memo };
			if (original.status === "draft")
				Object.assign(update, common, a.netTermsDays ? { days_until_due: a.netTermsDays } : {});
			else if (a.netTermsDays)
				update.due_date = Math.floor(Date.now() / 1000) + a.netTermsDays * 86400;
			if (a.excludedPaymentMethodTypes) {
				const types = original.payment_settings.payment_method_types;
				if (!types?.length) throw new RejectedProviderWrite("INVOICE_PAYMENT_SETTINGS_UNAVAILABLE");
				const next = types.filter((t) => !a.excludedPaymentMethodTypes?.includes(t));
				if (!next.length) throw new RejectedProviderWrite("INVOICE_PAYMENT_METHOD_REQUIRED");
				update.payment_settings = { payment_method_types: next };
			}
			await stripe.invoices.update(id, update, options("update"));
			await save("update", id);
			const remove = a.customLineItems ? original.lines.data.map((l) => l.id) : a.removeLines;
			if (remove?.length) {
				await stripe.invoices.removeLines(
					id,
					{ lines: remove.map((line) => ({ id: line, behavior: "delete" })) },
					options("remove"),
				);
				await save("removed", id);
			}
			const add = a.customLineItems ?? a.addLines;
			if (add?.length) {
				await stripe.invoices.addLines(id, { lines: add.map(lineInput) }, options("add"));
				await save("added", id);
			}
		} else if (a.kind === "finalize") {
			const i = await finalize();
			await this.activateInvoice(project, stripe, i, op.providerAccountId);
			if (a.send && i.status === "open") await send();
		} else if (a.kind === "send") await send();
		else if (a.kind === "pay") {
			try {
				const paid = await stripe.invoices.pay(
					id,
					a.payment.mode === "external"
						? { paid_out_of_band: true }
						: { off_session: true, payment_method: a.payment.paymentMethodId },
					options("pay"),
				);
				await save("payment", paid.id);
			} catch (error) {
				if (error instanceof Stripe.errors.StripeCardError) {
					await fresh();
					throw new RejectedProviderWrite(
						error.code === "authentication_required"
							? "INVOICE_AUTHENTICATION_REQUIRED"
							: "INVOICE_CARD_DECLINED",
					);
				}
				throw error;
			}
		} else if (a.kind === "void") {
			await stripe.invoices.voidInvoice(id, {}, options("void"));
			await save("void", id);
		} else if (a.kind === "issue_credit_note" && original) {
			const note = await stripe.creditNotes.create(creditParams(a, original), options("credit"));
			await save("credit", note.id);
		}
		if (a.kind === "reissue" && original) await save("replaced", original.id);
		const invoice = await fresh();
		await save("completed", invoice.id);
		return {
			providerObjectId: invoice.id,
			result: { status: invoice.status, remainingMinor: invoice.amount_remaining },
		};
	}
}
