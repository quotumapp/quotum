import type { PreviewOptions } from "../../shared/preview-lifetime";
import type { MerchantCapability } from "../contracts";
import type { McpAutoActor } from "../store";

export interface BillingChangeInput {
	action: string;
	parameters: string[];
	body: unknown;
}
export interface BillingChangeDescriptor {
	action: string;
	capability: MerchantCapability;
	stepUpAction: "catalog.publish" | "operations.write" | "operations.recover" | "webhooks.manage";
	alwaysSensitive: boolean;
	/** Required OAuth scope when it differs from the billing write scope. */
	scope?: "quotum.billing.write" | "quotum.management";
}
export interface BillingChangeDisclosure {
	readonly kind: "webhookSecret" | "hostedUrl";
	readonly value: string;
}
export interface BillingChangeResult {
	status: number;
	body: unknown;
	/** Server-private transient disclosure, never persisted or returned by recovery. */
	disclosure?: BillingChangeDisclosure;
}
export interface BillingChangePreview {
	input: BillingChangeInput;
	before: unknown;
	after: unknown;
	fingerprint: string;
	previewToken?: string;
	expiresAt?: string;
}
export interface BillingChangeContext {
	projectInstanceId: string;
	actor: string;
	/**
	 * The caller-resolved project environment. Legacy direct sandbox execution requires `sandbox` and fails
	 * closed when this is absent or names another environment.
	 */
	environment?: "sandbox" | "production";
}
export interface BillingChangeApplyOptions {
	/** Restricted autonomous write path; callers must validate scope, role, hash and expiry. */
	direct?: boolean;
	/** Recheck this proposal's live authority under lock in the mutation transaction. */
	auto?: McpAutoActor;
}
export interface BillingChangesPort {
	actions: readonly BillingChangeDescriptor[];
	inspect(
		context: BillingChangeContext,
		input: { resource: string; parameters: string[]; query: Record<string, string> },
	): Promise<unknown>;
	prepare(
		context: BillingChangeContext,
		input: BillingChangeInput,
		options?: PreviewOptions,
	): Promise<BillingChangePreview>;
	/**
	 * Whether this server-built preview is eligible for the restricted direct sandbox path. The
	 * predicate reads only the stored snapshot and immutable input, never caller-asserted flags.
	 */
	canExecuteDirectly?(preview: BillingChangePreview): boolean;
	apply(
		context: BillingChangeContext,
		preview: BillingChangePreview,
		key: string,
		options?: BillingChangeApplyOptions,
	): Promise<BillingChangeResult>;
	recover(context: BillingChangeContext, key: string): Promise<BillingChangeResult | null>;
}
