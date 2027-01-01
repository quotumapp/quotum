import { sql as drizzleSql } from "drizzle-orm";
import { unavailable } from "../../billing/currency";
import { NotFoundBillingError, PersistenceConflictError } from "../../billing/errors";
import type { PriceBook } from "../../billing/price-books";
import type { PurchaseStatus, SubscriptionStatus } from "../../billing/types";
import type { ProjectInstanceContext } from "../../projects/context";
import type { StripeCatalog } from "../../providers/stripe/types";
import type { BillingCadenceUnit } from "../../shared/cadence";
import { RepositoryModule } from "./base";
import { sameStoredResetCadenceSql } from "./cadence-sql";
import {
	materializeSubscriptionAllocations,
	materializeTopupAllocation,
	reverseSubscriptionPeriodAllocations,
	setPurchaseAllocationReversal,
	syncSubscriptionPriceItems,
} from "./catalog-allocations";
import { eventTimestamp, recordInvoiceEvent, trackSubscriptionChange } from "./domain-event-facts";
import {
	enqueueProjectionSyncJob,
	enqueueUsageProjection,
	getEntitlementSnapshot,
	recomputeCustomerEntitlements,
} from "./entitlements";
import { readGiftSale } from "./gift-reads";
import { deactivateGiftCodesForPurchaseInTx, mintGiftCodesForPurchaseInTx } from "./gifts";
import {
	bindStripeEventCustomer,
	ensureCustomer,
	findCustomerBySubscription,
	getRecordedStripeStoreProduct,
	getStripeStoreProduct,
	resolveStripeCustomer,
} from "./identities";
import { IdentityConflictError, stripeIdentityConflictReason } from "./identity-conflicts";
import {
	findStripeCreditReversalTarget,
	lockCustomerRow,
	minBigInt,
	parseStripeAmountForComparison,
	proratedReversedCreditAmount,
} from "./invalidations";
import { meterLimitScopeConflicts } from "./meter-limit-scope-guards";
import { isEndedSubscriptionStatus, upsertPurchase, upsertSubscription } from "./mutations";
import { parseNullableNonnegativeInteger, parseStripeWebStoreProductRow } from "./parsers";
import { applyChange, changeGate } from "./plan-changes";
import { claimActivation, pinActivation } from "./plan-checkouts";
import { planTrialUsedSql } from "./plan-grants";
import {
	recordCheckoutPromotionInTx,
	reversePromotionRedemptionsForPurchaseInTx,
} from "./promotions";
import { executeOne, executeRows, jsonb } from "./query";
import { advanceServicePeriod } from "./refund-requests";
import { processedStripeRecordingResult, skippedStripeRecordingResult } from "./results";
import { guardCommercialWrite } from "./self-service";
import {
	recordStoreEventProcessingResult,
	recordStripeSkippedEventInTransaction,
	withoutChangeLink,
} from "./store-events";
import {
	giftNotOnSale,
	planNotPurchasableViaStripe,
	productNotPurchasableViaStripe,
} from "./stripe-purchasability";
import { readSubscriptionProjection } from "./subscription-projection";
import { claimStripeTrialEndingNotice } from "./trials";
import type {
	CompleteStripeCheckoutRequestInput,
	GetStripeProviderCustomerInput,
	LinkStripeProviderCustomerInput,
	PrepareStripeCheckoutRequestInput,
	QueryExecutor,
	RecordStripeCreditPurchaseProjectionInput,
	RecordStripeCreditReversalProjectionInput,
	RecordStripeInvoiceReversalProjectionInput,
	RecordStripeSkippedEventInput,
	RecordStripeSubscriptionProjectionInput,
	StripeBillingAccountSummary,
	StripeCheckoutRequestState,
	StripeRecordingResult,
	StripeRecurringCheckoutPlan,
	StripeWebStoreProductRow,
} from "./types";
import { requireNonBlank, requireStripeCustomerId, stripNulls } from "./validation";
import { pricingEnabled, selectWebCurrency } from "./web-currency";
import { readWorkerClock } from "./worker-clock";

export class StripeBillingRepository extends RepositoryModule {
	async readStripeClock(): Promise<Date> {
		return await readWorkerClock(this.database);
	}

	async listStripeCatalog(project: ProjectInstanceContext): Promise<StripeCatalog> {
		const projectId = project.projectInstanceId;
		const enabled = await pricingEnabled(this.database, projectId);
		const rows = await executeRows<{
			price_book: PriceBook | null;
			price_component_id: string | number | bigint;
			plan_key: string;
			plan_name: string;
			version: number;
			plan_kind: "base" | "addon";
			tier_rank: number;
			trial_days: number | null;
			trial_requires_payment_method: boolean;
			trial_end_behavior: "cancel" | "pause";
			upgrade_proration_behavior: "always_invoice" | "create_prorations" | "none";
			downgrade_proration_behavior: "always_invoice" | "create_prorations" | "none";
			price_key: string;
			component_kind: "base" | "licensed" | "metered_overage";
			feature_key: string | null;
			feature_unit: string | null;
			included_quantity: unknown;
			currency: string;
			unit_amount_minor: string | number;
			billing_units: unknown;
			billing_interval: BillingCadenceUnit;
			billing_interval_count: number;
			minimum_quantity: number;
			maximum_quantity: number | null;
			tax_behavior: "inclusive" | "exclusive" | "unspecified";
			pricing_model: "flat" | "graduated" | "volume";
		}>(
			this.database,
			drizzleSql`
				SELECT
					price.id AS price_component_id,
					plan.key AS plan_key, plan.name AS plan_name, version.version,
					version.plan_kind, version.tier_rank, version.trial_days,
					version.trial_requires_payment_method, version.trial_end_behavior,
					version.upgrade_proration_behavior, version.downgrade_proration_behavior,
					price.key AS price_key, price.component_kind, feature.key AS feature_key,
					feature.unit AS feature_unit, item.quantity AS included_quantity,
					price.price_book,price.currency, price.unit_amount_minor, price.billing_units,
					price.billing_interval, price.billing_interval_count, price.minimum_quantity,
					price.maximum_quantity, price.tax_behavior, price.pricing_model
				FROM plans plan
				JOIN plan_versions version
					ON version.project_id = plan.project_id AND version.id = plan.active_version_id
				JOIN price_components price
					ON price.project_id = version.project_id AND price.plan_version_id = version.id
				JOIN provider_price_bindings binding
					ON binding.project_id = price.project_id AND binding.price_component_id = price.id
					AND binding.provider = 'stripe' AND binding.channel = 'web'
					AND binding.status = 'published' AND binding.book_currency=''
				LEFT JOIN plan_items item
					ON item.project_id = price.project_id AND item.id = price.plan_item_id
				LEFT JOIN features feature
					ON feature.project_id = item.project_id AND feature.id = item.feature_id
				WHERE plan.project_id = ${projectId}
					AND plan.active = true AND version.status = 'published'
					AND version.visibility = 'public'
				ORDER BY CASE version.plan_kind WHEN 'base' THEN 0 ELSE 1 END, plan.key,
					CASE price.component_kind WHEN 'base' THEN 0 WHEN 'licensed' THEN 1 ELSE 2 END,
					price.id
			`,
		);
		const tierRows = await executeRows<{
			price_component_id: string | number | bigint;
			up_to_quantity: unknown;
			unit_amount_minor: string | number;
			flat_amount_minor: string | number;
		}>(
			this.database,
			drizzleSql`
				SELECT tier.price_component_id, tier.up_to_quantity::text AS up_to_quantity,
					tier.unit_amount_minor, tier.flat_amount_minor
				FROM price_tiers tier
				JOIN price_components component
					ON component.project_id = tier.project_id AND component.id = tier.price_component_id
				WHERE tier.project_id = ${projectId}
				ORDER BY tier.price_component_id, tier.ordinal
			`,
		);
		const tiersByComponent = new Map<
			string,
			Array<{ upToQuantity: string | null; unitAmountMinor: number; flatAmountMinor: number }>
		>();
		for (const tier of tierRows) {
			const key = String(tier.price_component_id);
			const tiers = tiersByComponent.get(key) ?? [];
			tiers.push({
				upToQuantity: tier.up_to_quantity === null ? null : String(tier.up_to_quantity),
				unitAmountMinor: Number(tier.unit_amount_minor),
				flatAmountMinor: Number(tier.flat_amount_minor),
			});
			tiersByComponent.set(key, tiers);
		}
		const plans = new Map<string, StripeCatalog["plans"][number]>();
		for (const row of rows) {
			let plan = plans.get(row.plan_key);
			if (plan === undefined) {
				plan = {
					key: row.plan_key,
					name: row.plan_name,
					version: row.version,
					kind: row.plan_kind,
					tierRank: row.tier_rank,
					trialDays: row.trial_days,
					trialRequiresPaymentMethod: row.trial_requires_payment_method,
					trialEndBehavior: row.trial_end_behavior,
					upgradeProrationBehavior: row.upgrade_proration_behavior,
					downgradeProrationBehavior: row.downgrade_proration_behavior,
					components: [],
				};
				plans.set(row.plan_key, plan);
			}
			plan.components.push({
				...(enabled && row.price_book
					? {
							priceBook: row.price_book
								.filter((e) => e.providerBindings.some((b) => b.provider === "stripe"))
								.map((e) => ({
									currency: e.currency,
									unitAmountMinor: e.unitAmountMinor,
									tiers: e.tiers ?? [],
								})),
						}
					: {}),
				key: row.price_key,
				kind: row.component_kind,
				featureKey: row.feature_key,
				featureUnit: row.feature_unit,
				includedQuantity:
					row.component_kind === "metered_overage" && row.included_quantity !== null
						? String(row.included_quantity)
						: null,
				currency: row.currency.toUpperCase(),
				unitAmountMinor: Number(row.unit_amount_minor),
				pricingModel: row.pricing_model,
				tiers: tiersByComponent.get(String(row.price_component_id)) ?? [],
				billingUnits: String(row.billing_units),
				interval: row.billing_interval,
				intervalCount: row.billing_interval_count,
				minimumQuantity: row.minimum_quantity,
				maximumQuantity: row.maximum_quantity,
				taxBehavior: row.tax_behavior,
			});
		}
		const oneTimeRows = await executeRows<{
			key: string;
			name: string;
			product_type: "consumable" | "non_consumable";
			currency: string;
			amount_minor: string | number;
			credits: number;
			is_gift: boolean;
		}>(
			this.database,
			drizzleSql`
				SELECT
					product.key, COALESCE(NULLIF(product.name, ''), product.key) AS name,
					product.type AS product_type, upper(store.currency) AS currency,
					store.price_amount AS amount_minor, product.credit_amount AS credits,
					gift.store_product_id IS NOT NULL AS is_gift
				FROM store_products store
				JOIN products product
					ON product.project_id = store.project_id AND product.id = store.product_id
				-- A gift is on sale while its gift is in the published catalog and its promotion gives a plan.
				LEFT JOIN LATERAL (
					SELECT bindings.store_product_id
					FROM provider_gift_bindings bindings
					JOIN gift_options options
						ON options.project_id = bindings.project_id AND options.id = bindings.gift_option_id
					JOIN promotions promotion
						ON promotion.project_id = options.project_id
						AND promotion.id = options.promotion_id
						AND promotion.status = 'active'
						AND promotion.effect_kind = 'plan_grant'
					JOIN projects project
						ON project.id = bindings.project_id
						AND project.published_catalog_revision_id = options.catalog_revision_id
					WHERE bindings.project_id = store.project_id
						AND bindings.store_product_id = store.id
						AND bindings.status = 'published'
				) gift ON true
				WHERE store.project_id = ${projectId}
					AND store.provider = 'stripe' AND store.channel = 'web'
					AND store.active = true AND product.active = true
					AND product.type IN ('consumable', 'non_consumable')
					AND store.price_amount > 0 AND store.currency IS NOT NULL
					-- A consumable without credits is sold only as a gift.
					AND (NOT (product.type = 'consumable' AND product.credit_amount = 0)
						OR gift.store_product_id IS NOT NULL)
				ORDER BY product.created_at, product.key
			`,
		);
		return {
			schemaVersion: 1,
			plans: Array.from(plans.values()).filter((plan) =>
				plan.components.some((component) => component.kind !== "metered_overage"),
			),
			oneTimePurchases: oneTimeRows.map((row) => ({
				key: row.key,
				name: row.name,
				kind: row.is_gift ? "gift" : row.product_type === "consumable" ? "topup" : "one_time",
				currency: row.currency,
				amountMinor: Number(row.amount_minor),
				credits: row.credits,
			})),
		};
	}

