import { sql as drizzleSql } from "drizzle-orm";
import { customerErasureError } from "../../billing/customer-erasures";
import { NotFoundBillingError } from "../../billing/errors";
import type { BillingChannel, BillingProvider } from "../../billing/types";
import { tombstoneDigests } from "../erasure-keyring";
import { sqlstateOf } from "../postgres-errors";
import { type DefaultPlanOutcome, reconcileDefaultPlanGrant } from "./default-plan-grants";
import { enqueueProjectionSyncJob, recomputeCustomerEntitlements } from "./entitlements";
import { IdentityConflictError } from "./identity-conflicts";
import { executeOne, executeRows } from "./query";
import type { CustomerIdentityRow, QueryExecutor, StoreProductIdentityRow } from "./types";
import { requireNonBlank, requireStripeCustomerId } from "./validation";

/**
 * A condition that holds while no live erasure tombstone names the id, or `null` when no erasure
 * key is configured and there is nothing to match. The tombstone holds a keyed digest, so the
 * statement carries one `(key id, digest)` pair per configured key.
 */
function notErasedCondition(projectId: string, billingAccountId: string) {
	const digests = tombstoneDigests(projectId, billingAccountId);
	if (digests.length === 0) return null;
	const pairs = drizzleSql.join(
		digests.map((entry) => drizzleSql`(${entry.keyId}, ${entry.digest})`),
		drizzleSql`, `,
	);
	return drizzleSql`NOT EXISTS (
		SELECT 1 FROM customer_erasure_tombstones
		WHERE project_id = ${projectId}
			AND expires_at > now()
			AND (key_id, id_digest) IN (${pairs})
	)`;
}

/** Refuses an id that a live erasure tombstone names. Used by creation paths that insert directly. */
export async function assertBillingAccountNotErased(
	executor: QueryExecutor,
	projectId: string,
	billingAccountId: string,
): Promise<void> {
	const condition = notErasedCondition(projectId, billingAccountId);
	if (condition === null) return;
	const row = await executeOne<{ allowed: boolean }>(
		executor,
		drizzleSql`SELECT ${condition} AS allowed`,
	);
	if (row !== null && row.allowed === false) throw customerErasureError("BILLING_ACCOUNT_ERASED");
}

/**
 * The customer for a billing account, created when missing. The upsert locks the row for the rest of
 * the transaction. A new account starts on the catalog's default plan, if it marks one. An id that a
 * live erasure tombstone names is refused with `BILLING_ACCOUNT_ERASED`, for the same reason the
 * account was erased: a late provider event or a stale write must not bring it back.
 */
export async function ensureCustomer(
	executor: QueryExecutor,
	projectId: string,
	billingAccountId: string,
	email: string | null = null,
): Promise<CustomerIdentityRow> {
	requireNonBlank(billingAccountId, "p_billing_account_id");
	const notErased = notErasedCondition(projectId, billingAccountId);
	const row = await executeOne<CustomerIdentityRow & { created: boolean }>(
		executor,
		notErased === null
			? drizzleSql`
		INSERT INTO customers (project_id, billing_account_id, email)
		VALUES (${projectId}, ${billingAccountId}, ${email})
		ON CONFLICT (project_id, billing_account_id) DO UPDATE SET
			email = CASE WHEN customers.email_managed OR customers.erased_at IS NOT NULL THEN customers.email ELSE COALESCE(${email}, customers.email) END,
			profile_version=customers.profile_version + CASE WHEN NOT customers.email_managed AND ${email}::text IS NOT NULL AND customers.email IS DISTINCT FROM ${email} THEN 1 ELSE 0 END,
			updated_at = now()
		RETURNING id, billing_account_id, (old.id IS NULL) AS created
	`
			: drizzleSql`
		INSERT INTO customers (project_id, billing_account_id, email)
		SELECT ${projectId}, ${billingAccountId}, ${email}
		WHERE ${notErased}
		ON CONFLICT (project_id, billing_account_id) DO UPDATE SET
			email = CASE WHEN customers.email_managed OR customers.erased_at IS NOT NULL THEN customers.email ELSE COALESCE(${email}, customers.email) END,
			profile_version=customers.profile_version + CASE WHEN NOT customers.email_managed AND ${email}::text IS NOT NULL AND customers.email IS DISTINCT FROM ${email} THEN 1 ELSE 0 END,
			updated_at = now()
		RETURNING id, billing_account_id, (old.id IS NULL) AS created
	`,
	);
	if (row === null) {
		if (notErased !== null) throw customerErasureError("BILLING_ACCOUNT_ERASED");
		throw new Error(`customer ${billingAccountId} could not be created`);
	}
	if (row.created) await applyDefaultPlan(executor, projectId, row);
	return { id: row.id, billing_account_id: row.billing_account_id };
}

