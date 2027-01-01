import type Stripe from "stripe";
import type { CommercialLineItem, CommercialPreviewDraft } from "../../billing/commercial";
import { sha256Hex, stableJson } from "../../billing/decimal";
import { InvalidRequestError } from "../../billing/errors";
import {
	boundary,
	type ScheduleIntent,
	type ScheduleQuote,
	type ScheduleRecord,
	scheduleConflict,
	unsupportedSchedule,
} from "../../billing/schedules";
import type { ScheduleContext, ScheduleJob, StepRequest } from "../../db/repository/schedules";
import type { StripeRecurringCheckoutPlan } from "../../db/repository/types";
import type { StripeBillingServiceDependencies as Dependencies } from "./service";

const hash = (v: unknown) => sha256Hex(stableJson(v));
const idOf = (v: string | { id: string } | null | undefined) =>
	typeof v === "string" ? v : (v?.id ?? null);
const iso = (time: number) => new Date(time * 1000).toISOString();
function reject(message: string): never {
	throw new InvalidRequestError(message);
}
function stripeSubscription(raw: unknown, customer: string, id: string) {
	const s = raw as Stripe.Subscription;
	if (
		!s ||
		s.id !== id ||
		idOf(s.customer) !== customer ||
		s.items?.has_more ||
		!s.items?.data.length ||
		!["active", "trialing", "past_due"].includes(s.status)
	)
		return scheduleConflict("Stripe subscription is unavailable or belongs to another customer");
	return s;
}
function subscriptionState(s: Stripe.Subscription) {
	return hash({
		id: s.id,
		customer: idOf(s.customer),
		items: s.items.data.map((i) => [i.id, i.price.id, i.quantity, i.current_period_end]),
		status: s.status,
		cancel: s.cancel_at,
		period: s.cancel_at_period_end,
		discounts: s.discounts,
		collection: s.collection_method,
		tax: s.default_tax_rates,
	});
}
function scheduleState(s: Stripe.SubscriptionSchedule) {
	return hash({
		status: s.status,
		phases: s.phases,
		end: s.end_behavior,
		defaults: s.default_settings,
	});
}
function assertSchedule(s: Stripe.SubscriptionSchedule, customer: string) {
	if (idOf(s.customer) !== customer || !["active", "not_started"].includes(s.status))
		scheduleConflict("Stripe schedule is no longer editable");
}
type Plan = StripeRecurringCheckoutPlan;
type Lines<T> = (plan: Plan, quantities: Record<string, number>) => T[];
export async function quoteSchedule(
	d: Dependencies,
	account: string,
	intent: ScheduleIntent,
	lines: Lines<CommercialLineItem>,
	items: Lines<{ price: string; quantity: number }>,
	reference = Math.floor(Date.now() / 1000),
): Promise<CommercialPreviewDraft> {
	const store = d.repository.schedules,
		api = d.client.schedules;
	if (!store || !api || !d.repository.getStripeRecurringCheckoutPlanByKey)
		return unsupportedSchedule("Stripe scheduling is unavailable");
	const facts = await store.facts(account);
	const customer = facts.customer;
	if (!customer) return unsupportedSchedule("Link a Stripe customer and set up payment first");
	if (
		facts.schedules.some((s) =>
			["pending", "processing", "failed", "requires_review"].includes(s.status),
		)
	)
		scheduleConflict("Recover the previous schedule operation first");
	const verifiedPrices = new Map<string, Stripe.Price>();
	const requests: StepRequest[] = [];
	const lineItems: CommercialLineItem[] = [];
	const targets = new Set<string>();
	const changes = intent.kind === "subscription_schedule" ? [intent.change] : intent.changes;
	let currency = intent.currency?.toUpperCase();
	const now = Math.floor(Date.now() / 1000);
	for (const change of changes) {
		const scheduleId = change.action === "end" ? undefined : change.scheduleId;
		const prior = scheduleId ? facts.schedules.find((s) => s.scheduleId === scheduleId) : undefined;
		if (
			scheduleId &&
			(!prior?.providerScheduleId || !["active", "scheduled"].includes(prior.status))
		)
			return scheduleConflict("Select an active or upcoming schedule");
		const provided = change.action === "release" ? undefined : change.externalSubscriptionId;
		if (prior && provided && provided !== prior.externalSubscriptionId)
			scheduleConflict("Cannot change the subscription on a schedule");
		const external = prior?.externalSubscriptionId ?? provided ?? null;
		const target = facts.subscriptions.find((s) => s.subscription === external);
		if (external && !target)
			return scheduleConflict("Select a current subscription on this billing account");
		if (target && target.provider !== "stripe")
			return unsupportedSchedule("Manage this subscription in its native store");
		if (target?.pending) scheduleConflict("Resolve the pending subscription change first");
		let kind = target?.kind ?? prior?.planKind;
		const sid = prior?.providerScheduleId ?? null;
		const schedule = sid ? await api.retrieve(sid) : null;
		if (schedule) {
			assertSchedule(schedule, customer);
			if (
				schedule.id !== sid ||
				idOf(schedule.subscription) !== external ||
				schedule.metadata?.quotum_schedule !== scheduleId
			)
				scheduleConflict("Refresh the Stripe schedule before editing");
		}
		const live = external
			? stripeSubscription(await d.client.retrieveSubscription(external), customer, external)
			: null;
		if (
			live &&
			(idOf(live.schedule) !== sid ||
				live.cancel_at_period_end ||
				(live.cancel_at && !sid) ||
				live.pending_update)
		)
			scheduleConflict("Reconcile the existing Stripe schedule or pending change first");
		if (live && target?.price && !live.items.data.some((i) => i.price.id === target.price))
			scheduleConflict("Reconcile Stripe prices first");
		const expected = prior?.currency ?? target?.currency;
		if (currency && expected && currency !== expected.toUpperCase())
			scheduleConflict("All changes must use the same currency");
		currency ??= expected?.toUpperCase();
		const phases: StepRequest["phases"] = [];
		const quoted: ScheduleQuote["phases"] = [];
		let previous: { start: number; unit: string; count: number } | undefined;
		const endsAt = change.action === "set" && change.endsAt ? boundary(change.endsAt) : null;
		if (change.action === "set") {
			for (const phase of change.phases) {
				const start = boundary(phase.startsAt, previous);
				if (start && (start <= now || start <= (previous?.start ?? 0)))
					reject("Schedule dates must increase and be in the future");
				if (!start && prior?.status === "active")
					reject("Edit only future phases of an active schedule");
				const plan = await d.repository.getStripeRecurringCheckoutPlanByKey(
					phase.planKey,
					account,
					intent.currency,
				);
				if (kind && kind !== plan.kind)
					reject("A phase cannot switch between a base plan and an add-on");
				kind = plan.kind;
				if (
					(await d.repository.meterLimitScopeConflicts?.(account, plan.planVersionId))?.length ||
					(plan.kind === "addon" &&
						(await d.repository.addOnMeterLimitConflicts?.(account, plan.planVersionId))?.length)
				)
					reject("The scheduled plan conflicts with existing meter limits");
				const quantities = phase.quantities ?? {};
				const prices = items(plan, quantities);
				const charges = lines(plan, quantities);
				if (plan.incompleteBindings || !d.client.prices)
					unsupportedSchedule("Every scheduled price needs a verified Stripe binding");
				for (const { price: id } of prices) {
					const component = plan.components.find((c) => c.externalPriceId === id);
					const price = verifiedPrices.get(id) ?? (await d.client.prices.retrieve(id));
					const unit = component?.billingInterval;
					const months = unit === "quarter" ? 3 : unit === "semi_annual" ? 6 : 1;
					if (
						!component ||
						!price.active ||
						price.id !== id ||
						idOf(price.product) !== component.externalProductId ||
						price.currency.toUpperCase() !== component.currency.toUpperCase() ||
						price.recurring?.interval !== (months > 1 ? "month" : unit) ||
						price.recurring?.interval_count !== component.billingIntervalCount * months ||
						price.recurring.usage_type !== "licensed" ||
						price.transform_quantity ||
						component.pricingModel !== "flat" ||
						price.unit_amount !== component.unitAmountMinor
					)
						unsupportedSchedule(
							"Publish a matching active, fixed recurring Stripe price for each scheduled item",
						);
					verifiedPrices.set(id, price);
				}
				const first = charges[0];
				if (!first?.interval || !first.intervalCount || !prices.length)
					reject("Choose a published recurring Stripe price");
				currency ??= first.currency.toUpperCase();
				if (
					charges.some(
						(l) =>
							l.currency.toUpperCase() !== currency ||
							l.interval !== first.interval ||
							l.intervalCount !== first.intervalCount,
					)
				)
					reject("Each subscription needs one cadence and currency");
				if (start && previous) {
					const last = phases.at(-1),
						display = quoted.at(-1);
					if (last && display) {
						last.end = start;
						display.endsAt = iso(start);
					}
				}
				previous = { start: start || reference, unit: first.interval, count: first.intervalCount };
				const sum = charges.reduce((n, l) => n + l.quantity * l.unitAmountMinor, 0);
				if (!Number.isSafeInteger(sum)) reject("Amount exceeds supported precision");
				quoted.push({
					planKey: plan.planKey,
					planVersionId: plan.planVersionId,
					startsAt: start ? iso(start) : "now",
					endsAt: null,
					prorationBehavior: phase.prorationBehavior ?? "create_prorations",
					recurringMinor: charges.every((l) => l.pricingModel === "flat") ? sum : null,
					items: charges.map((l) => ({
						key: l.label,
						quantity: l.quantity,
						unitAmountMinor: l.unitAmountMinor,
						interval: l.interval ?? "",
						intervalCount: l.intervalCount ?? 1,
					})),
				});
				phases.push({ items: prices, start, end: null });
				if (!start)
					lineItems.push(
						...charges.map((l) => ({
							...l,
							subtotalMinor: l.pricingModel === "flat" ? l.quantity * l.unitAmountMinor : null,
							discountMinor: null,
							totalMinor: null,
						})),
					);
			}
			if (endsAt) {
				const last = phases.at(-1),
					display = quoted.at(-1);
				if (!last || !display || endsAt <= (last.start || now))
					reject("End date must follow the last phase");
				last.end = endsAt;
				display.endsAt = iso(endsAt);
			}
			if (live && phases[0]?.start && phases.length === 10)
				reject("The current subscription uses one of Stripe's ten phases");
		}
		if (!kind || !currency) return reject("Missing subscription classification or currency");
		const key = external ?? scheduleId ?? `new:${quoted[0]?.planKey}`;
		if (targets.has(key)) reject("A subscription may be changed only once per operation");
		targets.add(key);
		requests.push({
			customer,
			identity: d.config.accountIdentity ?? null,
			providerScheduleId: sid,
			phases,
			snapshot: live ? subscriptionState(live) : null,
			scheduleSnapshot: schedule ? scheduleState(schedule) : null,
			quote: {
				action: change.action,
				scheduleId: scheduleId ?? null,
				externalSubscriptionId: external,
				planKind: kind,
				currency,
				phases: quoted,
				endsAt: endsAt ? iso(endsAt) : null,
			},
		});
	}
	validateComposition(facts, requests);
	const intentHash = hash(intent);
	const context: ScheduleContext = { revision: facts.revision, requests, reference };
	const stateFingerprint = hash({ revision: facts.revision, requests });
	return {
		billingAccountId: account,
		intent,
		intentHash,
		stateFingerprint,
		providerContext: { ...context },
		preview: {
			schemaVersion: 1,
			billingAccountId: account,
			action: intent.kind,
			targetId: requests[0]?.quote.externalSubscriptionId ?? account,
			provider: "stripe",
			intentHash,
			stateFingerprint,
			lineItems,
			schedules: requests.map((s) => s.quote),
			estimatedTotalMinor: null,
			subtotalMinor: null,
			discountTotalMinor: null,
			currency: currency ?? null,
			amountStatus: "provider_calculated",
			promotionCodeEntry: "none",
			promotion: null,
			nextCycle: null,
			cancellation: null,
			refund: null,
			paymentSetup: null,
			carryOver: null,
			effectiveMode: null,
			effectiveAt: null,
			prorationBehavior: null,
			changeKind: null,
			fromPlanVersionId: null,
			toPlanVersionId: null,
			warnings: ["Stripe calculates taxes and proration. Each subscription is billed separately."],
		},
	};
}