	async getStripeBillingAccountSummary(
		project: ProjectInstanceContext,
		billingAccountId: string,
	): Promise<StripeBillingAccountSummary> {
		requireNonBlank(billingAccountId, "p_billing_account_id");
		const projectId = project.projectInstanceId;
		const customer = await executeOne<{ id: string }>(
			this.database,
			drizzleSql`
				SELECT id
				FROM customers
				WHERE project_id = ${projectId} AND billing_account_id = ${billingAccountId}
				LIMIT 1
			`,
		);
		if (customer === null) {
			return { schemaVersion: 1, customerExists: false, subscriptions: [], recentInvoices: [] };
		}

		const subscriptionRows = await executeRows<{
			id: string;
			plan: string;
			provider_status: string | null;
			status: string;
			current_period_start: Date | string | null;
			current_period_end: Date | string | null;
			cancel_at_period_end: boolean;
		}>(
			this.database,
			drizzleSql`
				SELECT
					s.external_subscription_id AS id,
					COALESCE(plan.key, NULLIF(p.metadata->>'plan', ''), p.key) AS plan,
					s.provider_status,
					s.status,
					COALESCE(s.current_period_start, s.starts_at) AS current_period_start,
					COALESCE(s.current_period_end, s.expires_at) AS current_period_end,
					s.cancel_at_period_end
				FROM subscriptions s
				JOIN products p ON p.project_id = s.project_id AND p.id = s.product_id
				LEFT JOIN plan_versions version
					ON version.project_id = s.project_id AND version.id = s.plan_version_id
				LEFT JOIN plans plan
					ON plan.project_id = version.project_id AND plan.id = version.plan_id
				WHERE s.project_id = ${projectId}
					AND s.customer_id = ${customer.id}
					AND s.provider = 'stripe'
					AND s.channel = 'web'
				ORDER BY s.updated_at DESC
				LIMIT 20
			`,
		);
		const invoiceRows = await executeRows<{
			id: string;
			status: string;
			amount_paid: number | string;
			currency: string;
			paid_at: Date | string | null;
			provider_created_at: Date | string;
		}>(
			this.database,
			drizzleSql`
				SELECT
					external_invoice_id AS id,
					status,
					amount_paid,
					currency,
					paid_at,
					provider_created_at
				FROM billing_invoices
				WHERE project_id = ${projectId} AND customer_id = ${customer.id}
				ORDER BY provider_created_at DESC
				LIMIT 20
			`,
		);

		return {
			schemaVersion: 1,
			customerExists: true,
			subscriptions: subscriptionRows.map((row) => ({
				id: row.id,
				plan: row.plan,
				status: billingAccountSubscriptionStatus(row.provider_status ?? row.status),
				currentPeriodStart: isoTimestamp(row.current_period_start),
				currentPeriodEnd: isoTimestamp(row.current_period_end),
				cancelAtPeriodEnd: row.cancel_at_period_end,
			})),
			recentInvoices: invoiceRows.map((row) => ({
				id: row.id,
				status: billingAccountInvoiceStatus(row.status),
				amountPaidCents: Number(row.amount_paid),
				currency: row.currency.toUpperCase(),
				paidAt: isoTimestamp(row.paid_at),
				createdAt: requiredIsoTimestamp(row.provider_created_at),
			})),
		};
	}

	async prepareStripeCheckoutRequest(
		project: ProjectInstanceContext,
		input: PrepareStripeCheckoutRequestInput,
	): Promise<StripeCheckoutRequestState> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const customer = await ensureCustomer(tx, projectId, input.billingAccountId, null);
			await guardCommercialWrite(tx, projectId, input.billingAccountId);
			const planVersionId = input.planVersionId ?? null;
			const selected = await selectWebCurrency(
				tx,
				projectId,
				input.billingAccountId,
				input.currency ?? undefined,
				true,
			);
			if (selected && !input.currency) unavailable();
			const target = await executeOne<{ valid: boolean }>(
				tx,
				input.storeProductId !== null
					? drizzleSql`
						SELECT true AS valid
						FROM store_products
						WHERE project_id = ${projectId}
							AND id = ${input.storeProductId}
							AND provider = 'stripe'
							AND channel = 'web'
						LIMIT 1
					`
					: drizzleSql`
						SELECT true AS valid
						FROM plan_versions pv
						JOIN plans p ON p.project_id = pv.project_id AND p.active_version_id = pv.id
						WHERE pv.project_id = ${projectId}
							AND pv.id = ${planVersionId}::bigint
							AND pv.status = 'published'
							AND p.active = true
						LIMIT 1
					`,
			);
			if (target === null || (input.storeProductId === null) === (planVersionId === null)) {
				throw new NotFoundBillingError(
					"Stripe Checkout catalog target was not found",
					"BILLING_PRODUCT_NOT_FOUND",
				);
			}