/**
 * Brings the account's default-plan grant in line with the catalog, under the caller's lock on the
 * customer, and gives a change a stored projection. The key names the grant and the change, and a
 * move also the revision it follows, so the worker pass and a write that both find the same change
 * deliver it once.
 */
export async function applyDefaultPlan(
	executor: QueryExecutor,
	projectId: string,
	customer: CustomerIdentityRow,
): Promise<DefaultPlanOutcome | null> {
	const outcome = await reconcileDefaultPlanGrant(executor, projectId, customer.id);
	if (outcome === null) return null;
	const snapshot = await recomputeCustomerEntitlements(
		executor,
		projectId,
		customer.billing_account_id,
	);
	// A stored job, so a receiver that turned usage deliveries off still learns about it.
	await enqueueProjectionSyncJob(executor, {
		customerId: customer.id,
		idempotencyKey:
			outcome.change === "moved"
				? `plan_grant:${outcome.grantId}:moved:${outcome.revision}`
				: `plan_grant:${outcome.grantId}:${outcome.change}`,
		reason: "usage_changed",
		payload: {
			billingAccountId: customer.billing_account_id,
			reason: "usage_changed",
			entitlements: snapshot,
		},
	});
	return outcome;
}

/**
 * Customer identity for the usage path. Accounts must be explicitly created first. The
 * upsert in `ensureCustomer` locks the row for the rest of the transaction, which provider
 * mutations rely on as a per-customer mutex, but a usage call already serializes on its operation
 * lock and ordered allocation locks, and holding the customer row would queue the projection
 * worker's sequence update behind every call.
 */
export async function resolveUsageCustomer(
	executor: QueryExecutor,
	projectId: string,
	billingAccountId: string,
): Promise<CustomerIdentityRow> {
	requireNonBlank(billingAccountId, "p_billing_account_id");
	const existing = await executeOne<CustomerIdentityRow>(
		executor,
		drizzleSql`
		SELECT id, billing_account_id
		FROM customers
		WHERE project_id = ${projectId} AND billing_account_id = ${billingAccountId}
	`,
	);
	if (existing !== null) return existing;
	// An erased id answers as erased for the length of its tombstone, not as one never created.
	await assertBillingAccountNotErased(executor, projectId, billingAccountId);
	throw new NotFoundBillingError(
		"Billing account was not found; create it before recording usage",
		"BILLING_ACCOUNT_NOT_FOUND",
	);
}

/**
 * Serializes operator changes to one account. `FOR NO KEY UPDATE` still admits the key-share locks
 * that usage takes through its foreign keys while it holds allocation locks, so the two cannot
 * deadlock. Provider event recording takes the same lock, so it waits for the change or runs first.
 */
export async function lockCustomer(
	executor: QueryExecutor,
	projectId: string,
	billingAccountId: string,
): Promise<CustomerIdentityRow | null> {
	return await executeOne<CustomerIdentityRow>(
		executor,
		drizzleSql`
			SELECT id, billing_account_id FROM customers
			WHERE project_id = ${projectId} AND billing_account_id = ${billingAccountId}
			FOR NO KEY UPDATE
		`,
	);
}

