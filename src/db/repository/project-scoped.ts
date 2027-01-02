import type {
	CommercialActionExecutionResult,
	CommercialActionPreview,
	CommercialPreviewCarryOver,
	CommercialPreviewDraft,
	StoredCommercialActionExecutionResult,
	StoredCommercialActionPreview,
} from "../../billing/commercial";
import type { PaymentSetupCard, PaymentSetupSession } from "../../billing/payment-setup";
import type {
	CommercialPromotion,
	PromotionRedemptionStatus,
	PromotionStripeSyncJob,
	PromotionTarget,
	StripeCheckoutPromotionFacts,
} from "../../billing/promotions";
import type {
	SubscriptionCancellationContext,
	SubscriptionChangeInput,
	SubscriptionChangeOperation,
	SubscriptionChangePreview,
} from "../../billing/recurring";
import type { BillingChannel, BillingProvider, EntitlementSnapshot } from "../../billing/types";
import type { ProjectInstanceContext } from "../../projects/context";
import type { StripeCatalog } from "../../providers/stripe/types";
import type { PreviewOptions } from "../../shared/preview-lifetime";
import type { BillingRepository } from "../repository";
import type { PaddleBillingRepository } from "./paddle";
import type { PaddleCheckoutRepository } from "./paddle-checkouts";
import type {
	PaymentSetupReservation,
	PaymentSetupRow,
	RecordPaymentSetupPlanOutcomeInput,
	ReservePaymentSetupInput,
} from "./payment-setup";
import type { ClaimRefundRequestInput, RecordRefundOutcomeInput } from "./refund-requests";
import type {
	CompleteStripeCheckoutRequestInput,
	GetStripeProviderCustomerInput,
	GooglePlayRecordingResult,
	LinkStripeProviderCustomerInput,
	PrepareStripeCheckoutRequestInput,
	RecordGooglePurchaseProjectionInput,
	RecordGoogleVoidedPurchaseProjectionInput,
	RecordPurchaseProjectionInput,
	RecordStoreKitTransactionProjectionInput,
	RecordStripeCreditPurchaseProjectionInput,
	RecordStripeCreditReversalProjectionInput,
	RecordStripeInvoiceReversalProjectionInput,
	RecordStripeSkippedEventInput,
	RecordStripeSubscriptionProjectionInput,
	StoreKitRecordingResult,
	StripeBillingAccountSummary,
	StripeCheckoutRequestState,
	StripeRecordingResult,
	StripeRecurringCheckoutPlan,
	StripeWebStoreProductRow,
} from "./types";

export class ProjectScopedBillingRepository {
	constructor(
		private readonly repository: BillingRepository,
		private readonly project: ProjectInstanceContext,
	) {}

	get buyerBilling() {
		return this.repository.buyerBilling.scope(this.project);
	}

