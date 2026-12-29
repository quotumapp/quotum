import { z } from "zod";
import { InvalidRequestError } from "../billing/errors";
import type { AnalyticsFilters, UsageSeriesInput, UsageSeriesPage } from "../billing/insights";
import { hasUnstorableText } from "../shared/input-bounds";

export const analyticsFields = {
	accountOnly: z.literal("true").optional(),
	walletFeatureKey: z.string().trim().min(1).max(120).optional(),
	dimensions: z
		.string()
		.min(2)
		.max(4096)
		.describe("JSON object with up to eight exact pricing filters. Use null for a missing value.")
		.optional(),
};
const filterSchema = z.record(
	z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/),
	z.union([z.string().min(1).max(120), z.number().int(), z.boolean(), z.null()]),
);
export function analyticsFilters(q: {
	featureKey?: string;
	entityId?: string;
	accountOnly?: string;
	walletFeatureKey?: string;
	dimensions?: string;
	groupBy?: string;
}): AnalyticsFilters {
	if (q.accountOnly && q.entityId) throw new InvalidRequestError("Choose accountOnly or entityId");
	if ((q.dimensions || q.groupBy?.startsWith("dimension.")) && !q.featureKey)
		throw new InvalidRequestError("Select a featureKey for pricing dimensions");
	let dimensions: AnalyticsFilters["dimensions"];
	if (q.dimensions !== undefined) {
		let raw: unknown;
		try {
			raw = JSON.parse(q.dimensions);
		} catch {
			throw new InvalidRequestError("Invalid dimensions JSON");
		}
		const parsed = filterSchema.safeParse(raw);
		if (
			!parsed.success ||
			hasUnstorableText(parsed.data) ||
			Object.keys(parsed.data).length > 8 ||
			!Object.keys(parsed.data).length
		)
			throw new InvalidRequestError("Expected one to eight typed pricing filters");
		dimensions = parsed.data;
	}
	return {
		entityId: q.entityId,
		accountOnly: q.accountOnly === "true",
		walletFeatureKey: q.walletFeatureKey,
		dimensions,
	};
}

export function seriesResponse(input: UsageSeriesInput, page: UsageSeriesPage) {
	const { items, ...metadata } = page;
	return {
		success: true as const,
		data: items,
		meta: {
			from: input.from.toISOString(),
			to: input.to.toISOString(),
			interval: input.interval,
			...metadata,
		},
	};
}
