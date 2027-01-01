import type { SQL as DrizzleSQL } from "drizzle-orm";
import type { StripeCheckoutPromotionFacts } from "../../billing/promotions";
import type {
	BillingChannel,
	BillingProvider,
	EntitlementSnapshot,
	ProjectionContract,
	ProjectionJobPayload,
	ProjectionSyncReason,
	ProjectionSyncStatus,
	PurchaseKind,
	PurchaseStatus,
	StoreEventProcessingStatus,
	SubscriptionStatus,
} from "../../billing/types";
import type { BillingCadenceUnit } from "../../shared/cadence";
import type { StripeIdentityConflictSkipReason } from "./identity-conflicts";

export interface ProjectionSyncJobRow {
	id: string;
	project_id: string;
	project_key: string;
	customer_id: string;
	idempotency_key: string;
	reason: ProjectionSyncReason;
	payload: ProjectionJobPayload | null;
	status: ProjectionSyncStatus;
	attempts: number;
	last_error: string | null;
	reprojection_requested: boolean;
	next_attempt_at: string | null;
	locked_at: string | null;
	locked_by: string | null;
	created_at: string;
	updated_at: string;
}

export interface StoreEventReplayJobRow {
	id: string;
	project_id: string;
	project_key: string;
	provider: BillingProvider;
	channel: BillingChannel;
	external_event_id: string | null;
	event_fingerprint?: string | null;
	event_type: string;
	customer_id: string | null;
	store_product_id: string | null;
	transaction_id: string | null;
	purchase_kind: PurchaseKind | null;
	processing_status: StoreEventProcessingStatus;
	processing_error: string | null;
	attempts: number;
	next_attempt_at: string | null;
	raw_payload: Record<string, unknown>;
	processed_at: string | null;
	locked_at: string | null;
	locked_by: string | null;
	created_at: string;
	updated_at: string;
}

export interface ProviderSubscriptionReconciliationRow {
	id: string;
	project_id: string;
	project_key: string;
	provider: BillingProvider;
	channel: BillingChannel;
	provider_account_id: string | null;
	external_subscription_id: string;
	external_product_id: string;
	external_price_id: string | null;
	latest_transaction_id: string | null;
	status: SubscriptionStatus;
	expires_at: string | null;
	provider_reconciliation_attempts: number;
}

export interface ExpiredSubscriptionReconciliationResult {
	expiredSubscriptions: number;
	affectedCustomers: number;
	projectionJobs: number;
}

export interface PlanGrantReconciliationOptions {
	scanSize?: number;
	maxBatches?: number;
}

export interface PlanGrantReconciliationResult {
	expiredPlanGrants: number;
	/** Default-plan grants started, moved, ended or superseded by publish-triggered passes. */
	defaultPlanGrants: number;
	/** Accounts a pass left behind because their change failed; each pass records the last one. */
	defaultPlanSkipped: number;
	/** Pass slices that failed as a whole; their passes retry with backoff. */
	defaultPlanFailedSlices: number;
}

export interface TrialEndingNoticeResult {
	noticedTrials: number;
	affectedCustomers: number;
	projectionJobs: number;
}

export interface RecordPurchaseProjectionInput {
	billingAccountId: string;
	provider: BillingProvider;
	channel: BillingChannel;
	storeProductId: string;
	purchaseKind: PurchaseKind;
	transactionId: string;
	originalTransactionId: string | null;
	status: PurchaseStatus;
	purchasedAt: Date;
	rawPayload: Record<string, unknown>;
	eventType: string;
	externalEventId: string | null;
	projectionReason: ProjectionSyncReason;
	projectionIdempotencyKey: string;
	replayStoreEventId?: string;
}

