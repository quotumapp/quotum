import { z } from "zod";
import {
	checkoutUiModeSchema,
	commercialActionIntentSchemas,
	commercialActionPreviewBodySchema,
} from "../app/customer-routes";
import { InvalidRequestError } from "../billing/errors";
import type { BillingChangeDisclosure } from "../platform/application/billing-changes";

const hostedCheckoutUiModeSchema = checkoutUiModeSchema.extract(["hosted"]).optional();
const configuredReturnUrlFields = { successUrl: true, cancelUrl: true } as const;

/**
 * The merchant console and MCP change proposals store what they answer, so the advertised schema
 * omits refunds (trusted backend only), embedded Checkout (whose client secret is never stored)
 * and caller-chosen return URLs (the provider connection's configured defaults apply). Every
 * allowed intent is derived from the shared domain schema; only those fields are narrowed.
 */
const merchantCommercialActionIntentSchema = z.discriminatedUnion("kind", [
	commercialActionIntentSchemas.checkoutPlan
		.omit(configuredReturnUrlFields)
		.extend({ uiMode: hostedCheckoutUiModeSchema }),
	commercialActionIntentSchemas.checkoutProduct
		.omit(configuredReturnUrlFields)
		.extend({ uiMode: hostedCheckoutUiModeSchema }),
	commercialActionIntentSchemas.scheduleIntent,
	commercialActionIntentSchemas.compositeIntent,
	commercialActionIntentSchemas.subscriptionChange,
	commercialActionIntentSchemas.cancel,
	commercialActionIntentSchemas.uncancel,
	commercialActionIntentSchemas.setupPayment.omit(configuredReturnUrlFields),
]);

export const merchantCommercialActionBodySchema = commercialActionPreviewBodySchema.extend({
	intent: merchantCommercialActionIntentSchema,
});

export const commercialChangeAction = "commercial.execute" as const;

/**
 * Defence in depth for the actual change adapter: the schema already rejects return URL
 * overrides, but a legacy stored proposal or a future parser that strips keys must not let them
 * reach the provider either.
 */
export function assertMerchantCommercialInput(body: unknown): void {
	if (!isRecord(body) || !isRecord(body.intent)) return;
	for (const field of ["successUrl", "cancelUrl"] as const) {
		if (!Object.hasOwn(body.intent, field)) continue;
		throw new InvalidRequestError("Commercial return URLs use the configured provider defaults");
	}
}

export interface CommercialChangeResponse {
	readonly status: number;
	readonly body: unknown;
}

export interface SanitizedCommercialChange extends CommercialChangeResponse {
	readonly disclosure?: BillingChangeDisclosure;
}

const commercialResultFields = {
	subscription_schedule: ["operationId", "status", "scheduleIds"],
	checkout: ["duplicate"],
	payment_setup: ["setupId", "status", "expiresAt", "reused"],
	subscription_change: ["changeId", "status", "effectiveMode", "effectiveAt"],
	subscription_cancellation: [
		"action",
		"externalSubscriptionId",
		"effectiveMode",
		"effectiveAt",
		"cancelAtPeriodEnd",
		"supersededChangeId",
	],
} as const satisfies Record<string, readonly string[]>;
type CommercialResultKind = keyof typeof commercialResultFields;
/**
 * A merchant commercial execution never issues a refund; the trusted-backend mutation keeps that
 * result kind. Recovery has no action id, so this one uniquely commercial result kind fails closed
 * while unknown non-commercial management receipts pass through untouched.
 */
const rejectedMerchantCommercialResultKind = "refund_request";

