import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { WebhookChangeAction } from "../../src/composition/billing-change-actions";
import {
	createMcpGuidanceTools,
	type McpBrowserHandoffId,
	type McpGuidanceGrant,
	type McpGuidanceManagement,
} from "../../src/composition/mcp-guidance";
import { type McpChangeTools, registerChangeTools } from "../../src/mcp/change-tools";
import type { McpGuidanceToolDescriptor } from "../../src/mcp/guidance-tools";
import type { MerchantReadToolName } from "../../src/mcp/merchant-reads";
import type { McpReadToolDescriptor, RecordMcpRead } from "../../src/mcp/read-inventory";
import type { McpOrganizationTools } from "../../src/mcp/tools";
import { registerQuotumTools } from "../../src/mcp/tools";
import type {
	MerchantBillingOperation,
	MerchantBillingPort,
} from "../../src/platform/application/billing-port";
import type { McpManagementActionName } from "../../src/platform/mcp/management-actions";
import {
	MCP_MANAGEMENT_SCOPE,
	MCP_PERMISSIONS,
	MCP_READ_SCOPE,
	MCP_WRITE_SCOPE,
} from "../../src/platform/mcp/permissions";
import { createSyntheticMerchantStore, syntheticMerchantConfig } from "./mcp-workflow-registration";

/** Test-only inventory: this is neither a production allowlist nor a dispatch layer. */

export const CORE_READ_TOOL_NAMES = [
	"list_projects",
	"get_project_stats",
	"find_customer",
	"get_customer_overview",
	"get_controls",
	"get_balance",
	"check_usage",
	"get_usage_operation",
	"list_usage_events",
	"list_invoices",
	"get_invoice",
	"list_projection_jobs",
	"list_store_events",
	"get_store_event",
	"list_subscription_schedules",
	"get_subscription_schedule",
	"get_schedule_operation",
	"get_pricing",
	"simulate_pricing",
	"get_catalog",
	"get_stripe_catalog",
	"get_provider_capabilities",
	"get_available_actions",
] as const;

export type CoreReadToolName = (typeof CORE_READ_TOOL_NAMES)[number];

export const GUIDANCE_READ_TOOL_NAMES = [
	"get_environment_readiness",
	"list_connections",
	"get_credential_status",
	"list_team",
	"get_provisioning_operation",
	"prepare_catalog_promotion",
] as const;

export type GuidanceReadToolName = (typeof GUIDANCE_READ_TOOL_NAMES)[number];

export const BROWSER_HANDOFF_TOOL_NAME = "get_quotum_browser_link" as const;

export const CONFIGURATION_RESOURCES = [
	"entities",
	"grants",
	"debits",
	"trials",
	"alerts",
	"topups",
	"licenses",
	"contracts",
	"controls",
	"promotions",
	"promotions.detail",
	"promotions.codes",
	"promotions.code-batches",
	"promotions.redemptions",
	"account.promotion-redemptions",
] as const;

export type ConfigurationResource = (typeof CONFIGURATION_RESOURCES)[number];
export type ReadToolName = CoreReadToolName | GuidanceReadToolName | MerchantReadToolName;

export type ReadCoverage =
	| { readonly kind: "read"; readonly tool: ReadToolName }
	| {
			readonly kind: "read";
			readonly tool: "get_billing_configuration";
			readonly resource: ConfigurationResource;
	  };

export interface BillingActionCoverage {
	readonly kind: "action";
	readonly registry: "billing";
	readonly action: MerchantBillingOperation;
	readonly role: "mutation" | "preview";
}

export interface ManagementActionCoverage {
	readonly kind: "action";
	readonly registry: "management";
	readonly action: McpManagementActionName;
}

export interface WebhookActionCoverage {
	readonly kind: "action";
	readonly registry: "webhook";
	readonly action: WebhookChangeAction["action"];
	readonly role: "mutation";
}

