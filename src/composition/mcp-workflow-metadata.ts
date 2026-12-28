import type { z } from "zod";
import type { MerchantEnvironment } from "../platform/contracts";
import { type McpActionPolicy, resolveMcpActionPolicy } from "../platform/mcp/change-policy";
import type { McpManagementActionDescriptor } from "../platform/mcp/management-actions";
import { managementActions } from "../platform/mcp/management-actions";
import type { McpPermissionScope } from "../platform/mcp/permissions";
import {
	billingChangeDescriptors,
	type WebhookChangeAction,
	webhookChangeActions,
} from "./billing-change-actions";
import { isDirectExecutableAction } from "./billing-change-sandbox";

export type McpWorkflowActionSource = "billing" | "webhook" | "management";
export type McpWorkflowTargetScope = "organization" | "environment";
export interface McpWorkflowStepUpMetadata {
	readonly bodyDependent: boolean;
	readonly action: string | null;
	readonly actionsByBody?: Readonly<Record<string, string>>;
	readonly requiredIn: readonly MerchantEnvironment[];
}

export interface McpWorkflowActionMetadata {
	readonly title: string;
	readonly summary: string;
	readonly parameters: readonly string[];
	readonly impact: string;
	readonly readiness: readonly string[];
	readonly recovery: readonly string[];
	readonly nextSteps: readonly string[];
	readonly credentialAccess?: readonly string[];
}

export interface McpWorkflowActionDefinition {
	readonly action: string;
	readonly source: McpWorkflowActionSource;
	readonly scope: McpWorkflowTargetScope;
	readonly parametersSchema: z.ZodType<string[]>;
	readonly bodySchema: z.ZodType;
	readonly scopeGroup: McpPermissionScope;
	readonly metadata: McpWorkflowActionMetadata;
	readonly stepUp: McpWorkflowStepUpMetadata;
	readonly directExecutable: boolean;
	readonly management: boolean;
	readonly webhook: boolean;
	readonly resolvePolicy: (environment?: MerchantEnvironment, body?: unknown) => McpActionPolicy;
}

const commonNextStep =
	"Review the returned requestHash and status. The connected user approves or rejects proposals in the Quotum browser console. Treat the change as applied after its status confirms completion.";

function metadata(input: {
	readonly title: string;
	readonly summary: string;
	readonly parameters: readonly string[];
	readonly impact: string;
	readonly readiness?: readonly string[];
	readonly recovery?: readonly string[];
	readonly nextSteps?: readonly string[];
	readonly credentialAccess?: readonly string[];
}): McpWorkflowActionMetadata {
	return Object.freeze({
		title: input.title,
		summary: input.summary,
		parameters: Object.freeze([...input.parameters]),
		impact: input.impact,
		readiness: Object.freeze([
			...(input.readiness ?? [
				"Read the current target state with the appropriate read tool before proposing a change.",
			]),
		]),
		recovery: Object.freeze([
			...(input.recovery ?? [
				"Read the proposal with get_quotum_change or list_quotum_changes. If the reviewed state became stale, re-read the target and prepare a new proposal.",
			]),
		]),
		nextSteps: Object.freeze([...(input.nextSteps ?? [commonNextStep])]),
		...(input.credentialAccess === undefined
			? {}
			: { credentialAccess: Object.freeze([...input.credentialAccess]) }),
	});
}

