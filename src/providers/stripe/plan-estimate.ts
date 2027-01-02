import type Stripe from "stripe";
import type { PlanAmounts, PlanQuote, PlanQuoteRequest } from "../../billing/customer-plans";

// Never present an upcoming invoice (which can include unrelated items and renewals)
// as the amount due today. Only attribute this subscription's new prorations.
export async function estimatePlanChange(
	create: ((params: Stripe.InvoiceCreatePreviewParams) => Promise<Stripe.Invoice>) | undefined,
	input: Pick<PlanQuoteRequest, "customer" | "intent">,
	preview: Pick<
		PlanQuote["preview"],
		"prorationBehavior" | "effectiveAt" | "effectiveMode" | "currency"
	>,
	items: Stripe.InvoiceCreatePreviewParams.SubscriptionDetails.Item[],
): Promise<PlanAmounts | null> {
	const { customer, intent } = input;
	const mode = preview.prorationBehavior;
	if (
		!customer ||
		intent.kind !== "subscription_change" ||
		!mode ||
		!preview.effectiveAt ||
		preview.effectiveMode !== "immediate" ||
		!items.some((i) => i.id)
	)
		return null;
	if (mode === "none") return { prorationMinor: 0, dueNowMinor: 0 };
	if (!create) return null;
	const subscription = intent.externalSubscriptionId;
	const at = Math.floor(Date.parse(preview.effectiveAt) / 1000);
	try {
		const invoice = await create({
			customer,
			subscription,
			subscription_details: {
				items,
				proration_behavior: mode,
				proration_date: at,
			},
		});
		if (
			invoice.lines.has_more ||
			invoice.currency.toUpperCase() !== preview.currency?.toUpperCase() ||
			(typeof invoice.customer === "string" ? invoice.customer : invoice.customer?.id) !==
				customer ||
			(invoice.automatic_tax.enabled && invoice.automatic_tax.status !== "complete")
		)
			return null;
		const adjustments = invoice.lines.data.filter((line) => {
			const detail = line.parent?.subscription_item_details;
			return detail?.proration && detail.subscription === subscription && line.period.start === at;
		});
		if (adjustments.length === 0 || adjustments.some((line) => !Number.isSafeInteger(line.amount)))
			return null;
		const amount = adjustments.reduce((sum, line) => sum + BigInt(line.amount), 0n);
		if (!Number.isSafeInteger(Number(amount))) return null;
		const immediate =
			mode === "always_invoice" &&
			invoice.collection_method === "charge_automatically" &&
			invoice.due_date === null &&
			Number.isSafeInteger(invoice.starting_balance) &&
			invoice.starting_balance <= 0 &&
			adjustments.length === invoice.lines.data.length &&
			Number.isSafeInteger(invoice.amount_due) &&
			invoice.amount_due >= 0;
		return { prorationMinor: Number(amount), dueNowMinor: immediate ? invoice.amount_due : null };
	} catch {
		// No provider error, identifier or raw line description belongs in the customer response.
		return null;
	}
}