export type BrowserHandoffCoverage =
	| {
			readonly kind: "handoff";
			readonly handoffs: readonly [McpBrowserHandoffId, ...McpBrowserHandoffId[]];
	  }
	| {
			readonly kind: "handoff";
			readonly approvalRoute: "/mcp/changes/{id}";
	  };

export interface ExclusionCoverage {
	readonly kind: "excluded";
	readonly reason: string;
}

export type Coverage =
	| ReadCoverage
	| BillingActionCoverage
	| ManagementActionCoverage
	| WebhookActionCoverage
	| BrowserHandoffCoverage
	| ExclusionCoverage;

const read = (tool: ReadToolName): ReadCoverage => ({ kind: "read", tool });
const configurationRead = (resource: ConfigurationResource): ReadCoverage => ({
	kind: "read",
	tool: "get_billing_configuration",
	resource,
});
const billingAction = (
	action: MerchantBillingOperation,
	role: "mutation" | "preview" = "mutation",
): BillingActionCoverage => ({ kind: "action", registry: "billing", action, role });
const webhookAction = (action: WebhookChangeAction["action"]): WebhookActionCoverage => ({
	kind: "action",
	registry: "webhook",
	action,
	role: "mutation",
});
const managementAction = (action: McpManagementActionName): ManagementActionCoverage => ({
	kind: "action",
	registry: "management",
	action,
});
const handoff = (
	...handoffs: [McpBrowserHandoffId, ...McpBrowserHandoffId[]]
): BrowserHandoffCoverage => ({
	kind: "handoff",
	handoffs,
});
const approvalHandoff = (): BrowserHandoffCoverage => ({
	kind: "handoff",
	approvalRoute: "/mcp/changes/{id}",
});
const excluded = (reason: string): ExclusionCoverage => ({ kind: "excluded", reason });

/**
 * Every merchant and internal MCP billing operation key is accounted for exactly once. Merchant
 * console paths are derived from merchantBillingOperations by the test, so only operation keys
 * live here.
 */
