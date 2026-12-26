import type { MerchantEnvironment } from "../platform/contracts";
import {
	MCP_AUTO_SCOPE,
	MCP_SANDBOX_EXECUTE_SCOPE,
	MCP_WRITE_SCOPE,
} from "../platform/mcp/permissions";
import { alwaysNeedsPickup } from "../platform/mcp/preferences";
import { boundedText } from "./mcp-workflow-guards";
import type { McpWorkflowActionDefinition } from "./mcp-workflow-metadata";
import { autoForAction, type McpWorkflowPermissionSnapshot } from "./mcp-workflow-policy";
import { prepareChangeSchemaForAction } from "./mcp-workflow-schemas";
import type { SanitizedChangeView } from "./mcp-workflow-views";

function actionPermissionInfo(
	definition: McpWorkflowActionDefinition,
	environments: readonly MerchantEnvironment[],
) {
	if (definition.scope === "organization") {
		const policy = definition.resolvePolicy();
		return {
			permissions: { organization: policy.permission },
			permission: policy.permission,
			capability: policy.capability,
			permittedEnvironments: [] as const,
			organization: {
				permission: policy.permission,
				capability: policy.capability,
				scope: policy.permissionScope,
			},
		};
	}
	const permittedEnvironments = environments.map((environment) => {
		const policy = definition.resolvePolicy(environment);
		return {
			environment,
			permission: policy.permission,
			capability: policy.capability,
			scope: policy.permissionScope,
			stepUpRequired: policy.sensitive,
		};
	});
	return {
		permissions: Object.fromEntries(
			permittedEnvironments.map((item) => [item.environment, item.permission]),
		),
		permittedEnvironments,
	};
}

function stepUpPolicy(
	definition: McpWorkflowActionDefinition,
	environments: readonly MerchantEnvironment[],
) {
	const byEnvironment =
		definition.scope === "environment"
			? Object.fromEntries(
					environments.map((environment) => [
						environment,
						definition.stepUp.requiredIn.includes(environment),
					]),
				)
			: undefined;
	const values = environments.map(
		(environment) =>
			definition.scope === "environment" && definition.stepUp.requiredIn.includes(environment),
	);
	const required =
		definition.scope === "organization" || values.length === 0
			? false
			: values.every(Boolean)
				? true
				: values.some(Boolean)
					? null
					: false;
	const requiredIn =
		definition.scope === "environment"
			? environments.filter((environment) => definition.stepUp.requiredIn.includes(environment))
			: [];
	const description =
		definition.scope === "organization"
			? "No step-up applies to organization actions."
			: required === true
				? definition.stepUp.bodyDependent
					? "Step-up applies in every permitted environment and depends on body.access."
					: "Step-up applies in every permitted environment."
				: required === null
					? definition.stepUp.bodyDependent
						? `Step-up applies in ${requiredIn.join(", ")} and depends on body.access.`
						: `Step-up applies in ${requiredIn.join(", ")}.`
					: "No step-up applies in the permitted environments.";
	return {
		bodyDependent: definition.stepUp.bodyDependent,
		action: definition.stepUp.action,
		...(definition.stepUp.actionsByBody === undefined
			? {}
			: { actionsByBody: definition.stepUp.actionsByBody }),
		required,
		requiredIn: [...requiredIn],
		...(byEnvironment === undefined ? {} : { byEnvironment }),
		description,
	};
}

function directExecutionPolicy(
	definition: McpWorkflowActionDefinition,
	environments: readonly MerchantEnvironment[],
	snapshot: McpWorkflowPermissionSnapshot,
	availableOverride?: boolean,
) {
	const eligible =
		definition.directExecutable &&
		definition.scope === "environment" &&
		environments.includes("sandbox");
	const available = availableOverride ?? (eligible && snapshot.sandboxExecution);
	return {
		eligible,
		eligibleEnvironments: eligible ? (["sandbox"] as const) : ([] as const),
		available,
		tool: available ? "execute_quotum_change" : null,
		requiresScopes: eligible
			? ([MCP_WRITE_SCOPE, MCP_SANDBOX_EXECUTE_SCOPE] as const)
			: ([] as const),
		decidingField: "directEligible" as const,
	};
}