	get planCheckouts() {
		return this.repository.planCheckouts.scope(this.project);
	}
	get renewalChanges() {
		return this.repository.renewalChanges.scope(this.project);
	}
	get planChanges() {
		return this.repository.planChanges.scope(this.project);
	}
	get schedules() {
		return this.repository.schedules.scope(this.project);
	}
	findPaddleOperation(billingAccountId: string, idempotencyKey: string, accountIdentity: string) {
		return this.repository.paddle.operationId(
			this.project,
			billingAccountId,
			idempotencyKey,
			accountIdentity,
		);
	}
	getPaddlePlan(billingAccountId: string, planKey: string, currency?: string) {
		return this.repository.paddle.plan(this.project, billingAccountId, planKey, currency);
	}
	getPaddleProduct(productKey: string) {
		return this.repository.paddle.product(this.project, productKey);
	}
	getPaddleCustomer(billingAccountId: string, accountIdentity: string) {
		return this.repository.paddle.customer(this.project, billingAccountId, accountIdentity);
	}
	paddleCustomerOperationKey(billingAccountId: string, email: string | null, checkoutKey: string) {
		return this.repository.paddle.customerOperationKey(
			this.project,
			billingAccountId,
			email,
			checkoutKey,
		);
	}
	assertPaddleCustomerIntent(
		billingAccountId: string,
		accountIdentity: string,
		email: string | null,
		operationKey: string | null,
	) {
		return this.repository.paddle.assertCustomerIntent(
			this.project,
			billingAccountId,
			accountIdentity,
			email,
			operationKey,
		);
	}
	getPaddleBinding(productKey: string) {
		return this.repository.paddle.binding(this.project, productKey);
	}
	findPaddleBindingIncludingRetired(productKey: string, priceId?: string) {
		return this.repository.paddle.bindingIncludingRetired(this.project, productKey, priceId);
	}
	linkPaddleCustomer(input: Parameters<PaddleBillingRepository["linkCustomer"]>[1]) {
		return this.repository.paddle.linkCustomer(this.project, input);
	}
	claimExistingPaddleCustomer(
		input: Parameters<PaddleBillingRepository["claimExistingCustomer"]>[1],
	) {
		return this.repository.paddle.claimExistingCustomer(this.project, input);
	}
	recordPaddleEvent(input: Parameters<PaddleBillingRepository["record"]>[1]) {
		return this.repository.paddle.record(this.project, input);
	}
	recordPaddleCancellation(input: Parameters<PaddleBillingRepository["recordCancellation"]>[1]) {
		return this.repository.paddle.recordCancellation(this.project, input);
	}
	reservePaddleCheckout(input: Parameters<PaddleCheckoutRepository["reserve"]>[1]) {
		return this.repository.paddleCheckouts.reserve(this.project, input);
	}
	releaseNeverSentPaddleCheckout(
		input: Parameters<PaddleCheckoutRepository["releaseNeverSent"]>[1],
	) {
		return this.repository.paddleCheckouts.releaseNeverSent(this.project, input);
	}
	rejectUnboundPaddleCheckout(input: Parameters<PaddleCheckoutRepository["rejectUnbound"]>[1]) {
		return this.repository.paddleCheckouts.rejectUnbound(this.project, input);
	}
	bindPaddleCheckoutOperation(
		reservationId: string,
		operation: Parameters<PaddleCheckoutRepository["bindOperation"]>[2],
	) {
		return this.repository.paddleCheckouts.bindOperation(this.project, reservationId, operation);
	}
	rejectPaddleCheckout(
		reservationId: string,
		operation: Parameters<PaddleCheckoutRepository["rejected"]>[2],
	) {
		return this.repository.paddleCheckouts.rejected(this.project, reservationId, operation);
	}

	async getEntitlementSnapshot(billingAccountId: string): Promise<EntitlementSnapshot> {
		return await this.repository.getEntitlementSnapshot(this.project, billingAccountId);
	}

	async recomputeCustomerEntitlements(billingAccountId: string): Promise<EntitlementSnapshot> {
		return await this.repository.recomputeCustomerEntitlements(this.project, billingAccountId);
	}

	async recordPurchaseAndEnqueueProjection(
		input: RecordPurchaseProjectionInput,
	): Promise<EntitlementSnapshot> {
		return await this.repository.recordPurchaseAndEnqueueProjection(this.project, input);
	}

	async getOrCreateProviderCustomerToken(
		billingAccountId: string,
		provider: BillingProvider,
	): Promise<string> {
		return await this.repository.getOrCreateProviderCustomerToken(
			this.project,
			billingAccountId,
			provider,
		);
	}

	pricingEnabled() {
		return this.repository.customers.pricingEnabled(this.project);
	}
	finishCurrency(account: string, session: string, paidCurrency: string | null) {
		return this.repository.customers.finishCurrency(this.project, account, session, paidCurrency);
	}
	releaseCurrency(account: string, key: string) {
		return this.repository.customers.releaseCurrency(this.project, account, key);
	}
	async getStripeWebStoreProductByKey(
		productKey: string,
		account?: string,
		currency?: string,
	): Promise<StripeWebStoreProductRow> {
		return await this.repository.getStripeWebStoreProductByKey(
			this.project,
			productKey,
			account,
			currency,
		);
	}