export const BILLING_OPERATION_COVERAGE = {
	"stripe.catalog": read("get_stripe_catalog"),
	"usage.balance": read("get_balance"),
	"usage.operation": read("get_usage_operation"),
	"usage.check": read("check_usage"),
	stats: read("get_project_stats"),
	"customers.create": billingAction("customers.create"),
	"customers.update": billingAction("customers.update"),
	"entities.edit": billingAction("entities.edit"),
	"customers.profile": read("get_customer_profile"),
	"customers.list": read("list_customers"),
	"invoices.details": excluded(
		"Stripe contact details are available only to operators outside MCP.",
	),
	"invoices.preferences": excluded(
		"Stripe invoice preferences require direct operator authorization.",
	),
	"customers.search": read("find_customer"),
	"customers.account": read("get_customer_overview"),
	"customers.detail": read("get_customer_detail"),
	"customers.purchases": read("list_customer_purchases"),
	"customers.subscriptions": read("list_customer_subscriptions"),
	"customers.events": read("list_customer_store_events"),
	"customers.projections": read("list_customer_projection_jobs"),
	purchases: read("list_purchases"),
	subscriptions: read("list_subscriptions"),
	events: read("list_store_events"),
	"events.detail": read("get_store_event"),
	projections: read("list_projection_jobs"),
	"usage-events": read("list_project_usage_events"),
	catalog: read("get_catalog"),
	"catalog.products": read("list_catalog_products"),
	"catalog.store-products": read("list_catalog_store_products"),
	"providers.capabilities": read("get_provider_capabilities"),
	"account.summary": read("get_customer_overview"),
	"account.invoices": read("list_invoices"),
	"account.invoice": read("get_invoice"),
	"account.billing": read("get_billing_account"),
	"account.refunds": read("list_refunds"),
	"account.actions": read("get_available_actions"),
	"commercial.operation": read("get_provider_operation"),
	"invoices.list": excluded("Project receivables are available through the merchant console only."),
	"invoices.templates": excluded("Template selection belongs to the merchant invoice composer."),
	"invoices.preview": excluded("Invoice previews require direct operator review."),
	"invoices.execute": excluded("Invoice writes require direct operator authorization."),
	"account.payment-setup": handoff("payment_setup.open"),
	controls: read("get_controls"),
	"controls.write": billingAction("controls.write"),
	"usage.events": read("list_usage_events"),
	"usage.series": read("get_usage_series"),
	promotions: configurationRead("promotions"),
	"promotions.detail": configurationRead("promotions.detail"),
	"promotions.codes": configurationRead("promotions.codes"),
	"promotions.code-batches": configurationRead("promotions.code-batches"),
	"promotions.redemptions": configurationRead("promotions.redemptions"),
	"account.promotion-redemptions": configurationRead("account.promotion-redemptions"),
	"account.referrals": read("list_account_referrals"),
	"schedules.list": read("list_subscription_schedules"),
	"schedules.detail": read("get_subscription_schedule"),
	"schedules.operation": read("get_schedule_operation"),
	"schedules.retry": excluded("Retry requires direct operator review."),
	"pricing.inspect": read("get_pricing"),
	"pricing.simulate": read("simulate_pricing"),
	"pricing.preview": billingAction("pricing.execute", "preview"),
	"pricing.execute": billingAction("pricing.execute"),
	"catalog.preview": billingAction("catalog.publish", "preview"),
	"catalog.publish": billingAction("catalog.publish"),
	"events.replay": billingAction("events.replay"),
	"projections.retry": billingAction("projections.retry"),
	"contracts.preview": billingAction("contracts.publish", "preview"),
	"contracts.publish": billingAction("contracts.publish"),
	"migrations.preview": billingAction("migrations.publish", "preview"),
	"migrations.publish": billingAction("migrations.publish"),
	"promotions.create": billingAction("promotions.create"),
	"promotions.apple-offers.link": billingAction("promotions.apple-offers.link"),
	"promotions.apple-offers.retire": billingAction("promotions.apple-offers.retire"),
	"promotions.archive": billingAction("promotions.archive"),
	"promotions.terms.update": billingAction("promotions.terms.update"),
	"promotions.sync": billingAction("promotions.sync"),
	"promotions.redemptions.revoke": billingAction("promotions.redemptions.revoke"),
	"promotions.codes.add": billingAction("promotions.codes.add"),
	"promotions.codes.generate": billingAction("promotions.codes.generate"),
	"promotions.codes.deactivate": billingAction("promotions.codes.deactivate"),
	"commercial.preview": billingAction("commercial.execute", "preview"),
	"commercial.execute": billingAction("commercial.execute"),
	"usage.correct": billingAction("usage.correct"),
	"webhooks.endpoints": read("list_webhook_endpoints"),
	"webhooks.endpoints.create": webhookAction("webhooks.endpoints.create"),
	"webhooks.endpoints.detail": read("get_webhook_endpoint"),
	"webhooks.endpoints.update": webhookAction("webhooks.endpoints.update"),
	"webhooks.endpoints.delete": webhookAction("webhooks.endpoints.delete"),
	"webhooks.endpoints.rotate-secret": webhookAction("webhooks.endpoints.rotate-secret"),
	"webhooks.endpoints.test": webhookAction("webhooks.endpoints.test"),
	"webhooks.endpoints.replay": webhookAction("webhooks.endpoints.replay"),
	"webhooks.deliveries": read("list_webhook_deliveries"),
	"webhooks.deliveries.retry": webhookAction("webhooks.deliveries.retry"),
	"webhooks.event-types": read("list_webhook_event_types"),
	"entities.write": billingAction("entities.write"),
	entities: configurationRead("entities"),
	"grants.create": billingAction("grants.create"),
	"grants.revoke": billingAction("grants.revoke"),
	grants: configurationRead("grants"),
	"debits.create": billingAction("debits.create"),
	debits: configurationRead("debits"),
	"trials.start": billingAction("trials.start"),
	"trials.end": billingAction("trials.end"),
	trials: configurationRead("trials"),
	"alerts.create": billingAction("alerts.create"),
	alerts: configurationRead("alerts"),
	"topups.write": billingAction("topups.write"),
	topups: configurationRead("topups"),
	"topups.reset": billingAction("topups.reset"),
	"licenses.assign": billingAction("licenses.assign"),
	"licenses.release": billingAction("licenses.release"),
	licenses: configurationRead("licenses"),
	"contracts.terminate": billingAction("contracts.terminate"),
	contracts: configurationRead("contracts"),
	"catalog.customer-billing": excluded("Merchant console reads customer billing permissions."),
	"catalog.customer-billing.set": excluded(
		"Requires publishing authority in the merchant console.",
	),
	"catalog.purchases": excluded("Merchant console reads purchase permissions."),
	"catalog.purchases.set": excluded("Requires publishing authority in the merchant console."),
	"catalog.seat-changes": excluded("Merchant console reads seat permissions."),
	"catalog.seat-changes.set": excluded("Requires publishing authority in the merchant console."),
	"catalog.renewal-changes": excluded("Merchant console reads renewal-changes permissions."),
	"catalog.renewal-changes.set": excluded("Requires publishing authority in the merchant console."),
	"catalog.plan-changes": excluded(
		"Merchant console reads plan change permissions for current and subscribed versions.",
	),
	"catalog.plan-changes.set": excluded(
		"Publishing authority controls customer subscription changes in the merchant console.",
	),
	"catalog.self-service": excluded(
		"Merchant console reads the account purchase switch for the published version.",
	),
	"catalog.self-service.set": excluded(
		"Publishing authority controls customer checkout availability in the merchant console.",
	),
	"promotions.redeem": billingAction("promotions.redeem"),
} satisfies Record<MerchantBillingOperation, Coverage>;