function validateComposition(
	facts: { subscriptions: { subscription: string; kind: string }[]; schedules: ScheduleRecord[] },
	steps: StepRequest[],
) {
	const liveBase = facts.subscriptions.find((s) => s.kind === "base");
	const futureBase = facts.schedules.find(
		(s) => s.planKind === "base" && ["active", "scheduled"].includes(s.status),
	);
	const baseSteps = steps.filter((s) => s.quote.planKind === "base");
	if (baseSteps.length > 1) reject("Only one base subscription may change");
	const base = baseSteps[0];
	if (
		base?.quote.action === "set" &&
		!base.quote.externalSubscriptionId &&
		!base.quote.scheduleId &&
		(liveBase || futureBase)
	)
		scheduleConflict("A base subscription already exists");
	const ending = base?.quote.action === "end" || base?.quote.endsAt;
	if (ending || (base?.quote.action === "release" && !liveBase)) {
		for (const sub of facts.subscriptions.filter((s) => s.kind === "addon")) {
			const item = steps.find((s) => s.quote.externalSubscriptionId === sub.subscription);
			if (
				!item ||
				!(
					item.quote.action === "end" ||
					(base?.quote.endsAt && item.quote.endsAt && item.quote.endsAt <= base.quote.endsAt)
				)
			)
				reject("Include the end of every active add-on before the base plan ends");
		}
		for (const addon of facts.schedules.filter(
			(s) => s.planKind === "addon" && s.status === "scheduled",
		)) {
			if (
				!steps.some((s) => s.quote.scheduleId === addon.scheduleId && s.quote.action === "release")
			)
				reject("Release scheduled add-ons before ending their base");
		}
	}
	for (const item of steps.filter(
		(s) => s.quote.planKind === "addon" && s.quote.action === "set",
	)) {
		const start =
			base?.phases[0]?.start ??
			(!liveBase && futureBase ? Date.parse(futureBase.phases[0]?.startsAt ?? "") / 1000 : 0);
		if (
			!liveBase &&
			((!start && !base) ||
				base?.quote.action === "release" ||
				start > (item.phases[0]?.start ?? 0))
		)
			reject("An add-on requires a base plan throughout its term");
		const end = base ? base.quote.endsAt : futureBase?.endsAt;
		if (base?.quote.action === "end" || (end && (!item.quote.endsAt || item.quote.endsAt > end)))
			reject("An add-on cannot outlive its base");
	}
	// Create base first and end it last. Child invoices remain separate.
	const rank = (s: StepRequest) =>
		s.quote.planKind === "addon"
			? 1
			: s.quote.action === "end" ||
					(s.quote.externalSubscriptionId && s.quote.endsAt) ||
					s.quote.action === "release"
				? 2
				: 0;
	steps.sort((a, b) => rank(a) - rank(b));
}

