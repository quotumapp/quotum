import { sql } from "drizzle-orm";
import { z } from "zod";
import type { InvoiceAction, InvoiceTerms } from "../../billing/invoicing";
import type {
	ProviderOperation,
	ProviderOperationOutcome,
} from "../../billing/provider-operations";
import { runTransaction } from "../../db/repository/base";
import { executeOne, executeRows, jsonb } from "../../db/repository/query";
import {
	materializeUsageInvoicePeriod,
	type UsageInvoicePeriodKey,
} from "../../db/repository/usage-invoice-periods";
import type {
	ProjectInstanceContext,
	ProjectInstanceContextResolver,
} from "../../projects/context";
import { isTenantTrafficEligible } from "../../projects/context";
import type { StripeInvoicing } from "./invoicing";

const signal = z.object({
	type: z.string(),
	livemode: z.boolean(),
	data: z.object({
		object: z.object({
			id: z.string(),
			invoice: z.string().nullish(),
			customer: z.string().nullish(),
		}),
	}),
});
export async function observeInvoiceEvent(
	service: StripeInvoicing,
	project: ProjectInstanceContext,
	value: unknown,
) {
	const pid = project.projectInstanceId;
	if (!service.enabled.includes(pid)) return;
	const parsed = signal.safeParse(value);
	if (!parsed.success) return;
	const {
		type,
		livemode,
		data: { object },
	} = parsed.data;
	if (
		!/^(invoice\.(created|paid|updated|payment_failed|finalized|voided|marked_uncollectible)|credit_note\.(created|updated|voided))$/.test(
			type,
		) ||
		livemode !== (project.environment === "production")
	)
		return;
	const id = type.startsWith("credit_note.") ? object.invoice : object.id;
	if (!id || !object.customer) return;
	const { config, stripe } = await service.context(project, true);
	const owner = await executeOne<{ account: string; external: string; id: string }>(
		service.database,
		sql`SELECT c.id,c.billing_account_id account,p.external_customer_id external FROM provider_customers p JOIN customers c ON c.project_id=p.project_id AND c.id=p.customer_id WHERE p.project_id=${pid} AND p.provider='stripe' AND p.external_customer_id=${object.customer} AND (p.provider_account_id IS NULL OR p.provider_account_id=${config.accountIdentity}) AND c.erased_at IS NULL`,
	);
	if (!owner) return;
	const invoice = await service.sync(
		pid,
		owner,
		stripe,
		id,
		undefined,
		type === "invoice.payment_failed",
	);
	if (type === "invoice.finalized")
		await service.activateInvoice(project, stripe, invoice, config.accountIdentity);
}

export async function recoverInvoice(
	service: StripeInvoicing,
	project: ProjectInstanceContext,
	op: ProviderOperation,
): Promise<Exclude<ProviderOperationOutcome, { status: "failed" }>> {
	const { stripe, config } = await service.context(project, true);
	if (
		config.versionId !== op.connectionVersionId ||
		config.accountIdentity !== op.providerAccountId
	)
		return { status: "requires_review", errorCode: "INVOICE_CONNECTION_CHANGED" };
	const pid = project.projectInstanceId;
	const owner = await service.repo.owner(pid, op.billingAccountId, op.providerAccountId);
	const row = await executeOne<{ checkpoint: Record<string, string> }>(
		service.database,
		sql`SELECT checkpoint FROM provider_operations WHERE project_id=${pid} AND id=${op.id}`,
	);
	const saved = row?.checkpoint ?? {};
	if (saved.trial)
		return { status: "succeeded", providerObjectId: saved.trial, result: { status: "trialing" } };
	const id =
		saved.completed ??
		saved.draft ??
		(op.request.invoiceId
			? await service.repo.externalId(pid, owner.id, String(op.request.invoiceId))
			: null);
	if (id) {
		const invoice = await service.sync(pid, owner, stripe, id);
		if (
			saved.completed ||
			(op.operation === "invoice.pay" && saved.payment === id && invoice.status === "paid") ||
			(op.operation === "invoice.void" && saved.void === id && invoice.status === "void") ||
			(op.operation === "invoice.finalize" && saved.finalized && invoice.status !== "draft") ||
			(op.operation === "invoice.issue_credit_note" && saved.credit)
		) {
			return { status: "succeeded", providerObjectId: id, result: { status: invoice.status } };
		}
	}
	// A missing receipt is not evidence of a rejected charge. Never resend from recovery.
	return { status: "requires_review", errorCode: "INVOICE_RECONCILIATION_REQUIRED" };
}