export interface RecordStoreKitTransactionProjectionInput {
	appleOffer?: { type: 2 | 3; identifier: string; bundleId: string };
	billingAccountId: string | null;
	appAccountToken: string | null;
	channel: BillingChannel;
	externalProductId: string;
	purchaseKind: PurchaseKind;
	transactionId: string;
	originalTransactionId: string | null;
	webOrderLineItemId: string | null;
	purchaseStatus: PurchaseStatus;
	subscriptionStatus: SubscriptionStatus | null;
	purchasedAt: Date;
	expiresAt: Date | null;
	/** Free-trial bounds of the transaction; set together or not at all. */
	trialStart?: Date | null;
	trialEnd?: Date | null;
	autoRenew: boolean | null;
	invalidatedAt: Date | null;
	invalidationReason: string | null;
	rawPayload: Record<string, unknown>;
	eventType: string;
	externalEventId: string | null;
	projectionReason: ProjectionSyncReason;
	projectionIdempotencyKey: string;
	replayStoreEventId?: string;
}

export interface RecordGooglePurchaseProjectionInput {
	billingAccountId: string | null;
	obfuscatedAccountId: string | null;
	externalProductId: string;
	externalPriceId: string | null;
	purchaseKind: PurchaseKind;
	purchaseToken: string;
	linkedPurchaseToken: string | null;
	orderId: string | null;
	purchaseStatus: PurchaseStatus;
	subscriptionStatus: SubscriptionStatus | null;
	purchasedAt: Date;
	expiresAt: Date | null;
	/** Bounds of a free-trial offer phase; set together or not at all. */
	trialStart?: Date | null;
	trialEnd?: Date | null;
	autoRenew: boolean | null;
	acknowledgementState: string | null;
	consumptionState: string | null;
	quantity: number;
	refundableQuantity: number | null;
	invalidatedAt: Date | null;
	invalidationReason: string | null;
	rawPayload: Record<string, unknown>;
	eventType: string;
	externalEventId: string | null;
	projectionReason: ProjectionSyncReason;
	projectionIdempotencyKey: string;
	replayStoreEventId?: string;
}

export interface RecordGoogleVoidedPurchaseProjectionInput {
	purchaseToken: string;
	orderId: string | null;
	refundType: 1 | 2;
	quantity: number | null;
	refundableQuantity: number | null;
	eventTime: Date;
	rawPayload: Record<string, unknown>;
	eventType: string;
	externalEventId: string;
	projectionReason: Extract<ProjectionSyncReason, "provider_webhook">;
	projectionIdempotencyKey: string;
	replayStoreEventId?: string;
}

export interface StripeWebStoreProductRow {
	storeProductId: string;
	productId: string;
	productKey: string;
	productType: PurchaseKind;
	creditAmount: number;
	externalProductId: string;
	externalPriceId: string;
	billingPeriod: "one_time" | BillingCadenceUnit;
	billingPeriodCount: number;
	currency: string | null;
	priceAmount: number | null;
	productName?: string | null;
	productDescription?: string | null;
	plan?: string | null;
}

export interface StripeBillingAccountSummary {
	schemaVersion: 1;
	customerExists: boolean;
	subscriptions: Array<{
		id: string;
		plan: string;
		status: "trialing" | "active" | "past_due" | "unpaid" | "cancelled";
		currentPeriodStart: string | null;
		currentPeriodEnd: string | null;
		cancelAtPeriodEnd: boolean;
	}>;
	recentInvoices: Array<{
		id: string;
		status: "draft" | "open" | "paid" | "uncollectible" | "void" | "unknown";
		amountPaidCents: number;
		currency: string;
		paidAt: string | null;
		createdAt: string;
	}>;
}

export interface PrepareStripeCheckoutRequestInput {
	currency?: string | null;
	billingAccountId: string;
	storeProductId: string | null;
	planVersionId?: string | null;
	requestedQuantities?: Record<string, number>;
	idempotencyKey: string;
	requestHash: string;
	providerAccountId?: string | null;
}

