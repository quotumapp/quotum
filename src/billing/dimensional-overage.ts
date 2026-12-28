import { decimalToUnits, signedDecimalToUnits, unitsToDecimal } from "./decimal";
import { factorRatio, type RatingTrace } from "./dimensions";
import { InvalidRequestError } from "./errors";
import type { PricingModel } from "./pricing";

export interface RatedEntry {
	eventId: string;
	quantity: string;
	pricing: RatingTrace;
}
export interface RatedLine {
	dimensions: RatingTrace["dimensions"];
	quantity: string;
	amountMinor: string;
}
export interface MonetaryRate {
	billingUnits: string;
	unitAmountMinor: bigint;
	pricingModel: PricingModel;
	tiers: Array<{ upToQuantity: string | null; unitAmountMinor: bigint; flatAmountMinor: bigint }>;
}
const units = (q: string) => decimalToUnits(q, 9);

/** Consume the one shared allowance in ledger order. Round the running total, so the
 * differences attributed to dimension groups always add up to the settled amount. */
export function priceEntries(price: MonetaryRate, included: string, entries: RatedEntry[]) {
	let allowance = units(included);
	const usage = entries.reduce((n, r) => n + units(r.quantity), 0n);
	const billable = usage > allowance ? usage - allowance : 0n;
	const billingUnits = units(price.billingUnits);
	const tiers = price.tiers.map((t) => ({
		...t,
		end: t.upToQuantity === null ? null : units(t.upToQuantity),
	}));
	const volume =
		price.pricingModel === "volume"
			? tiers.find((t) => t.end === null || t.end >= billable)
			: undefined;
	const lines = new Map<string, RatedLine>();
	let denominator = 1n,
		total = 0n,
		amount = 0n,
		offset = 0n,
		tierIndex = 0;
	for (const entry of entries) {
		const qty = units(entry.quantity);
		if (qty <= allowance) {
			allowance -= qty;
			continue;
		}
		const excess = qty - allowance;
		allowance = 0n;
		let remaining = excess;
		let numerator = 0n;
		while (remaining > 0n) {
			const tier = volume ?? tiers[tierIndex];
			const boundary = volume ? null : tier?.end;
			const portion =
				boundary != null && boundary - offset < remaining ? boundary - offset : remaining;
			const first = offset === 0n || (!volume && offset === tiers[tierIndex - 1]?.end);
			numerator +=
				portion * (tier?.unitAmountMinor ?? price.unitAmountMinor) +
				(first ? (tier?.flatAmountMinor ?? 0n) * billingUnits : 0n);
			offset += portion;
			remaining -= portion;
			if (boundary === offset) tierIndex++;
		}
		const factor = factorRatio(entry.pricing);
		if (factor.denominator > denominator) {
			total *= factor.denominator / denominator;
			denominator = factor.denominator;
		}
		total += numerator * factor.numerator * (denominator / factor.denominator);
		const divisor = billingUnits * denominator;
		const next = (total + divisor / 2n) / divisor;
		const dimensions = entry.pricing.dimensions;
		const key = JSON.stringify(
			Object.entries(dimensions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		);
		const line = lines.get(key);
		lines.set(key, {
			dimensions,
			quantity: unitsToDecimal(units(line?.quantity ?? "0") + excess, 9),
			amountMinor: String(BigInt(line?.amountMinor ?? 0) + next - amount),
		});
		amount = next;
	}
	return {
		amountMinor: amount,
		usageQuantity: unitsToDecimal(usage, 9),
		billableQuantity: unitsToDecimal(billable, 9),
		lines: [...lines.values()],
	};
}

export function monetaryDelta(
	price: MonetaryRate,
	included: string,
	entries: RatedEntry[],
	pricing: RatingTrace,
	quantity: string,
	hold = false,
) {
	const current = priceEntries(price, included, entries);
	const candidates = [quantity];
	if (hold && price.pricingModel === "volume") {
		for (const tier of price.tiers) {
			if (tier.upToQuantity === null) continue;
			const boundary = units(included) + units(tier.upToQuantity) - units(current.usageQuantity);
			if (boundary > 0n && boundary < units(quantity)) candidates.push(unitsToDecimal(boundary, 9));
		}
	}
	let delta: bigint | undefined = hold ? 0n : undefined;
	for (const q of candidates) {
		const change =
			priceEntries(price, included, [...entries, { quantity: q, eventId: "", pricing }])
				.amountMinor - current.amountMinor;
		if (delta === undefined || change > delta) delta = change;
	}
	return delta ?? 0n;
}

export function reduceEntry(entries: RatedEntry[], eventId: string, quantity: string) {
	return entries.map((e) => {
		if (e.eventId !== eventId) return e;
		const next = units(e.quantity) - units(quantity);
		if (next < 0n) throw new InvalidRequestError("Correction exceeds metered usage");
		return { ...e, quantity: unitsToDecimal(next, 9) };
	});
}

export function lineDelta(current: RatedLine[], prior: RatedLine[]) {
	const groups = new Map<
		string,
		{ dimensions: RatingTrace["dimensions"]; amount: bigint; quantity: bigint }
	>();
	for (const [lines, sign] of [
		[current, 1n],
		[prior, -1n],
	] as const)
		for (const line of lines) {
			const key = JSON.stringify(
				Object.entries(line.dimensions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
			);
			const group = groups.get(key) ?? { dimensions: line.dimensions, amount: 0n, quantity: 0n };
			group.amount += sign * BigInt(line.amountMinor);
			group.quantity += sign * signedDecimalToUnits(line.quantity, 9);
			groups.set(key, group);
		}
	return [...groups.values()]
		.filter((l) => l.amount !== 0n || l.quantity !== 0n)
		.map((l) => ({
			dimensions: l.dimensions,
			amountMinor: String(l.amount),
			quantity: unitsToDecimal(l.quantity, 9),
		}));
}
