import { z } from "zod";
import { InvalidRequestError } from "./errors";

const amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const currencyCode = z.string().regex(/^[a-zA-Z]{3}$/);
export const priceBookSchema = z
	.array(
		z
			.object({
				currency: currencyCode,
				unitAmountMinor: amount,
				tiers: z
					.array(z.object({ unitAmountMinor: amount, flatAmountMinor: amount.optional() }).strict())
					.max(100)
					.optional(),
				thresholdBilling: z
					.object({ amountMinor: amount.min(1).max(99999999) })
					.strict()
					.optional(),
				providerBindings: z
					.array(
						z
							.object({
								productKey: z.string().trim().min(1).max(120),
								provider: z.enum(["stripe", "paddle"]),
								channel: z.literal("web"),
							})
							.strict(),
					)
					.min(1)
					.max(2),
			})
			.strict(),
	)
	.min(1)
	.max(20);
export type PriceBook = z.infer<typeof priceBookSchema>;
type BookOwner = {
	currency?: string;
	tiers?: unknown[];
	thresholdBilling?: unknown;
	providerBindings: { provider: string; productKey: string }[];
	priceBook?: PriceBook;
};
export function validateBook(price: BookOwner) {
	if (!price.priceBook) return;
	const currencies = new Set(price.currency ? [price.currency.toUpperCase()] : []);
	const products = new Set(price.providerBindings.map((b) => [b.provider, b.productKey].join("/")));
	for (const entry of price.priceBook) {
		entry.currency = entry.currency.toUpperCase();
		if (currencies.has(entry.currency))
			throw new InvalidRequestError("Duplicate price-book currency");
		currencies.add(entry.currency);
		if (
			(entry.tiers?.length ?? 0) !== (price.tiers?.length ?? 0) ||
			!!entry.thresholdBilling !== !!price.thresholdBilling
		)
			throw new InvalidRequestError("Every currency needs the same tiers and threshold coverage");
		const providers = new Set<string>();
		for (const binding of entry.providerBindings) {
			const k = [binding.provider, binding.productKey].join("/");
			if (
				providers.has(binding.provider) ||
				products.has(k) ||
				!price.providerBindings.some((b) => b.provider === binding.provider)
			)
				throw new InvalidRequestError(
					"Each currency requires distinct matching web price bindings",
				);
			providers.add(binding.provider);
			products.add(k);
		}
	}
	price.priceBook.sort((a, b) => a.currency.localeCompare(b.currency));
}