const billingActionMetadata: Readonly<Record<string, McpWorkflowActionMetadata>> = {
	"pricing.execute": metadata({
		title: "Activate price books or resolve a currency",
		summary:
			"Enable web currency selection or choose a compatible historical payment currency for a mixed account.",
		parameters: [],
		impact: "Changes which web prices may be used for new purchases. Requires browser approval.",
		readiness: [
			"Inspect payment history and pending obligations. Omit both fields for project activation, or supply billingAccountId and currency for a conflict.",
		],
		recovery: ["Re-read pricing and prepare a fresh proposal when history or the catalog changes."],
	}),
	"catalog.publish": metadata({
		title: "Publish catalog revision",
		summary:
			"Publish a reviewed catalog revision for features, plans, top-ups, rate cards and gifts to this environment.",
		parameters: [],
		impact:
			"Replaces the environment's published catalog with the reviewed revision. A direct-eligible sandbox proposal can run directly when sandbox execution is enabled. Revisions that need review use browser approval and applicable step-up.",
		readiness: [
			"Read the current catalog with get_catalog, validate catalog intents with validate_catalog, and review revisions with compare_catalogs before proposing.",
			"Remap provider bindings in the browser when promoting a catalog across environments.",
		],
		recovery: [
			"If the proposal is stale or preview validation failed, re-read the published catalog revision and prepare a new catalog.publish proposal with the current expectedRevision.",
		],
		nextSteps: [
			"The connected user reviews the proposal in the Quotum browser console.",
			commonNextStep,
		],
	}),
	"contracts.publish": metadata({
		title: "Publish enterprise contract change",
		summary:
			"Publish one enterprise contract version with its plan, effective time, optional expiry and contract controls.",
		parameters: [],
		impact: "Creates or advances an enterprise contract for the contract's billing account.",
		readiness: [
			"Read the affected billing account summary, controls and contract catalog before contacting the customer about contract terms.",
		],
	}),
	"migrations.publish": metadata({
		title: "Publish catalog migration",
		summary:
			"Publish a catalog migration from one plan key and version to another for immediate or period-end application.",
		parameters: [],
		impact: "Changes which plan version governs affected subscriptions at the migration timing.",
		readiness: [
			"Read the published catalog with get_catalog and inspect affected subscriptions with get_customer_overview before proposing.",
		],
	}),
	"commercial.execute": metadata({
		title: "Execute commercial action",
		summary:
			"Execute a previewed commercial action for a billing account, such as a plan change, cancellation, refund or provider action.",
		parameters: ["billingAccountId"],
		impact:
			"Applies the previewed commercial effect to the billing account and may trigger provider-side changes.",
		readiness: [
			"Read the billing account overview, available actions and provider capabilities before previewing the commercial action.",
		],
	}),
	"controls.write": metadata({
		title: "Write spend or usage control",
		summary: "Set a spend or usage limit control on a billing account or one of its entities.",
		parameters: ["billingAccountId"],
		impact: "Changes which requests can be denied by an effective spend or usage limit.",
		readiness: [
			"Read effective controls with get_controls and current billing configuration with get_billing_configuration.",
		],
	}),
	"customers.create": metadata({
		title: "Create customer",
		summary: "Create a billing account with optional contact details and metadata.",
		parameters: ["billingAccountId"],
		impact: "Requires browser approval. Identifiers and Stripe billing details stay unchanged.",
		readiness: ["Check the account with get_customer_profile before proposing a change."],
		nextSteps: ["Approve the reviewed change in the Quotum console.", commonNextStep],
	}),
	"customers.update": metadata({
		title: "Update customer profile",
		summary: "Change selected contact fields and metadata using the current profile version.",
		parameters: ["billingAccountId"],
		impact: "Requires browser approval. Identifiers and Stripe billing details stay unchanged.",
		readiness: ["Check the account with get_customer_profile before proposing a change."],
		nextSteps: ["Approve the reviewed change in the Quotum console.", commonNextStep],
	}),
	"entities.edit": metadata({
		title: "Edit, archive or restore entity",
		summary: "Edit kind or metadata, archive an unused entity, or restore it by external ID.",
		parameters: ["billingAccountId", "externalId"],
		impact: "Requires browser approval. Identifiers and Stripe billing details stay unchanged.",
		readiness: [
			"Check the version with get_billing_configuration resource entities and includeArchived=true.",
		],
		nextSteps: ["Approve the reviewed change in the Quotum console.", commonNextStep],
	}),
	"entities.write": metadata({
		title: "Create billing entity",
		summary: "Create a billing entity under a billing account with an external id and kind.",
		parameters: ["billingAccountId"],
		impact:
			"Adds an entity record under the billing account. Direct sandbox execution applies when the entity is new in the reviewed snapshot.",
		readiness: [
			"Read existing entities with get_billing_configuration resource entities before proposing a new externalId.",
		],
		nextSteps: [
			"The connected user reviews the proposal in the Quotum browser console.",
			commonNextStep,
		],
	}),
	"grants.create": metadata({
		title: "Create operator grant",
		summary: "Create an operator grant that allocates feature quantities to a billing account.",
		parameters: ["billingAccountId"],
		impact: "Adds a granted allocation that can increase the account's available balance.",
		readiness: [
			"Read balances with get_balance and existing grants with get_billing_configuration resource grants.",
		],
	}),
	"grants.revoke": metadata({
		title: "Revoke operator grant",
		summary: "Revoke an operator grant from a billing account and remove its remaining allocation.",
		parameters: ["billingAccountId", "grantId"],
		impact: "Reduces available grant allocation and can affect entitlement balances.",
		readiness: [
			"Read existing grants with get_billing_configuration resource grants and verify the grant belongs to this account.",
		],
	}),
	"debits.create": metadata({
		title: "Create administrative debit",
		summary: "Apply an administrative debit against a billing account's feature balance.",
		parameters: ["billingAccountId"],
		impact: "Reduces available balance for the debited feature.",
		readiness: [
			"Read current balances with get_balance and debits with get_billing_configuration resource debits.",
		],
	}),
	"trials.start": metadata({
		title: "Start trial",
		summary: "Start a trial grant for a billing account and feature set.",
		parameters: ["billingAccountId"],
		impact: "Creates trial entitlement and time-limited access for the billing account.",
		readiness: [
			"Read current trials with get_billing_configuration resource trials and account overview before starting another.",
		],
	}),
	"trials.end": metadata({
		title: "End trial",
		summary: "End an active trial for a billing account.",
		parameters: ["billingAccountId", "trialId"],
		impact: "Terminates trial entitlement for the account.",
		readiness: [
			"Read trials with get_billing_configuration resource trials and confirm the exact trialId.",
		],
	}),
	"alerts.create": metadata({
		title: "Create usage alert",
		summary: "Create a usage or spend threshold alert for a billing account or entity.",
		parameters: ["billingAccountId"],
		impact: "Adds a configured alert that notifies when the threshold is reached.",
		readiness: ["Read alerts with get_billing_configuration resource alerts and current controls."],
	}),
	"topups.write": metadata({
		title: "Configure automatic top-up",
		summary: "Set a billing account's automatic top-up policy, amount and trigger.",
		parameters: ["billingAccountId"],
		impact:
			"Changes automatic top-up behavior and may charge the configured payment method when triggered after the change takes effect.",
		readiness: [
			"Read the top-up policy with get_billing_configuration resource topups and inspect payment readiness before proposing.",
		],
	}),
	"topups.reset": metadata({
		title: "Reset automatic top-up policy",
		summary: "Reset an automatic top-up policy's failure and retry state.",
		parameters: ["billingAccountId", "policyId"],
		impact: "Clears the policy's failed state so future top-ups can be attempted again.",
		readiness: [
			"Read top-up configuration with get_billing_configuration resource topups and confirm the exact policyId.",
		],
	}),
	"licenses.assign": metadata({
		title: "Assign license",
		summary: "Assign a quantity from a license pool to a billing account entity.",
		parameters: ["billingAccountId"],
		impact: "Adds a license assignment and consumes pool capacity.",
		readiness: [
			"Read license pools with get_billing_configuration resource licenses and confirm entity and pool ids.",
		],
	}),
	"licenses.release": metadata({
		title: "Release license assignment",
		summary: "Release a license assignment from a billing account entity.",
		parameters: ["billingAccountId", "assignmentId"],
		impact: "Removes the license assignment and returns capacity to its pool.",
		readiness: [
			"Read licenses with get_billing_configuration resource licenses and confirm the exact assignmentId.",
		],
	}),
	"contracts.terminate": metadata({
		title: "Terminate enterprise contract",
		summary: "Terminate an enterprise contract for a billing account.",
		parameters: ["billingAccountId", "contractId"],
		impact: "Ends contract-specific pricing and controls at the termination semantics.",
		readiness: [
			"Read contracts with get_billing_configuration resource contracts and confirm the exact contractId.",
		],
	}),
	"promotions.create": metadata({
		title: "Create promotion",
		summary: "Create a promotion definition with its terms and applicability.",
		parameters: [],
		impact: "Adds a new promotion that can later receive codes and redemptions.",
		readiness: [
			"Read existing promotions with get_billing_configuration resource promotions before creating another.",
		],
	}),
	"promotions.apple-offers.link": metadata({
		title: "Link Apple offer to promotion",
		summary: "Link an Apple offer to an existing promotion.",
		parameters: ["promotionKey"],
		impact: "Associates the Apple offer with the promotion's App Store redemption flow.",
		readiness: [
			"Read the promotion with get_billing_configuration resource promotions.detail and inspect Apple offer configuration.",
		],
	}),
	"promotions.apple-offers.retire": metadata({
		title: "Retire Apple offer",
		summary: "Retire a linked Apple offer from a promotion.",
		parameters: ["promotionKey", "offerId"],
		impact: "Stops new App Store redemptions from using that Apple offer.",
		readiness: ["Read the promotion detail and confirm the exact promotionKey and offerId."],
	}),
	"promotions.archive": metadata({
		title: "Archive promotion",
		summary: "Archive a promotion so it is no longer available for new redemptions.",
		parameters: ["promotionKey"],
		impact: "Makes the promotion inactive for future redemption and preserves history.",
		readiness: [
			"Read the promotion detail and check active codes and redemptions before archiving.",
		],
	}),
	"promotions.terms.update": metadata({
		title: "Update promotion terms",
		summary: "Update the terms of an existing promotion.",
		parameters: ["promotionKey"],
		impact: "Changes eligibility, duration or discount semantics for future redemptions.",
		readiness: [
			"Read the promotion detail and current terms with get_billing_configuration resource promotions.detail.",
		],
	}),
	"promotions.sync": metadata({
		title: "Sync promotion with provider",
		summary: "Sync a promotion's definition with its connected provider.",
		parameters: ["promotionKey"],
		impact:
			"Pushes promotion state changes to the provider and may affect provider-side availability.",
		readiness: ["Read promotion detail and provider capability status before syncing."],
	}),
	"promotions.codes.add": metadata({
		title: "Add promotion codes",
		summary: "Add one or more redemption codes to a promotion.",
		parameters: ["promotionKey"],
		impact: "Creates new codes that can be redeemed for the promotion.",
		readiness: [
			"Read existing codes with get_billing_configuration resource promotions.codes and avoid duplicate code values.",
		],
	}),
	"promotions.codes.generate": metadata({
		title: "Generate single-use promotion codes",
		summary:
			"Generate 1 to 10,000 random codes under one promotion. Include createPromotion only for a new offer.",
		parameters: ["promotionKey"],
		impact: "One change creates the whole batch. Each code has one total use across all customers.",
		readiness: [
			"Check the promotion, product or plan, discount, expiry and optional prefix. Leave hostedCheckoutEnabled off for codes collected by your backend.",
			"After completion, use the batchId from the receipt to download the CSV in the console or page promotions.codes with query.batchId in get_billing_configuration.",
		],
	}),
	"promotions.codes.deactivate": metadata({
		title: "Deactivate promotion code",
		summary: "Deactivate one promotion redemption code.",
		parameters: ["promotionKey", "codeId"],
		impact: "Stops future redemptions of the deactivated code.",
		readiness: ["Read promotion codes and confirm the exact promotionKey and codeId."],
	}),
	"promotions.redemptions.revoke": metadata({
		title: "Revoke promotion redemption",
		summary: "Revoke a previously applied promotion redemption.",
		parameters: ["redemptionId"],
		impact: "Reverses the promotion's applied benefit for that redemption.",
		readiness: [
			"Read redemptions with get_billing_configuration resource promotions.redemptions and confirm the redemptionId.",
		],
	}),
	"promotions.redeem": metadata({
		title: "Redeem promotion code",
		summary: "Redeem a promotion code for a billing account.",
		parameters: ["billingAccountId"],
		impact: "Applies the promotion's benefit to the billing account.",
		readiness: ["Read the billing account overview and the promotion code before redeeming."],
	}),
	"usage.correct": metadata({
		title: "Correct usage event",
		summary: "Correct a recorded usage event for a billing account.",
		parameters: ["billingAccountId", "usageEventId"],
		impact:
			"Adjusts recorded usage and can change balances or charges. Requires verification to approve or enable Auto in every environment.",
		readiness: [
			"Read the usage event with get_usage_operation or list_usage_events and confirm the exact event and correction.",
		],
	}),
	"events.replay": metadata({
		title: "Replay stored event",
		summary: "Replay a stored billing event to projections for recovery.",
		parameters: ["eventId"],
		impact:
			"Queues recovery work and may re-deliver projection state. Requires verification to approve or enable Auto.",
		readiness: [
			"Read the event with get_store_event and check projection state with list_projection_jobs before replaying.",
		],
	}),
	"projections.retry": metadata({
		title: "Retry projection job",
		summary: "Retry a failed projection job for delivery recovery.",
		parameters: ["jobId"],
		impact:
			"Requeues projection delivery for the job's customer. Requires verification to approve or enable Auto.",
		readiness: ["Read the job with list_projection_jobs and confirm it is failed before retrying."],
	}),
};