/** Exact method+path coverage for the platform surface under /api/platform/*. */
export const PLATFORM_ROUTE_COVERAGE = {
	"GET /api/platform/config": excluded(
		"Browser console bootstrap returns a CSRF token and public feature flags for the console shell.",
	),
	"POST /api/platform/connections/{kind}/commit": managementAction("connections.commit"),
	"POST /api/platform/connections/{kind}/disable": managementAction("connections.disable"),
	"POST /api/platform/connections/{kind}/drafts": handoff("integrations.setup", "projection.setup"),
	"POST /api/platform/connections/{kind}/validate": managementAction("connections.validate"),
	"POST /api/platform/connections/list": read("list_connections"),
	"POST /api/platform/connections/stripe/oauth/complete": handoff("integrations.setup"),
	"POST /api/platform/connections/stripe/oauth/start": handoff("integrations.setup"),
	"POST /api/platform/environments/catalog/prepare-promotion": read("prepare_catalog_promotion"),
	"POST /api/platform/environments/credentials/revoke": managementAction("credentials.revoke"),
	"POST /api/platform/environments/credentials/rotate": managementAction("credentials.rotate"),
	"POST /api/platform/environments/credentials/status": read("get_credential_status"),
	"POST /api/platform/environments/readiness": read("get_environment_readiness"),
	"GET /api/platform/invitations": excluded(
		"Personal invitation inbox belongs to the signed-in account email. Organization-scoped MCP access covers existing organization resources only.",
	),
	"POST /api/platform/invitations/{id}/accept": excluded(
		"Invitation acceptance is a human browser action that joins an organization.",
	),
	"POST /api/platform/invitations/{id}/decline": excluded(
		"Invitation decline is a human browser decision tied to the account email.",
	),
	"POST /api/platform/invitations/accept": excluded(
		"Token invitation acceptance runs in the browser account flow.",
	),
	"POST /api/platform/invitations/preview": excluded(
		"Invitation token preview runs in the browser account flow.",
	),
	"POST /api/platform/invitations/request": excluded(
		"Replacement invitation email runs in the browser account flow.",
	),
	"POST /api/platform/logout": excluded("Browser logout ends the console account session."),
	"GET /api/platform/mcp/changes/{id}": approvalHandoff(),
	"POST /api/platform/mcp/changes/{id}/approve": approvalHandoff(),
	"POST /api/platform/mcp/changes/{id}/reject": approvalHandoff(),
	"POST /api/platform/mcp/changes/{id}/pickup": approvalHandoff(),
	"POST /api/platform/mcp/connections/preferences": handoff("account.mcp_connections"),
	"POST /api/platform/mcp/connections/preferences/challenge": handoff("account.mcp_connections"),
	"POST /api/platform/mcp/connections/preferences/update": handoff("account.mcp_connections"),
	"POST /api/platform/mcp/connections/list": handoff("account.mcp_connections"),
	"POST /api/platform/mcp/connections/revoke": handoff("account.mcp_connections"),
	"POST /api/platform/oauth/context": excluded(
		"OAuth client consent context is a browser authorization prerequisite.",
	),
	"POST /api/platform/oauth/selection": excluded(
		"OAuth organization selection is a human browser consent decision.",
	),
	"GET /api/platform/onboarding": excluded(
		"First-run onboarding drafts apply outside an existing organization.",
	),
	"POST /api/platform/onboarding/organization": excluded(
		"First-organization onboarding creates ownership membership outside an existing organization.",
	),
	"POST /api/platform/onboarding/project": excluded(
		"First-run onboarding project steps run in the browser draft flow. Existing organizations use projects.create.",
	),
	"POST /api/platform/onboarding/provision": excluded(
		"First-run onboarding provisioning starts from the browser draft flow outside an existing organization.",
	),
	"POST /api/platform/organizations": excluded(
		"Organization creation establishes ownership membership outside an authorized organization context.",
	),
	"POST /api/platform/organizations/session-timeout": managementAction(
		"organizations.session-timeout.update",
	),
	"POST /api/platform/projects": managementAction("projects.create"),
	"GET /api/platform/provisioning/{id}": read("get_provisioning_operation"),
	"POST /api/platform/provisioning/{id}/credential": handoff("provisioning.credential"),
	"POST /api/platform/provisioning/{id}/retry": managementAction("projects.retry"),
	"POST /api/platform/provisioning/{id}/rotate": handoff("provisioning.credential"),
	"POST /api/platform/second-factor/enrolment": excluded(
		"MFA authenticator enrolment is a human account security flow.",
	),
	"POST /api/platform/second-factor/enrolment/confirm": excluded(
		"MFA enrolment confirmation requires a human authenticator code.",
	),
	"POST /api/platform/second-factor/recovery-codes": excluded(
		"MFA recovery-code regeneration delivers account secrets to the browser.",
	),
	"GET /api/platform/session": excluded(
		"Browser session bootstrap returns CSRF and session state for the console shell.",
	),
	"POST /api/platform/session/exchange": excluded(
		"Session exchange establishes a browser session cookie from a sign-in transient.",
	),
	"POST /api/platform/signup-intent": excluded(
		"Sign-up legal acceptance and the signup intent cookie are part of account creation.",
	),
	"POST /api/platform/step-up": excluded(
		"Human step-up challenges are created through the browser approval flow.",
	),
	"GET /api/platform/step-up/{id}": excluded(
		"Step-up challenge state belongs to the browser approval flow.",
	),
	"POST /api/platform/step-up/{id}/complete": excluded(
		"Step-up completion requires a human authenticator code in the browser.",
	),
	"GET /api/platform/team": read("list_team"),
	"POST /api/platform/team/invitations": managementAction("team.invitations.create"),
	"POST /api/platform/team/invitations/{id}/resend": managementAction("team.invitations.resend"),
	"POST /api/platform/team/invitations/{id}/revoke": managementAction("team.invitations.revoke"),
	"POST /api/platform/team/members/{id}": managementAction("team.members.update"),
	"POST /api/platform/verify-email": excluded(
		"Email verification consumes a browser link token for account identity.",
	),
} satisfies Record<string, Coverage>;

