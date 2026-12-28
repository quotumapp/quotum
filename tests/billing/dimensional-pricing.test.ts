import { describe, expect, it } from "bun:test";
import { assertSelection } from "../../src/billing/currency";
import {
	lineDelta,
	type MonetaryRate,
	monetaryDelta,
	priceEntries,
	reduceEntry,
} from "../../src/billing/dimensional-overage";
import {
	dimensionDefinitions,
	type RatingPolicy,
	selectRating,
	validateDefinitions,
	validateRules,
} from "../../src/billing/dimensions";
import { priceBookSchema, validateBook } from "../../src/billing/price-books";
import { calculateRateCardQuantity } from "../../src/billing/pricing";
import { simulatePricing, simulationInput } from "../../src/catalog/pricing-simulation";

const policy: RatingPolicy = {
	dimensions: [
		{ key: "gpu", type: "string", values: ["H100", "A100"] },
		{ key: "spot", type: "boolean", values: [true, false], fallback: false },
		{ key: "zone", type: "integer", values: [1, 2], fallback: 1 },
	],
	rates: [
		{ key: "gpu", when: { gpu: "H100" }, ratePerUnit: "20" },
		{ key: "zone", when: { gpu: "H100", zone: 2 }, ratePerUnit: "25" },
	],
	multipliers: [
		{ key: "spot", when: { spot: true }, factor: "0.3" },
		{ key: "zone2", when: { zone: 2 }, factor: "1.01" },
	],
};
const entry = (quantity: string, spot = false, eventId = "a") => {
	const pricing = selectRating(policy, { gpu: "H100", spot }, "10", 9);
	if (!pricing) throw new Error("Expected a dimensional price");
	return { quantity, pricing, eventId };
};
const price: MonetaryRate = {
	billingUnits: "1",
	unitAmountMinor: 20n,
	pricingModel: "flat",
	tiers: [],
};
const tiers = [
	{ upToQuantity: "5", unitAmountMinor: 20n, flatAmountMinor: 1n },
	{ upToQuantity: null, unitAmountMinor: 1n, flatAmountMinor: 2n },
];
const base = { productKey: "usd", channel: "web", provider: "stripe" };
const book = priceBookSchema.parse([
	{ currency: "eur", unitAmountMinor: 45, providerBindings: [{ ...base, productKey: "euro" }] },
	{ currency: "JPY", unitAmountMinor: 111, providerBindings: [{ ...base, productKey: "yen" }] },
]);
const meter = {
	key: "compute",
	name: "Compute",
	kind: "metered",
	meterKind: "consumable",
	unit: "hour",
	creditScale: 0,
	filterDimensions: [],
	dimensions: policy.dimensions,
};
const wallet = { ...meter, key: "credits", dimensions: undefined, creditScale: 3 };
const card = {
	meterFeatureKey: "compute",
	walletFeatureKey: "credits",
	ratePerUnit: "10",
	rates: policy.rates,
	multipliers: policy.multipliers,
};
const catalog = { features: [meter, wallet], rateCards: [card], plans: [], topups: [] };
const sample = {
	catalog,
	featureKey: "compute",
	quantity: "10",
	dimensions: { gpu: "H100", spot: true },
};
describe("Dimension rules and exact charges", () => {
	it("validates the authored domain and resolves the most specific rule", () => {
		validateDefinitions(policy.dimensions);
		validateRules(policy.dimensions, policy);
		const input = simulationInput.parse(sample);
		expect(simulatePricing(input)).toMatchObject({
			walletFeatureKey: "credits",
			walletQuantity: "60",
			pricing: { rule: "gpu" },
		});
		expect(
			simulatePricing({ ...input, dimensions: { gpu: "H100", zone: 2, spot: true } }),
		).toMatchObject({ walletQuantity: "75.75", pricing: { rule: "zone" } });
		expect(simulatePricing({ ...input, dimensions: { gpu: "A100" } })).toMatchObject({
			walletQuantity: "100",
			pricing: { rule: null },
		});
		for (const options of [
			{ featureKey: "absent" },
			{ planKey: "absent" },
			{ currency: "EUR" },
			{ dimensions: { gpu: "V100" } },
			{ dimensions: { gpu: "H100", spot: 1 } },
			{ dimensions: {} },
		])
			expect(() => simulatePricing(simulationInput.parse({ ...input, ...options }))).toThrow();
		expect(() => selectRating(null, { gpu: "H100" }, "1", null)).toThrow();
		expect(selectRating(null, undefined, "1", null)).toBeUndefined();
	});
	it("refuses ambiguous predicates, empty or unbounded rules and malformed values", () => {
		const def = policy.dimensions;
		for (const values of [[], [true, true], ["oops"]]) {
			if (!values.length)
				expect(
					dimensionDefinitions.safeParse([{ key: "x", type: "boolean", values }]).success,
				).toBeFalse();
			else expect(() => validateDefinitions([{ key: "x", type: "boolean", values }])).toThrow();
		}
		expect(() => validateDefinitions([...def, ...def])).toThrow();
		expect(() =>
			validateDefinitions([{ key: "x", type: "integer", values: [1], fallback: 2 }]),
		).toThrow();
		expect(() => validateRules(undefined, policy)).toThrow();
		expect(() => validateRules(def, policy, true)).toThrow();
		const rate = { key: "a", ratePerUnit: "11", when: { gpu: "H100" } };
		for (const when of [{ spot: true }, {}, { zone: 3 }] as Record<string, number | boolean>[])
			expect(() => validateRules(def, { rates: [rate, { ...rate, key: "b", when }] })).toThrow();
		expect(() =>
			validateRules(def, { multipliers: [{ key: "x", factor: "-1", when: rate.when }] }),
		).toThrow();
	});
	it("applies one allowance and rounds the invoice once, including signed corrections", () => {
		const entries = [entry("5"), entry("6", true, "b"), entry("4", false, "c")];
		const charge = priceEntries(price, "7", entries);
		expect(charge.amountMinor).toBe(104n);
		expect(charge.lines.map((l) => l.amountMinor)).toEqual(["24", "80"]);
		const corrected = priceEntries(price, "7", reduceEntry(entries, "a", "5"));
		expect(lineDelta(corrected.lines, charge.lines).map((l) => l.amountMinor)).toEqual([
			"-20",
			"-24",
		]);
		expect(lineDelta(charge.lines, charge.lines)).toEqual([]);
		expect(() => reduceEntry(entries, "a", "6")).toThrow();
		const half = priceEntries({ ...price, unitAmountMinor: 1n }, "0", [
			entry("0.5"),
			entry("0.5", true),
		]);
		expect(half.amountMinor).toBe(1n);
	});
	it("resumes the exact ledger across allowance, tier and multiplier changes", () => {
		const values = [
			entry("1.1", true),
			entry("2", true),
			entry("3.9"),
			entry("0.01", true),
			entry("15"),
			entry("7.4", true),
		];
		for (const model of ["flat", "graduated", "volume"] as const) {
			const rate = {
				...price,
				pricingModel: model,
				tiers: model === "flat" ? [] : tiers,
				billingUnits: "1.3",
			};
			let checkpoint = priceEntries(rate, "2", []).state;
			for (const [i, event] of values.entries()) {
				const next = priceEntries(rate, "2", [event], checkpoint);
				const full = priceEntries(rate, "2", values.slice(0, i + 1));
				expect(next.state).toEqual(full.state);
				expect(monetaryDelta(rate, "2", [], event.pricing, event.quantity, false, checkpoint)).toBe(
					full.amountMinor - BigInt(checkpoint.amountMinor),
				);
				checkpoint = JSON.parse(JSON.stringify(next.state));
			}
		}
	});
	it("shares graduated boundaries, charges each tier fee once and covers volume peaks", () => {
		const graduated = { ...price, pricingModel: "graduated" as const, tiers };
		const charge = priceEntries(graduated, "0", [entry("4"), entry("4", true)]);
		expect(charge.amountMinor).toBe(89n);
		const volume = { ...graduated, pricingModel: "volume" as const };
		expect(priceEntries(volume, "0", [entry("4"), entry("4", true)]).amountMinor).toBe(7n);
		const trace = entry("1").pricing;
		expect(monetaryDelta(volume, "1", [], trace, "8", true)).toBe(101n);
		expect(monetaryDelta(volume, "0", [entry("5")], trace, "1")).toBe(-93n);
		const quote = {
			pricingModel: "volume" as const,
			quantity: "9",
			tiers: [
				{ upToQuantity: "5", ratePerUnit: "20" },
				{ upToQuantity: null, ratePerUnit: "1" },
			],
			ratePerUnit: "1",
			rating: entry("9", true).pricing,
		};
		expect(calculateRateCardQuantity({ ...quote, hold: true })).toBe("30");
		expect(calculateRateCardQuantity(quote)).toBe("2.7");
	});
	it("matches exact web books and requires cap, threshold and tier coverage", () => {
		const component = { currency: "USD", priceBook: book, providerBindings: [base] };
		validateBook(component);
		expect(book.map((b) => b.currency)).toEqual(["EUR", "JPY"]);
		for (const bad of [
			{ ...component, tiers: [{}] },
			{ ...component, thresholdBilling: {} },
			{ ...component, priceBook: [...book, ...book] },
			{ ...component, providerBindings: [] },
		])
			expect(() => validateBook(bad)).toThrow();
		const overage = {
			...price,
			unitAmountMinor: 20,
			currency: "USD",
			providerBindings: [base],
			key: "compute_price",
			minimumQuantity: 1,
			maximumQuantity: null,
			billingInterval: "month",
			taxBehavior: "exclusive",
			priceBook: book,
			multipliers: policy.multipliers,
		};
		const plan = {
			key: "pro",
			name: "Pro",
			kind: "base",
			version: 1,
			items: [
				{
					itemKind: "meter_limit",
					featureKey: "compute",
					quantity: "2",
					reset: { interval: "month", intervalCount: 1 },
					overage: { policy: "allowed", price: overage },
				},
			],
		};
		const simulate = (row: unknown) =>
			simulatePricing(
				simulationInput.parse({
					...sample,
					planKey: "pro",
					currency: "eur",
					catalog: { ...catalog, plans: [row], rateCards: [] },
				}),
			);
		expect(simulate(plan)).toMatchObject({
			billableQuantity: "8",
			currency: "EUR",
			amountMinor: "108",
		});
		expect(() =>
			simulate({
				...plan,
				controls: [
					{
						controlKind: "spend_limit",
						currency: "USD",
						limitValue: "300",
						interval: "month",
						featureKey: null,
					},
				],
			}),
		).toThrow();
	});
	it("uses durable choices and keeps ambiguous claims blocking", () => {
		const state = { reviewRequired: false, locked: null, pending: [], obligations: [] };
		expect(assertSelection(false, state)).toBeUndefined();
		expect(() => assertSelection(false, state, "JPY")).toThrow();
		expect(assertSelection(true, state, "eur")).toBe("EUR");
		expect(assertSelection(true, { ...state, obligations: ["JPY"] })).toBe("JPY");
		expect(() => assertSelection(true, { ...state, locked: "EUR", pending: ["USD"] })).toThrow();
		expect(() => assertSelection(true, { ...state, reviewRequired: true })).toThrow();
	});
});
