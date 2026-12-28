import { z } from "zod";
import { unavailable } from "../billing/currency";
import { positiveDecimal } from "../billing/decimal";
import { priceEntries } from "../billing/dimensional-overage";
import { dimensionValues, ratingTrace, selectRating } from "../billing/dimensions";
import { InvalidRequestError } from "../billing/errors";
import { currencyCode } from "../billing/price-books";
import { calculateRateCardQuantity } from "../billing/pricing";
import { checkNewCatalogIntent } from "./control-plane";
import { catalogIntentSchema } from "./intent-schema";
export const simulationInput = z
	.object({
		catalog: catalogIntentSchema,
		featureKey: z.string().min(1),
		planKey: z.string().min(1).optional(),
		quantity: z.string().min(1).max(60),
		dimensions: dimensionValues.optional(),
		currency: currencyCode.optional(),
	})
	.strict();
export const simulationResult = z.object({
	pricing: ratingTrace.optional(),
	walletQuantity: z.string().optional(),
	walletFeatureKey: z.string().optional(),
	amountMinor: z.string().optional(),
	currency: z.string().optional(),
	billableQuantity: z.string().optional(),
});
export function simulatePricing(input: z.infer<typeof simulationInput>) {
	const { working } = checkNewCatalogIntent(input.catalog);
	const feature = working.features.find((f) => f.key === input.featureKey);
	if (!feature) throw new InvalidRequestError("Unknown meter");
	const quantity = positiveDecimal(input.quantity, "quantity", feature.creditScale);
	if (!input.planKey) {
		const card = working.rateCards.find((r) => r.meterFeatureKey === input.featureKey);
		const wallet = working.features.find((f) => f.key === card?.walletFeatureKey);
		if (!card || !wallet || input.currency)
			throw new InvalidRequestError("Choose a rate card or provide the overage plan key");
		const rating = selectRating(
			feature.dimensions ? { ...card, dimensions: feature.dimensions } : null,
			input.dimensions,
			card.ratePerUnit,
			null,
		);
		return {
			walletQuantity: calculateRateCardQuantity({
				...card,
				quantity,
				rating,
				pricingModel: card.pricingModel ?? "flat",
				meterScale: feature.creditScale,
				walletScale: wallet.creditScale,
			}),
			walletFeatureKey: wallet.key,
			pricing: rating,
		};
	}
	const plan = working.plans.find((p) => p.key === input.planKey);
	const item = plan?.items.find(
		(i) => i.featureKey === input.featureKey && i.itemKind === "meter_limit",
	);
	const price = item?.price;
	if (!price || !item) throw new InvalidRequestError("Unknown overage price");
	const currency = input.currency?.toUpperCase() ?? price.currency;
	const alt = price.priceBook?.find((b) => b.currency === currency);
	if (!alt && currency !== price.currency) unavailable();
	const rate = alt?.unitAmountMinor ?? price.unitAmountMinor;
	const pricing = selectRating(
		feature.dimensions ? { dimensions: feature.dimensions, multipliers: price.multipliers } : null,
		input.dimensions,
		String(rate),
		null,
	);
	const charge = priceEntries(
		{
			pricingModel: price.pricingModel ?? "flat",
			unitAmountMinor: BigInt(rate),
			billingUnits: price.billingUnits,
			tiers: (price.tiers ?? []).map((t, i) => ({
				upToQuantity: t.upToQuantity,
				unitAmountMinor: BigInt(alt?.tiers?.[i]?.unitAmountMinor ?? t.unitAmountMinor),
				flatAmountMinor: BigInt((alt ? alt.tiers?.[i] : t)?.flatAmountMinor ?? 0),
			})),
		},
		item.quantity ?? "0",
		[
			{
				eventId: "sample",
				quantity,
				pricing: pricing ?? {
					dimensions: {},
					rule: null,
					revision: null,
					multipliers: [],
					ratePerUnit: String(rate),
				},
			},
		],
	);
	return {
		currency,
		pricing,
		amountMinor: String(charge.amountMinor),
		billableQuantity: charge.billableQuantity,
	};
}