// Stripe schedules advance autonomously. A signed event wakes the reader, never grants access.
export async function applySchedule(d: Dependencies, job: ScheduleJob) {
	const store = d.repository.schedules;
	if (!store) throw new Error("Schedule repository unavailable");
	let providerId = job.provider_schedule_id;
	let external = job.external_subscription_id;
	const req = job.request,
		q = req.quote;
	const api = d.client.schedules;
	const observing = job.status === "scheduled" || job.status === "active";
	const save = (status: ScheduleRecord["status"], issue: string | null = null) =>
		store.finish(job, status, providerId, external, issue).then((held) => {
			if (held) job.status = status;
			return held;
		});
	const key = (step: string) => ({
		idempotencyKey: `quotum-schedule:${job.project_id}:${job.id}:${step}`,
	});
	try {
		if (!api || req.identity !== (d.config.accountIdentity ?? null))
			return void (await save("requires_review", "Check the original Stripe connection"));
		let schedule = providerId ? await api.retrieve(providerId) : null;
		if (schedule && (idOf(schedule.customer) !== req.customer || schedule.id !== providerId))
			return void (await save("requires_review", "Provider owner changed"));
		const observe = async (s: Stripe.SubscriptionSchedule) => {
			providerId = s.id;
			external = idOf(s.subscription) ?? idOf(s.released_subscription) ?? external;
			const status =
				s.status === "not_started"
					? "scheduled"
					: s.status === "canceled" || s.status === "aborted"
						? "cancelled"
						: s.status === "released"
							? "released"
							: s.status === "completed"
								? "completed"
								: "active";
			await save(status);
		};
		if (
			schedule &&
			(observing ||
				schedule.metadata?.quotum_step === job.id ||
				(q.action === "release" && schedule.status === "released"))
		)
			return await observe(schedule);
		if (observing) return void (await save("requires_review", "Schedule identifier missing"));
		const cancellation =
			q.action === "end" && external
				? ((await d.client.retrieveSubscription(external)) as Stripe.Subscription)
				: undefined;
		if (
			cancellation?.status === "canceled" &&
			cancellation.id === external &&
			idOf(cancellation.customer) === req.customer
		)
			return void (await save("cancelled"));
		if (job.started_at && Date.now() - new Date(job.started_at).getTime() >= 23 * 3600_000) {
			if (!providerId && !external && q.action === "set") {
				const found = await api.list({ customer: req.customer, limit: 100 });
				const matches = found.data.filter(
					(s) =>
						idOf(s.customer) === req.customer &&
						s.metadata?.quotum_step === job.id &&
						s.metadata?.quotum_schedule === job.schedule_id,
				);
				if (matches.length === 1 && matches[0] && !found.has_more) return await observe(matches[0]);
			}
			return void (await save(
				"requires_review",
				"Reconcile provider history before another write",
			));
		}
		if (req.phases.some((p) => p.start > 0 && p.start * 1000 <= Date.now()))
			return void (await save("requires_review", "A scheduled boundary has passed"));
		if (req.scheduleSnapshot && (!schedule || scheduleState(schedule) !== req.scheduleSnapshot))
			return void (await save("requires_review", "Provider schedule changed"));
		if (q.action === "release") {
			if (!schedule) throw new Error("Missing schedule");
			return await observe(
				await api.release(schedule.id, { preserve_cancel_date: false }, key("release")),
			);
		}
		let live: Stripe.Subscription | undefined;
		if (external) {
			const raw = cancellation ?? (await d.client.retrieveSubscription(external));
			live = stripeSubscription(raw, req.customer, external);
			if (subscriptionState(live) !== req.snapshot)
				return void (await save("requires_review", "Subscription changed since review"));
			if (
				idOf(live.schedule) !== providerId &&
				!(live.schedule && !providerId && q.action === "set" && !req.providerScheduleId)
			)
				return void (await save(
					"requires_review",
					"Subscription is controlled by a different schedule",
				));
		}
		if (q.action === "end") {
			if (!external || !d.client.cancelSubscription)
				return void (await save("failed", "Subscription cancellation unavailable"));
			await d.client.cancelSubscription(external, key("end").idempotencyKey);
			return void (await save("cancelled"));
		}
		const metadata = { quotum_step: job.id, quotum_schedule: job.schedule_id };
		const end_behavior = q.endsAt ? "cancel" : "release";
		const params = req.phases.map((p, index) => {
			const quote = q.phases[index];
			if (!quote) throw new Error("Missing reviewed phase");
			return {
				items: p.items,
				proration_behavior: quote.prorationBehavior,
				...(p.end ? { end_date: p.end } : {}),
				metadata: {
					billingAccountId: job.billing_account_id,
					planKey: quote.planKey,
					planVersionId: quote.planVersionId,
					productKey: quote.planKey,
					purchaseKind: "subscription",
					billingEnvironment: "web",
					...metadata,
				},
			};
		});
		const start = req.phases[0]?.start || "now";
		if (!schedule && !external) {
			return await observe(
				await api.create(
					{ customer: req.customer, start_date: start, end_behavior, metadata, phases: params },
					key("new"),
				),
			);
		}
		if (!schedule && external) {
			// An interrupted attachment is recovered with exactly the same Stripe key.
			schedule = await api.create({ from_subscription: external }, key("attach"));
			providerId = schedule.id;
			await store.checkpoint(job, schedule.id);
		}
		if (!schedule) throw new Error("No provider schedule");
		assertSchedule(schedule, req.customer);
		if (idOf(schedule.subscription) !== external)
			return void (await save("requires_review", "Provider subscription changed"));
		const phases: Stripe.SubscriptionScheduleUpdateParams.Phase[] = params.map((p, index) => ({
			...p,
			...(index === 0 ? { start_date: start } : {}),
		}));
		const current = schedule.current_phase;
		if (current) {
			const phase = schedule.phases.find((p) => p.start_date === current.start_date);
			if (!phase) throw new Error("Unknown active phase");
			const first = phases[0];
			if (start === "now" && first) first.start_date = current.start_date;
			else {
				// Preserve the currently paid phase and its settings until the approved transition.
				const active: Stripe.SubscriptionScheduleUpdateParams.Phase = {
					start_date: current.start_date,
					end_date: start,
					items: phase.items.map((i) => ({
						price: idOf(i.price) ?? "",
						...(i.quantity != null ? { quantity: i.quantity } : {}),
						tax_rates: i.tax_rates?.map((r) => r.id) ?? [],
					})),
					metadata: phase.metadata ?? {},
					proration_behavior: "none",
					...(phase.trial_end ? { trial_end: phase.trial_end } : {}),
					...(phase.collection_method ? { collection_method: phase.collection_method } : {}),
					...(phase.default_payment_method
						? { default_payment_method: idOf(phase.default_payment_method) ?? undefined }
						: {}),
					...(phase.default_tax_rates
						? { default_tax_rates: phase.default_tax_rates.map((r) => r.id) }
						: {}),
					...(phase.discounts?.length
						? {
								discounts: phase.discounts.map((r) => ({
									discount: idOf(r.discount) ?? undefined,
									coupon: idOf(r.coupon) ?? undefined,
									promotion_code: idOf(r.promotion_code) ?? undefined,
								})),
							}
						: {}),
				};
				phases.unshift(active);
			}
		}
		return await observe(
			await api.update(
				schedule.id,
				{
					phases,
					metadata,
					end_behavior,
					proration_behavior: start === "now" ? q.phases[0]?.prorationBehavior : "none",
				},
				key("configure"),
			),
		);
	} catch (error) {
		const invalid =
			error instanceof InvalidRequestError ||
			(error instanceof Error && error.name === "StripeInvalidRequestError");
		await save(
			observing ? job.status : invalid ? "failed" : "requires_review",
			observing
				? "Stripe status refresh failed"
				: invalid
					? "Stripe rejected the change"
					: "Verify the Stripe outcome before retry",
		);
	}
}