			await executeRows(
				tx,
				drizzleSql`
					INSERT INTO checkout_requests (selected_currency,
						project_id,
						customer_id,
						store_product_id,
						plan_version_id,
						requested_quantities,
						provider,
						provider_account_id,
						idempotency_key,
						request_hash,
						status
					)
					VALUES (
						${input.currency?.toUpperCase() ?? null},${projectId},
						${customer.id},
						${input.storeProductId},
						${planVersionId}::bigint,
						${jsonb(input.requestedQuantities ?? {})},
						'stripe',
						${input.providerAccountId ?? null},
						${input.idempotencyKey},
						${input.requestHash},
						'creating'
					)
					ON CONFLICT (project_id, customer_id, idempotency_key) DO UPDATE SET currency_released_at=null,selected_currency=EXCLUDED.selected_currency WHERE checkout_requests.status='creating' AND checkout_requests.request_hash=EXCLUDED.request_hash AND checkout_requests.currency_released_at IS NOT NULL
				`,
			);
			const row = await checkoutRequestState(tx, {
				projectId,
				customerId: customer.id,
				idempotencyKey: input.idempotencyKey,
			});
			if (
				row.request_hash !== input.requestHash ||
				row.store_product_id !== input.storeProductId ||
				row.plan_version_id !== planVersionId
			) {
				throw new PersistenceConflictError(
					"Idempotency key was reused with a different request",
					"IDEMPOTENCY_CONFLICT",
				);
			}
			return stripeCheckoutRequestState(row);
		});
	}

	async completeStripeCheckoutRequest(
		project: ProjectInstanceContext,
		input: CompleteStripeCheckoutRequestInput,
	): Promise<StripeCheckoutRequestState> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const customer = await ensureCustomer(tx, projectId, input.billingAccountId, null);
			const row = await checkoutRequestState(tx, {
				projectId,
				customerId: customer.id,
				idempotencyKey: input.idempotencyKey,
			});
			if (row.request_hash !== input.requestHash) {
				throw new PersistenceConflictError(
					"Idempotency key was reused with a different request",
					"IDEMPOTENCY_CONFLICT",
				);
			}
			if (
				row.status === "created" &&
				(row.external_session_id !== input.externalSessionId ||
					row.session_url !== input.sessionUrl)
			) {
				throw new PersistenceConflictError(
					"Idempotent Checkout request resolved to a different Stripe session",
					"IDEMPOTENCY_CONFLICT",
				);
			}
			await executeRows(
				tx,
				drizzleSql`
					UPDATE checkout_requests
					SET
						status = 'created',
						external_session_id = ${input.externalSessionId},
						session_url = ${input.sessionUrl},
						updated_at = now()
					WHERE project_id = ${projectId}
						AND customer_id = ${customer.id}
						AND idempotency_key = ${input.idempotencyKey}
						AND request_hash = ${input.requestHash}
				`,
			);
			return {
				status: "created",
				externalSessionId: input.externalSessionId,
				sessionUrl: input.sessionUrl,
			};
		});
	}

	async getStripeWebStoreProductByKey(
		project: ProjectInstanceContext,
		productKey: string,
		account?: string,
		currency?: string,
	): Promise<StripeWebStoreProductRow> {
		requireNonBlank(productKey, "p_product_key");
		const projectId = project.projectInstanceId;
		const selected = account
			? await selectWebCurrency(this.database, projectId, account, currency)
			: undefined;
		if (selected) {
			const variant = await executeOne<{ key: string }>(
				this.database,
				drizzleSql`
 SELECT target.key FROM provider_topup_bindings b JOIN provider_topup_bindings other ON other.project_id=b.project_id AND other.topup_option_id=b.topup_option_id AND other.provider=b.provider AND other.status='published'
 JOIN store_products s ON s.project_id=b.project_id AND b.store_product_id=s.id JOIN products source ON source.project_id=s.project_id AND source.id=s.product_id
 JOIN store_products alt ON alt.project_id=other.project_id AND alt.id=other.store_product_id JOIN products target ON target.project_id=alt.project_id AND target.id=alt.product_id
 WHERE b.project_id=${projectId} AND b.provider='stripe' AND b.status='published' AND source.key=${productKey} AND upper(alt.currency)=${selected} AND alt.active AND target.active LIMIT 1`,
			);
			productKey = variant?.key ?? productKey;
		}
		const row = await executeOne(
			this.database,
			drizzleSql`
			SELECT jsonb_build_object(
				'storeProductId', sp.id,
				'productId', p.id,
				'productKey', p.key,
				'productType', p.type,
				'creditAmount', p.credit_amount,
				'externalProductId', sp.external_product_id,
				'externalPriceId', sp.external_price_id,
				'billingPeriod', sp.billing_period,
				'billingPeriodCount', sp.billing_period_count,
				'currency', sp.currency,
				'priceAmount', sp.price_amount
			) AS value,
			p.type AS product_type,sp.price_amount,sp.currency,
 EXISTS(SELECT 1 FROM provider_price_bindings b WHERE b.project_id=sp.project_id AND b.store_product_id=sp.id AND b.book_currency<>''
 UNION ALL SELECT 1 FROM provider_topup_bindings b JOIN topup_options t ON t.project_id=b.project_id AND t.id=b.topup_option_id CROSS JOIN LATERAL jsonb_array_elements(t.price_book) book WHERE b.project_id=sp.project_id AND b.store_product_id=sp.id AND book->>'currency'=upper(sp.currency)) alternate
 FROM store_products sp
			JOIN products p ON p.id = sp.product_id AND p.project_id = sp.project_id
			WHERE sp.project_id = ${projectId}
				AND p.key = ${productKey}
				AND p.active = true
				AND sp.active = true
				AND sp.provider = 'stripe'
				AND sp.channel = 'web'
			ORDER BY sp.created_at ASC
			LIMIT 1
		`,
		);
		if (row === null) {
			throw new NotFoundBillingError(
				`Active Stripe web product ${productKey} was not found`,
				"BILLING_PRODUCT_NOT_FOUND",
			);
		}
		if (
			(row.product_type === "consumable" || row.product_type === "non_consumable") &&
			(row.price_amount === null || typeof row.currency !== "string" || row.currency.trim() === "")
		) {
			throw productNotPurchasableViaStripe(productKey);
		}
		const product = parseStripeWebStoreProductRow((row as { value: unknown }).value);
		if (selected && product.currency?.toUpperCase() !== selected) unavailable();
		if (row.alternate && !selected && !(await pricingEnabled(this.database, projectId)))
			unavailable();
		// A consumable that carries no credits is a gift, which is sold only while its gift is.
		if (product.productType === "consumable" && product.creditAmount === 0) {
			const sale = await readGiftSale(this.database, projectId, product.storeProductId);
			if (!sale.onSale) throw giftNotOnSale(productKey, sale.reason);
		}
		return product;
	}

	async getStripeRecurringCheckoutPlanByKey(
		project: ProjectInstanceContext,
		planKey: string,
		billingAccountId: string,
		currency?: string,
	): Promise<StripeRecurringCheckoutPlan> {
		requireNonBlank(planKey, "p_plan_key");
		requireNonBlank(billingAccountId, "p_billing_account_id");
		const projectId = project.projectInstanceId;
		const selected = await selectWebCurrency(this.database, projectId, billingAccountId, currency);
		const plan = await executeOne<{
			expected: number;
			plan_version_id: string | number | bigint;
			plan_key: string;
			name: string;
			plan_kind: "base" | "addon";
			trial_days: number | null;
			trial_requires_payment_method: boolean;
			trial_end_behavior: "cancel" | "pause";
			trial_used: boolean;
		}>(
			this.database,
			drizzleSql`
				SELECT
					(SELECT count(*)::integer FROM price_components price WHERE price.project_id=p.project_id AND price.plan_version_id=pv.id) expected,pv.id AS plan_version_id,
p.key AS plan_key,
					p.name,
					pv.plan_kind,
					pv.trial_days,
					pv.trial_requires_payment_method,
					pv.trial_end_behavior,
					COALESCE(
						(
							SELECT ${planTrialUsedSql(projectId, drizzleSql`customer.id`, drizzleSql`p.id`)}
							FROM customers customer
							WHERE customer.project_id = ${projectId}
								AND customer.billing_account_id = ${billingAccountId}
						),
						false
					) AS trial_used
				FROM plans p
				JOIN plan_versions pv
					ON pv.project_id = p.project_id AND pv.id = p.active_version_id
				WHERE p.project_id = ${projectId}
					AND p.key = ${planKey}
					AND p.active = true
					AND pv.status = 'published'
					AND (
						pv.visibility = 'public'
						OR EXISTS (
							SELECT 1 FROM customers customer
							WHERE customer.project_id = pv.project_id
								AND customer.id = pv.customer_id
								AND customer.billing_account_id = ${billingAccountId}
						)
					)
				LIMIT 1
			`,
		);
		if (plan === null) {
			throw new NotFoundBillingError(
				`Active plan ${planKey} was not found`,
				"BILLING_PLAN_NOT_FOUND",
			);
		}
		const rows = await executeRows<{
			price_component_id: string | number | bigint;
			price_key: string;
			component_kind: "base" | "licensed" | "metered_overage";
			feature_key: string | null;
			external_product_id: string;
			external_price_id: string;
			default_quantity: unknown;
			minimum_quantity: number;
			maximum_quantity: number | null;
			unit_amount_minor: number | string;
			currency: string;
			billing_interval: BillingCadenceUnit;
			billing_interval_count: number;
			pricing_model: "flat" | "graduated" | "volume";
		}>(
			this.database,
			drizzleSql`
				SELECT
					pc.id AS price_component_id,
					pc.key AS price_key,
					pc.component_kind,
					f.key AS feature_key,
					sp.external_product_id,
					sp.external_price_id,
					COALESCE(pi.quantity, 1) AS default_quantity,
					pc.minimum_quantity,
					pc.maximum_quantity,
					coalesce((book->>'unitAmountMinor')::bigint,pc.unit_amount_minor) unit_amount_minor,
 coalesce(nullif(ppb.book_currency,''),pc.currency) currency,
					pc.billing_interval,
					pc.billing_interval_count,
					pc.pricing_model
				FROM price_components pc
				JOIN provider_price_bindings ppb
					ON ppb.project_id = pc.project_id
					AND ppb.price_component_id = pc.id
					AND ppb.provider = 'stripe'
					AND ppb.channel = 'web'
					AND ppb.status = 'published' AND coalesce(nullif(ppb.book_currency,''),pc.currency)=coalesce(${selected ?? null}::text,pc.currency)
 LEFT JOIN LATERAL jsonb_array_elements(pc.price_book) book ON book->>'currency'=ppb.book_currency
				JOIN store_products sp
					ON sp.project_id = ppb.project_id AND sp.id = ppb.store_product_id
				LEFT JOIN plan_items pi
					ON pi.project_id = pc.project_id AND pi.id = pc.plan_item_id
				LEFT JOIN features f
					ON f.project_id = pi.project_id AND f.id = pi.feature_id
				WHERE pc.project_id = ${projectId}
					AND pc.plan_version_id = ${String(plan.plan_version_id)}::bigint AND (pc.price_book IS NULL OR (sp.active AND sp.external_price_id IS NOT NULL AND upper(sp.currency)=coalesce(nullif(ppb.book_currency,''),pc.currency) AND (pc.pricing_model<>'flat' OR sp.price_amount=coalesce((book->>'unitAmountMinor')::bigint,pc.unit_amount_minor))))
				ORDER BY
					CASE pc.component_kind WHEN 'base' THEN 0 WHEN 'licensed' THEN 1 ELSE 2 END,
					pc.id
			`,
		);
		if (
			(selected && rows.length !== plan.expected) ||
			rows.some((row) => row.currency !== rows[0]?.currency)
		)
			unavailable();
		if (!rows.some((row) => row.component_kind !== "metered_overage")) {
			throw planNotPurchasableViaStripe(planKey);
		}
		return {
			planVersionId: String(plan.plan_version_id),
			...(rows.length === plan.expected ? {} : { incompleteBindings: true }),
			planKey: plan.plan_key,
			name: plan.name,
			kind: plan.plan_kind,
			trialDays: plan.trial_days,
			trialRequiresPaymentMethod: plan.trial_requires_payment_method,
			trialEndBehavior: plan.trial_end_behavior,
			trialUsed: plan.trial_used,
			components: rows.map((row) => ({
				priceComponentId: String(row.price_component_id),
				priceKey: row.price_key,
				componentKind: row.component_kind,
				featureKey: row.feature_key,
				externalProductId: row.external_product_id,
				externalPriceId: row.external_price_id,
				defaultQuantity: Number(row.default_quantity),
				minimumQuantity: row.minimum_quantity,
				maximumQuantity: row.maximum_quantity,
				unitAmountMinor: Number(row.unit_amount_minor),
				pricingModel: row.pricing_model,
				currency: row.currency.toUpperCase(),
				billingInterval: row.billing_interval,
				billingIntervalCount: row.billing_interval_count,
			})),
		};
	}

	async hasActiveBasePlan(
		project: ProjectInstanceContext,
		billingAccountId: string,
	): Promise<boolean> {
		requireNonBlank(billingAccountId, "p_billing_account_id");
		const projectId = project.projectInstanceId;
		const row = await executeOne<{ active: boolean }>(
			this.database,
			drizzleSql`
				SELECT EXISTS (
					SELECT 1
					FROM customers c
					JOIN subscriptions s
						ON s.project_id = c.project_id AND s.customer_id = c.id
					JOIN plan_versions pv
						ON pv.project_id = s.project_id AND pv.id = s.plan_version_id
					WHERE c.project_id = ${projectId}
						AND c.billing_account_id = ${billingAccountId}
						AND pv.plan_kind = 'base'
						AND s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
						AND (s.expires_at IS NULL OR s.expires_at > now())
				) AS active
			`,
		);
		return row?.active === true;
	}

	/**
	 * The features whose meter limits in the add-on plan version cannot add up with the limits the
	 * account's funding subscriptions already hold on them: a limit that allows postpaid overage, or
	 * one with another reset (see `combineMeterLimits`). Unlimited usage lifts hard caps only, so an
	 * unlimited item and a postpaid limit on one feature conflict too, whichever side brings it.
	 */
	async addOnMeterLimitConflicts(
		project: ProjectInstanceContext,
		billingAccountId: string,
		planVersionId: string,
	): Promise<string[]> {
		requireNonBlank(billingAccountId, "p_billing_account_id");
		const projectId = project.projectInstanceId;
		const rows = await executeRows<{ key: string }>(
			this.database,
			drizzleSql`
				SELECT DISTINCT feature.key
				FROM plan_items added
				JOIN features feature
					ON feature.project_id = added.project_id AND feature.id = added.feature_id
				JOIN customers c
					ON c.project_id = added.project_id AND c.billing_account_id = ${billingAccountId}
				JOIN subscriptions s
					ON s.project_id = c.project_id AND s.customer_id = c.id
				JOIN plan_items held
					ON held.project_id = s.project_id
					AND held.plan_version_id = s.plan_version_id
					AND held.feature_id = added.feature_id
					AND held.item_kind IN ('meter_limit', 'unlimited_usage')
				WHERE added.project_id = ${projectId}
					AND added.plan_version_id = ${planVersionId}::bigint
					AND added.item_kind IN ('meter_limit', 'unlimited_usage')
					AND s.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
					AND (s.expires_at IS NULL OR s.expires_at > now())
					AND (
						(
							added.item_kind = 'meter_limit'
							AND held.item_kind = 'meter_limit'
							AND (
								added.overage_policy <> 'blocked'
								OR held.overage_policy <> 'blocked'
								OR NOT ${sameStoredResetCadenceSql("added", "held")}
							)
						)
						OR (
							added.item_kind = 'unlimited_usage'
							AND held.item_kind = 'meter_limit'
							AND held.overage_policy <> 'blocked'
						)
						OR (
							added.item_kind = 'meter_limit'
							AND held.item_kind = 'unlimited_usage'
							AND added.overage_policy <> 'blocked'
						)
					)
				ORDER BY feature.key
			`,
		);
		return rows.map((row) => row.key);
	}

	/**
	 * The features on which the plan version's meter limits declare another scope than the limits
	 * the account's other live subscriptions hold (PC-04); see `meterLimitScopeConflicts`.
	 */
	async meterLimitScopeConflicts(
		project: ProjectInstanceContext,
		billingAccountId: string,
		planVersionId: string,
	): Promise<string[]> {
		requireNonBlank(billingAccountId, "p_billing_account_id");
		return await meterLimitScopeConflicts(this.database, {
			projectId: project.projectInstanceId,
			customer: { billingAccountId },
			planVersionId,
		});
	}

	async getStripeProviderCustomer(
		project: ProjectInstanceContext,
		input: GetStripeProviderCustomerInput,
	): Promise<string | null> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const customer = await ensureCustomer(tx, projectId, input.billingAccountId, input.email);
			const row = await executeOne<{ external_customer_id: string }>(
				tx,
				drizzleSql`
				SELECT pc.external_customer_id
				FROM provider_customers pc
				WHERE pc.project_id = ${projectId}
					AND pc.customer_id = ${customer.id}
					AND pc.provider = 'stripe'
				ORDER BY pc.created_at ASC
				LIMIT 1
			`,
			);
			return row?.external_customer_id ?? null;
		});
	}

	async countStripeCustomerUnlinks(
		project: ProjectInstanceContext,
		input: { billingAccountId: string },
	): Promise<number> {
		const row = await executeOne<{ count: number }>(
			this.database,
			drizzleSql`
				SELECT count(*)::int AS count
				FROM provider_customer_unlinks u
				JOIN customers c ON c.project_id = u.project_id AND c.id = u.customer_id
				WHERE u.project_id = ${project.projectInstanceId}
					AND c.billing_account_id = ${input.billingAccountId}
					AND u.provider = 'stripe'
			`,
		);
		return Number(row?.count ?? 0);
	}

	async linkStripeProviderCustomer(
		project: ProjectInstanceContext,
		input: LinkStripeProviderCustomerInput,
	): Promise<string> {
		requireStripeCustomerId(input.stripeCustomerId);
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const customer = await ensureCustomer(tx, projectId, input.billingAccountId, input.email);
			const existing = await executeOne<{ customer_id: string }>(
				tx,
				drizzleSql`
				SELECT pc.customer_id
				FROM provider_customers pc
				WHERE pc.project_id = ${projectId}
					AND pc.provider = 'stripe'
					AND pc.external_customer_id = ${input.stripeCustomerId}
				LIMIT 1
			`,
			);
			if (existing !== null && existing.customer_id !== customer.id) {
				throw new IdentityConflictError(
					"customer_linked_to_other_account",
					`provider customer identity mismatch for Stripe customer id ${input.stripeCustomerId}`,
				);
			}

			await executeRows(
				tx,
				drizzleSql`
				INSERT INTO provider_customers (
					project_id,
					customer_id,
					provider,
					provider_account_id,
					external_customer_id
				)
				VALUES (
					${projectId},
					${customer.id},
					'stripe',
					${input.providerAccountId ?? null},
					${input.stripeCustomerId}
				)
				ON CONFLICT DO NOTHING
			`,
			);

			const linked = await executeOne<{ external_customer_id: string }>(
				tx,
				drizzleSql`
				SELECT pc.external_customer_id
				FROM provider_customers pc
				WHERE pc.project_id = ${projectId}
					AND pc.customer_id = ${customer.id}
					AND pc.provider = 'stripe'
				ORDER BY pc.created_at ASC
				LIMIT 1
			`,
			);
			if (linked === null) {
				throw new IdentityConflictError(
					"customer_linked_to_other_account",
					`provider customer identity mismatch for Stripe customer id ${input.stripeCustomerId}`,
				);
			}
			return linked.external_customer_id;
		});
	}

	async recordStripeCreditPurchaseAndEnqueueProjection(
		project: ProjectInstanceContext,
		input: RecordStripeCreditPurchaseProjectionInput,
	): Promise<StripeRecordingResult> {
		return await this.skipOnIdentityConflict(
			project,
			{
				eventType: input.eventType,
				externalEventId: input.externalEventId,
				transactionId: input.transactionId,
				purchaseKind: input.purchaseKind,
				rawPayload: input.rawPayload,
				replayStoreEventId: input.replayStoreEventId,
			},
			() => this.applyStripeCreditPurchase(project, input),
		);
	}

	private async applyStripeCreditPurchase(
		project: ProjectInstanceContext,
		input: RecordStripeCreditPurchaseProjectionInput,
	): Promise<StripeRecordingResult> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const resolved = await resolveStripeCustomer(tx, projectId, {
				billingAccountId: input.billingAccountId,
				stripeCustomerId: input.stripeCustomerId,
			});
			if (resolved === null) {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId: input.transactionId,
					purchaseKind: input.purchaseKind,
					processingError: "Stripe customer could not be resolved for one-time purchase",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult();
			}

			if (input.stripeCustomerId !== null) {
				await bindStripeEventCustomer(tx, projectId, {
					customerId: resolved.id,
					stripeCustomerId: input.stripeCustomerId,
					providerAccountId: input.providerAccountId ?? null,
				});
			}

			const storeProduct = await getStripeStoreProduct(tx, projectId, {
				externalProductId: input.externalProductId,
				externalPriceId: input.externalPriceId,
			});
			if (storeProduct === null) {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId: input.transactionId,
					purchaseKind: input.purchaseKind,
					processingError: "Stripe catalog product could not be resolved for one-time purchase",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult();
			}
			if (storeProduct.product_type !== input.purchaseKind) {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId: input.transactionId,
					purchaseKind: input.purchaseKind,
					processingError: "Stripe catalog product type mismatch for one-time purchase",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult();
			}

			const existingPurchase = await executeOne<{ original_transaction_id: string | null }>(
				tx,
				drizzleSql`
				SELECT original_transaction_id FROM purchases
				WHERE project_id = ${projectId} AND provider = 'stripe' AND transaction_id = ${input.transactionId}
					AND customer_id = ${resolved.id} AND store_product_id = ${storeProduct.id}
					AND channel = 'web' AND purchase_kind = ${input.purchaseKind}
				FOR UPDATE
			`,
			);
			const chargeId = existingPurchase?.original_transaction_id ?? input.chargeId;
			if (
				existingPurchase &&
				existingPurchase.original_transaction_id === null &&
				chargeId !== null
			) {
				await executeRows(
					tx,
					drizzleSql`
					UPDATE purchases SET original_transaction_id = ${chargeId}, updated_at = now()
					WHERE project_id = ${projectId} AND provider = 'stripe' AND transaction_id = ${input.transactionId}
						AND customer_id = ${resolved.id} AND store_product_id = ${storeProduct.id}
						AND channel = 'web' AND purchase_kind = ${input.purchaseKind}
						AND original_transaction_id IS NULL
				`,
				);
			}

			const storeEvent = await recordStoreEventProcessingResult(tx, projectId, {
				provider: "stripe",
				channel: "web",
				externalEventId: input.externalEventId,
				eventType: input.eventType,
				customerId: resolved.id,
				storeProductId: storeProduct.id,
				transactionId: input.transactionId,
				purchaseKind: input.purchaseKind,
				processingStatus: "processed",
				processingError: null,
				rawPayload: input.rawPayload,
				raiseIdentityMismatch: true,
				replayStoreEventId: input.replayStoreEventId ?? null,
			});
			if (!storeEvent.applied) {
				return processedStripeRecordingResult(
					resolved.billing_account_id,
					await getEntitlementSnapshot(tx, projectId, resolved.billing_account_id),
				);
			}

			const purchaseId = await upsertPurchase(tx, projectId, {
				customerId: resolved.id,
				productId: storeProduct.product_id,
				storeProductId: storeProduct.id,
				subscriptionId: null,
				provider: "stripe",
				channel: "web",
				purchaseKind: input.purchaseKind,
				transactionId: input.transactionId,
				originalTransactionId: chargeId,
				status: "completed",
				purchasedAt: input.purchasedAt,
				invalidatedAt: null,
				invalidationReason: null,
				rawPayload: input.rawPayload,
				identityError: `Stripe purchase identity mismatch for transaction ${input.transactionId}`,
				amountPaidMinor: input.amountPaidCents ?? null,
				currency: input.currency ?? null,
			});
			if (input.checkoutSessionId)
				await executeRows(
					tx,
					drizzleSql`UPDATE checkout_requests SET currency_released_at=now() WHERE project_id=${projectId} AND customer_id=${resolved.id} AND external_session_id=${input.checkoutSessionId}`,
				);
			if (input.promotion !== undefined && input.promotion !== null) {
				await recordCheckoutPromotionInTx(tx, projectId, {
					customerId: resolved.id,
					purchaseId,
					promotion: input.promotion,
				});
			}
			if (input.purchaseKind === "consumable") {
				await materializeTopupAllocation(tx, {
					projectId,
					customerId: resolved.id,
					storeProductId: storeProduct.id,
					purchaseId,
					purchasedAt: input.purchasedAt,
				});
				// A gift carries no credits. Its codes are minted by purchase and ordinal, so the second
				// completion event of one payment adds nothing.
				if (storeProduct.credit_amount === 0) {
					await mintGiftCodesForPurchaseInTx(tx, {
						projectId,
						purchaseId,
						storeProductId: storeProduct.id,
						purchasedAt: input.purchasedAt,
					});
				}
			}
			await upsertOneTimeStripeInvoice(tx, {
				projectId,
				customerId: resolved.id,
				checkoutSessionId: input.checkoutSessionId,
				amountPaidCents: input.amountPaidCents,
				currency: input.currency,
				purchasedAt: input.purchasedAt,
				rawPayload: input.rawPayload,
			});
			const snapshot = await recomputeCustomerEntitlements(
				tx,
				projectId,
				resolved.billing_account_id,
			);
			await enqueueProjectionSyncJob(tx, {
				customerId: resolved.id,
				idempotencyKey: input.projectionIdempotencyKey,
				reason: "provider_webhook",
				payload: {
					billingAccountId: resolved.billing_account_id,
					reason: "provider_webhook",
					entitlements: snapshot,
					purchase: {
						provider: "stripe",
						channel: "web",
						purchaseKind: input.purchaseKind,
						transactionId: input.transactionId,
						productKey: storeProduct.product_key,
						creditAmount: storeProduct.credit_amount,
						totalCreditAmount: storeProduct.credit_amount,
						quantity: 1,
						purchasedAt: input.purchasedAt.toISOString(),
					},
				},
			});
			return processedStripeRecordingResult(resolved.billing_account_id, snapshot);
		});
	}

	async recordStripeSubscriptionAndEnqueueProjection(
		project: ProjectInstanceContext,
		raw: RecordStripeSubscriptionProjectionInput,
	): Promise<StripeRecordingResult> {
		const input = {
			...raw,
			rawPayload: await withoutChangeLink(
				this.database,
				project.projectInstanceId,
				raw.rawPayload,
				!!raw.verifiedPlanChangeId,
			),
		};

		return await this.skipOnIdentityConflict(
			project,
			{
				eventType: input.eventType,
				externalEventId: input.externalEventId,
				transactionId: input.invoiceId ?? input.stripeSubscriptionId,
				purchaseKind: "subscription",
				rawPayload: input.rawPayload,
				replayStoreEventId: input.replayStoreEventId,
			},
			() => this.applyStripeSubscription(project, input),
		);
	}

	private async applyStripeSubscription(
		project: ProjectInstanceContext,
		input: RecordStripeSubscriptionProjectionInput,
	): Promise<StripeRecordingResult> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const transactionId = input.invoiceId ?? input.stripeSubscriptionId;

			if (input.subscriptionStatus === "billing_retry") {
				const existing = await findCustomerBySubscription(
					tx,
					projectId,
					"stripe",
					input.stripeSubscriptionId,
				);
				if (existing === null) {
					await recordStripeSkippedEventInTransaction(tx, projectId, {
						eventType: input.eventType,
						externalEventId: input.externalEventId,
						transactionId,
						purchaseKind: "subscription",
						processingError: "Stripe subscription could not be resolved for billing retry event",
						rawPayload: input.rawPayload,
					});
					return skippedStripeRecordingResult();
				}
			}

			const resolved =
				(await resolveStripeCustomer(tx, projectId, {
					billingAccountId: input.billingAccountId,
					stripeCustomerId: input.stripeCustomerId,
				})) ??
				(await findCustomerBySubscription(tx, projectId, "stripe", input.stripeSubscriptionId));

			if (resolved === null) {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId,
					purchaseKind: "subscription",
					processingError: "Stripe customer could not be resolved for subscription event",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult();
			}

			if (input.stripeCustomerId !== null) {
				await bindStripeEventCustomer(tx, projectId, {
					customerId: resolved.id,
					stripeCustomerId: input.stripeCustomerId,
					providerAccountId: input.providerAccountId ?? null,
				});
			}

			const existingSubscription = await getStripeOperationSubscription(
				tx,
				projectId,
				input.stripeSubscriptionId,
			);
			if (input.verifiedRenewalId && !existingSubscription)
				throw new Error("Missing renewal subscription");
			const change =
				existingSubscription || input.verifiedPlanChangeId
					? await changeGate(tx, projectId, resolved.id, input)
					: null;
			if (change === "hold") return skippedStripeRecordingResult();
			if (!change && existingSubscription !== null && isStripeInvoiceEvent(input)) {
				return await recordExistingSubscriptionInvoice(tx, projectId, {
					customerId: resolved.id,
					billingAccountId: resolved.billing_account_id,
					subscription: existingSubscription,
					input,
				});
			}

			// A new subscription needs a mapping that is on sale. An existing one keeps following its
			// recorded product and price after that mapping is retired, so a renewal, a cancellation
			// or a reconciliation still applies instead of being skipped.

			const activation =
				change ??
				(input.verifiedCheckoutId ? await claimActivation(tx, project, resolved.id, input) : null);
			const storeProduct = activation
				? await getRecordedStripeStoreProduct(tx, projectId, {
						storeProductId: activation.store,
						externalProductId: input.externalProductId,
						externalPriceId: input.externalPriceId,
					})
				: ((await getStripeStoreProduct(tx, projectId, {
						externalProductId: input.externalProductId,
						externalPriceId: input.externalPriceId,
					})) ??
					(existingSubscription === null
						? null
						: await getRecordedStripeStoreProduct(tx, projectId, {
								storeProductId: existingSubscription.store_product_id,
								externalProductId: input.externalProductId,
								externalPriceId: input.externalPriceId,
							})));
			if (!storeProduct && activation) throw new Error("Purchased Stripe mapping not found");
			if (storeProduct === null) {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId,
					purchaseKind: "subscription",
					processingError: "Stripe catalog product could not be resolved for subscription event",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult();
			}
			if (storeProduct.product_type !== "subscription") {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId,
					purchaseKind: "subscription",
					processingError: "Stripe catalog product type mismatch for subscription event",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult();
			}

			const storeEvent = await recordStoreEventProcessingResult(tx, projectId, {
				provider: "stripe",
				channel: "web",
				externalEventId: input.externalEventId,
				eventType: input.eventType,
				customerId: resolved.id,
				storeProductId: storeProduct.id,
				transactionId,
				purchaseKind: "subscription",
				processingStatus: "processed",
				processingError: null,
				rawPayload: input.rawPayload,
				raiseIdentityMismatch: true,
				replayStoreEventId: input.replayStoreEventId ?? null,
			});
			if (!storeEvent.applied) {
				return processedStripeRecordingResult(
					resolved.billing_account_id,
					await getEntitlementSnapshot(tx, projectId, resolved.billing_account_id),
				);
			}
			const incomingPeriodEnd = input.currentPeriodEnd ?? input.expiresAt;
			const incomingProviderOrder = input.providerEventCreated ?? 0;
			const incomingState: SubscriptionOrderState = {
				order: incomingProviderOrder,
				status: input.subscriptionStatus,
				periodStart: input.currentPeriodStart ?? input.startsAt,
				periodEnd: incomingPeriodEnd,
			};
			const isStaleSubscriptionEvent =
				existingSubscription !== null &&
				(input.externalEventId !== null
					? isStaleStripeSubscriptionEvent(incomingState, {
							order: existingSubscription.last_provider_event_created,
							status: existingSubscription.status,
							periodStart: existingSubscription.current_period_start,
							periodEnd: existingSubscription.current_period_end,
						})
					: revivesEndedSubscription(incomingState, {
							order: existingSubscription.last_provider_event_created,
							status: existingSubscription.status,
						}));
			if (isStaleSubscriptionEvent) {
				// Invoice facts carry their own event order in billing_invoices, so an invoice that
				// arrives after a newer subscription event is still recorded; only the subscription
				// snapshot keeps the newer state.
				await upsertSubscriptionInvoiceFact(tx, projectId, {
					customerId: resolved.id,
					subscriptionId: existingSubscription.id,
					input,
				});
				const snapshot = await getEntitlementSnapshot(tx, projectId, resolved.billing_account_id);
				const staleTrial =
					input.trialNotice === "ending"
						? await claimStripeTrialEndingNotice(tx, projectId, {
								subscriptionId: existingSubscription.id,
								trialEnd: input.trialEnd ?? null,
							})
						: null;
				await enqueueProjectionSyncJob(tx, {
					customerId: resolved.id,
					idempotencyKey: input.projectionIdempotencyKey,
					reason: input.projectionReason,
					payload: {
						billingAccountId: resolved.billing_account_id,
						reason: input.projectionReason,
						entitlements: snapshot,
						...(staleTrial === null ? {} : { trial: staleTrial }),
						subscription: await readSubscriptionProjection(tx, projectId, existingSubscription.id),
					},
				});
				return processedStripeRecordingResult(resolved.billing_account_id, snapshot);
			}

			// trial_will_end carries the whole subscription, like an update.
			const deferredDowngrade =
				(input.eventType === "customer.subscription.updated" ||
					input.eventType === "customer.subscription.trial_will_end") &&
				input.cancelAtPeriodEnd === true &&
				existingSubscription !== null &&
				storeProduct.credit_amount < existingSubscription.credit_amount;
			const effectiveProduct = deferredDowngrade
				? existingSubscription
				: {
						product_id: storeProduct.product_id,
						store_product_id: storeProduct.id,
						product_key: storeProduct.product_key,
						credit_amount: storeProduct.credit_amount,
						external_product_id: input.externalProductId,
						external_price_id: input.externalPriceId,
					};
			const currentPeriodStart =
				input.currentPeriodStart ??
				existingSubscription?.current_period_start ??
				input.startsAt ??
				input.purchasedAt;
			const currentPeriodEnd =
				input.currentPeriodEnd ??
				input.expiresAt ??
				existingSubscription?.current_period_end ??
				null;
			let lifecycle = stripeSubscriptionLifecycleState(input, existingSubscription);
			if (existingSubscription !== null && input.externalEventId !== null) {
				const payment = await latestSubscriptionInvoice(tx, projectId, existingSubscription.id);
				if (payment !== null && Number(payment.last_event) > incomingProviderOrder) {
					lifecycle = stripeSubscriptionLifecycleState(
						{
							...input,
							eventType: "invoice.payment_state",
							invoiceStatus: payment.status,
							subscriptionStatus: payment.status === "paid" ? "active" : "billing_retry",
							providerStatus: payment.status === "paid" ? "active" : "past_due",
						},
						{
							...existingSubscription,
							status: lifecycle.status,
							provider_status: lifecycle.providerStatus,
							auto_renew: lifecycle.autoRenew,
							cancel_at_period_end: lifecycle.cancelAtPeriodEnd,
							trial_start_at: lifecycle.trialStart,
							trial_end_at: lifecycle.trialEnd,
						},
					);
				}
			}

			const providerEnded = isEndedSubscriptionStatus(lifecycle.status);
			const subscriptionRecordId = await upsertSubscription(tx, projectId, {
				customerId: resolved.id,
				productId: effectiveProduct.product_id,
				storeProductId: effectiveProduct.store_product_id,
				provider: "stripe",
				channel: "web",
				providerAccountId: input.providerAccountId ?? null,
				externalSubscriptionId: input.stripeSubscriptionId,
				externalProductId: effectiveProduct.external_product_id,
				externalPriceId: effectiveProduct.external_price_id,
				status: lifecycle.status,
				startsAt: input.startsAt ?? input.purchasedAt,
				expiresAt: input.expiresAt,
				autoRenew: lifecycle.autoRenew,
				latestTransactionId: transactionId,
				providerStatus: lifecycle.providerStatus,
				currentPeriodStart,
				currentPeriodEnd,
				cancelAtPeriodEnd: lifecycle.cancelAtPeriodEnd,
				providerScheduleId: input.providerScheduleId,
				latestProviderObjectId: input.invoiceId,
				lastProviderEventCreated: input.providerEventCreated ?? 0,
				enforceProviderEventOrder: input.externalEventId !== null,
				// Stripe ends a subscription when it was cancelled, ahead of the period it was paid
				// through. That moment is the expiry, and a reconciliation read, which carries no event
				// order, applies it as the webhook does.
				providerEnded,
				replaceExpiresAt: providerEnded && input.expiresAt !== null,
				rawState: stripNulls({
					stripeCustomerId: input.stripeCustomerId,
					stripeSubscriptionId: input.stripeSubscriptionId,
					cancellationReason: stripeCancellationReason(input.rawPayload),
					invoiceId: input.invoiceId,
					payload: input.rawPayload,
				}),
				updateProduct: true,
				identityError: `Stripe subscription identity mismatch for subscription ${input.stripeSubscriptionId}`,
			});
			const verifiedChange = change
				? await applyChange(tx, projectId, subscriptionRecordId, change.id)
				: undefined;
			if (!change && activation)
				await pinActivation(tx, projectId, subscriptionRecordId, activation.id);
			await materializeSubscriptionAllocations(tx, {
				preservePlanVersion: !!activation && !change,
				verifiedChange,
				projectId,
				customerId: resolved.id,
				storeProductId: effectiveProduct.store_product_id,
				subscriptionId: subscriptionRecordId,
				status: lifecycle.status,
				periodStartAt: currentPeriodStart,
				periodEndAt: currentPeriodEnd,
				// Stripe's snapshot decides the plan version. The change stamp in its metadata says
				// whether it was taken after an applied change reached Stripe; only a snapshot without
				// metadata falls back to its timestamp (none for a live reconciliation read).
				snapshot: {
					previousStoreProductId: existingSubscription?.store_product_id ?? null,
					createdAt:
						input.externalEventId !== null && incomingProviderOrder > 0
							? new Date(incomingProviderOrder * 1000)
							: null,
					...(input.billingChangeId === undefined
						? {}
						: { billingChangeId: input.billingChangeId }),
				},
			});
			const unboundPrices = await syncSubscriptionPriceItems(tx, {
				projectId,
				subscriptionId: subscriptionRecordId,
				periodStartAt: currentPeriodStart,
				items: input.items ?? [],
				pinned: !!activation,
			});
			if (activation && unboundPrices.length) throw new Error("Unresolved checkout prices");
			if (unboundPrices.length > 0 && storeEvent.storeEventId !== null) {
				await recordUnboundSubscriptionPrices(tx, projectId, {
					storeEventId: storeEvent.storeEventId,
					subscriptionId: subscriptionRecordId,
					prices: unboundPrices,
				});
			}
			await executeRows(
				tx,
				drizzleSql`
					UPDATE subscriptions
					SET
						trial_start_at = ${lifecycle.trialStart?.toISOString() ?? null},
						trial_end_at = ${lifecycle.trialEnd?.toISOString() ?? null},
						trial_ending_notified_at = CASE
							WHEN trial_end_at IS NOT DISTINCT FROM ${lifecycle.trialEnd?.toISOString() ?? null}::timestamptz
								THEN trial_ending_notified_at
						END,
						billing_anchor_at = COALESCE(billing_anchor_at, ${currentPeriodStart.toISOString()}),
						updated_at = now()
					WHERE project_id = ${projectId} AND id = ${subscriptionRecordId}
				`,
			);
			await upsertSubscriptionInvoiceFact(tx, projectId, {
				customerId: resolved.id,
				subscriptionId: subscriptionRecordId,
				input,
			});

			const snapshot = await recomputeCustomerEntitlements(
				tx,
				projectId,
				resolved.billing_account_id,
			);
			const trial =
				input.trialNotice === "ending"
					? await claimStripeTrialEndingNotice(tx, projectId, {
							subscriptionId: subscriptionRecordId,
							trialEnd: lifecycle.trialEnd,
						})
					: null;
			await enqueueProjectionSyncJob(tx, {
				customerId: resolved.id,
				idempotencyKey: input.projectionIdempotencyKey,
				reason: input.projectionReason,
				payload: {
					billingAccountId: resolved.billing_account_id,
					reason: input.projectionReason,
					entitlements: snapshot,
					...(trial === null ? {} : { trial }),
					subscription: await readSubscriptionProjection(tx, projectId, subscriptionRecordId),
				},
			});
			// Commit the receipt and the projected renewal flag together. A late poll must
			// never overwrite a subsequent customer decision or complete a stale observation.
			if (
				input.verifiedRenewalId &&
				!(await executeOne(
					tx,
					drizzleSql`
						UPDATE renewal_changes r SET status='applied',reason=NULL,updated_at=now()
						FROM subscriptions s
						WHERE r.project_id=${projectId} AND r.id=${input.verifiedRenewalId} AND r.customer_id=${resolved.id}
						 AND s.project_id=r.project_id AND s.id=r.subscription_id AND s.customer_id=r.customer_id
						 AND s.id=${subscriptionRecordId} AND r.status IN ('processing','requires_review')
						 AND s.cancel_at_period_end=((r.terms->'visible'->>'action')='cancel')
						 AND s.current_period_end=(r.terms->>'periodEnd')::timestamptz
						 AND s.status='active' RETURNING r.id
					`,
				))
			)
				throw new Error("Renewal no longer matches");
			return processedStripeRecordingResult(resolved.billing_account_id, snapshot);
		});
	}

	async recordStripeCreditReversalAndEnqueueProjection(
		project: ProjectInstanceContext,
		input: RecordStripeCreditReversalProjectionInput,
	): Promise<StripeRecordingResult> {
		return await this.skipOnIdentityConflict(
			project,
			{
				eventType: input.eventType,
				externalEventId: input.externalEventId,
				transactionId: input.reversalId,
				purchaseKind: null,
				rawPayload: input.rawPayload,
				replayStoreEventId: input.replayStoreEventId,
			},
			() => this.applyStripeCreditReversal(project, input),
		);
	}

	private async applyStripeCreditReversal(
		project: ProjectInstanceContext,
		input: RecordStripeCreditReversalProjectionInput,
	): Promise<StripeRecordingResult> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const target = await findStripeCreditReversalTarget(tx, projectId, input.paymentIntentId);
			if (target === null) {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId: input.reversalId,
					purchaseKind: null,
					processingError: "Stripe one-time purchase reversal target could not be resolved",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult("stripe_reversal_payment_unmatched");
			}
			const originalPriceAmount = parseStripeAmountForComparison(target.price_amount);
			if (originalPriceAmount === null || originalPriceAmount <= 0n) {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId: input.reversalId,
					purchaseKind: target.purchase_kind,
					processingError: "Stripe original purchase amount is invalid for credit reversal",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult();
			}
			const reversalAmount = parseStripeAmountForComparison(input.reversalAmount);
			if (reversalAmount === null) {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId: input.reversalId,
					purchaseKind: target.purchase_kind,
					processingError: "Stripe credit reversal amount is invalid for credit reversal",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult();
			}
			const previousReversedAmount = parseStripeAmountForComparison(target.reversed_amount ?? 0);
			const previousReversedCreditAmount = parseNullableNonnegativeInteger(
				target.reversed_credit_amount,
				"Stripe prior reversed credit amount is invalid for credit reversal",
			);
			if (previousReversedAmount === null || previousReversedCreditAmount === null) {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId: input.reversalId,
					purchaseKind: target.purchase_kind,
					processingError: "Stripe prior reversal amount is invalid for credit reversal",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult();
			}
			if (
				reversalAmount > originalPriceAmount ||
				(target.currency ?? "").toLowerCase() !== input.reversalCurrency.toLowerCase()
			) {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId: input.reversalId,
					purchaseKind: target.purchase_kind,
					processingError:
						"Stripe credit reversal amount or currency does not match original purchase",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult();
			}
			const nextReversedAmount = minBigInt(
				originalPriceAmount,
				previousReversedAmount + reversalAmount,
			);
			const nextReversedCreditAmount = proratedReversedCreditAmount(
				target.credit_amount,
				originalPriceAmount,
				nextReversedAmount,
			);
			const reversalCreditAmount = Math.max(
				0,
				nextReversedCreditAmount - previousReversedCreditAmount,
			);
			const fullyReversed = nextReversedAmount >= originalPriceAmount;
			const duplicateReversal = await findProcessedStripeReversal(tx, projectId, input);

			const storeEvent = await recordStoreEventProcessingResult(tx, projectId, {
				provider: "stripe",
				channel: "web",
				externalEventId: input.externalEventId,
				eventType: input.eventType,
				customerId: target.customer_id,
				storeProductId: target.store_product_id,
				transactionId: input.reversalId,
				purchaseKind: target.purchase_kind,
				processingStatus: "processed",
				processingError: null,
				rawPayload: input.rawPayload,
				raiseIdentityMismatch: true,
				replayStoreEventId: input.replayStoreEventId ?? null,
			});
			if (!storeEvent.applied || duplicateReversal !== null) {
				return processedStripeRecordingResult(
					target.billing_account_id,
					await getEntitlementSnapshot(tx, projectId, target.billing_account_id),
				);
			}
			const purchaseStatus: PurchaseStatus =
				input.reversalReason === "refund" ? "refunded" : "voided";
			await executeRows(
				tx,
				drizzleSql`
				UPDATE purchases pu
				SET
					status = CASE WHEN ${fullyReversed} THEN ${purchaseStatus} ELSE pu.status END,
					invalidated_at = CASE WHEN ${fullyReversed} THEN ${input.reversedAt.toISOString()} ELSE pu.invalidated_at END,
					invalidation_reason = CASE WHEN ${fullyReversed} THEN ${input.reversalReason} ELSE pu.invalidation_reason END,
					reversed_amount = ${nextReversedAmount.toString()}::bigint,
					reversed_credit_amount = ${nextReversedCreditAmount},
					raw_payload = jsonb_set(
						jsonb_set(pu.raw_payload, '{stripeReversal}', ${jsonb(input.rawPayload)}, true),
						'{stripeReversalState}',
						${jsonb({
							reversedAmount: nextReversedAmount.toString(),
							reversedCreditAmount: nextReversedCreditAmount,
						})},
						true
					),
					updated_at = now()
				WHERE pu.id = ${target.purchase_id}
			`,
			);
			if (fullyReversed) {
				await reversePromotionRedemptionsForPurchaseInTx(tx, projectId, target.purchase_id);
				// A gift's unredeemed codes go with the payment; a redeemed one keeps its running grant.
				await deactivateGiftCodesForPurchaseInTx(tx, {
					projectId,
					purchaseId: target.purchase_id,
					reason: input.reversalReason,
					reversedAt: input.reversedAt,
					actor: "provider:stripe",
				});
			}
			// A gift carries no credits, so there is no allocation to scale back.
			if (target.purchase_kind === "consumable" && target.credit_amount > 0) {
				await setPurchaseAllocationReversal(tx, {
					projectId,
					purchaseId: target.purchase_id,
					reversedCreditAmount: nextReversedCreditAmount,
					totalCreditAmount: target.credit_amount,
					reversedAt: input.reversedAt,
				});
			}

			const snapshot = await recomputeCustomerEntitlements(
				tx,
				projectId,
				target.billing_account_id,
			);
			await enqueueProjectionSyncJob(tx, {
				customerId: target.customer_id,
				idempotencyKey: input.projectionIdempotencyKey,
				reason: "provider_webhook",
				payload: {
					billingAccountId: target.billing_account_id,
					reason: "provider_webhook",
					entitlements: snapshot,
					reversal: {
						provider: "stripe",
						channel: "web",
						reason: input.reversalReason,
						transactionId: input.reversalId,
						originalTransactionId: input.paymentIntentId,
						productKey: target.product_key,
						creditAmount: reversalCreditAmount,
						totalCreditAmount: target.credit_amount,
						quantity: 1,
						reversedAt: input.reversedAt.toISOString(),
					},
				},
			});
			return processedStripeRecordingResult(target.billing_account_id, snapshot);
		});
	}

	/**
	 * Records a refund or dispute of a payment that settled a subscription invoice. Stripe keeps the
	 * subscription running after money goes back, so the subscription is untouched: the event is
	 * recorded against it and the receiver gets a reversal fact with the subscription's state. A
	 * refund also takes back the refunded share of the credits that payment funded; a dispute
	 * reverses nothing, because a won dispute has no event that would restore it.
	 */
	async recordStripeInvoiceReversalAndEnqueueProjection(
		project: ProjectInstanceContext,
		input: RecordStripeInvoiceReversalProjectionInput,
	): Promise<StripeRecordingResult> {
		return await this.skipOnIdentityConflict(
			project,
			{
				eventType: input.eventType,
				externalEventId: input.externalEventId,
				transactionId: input.reversalId,
				purchaseKind: null,
				rawPayload: input.rawPayload,
				replayStoreEventId: input.replayStoreEventId,
			},
			() => this.applyStripeInvoiceReversal(project, input),
		);
	}

	private async applyStripeInvoiceReversal(
		project: ProjectInstanceContext,
		input: RecordStripeInvoiceReversalProjectionInput,
	): Promise<StripeRecordingResult> {
		return await this.transaction(async (tx) => {
			const projectId = project.projectInstanceId;
			const target = await executeOne<InvoiceReversalTarget>(
				tx,
				drizzleSql`
					SELECT
						invoices.id AS invoice_id,
						invoices.customer_id,
						c.billing_account_id,
						s.id AS subscription_id,
						s.store_product_id,
						p.key AS product_key,
						invoices.currency,
						invoices.provider_created_at,
						invoices.raw_payload
					FROM billing_invoices invoices
					JOIN customers c ON c.id = invoices.customer_id AND c.project_id = invoices.project_id
					JOIN subscriptions s ON s.id = invoices.subscription_id AND s.project_id = invoices.project_id
					JOIN products p ON p.id = s.product_id AND p.project_id = s.project_id
					WHERE invoices.project_id = ${projectId}
						AND invoices.external_invoice_id = ${input.invoiceId}
						AND s.provider = 'stripe'
					LIMIT 1
				`,
			);
			if (target === null) {
				await recordStripeSkippedEventInTransaction(tx, projectId, {
					eventType: input.eventType,
					externalEventId: input.externalEventId,
					transactionId: input.reversalId,
					purchaseKind: null,
					processingError:
						"Stripe invoice of the reversed payment is not recorded for a subscription",
					rawPayload: input.rawPayload,
					replayStoreEventId: input.replayStoreEventId,
				});
				return skippedStripeRecordingResult("stripe_reversal_invoice_unmatched");
			}
			await lockCustomerRow(tx, projectId, target.customer_id);
			const duplicateReversal = await findProcessedStripeReversal(tx, projectId, input);
			const storeEvent = await recordStoreEventProcessingResult(tx, projectId, {
				provider: "stripe",
				channel: "web",
				externalEventId: input.externalEventId,
				eventType: input.eventType,
				customerId: target.customer_id,
				storeProductId: target.store_product_id,
				transactionId: input.reversalId,
				purchaseKind: "subscription",
				processingStatus: "processed",
				processingError: null,
				rawPayload: input.rawPayload,
				raiseIdentityMismatch: true,
				replayStoreEventId: input.replayStoreEventId ?? null,
			});
			let snapshot = await getEntitlementSnapshot(tx, projectId, target.billing_account_id);
			if (!storeEvent.applied || duplicateReversal !== null) {
				return processedStripeRecordingResult(target.billing_account_id, snapshot);
			}
			if (input.reversalReason === "refund") {
				const changed = await applyInvoiceRefund(tx, projectId, target, input);
				if (changed) {
					snapshot = await recomputeCustomerEntitlements(tx, projectId, target.billing_account_id);
					await enqueueUsageProjection(tx, { projectId, customerId: target.customer_id });
				}
			}
			await enqueueProjectionSyncJob(tx, {
				customerId: target.customer_id,
				idempotencyKey: input.projectionIdempotencyKey,
				reason: "provider_webhook",
				payload: {
					billingAccountId: target.billing_account_id,
					reason: "provider_webhook",
					entitlements: snapshot,
					reversal: {
						provider: "stripe",
						channel: "web",
						reason: input.reversalReason,
						transactionId: input.reversalId,
						originalTransactionId: input.paymentIntentId,
						productKey: target.product_key,
						creditAmount: 0,
						reversedAt: input.reversedAt.toISOString(),
					},
					subscription: await readSubscriptionProjection(tx, projectId, target.subscription_id),
				},
			});
			return processedStripeRecordingResult(target.billing_account_id, snapshot);
		});
	}

	async recordStripeSkippedEvent(
		project: ProjectInstanceContext,
		input: RecordStripeSkippedEventInput,
	): Promise<StripeRecordingResult> {
		return await this.transaction(async (tx) => {
			await recordStripeSkippedEventInTransaction(tx, project.projectInstanceId, input);
			return skippedStripeRecordingResult();
		});
	}

	/**
	 * Runs one event's recording; when a stored identity contradicts the event, the recording's
	 * transaction has already rolled back, so nothing the event carried is applied, and the event is
	 * kept as a skipped store event in a transaction of its own. The provider is then answered and
	 * stops redelivering it, and the replay worker applies it once an operator has fixed the stored
	 * identity. An event id that was already recorded with another identity keeps its original row:
	 * the skip writes over a pending, skipped or failed row only, never over a processed one.
	 *
	 * A live provider read has no event id and is never redelivered, so its conflict stays an error:
	 * the reconciliation worker retries it with backoff and reports it instead of marking it done.
	 */
	private async skipOnIdentityConflict(
		project: ProjectInstanceContext,
		event: Omit<RecordStripeSkippedEventInput, "processingError">,
		record: () => Promise<StripeRecordingResult>,
	): Promise<StripeRecordingResult> {
		try {
			return await record();
		} catch (error) {
			if (!(error instanceof IdentityConflictError) || event.externalEventId === null) throw error;
			const reason = stripeIdentityConflictReason(error);
			await this.transaction(async (tx) => {
				await recordStripeSkippedEventInTransaction(tx, project.projectInstanceId, {
					...event,
					processingError: `${reason}: ${error.message}`,
				});
			});
			return skippedStripeRecordingResult(reason);
		}
	}
}