const webhookActionMetadata: Readonly<Record<string, McpWorkflowActionMetadata>> = {
	"webhooks.endpoints.create": metadata({
		title: "Create webhook endpoint",
		summary:
			"Create a webhook endpoint with an HTTPS destination, event types and optional description. Signing secrets are shown in the browser review.",
		parameters: [],
		impact: "Adds a destination that will receive signed domain event deliveries.",
		readiness: [
			"Read existing endpoints with list_webhook_endpoints and webhook event types before adding a destination.",
		],
		nextSteps: [
			"The connected user finishes in the browser and copies the signing secret there.",
			commonNextStep,
		],
	}),
	"webhooks.endpoints.update": metadata({
		title: "Update webhook endpoint",
		summary: "Update a webhook endpoint's URL, description, event types or enabled flag.",
		parameters: ["endpointId"],
		impact: "Changes where and which signed events are delivered to the endpoint.",
		readiness: [
			"Read the endpoint with get_webhook_endpoint and list_webhook_endpoints before updating it.",
		],
	}),
	"webhooks.endpoints.delete": metadata({
		title: "Delete webhook endpoint",
		summary: "Delete one webhook endpoint from the environment.",
		parameters: ["endpointId"],
		impact: "Stops all future deliveries to the deleted endpoint.",
		readiness: ["Read the endpoint with get_webhook_endpoint and confirm the exact endpointId."],
	}),
	"webhooks.endpoints.rotate-secret": metadata({
		title: "Rotate webhook endpoint secret",
		summary: "Rotate the signing secret for one webhook endpoint.",
		parameters: ["endpointId"],
		impact:
			"Issues a new signing secret for the endpoint. The new secret is disclosed in the browser review and omitted from MCP results.",
		readiness: [
			"Read the endpoint with get_webhook_endpoint and prepare the receiver to accept the rotated secret before approval.",
		],
		nextSteps: [
			"The connected user finishes in the browser and stores the new secret securely.",
			commonNextStep,
		],
	}),
	"webhooks.endpoints.test": metadata({
		title: "Send test webhook event",
		summary: "Send a test event to an enabled webhook endpoint.",
		parameters: ["endpointId"],
		impact: "Makes an outbound HTTP delivery attempt to the endpoint's configured destination.",
		readiness: [
			"Read the endpoint with get_webhook_endpoint and confirm it is enabled and its receiver is ready.",
		],
	}),
	"webhooks.endpoints.replay": metadata({
		title: "Replay webhook events",
		summary: "Replay webhook events in a bounded time window to an endpoint.",
		parameters: ["endpointId"],
		impact:
			"Queues outbound event deliveries to the endpoint for the selected window and event types.",
		readiness: [
			"Read the endpoint detail and recent deliveries with list_webhook_deliveries before replaying.",
		],
	}),
	"webhooks.deliveries.retry": metadata({
		title: "Retry webhook delivery",
		summary: "Retry one failed webhook delivery.",
		parameters: ["deliveryId"],
		impact: "Queues a new outbound attempt for the failed delivery.",
		readiness: [
			"Read deliveries with list_webhook_deliveries and confirm the exact deliveryId is failed and its endpoint is enabled.",
		],
	}),
};