// A seat reduction preserves the already verified Stripe prices. Resolving the
// plan by key again here would silently switch a grandfathered subscription to
// the latest published version. Keep the ordinary scheduling worker and locks.
export async function quoteSeatReduction(
	d: Dependencies,
	account: string,
	s: Stripe.Subscription,
	options: {
		customer: string;
		currency: string;
		planKey: string;
		version: string;
		renewal: number;
		recurringMinor: number;
		at: number;
		lines: {
			price: string;
			quantity: number;
			amount: number;
			interval: string;
			count: number;
			key: string;
		}[];
	},
) {
	const { customer, currency, planKey, version, renewal, recurringMinor, lines } = options;
	if (!d.client.schedules || !d.repository.schedules)
		return unsupportedSchedule("Stripe scheduling is unavailable");
	const facts = await d.repository.schedules.facts(account);
	const local = facts.subscriptions.find((item) => item.subscription === s.id);
	if (
		facts.customer !== customer ||
		!local ||
		local.pending ||
		local.provider !== "stripe" ||
		local.kind !== "base" ||
		(local.currency && local.currency.toUpperCase() !== currency) ||
		facts.schedules.some(
			(step) =>
				["pending", "processing", "failed", "requires_review"].includes(step.status) ||
				(step.externalSubscriptionId === s.id && ["scheduled", "active"].includes(step.status)),
		)
	)
		scheduleConflict("Refresh the subscription before scheduling a seat change");
	const request: StepRequest = {
		customer,
		identity: d.config.accountIdentity ?? null,
		providerScheduleId: null,
		scheduleSnapshot: null,
		snapshot: subscriptionState(s),
		phases: [
			{
				start: renewal,
				end: null,
				items: lines.map(({ price, quantity }) => ({ price, quantity })),
			},
		],
		quote: {
			action: "set",
			scheduleId: null,
			externalSubscriptionId: s.id,
			planKind: "base",
			currency,
			endsAt: null,
			phases: [
				{
					planKey,
					planVersionId: version,
					startsAt: iso(renewal),
					endsAt: null,
					prorationBehavior: "none",
					recurringMinor,
					items: lines.map((l) => ({
						key: l.key,
						quantity: l.quantity,
						unitAmountMinor: l.amount,
						interval: l.interval,
						intervalCount: l.count,
					})),
				},
			],
		},
	};
	const schedule: ScheduleContext = {
		requests: [request],
		revision: facts.revision,
		reference: options.at,
	};
	return { schedule, scheduleHash: hash(schedule) };
}