interface InvoiceReversalTarget {
	invoice_id: string;
	customer_id: string;
	billing_account_id: string;
	subscription_id: string;
	store_product_id: string;
	product_key: string;
	currency: string;
	provider_created_at: Date | string;
	raw_payload: unknown;
}

/**
 * Adds a refund to the invoice's cumulative reversed amount and takes back the refunded share of
 * the credits the payment funded. The payment funded the allocations of the service period its
 * advance-billed lines cover: lines of earlier, finished periods (usage billed in arrears) and
 * proration lines name periods other invoices paid for. A refund that cannot be attributed exactly
 * (another currency, an unreadable amount, a payload that no longer names the period) is recorded
 * as a fact and changes no balance. Returns whether any balance changed.
 */
async function applyInvoiceRefund(
	executor: QueryExecutor,
	projectId: string,
	target: InvoiceReversalTarget,
	input: RecordStripeInvoiceReversalProjectionInput,
): Promise<boolean> {
	const refunded = parseStripeAmountForComparison(input.reversalAmount);
	if (refunded === null || refunded <= 0n) return false;
	if (target.currency.toLowerCase() !== input.reversalCurrency.toLowerCase()) return false;
	// The invoice was read before the customer lock, so a refund processed in between would leave a
	// remembered total stale: add in the statement and read the totals it leaves.
	const totals = await executeOne<{ amount_paid: string; reversed_amount: string }>(
		executor,
		drizzleSql`
			UPDATE billing_invoices
			SET reversed_amount = LEAST(amount_paid, reversed_amount + ${refunded.toString()}::bigint),
				updated_at = now()
			WHERE project_id = ${projectId} AND id = ${target.invoice_id} AND amount_paid > 0
			RETURNING amount_paid::text AS amount_paid, reversed_amount::text AS reversed_amount
		`,
	);
	if (totals === null) return false;
	const paid = parseStripeAmountForComparison(totals.amount_paid);
	const reversed = parseStripeAmountForComparison(totals.reversed_amount);
	if (paid === null || reversed === null) return false;
	const period = advanceServicePeriod(target.provider_created_at, target.raw_payload);
	if (period === null) return false;
	const changed = await reverseSubscriptionPeriodAllocations(executor, {
		projectId,
		subscriptionId: target.subscription_id,
		periodStartAt: period.start,
		periodEndAt: period.end,
		reversedAmount: reversed,
		paidAmount: paid,
		reversedAt: input.reversedAt,
	});
	return changed > 0;
}

