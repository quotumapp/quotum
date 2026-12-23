import type { BillingChangeInput } from "../application/billing-changes";
import type { ConnectionKind } from "../connections/repository";
import type { MerchantScope, ReadinessBlockerDetail } from "../contracts";
import type { McpChangeApproval } from "../step-up";
import type { ChangeDisclosureKind } from "./change-disclosure";
import type { McpManagementActionDescriptor, McpManagementActionName } from "./management-actions";

export interface McpOrganizationContext {
	readonly target: "organization";
	readonly principalId: string;
	readonly organizationSlug: string;
}
export interface McpEnvironmentContext {
	readonly target: "environment";
	readonly principalId: string;
	readonly organizationSlug: string;
	readonly scope: MerchantScope;
	readonly projectInstanceId: string;
}
export type McpManagementContext = McpOrganizationContext | McpEnvironmentContext;
export type McpManagementApproval = McpChangeApproval;

/** The management service only ever returns a freshly issued credential. */
export type McpDisclosureKind = Extract<ChangeDisclosureKind, "credential">;
export interface McpDisclosure {
	readonly kind: McpDisclosureKind;
	readonly value: string;
}
export interface McpManagementResult {
	readonly status: number;
	readonly body: unknown;
	readonly disclosure?: McpDisclosure;
}

export interface McpListedDraft {
	readonly id: string;
	readonly status: "draft" | "validated";
	readonly validatedAt: string | null;
	readonly expiresAt: string;
}
export interface McpListedConnection {
	readonly id: string;
	readonly kind: ConnectionKind;
	readonly revision: number;
	readonly enabled: boolean;
	readonly activeVersionId: string | null;
	readonly validatedAt: string | null;
	readonly eventVerifiedAt: string | null;
	readonly drafts: readonly McpListedDraft[];
}
export interface McpConnectionList {
	readonly connections: readonly McpListedConnection[];
}
export interface McpReadinessConnection {
	readonly id: string;
	readonly kind: ConnectionKind;
	readonly revision: number;
	readonly enabled: boolean;
	readonly activeVersionId: string | null;
	readonly validatedAt: string | null;
	readonly eventVerifiedAt: string | null;
}
export interface McpReadiness {
	readonly instanceId: string;
	readonly instanceKey: string;
	readonly lifecycleStatus: string;
	readonly ready: boolean;
	readonly blockers: readonly string[];
	readonly blockerDetails: readonly ReadinessBlockerDetail[];
	readonly catalogRevisionId: string | null;
	readonly connections: readonly McpReadinessConnection[];
	readonly fingerprint: string;
}
export interface McpCredentialStatus {
	readonly full: { readonly live: boolean; readonly issuedAt: string | null };
	readonly readOnly: { readonly live: boolean; readonly issuedAt: string | null };
}

export interface ParsedManagementInput {
	readonly descriptor: McpManagementActionDescriptor;
	readonly action: McpManagementActionName;
	readonly parameters: string[];
	readonly body: unknown;
	readonly input: BillingChangeInput;
}

export interface McpManagementOutcome {
	readonly data: unknown;
	readonly disclosure?: McpDisclosure;
}