export async function findCustomerByProviderCustomer(
	executor: QueryExecutor,
	projectId: string,
	provider: BillingProvider,
	externalCustomerId: string,
): Promise<CustomerIdentityRow | null> {
	return await executeOne<CustomerIdentityRow>(
		executor,
		drizzleSql`
		SELECT c.id, c.billing_account_id
		FROM provider_customers pc
		JOIN customers c ON c.id = pc.customer_id AND c.project_id = pc.project_id
		WHERE pc.project_id = ${projectId}
			AND pc.provider = ${provider}
			AND pc.external_customer_id = ${externalCustomerId}
		LIMIT 1
		FOR NO KEY UPDATE OF c
	`,
	);
}

export async function findCustomerBySubscription(
	executor: QueryExecutor,
	projectId: string,
	provider: BillingProvider,
	externalSubscriptionId: string,
): Promise<CustomerIdentityRow | null> {
	return await executeOne<CustomerIdentityRow>(
		executor,
		drizzleSql`
		SELECT c.id, c.billing_account_id
		FROM subscriptions s
		JOIN customers c ON c.id = s.customer_id AND c.project_id = s.project_id
		WHERE s.project_id = ${projectId}
			AND s.provider = ${provider}
			AND s.external_subscription_id = ${externalSubscriptionId}
		LIMIT 1
		FOR NO KEY UPDATE OF c
	`,
	);
}

export async function findGoogleCustomerBySubscriptionTokens(
	executor: QueryExecutor,
	projectId: string,
	tokens: Array<string | null>,
): Promise<CustomerIdentityRow | null> {
	const [token, linkedToken] = tokens;
	return await executeOne<CustomerIdentityRow>(
		executor,
		drizzleSql`
		SELECT c.id, c.billing_account_id
		FROM subscriptions s
		JOIN customers c ON c.id = s.customer_id AND c.project_id = s.project_id
		WHERE s.project_id = ${projectId}
			AND s.provider = 'google'
			AND s.external_subscription_id IN (${token}, ${linkedToken})
		ORDER BY CASE WHEN s.external_subscription_id = ${token} THEN 0 ELSE 1 END
		LIMIT 1
		FOR NO KEY UPDATE OF c
	`,
	);
}

export async function findGoogleCustomerByPurchaseTokens(
	executor: QueryExecutor,
	projectId: string,
	tokens: Array<string | null>,
): Promise<CustomerIdentityRow | null> {
	const [token, linkedToken] = tokens;
	return await executeOne<CustomerIdentityRow>(
		executor,
		drizzleSql`
		SELECT c.id, c.billing_account_id
		FROM purchases pu
		JOIN customers c ON c.id = pu.customer_id AND c.project_id = pu.project_id
		WHERE pu.project_id = ${projectId}
			AND pu.provider = 'google'
			AND pu.transaction_id IN (${token}, ${linkedToken})
		ORDER BY CASE WHEN pu.transaction_id = ${token} THEN 0 ELSE 1 END
		LIMIT 1
		FOR NO KEY UPDATE OF c
	`,
	);
}

export async function resolveStripeCustomer(
	executor: QueryExecutor,
	projectId: string,
	input: { billingAccountId: string | null; stripeCustomerId: string | null },
): Promise<CustomerIdentityRow | null> {
	if (input.stripeCustomerId !== null) {
		requireStripeCustomerId(input.stripeCustomerId);
	}
	if (input.billingAccountId !== null) {
		return await ensureCustomer(executor, projectId, input.billingAccountId);
	}
	if (input.stripeCustomerId !== null) {
		return await findCustomerByProviderCustomer(
			executor,
			projectId,
			"stripe",
			input.stripeCustomerId,
		);
	}
	return null;
}