	async getStripeRecurringCheckoutPlanByKey(
		planKey: string,
		billingAccountId: string,
		currency?: string,
	): Promise<StripeRecurringCheckoutPlan> {
		return await this.repository.getStripeRecurringCheckoutPlanByKey(
			this.project,
			planKey,
			billingAccountId,
			currency,
		);
	}

	async hasActiveBasePlan(billingAccountId: string): Promise<boolean> {
		return await this.repository.hasActiveBasePlan(this.project, billingAccountId);
	}

	async addOnMeterLimitConflicts(
		billingAccountId: string,
		planVersionId: string,
	): Promise<string[]> {
		return await this.repository.addOnMeterLimitConflicts(
			this.project,
			billingAccountId,
			planVersionId,
		);
	}

	async meterLimitScopeConflicts(
		billingAccountId: string,
		planVersionId: string,
	): Promise<string[]> {
		return await this.repository.meterLimitScopeConflicts(
			this.project,
			billingAccountId,
			planVersionId,
		);
	}

	async prepareSubscriptionChange(
		input: SubscriptionChangeInput,
	): Promise<SubscriptionChangeOperation> {
		return await this.repository.prepareSubscriptionChange(this.project, input);
	}

	async previewSubscriptionChange(
		input: Omit<SubscriptionChangeInput, "idempotencyKey" | "expectedStateFingerprint">,
	): Promise<SubscriptionChangePreview> {
		return await this.repository.previewSubscriptionChange(this.project, input);
	}

	async previewSubscriptionCancellation(input: {
		billingAccountId: string;
		externalSubscriptionId: string;
	}): Promise<SubscriptionCancellationContext> {
		return await this.repository.previewSubscriptionCancellation(this.project, input);
	}

	readSubscriptionPaymentForRefund(input: {
		billingAccountId: string;
		externalSubscriptionId: string;
	}) {
		return this.repository.refundRequests.readSubscriptionPaymentForRefund(this.project, input);
	}

	readPurchaseForRefund(input: { billingAccountId: string; purchaseId: string }) {
		return this.repository.refundRequests.readPurchaseForRefund(this.project, input);
	}

	findRefundRequestForPreview(input: { billingAccountId: string; previewToken: string }) {
		return this.repository.refundRequests.findRefundRequestForPreview(this.project, input);
	}

	claimRefundRequest(input: ClaimRefundRequestInput) {
		return this.repository.refundRequests.claimRefundRequest(this.project, input);
	}

	recordRefundOutcome(input: RecordRefundOutcomeInput) {
		return this.repository.refundRequests.recordRefundOutcome(this.project, input);
	}

	listRefundRequests(input: { billingAccountId: string; limit: number }) {
		return this.repository.refundRequests.listRefundRequests(this.project, input);
	}

	applyProviderRefundState(input: {
		requestId: string | null;
		providerRefundId: string;
		outcome: "pending" | "succeeded" | "failed";
		failureCode: string | null;
	}) {
		return this.repository.refundRequests.applyProviderRefundState(this.project, input);
	}

	async previewSubscriptionCarryOver(
		input: Parameters<BillingRepository["previewSubscriptionCarryOver"]>[1],
	): Promise<CommercialPreviewCarryOver> {
		return await this.repository.previewSubscriptionCarryOver(this.project, input);
	}

	async createCommercialActionPreview(
		draft: CommercialPreviewDraft,
		options?: PreviewOptions,
	): Promise<CommercialActionPreview> {
		return await this.repository.createCommercialActionPreview(this.project, draft, options);
	}

	async resolveCommercialPromotion(input: {
		billingAccountId: string;
		code: string;
		target: PromotionTarget;
	}): Promise<CommercialPromotion> {
		return await this.repository.promotions.resolveCommercialPromotion(this.project, input);
	}

