import { z } from "zod";
import { BillingError } from "./errors";
import { currencyCode } from "./price-books";
export const currencyReview = z
	.object({
		billingAccountId: z.string().trim().min(1).max(200).optional(),
		currency: currencyCode.optional(),
	})
	.strict();
export const currencyReport = z.object({
	enabled: z.boolean(),
	revision: z.number().nullable(),
	paidAccounts: z.number(),
	conflicts: z.number(),
	pendingAccounts: z.number(),
	missingBindings: z.number(),
	missingCaps: z.number(),
	history: z.array(z.string()),
	obligations: z.array(z.string()),
	pending: z.array(z.string()),
	locked: z.string().nullable(),
	reviewRequired: z.boolean(),
	reviewHash: z.string(),
});
const previewToken = z.string().length(64);
export const merchantPricingExecution = currencyReview.extend({ previewToken });
export const merchantPricingPreview = currencyReport.extend({ previewToken });
export type CurrencyReview = z.infer<typeof currencyReview>;
export function unavailable(): never {
	throw new BillingError(
		"No published web price in the selected currency",
		"CURRENCY_UNAVAILABLE",
		409,
	);
}
export function assertSelection(
	enabled: boolean,
	state: {
		locked: string | null;
		reviewRequired: boolean;
		pending: string[];
		obligations: string[];
	},
	requested?: string,
) {
	const currency = requested?.toUpperCase();
	if (!enabled) {
		if (currency)
			throw new BillingError(
				"Activate price books before choosing a currency",
				"PRICING_NOT_ENABLED",
				409,
			);
		return;
	}
	if (state.reviewRequired)
		throw new BillingError(
			"An operator must resolve this account's currencies",
			"CURRENCY_REVIEW_REQUIRED",
			409,
		);
	const fixed = state.locked ?? state.pending[0] ?? state.obligations[0];
	if (
		[...state.pending, ...state.obligations, ...(currency ? [currency] : [])].some(
			(v) => v !== fixed,
		) &&
		fixed
	)
		throw new BillingError(
			"Currency does not match the account's payments or open obligations",
			"CURRENCY_MISMATCH",
			409,
		);
	return fixed ?? currency;
}