/** Refund events repeat for one refund; only the first one processed applies it. */
async function findProcessedStripeReversal(
	executor: QueryExecutor,
	projectId: string,
	input: Pick<
		RecordStripeCreditReversalProjectionInput,
		"reversalId" | "reversalReason" | "externalEventId"
	>,
): Promise<{ id: string } | null> {
	return await executeOne<{ id: string }>(
		executor,
		drizzleSql`
			SELECT events.id
			FROM store_events events
			WHERE events.project_id = ${projectId}
				AND events.provider = 'stripe'
				AND events.transaction_id = ${input.reversalId}
				AND events.processing_status = 'processed'
				AND events.external_event_id IS DISTINCT FROM ${input.externalEventId}
				AND (
					(${input.reversalReason} = 'refund' AND events.event_type IN ('refund.created', 'refund.updated'))
					OR (${input.reversalReason} = 'dispute' AND events.event_type = 'charge.dispute.created')
				)
			LIMIT 1
		`,
	);
}

interface CheckoutRequestRow {
	store_product_id: string | null;
	plan_version_id: string | null;
	request_hash: string;
	status: "creating" | "created";
	external_session_id: string | null;
	session_url: string | null;
}

interface StripeOperationSubscriptionRow {
	id: string;
	customer_id: string;
	product_id: string;
	store_product_id: string;
	product_key: string;
	credit_amount: number;
	external_product_id: string;
	external_price_id: string | null;
	status: SubscriptionStatus;
	provider_status: string | null;
	auto_renew: boolean;
	cancel_at_period_end: boolean;
	trial_start_at: Date | null;
	trial_end_at: Date | null;
	current_period_start: Date | null;
	current_period_end: Date | null;
	last_provider_event_created: number;
}

