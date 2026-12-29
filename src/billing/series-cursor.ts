import { z } from "zod";
import { hasUnstorableText, storableDateTimeSchema } from "../shared/input-bounds";
import { sha256Hex, stableJson } from "./decimal";
import { InvalidRequestError } from "./errors";
import type { UsageSeriesInput, UsageSeriesPoint } from "./insights";

const cursorShape = z
	.object({
		from: storableDateTimeSchema(),
		to: storableDateTimeSchema(),
		period: storableDateTimeSchema(),
		feature: z.string(),
		wallet: z.string(),
		group: z.union([z.string(), z.number().int(), z.boolean(), z.null()]),
		scope: z.string(),
	})
	.strict();

export function decodeSeriesCursor(value: string) {
	try {
		const bytes = Buffer.from(value, "base64url");
		const parsed = cursorShape.parse(JSON.parse(bytes.toString()));
		if (bytes.toString("base64url") === value && !hasUnstorableText(parsed)) return parsed;
	} catch {
		/* All malformed cursor encodings get the same public error. */
	}
	throw new InvalidRequestError("Invalid usage series cursor");
}

export function seriesScope(projectId: string, input: UsageSeriesInput) {
	return sha256Hex(
		stableJson({
			...input,
			projectId,
			from: input.from.toISOString(),
			to: input.to.toISOString(),
			cursor: null,
			limit: null,
		}),
	);
}
export function nextSeriesCursor(scope: string, input: UsageSeriesInput, point: UsageSeriesPoint) {
	return Buffer.from(
		JSON.stringify({
			scope,
			from: input.from.toISOString(),
			to: input.to.toISOString(),
			period: point.periodStart,
			feature: point.featureKey,
			wallet: point.walletFeatureKey,
			group: point.groupValue ?? null,
		}),
	).toString("base64url");
}