	async ensureSubscriptionDiscountAvailable(externalSubscriptionId: string): Promise<void> {
		await this.repository.promotions.ensureSubscriptionDiscountAvailable(
			this.project,
			externalSubscriptionId,
		);
	}

	async reserveCommercialPromotion(
		input: Parameters<BillingRepository["promotions"]["reserveCommercialPromotion"]>[1],
	): Promise<{ id: string; status: PromotionRedemptionStatus }> {
		return await this.repository.promotions.reserveCommercialPromotion(this.project, input);
	}

	async attachPromotionCheckoutSession(input: {
		redemptionId: string;
		checkoutSessionId: string;
		reservedUntil: Date;
	}): Promise<void> {
		await this.repository.promotions.attachPromotionCheckoutSession(this.project, input);
	}

	async recordStripeCheckoutPromotion(input: {
		billingAccountId: string;
		promotion: StripeCheckoutPromotionFacts;
	}): Promise<void> {
		await this.repository.promotions.recordStripeCheckoutPromotion(this.project, input);
	}

	async releaseStripeCheckoutPromotion(input: {
		checkoutSessionId: string;
		redemptionId: string | null;
	}): Promise<void> {
		await this.repository.promotions.releaseStripeCheckoutPromotion(this.project, input);
	}

	async prepareStripeCoupon(promotionId: string) {
		return await this.repository.promotionProviders.prepareStripeCoupon(this.project, promotionId);
	}

	async claimStripePromotionObject(
		objectId: string,
		workerId: string,
	): Promise<PromotionStripeSyncJob | null> {
		return await this.repository.promotionProviders.claimStripeObject(
			this.project,
			objectId,
			workerId,
		);
	}

	async markStripePromotionObjectOutcome(
		objectId: string,
		workerId: string,
		outcome: Parameters<BillingRepository["promotionProviders"]["markStripeObjectOutcome"]>[3],
	): Promise<void> {
		await this.repository.promotionProviders.markStripeObjectOutcome(
			this.project.projectInstanceId,
			objectId,
			workerId,
			outcome,
		);
	}

	async getCommercialActionPreview(
		billingAccountId: string,
		previewToken: string,
	): Promise<StoredCommercialActionPreview> {
		return await this.repository.getCommercialActionPreview(
			this.project,
			billingAccountId,
			previewToken,
		);
	}

	async beginCommercialActionExecution(input: {
		billingAccountId: string;
		previewToken: string;
		intentHash: string;
		stateFingerprint: string;
		idempotencyKey: string;
	}): Promise<StoredCommercialActionPreview> {
		return await this.repository.beginCommercialActionExecution(this.project, input);
	}

	async completeCommercialActionExecution(input: {
		billingAccountId: string;
		previewToken: string;
		idempotencyKey: string;
		result: StoredCommercialActionExecutionResult;
	}): Promise<StoredCommercialActionExecutionResult> {
		return await this.repository.completeCommercialActionExecution(this.project, input);
	}

	async completeSubscriptionCancellation(input: {
		billingAccountId: string;
		previewToken: string;
		idempotencyKey: string;
		externalSubscriptionId: string;
		supersedeReason: string;
		supersedesPendingChange: boolean;
		result: Omit<
			Extract<CommercialActionExecutionResult, { kind: "subscription_cancellation" }>,
			"supersededChangeId"
		>;
		finalize?: (
			cancellation: Extract<CommercialActionExecutionResult, { kind: "subscription_cancellation" }>,
		) => StoredCommercialActionExecutionResult;
	}): Promise<StoredCommercialActionExecutionResult> {
		return await this.repository.completeSubscriptionCancellation(this.project, input);
	}

	async markSubscriptionChangeApplied(
		changeId: string,
		providerRequestId: string,
		workerId: string,
	): Promise<void> {
		await this.repository.markSubscriptionChangeApplied(
			this.project.projectInstanceId,
			changeId,
			providerRequestId,
			workerId,
		);
	}