/** Exact method+path coverage for the authentication surface under /api/auth/*. */
export const AUTH_ROUTE_COVERAGE = {
	"GET /api/auth/callback/google": excluded(
		"Google OAuth sign-in callback completes human identity authentication in the browser.",
	),
	"GET /api/auth/oauth2/authorize": excluded(
		"OAuth authorization consent requires a human browser approval.",
	),
	"POST /api/auth/oauth2/consent": excluded("OAuth client consent is a human browser decision."),
	"POST /api/auth/oauth2/continue": excluded(
		"OAuth continuation advances the browser sign-in redirect.",
	),
	"POST /api/auth/request-password-reset": excluded(
		"Password reset sends identity recovery email to the account owner.",
	),
	"POST /api/auth/reset-password": excluded(
		"Password reset consumes a browser recovery token for account credentials.",
	),
	"POST /api/auth/send-verification-email": excluded(
		"Email verification delivery belongs to the account identity flow.",
	),
	"POST /api/auth/sign-in/email": excluded(
		"Email and password sign-in is human browser authentication.",
	),
	"POST /api/auth/sign-in/social": excluded("Social sign-in is a human identity flow."),
	"POST /api/auth/sign-up/email": excluded(
		"Self-service sign-up creates a new account outside an authorized organization.",
	),
	"POST /api/auth/two-factor/send-otp": excluded(
		"Two-factor OTP delivery belongs to human sign-in.",
	),
	"POST /api/auth/two-factor/verify-backup-code": excluded(
		"Two-factor backup-code verification requires a human MFA code.",
	),
	"POST /api/auth/two-factor/verify-otp": excluded(
		"Two-factor OTP verification requires a human MFA code.",
	),
	"POST /api/auth/two-factor/verify-totp": excluded(
		"Two-factor authenticator verification requires a human MFA code.",
	),
} satisfies Record<string, ExclusionCoverage>;

