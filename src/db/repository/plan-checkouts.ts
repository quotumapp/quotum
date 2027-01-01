import { sql } from "drizzle-orm";
import { quoteRequest } from "../../billing/customer-plans";
import { sha256Hex, stableJson } from "../../billing/decimal";
import { BillingError } from "../../billing/errors";
import type { ProjectInstanceContext } from "../../projects/context";
import { joinTransaction, RepositoryModule } from "./base";
import { CustomerPlanRepository } from "./customer-plans";
import { recordBillingEvent } from "./domain-event-facts";
import { meterLimitScopeConflictQuery } from "./meter-limit-scope-guards";
import { planTrialUsedSql } from "./plan-grants";
import {
	addonActivationAllowed,
	confirmPurchase,
	type PurchaseConfig,
	type PurchasePermission,
	type PurchaseSelection,
	type PurchaseTerms,
	previewPurchase,
	purchaseOffers,
	purchasePermissions,
	setPurchasePermission,
} from "./purchases";
import { executeOne, executeRows, jsonb } from "./query";
import { lockSubscriptions } from "./self-service";
import { checkoutTask, enqueueStoreEventForReplay } from "./store-events";
import type { QueryExecutor, RecordStripeSubscriptionProjectionInput } from "./types";
import { selectWebCurrency } from "./web-currency";