interface StripeSubscriptionLifecycleState {
	status: SubscriptionStatus;
	providerStatus: string;
	autoRenew: boolean;
	cancelAtPeriodEnd: boolean;
	trialStart: Date | null;
	trialEnd: Date | null;
}

/** The statuses an invoice's payment outcome may move a subscription between. */
const invoiceAdjustableStatuses = new Set<SubscriptionStatus>([
	"active",
	"grace_period",
	"billing_retry",
]);

/** The statuses a paid invoice recovers to active; a paid invoice changes nothing else. */
const invoiceRecoverableStatuses = new Set<SubscriptionStatus>(["grace_period", "billing_retry"]);

function isStripeInvoiceEvent(input: {
	eventType: string;
	invoiceStatus?: string | null;
}): boolean {
	return typeof input.invoiceStatus === "string" || input.eventType.startsWith("invoice.");
}

/**
 * Whether a subscription event is older than the state Quotum recorded. Events order by the second
 * Stripe created them. Within one second their order is unknown, and two rules settle it:
 *
 * - A live state never revives an ending, so the delayed update of a cancellation's second changes
 *   nothing.
 * - An ending applies although it ends ahead of the period that was paid through, as an immediate
 *   cancellation does, when it describes the period recorded. A copy of an earlier period, which
 *   starts before the recorded one, is stale whatever its status.
 *
 * Otherwise the later period end wins, so a delayed copy of an earlier period does not move the
 * subscription back.
 */