function autoPolicy(
	definition: McpWorkflowActionDefinition,
	environments: readonly MerchantEnvironment[],
	view?: SanitizedChangeView,
) {
	const pickup = view?.pickupRequired === true;
	const confirmed = !!view;
	const available = confirmed
		? view.directEligible === true
		: !alwaysNeedsPickup(definition.action);
	const mode = confirmed ? "auto" : "conditional";
	const approvalRequired = confirmed ? false : null;
	const description = pickup
		? "Give approvalUrl to the connected user so they can finish and collect the one-time result in Quotum."
		: confirmed
			? "Use execute_quotum_change with this proposal's id and requestHash."
			: "Auto is configured for this action on at least one target. Check the prepared proposal for the exact inputs and target.";
	const permissionScope = definition.resolvePolicy(environments[0]).permissionScope;
	return {
		mode,
		approvalRequired,
		browserApprovalRequired: approvalRequired,
		mcpCanApprove: false,
		description,
		approver: null,
		directExecution: {
			eligible: available,
			available,
			tool: available ? "execute_quotum_change" : null,
			requiresScopes: [permissionScope, MCP_AUTO_SCOPE],
			decidingField: "directEligible",
			...(view ? { status: view.status, directEligible: view.directEligible } : {}),
		},
		stepUp: confirmed
			? { required: false, requiredIn: [], description: "No additional verification is required." }
			: stepUpPolicy(definition, environments),
		byEnvironment: environments.map((environment) => ({
			environment,
			approvalRequired,
			approvalMode: mode,
			directExecutionAvailable: available,
			stepUpRequired: !confirmed && definition.stepUp.requiredIn.includes(environment),
		})),
	};
}

function approvalPolicyForAction(
	definition: McpWorkflowActionDefinition,
	permitted: readonly MerchantEnvironment[],
	snapshot: McpWorkflowPermissionSnapshot,
) {
	// Permissions span environments. An Auto setting belongs to one project instance.
	const environments =
		definition.scope === "environment" && snapshot.auto && snapshot.targetEnvironment
			? [snapshot.targetEnvironment]
			: permitted;
	if (autoForAction(snapshot, definition)) {
		const policy = autoPolicy(definition, environments);
		return snapshot.targetEnvironment ? policy : { ...policy, byEnvironment: undefined };
	}
	const stepUp = stepUpPolicy(definition, environments);
	const directExecution = directExecutionPolicy(definition, environments, snapshot);
	const byEnvironment =
		definition.scope === "environment"
			? environments.map((environment) => {
					const directAvailable =
						definition.directExecutable && environment === "sandbox" && snapshot.sandboxExecution;
					return {
						environment,
						approvalRequired: directAvailable ? null : true,
						approvalMode: directAvailable ? "conditional" : "browser",
						directExecutionAvailable: directAvailable,
						stepUpRequired: definition.stepUp.requiredIn.includes(environment),
					};
				})
			: undefined;
	const approvalRequired =
		definition.scope === "organization"
			? true
			: (byEnvironment ?? []).some((entry) => entry.approvalRequired === null)
				? null
				: true;
	const mode = approvalRequired === null ? "conditional" : "browser";
	const description =
		definition.scope === "organization"
			? "The connected user approves or rejects this action in the Quotum browser console. No step-up applies."
			: approvalRequired === null
				? environments.includes("production")
					? "A pending sandbox proposal can run directly when its directEligible value is true. Production proposals require browser approval and applicable step-up."
					: "A pending sandbox proposal can run directly when its directEligible value is true. The connected user can review it in the Quotum browser console."
				: "The connected user approves or rejects this action in the Quotum browser console.";
	return {
		mode,
		approvalRequired,
		browserApprovalRequired: approvalRequired,
		approver: "The connected user approves or rejects proposals in the Quotum browser console.",
		mcpCanApprove: false,
		description,
		directExecution,
		stepUp,
		...(byEnvironment === undefined ? {} : { byEnvironment }),
	};
}

