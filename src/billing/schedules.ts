import { z } from "zod";
import { BillingError, capabilityErrorCodes, InvalidRequestError } from "./errors";

const key = z.string().trim().min(1).max(200);
const instant = z.iso.datetime({ offset: true });
const timing = z.union([
	instant,
	z.literal("now"),
	z.object({ afterPeriods: z.number().int().positive().max(1000) }).strict(),
]);
const proration = z.enum(["always_invoice", "create_prorations", "none"]);
export const schedulePhase = z
	.object({
		startsAt: timing,
		planKey: key,
		quantities: z.record(key, z.number().int().nonnegative()).optional(),
		prorationBehavior: proration.optional(),
	})
	.strict();
export const scheduleChange = z.discriminatedUnion("action", [
	z
		.object({
			action: z.literal("set"),
			scheduleId: z.uuid().optional(),
			externalSubscriptionId: key.optional(),
			phases: z.array(schedulePhase).min(1).max(10),
			endsAt: instant.optional(),
		})
		.strict(),
	z.object({ action: z.literal("release"), scheduleId: z.uuid() }).strict(),
	z.object({ action: z.literal("end"), externalSubscriptionId: key }).strict(),
]);
const currency = z
	.string()
	.regex(/^[A-Za-z]{3}$/)
	.optional();
export const scheduleIntent = z
	.object({ kind: z.literal("subscription_schedule"), currency, change: scheduleChange })
	.strict();
export const compositeIntent = z
	.object({
		kind: z.literal("subscription_composite"),
		currency,
		changes: z.array(scheduleChange).min(2).max(10),
	})
	.strict();
export type ScheduleIntent = z.infer<typeof scheduleIntent> | z.infer<typeof compositeIntent>;
export type ScheduleChange = z.infer<typeof scheduleChange>;
export function isSchedule(intent: { kind: string }): intent is ScheduleIntent {
	return intent.kind === "subscription_schedule" || intent.kind === "subscription_composite";
}
export const phaseQuote = z.object({
	planKey: z.string(),
	planVersionId: z.string(),
	startsAt: z.string(),
	endsAt: z.string().nullable(),
	prorationBehavior: proration,
	recurringMinor: z.number().nullable(),
	items: z.array(
		z.object({
			key: z.string(),
			quantity: z.number(),
			unitAmountMinor: z.number(),
			interval: z.string(),
			intervalCount: z.number(),
		}),
	),
});
export const changeQuote = z.object({
	action: z.enum(["set", "release", "end"]),
	scheduleId: z.string().nullable(),
	externalSubscriptionId: z.string().nullable(),
	planKind: z.enum(["base", "addon"]),
	currency: z.string(),
	phases: z.array(phaseQuote),
	endsAt: z.string().nullable(),
});
export type ScheduleQuote = z.infer<typeof changeQuote>;
export const scheduleStatus = z.enum([
	"pending",
	"processing",
	"scheduled",
	"active",
	"completed",
	"released",
	"cancelled",
	"failed",
	"requires_review",
]);
export const scheduleReceipt = z.object({
	kind: z.literal("subscription_schedule"),
	operationId: z.uuid(),
	status: z.enum(["applied", "pending", "partial", "failed", "requires_review"]),
	scheduleIds: z.array(z.uuid()),
});
export type ScheduleReceipt = z.infer<typeof scheduleReceipt>;
export const scheduleRecord = changeQuote.extend({
	scheduleId: z.uuid(),
	operationId: z.uuid(),
	step: z.number(),
	status: scheduleStatus,
	providerScheduleId: z.string().nullable(),
	updatedAt: z.string(),
	issue: z.string().nullable(),
});
export type ScheduleRecord = z.infer<typeof scheduleRecord>;
export const scheduleList = z.object({
	schedules: z.array(scheduleRecord),
	nextCursor: z.uuid().nullable().optional(),
});
export const scheduleOperation = scheduleReceipt.extend({ steps: z.array(scheduleRecord) });
export interface ScheduleReader {
	list(account: string): Promise<z.infer<typeof scheduleList>>;
	detail(account: string, id: string): Promise<ScheduleRecord>;
	operation(account: string, operation: string): Promise<z.infer<typeof scheduleOperation>>;
}
export function receipt(steps: ScheduleRecord[]): ScheduleReceipt {
	const first = steps[0];
	if (!first)
		throw new BillingError("Schedule operation not found", "SCHEDULE_OPERATION_NOT_FOUND", 404);
	const done = steps.filter(
		(s) => !["pending", "processing", "failed", "requires_review"].includes(s.status),
	).length;
	return {
		kind: "subscription_schedule",
		operationId: first.operationId,
		status:
			done === steps.length
				? "applied"
				: done
					? "partial"
					: steps.some((s) => s.status === "requires_review")
						? "requires_review"
						: steps.some((s) => s.status === "failed")
							? "failed"
							: "pending",
		scheduleIds: steps.map((s) => s.scheduleId),
	};
}
export function scheduleConflict(message: string): never {
	throw new BillingError(message, "COMMERCIAL_EXECUTION_CONFLICT", 409);
}
export function unsupportedSchedule(message: string): never {
	throw new BillingError(message, capabilityErrorCodes.operation.code, 409);
}

/** Stripe resolves boundaries in whole seconds. Calendar periods clamp to month end in UTC. */
export function boundary(
	value: z.infer<typeof timing>,
	previous?: { start: number; unit: string; count: number },
): number {
	if (value === "now") {
		if (previous) throw new InvalidRequestError("Only the first phase may start now");
		return 0;
	}
	if (typeof value === "string") {
		const ms = Date.parse(value);
		if (!Number.isFinite(ms) || ms % 1000 || ms <= 0)
			throw new InvalidRequestError("Use an absolute time with whole seconds");
		return ms / 1000;
	}
	if (!previous) throw new InvalidRequestError("A relative phase needs a preceding phase");
	const n = previous.count * value.afterPeriods;
	const date = new Date(previous.start * 1000);
	if (previous.unit === "day" || previous.unit === "week")
		date.setUTCDate(date.getUTCDate() + n * (previous.unit === "week" ? 7 : 1));
	else {
		const d = date.getUTCDate();
		date.setUTCDate(1);
		date.setUTCMonth(
			date.getUTCMonth() +
				n *
					(previous.unit === "year"
						? 12
						: previous.unit === "quarter"
							? 3
							: previous.unit === "semi_annual"
								? 6
								: 1),
		);
		const last = new Date(date);
		last.setUTCMonth(last.getUTCMonth() + 1, 0);
		date.setUTCDate(Math.min(d, last.getUTCDate()));
	}
	if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999)
		throw new InvalidRequestError("Invalid schedule horizon");
	return date.getTime() / 1000;
}