function enqueueCheckout(tx: QueryExecutor, project: string, checkoutId: string, rearm = false) {
	return enqueueStoreEventForReplay(tx, project, {
		provider: "stripe",
		channel: "web",
		externalEventId: null,
		eventType: checkoutTask,
		transactionId: checkoutId,
		// A reviewed checkout may already have a processed task with its original fingerprint.
		rawPayload: { checkoutId, ...(rearm ? { review: crypto.randomUUID() } : {}) },
		retryDelayMs: 10000,
	});
}
export const checkoutStates = [
	"creating",
	"open",
	"processing",
	"activated",
	"expired",
	"failed",
	"requires_review",
] as const;
export type Selection = {
	planKey: string;
	version: number;
	quantities?: Record<string, number>;
	currency?: string;
	includePrivatePlans?: boolean;
	reviewFingerprint: string;
};
export type CheckoutTerms = {
	purchase?: PurchaseTerms;
	planKey: string;
	version: number;
	currency: string;
	trialDays: number | null;
	card: boolean;
	trialEnd: "pause" | "cancel";
	success: string;
	cancel: string;
	tax: boolean;
	lines: {
		price: string;
		product: string;
		store: string;
		component: string;
		quantity: number;
		amount: number;
		interval: string;
		count: number;
	}[];
};
export type Attempt = {
	id: string;
	account: string;
	actor: string;
	status: (typeof checkoutStates)[number];
	plan_version_id: string | null;
	terms: CheckoutTerms;
	provider_account_id: string | null;
	stripe_customer: string | null;
	session_id: string | null;
	payment_intent_id: string | null;
	subscription_id: string | null;
	invoice_id: string | null;
	reason: string | null;
	expires_at: Date | string;
	created_at: Date | string;
	customer_id: string;
	request_hash: string;
};
export type CheckoutStore = ReturnType<PlanCheckoutRepository["scope"]>;
export function finished(s: Attempt["status"]) {
	return s === "activated" || s === "failed" || s === "expired";
}
function unavailable(): never {
	throw new BillingError("Refresh available plans", "PLAN_NOT_AVAILABLE", 409);
}
export function missingCheckout(): never {
	throw new BillingError("Checkout not found", "PLAN_CHECKOUT_NOT_FOUND", 404);
}
export class PlanCheckoutRepository extends RepositoryModule {
	scope(project: ProjectInstanceContext) {
		const pid = project.projectInstanceId;
		const select = sql`
			SELECT o.*, o.plan_version_id::text AS plan_version_id, c.billing_account_id AS account
			FROM plan_checkouts o
			JOIN customers c ON c.project_id = o.project_id AND c.id = o.customer_id
			WHERE o.project_id = ${pid} AND c.erased_at IS NULL AND o.status<>'quoted'
		`;
		const find = async (id: string, account?: string) =>
			executeOne<Attempt>(
				this.database,
				sql`
					${select} AND o.id = ${id}::uuid
						AND (${account ?? null}::text IS NULL OR c.billing_account_id = ${account ?? null})
				`,
			);
		const get = async (id: string, account?: string, purchase = false) => {
			const row = await find(id, account);
			if (account !== undefined && !!row?.terms.purchase !== purchase) return missingCheckout();
			return row ?? missingCheckout();
		};
		return {
			get,
			find,
			bySession: async (session: string) =>
				(
					await executeOne<{ id: string }>(
						this.database,
						sql`SELECT id FROM plan_checkouts WHERE project_id=${pid} AND session_id=${session}`,
					)
				)?.id,
			pendingCustomer: async (customer: string) =>
				!!(await executeOne(
					this.database,
					sql`
						SELECT 1
						FROM plan_checkouts
						WHERE project_id = ${pid} AND stripe_customer = ${customer}
							AND status IN ('creating', 'open', 'processing', 'requires_review') LIMIT 1
					`,
				)),
			current: (account: string, purchase = false) =>
				executeOne<Attempt>(
					this.database,
					sql`
						${select} AND c.billing_account_id = ${account} AND (o.terms ? 'purchase')=${purchase}
							AND o.status IN ('creating', 'open', 'processing', 'requires_review')
					`,
				),
			purchasePermissions: () => purchasePermissions(this.database, pid),
			setPurchasePermission: (input: PurchasePermission, actor: string) =>
				this.transaction((tx) => setPurchasePermission(tx, pid, input, actor)),
			purchaseOffers: (account: string, identity: string | null, currency?: string) =>
				this.transaction(async (tx) => {
					await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
					return purchaseOffers(tx, project, account, identity, currency);
				}),
			previewPurchase: (
				account: string,
				actor: string,
				input: PurchaseSelection & { currency?: string },
				config: PurchaseConfig,
			) =>
				this.transaction(async (tx) => {
					await lockSubscriptions(tx, pid, account);
					return previewPurchase(tx, project, account, actor, input, config);
				}),
			confirmPurchase: (
				account: string,
				actor: string,
				id: string,
				key: string,
				config: PurchaseConfig,
			) =>
				this.transaction(async (tx) => {
					const { row, created } = await confirmPurchase(
						tx,
						project,
						account,
						actor,
						id,
						key,
						config,
					);
					if (created) await enqueueCheckout(tx, pid, row.id);
					return row;
				}),
			permissions: () =>
				executeRows<{ planKey: string; version: number; enabled: boolean }>(
					this.database,
					sql`
						SELECT p.key AS "planKey", v.version, coalesce(permission.enabled, false) AS enabled
						FROM plans p
						JOIN plan_versions v ON v.project_id = p.project_id AND v.id = p.active_version_id
						LEFT JOIN LATERAL (
							SELECT enabled FROM plan_checkout_permissions
							WHERE project_id = p.project_id AND plan_version_id = v.id
							ORDER BY id DESC LIMIT 1
						) permission ON true
						WHERE p.project_id = ${pid} AND p.active AND v.status = 'published' AND v.plan_kind = 'base'
						ORDER BY p.key
					`,
				),
			permission: (input: { planKey: string; version: number; enabled: boolean }, actor: string) =>
				this.transaction(async (tx) => {
					const v = await executeOne<{ id: string }>(
						tx,
						sql`
							SELECT v.id FROM plans p
							JOIN plan_versions v ON v.project_id = p.project_id AND v.id = p.active_version_id
							WHERE p.project_id = ${pid} AND p.key = ${input.planKey} AND p.active
								AND v.status = 'published' AND v.plan_kind = 'base' AND v.version = ${input.version}
							FOR UPDATE OF p
						`,
					);
					if (!v) unavailable();
					await executeRows(
						tx,
						sql`
							INSERT INTO plan_checkout_permissions(project_id, plan_version_id, enabled, actor)
							VALUES(${pid}, ${v.id}, ${input.enabled}, ${actor})
						`,
					);
					return input;
				}),
			reserve: async (
				account: string,
				actor: string,
				key: string,
				input: Selection,
				config: { success: string; cancel: string; tax: boolean; identity: string | null },
			) => {
				const hash = sha256Hex(stableJson({ actor, input }));
				return this.transaction(async (tx) => {
					const owner = await executeOne<{ id: string }>(
						tx,
						sql`
							SELECT id
							FROM customers
							WHERE project_id = ${pid} AND billing_account_id = ${account} AND erased_at IS NULL FOR UPDATE
						`,
					);
					if (!owner) unavailable();
					const prior = await executeOne<Attempt>(
						tx,
						sql`
							${select} AND o.customer_id = ${owner.id}
								AND (o.idempotency_key = ${key} OR ${key} = ANY(o.alternate_keys))
						`,
					);
					if (prior) {
						if (prior.request_hash !== hash)
							throw new BillingError("Checkout request changed", "IDEMPOTENCY_CONFLICT", 409);
						return prior;
					}
					const open = await executeOne<Attempt>(
						tx,
						sql`
							${select} AND o.customer_id = ${owner.id}
								AND o.status IN ('creating', 'open', 'processing', 'requires_review')
						`,
					);
					if (open) {
						if (open.request_hash === hash) {
							// A second tab can resume the attempt under its own key. Remember that key
							// even after expiry so a lost response cannot start a replacement purchase.
							await executeRows(
								tx,
								sql`
									UPDATE plan_checkouts SET alternate_keys = array_append(alternate_keys, ${key}::text)
									WHERE project_id = ${pid} AND id = ${open.id}
								`,
							);
							return open;
						}
						throw new BillingError(
							"Finish or expire the pending checkout",
							"PLAN_CHECKOUT_PENDING",
							409,
						);
					}
					await selectWebCurrency(tx, pid, account, input.currency, true);
					await executeRows(
						tx,
						sql`SELECT id FROM plans WHERE project_id=${pid} AND key=${input.planKey} FOR SHARE`,
					);
					const snap = await new CustomerPlanRepository(joinTransaction(tx)).snapshot(
						project,
						account,
						input.includePrivatePlans === true,
						input.currency,
						input.planKey,
					);
					const { offer, request, reviewFingerprint } = quoteRequest(snap, account, input);
					const plan = snap.plans[0];
					if (
						!plan ||
						!offer.checkoutEligible ||
						reviewFingerprint !== input.reviewFingerprint ||
						!offer.currency
					)
						unavailable();
					const lines = plan.prices.map((p) => {
						const quantity =
							p.component_kind === "base" ? 1 : input.quantities?.[p.feature_key ?? ""];
						if (
							!quantity ||
							!Number.isSafeInteger(quantity) ||
							quantity < p.minimum_quantity ||
							(p.maximum_quantity !== null && quantity > p.maximum_quantity) ||
							!p.external_product_id ||
							!p.external_price_id ||
							!p.store_id
						)
							unavailable();
						return {
							price: p.external_price_id,
							product: p.external_product_id,
							store: p.store_id,
							component: p.component_id,
							amount: p.amount,
							interval: p.interval,
							count: p.count,
							quantity,
						};
					});
					if (!Number.isSafeInteger(lines.reduce((sum, l) => sum + l.amount * l.quantity, 0)))
						unavailable();
					const terms: CheckoutTerms = {
						planKey: plan.key,
						version: plan.version,
						currency: offer.currency,
						trialDays: offer.trialAvailable ? plan.days : null,
						card: plan.card,
						trialEnd: plan.trialEnd,
						success: config.success,
						cancel: config.cancel,
						tax: config.tax,
						lines,
					};
					const row = await executeOne<Attempt>(
						tx,
						sql`
							INSERT INTO plan_checkouts (
								project_id, customer_id, plan_version_id, actor, idempotency_key,
								request_hash, terms, provider_account_id, status, expires_at
							) VALUES (
								${pid}, ${owner.id}, ${request.targetVersion}, ${actor}, ${key},
								${hash}, ${jsonb(terms)}, ${config.identity}, 'creating', now() + interval '31 minutes'
							)
							RETURNING *, plan_version_id::text AS plan_version_id, ${account}::text AS account
						`,
					);
					if (!row) unavailable();
					await enqueueCheckout(tx, pid, row.id);
					return row;
				});
			},
			bindCustomer: async (row: Attempt, customer: string) => {
				const bound = await executeOne(
					this.database,
					sql`
						UPDATE plan_checkouts o SET stripe_customer = ${customer}
						FROM provider_customers pc
						WHERE o.project_id = ${pid} AND o.id = ${row.id} AND o.status = 'creating'
							AND pc.project_id = o.project_id AND pc.customer_id = o.customer_id
							AND pc.provider = 'stripe' AND pc.external_customer_id = ${customer}
							AND pc.provider_account_id IS NOT DISTINCT FROM o.provider_account_id
							AND (o.stripe_customer IS NULL OR o.stripe_customer = ${customer})
						RETURNING o.id
					`,
				);
				return !!bound;
			},
			audit: async (row: Attempt, actor: string) => {
				await executeRows(
					this.database,
					sql`
						UPDATE plan_checkouts
						SET reviews = reviews || jsonb_build_object('at', now(), 'actor', ${actor}::text)
						WHERE project_id = ${pid} AND id = ${row.id}
					`,
				);
			},
			update: async (
				row: Attempt,
				status: Exclude<Attempt["status"], "activated">,
				reason: string | null = null,
				refs: { session?: string; subscription?: string; invoice?: string; expires?: number } = {},
			) => {
				await this.transaction(async (tx) => {
					// A retry can pass through processing and fail on the same conflict.
					// Only a verified return to open starts a new review episode.
					const changed = await executeOne<{ review_id: string | null }>(
						tx,
						sql`
							UPDATE plan_checkouts SET
								review_id = CASE ${status}::text
									WHEN 'requires_review' THEN coalesce(review_id, uuidv7())
									WHEN 'open' THEN NULL
									ELSE review_id
								END,
								status = ${status}, reason = ${reason}, updated_at = now(),
								session_id = coalesce(session_id, ${refs.session ?? null}),
								subscription_id = coalesce(subscription_id, ${refs.subscription ?? null}),
								invoice_id = coalesce(invoice_id, ${refs.invoice ?? null}),
								expires_at = coalesce(to_timestamp(${refs.expires ?? null}::double precision), expires_at)
							WHERE project_id = ${pid} AND id = ${row.id} AND status = ${row.status}
								AND stripe_customer IS NOT DISTINCT FROM ${row.stripe_customer}
								AND status NOT IN ('activated', 'expired', 'failed')
								AND session_id IS NOT DISTINCT FROM ${row.session_id}
							RETURNING review_id
						`,
					);
					if (
						changed &&
						row.status === "requires_review" &&
						(status === "open" || status === "processing")
					)
						await enqueueCheckout(tx, pid, row.id, true);
					if (changed && status === "requires_review" && row.status !== status)
						await recordBillingEvent(tx, pid, {
							type: row.terms.purchase
								? "purchase.requires_review"
								: "plan_checkout.requires_review",
							sourceKey: `${row.terms.purchase ? "purchase" : "plan_checkout"}:${row.id}:${changed.review_id}`,
							customerId: row.customer_id,
							data: {
								checkoutId: row.id,
								planKey: row.terms.planKey,
								reason: reason ?? "unverified",
							},
						});
				});
				return get(row.id);
			},
		};
	}
}