interface Conversion {
	id: string;
	account: string;
	plan: string;
	conversion: { providerAccountId: string; planVersionId: string; terms: InvoiceTerms };
}
async function convertTrial(
	service: StripeInvoicing,
	project: ProjectInstanceContext,
	row: Conversion,
) {
	const { conversion: c } = row;
	const action: InvoiceAction = {
		kind: "subscribe",
		reason: `Trial conversion ${row.id}`,
		planKey: row.plan,
		issueMethod: "send",
		netTermsDays: c.terms.netTermsDays,
		tax: c.terms.tax,
		invoiceTemplateId: c.terms.invoiceTemplateId,
	};
	const review = await service.review(project, row.account, action);
	if (
		review.config.accountIdentity !== c.providerAccountId ||
		review.plan?.planVersionId !== c.planVersionId
	)
		return { status: "requires_review", error: "TRIAL_PLAN_CHANGED" };
	const receipt = await service.execute(
		project,
		row.account,
		action,
		review.preview.previewToken,
		`trial:${row.id}`,
		"trial-conversion",
	);
	return {
		status: receipt.status === "succeeded" ? "converted" : "requires_review",
		operationId: receipt.id,
	};
}

export async function maintainInvoices(
	service: StripeInvoicing,
	resolver: ProjectInstanceContextResolver,
) {
	const db = service.database;
	const failures: unknown[] = [];
	for (const pid of new Set(service.enabled)) {
		try {
			const context = await resolver.resolveInstanceId(pid);
			if (context.kind !== "resolved" || !isTenantTrafficEligible(context.context)) continue;
			const project = context.context;
			const windows = await executeRows<UsageInvoicePeriodKey>(
				db,
				sql`SELECT DISTINCT w.project_id "projectId",w.subscription_id "subscriptionId",w.anchor_plan_item_id::text "planItemId",w.window_start_at::text "periodStartAt",w.window_end_at::text "periodEndAt"
 FROM usage_windows w JOIN price_components pc ON pc.project_id=w.project_id AND pc.plan_item_id=w.anchor_plan_item_id
 JOIN subscriptions s ON s.id=w.subscription_id AND s.project_id=w.project_id AND s.provider='stripe'
 WHERE w.project_id=${pid} AND w.window_end_at>now() AND w.usage>0 AND pc.threshold_amount_minor IS NOT NULL`,
			);
			for (const key of windows)
				await runTransaction(db, (tx) => materializeUsageInvoicePeriod(tx, key, true));
			const trials = await executeRows<Conversion>(
				db,
				sql`SELECT g.id,c.billing_account_id account,p.key plan,g.invoice_conversion conversion FROM plan_grants g
 JOIN plans p ON g.project_id=p.project_id AND g.plan_id=p.id JOIN customers c ON c.project_id=g.project_id AND c.id=g.customer_id
 WHERE g.project_id=${pid} AND c.erased_at IS NULL AND g.origin='trial' AND g.status='expired' AND g.invoice_conversion->>'status'='pending' ORDER BY g.ends_at LIMIT 25`,
			);
			for (const trial of trials) {
				const result = await convertTrial(service, project, trial).catch(() => ({
					status: "requires_review",
					error: "TRIAL_CONVERSION_UNCERTAIN",
				}));
				await db.execute(
					sql`UPDATE plan_grants SET invoice_conversion=invoice_conversion||${jsonb(result)} WHERE project_id=${pid} AND id=${trial.id} AND invoice_conversion->>'status'='pending'`,
				);
			}
			const outstanding = await executeRows<{ account: string; id: string }>(
				db,
				sql`SELECT c.billing_account_id account,i.external_invoice_id id FROM billing_invoices i JOIN customers c ON c.id=i.customer_id AND c.project_id=i.project_id
 WHERE i.project_id=${pid} AND i.status IN ('draft','open','uncollectible') AND c.erased_at IS NULL AND i.updated_at<now()-interval '5 minutes' ORDER BY i.updated_at LIMIT 25`,
			);
			if (outstanding.length) {
				const { stripe, config } = await service.context(project, true);
				for (const row of outstanding) {
					const owner = await service.repo.owner(pid, row.account, config.accountIdentity);
					if (owner.external) await service.sync(pid, owner, stripe, row.id);
				}
			}
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length)
		throw new AggregateError(failures, "Invoice maintenance failed for one or more environments");
}