function isStaleStripeSubscriptionEvent(
	incoming: SubscriptionOrderState,
	recorded: SubscriptionOrderState,
): boolean {
	if (incoming.order !== recorded.order) {
		return incoming.order < recorded.order;
	}
	const incomingEnded = isEndedSubscriptionStatus(incoming.status);
	const recordedEnded = isEndedSubscriptionStatus(recorded.status);
	if (recordedEnded && !incomingEnded) {
		return true;
	}
	const endsEarlier =
		incoming.periodEnd !== null &&
		recorded.periodEnd !== null &&
		incoming.periodEnd < recorded.periodEnd;
	if (!endsEarlier) {
		return false;
	}
	const endsRecordedPeriod =
		incomingEnded &&
		!recordedEnded &&
		incoming.periodStart !== null &&
		recorded.periodStart !== null &&
		incoming.periodStart >= recorded.periodStart;
	return !endsRecordedPeriod;
}

/**
 * Whether a live read of the subscription would move an ended subscription back. A read counts as
 * an update from the moment it began, so one that began before the state Quotum recorded describes
 * the subscription as it was, however far its period end reads.
 */
function revivesEndedSubscription(
	read: Pick<SubscriptionOrderState, "order" | "status">,
	recorded: Pick<SubscriptionOrderState, "order" | "status">,
): boolean {
	return (
		read.order < recorded.order &&
		isEndedSubscriptionStatus(recorded.status) &&
		!isEndedSubscriptionStatus(read.status)
	);
}

interface SubscriptionOrderState {
	/** The second Stripe created the event, or the live read began less a minute. */
	order: number;
	status: SubscriptionStatus;
	periodStart: Date | null;
	periodEnd: Date | null;
}

/**
 * Invoice events describe a payment, not the subscription's lifecycle. A Stripe invoice carries no
 * cancellation, renewal or trial facts and the normalizer derives its status from the payment
 * alone, so an existing subscription keeps those fields. Its status moves only where a payment
 * outcome is the fact: a failed invoice puts a live subscription into billing retry and a paid
 * invoice recovers a retrying one to active. A paid invoice on an already active subscription
 * changes nothing (a paid trial invoice does not end the trial), and cancelled, expired, refunded
 * and revoked subscriptions stay as they are; only subscription events and provider reads move
 * them.
 */
function stripeSubscriptionLifecycleState(
	input: {
		eventType: string;
		subscriptionStatus: SubscriptionStatus;
		providerStatus?: string;
		autoRenew: boolean | null;
		cancelAtPeriodEnd?: boolean;
		trialStart?: Date | null;
		trialEnd?: Date | null;
		invoiceStatus?: string | null;
	},
	existing: StripeOperationSubscriptionRow | null,
): StripeSubscriptionLifecycleState {
	const fromEvent: StripeSubscriptionLifecycleState = {
		status: input.subscriptionStatus,
		providerStatus: input.providerStatus ?? input.subscriptionStatus,
		autoRenew: input.autoRenew ?? false,
		cancelAtPeriodEnd: input.cancelAtPeriodEnd ?? false,
		trialStart: input.trialStart ?? null,
		trialEnd: input.trialEnd ?? null,
	};
	if (existing === null || !isStripeInvoiceEvent(input)) {
		return fromEvent;
	}
	const paymentFailed = fromEvent.status === "billing_retry";
	const paymentMovesStatus =
		invoiceAdjustableStatuses.has(existing.status) &&
		(paymentFailed || invoiceRecoverableStatuses.has(existing.status));
	return {
		status: paymentMovesStatus ? fromEvent.status : existing.status,
		providerStatus: paymentMovesStatus
			? fromEvent.providerStatus
			: (existing.provider_status ?? existing.status),
		autoRenew: existing.auto_renew,
		cancelAtPeriodEnd: existing.cancel_at_period_end,
		trialStart: existing.trial_start_at,
		trialEnd: existing.trial_end_at,
	};
}

async function latestSubscriptionInvoice(
	executor: QueryExecutor,
	projectId: string,
	subscriptionId: string,
): Promise<{ status: string; last_event: number | string } | null> {
	return await executeOne(
		executor,
		drizzleSql`
		SELECT status, last_provider_event_created AS last_event
		FROM billing_invoices
		WHERE project_id = ${projectId} AND subscription_id = ${subscriptionId}
		ORDER BY last_provider_event_created DESC, id DESC
		LIMIT 1
	`,
	);
}

/** Invoice prices describe a past purchase, never the current subscription's commercial state. */
async function recordExistingSubscriptionInvoice(
	executor: QueryExecutor,
	projectId: string,
	fact: {
		customerId: string;
		billingAccountId: string;
		subscription: StripeOperationSubscriptionRow;
		input: RecordStripeSubscriptionProjectionInput;
	},
): Promise<StripeRecordingResult> {
	const { subscription, input } = fact;
	if (subscription.customer_id !== fact.customerId) {
		throw new IdentityConflictError(
			"subscription_identity_conflict",
			`Stripe subscription identity mismatch for subscription ${input.stripeSubscriptionId}`,
		);
	}
	const recorded = await recordStoreEventProcessingResult(executor, projectId, {
		provider: "stripe",
		channel: "web",
		externalEventId: input.externalEventId,
		eventType: input.eventType,
		customerId: fact.customerId,
		storeProductId: subscription.store_product_id,
		transactionId: input.invoiceId ?? input.stripeSubscriptionId,
		purchaseKind: "subscription",
		processingStatus: "processed",
		processingError: null,
		rawPayload: input.rawPayload,
		raiseIdentityMismatch: true,
		replayStoreEventId: input.replayStoreEventId ?? null,
	});
	if (!recorded.applied) {
		return processedStripeRecordingResult(
			fact.billingAccountId,
			await getEntitlementSnapshot(executor, projectId, fact.billingAccountId),
		);
	}
	// The customer/subscription lock serializes invoice and subscription writes. Invoice ordering
	// belongs to invoice facts: advancing the subscription watermark here would discard a genuine
	// subscription update created before this payment but delivered afterwards.
	const previous = await latestSubscriptionInvoice(executor, projectId, subscription.id);
	await upsertSubscriptionInvoiceFact(executor, projectId, {
		customerId: fact.customerId,
		subscriptionId: subscription.id,
		input,
	});
	const eventOrder = input.providerEventCreated ?? 0;
	if (
		eventOrder >=
		Math.max(subscription.last_provider_event_created, Number(previous?.last_event ?? 0))
	) {
		const lifecycle = stripeSubscriptionLifecycleState(input, subscription);
		await trackSubscriptionChange(
			executor,
			projectId,
			{ subscriptionId: subscription.id },
			async () => {
				await executeRows(
					executor,
					drizzleSql`
				UPDATE subscriptions
				SET status = ${lifecycle.status}, provider_status = ${lifecycle.providerStatus}, updated_at = now()
				WHERE project_id = ${projectId} AND id = ${subscription.id}
			`,
				);
			},
		);
	}
	const snapshot = await recomputeCustomerEntitlements(executor, projectId, fact.billingAccountId);
	await enqueueProjectionSyncJob(executor, {
		customerId: fact.customerId,
		idempotencyKey: input.projectionIdempotencyKey,
		reason: input.projectionReason,
		payload: {
			billingAccountId: fact.billingAccountId,
			reason: input.projectionReason,
			entitlements: snapshot,
			subscription: await readSubscriptionProjection(executor, projectId, subscription.id),
		},
	});
	return processedStripeRecordingResult(fact.billingAccountId, snapshot);
}