export async function upsertProviderCustomer(
	executor: QueryExecutor,
	projectId: string,
	input: {
		customerId: string;
		provider: BillingProvider;
		externalCustomerId: string;
		providerAccountId?: string | null;
		identityError: string;
	},
): Promise<void> {
	const row = await executeOne<{ id: string }>(
		executor,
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
			${input.customerId},
			${input.provider},
			${input.providerAccountId ?? null},
			${input.externalCustomerId}
		)
		ON CONFLICT (project_id, provider, external_customer_id) DO UPDATE SET
			provider_account_id = COALESCE(
				provider_customers.provider_account_id,
				EXCLUDED.provider_account_id
			),
			updated_at = now()
		WHERE provider_customers.customer_id = EXCLUDED.customer_id
		RETURNING id
	`,
	);
	if (row === null) {
		throw new IdentityConflictError("customer_linked_to_other_account", input.identityError);
	}
}

/**
 * Links the Stripe customer a verified event names to the account the event resolved to, and
 * refuses a link that would contradict a stored one. The write is one statement that inserts only
 * when the account has no other Stripe customer and leaves a customer another account holds alone;
 * an empty result is then explained as an `IdentityConflictError` naming which link disagrees,
 * instead of a constraint violation that would abort the recording's transaction half way through.
 * The partial unique index on one Stripe customer per account stays as the backstop for a
 * concurrent writer.
 */
export async function bindStripeEventCustomer(
	executor: QueryExecutor,
	projectId: string,
	input: { customerId: string; stripeCustomerId: string; providerAccountId?: string | null },
): Promise<void> {
	const identityError = `provider customer identity mismatch for Stripe customer id ${input.stripeCustomerId}`;
	let row: { id: string } | null;
	try {
		row = await executeOne<{ id: string }>(
			executor,
			drizzleSql`
			INSERT INTO provider_customers (
				project_id,
				customer_id,
				provider,
				provider_account_id,
				external_customer_id
			)
			SELECT
				${projectId}::uuid,
				${input.customerId}::uuid,
				'stripe',
				${input.providerAccountId ?? null}::text,
				${input.stripeCustomerId}::text
			WHERE NOT EXISTS (
				SELECT 1
				FROM provider_customers linked
				WHERE linked.project_id = ${projectId}
					AND linked.customer_id = ${input.customerId}
					AND linked.provider = 'stripe'
					AND linked.external_customer_id <> ${input.stripeCustomerId}
			)
			ON CONFLICT (project_id, provider, external_customer_id) DO UPDATE SET
				provider_account_id = COALESCE(
					provider_customers.provider_account_id,
					EXCLUDED.provider_account_id
				),
				updated_at = now()
			WHERE provider_customers.customer_id = EXCLUDED.customer_id
			RETURNING id
		`,
		);
	} catch (error) {
		// Another transaction linked a second customer to this account after the check above.
		if (sqlstateOf(error) === "23505") {
			throw accountLinkedToOtherCustomer(null, input.stripeCustomerId);
		}
		throw error;
	}
	if (row !== null) return;

	const stored = await executeRows<{ customer_id: string; external_customer_id: string }>(
		executor,
		drizzleSql`
			SELECT customer_id, external_customer_id
			FROM provider_customers
			WHERE project_id = ${projectId}
				AND provider = 'stripe'
				AND (external_customer_id = ${input.stripeCustomerId} OR customer_id = ${input.customerId})
		`,
	);
	const holder = stored.find((link) => link.external_customer_id === input.stripeCustomerId);
	if (holder !== undefined && holder.customer_id !== input.customerId) {
		throw new IdentityConflictError("customer_linked_to_other_account", identityError);
	}
	const linked = stored.find((link) => link.external_customer_id !== input.stripeCustomerId);
	if (linked !== undefined) {
		throw accountLinkedToOtherCustomer(linked.external_customer_id, input.stripeCustomerId);
	}
	throw new IdentityConflictError("customer_linked_to_other_account", identityError);
}

function accountLinkedToOtherCustomer(
	linkedCustomerId: string | null,
	namedCustomerId: string,
): IdentityConflictError {
	return new IdentityConflictError(
		"account_linked_to_other_customer",
		linkedCustomerId === null
			? `billing account is linked to another Stripe customer; the event names Stripe customer ${namedCustomerId}`
			: `billing account is linked to Stripe customer ${linkedCustomerId}; the event names Stripe customer ${namedCustomerId}`,
	);
}

export async function getStoreProductById(
	executor: QueryExecutor,
	projectId: string,
	input: { storeProductId: string; provider: BillingProvider; channel: BillingChannel },
): Promise<StoreProductIdentityRow> {
	const row = await executeOne<StoreProductIdentityRow>(
		executor,
		drizzleSql`
		SELECT
			sp.id,
			sp.product_id,
			p.key AS product_key,
			p.type AS product_type,
			p.credit_amount
		FROM store_products sp
		JOIN products p ON p.id = sp.product_id AND p.project_id = sp.project_id
		WHERE sp.project_id = ${projectId}
			AND sp.id = ${input.storeProductId}
			AND sp.provider = ${input.provider}
			AND sp.channel = ${input.channel}
			AND sp.active = true
			AND p.active = true
	`,
	);
	if (row === null) {
		throw new NotFoundBillingError(
			`active store product ${input.storeProductId} for provider ${input.provider} channel ${input.channel} was not found`,
			"BILLING_PRODUCT_NOT_FOUND",
		);
	}
	return row;
}

export async function getAppleStoreProduct(
	executor: QueryExecutor,
	projectId: string,
	channel: BillingChannel,
	externalProductId: string,
): Promise<StoreProductIdentityRow | null> {
	return await executeOne<StoreProductIdentityRow>(
		executor,
		drizzleSql`
		SELECT
			sp.id,
			sp.product_id,
			p.key AS product_key,
			p.type AS product_type,
			p.credit_amount
		FROM store_products sp
		JOIN products p ON p.id = sp.product_id AND p.project_id = sp.project_id
		WHERE sp.project_id = ${projectId}
			AND sp.provider = 'apple'
			AND sp.channel = ${channel}
			AND sp.external_product_id = ${externalProductId}
			AND sp.active = true
			AND p.active = true
		LIMIT 1
	`,
	);
}

export async function getGoogleStoreProduct(
	executor: QueryExecutor,
	projectId: string,
	input: { externalProductId: string; externalPriceId: string | null },
): Promise<StoreProductIdentityRow | null> {
	return await executeOne<StoreProductIdentityRow>(
		executor,
		drizzleSql`
		SELECT
			sp.id,
			sp.product_id,
			p.key AS product_key,
			p.type AS product_type,
			p.credit_amount
		FROM store_products sp
		JOIN products p ON p.id = sp.product_id AND p.project_id = sp.project_id
		WHERE sp.project_id = ${projectId}
			AND sp.provider = 'google'
			AND sp.channel = 'android'
			AND sp.external_product_id = ${input.externalProductId}
			AND (
				(${input.externalPriceId}::text IS NOT NULL AND sp.external_price_id = ${input.externalPriceId})
				OR sp.external_price_id IS NULL
			)
			AND sp.active = true
			AND p.active = true
		ORDER BY CASE
			WHEN ${input.externalPriceId}::text IS NOT NULL AND sp.external_price_id = ${input.externalPriceId} THEN 0
			ELSE 1
		END
		LIMIT 1
	`,
	);
}

/**
 * The store product an Apple subscription was recorded against, whether or not its mapping or
 * product is still on sale. Selling is gated on `active`; a notification, renewal or
 * reconciliation for a subscription Quotum already recorded follows the identity recorded for it,
 * so retiring a mapping never strands a paid renewal or an expiry. Only the recorded product is
 * accepted: an event that reports another one is a different sale.
 */
export async function getRecordedAppleStoreProduct(
	executor: QueryExecutor,
	projectId: string,
	input: { channel: BillingChannel; originalTransactionId: string; externalProductId: string },
): Promise<StoreProductIdentityRow | null> {
	return await executeOne<StoreProductIdentityRow>(
		executor,
		drizzleSql`
		SELECT
			sp.id,
			sp.product_id,
			p.key AS product_key,
			p.type AS product_type,
			p.credit_amount
		FROM subscriptions s
		JOIN store_products sp ON sp.project_id = s.project_id AND sp.id = s.store_product_id
		JOIN products p ON p.id = sp.product_id AND p.project_id = sp.project_id
		WHERE s.project_id = ${projectId}
			AND s.provider = 'apple'
			AND s.channel = ${input.channel}
			AND s.external_subscription_id = ${input.originalTransactionId}
			AND sp.provider = 'apple'
			AND sp.channel = ${input.channel}
			AND sp.external_product_id = ${input.externalProductId}
		LIMIT 1
	`,
	);
}

/**
 * The store product a Google Play subscription was recorded against, whether or not its mapping
 * or product is still on sale; see {@link getRecordedAppleStoreProduct}. The recorded mapping
 * matches the event's price the way a sale does: its price id equals the event's, or it names none.
 * A purchase token Quotum has not recorded, including a resubscription under a new token, is a new
 * sale and still needs an active mapping.
 */
export async function getRecordedGoogleStoreProduct(
	executor: QueryExecutor,
	projectId: string,
	input: { purchaseToken: string; externalProductId: string; externalPriceId: string | null },
): Promise<StoreProductIdentityRow | null> {
	return await executeOne<StoreProductIdentityRow>(
		executor,
		drizzleSql`
		SELECT
			sp.id,
			sp.product_id,
			p.key AS product_key,
			p.type AS product_type,
			p.credit_amount
		FROM subscriptions s
		JOIN store_products sp ON sp.project_id = s.project_id AND sp.id = s.store_product_id
		JOIN products p ON p.id = sp.product_id AND p.project_id = sp.project_id
		WHERE s.project_id = ${projectId}
			AND s.provider = 'google'
			AND s.channel = 'android'
			AND s.external_subscription_id = ${input.purchaseToken}
			AND sp.provider = 'google'
			AND sp.channel = 'android'
			AND sp.external_product_id = ${input.externalProductId}
			AND (
				(${input.externalPriceId}::text IS NOT NULL AND sp.external_price_id = ${input.externalPriceId})
				OR sp.external_price_id IS NULL
			)
		LIMIT 1
	`,
	);
}

export async function getStripeStoreProduct(
	executor: QueryExecutor,
	projectId: string,
	input: { externalProductId: string; externalPriceId: string },
): Promise<StoreProductIdentityRow | null> {
	return await executeOne<StoreProductIdentityRow>(
		executor,
		drizzleSql`
		SELECT
			sp.id,
			sp.product_id,
			p.key AS product_key,
			p.type AS product_type,
			p.credit_amount
		FROM store_products sp
		JOIN products p ON p.id = sp.product_id AND p.project_id = sp.project_id
		WHERE sp.project_id = ${projectId}
			AND sp.provider = 'stripe'
			AND sp.channel = 'web'
			AND sp.external_product_id = ${input.externalProductId}
			AND sp.external_price_id = ${input.externalPriceId}
			AND sp.active = true
			AND p.active = true
		LIMIT 1
	`,
	);
}

/**
 * The store product a Stripe subscription was recorded against, whether or not its mapping or
 * product is still on sale. Selling is gated on `active`; an event for an existing subscription
 * follows the identity already recorded for it, so retiring a mapping never strands a paid
 * renewal or a cancellation. Only the recorded product and price pair is accepted.
 */
export async function getRecordedStripeStoreProduct(
	executor: QueryExecutor,
	projectId: string,
	input: { storeProductId: string; externalProductId: string; externalPriceId: string },
): Promise<StoreProductIdentityRow | null> {
	return await executeOne<StoreProductIdentityRow>(
		executor,
		drizzleSql`
		SELECT
			sp.id,
			sp.product_id,
			p.key AS product_key,
			p.type AS product_type,
			p.credit_amount
		FROM store_products sp
		JOIN products p ON p.id = sp.product_id AND p.project_id = sp.project_id
		WHERE sp.project_id = ${projectId}
			AND sp.id = ${input.storeProductId}::uuid
			AND sp.provider = 'stripe'
			AND sp.channel = 'web'
			AND sp.external_product_id = ${input.externalProductId}
			AND sp.external_price_id = ${input.externalPriceId}
		LIMIT 1
	`,
	);
}