export interface StripeRecurringCheckoutPlan {
	incompleteBindings?: boolean;
	planVersionId: string;
	planKey: string;
	name: string;
	kind: "base" | "addon";
	trialDays: number | null;
	trialRequiresPaymentMethod: boolean;
	trialEndBehavior: "cancel" | "pause";
	/** Whether the billing account already had a trial of this plan, through Quotum or a provider. */
	trialUsed: boolean;
	components: Array<{
		priceComponentId: string;
		priceKey: string;
		componentKind: "base" | "licensed" | "metered_overage";
		featureKey: string | null;
		externalProductId: string;
		externalPriceId: string;
		defaultQuantity: number;
		minimumQuantity: number;
		maximumQuantity: number | null;
		unitAmountMinor: number;
		pricingModel: "flat" | "graduated" | "volume";
		currency: string;
		billingInterval: BillingCadenceUnit;
		billingIntervalCount: number;
	}>;
}

export interface StripeCheckoutRequestState {
	status: "creating" | "created";
	externalSessionId: string | null;
	sessionUrl: string | null;
}

export interface CompleteStripeCheckoutRequestInput {
	billingAccountId: string;
	idempotencyKey: string;
	requestHash: string;
	externalSessionId: string;
	/** Null for an embedded session, which has no URL; its client secret is never stored. */
	sessionUrl: string | null;
}

export interface LinkStripeProviderCustomerInput {
	billingAccountId: string;
	stripeCustomerId: string;
	email: string | null;
	providerAccountId?: string | null;
}

export interface GetStripeProviderCustomerInput {
	billingAccountId: string;
	email: string | null;
}

export interface RecordStripeCreditPurchaseProjectionInput {
	/** Only set after a fresh paid checkout and expanded line-item read. */
	verifiedCreditCheckoutId?: string;
	purchaseKind: "consumable" | "non_consumable";
	billingAccountId: string | null;
	stripeCustomerId: string | null;
	externalProductId: string;
	externalPriceId: string;
	/** Purchase identity: the PaymentIntent id, or the Checkout Session id when nothing was charged. */
	transactionId: string;
	paymentIntentId: string | null;
	chargeId: string | null;
	checkoutSessionId?: string | null;
	promotion?: StripeCheckoutPromotionFacts | null;
	amountPaidCents?: number | null;
	currency?: string | null;
	purchasedAt: Date;
	rawPayload: Record<string, unknown>;
	eventType: string;
	externalEventId: string;
	projectionIdempotencyKey: string;
	projectionContract?: ProjectionContract;
	replayStoreEventId?: string;
	providerAccountId?: string | null;
}

export interface RecordStripeSubscriptionProjectionInput {
	verifiedRenewalId?: string;
	verifiedCheckoutId?: string;
	verifiedPlanChangeId?: string;
	invoiceCreatedAt?: Date;
	billingAccountId: string | null;
	stripeCustomerId: string | null;
	stripeSubscriptionId: string;
	providerScheduleId?: string | null;
	invoiceId: string | null;
	providerObjectIds?: string[];
	externalProductId: string;
	externalPriceId: string;
	items?: Array<{
		providerSubscriptionItemId: string;
		externalProductId: string;
		externalPriceId: string;
		quantity: number;
	}>;
	subscriptionStatus: SubscriptionStatus;
	providerStatus?: string;
	purchasedAt: Date;
	startsAt: Date | null;
	expiresAt: Date | null;
	currentPeriodStart?: Date | null;
	currentPeriodEnd?: Date | null;
	trialStart?: Date | null;
	trialEnd?: Date | null;
	/** `ending` asks for the trial-ending fact when the subscription is still in that trial. */
	trialNotice?: "ending" | null;
	cancelAtPeriodEnd?: boolean;
	providerEventCreated?: number;
	invoiceStatus?: string | null;
	invoiceAmountPaid?: number | null;
	invoiceCurrency?: string | null;
	invoicePaidAt?: Date | null;
	autoRenew: boolean | null;
	/**
	 * The subscription change whose Stripe update last wrote the subscription's metadata: null when
	 * the metadata names none, omitted when the snapshot carries no metadata.
	 */
	billingChangeId?: string | null;
	rawPayload: Record<string, unknown>;
	eventType: string;
	externalEventId: string | null;
	projectionReason: Extract<ProjectionSyncReason, "provider_webhook" | "provider_reconciliation">;
	projectionIdempotencyKey: string;
	projectionContract?: ProjectionContract;
	replayStoreEventId?: string;
	providerAccountId?: string | null;
}

