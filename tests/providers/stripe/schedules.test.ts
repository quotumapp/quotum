import { describe, expect, it } from "bun:test";
import {
	boundary,
	compositeIntent,
	receipt,
	type ScheduleIntent,
	type ScheduleRecord,
	scheduleIntent,
} from "../../../src/billing/schedules";
import type { ScheduleContext, ScheduleJob } from "../../../src/db/repository/schedules";
import { applySchedule, quoteSchedule } from "../../../src/providers/stripe/schedules";
import type { StripeBillingServiceDependencies } from "../../../src/providers/stripe/service";
import { planVariant } from "../../../src/sdk/catalog";

function first<T>(items: T[]): T {
	if (!items[0]) throw Error("Missing fixture");
	return items[0];
}
const now = Date.parse("2032-01-31T00:00:00Z") / 1000;
const date = "2036-01-01T00:00:00Z",
	later = "2036-03-01T00:00:00Z";
const phase = { startsAt: date, planKey: "pro" };
const set = { action: "set" as const, phases: [phase] };
const addon = { ...set, phases: [{ ...phase, planKey: "addon" }] };
const existing = { ...set, externalSubscriptionId: "sub" };
const end = { action: "end" as const, externalSubscriptionId: "sub" };
const row = {
	kind: "base",
	subscription: "sub",
	provider: "stripe",
	price: "old",
	currency: "usd",
	pending: false,
};
const sid = crypto.randomUUID();
const release = { action: "release" as const, scheduleId: sid };
const current = { start_date: now - 3600, end_date: now + 600 };
const active = {
	...current,
	items: [{ price: "old", quantity: 3, tax_rates: [{ id: "tax" }] }],
	trial_end: now + 100,
	metadata: { x: "kept" },
	collection_method: "charge_automatically",
	default_payment_method: "pm",
	default_tax_rates: [{ id: "tax" }],
	discounts: [{ discount: "di" }],
};
const scheduled = {
	scheduleId: sid,
	providerScheduleId: "sched",
	status: "active",
	externalSubscriptionId: "sub",
	currency: "USD",
	planKind: "base",
	phases: [phase],
} as unknown as ScheduleRecord;
const single = (
	change: Extract<ScheduleIntent, { kind: "subscription_schedule" }>["change"],
): ScheduleIntent => ({ kind: "subscription_schedule", change });
const many = (
	...changes: Extract<ScheduleIntent, { kind: "subscription_composite" }>["changes"]
): ScheduleIntent => ({ kind: "subscription_composite", changes });
function setup(hasSub = false, owned = false) {
	const facts = {
		revision: "r",
		customer: "cus",
		subscriptions: hasSub ? [{ ...row }] : [],
		schedules: owned ? [{ ...scheduled }] : ([] as ScheduleRecord[]),
	};
	const sub = {
		id: "sub",
		customer: { id: "cus" },
		items: { data: [{ id: "item", price: { id: "old" }, quantity: 3 }] },
		status: "active",
		schedule: owned ? "sched" : (null as string | null),
	};
	const schedule = {
		id: "sched",
		customer: "cus",
		status: "active",
		subscription: "sub",
		current_phase: current,
		phases: [active],
		metadata: { quotum_schedule: sid, quotum_step: "prior" },
	};
	const writes: string[] = [];
	const api = {
		retrieve: async () => schedule,
		create: async (input: { from_subscription?: string }, opts: { idempotencyKey: string }) => {
			writes.push(opts.idempotencyKey);
			return input.from_subscription
				? schedule
				: { ...schedule, status: "not_started", subscription: null };
		},
		update: async (_id: string, params: unknown, opts: { idempotencyKey: string }) => {
			writes.push(opts.idempotencyKey);
			updates.push(params);
			return schedule;
		},
		release: async () => {
			writes.push("release");
			schedule.status = "released";
			return schedule;
		},
		list: async () => ({ data: [schedule], has_more: false }),
	};
	const updates: unknown[] = [];
	const saved: unknown[][] = [];
	const store = {
		facts: async () => facts,
		finish: async (_job: unknown, ...values: unknown[]) => {
			saved.push(values);
			return true;
		},
		checkpoint: async () => {
			writes.push("checkpoint");
		},
	};
	const deps = {
		config: { accountIdentity: "connection" },
		repository: {
			schedules: store,
			getStripeRecurringCheckoutPlanByKey: async (key: string) => ({
				planKey: key,
				planVersionId: "1",
				components: [
					{
						externalPriceId: "price",
						externalProductId: "product",
						billingInterval: "month",
						billingIntervalCount: 1,
						pricingModel: "flat",
						unitAmountMinor: 500,
						currency: "USD",
					},
				],
				kind: key.startsWith("addon") ? "addon" : "base",
			}),
		},
		client: {
			schedules: api,
			prices: {
				retrieve: async (id: string) => ({
					id,
					product: "product",
					active: true,
					currency: "usd",
					recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
					unit_amount: 500,
				}),
			},
			retrieveSubscription: async () => sub,
			cancelSubscription: async () => {
				writes.push("cancel");
			},
		},
	} as unknown as StripeBillingServiceDependencies;
	const charge = {
		label: "seats",
		key: "seats",
		currency: "usd",
		interval: "month" as const,
		intervalCount: 1,
		quantity: 2,
		unitAmountMinor: 500,
		pricingModel: "flat" as const,
	};
	const quote = (intent: ScheduleIntent) =>
		quoteSchedule(
			deps,
			"account",
			intent,
			() => [charge],
			() => [{ price: "price", quantity: 2 }],
			now,
		);
	async function job(intent: ScheduleIntent): Promise<ScheduleJob> {
		const ctx = (await quote(intent)).providerContext as unknown as ScheduleContext;
		const request = ctx.requests[0];
		if (!request) throw Error("expected a step");
		return {
			request,
			id: "step",
			status: "processing",
			lease: "lease",
			operation_id: "op",
			schedule_id: sid,
			project_id: "p",
			billing_account_id: "account",
			position: 0,
			started_at: null,
			updated_at: new Date(),
			issue: null,
			provider_schedule_id: request.providerScheduleId,
			external_subscription_id: request.quote.externalSubscriptionId,
		};
	}
	return {
		quote,
		job,
		facts,
		saved,
		sub,
		schedule,
		writes,
		updates,
		deps,
		api,
		charge,
		apply: async (j: ScheduleJob) => {
			await applySchedule(deps, j);
			return saved.at(-1);
		},
	};
}
describe("subscription schedules", () => {
	it("clamps calendar dates and validates timing and strict phase limits", () => {
		expect(boundary(date)).toBe(Date.parse(date) / 1000);
		for (const [unit, days] of Object.entries({
			day: 1,
			week: 7,
			month: 29,
			quarter: 90,
			semi_annual: 182,
			year: 366,
		})) {
			expect(boundary({ afterPeriods: 1 }, { start: now, count: 1, unit })).toBe(
				now + 86400 * days,
			);
		}
		expect(() => boundary(date.replace("00Z", "00.5Z"))).toThrow();
		expect(() => boundary("now", { start: now, unit: "month", count: 1 })).toThrow();
		expect(() => boundary({ afterPeriods: 1 })).toThrow();
		expect(() =>
			boundary({ afterPeriods: 1000 }, { start: now, count: 2000, unit: "year" }),
		).toThrow();
		for (const change of [
			{ ...set, phases: [] },
			{ ...set, phases: Array(11).fill(phase) },
			{ ...set, amount: 5 },
			{ ...set, phases: [{ ...phase, priceId: "price" }] },
		])
			expect(scheduleIntent.safeParse({ kind: "subscription_schedule", change }).success).toBe(
				false,
			);
		expect(compositeIntent.safeParse(many(set)).success).toBe(false);
		expect(compositeIntent.safeParse(many(set, addon)).success).toBe(true);
	});
	it("keeps published variants independent", () => {
		const plan = { key: "base", name: "Base", version: 4, items: [] } as unknown as Parameters<
			typeof planVariant
		>[0];
		const result = planVariant(plan, { key: "plus", name: "Plus" });
		expect(result).toMatchObject({ key: "plus", name: "Plus", version: 1 });
		expect(() => planVariant(plan, { key: "base", name: "Other" })).toThrow();
	});
	it("distinguishes pending, applied, partial, failed and unknown outcomes", () => {
		const status = (...states: ScheduleRecord["status"][]) =>
			receipt(states.map((status) => ({ ...scheduled, status }))).status;
		expect(() => receipt([])).toThrow();
		expect(status("processing")).toBe("pending");
		expect(status("scheduled", "cancelled")).toBe("applied");
		expect(status("active", "failed")).toBe("partial");
		expect(status("failed", "pending")).toBe("failed");
		expect(status("requires_review", "pending")).toBe("requires_review");
	});
	it("resolves separate totals and cadence, starts the base first and preserves a reviewed date", async () => {
		const { quote } = setup();
		const intent = many(addon, {
			action: "set",
			phases: [
				{ planKey: "pro", startsAt: "now" },
				{ planKey: "plus", startsAt: { afterPeriods: 1 } },
			],
		});
		const draft = await quote(intent);
		expect(draft.preview.schedules?.map((s) => s.planKind)).toEqual(["base", "addon"]);
		expect(draft.preview.schedules?.[0]?.phases[0]).toMatchObject({
			recurringMinor: 1000,
			endsAt: "2032-02-29T00:00:00.000Z",
		});
		expect(draft.preview.lineItems[0]?.subtotalMinor).toBe(1000);
		expect((await quote(intent)).stateFingerprint).toBe(draft.stateFingerprint);
		expect(draft.preview.estimatedTotalMinor).toBeNull();
	});
	it("refuses invalid phase clocks, incompatible products, foreign subscriptions and duplicated targets", async () => {
		const { quote } = setup();
		for (const change of [
			single(existing),
			single(release),
			single(addon),
			single({ ...set, phases: [phase, phase] }),
			single({ ...set, phases: [{ ...phase, startsAt: "2000-01-01T00:00:00Z" }] }),
			single({ ...set, phases: [phase, ...addon.phases] }),
			single({ ...set, endsAt: date }),
			many({ ...set, endsAt: later }, addon),
			many(set, addon, addon),
			many({ ...set, phases: [{ ...phase, startsAt: later }] }, addon),
			many(set, { ...set, phases: [{ ...phase, planKey: "other" }] }),
		]) {
			await expect(quote(change)).rejects.toThrow();
		}
	});
	it("requires a consistent published price, Stripe customer, cadence, currency and current ownership", async () => {
		const f = setup(true);
		for (const mutate of [
			() => {
				f.facts.customer = "";
			},
			() => {
				f.facts.schedules.push({ ...scheduled, status: "processing" });
			},
			() => {
				first(f.facts.subscriptions).provider = "apple";
			},
			() => {
				first(f.facts.subscriptions).pending = true;
			},
			() => {
				f.sub.customer.id = "other";
			},
			() => {
				f.sub.schedule = "foreign";
			},
			() => {
				first(f.sub.items.data).price.id = "other";
			},
			() => {
				f.charge.currency = "cad";
			},
			() => {
				f.charge.intervalCount = 0;
			},
			() => {
				f.charge.unitAmountMinor = Number.MAX_SAFE_INTEGER;
			},
		]) {
			const snapshot = structuredClone({ facts: f.facts, sub: f.sub, charge: f.charge });
			mutate();
			await expect(f.quote(single(existing))).rejects.toThrow();
			Object.assign(f.facts, snapshot.facts);
			Object.assign(f.sub, snapshot.sub);
			Object.assign(f.charge, snapshot.charge);
		}
		await expect(f.quote(single(set))).rejects.toThrow();
		await expect(f.quote({ ...single(existing), currency: "EUR" })).rejects.toThrow();
		await expect(
			f.quote(
				single({
					...existing,
					phases: Array.from({ length: 10 }, (_, i) => ({
						...phase,
						startsAt: `2036-${String(i + 1).padStart(2, "0")}-01T00:00:00Z`,
					})),
				}),
			),
		).rejects.toThrow();
		const owned = setup(true, true);
		await expect(
			owned.quote(single({ ...existing, scheduleId: sid, externalSubscriptionId: "other" })),
		).rejects.toThrow();
		await expect(
			owned.quote(
				single({ ...existing, scheduleId: sid, phases: [{ ...phase, startsAt: "now" }] }),
			),
		).rejects.toThrow();
		owned.schedule.status = "completed";
		await expect(owned.quote(single(release))).rejects.toThrow();
	});
	it("guards dependent add-ons and puts a removal before ending its base", async () => {
		const f = setup(true);
		f.facts.subscriptions.push({ ...row, subscription: "extra", kind: "addon" });
		await expect(f.quote(single(end))).rejects.toThrow();
		await expect(f.quote(many(end, addon))).rejects.toThrow();
		f.facts.subscriptions.pop();
		f.facts.schedules.push({
			...scheduled,
			planKind: "addon",
			status: "scheduled",
			externalSubscriptionId: null,
		});
		await expect(f.quote(single(end))).rejects.toThrow();
		f.facts.schedules.pop();
		await expect(f.quote(many(end, addon))).rejects.toThrow();
	});
	it("attaches once, checkpoints, preserves the current paid phase and schedules an exact end", async () => {
		const f = setup(true);
		const j = await f.job(single({ ...existing, endsAt: later }));
		expect(await f.apply(j)).toEqual(["active", "sched", "sub", null]);
		expect(f.writes).toEqual([
			"quotum-schedule:p:step:attach",
			"checkpoint",
			"quotum-schedule:p:step:configure",
		]);
		expect(f.updates[0]).toMatchObject({
			proration_behavior: "none",
			end_behavior: "cancel",
			phases: [
				{
					start_date: current.start_date,
					end_date: Date.parse(date) / 1000,
					items: [{ price: "old", quantity: 3, tax_rates: ["tax"] }],
					metadata: { x: "kept" },
				},
				{
					items: [{ price: "price", quantity: 2 }],
					end_date: Date.parse(later) / 1000,
					metadata: { billingAccountId: "account", planKey: "pro" },
				},
			],
		});
	});
	it("applies a reviewed immediate change and proration policy", async () => {
		const f = setup(true);
		const j = await f.job(
			single({
				...existing,
				phases: [{ ...phase, startsAt: "now", prorationBehavior: "always_invoice" }],
			}),
		);
		await f.apply(j);
		expect(f.updates[0]).toMatchObject({
			proration_behavior: "always_invoice",
			end_behavior: "release",
			phases: [{ start_date: current.start_date }],
		});
	});
	it("separates release from subscription cancellation, including recovered outcomes", async () => {
		const f = setup(true, true);
		const j = await f.job(single(release));
		expect((await f.apply(j))?.[0]).toBe("released");
		expect((await f.apply(j))?.[0]).toBe("released");
		expect(f.writes).toEqual(["release"]);
		const g = setup(true);
		const stop = await g.job(single(end));
		expect((await g.apply(stop))?.[0]).toBe("cancelled");
		stop.started_at = new Date(0);
		expect((await g.apply(stop))?.[0]).toBe("requires_review");
		g.sub.status = "canceled";
		expect((await g.apply(stop))?.[0]).toBe("cancelled");
		expect(g.writes).toEqual(["cancel"]);
	});
	it("refreshes statuses without rewriting and reconciles a lost creation by exact metadata", async () => {
		const f = setup();
		const j = await f.job(single(set));
		expect(await f.apply(j)).toEqual(["scheduled", "sched", null, null]);
		expect(f.writes).toEqual(["quotum-schedule:p:step:new"]);
		j.provider_schedule_id = "sched";
		for (const [from, to] of Object.entries({
			active: "active",
			canceled: "cancelled",
			aborted: "cancelled",
			completed: "completed",
			released: "released",
		})) {
			j.status = "scheduled";
			f.schedule.status = from;
			expect((await f.apply(j))?.[0]).toBe(to);
		}
		j.status = "processing";
		j.provider_schedule_id = null;
		j.started_at = new Date(0);
		expect((await f.apply(j))?.[0]).toBe("requires_review");
		f.schedule.metadata.quotum_step = j.id;
		f.schedule.status = "active";
		expect((await f.apply(j))?.[0]).toBe("active");
		expect(f.writes).toHaveLength(1);
	});
	it("stops on changed snapshots or expired starts and keeps unknown writes for review", async () => {
		const f = setup(true, true);
		const job = await f.job(single({ ...existing, scheduleId: sid }));
		f.schedule.customer = "other";
		expect((await f.apply(job))?.[0]).toBe("requires_review");
		f.schedule.customer = "cus";
		f.schedule.phases = [];
		expect((await f.apply(job))?.[0]).toBe("requires_review");
		const g = setup(true);
		const j = await g.job(single(existing));
		first(g.sub.items.data).quantity = 4;
		expect((await g.apply(j))?.[0]).toBe("requires_review");
		first(g.sub.items.data).quantity = 3;
		first(j.request.phases).start = 1;
		expect((await g.apply(j))?.[0]).toBe("requires_review");
		j.request.identity = "rotated";
		expect((await g.apply(j))?.[0]).toBe("requires_review");
		expect(g.writes).toEqual([]);
		const h = setup();
		const step = await h.job(single(set));
		const error = new Error("private");
		h.api.create = async () => {
			throw error;
		};
		expect(await h.apply(step)).toEqual([
			"requires_review",
			null,
			null,
			"Verify the Stripe outcome before retry",
		]);
		error.name = "StripeInvalidRequestError";
		expect((await h.apply(step))?.[0]).toBe("failed");
	});
});