const commercialFailureMessages: Readonly<Record<string, string>> = {
	BASE_PLAN_ALREADY_ACTIVE: "A base plan is already active for this billing account.",
	BILLING_CHANGE_PREVIEW_FAILED: "Cannot read the target of this change",
	BILLING_CHANGE_REJECTED: "The billing change was rejected",
	BILLING_CHANGE_STALE: "The reviewed state changed. Prepare a new proposal.",
	BILLING_PROVIDER_NOT_CONFIGURED: "The billing provider is not configured.",
	BILLING_PROVIDER_UNAVAILABLE: "The billing provider is unavailable.",
	COMMERCIAL_CHANGE_FAILED: "The commercial action failed.",
	COMMERCIAL_EXECUTION_CONFLICT: "The commercial action conflicts with an existing execution.",
	COMMERCIAL_PREVIEW_EXPIRED: "The commercial preview expired. Prepare a new proposal.",
	COMMERCIAL_PREVIEW_MISMATCH: "The commercial preview does not match this action.",
	COMMERCIAL_PREVIEW_NOT_FOUND: "The commercial preview was not found.",
	COMMERCIAL_PREVIEW_STALE: "The reviewed state changed. Prepare a new proposal.",
	CONTEXT_UNAVAILABLE: "The selected environment is unavailable.",
	IDEMPOTENCY_CONFLICT: "Commercial execution is bound to another key.",
	INVALID_REQUEST: "The commercial action request is invalid.",
	PADDLE_CHECKOUT_INVALID: "The billing provider rejected this checkout request.",
	PADDLE_CHECKOUT_SCOPE_UNSUPPORTED: "The billing provider does not support this checkout scope.",
	PADDLE_CONNECTION_INVALID: "The billing provider connection is invalid.",
	PADDLE_CUSTOMER_ALREADY_EXISTS: "The billing provider customer already exists.",
	PADDLE_CUSTOMER_EMAIL_REQUIRED: "An email address is required for this commercial action.",
	PADDLE_CUSTOMER_MISMATCH: "The billing provider customer does not match this account.",
	PADDLE_CUSTOMER_NOT_FOUND: "The billing provider customer was not found.",
	PADDLE_CUSTOMER_UNRESOLVED: "The billing provider customer could not be resolved.",
	PADDLE_ITEMS_INVALID: "The billing provider rejected the requested items.",
	PADDLE_OPERATION_INTENT_MISMATCH: "The billing provider operation does not match this action.",
	PADDLE_OPERATION_UNSUPPORTED: "The billing provider does not support this action.",
	PADDLE_PAYMENT_PAGE_INVALID: "The billing provider payment page is invalid.",
	PADDLE_PRICE_MISMATCH: "The billing provider price does not match this action.",
	PADDLE_PREVIEW_STALE: "The reviewed state changed. Prepare a new proposal.",
	PADDLE_RATE_LIMITED: "The billing provider rate limit was reached. Try again later.",
	PADDLE_SANDBOX_ONLY: "This billing provider action is available only in sandbox.",
	PADDLE_UNAVAILABLE: "The billing provider is unavailable.",
	PAYMENT_SETUP_ALREADY_ACTIVE:
		"A payment method setup is already active for this billing account.",
	PAYMENT_SETUP_CLAIM_LOST: "The payment method setup was claimed by another worker.",
	PAYMENT_SETUP_NOT_FOUND: "The payment setup session was not found.",
	PAYMENT_SETUP_SESSION_CONFLICT:
		"The payment setup session conflicts with another provider session.",
	PROVIDER_ACTION_REQUIRED: "Complete the required provider action before continuing.",
	PROVIDER_CAPABILITY_NOT_CONFIGURED: "The billing provider is not configured for this action.",
	PROVIDER_CAPABILITY_UNSUPPORTED: "The billing provider does not support this action.",
	PROVIDER_OPERATION_ACCOUNT_MISMATCH: "The provider operation account does not match this action.",
	PROVIDER_OPERATION_FAILED: "The provider operation failed.",
	PROVIDER_OPERATION_PENDING: "The billing provider operation is still pending.",
	PROVIDER_OPERATION_UNCERTAIN: "The billing provider operation needs review.",
	STRIPE_CHECKOUT_URL_MISSING: "The billing provider did not return a hosted page.",
	STRIPE_NOT_CONFIGURED: "The billing provider is not configured.",
	STRIPE_PAYMENT_SETUP_INCOMPLETE: "The payment method setup is not ready to continue.",
	STRIPE_PAYMENT_SETUP_MISMATCH: "The payment method setup does not match this action.",
	STRIPE_PAYMENT_SETUP_UNSUPPORTED_METHOD: "The payment method setup does not support this method.",
};

const commercialFailureFallback = "The commercial action failed.";
const commercialFailureCode = "COMMERCIAL_CHANGE_FAILED";
const hostedUrlMaxLength = 16_384;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCommercialResultKind(value: unknown): value is CommercialResultKind {
	return typeof value === "string" && Object.hasOwn(commercialResultFields, value);
}

function safeCode(value: unknown): string {
	return typeof value === "string" && Object.hasOwn(commercialFailureMessages, value)
		? value
		: commercialFailureCode;
}

function safeFailureStatus(status: number): number {
	return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
}

function failureBody(code: string): Record<string, unknown> {
	const safe = safeCode(code);
	return {
		success: false,
		error: {
			code: safe,
			message: commercialFailureMessages[safe] ?? commercialFailureFallback,
		},
	};
}

export function commercialFailureResult(status: number, code: string): SanitizedCommercialChange {
	return { status: safeFailureStatus(status), body: failureBody(code) };
}

function errorCodeFromBody(body: unknown): string {
	if (!isRecord(body) || !isRecord(body.error)) return commercialFailureCode;
	return safeCode(body.error.code);
}

function isSafeScalar(value: unknown): boolean {
	return (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean" ||
		(typeof value === "number" && Number.isFinite(value))
	);
}

function hasUnsafeUrlCharacters(value: string): boolean {
	if (value.includes("\\")) return true;
	for (const character of value) {
		const code = character.codePointAt(0) ?? 0;
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || /\s/u.test(character)) return true;
	}
	return false;
}

function safeHostedUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length === 0 || value.length > hostedUrlMaxLength)
		return undefined;
	if (!value.startsWith("https://")) return undefined;
	// Reject raw control characters, whitespace and backslashes before URL parsing can normalize
	// them into something a browser would treat differently.
	if (hasUnsafeUrlCharacters(value)) return undefined;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" || url.hostname.length === 0) return undefined;
	if (url.username !== "" || url.password !== "") return undefined;
	return value;
}