/**
 * Notes on the store event which Stripe prices the subscription's plan version does not bind. The
 * event stays processed: the subscription's status and period are recorded and it keeps its plan
 * version, and the note tells operators which price to bind.
 */
async function recordUnboundSubscriptionPrices(
	executor: QueryExecutor,
	projectId: string,
	input: { storeEventId: string; subscriptionId: string; prices: string[] },
): Promise<void> {
	await executeRows(
		executor,
		drizzleSql`
			UPDATE store_events event
			SET processing_error = concat(
					'Stripe prices ', ${input.prices.join(", ")}::text,
					' have no published binding on the subscription''s plan version; it keeps plan ',
					plan.key, ' version ', version.version
				),
				updated_at = now()
			FROM subscriptions subscription
			JOIN plan_versions version
				ON version.project_id = subscription.project_id
				AND version.id = subscription.plan_version_id
			JOIN plans plan ON plan.project_id = version.project_id AND plan.id = version.plan_id
			WHERE event.project_id = ${projectId}
				AND event.id = ${input.storeEventId}
				AND subscription.project_id = ${projectId}
				AND subscription.id = ${input.subscriptionId}
		`,
	);
}

async function getStripeOperationSubscription(
	executor: QueryExecutor,
	projectId: string,
	externalSubscriptionId: string,
): Promise<StripeOperationSubscriptionRow | null> {
	const row = await executeOne<{
		id: string;
		customer_id: string;
		product_id: string;
		store_product_id: string;
		product_key: string;
		credit_amount: number;
		external_product_id: string;
		external_price_id: string | null;
		status: SubscriptionStatus;
		provider_status: string | null;
		auto_renew: boolean;
		cancel_at_period_end: boolean;
		trial_start_at: Date | string | null;
		trial_end_at: Date | string | null;
		current_period_start: Date | string | null;
		current_period_end: Date | string | null;
		last_provider_event_created: number | string;
	}>(
		executor,
		drizzleSql`
			SELECT
				s.id,
				s.customer_id,
				s.product_id,
				s.store_product_id,
				p.key AS product_key,
				p.credit_amount,
				s.external_product_id,
				s.external_price_id,
				s.status,
				s.provider_status,
				s.auto_renew,
				s.cancel_at_period_end,
				s.trial_start_at,
				s.trial_end_at,
				s.current_period_start,
				s.current_period_end,
				s.last_provider_event_created
			FROM subscriptions s
			JOIN products p ON p.project_id = s.project_id AND p.id = s.product_id
			WHERE s.project_id = ${projectId}
				AND s.provider = 'stripe'
				AND s.external_subscription_id = ${externalSubscriptionId}
			FOR UPDATE
		`,
	);
	if (row === null) {
		return null;
	}
	return {
		...row,
		trial_start_at: dateOrNull(row.trial_start_at),
		trial_end_at: dateOrNull(row.trial_end_at),
		current_period_start: dateOrNull(row.current_period_start),
		current_period_end: dateOrNull(row.current_period_end),
		last_provider_event_created: Number(row.last_provider_event_created),
	};
}

async function upsertOneTimeStripeInvoice(
	executor: QueryExecutor,
	input: {
		projectId: string;
		customerId: string;
		checkoutSessionId?: string | null;
		amountPaidCents?: number | null;
		currency?: string | null;
		purchasedAt: Date;
		rawPayload: Record<string, unknown>;
	},
): Promise<void> {
	const checkoutSessionId = input.checkoutSessionId?.trim() ?? "";
	const currency = input.currency?.trim() ?? "";
	if (
		checkoutSessionId.length === 0 ||
		currency.length === 0 ||
		input.amountPaidCents === undefined ||
		input.amountPaidCents === null
	) {
		return;
	}

	await upsertStripeInvoice(executor, {
		projectId: input.projectId,
		customerId: input.customerId,
		subscriptionId: null,
		externalInvoiceId: checkoutSessionId,
		externalSubscriptionId: null,
		status: "paid",
		amountPaid: input.amountPaidCents,
		currency,
		paidAt: input.purchasedAt,
		providerCreatedAt: input.purchasedAt,
		lastProviderEventCreated: 0,
		rawPayload: input.rawPayload,
	});
}

/**
 * Records the invoice carried by a subscription event, if any. The invoice row keeps its own
 * provider event order, so callers may persist it whether or not they apply the subscription
 * snapshot from the same event.
 */
async function upsertSubscriptionInvoiceFact(
	executor: QueryExecutor,
	projectId: string,
	fact: {
		customerId: string;
		subscriptionId: string;
		input: RecordStripeSubscriptionProjectionInput;
	},
): Promise<void> {
	const { input } = fact;
	if (
		input.invoiceId === null ||
		input.invoiceStatus === null ||
		input.invoiceStatus === undefined
	) {
		return;
	}
	const invoiceId = await upsertStripeInvoice(executor, {
		projectId,
		customerId: fact.customerId,
		subscriptionId: fact.subscriptionId,
		externalInvoiceId: input.invoiceId,
		externalSubscriptionId: input.stripeSubscriptionId,
		status: input.invoiceStatus,
		amountPaid: input.invoiceAmountPaid ?? 0,
		currency: input.invoiceCurrency ?? "usd",
		paidAt: input.invoicePaidAt ?? null,
		providerCreatedAt: input.invoiceCreatedAt ?? input.purchasedAt,
		lastProviderEventCreated: input.providerEventCreated ?? 0,
		rawPayload: input.rawPayload,
	});
	// The notification is the event: a late one still reports a payment that happened, so it is
	// recorded even when the row keeps a newer state.
	if (input.eventType === "invoice.paid" || input.eventType === "invoice.payment_failed") {
		await recordInvoiceEvent(executor, projectId, {
			type: input.eventType,
			sourceKey: `${input.eventType}:${input.externalEventId ?? `${input.invoiceId}:${input.invoiceStatus}`}`,
			customerId: fact.customerId,
			occurredAt:
				input.providerEventCreated === undefined || input.providerEventCreated === 0
					? input.purchasedAt
					: new Date(input.providerEventCreated * 1000),
			invoice: {
				id: invoiceId,
				externalInvoiceId: input.invoiceId,
				provider: "stripe",
				status: input.invoiceStatus,
				amountPaidMinor: input.invoiceAmountPaid ?? 0,
				currency: (input.invoiceCurrency ?? "usd").toLowerCase(),
				paidAt: eventTimestamp(input.invoicePaidAt),
				subscriptionId: fact.subscriptionId,
				externalSubscriptionId: input.stripeSubscriptionId,
			},
		});
	}
}

async function upsertStripeInvoice(
	executor: QueryExecutor,
	input: {
		projectId: string;
		customerId: string;
		subscriptionId: string | null;
		externalInvoiceId: string;
		externalSubscriptionId: string | null;
		status: string;
		amountPaid: number;
		currency: string;
		paidAt: Date | null;
		providerCreatedAt: Date;
		lastProviderEventCreated: number;
		rawPayload: Record<string, unknown>;
	},
): Promise<string> {
	const row = await executeOne<{ id: string }>(
		executor,
		drizzleSql`
			INSERT INTO billing_invoices (
				project_id,
				customer_id,
				subscription_id,
				external_invoice_id,
				external_subscription_id,
				status,
				amount_paid,
				currency,
				paid_at,
				provider_created_at,
				last_provider_event_created,
				raw_payload
			)
			VALUES (
				${input.projectId},
				${input.customerId},
				${input.subscriptionId},
				${input.externalInvoiceId},
				${input.externalSubscriptionId},
				${input.status},
				${input.amountPaid},
				${input.currency.toLowerCase()},
				${input.paidAt?.toISOString() ?? null},
				${input.providerCreatedAt.toISOString()},
				${input.lastProviderEventCreated},
				${jsonb(input.rawPayload)}
			)
			ON CONFLICT (project_id, external_invoice_id) DO UPDATE SET
				subscription_id = EXCLUDED.subscription_id,
				status = EXCLUDED.status,
				amount_paid = EXCLUDED.amount_paid,
				currency = EXCLUDED.currency,
				paid_at = EXCLUDED.paid_at,
				provider_created_at = EXCLUDED.provider_created_at,
				last_provider_event_created = EXCLUDED.last_provider_event_created,
				raw_payload = EXCLUDED.raw_payload,
				updated_at = now()
			WHERE billing_invoices.customer_id = EXCLUDED.customer_id
				AND billing_invoices.external_subscription_id IS NOT DISTINCT FROM EXCLUDED.external_subscription_id
				AND billing_invoices.last_provider_event_created <= EXCLUDED.last_provider_event_created
				AND (billing_invoices.ar = '{}'::jsonb OR (
					coalesce((billing_invoices.ar->>'observed')::bigint, 0) < EXCLUDED.last_provider_event_created * 1000
					AND (billing_invoices.status NOT IN ('paid','void') OR billing_invoices.status=EXCLUDED.status)
				))
			RETURNING id
		`,
	);
	if (row !== null) return row.id;
	// A stale event left the row as it was; the id is still the one row the key names.
	const existing = await executeOne<{ id: string }>(
		executor,
		drizzleSql`
			SELECT id FROM billing_invoices
			WHERE project_id = ${input.projectId} AND external_invoice_id = ${input.externalInvoiceId}
		`,
	);
	if (existing === null) throw new Error(`invoice ${input.externalInvoiceId} was not recorded`);
	return existing.id;
}

function dateOrNull(value: Date | string | null): Date | null {
	return value === null ? null : new Date(value);
}

async function checkoutRequestState(
	executor: QueryExecutor,
	input: { projectId: string; customerId: string; idempotencyKey: string },
): Promise<CheckoutRequestRow> {
	const row = await executeOne<CheckoutRequestRow>(
		executor,
		drizzleSql`
				SELECT
					store_product_id,
					plan_version_id::text,
				request_hash,
				status,
				external_session_id,
				session_url
			FROM checkout_requests
			WHERE project_id = ${input.projectId}
				AND customer_id = ${input.customerId}
				AND idempotency_key = ${input.idempotencyKey}
			LIMIT 1
		`,
	);
	if (row === null) {
		throw new Error("Stripe Checkout request could not be persisted");
	}
	return row;
}

function stripeCheckoutRequestState(row: CheckoutRequestRow): StripeCheckoutRequestState {
	return {
		status: row.status,
		externalSessionId: row.external_session_id,
		sessionUrl: row.session_url,
	};
}

function billingAccountSubscriptionStatus(
	value: string,
): "trialing" | "active" | "past_due" | "unpaid" | "cancelled" {
	switch (value) {
		case "trialing":
		case "active":
		case "past_due":
		case "unpaid":
		case "cancelled":
			return value;
		case "canceled":
		case "expired":
		case "refunded":
		case "revoked":
			return "cancelled";
		case "paused":
			return "unpaid";
		case "billing_retry":
			return "past_due";
		default:
			return "active";
	}
}

function billingAccountInvoiceStatus(
	value: string,
): "draft" | "open" | "paid" | "uncollectible" | "void" | "unknown" {
	switch (value) {
		case "draft":
		case "open":
		case "paid":
		case "uncollectible":
		case "void":
			return value;
		default:
			return "unknown";
	}
}

function isoTimestamp(value: Date | string | null): string | null {
	return value === null ? null : new Date(value).toISOString();
}

function requiredIsoTimestamp(value: Date | string): string {
	return new Date(value).toISOString();
}

function stripeCancellationReason(payload: Record<string, unknown>): string | null {
	const details = payload.cancellation_details;
	if (!details || typeof details !== "object") return null;
	const reason = (details as Record<string, unknown>).reason;
	return typeof reason === "string" &&
		["cancellation_requested", "payment_disputed", "payment_failed"].includes(reason)
		? reason
		: null;
}