function approvalPolicyForView(
	definition: McpWorkflowActionDefinition,
	view: SanitizedChangeView,
	snapshot: McpWorkflowPermissionSnapshot,
) {
	const targetEnvironment = view.scope.kind === "merchant" ? view.scope.environment : undefined;
	const environments = targetEnvironment === undefined ? [] : [targetEnvironment];
	const stepUp = stepUpPolicy(definition, environments);
	const pending = view.status === "pending";
	if (pending && snapshot.auto && (view.directEligible || view.pickupRequired))
		return autoPolicy(definition, environments, view);
	const directAvailable =
		pending &&
		definition.directExecutable &&
		definition.scope === "environment" &&
		view.scope.kind === "merchant" &&
		view.scope.environment === "sandbox" &&
		snapshot.sandboxExecution &&
		view.directEligible === true;
	const directExecution = {
		...directExecutionPolicy(definition, environments, snapshot, directAvailable),
		status: view.status,
		...(view.directEligible === undefined ? {} : { directEligible: view.directEligible }),
	};
	const approvalRequired = pending ? (directAvailable ? null : true) : false;
	const mode = !pending ? "none" : directAvailable ? "conditional" : "browser";
	const description = !pending
		? "This change is no longer pending approval."
		: directAvailable
			? "This pending sandbox proposal has directEligible true. execute_quotum_change can apply it with its id and requestHash. The connected user can review it in the Quotum browser console."
			: stepUp.required === true
				? "The connected user reviews and approves or rejects this pending proposal in the Quotum browser console. Step-up applies."
				: "The connected user reviews and approves or rejects this pending proposal in the Quotum browser console.";
	const byEnvironment =
		targetEnvironment === undefined
			? undefined
			: [
					{
						environment: targetEnvironment,
						approvalRequired,
						approvalMode: mode,
						directExecutionAvailable: directAvailable,
						stepUpRequired: stepUp.required === true,
					},
				];
	return {
		mode,
		approvalRequired,
		browserApprovalRequired: approvalRequired === true,
		approver: "The connected user approves or rejects proposals in the Quotum browser console.",
		mcpCanApprove: false,
		description,
		directExecution,
		stepUp,
		...(byEnvironment === undefined ? {} : { byEnvironment }),
	};
}

function changeNextSteps(
	view: SanitizedChangeView,
	policy: ReturnType<typeof approvalPolicyForView>,
): readonly string[] {
	const directAvailable = policy.directExecution.available;
	const stepUpRequired = policy.stepUp.required === true;
	switch (view.status) {
		case "pending": {
			const cancelStep = "Use cancel_quotum_change with this change id to withdraw the proposal.";
			if (policy.mode === "auto") return [policy.description, cancelStep];
			if (directAvailable) {
				const browserReview = stepUpRequired
					? "Optionally, the connected user can review and approve or reject the proposal in the Quotum browser console and complete any required step-up."
					: "Optionally, the connected user can review and approve or reject the proposal in the Quotum browser console.";
				return [
					`Call execute_quotum_change with this unchanged proposal's id ${view.id} and requestHash ${view.requestHash} only if direct execution is intended.`,
					browserReview,
					cancelStep,
				];
			}
			const steps = [
				"Ask the connected user to review and approve or reject this proposal in the Quotum browser console.",
			];
			if (stepUpRequired)
				steps.push("The connected user completes any required step-up during browser review.");
			steps.push(cancelStep);
			return steps;
		}
		case "applying":
			return ["The change is applying. Read get_quotum_change for updated status."];
		case "needs_review":
			return ["The outcome needs review. Read the target state before preparing another proposal."];
		case "completed":
			return ["The change completed. Read get_quotum_change for the recorded result."];
		case "stale":
			return ["The reviewed state changed. Read the target again and prepare a new proposal."];
		case "failed":
			return [
				"The change failed. Read get_quotum_change for status and prepare a new proposal if needed.",
			];
		default:
			return ["Prepare a new proposal if still needed."];
	}
}