export interface CapturedToolDescriptor {
	readonly name: string;
	readonly title?: string;
	readonly description?: string;
	readonly annotations?: Readonly<Record<string, unknown>>;
	readonly inputSchema: unknown;
}

export function captureRegisteredTools(
	register: (server: McpServer, record: RecordMcpRead) => void,
): readonly CapturedToolDescriptor[] {
	const descriptors: McpReadToolDescriptor[] = [];
	const record: RecordMcpRead = (descriptor) => {
		descriptors.push(descriptor);
	};
	const server = new McpServer({ name: "workflow-inventory-capture", version: "0.0.0-test" });
	register(server, record);
	return descriptors.map((descriptor) => ({
		name: descriptor.name,
		title: descriptor.title,
		description: descriptor.description,
		annotations: { readOnlyHint: true },
		inputSchema: descriptor.inputSchema,
	}));
}

const captureOrganization: McpOrganizationTools = {
	async listProjects() {
		return {};
	},
	async client() {
		throw new Error("Capture must not invoke tools");
	},
};

export function captureCoreTools(): readonly CapturedToolDescriptor[] {
	return captureRegisteredTools((server, record) =>
		registerQuotumTools(
			server,
			{
				organization: captureOrganization,
				log: () => {},
			},
			record,
		),
	);
}

const captureChangePort: McpChangeTools = {
	schema: z.object({}),
	async capabilities() {
		throw new Error("Capture must not invoke tools");
	},
	async inspect() {
		throw new Error("Capture must not invoke tools");
	},
	async prepare() {
		throw new Error("Capture must not invoke tools");
	},
	async get() {
		throw new Error("Capture must not invoke tools");
	},
	async list() {
		throw new Error("Capture must not invoke tools");
	},
	async cancel() {
		throw new Error("Capture must not invoke tools");
	},
};