function sanitizePromotionRedemption(value: unknown): unknown {
	if (value === null) return null;
	if (
		!isRecord(value) ||
		typeof value.id !== "string" ||
		(value.status !== "reserved" && value.status !== "applied")
	)
		return undefined;
	return { id: value.id, status: value.status };
}

function sanitizePaymentSetupPlan(value: unknown): unknown {
	if (value === null) return null;
	if (
		!isRecord(value) ||
		typeof value.planKey !== "string" ||
		typeof value.planVersionId !== "string" ||
		typeof value.status !== "string"
	)
		return undefined;
	return {
		planKey: value.planKey,
		planVersionId: value.planVersionId,
		status: value.status,
	};
}

/**
 * A hosted provider URL is disclosed only for a newly minted session. Stripe replays a duplicate
 * checkout (`duplicate: true`) for the same execution key, and Paddle reports duplicates too.
 * Payment setup reuses an existing open setup row for a matching account request hash
 * (`reservePaymentSetup` returns `kind: "reused"`), so a later independent proposal receives the
 * same old open link (`reused: true`). Neither is re-disclosed; the browser-only operations screen
 * and payment-setup session GET still retrieve an open setup link deliberately.
 */
function freshHostedUrl(
	kind: CommercialResultKind,
	input: Record<string, unknown>,
): string | undefined {
	if (kind === "checkout") return input.duplicate === false ? safeHostedUrl(input.url) : undefined;
	if (kind === "payment_setup")
		return input.reused === false ? safeHostedUrl(input.url) : undefined;
	return undefined;
}

/**
 * Copies only public commercial result fields from an allowlist. A hosted checkout or setup URL is
 * never part of the stored result: it is validated from the provider response and returned only as
 * a separate ephemeral disclosure for the browser approval response.
 */
function sanitizeCommercialData(
	input: Record<string, unknown>,
): { readonly data: Record<string, unknown>; readonly hostedUrl?: string } | null {
	const kind = input.kind;
	if (!isCommercialResultKind(kind)) return null;
	const data: Record<string, unknown> = { kind };
	for (const field of commercialResultFields[kind]) {
		if (!Object.hasOwn(input, field)) continue;
		const value = input[field];
		if (field === "scheduleIds") {
			const ids = z.array(z.uuid()).max(10).safeParse(value);
			if (ids.success) data[field] = ids.data;
		} else if (isSafeScalar(value)) data[field] = value;
	}
	if (kind === "checkout" || kind === "subscription_change") {
		if (Object.hasOwn(input, "promotionRedemption")) {
			const redemption = sanitizePromotionRedemption(input.promotionRedemption);
			if (redemption !== undefined) data.promotionRedemption = redemption;
		}
	}
	if (kind === "payment_setup" && Object.hasOwn(input, "plan")) {
		const plan = sanitizePaymentSetupPlan(input.plan);
		if (plan !== undefined) data.plan = plan;
	}
	const hostedUrl = freshHostedUrl(kind, input);
	return { data, ...(hostedUrl === undefined ? {} : { hostedUrl }) };
}

export function sanitizeCommercialMutationResult(
	result: CommercialChangeResponse,
): SanitizedCommercialChange {
	if (!Number.isInteger(result.status)) return commercialFailureResult(502, commercialFailureCode);
	if (result.status >= 400)
		return commercialFailureResult(result.status, errorCodeFromBody(result.body));
	if (result.status < 200 || result.status > 299)
		return commercialFailureResult(502, commercialFailureCode);
	if (!isRecord(result.body) || result.body.success !== true || !isRecord(result.body.data))
		return commercialFailureResult(502, commercialFailureCode);
	const sanitized = sanitizeCommercialData(result.body.data);
	if (sanitized === null) return commercialFailureResult(502, commercialFailureCode);
	return {
		status: result.status,
		body: { success: true, data: sanitized.data },
		...(sanitized.hostedUrl === undefined
			? {}
			: {
					disclosure: {
						kind: "hostedUrl" as const,
						value: sanitized.hostedUrl,
					},
				}),
	};
}

/**
 * Recovery replays only the stored public result. A stored hosted URL is removed rather than
 * disclosed again, so repeated recovery never returns private data. A positive refund result is
 * an impossible merchant commercial outcome and fails closed; ordinary non-commercial receipts
 * keep their existing shape because recovery cannot name their action.
 */
export function sanitizeRecoveredCommercialResult(
	result: CommercialChangeResponse,
): CommercialChangeResponse {
	if (result.status >= 400) return { status: result.status, body: result.body };
	if (!isRecord(result.body) || result.body.success !== true || !isRecord(result.body.data))
		return { status: result.status, body: result.body };
	const kind = result.body.data.kind;
	if (kind === rejectedMerchantCommercialResultKind)
		return commercialFailureResult(502, commercialFailureCode);
	if (!isCommercialResultKind(kind)) return { status: result.status, body: result.body };
	const sanitized = sanitizeCommercialMutationResult(result);
	return { status: sanitized.status, body: sanitized.body };
}