export function decorateChangeView(input: {
	readonly view: SanitizedChangeView;
	readonly definition: McpWorkflowActionDefinition;
	readonly snapshot: McpWorkflowPermissionSnapshot;
}) {
	const approvalPolicy = approvalPolicyForView(input.definition, input.view, input.snapshot);
	return {
		...input.view,
		approvalPolicy,
		nextSteps: changeNextSteps(input.view, approvalPolicy),
	};
}

export function mutationDetail(input: {
	readonly definition: McpWorkflowActionDefinition;
	readonly environments: readonly MerchantEnvironment[];
	readonly snapshot: McpWorkflowPermissionSnapshot;
}): Record<string, unknown> {
	const { definition, environments, snapshot } = input;
	const metadata = definition.metadata;
	const permissionInfo = actionPermissionInfo(definition, environments);
	const approvalPolicy = approvalPolicyForAction(definition, environments, snapshot);
	const nextSteps = autoForAction(snapshot, definition)
		? [approvalPolicy.description]
		: [
				...metadata.nextSteps,
				...(approvalPolicy.directExecution.available
					? [
							"A pending sandbox proposal can use execute_quotum_change when its directEligible value is true.",
						]
					: []),
			];
	return {
		action: definition.action,
		kind: "mutation" as const,
		source: definition.source,
		title: metadata.title,
		summary: metadata.summary,
		callingTool: "prepare_quotum_change",
		scope: definition.scope,
		target:
			definition.scope === "organization"
				? { kind: "organization" as const }
				: {
						kind: "environment" as const,
						projectKey: "required",
						environment: "required",
					},
		parameters: [...metadata.parameters],
		scopeGroup: definition.scopeGroup,
		...permissionInfo,
		policy: {
			role: snapshot.role,
			writesEnabled: snapshot.writesEnabled,
			managementEnabled: snapshot.managementEnabled,
			sandboxExecution: snapshot.sandboxExecution,
			available: true,
			...(definition.scope === "organization"
				? { allowedOrganization: true }
				: { allowedEnvironments: [...environments] }),
		},
		impact: metadata.impact,
		approvalRequired: approvalPolicy.approvalRequired,
		approvalMode: approvalPolicy.mode,
		browserApprovalRequired: approvalPolicy.browserApprovalRequired,
		directExecution: approvalPolicy.directExecution,
		stepUp: approvalPolicy.stepUp,
		approvalPolicy,
		...(metadata.credentialAccess === undefined
			? {}
			: { credentialAccess: [...metadata.credentialAccess] }),
		guidance: {
			readiness: [...metadata.readiness],
			recovery: [...metadata.recovery],
			nextSteps,
		},
		inputSchema: prepareChangeSchemaForAction({ definition, environments }).jsonSchema,
	};
}

export function mutationCompact(input: {
	readonly definition: McpWorkflowActionDefinition;
	readonly environments: readonly MerchantEnvironment[];
	readonly snapshot: McpWorkflowPermissionSnapshot;
}): Record<string, unknown> {
	const { definition, environments, snapshot } = input;
	const metadata = definition.metadata;
	const permissionInfo = actionPermissionInfo(definition, environments);
	const approvalPolicy = approvalPolicyForAction(definition, environments, snapshot);
	return {
		action: definition.action,
		kind: "mutation" as const,
		title: metadata.title,
		summary: boundedText(metadata.summary, 220),
		callingTool: "prepare_quotum_change",
		scope: definition.scope,
		parameters: [...metadata.parameters],
		scopeGroup: definition.scopeGroup,
		...permissionInfo,
		approvalRequired: approvalPolicy.approvalRequired,
		approvalMode: approvalPolicy.mode,
		browserApprovalRequired: approvalPolicy.browserApprovalRequired,
		directExecution: approvalPolicy.directExecution,
		stepUp: approvalPolicy.stepUp,
		...(approvalPolicy.byEnvironment === undefined
			? {}
			: { approvalByEnvironment: approvalPolicy.byEnvironment }),
		...(metadata.credentialAccess === undefined
			? {}
			: { credentialAccess: [...metadata.credentialAccess] }),
	};
}
