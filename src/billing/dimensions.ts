import { z } from "zod";
import { canonicalDecimal, decimalToUnits, positiveDecimal } from "./decimal";
import { InvalidRequestError } from "./errors";

const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
const scalar = z.union([z.string().min(1).max(120), z.number().int(), z.boolean()]);
const decimal = z.string().min(1).max(80);
export const dimensionValues = z.record(key, scalar);
export const dimensionDefinitions = z
	.array(
		z
			.object({
				key,
				type: z.enum(["string", "integer", "boolean"]),
				values: z.array(scalar).min(1).max(100),
				fallback: scalar.optional(),
			})
			.strict(),
	)
	.min(1)
	.max(8);
const match = z.object({ key, when: dimensionValues });
export const rateRules = z.array(match.extend({ ratePerUnit: decimal }).strict()).max(100);
export const multipliers = z.array(match.extend({ factor: decimal }).strict()).max(100);
export const ratingTrace = z.object({
	currency: z.string().optional(),
	amountMinor: z.string().optional(),
	dimensions: dimensionValues,
	rule: z.string().nullable(),
	ratePerUnit: decimal,
	multipliers: z.array(z.object({ key, factor: decimal })),
	revision: z.number().int().nullable(),
});
export type Dimensions = z.infer<typeof dimensionValues>;
export type Definitions = z.infer<typeof dimensionDefinitions>;
export type RatingTrace = z.infer<typeof ratingTrace>;
export type Rules = {
	rates?: z.infer<typeof rateRules>;
	multipliers?: z.infer<typeof multipliers>;
};
export type RatingPolicy = Rules & { dimensions: Definitions };

function distinct(keys: string[]) {
	if (new Set(keys).size !== keys.length)
		throw new InvalidRequestError("Duplicate pricing dimension or rule key");
}
export function validateDefinitions(definitions: Definitions) {
	distinct(definitions.map((d) => d.key));
	for (const d of definitions) {
		if (
			["constructor", "prototype"].includes(d.key) ||
			new Set(d.values).size !== d.values.length ||
			d.values.some((v) => typeof v !== (d.type === "integer" ? "number" : d.type)) ||
			(d.fallback !== undefined && !d.values.includes(d.fallback))
		)
			throw new InvalidRequestError(`Invalid allowed values or fallback for ${d.key}`);
	}
}
function checkValues(definitions: Definitions, values: Dimensions) {
	for (const [k, v] of Object.entries(values)) {
		if (!definitions.find((d) => d.key === k)?.values.includes(v))
			throw new InvalidRequestError(`Undeclared pricing dimension or invalid value for ${k}`);
	}
}

export function validateRules(definitions: Definitions | undefined, rules: Rules, tiered = false) {
	const all = [...(rules.rates ?? []), ...(rules.multipliers ?? [])];
	if (!all.length) return;
	if (!definitions)
		throw new InvalidRequestError("Pricing rules require a bounded dimension declaration");
	distinct(all.map((r) => r.key));
	for (const rule of all) {
		if (!Object.keys(rule.when).length) throw new InvalidRequestError("Empty pricing condition");
		checkValues(definitions, rule.when);
		if ("factor" in rule) positiveDecimal(rule.factor, "factor", 18);
		else positiveDecimal(rule.ratePerUnit, "ratePerUnit", 18);
	}
	if (tiered && rules.rates?.length)
		throw new InvalidRequestError("Use dimension multipliers on tiered rates");
	for (const [i, a] of (rules.rates ?? []).entries()) {
		for (const b of (rules.rates ?? []).slice(i + 1)) {
			if (
				Object.keys(a.when).length === Object.keys(b.when).length &&
				Object.entries(a.when).every(([k, v]) => !Object.hasOwn(b.when, k) || b.when[k] === v)
			)
				throw new InvalidRequestError(`Ambiguous pricing rules ${a.key} and ${b.key}`);
		}
	}
}

export function selectRating(
	policy: RatingPolicy | null | undefined,
	input: Dimensions | undefined,
	base: string,
	revision: number | null,
): RatingTrace | undefined {
	if (!policy) {
		if (input && Object.keys(input).length)
			throw new InvalidRequestError("No dimensions are declared for this price");
		return;
	}
	checkValues(policy.dimensions, input ?? {});
	const dimensions: Dimensions = {};
	for (const d of policy.dimensions) {
		const value = input && Object.hasOwn(input, d.key) ? input[d.key] : d.fallback;
		if (value === undefined) throw new InvalidRequestError(`Missing pricing dimension ${d.key}`);
		dimensions[d.key] = value;
	}
	const matches = (r: { when: Dimensions }) =>
		Object.entries(r.when).every(([k, v]) => dimensions[k] === v);
	const chosen = policy.rates
		?.filter(matches)
		.sort((a, b) => Object.keys(b.when).length - Object.keys(a.when).length)[0];
	return {
		dimensions,
		rule: chosen?.key ?? null,
		ratePerUnit: chosen?.ratePerUnit ?? base,
		revision,
		multipliers: (policy.multipliers ?? [])
			.filter(matches)
			.map(({ key, factor }) => ({ key, factor })),
	};
}

// Retain the full product. Only the terminal wallet or monetary amount rounds.
export function factorRatio(trace?: RatingTrace) {
	let numerator = 1n,
		denominator = 1n;
	for (const { factor } of trace?.multipliers ?? []) {
		const canonical = canonicalDecimal(factor, "factor", 18);
		const scale = canonical.split(".")[1]?.length ?? 0;
		numerator *= decimalToUnits(canonical, scale);
		denominator *= 10n ** BigInt(scale);
	}
	return { numerator, denominator };
}