export interface RecordStripeCreditReversalProjectionInput {
	reversalReason: "refund" | "dispute";
	reversalId: string;
	reversalAmount: number;
	reversalCurrency: string;
	paymentIntentId: string;
	chargeId: string | null;
	reversedAt: Date;
	rawPayload: Record<string, unknown>;
	eventType: string;
	externalEventId: string;
	projectionIdempotencyKey: string;
	projectionContract?: ProjectionContract;
	replayStoreEventId?: string;
}

/** A reversal of a payment that Stripe attributes to an invoice instead of a one-time purchase. */
export interface RecordStripeInvoiceReversalProjectionInput
	extends RecordStripeCreditReversalProjectionInput {
	invoiceId: string;
}

export interface RecordStripeSkippedEventInput {
	eventType: string;
	externalEventId: string | null;
	transactionId: string | null;
	purchaseKind: PurchaseKind | null;
	processingError: string;
	rawPayload: Record<string, unknown>;
	replayStoreEventId?: string;
}

export interface StoreKitRecordingResult {
	processingStatus: "processed" | "skipped";
	billingAccountId: string | null;
	entitlements: EntitlementSnapshot | null;
}

export interface GooglePlayRecordingResult {
	processingStatus: "processed" | "skipped";
	billingAccountId: string | null;
	entitlements: EntitlementSnapshot | null;
}

/**
 * Why a refund or dispute could not be applied. The replay worker stores it as the event's
 * processing error, so an event that exhausts its retries names its cause.
 */
export type StripeReversalSkipReason =
	/** No one-time purchase is recorded for the payment, and Stripe reports no invoice for it. */
	| "stripe_reversal_payment_unmatched"
	/** The payment settled a Stripe invoice that is not recorded against a subscription. */
	| "stripe_reversal_invoice_unmatched"
	/** Stripe could not be asked which invoice the payment settled. */
	| "stripe_reversal_invoice_lookup_failed";

export type StripeSkipReason = StripeReversalSkipReason | StripeIdentityConflictSkipReason;

export interface StripeRecordingResult {
	processingStatus: "processed" | "skipped" | "ignored";
	billingAccountId: string | null;
	entitlements: EntitlementSnapshot | null;
	skipReason?: StripeSkipReason;
}

export interface QueryExecutor {
	execute<T = Record<string, unknown>>(query: DrizzleSQL): Promise<T[]>;
}

export interface TransactionalQueryExecutor extends QueryExecutor {
	transaction<T>(callback: (tx: QueryExecutor) => Promise<T>): Promise<T>;
}

export interface CustomerIdentityRow {
	id: string;
	billing_account_id: string;
}

export interface StoreProductIdentityRow {
	id: string;
	product_id: string;
	product_key: string;
	product_type: PurchaseKind;
	credit_amount: number;
}

export interface StoreEventProcessingResult {
	storeEventId: string | null;
	applied: boolean;
}

export interface StripeCreditReversalTargetRow {
	purchase_id: string;
	customer_id: string;
	billing_account_id: string;
	store_product_id: string;
	product_key: string;
	purchase_kind: "consumable" | "non_consumable";
	credit_amount: number;
	price_amount: number | string | null;
	currency: string | null;
	reversed_amount: number | string | null;
	reversed_credit_amount: number | string | null;
}