/** Serialize first access with the buyer's other subscription and grant writes.
 * Only the verified provider read can take this path; Stripe metadata is never authority. */
export async function claimActivation(
	tx: QueryExecutor,
	project: ProjectInstanceContext,
	customer: string,
	input: RecordStripeSubscriptionProjectionInput,
) {
	const pid = project.projectInstanceId;
	await executeRows(
		tx,
		sql`SELECT id FROM customers WHERE project_id=${pid} AND id=${customer} FOR UPDATE`,
	);
	// Evaluate conflicts against the reserved version, even after a later publication
	// changes the active plan's items or removes the offer from the catalog.
	const row = await executeOne<Attempt & { trialUsed: boolean; scopeConflict: boolean }>(
		tx,
		sql`
			SELECT o.*,
				${planTrialUsedSql(pid, sql`o.customer_id`, sql`v.plan_id`)} AS "trialUsed",
				EXISTS (${meterLimitScopeConflictQuery({ projectId: pid, customer: { customerId: customer }, planVersionId: sql`o.plan_version_id` })}) AS "scopeConflict"
			FROM plan_checkouts o
			JOIN plan_versions v ON v.project_id = o.project_id AND v.id = o.plan_version_id
			WHERE o.project_id = ${pid} AND o.customer_id = ${customer}
				AND o.id = ${input.verifiedCheckoutId} AND o.status = 'processing'
				AND o.stripe_customer = ${input.stripeCustomerId}
				AND o.provider_account_id IS NOT DISTINCT FROM ${input.providerAccountId ?? null}
				AND o.subscription_id = ${input.stripeSubscriptionId} AND o.invoice_id = ${input.invoiceId}
			FOR UPDATE OF o
		`,
	);
	const line = row?.terms.lines.find(
		(l) => l.price === input.externalPriceId && l.product === input.externalProductId,
	);
	if (!row || !line || input.subscriptionStatus !== "active")
		throw new Error("Invalid checkout activation");
	const state = await new CustomerPlanRepository(joinTransaction(tx)).snapshot(
		project,
		input.billingAccountId ?? "",
		true,
		undefined,
		row.terms.planKey,
	);
	if (row.terms.purchase) {
		if (
			row.terms.purchase.offer.kind !== "addon" ||
			row.scopeConflict ||
			!(await addonActivationAllowed(tx, pid, row, state, input.billingAccountId ?? ""))
		)
			throw new BillingError("Concurrent subscription", "PLAN_CHECKOUT_CONFLICT", 409);
	} else if (
		state.controlled ||
		state.subscriptions.length ||
		state.protectedGrant ||
		(row.terms.trialDays && row.trialUsed) ||
		row.scopeConflict
	)
		throw new BillingError("Concurrent subscription", "PLAN_CHECKOUT_CONFLICT", 409);
	return { id: row.id, store: line.store };
}
export async function pinActivation(
	tx: QueryExecutor,
	pid: string,
	subscription: string,
	id: string,
) {
	const pinned = await executeOne(
		tx,
		sql`
			UPDATE subscriptions s
			SET plan_version_id = v.id, catalog_revision_id = v.catalog_revision_id
			FROM plan_checkouts o
			JOIN plan_versions v ON v.project_id = o.project_id AND v.id = o.plan_version_id
			WHERE o.project_id = ${pid} AND o.id = ${id} AND s.project_id = o.project_id
				AND s.customer_id = o.customer_id AND s.id = ${subscription}
			RETURNING s.id
		`,
	);
	if (!pinned) throw new Error("Missing activation");
	await executeRows(
		tx,
		sql`
			UPDATE plan_checkouts SET status = 'activated', updated_at = now()
			WHERE project_id = ${pid} AND id = ${id}
				AND status = 'processing'
		`,
	);
}