const managementActionMetadata: Readonly<Record<string, McpWorkflowActionMetadata>> = {
	"projects.create": metadata({
		title: "Create project",
		summary: "Create a project in this organization and start provisioning its environments.",
		parameters: [],
		impact:
			"Adds a logical project and starts provisioning both environments. Consumes one organization project slot.",
		readiness: [
			"Read the organization and its projects with get_organization and list_projects, and choose an unused projectKey.",
			"Check the organization's project limit before requesting a new project.",
		],
		recovery: [
			"If provisioning stops, read the operation with get_provisioning_operation and prepare a projects.retry change when it is retryable.",
		],
		nextSteps: [
			"After completion, poll get_provisioning_operation or list_projects until the project environments are active.",
			commonNextStep,
		],
	}),
	"projects.retry": metadata({
		title: "Retry project provisioning",
		summary: "Retry provisioning for a project operation in this organization.",
		parameters: ["operationId"],
		impact: "Re-runs provisioning steps for a retryable operation.",
		readiness: [
			"Read the operation with get_provisioning_operation and confirm it is retryable and belongs to this organization.",
		],
	}),
	"team.invitations.create": metadata({
		title: "Invite organization member",
		summary: "Invite an email address to join this organization with a role.",
		parameters: [],
		impact: "Sends an organization invitation email and reserves a pending team seat.",
		readiness: [
			"Read the team with list_team to check existing members, pending invitations and seat limits.",
		],
	}),
	"team.invitations.resend": metadata({
		title: "Resend organization invitation",
		summary:
			"Replace an existing invitation with a fresh link and email, optionally updating its role.",
		parameters: ["invitationId"],
		impact: "Invalidates the previous invitation link and sends a new invitation email.",
		readiness: [
			"Read the team with list_team and confirm the exact invitationId and intended role.",
		],
	}),
	"team.invitations.revoke": metadata({
		title: "Revoke organization invitation",
		summary: "Revoke a pending invitation in this organization.",
		parameters: ["invitationId"],
		impact: "Prevents the invitation link from being accepted.",
		readiness: ["Read the team with list_team and confirm the exact invitationId."],
	}),
	"team.members.update": metadata({
		title: "Update organization member",
		summary: "Change an organization member's role or active/suspended/removed status.",
		parameters: ["memberId"],
		impact: "Changes the member's effective permissions or access to the organization.",
		readiness: [
			"Read the team with list_team and confirm the exact memberId, target role/status and seat limit impact.",
		],
	}),
	"organizations.session-timeout.update": metadata({
		title: "Update organization session timeout",
		summary: "Change the console idle session timeout for members of this organization.",
		parameters: [],
		impact:
			"Changes the console idle timeout for console members of this organization. The shortest timeout across active organizations wins. Shortening it can expire console sessions and it does not change MCP OAuth grants.",
		readiness: [
			"Read the current idleTimeoutMinutes and team state with list_team before proposing.",
			"Choose one of the supported values: 15, 30, 60, 240, 480, 720, 1440, 4320 or 10080 minutes.",
		],
		recovery: [
			"If the reviewed timeout is stale or rejected, read list_team again and prepare a new organizations.session-timeout.update proposal with the current idleTimeoutMinutes.",
		],
		nextSteps: [
			"The connected user reviews and approves the proposal in the Quotum browser console.",
			"The timeout applies to console members of this organization. The shortest timeout across active organizations wins.",
			"Shortening it can expire console sessions and it does not change MCP OAuth grants.",
			commonNextStep,
		],
	}),
	"credentials.rotate": metadata({
		title: "Rotate environment API credential",
		summary:
			"Issue a new environment API credential at the selected access level (full or read_only).",
		parameters: [],
		impact:
			"Issues or replaces a live environment API credential. Credential material is delivered in the browser review and omitted from MCP results.",
		credentialAccess: ["full", "read_only"],
		readiness: [
			"Read credential status with get_credential_status and confirm which access level is intended before proposing.",
			"Prepare a secure secret store for the new credential. The browser review provides the credential material.",
		],
		nextSteps: [
			"The connected user finishes in Quotum. Copy the issued credential in the browser and store it securely.",
			commonNextStep,
		],
	}),
	"credentials.revoke": metadata({
		title: "Revoke read-only API credential",
		summary: "Revoke the environment's read-only API credential.",
		parameters: [],
		impact: "Immediately invalidates the environment's read-only credential.",
		credentialAccess: ["read_only"],
		readiness: [
			"Read credential status with get_credential_status and confirm the read-only key is live before revoking.",
		],
	}),
	"connections.validate": metadata({
		title: "Validate connection",
		summary: "Validate a connection draft or active version against its provider.",
		parameters: ["kind", "versionId"],
		impact:
			"Makes a provider validation call for the connection version and refreshes its validation state.",
		readiness: [
			"Read connections with list_connections and confirm the exact kind and versionId.",
			"For connections that require provider event verification, verify event delivery before enabling.",
		],
	}),
	"connections.commit": metadata({
		title: "Commit connection version",
		summary: "Activate a validated connection version in the environment.",
		parameters: ["kind", "versionId"],
		impact:
			"Switches the environment to the validated connection version and increments its revision.",
		readiness: [
			"Read connections with list_connections and verify the draft is freshly validated with no blockers.",
			"Connections that require provider event verification need verified delivery before commit.",
		],
	}),
	"connections.disable": metadata({
		title: "Disable connection",
		summary: "Disable an environment connection at the expected revision.",
		parameters: ["kind"],
		impact: "Stops the connection from serving billing or projection work until re-enabled.",
		readiness: [
			"Read connections with list_connections and use the current connection revision as expectedRevision.",
		],
	}),
};

