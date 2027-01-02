import type { PreviewOptions } from "../shared/preview-lifetime";
import type {
	CheckoutSessionHandle,
	CheckoutUiMode,
	CommercialActionExecutionResult,
	CommercialActionIntent,
	CommercialActionPreview,
} from "./commercial";
import type { PaymentSetupSession } from "./payment-setup";
import type { WebCatalog } from "./web-catalog";

export interface WebCheckoutSessionStatus {
	sessionId: string;
	status: string | null;
	paymentStatus: string | null;
	customerEmail: string | null;
	productKey: string | null;
	/** An open embedded session's client secret; providers without embedded checkout omit it. */
	clientSecret?: string | null;
}

/** Shared hosted-billing port; each provider translates its own API shapes. */
export interface WebBillingService {
	renewalChange?(
		input: import("../providers/stripe/renewal-changes").RenewalCommand,
	): Promise<ReturnType<typeof import("../providers/stripe/renewal-changes").renewalReceipt>>;
	planChange?(
		input: import("../providers/stripe/plan-changes").ChangeCommand,
	): Promise<ReturnType<typeof import("../providers/stripe/plan-changes").changeReceipt>>;
	buyerInvoice?(cmd: import("../providers/stripe/buyer-invoices").InvoiceCommand): Promise<unknown>;
	paymentMethods?(
		cmd: import("../providers/stripe/buyer-payment-methods").MethodCommand,
	): Promise<unknown>;

	purchaseConfig?(): import("../db/repository/purchases").PurchaseConfig;
	planCheckout?(
		input: import("../providers/stripe/plan-checkouts").CheckoutCommand,
	): Promise<ReturnType<typeof import("../providers/stripe/plan-checkouts").receipt>>;
	previewCustomerPlan?(
		input: import("./customer-plans").PlanQuoteRequest,
	): Promise<import("./customer-plans").PlanQuote>;
	processSchedule?(job: import("../db/repository/schedules").ScheduleJob): Promise<void>;
	expireCheckoutSession?(input: {
		billingAccountId: string;
		sessionId: string;
	}): Promise<WebCheckoutSessionStatus>;
	getCatalog?(): Promise<WebCatalog>;
	getBillingAccount?(billingAccountId: string): Promise<{
		schemaVersion: 1;
		customerExists: boolean;
		subscriptions: unknown[];
		recentInvoices: unknown[];
	}>;
	createCheckoutSession(input: {
		billingAccountId: string;
		productKey: string;
		email?: string | null;
		idempotencyKey?: string | null;
		successUrl?: string | null;
		cancelUrl?: string | null;
		expiresAt?: number;
		uiMode?: CheckoutUiMode;
	}): Promise<{ sessionId: string; duplicate?: boolean } & CheckoutSessionHandle>;
	createRecurringCheckoutSession?(input: {
		billingAccountId: string;
		planKey: string;
		quantities?: Record<string, number>;
		email?: string | null;
		idempotencyKey?: string | null;
		successUrl?: string | null;
		cancelUrl?: string | null;
		expiresAt?: number;
		uiMode?: CheckoutUiMode;
	}): Promise<{ sessionId: string; duplicate?: boolean } & CheckoutSessionHandle>;
	requestSubscriptionChange?(input: {
		currency?: string;
		billingAccountId: string;
		externalSubscriptionId: string;
		targetPlanKey: string;
		quantities: Record<string, number>;
		effectiveMode?: "immediate" | "period_end";
		prorationBehavior?: "always_invoice" | "create_prorations" | "none";
		idempotencyKey: string;
	}): Promise<unknown>;
	previewCommercialAction?(input: {
		billingAccountId: string;
		intent: CommercialActionIntent;
		previewOptions?: PreviewOptions;
	}): Promise<CommercialActionPreview>;
	executeCommercialAction?(input: {
		billingAccountId: string;
		previewToken: string;
		idempotencyKey: string;
	}): Promise<CommercialActionExecutionResult>;
	getPaymentSetupSession?(input: {
		billingAccountId: string;
		sessionId: string;
	}): Promise<PaymentSetupSession>;
	createPortalSession(input: {
		billingAccountId: string;
		returnUrl?: string | null;
	}): Promise<{ url: string }>;
	getCheckoutSessionStatus(input: {
		billingAccountId: string;
		sessionId: string;
	}): Promise<WebCheckoutSessionStatus>;
	handleWebhook(input: { rawBody: string; signatureHeader: string | null }): Promise<unknown>;
}