	async listStripeCatalog(): Promise<StripeCatalog> {
		return await this.repository.listStripeCatalog(this.project);
	}

	async getStripeBillingAccountSummary(
		billingAccountId: string,
	): Promise<StripeBillingAccountSummary> {
		return await this.repository.getStripeBillingAccountSummary(this.project, billingAccountId);
	}

	async prepareStripeCheckoutRequest(
		input: PrepareStripeCheckoutRequestInput,
	): Promise<StripeCheckoutRequestState> {
		return await this.repository.prepareStripeCheckoutRequest(this.project, input);
	}

	async completeStripeCheckoutRequest(
		input: CompleteStripeCheckoutRequestInput,
	): Promise<StripeCheckoutRequestState> {
		return await this.repository.completeStripeCheckoutRequest(this.project, input);
	}

	async getStripeProviderCustomer(input: GetStripeProviderCustomerInput): Promise<string | null> {
		return await this.repository.getStripeProviderCustomer(this.project, input);
	}

	async countStripeCustomerUnlinks(input: { billingAccountId: string }): Promise<number> {
		return await this.repository.countStripeCustomerUnlinks(this.project, input);
	}

	async linkStripeProviderCustomer(input: LinkStripeProviderCustomerInput): Promise<string> {
		return await this.repository.linkStripeProviderCustomer(this.project, input);
	}

	async recordStripeCreditPurchaseAndEnqueueProjection(
		input: RecordStripeCreditPurchaseProjectionInput,
	): Promise<StripeRecordingResult> {
		return await this.repository.recordStripeCreditPurchaseAndEnqueueProjection(
			this.project,
			input,
		);
	}

	async recordStripeSubscriptionAndEnqueueProjection(
		input: RecordStripeSubscriptionProjectionInput,
	): Promise<StripeRecordingResult> {
		return await this.repository.recordStripeSubscriptionAndEnqueueProjection(this.project, input);
	}

	async recordStripeCreditReversalAndEnqueueProjection(
		input: RecordStripeCreditReversalProjectionInput,
	): Promise<StripeRecordingResult> {
		return await this.repository.recordStripeCreditReversalAndEnqueueProjection(
			this.project,
			input,
		);
	}

	async recordStripeInvoiceReversalAndEnqueueProjection(
		input: RecordStripeInvoiceReversalProjectionInput,
	): Promise<StripeRecordingResult> {
		return await this.repository.recordStripeInvoiceReversalAndEnqueueProjection(
			this.project,
			input,
		);
	}

	async recordStripeSkippedEvent(
		input: RecordStripeSkippedEventInput,
	): Promise<StripeRecordingResult> {
		return await this.repository.recordStripeSkippedEvent(this.project, input);
	}

	async readStripeClock(): Promise<Date> {
		return await this.repository.readStripeClock();
	}

	async recordStoreKitTransactionAndEnqueueProjection(
		input: RecordStoreKitTransactionProjectionInput,
	): Promise<StoreKitRecordingResult> {
		return await this.repository.recordStoreKitTransactionAndEnqueueProjection(this.project, input);
	}

	async getOrCreateGoogleProviderCustomer(
		billingAccountId: string,
		obfuscatedAccountId: string,
	): Promise<string> {
		return await this.repository.getOrCreateGoogleProviderCustomer(
			this.project,
			billingAccountId,
			obfuscatedAccountId,
		);
	}

	async getGoogleAndroidProductKind(
		externalProductId: string,
	): Promise<"consumable" | "non_consumable"> {
		return await this.repository.getGoogleAndroidProductKind(this.project, externalProductId);
	}

	async recordGooglePurchaseAndEnqueueProjection(
		input: RecordGooglePurchaseProjectionInput,
	): Promise<GooglePlayRecordingResult> {
		return await this.repository.recordGooglePurchaseAndEnqueueProjection(this.project, input);
	}