function requireMetadata(
	action: string,
	table: Readonly<Record<string, McpWorkflowActionMetadata>>,
): McpWorkflowActionMetadata {
	const found = table[action];
	if (!found) throw new Error(`Missing MCP workflow metadata for action ${action}`);
	return found;
}

const environments: readonly MerchantEnvironment[] = ["sandbox", "production"];

function requiredStepUpEnvironments(
	policyFor: (environment: MerchantEnvironment) => { readonly sensitive: boolean },
): readonly MerchantEnvironment[] {
	return Object.freeze(environments.filter((environment) => policyFor(environment).sensitive));
}

function defineBillingAction(
	descriptor: (typeof billingChangeDescriptors)[number],
): McpWorkflowActionDefinition {
	const isWebhook = "permission" in descriptor;
	const action = descriptor.action;
	const policyFor = (environment: MerchantEnvironment) =>
		resolveMcpActionPolicy({
			registry: "billing",
			descriptor,
			target: { environment },
		});
	const sandboxPolicy = policyFor("sandbox");
	const stepUpAction =
		typeof sandboxPolicy.stepUpAction === "string" ? sandboxPolicy.stepUpAction : null;
	const requiredIn = requiredStepUpEnvironments(policyFor);
	const stepUp: McpWorkflowStepUpMetadata = Object.freeze({
		bodyDependent: false,
		action: stepUpAction,
		requiredIn,
	});
	const table = isWebhook ? webhookActionMetadata : billingActionMetadata;
	return {
		action,
		source: isWebhook ? "webhook" : "billing",
		scope: "environment",
		parametersSchema: descriptor.parameters,
		bodySchema: descriptor.body,
		scopeGroup: sandboxPolicy.permissionScope,
		metadata: requireMetadata(action, table),
		stepUp,
		directExecutable: isDirectExecutableAction(action),
		management: false,
		webhook: isWebhook,
		resolvePolicy: (environment?: MerchantEnvironment) =>
			resolveMcpActionPolicy({
				registry: "billing",
				descriptor,
				...(environment === undefined ? {} : { target: { environment } }),
			}),
	};
}