export function captureChangeTools(): readonly CapturedToolDescriptor[] {
	return captureRegisteredTools((server, record) =>
		registerChangeTools(server, captureChangePort, () => {}, record),
	);
}

/** Materializes the real descriptor list for registration checks. */
export function captureGuidanceTools(): readonly McpGuidanceToolDescriptor[] {
	const grant: McpGuidanceGrant = {
		id: "11111111-1111-4111-8111-111111111111",
		principal_id: "22222222-2222-4222-8222-222222222222",
		organization_id: "33333333-3333-4333-8333-333333333333",
		organizationSlug: "acme",
		scopes: [MCP_READ_SCOPE, MCP_WRITE_SCOPE, MCP_MANAGEMENT_SCOPE],
		permissions: [...MCP_PERMISSIONS],
		sandbox_execution: false,
		member: {
			id: "44444444-4444-4444-8444-444444444444",
			organization_id: "33333333-3333-4333-8333-333333333333",
			principal_id: "22222222-2222-4222-8222-222222222222",
			role: "Owner",
			revision: 1,
			name: "Owner",
			slug: "acme",
			member_limit: 5,
			session_idle_timeout_minutes: 1440,
		},
	};
	const store = createSyntheticMerchantStore(syntheticMerchantConfig());
	const port: MerchantBillingPort = {
		async dispatch() {
			throw new Error("Capture must not invoke tools");
		},
	};
	const unused = async (): Promise<never> => {
		throw new Error("Capture must not invoke tools");
	};
	const management: McpGuidanceManagement = {
		listTeam: unused,
		getProvisioning: unused,
		listConnections: unused,
		readiness: unused,
		credentialStatus: unused,
		preparePromotion: unused,
	};
	return createMcpGuidanceTools({
		store,
		port,
		management,
		authorizationId: grant.id,
		tokenScopes: [MCP_READ_SCOPE, MCP_WRITE_SCOPE, MCP_MANAGEMENT_SCOPE],
		grant,
	}).descriptors;
}

export const CONSOLE_HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;
export type ConsoleMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ConsoleOpenApiOperation {
	readonly method: ConsoleMethod;
	readonly path: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads console operations only from the committed OpenAPI document, with no live requests. */
export function consoleOperationsFromOpenApi(
	document: unknown,
): readonly ConsoleOpenApiOperation[] {
	if (!isRecord(document) || !isRecord(document.paths))
		throw new Error("OpenAPI document has no path map");
	const operations: ConsoleOpenApiOperation[] = [];
	for (const [path, item] of Object.entries(document.paths)) {
		if (!path.startsWith("/api/")) continue;
		if (!isRecord(item)) throw new Error(`Invalid OpenAPI path item: ${path}`);
		for (const method of CONSOLE_HTTP_METHODS) {
			if (!(method in item) || item[method] === undefined) continue;
			if (!isRecord(item[method])) throw new Error(`Invalid OpenAPI operation: ${method} ${path}`);
			operations.push({ method: method.toUpperCase() as ConsoleMethod, path });
		}
	}
	return operations.sort(
		(left, right) => left.path.localeCompare(right.path) || left.method.localeCompare(right.method),
	);
}

/** Same /v1 -> /api/billing mapping as merchant-openapi.ts, with OpenAPI path parameters. */
export function merchantBillingConsolePath(suffix: string): string {
	if (!suffix.startsWith("/")) throw new Error(`Invalid billing suffix: ${suffix}`);
	const path = `/api/billing${suffix.startsWith("/billing-accounts/") ? "/admin" : ""}${suffix}`;
	return path.replace(/:([A-Za-z][A-Za-z0-9]*)/g, "{$1}");
}