	async recordGoogleVoidedPurchaseAndEnqueueProjection(
		input: RecordGoogleVoidedPurchaseProjectionInput,
	): Promise<GooglePlayRecordingResult> {
		return await this.repository.recordGoogleVoidedPurchaseAndEnqueueProjection(
			this.project,
			input,
		);
	}

	async findActivePaymentSetup(input: {
		billingAccountId: string;
		providerAccountId: string | null;
	}): Promise<PaymentSetupRow | null> {
		return await this.repository.findActivePaymentSetup(this.project, input);
	}

	async reservePaymentSetup(input: ReservePaymentSetupInput): Promise<PaymentSetupReservation> {
		return await this.repository.reservePaymentSetup(this.project, input);
	}

	async recordPaymentSetupLink(input: {
		setupId: string;
		externalSessionId: string;
		sessionUrl: string;
		externalSetupIntentId: string | null;
		expiresAt: Date;
	}): Promise<PaymentSetupRow> {
		return await this.repository.recordPaymentSetupLink(this.project, input);
	}

	async claimPaymentSetup(input: {
		setupId: string;
		workerId: string;
	}): Promise<PaymentSetupRow | null> {
		return await this.repository.claimPaymentSetup(this.project, input);
	}

	async releasePaymentSetupClaim(input: { setupId: string; workerId: string }): Promise<void> {
		await this.repository.releasePaymentSetupClaim(this.project, input);
	}

	async recordPaymentSetupIntent(input: {
		setupId: string;
		workerId: string;
		externalSetupIntentId: string;
		paymentMethodId: string;
		externalSessionId: string | null;
	}): Promise<PaymentSetupRow> {
		return await this.repository.recordPaymentSetupIntent(this.project, input);
	}

	async completePaymentSetup(input: {
		setupId: string;
		workerId: string;
		paymentMethodId: string;
		card: PaymentSetupCard | null;
	}): Promise<PaymentSetupRow> {
		return await this.repository.completePaymentSetup(this.project, input);
	}

	async recordPaymentSetupSubscriptionId(input: {
		setupId: string;
		workerId: string;
		externalSubscriptionId: string;
	}): Promise<PaymentSetupRow> {
		return await this.repository.recordPaymentSetupSubscriptionId(this.project, input);
	}

	async recordPaymentSetupPlanOutcome(
		input: RecordPaymentSetupPlanOutcomeInput,
	): Promise<PaymentSetupRow> {
		return await this.repository.recordPaymentSetupPlanOutcome(this.project, input);
	}

	async expirePaymentSetup(input: { setupId: string; workerId: string }): Promise<PaymentSetupRow> {
		return await this.repository.expirePaymentSetup(this.project, input);
	}

	async flagPaymentSetupAttention(input: {
		setupId: string;
		workerId: string;
		reason: string;
	}): Promise<PaymentSetupRow | null> {
		return await this.repository.flagPaymentSetupAttention(this.project, input);
	}

	async getPaymentSetupSession(
		billingAccountId: string,
		sessionId: string,
	): Promise<PaymentSetupSession> {
		return await this.repository.getPaymentSetupSession(this.project, billingAccountId, sessionId);
	}

	async findPaymentSetupById(setupId: string): Promise<PaymentSetupRow | null> {
		return await this.repository.findPaymentSetupById(this.project, setupId);
	}

	async schedulePaymentSetupReconciliation(input: {
		setupId: string;
		retryDelayMs: number;
	}): Promise<string> {
		return await this.repository.schedulePaymentSetupReconciliation(this.project, input);
	}

	async enqueueProviderStoreEvent(input: {
		provider: BillingProvider;
		channel: BillingChannel;
		externalEventId: string | null;
		eventType: string;
		transactionId: string | null;
		rawPayload: Record<string, unknown>;
	}): Promise<{ storeEventId: string; enqueued: boolean }> {
		return await this.repository.enqueueProviderStoreEvent(this.project, input);
	}
}