function defineManagementAction(
	descriptor: McpManagementActionDescriptor,
): McpWorkflowActionDefinition {
	const action = descriptor.action;
	const scope = descriptor.target;
	const isEnvironment = scope === "environment";
	const policyFor = (environment?: MerchantEnvironment) =>
		resolveMcpActionPolicy({
			registry: "management",
			descriptor,
			...(isEnvironment && environment !== undefined ? { target: { environment } } : {}),
		});
	const sandboxPolicy = isEnvironment ? policyFor("sandbox") : policyFor();
	const bodyDependent = isEnvironment && typeof descriptor.stepUpAction === "function";
	const sampleAction = isEnvironment
		? typeof descriptor.stepUpAction === "function"
			? policyFor("sandbox").stepUpAction
			: sandboxPolicy.stepUpAction
		: null;
	const actionsByBody =
		action === "credentials.rotate"
			? Object.freeze({
					full: "credentials.rotate",
					read_only: "credentials.rotate_read_only",
				})
			: undefined;
	const requiredIn = isEnvironment ? requiredStepUpEnvironments(policyFor) : [];
	const stepUp: McpWorkflowStepUpMetadata = Object.freeze({
		bodyDependent,
		action: bodyDependent
			? "body-dependent"
			: typeof sampleAction === "string"
				? sampleAction
				: null,
		...(actionsByBody === undefined ? {} : { actionsByBody }),
		requiredIn,
	});
	return {
		action,
		source: "management",
		scope,
		parametersSchema: descriptor.parameters,
		bodySchema: descriptor.body,
		scopeGroup: sandboxPolicy.permissionScope,
		metadata: requireMetadata(action, managementActionMetadata),
		stepUp,
		directExecutable: false,
		management: true,
		webhook: false,
		resolvePolicy: (environment?: MerchantEnvironment, body?: unknown) =>
			resolveMcpActionPolicy({
				registry: "management",
				descriptor,
				...(environment === undefined ? {} : { target: { environment } }),
				...(body === undefined ? {} : { body }),
			}),
	};
}

function definitionList(): readonly McpWorkflowActionDefinition[] {
	const definitions: McpWorkflowActionDefinition[] = [];
	for (const descriptor of billingChangeDescriptors) {
		if ("permission" in descriptor) {
			const webhook: WebhookChangeAction = descriptor;
			if (!webhookChangeActions.includes(webhook))
				throw new Error(`Unexpected webhook descriptor ${descriptor.action}`);
		}
		definitions.push(defineBillingAction(descriptor));
	}
	for (const descriptor of managementActions) definitions.push(defineManagementAction(descriptor));
	const seen = new Set<string>();
	for (const definition of definitions) {
		if (seen.has(definition.action))
			throw new Error(`Duplicate MCP workflow action ${definition.action}`);
		seen.add(definition.action);
	}
	return Object.freeze(definitions);
}

/** All known typed mutation actions, in descriptor order, without any request authority. */
export const mcpWorkflowActions: readonly McpWorkflowActionDefinition[] = definitionList();

export const mcpWorkflowActionByName: ReadonlyMap<string, McpWorkflowActionDefinition> = new Map(
	mcpWorkflowActions.map((definition) => [definition.action, definition] as const),
);

/** Selects the configured actions for one adapter. `undefined` keeps descriptor defaults. */
export function configuredWorkflowActions(input: {
	readonly managementEnabled?: boolean;
	readonly actions?: readonly (string | { readonly action: string })[];
}): readonly McpWorkflowActionDefinition[] {
	const requested =
		input.actions === undefined
			? null
			: new Set(input.actions.map((item) => (typeof item === "string" ? item : item.action)));
	return mcpWorkflowActions.filter((definition) => {
		if (definition.management) {
			if (requested !== null) {
				if (!requested.has(definition.action)) return false;
				return input.managementEnabled !== false;
			}
			return input.managementEnabled === true;
		}
		if (requested !== null) return requested.has(definition.action);
		return true;
	});
}
