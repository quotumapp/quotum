import type { BillingChangeDescriptor } from "../application/billing-changes";
import type { MerchantCapability, MerchantEnvironment } from "../contracts";
import { MerchantError } from "../security";
import {
	type McpManagementActionDescriptor,
	type McpManagementActionName,
	type McpManagementStepUpAction,
	managementAction,
	managementActionSensitive,
	managementCapability,
	managementPermission,
	managementStepUpAction,
} from "./management-actions";
import {
	MCP_BILLING_PERMISSIONS,
	MCP_MANAGEMENT_SCOPE,
	MCP_WRITE_SCOPE,
	type McpPermission,
	type McpPermissionScope,
} from "./permissions";

export type McpActionRegistry = "billing" | "management";
export type McpActionTarget = "organization" | "environment";
export type McpActionStepUpAction =
	| BillingChangeDescriptor["stepUpAction"]
	| McpManagementStepUpAction;

/** A descriptor from either action registry, before a target is resolved. */
export type ResolvedActionDescriptor =
	| { readonly registry: "billing"; readonly descriptor: BillingChangeDescriptor }
	| { readonly registry: "management"; readonly descriptor: McpManagementActionDescriptor };

export interface McpActionPolicyTarget {
	readonly environment?: MerchantEnvironment;
}

export interface McpActionPolicy {
	readonly registry: McpActionRegistry;
	readonly action: string;
	readonly target: McpActionTarget;
	readonly permissionScope: McpPermissionScope;
	readonly permission: McpPermission;
	/** The native capability used by authorization, role mapping and step-up. */
	readonly capability: MerchantCapability;
	readonly sensitive: boolean;
	readonly stepUpAction: McpActionStepUpAction | null;
	/** True when the native service consumes the approval-bound step-up grant itself. */
	readonly nativeStepUp: boolean;
	readonly alwaysSensitive: boolean;
}

const billingPermissions: ReadonlySet<string> = new Set(MCP_BILLING_PERMISSIONS);
type BillingPermission = Extract<McpPermission, (typeof MCP_BILLING_PERMISSIONS)[number]>;

function isBillingPermission(value: string): value is BillingPermission {
	return billingPermissions.has(value);
}

function unsupportedAction(status = 400): MerchantError {
	return new MerchantError("ACTION_REJECTED", "Unsupported change action.", status);
}

function environmentOf(target: McpActionPolicyTarget | undefined): MerchantEnvironment {
	const environment = target?.environment;
	if (environment !== "sandbox" && environment !== "production")
		throw new MerchantError(
			"INVALID_REQUEST",
			"An environment target is required for this action.",
			400,
		);
	return environment;
}

/**
 * Resolve one billing descriptor for an explicit environment. Catalog publication splits by
 * environment; webhook descriptors carry the management scope with the sandbox capability before
 * the environment resolves both the required permission and the native capability.
 */
export function billingActionPolicy(
	descriptor: BillingChangeDescriptor,
	target: McpActionPolicyTarget | undefined,
): McpActionPolicy {
	const environment = environmentOf(target);
	const alwaysSensitive = descriptor.alwaysSensitive === true;
	if (descriptor.stepUpAction === "webhooks.manage") {
		if (descriptor.scope !== MCP_MANAGEMENT_SCOPE || descriptor.capability !== "sandbox.configure")
			throw unsupportedAction();
		const production = environment === "production";
		return {
			registry: "billing",
			action: descriptor.action,
			target: "environment",
			permissionScope: MCP_MANAGEMENT_SCOPE,
			permission: production ? "webhooks.production" : "webhooks.sandbox",
			capability: production ? "production.connections.manage" : "sandbox.configure",
			sensitive: production || alwaysSensitive,
			stepUpAction: "webhooks.manage",
			nativeStepUp: false,
			alwaysSensitive,
		};
	}
	if (descriptor.scope !== undefined && descriptor.scope !== MCP_WRITE_SCOPE)
		throw unsupportedAction();
	let permission: string;
	if (descriptor.action === "catalog.publish" || descriptor.action === "pricing.execute") {
		permission =
			environment === "production" ? "catalog.publish.production" : "catalog.publish.sandbox";
		if (
			descriptor.capability !== "catalog.publish.sandbox" &&
			descriptor.capability !== "catalog.publish.production"
		)
			throw unsupportedAction();
	} else {
		permission = descriptor.capability;
	}
	if (!isBillingPermission(permission)) throw unsupportedAction();
	return {
		registry: "billing",
		action: descriptor.action,
		target: "environment",
		permissionScope: MCP_WRITE_SCOPE,
		permission,
		capability: permission,
		sensitive: environment === "production" || alwaysSensitive,
		stepUpAction: descriptor.stepUpAction,
		nativeStepUp: false,
		alwaysSensitive,
	};
}

/** The permission required for one billing action in an environment. */
export function billingActionPermission(
	descriptor: BillingChangeDescriptor,
	environment: MerchantEnvironment,
): McpPermission {
	return billingActionPolicy(descriptor, { environment }).permission;
}

/**
 * Resolve one management descriptor for an explicit target. Organization actions reject an
 * environment target; environment actions require one and split permissions, capabilities,
 * sensitivity and body-dependent step-up by environment.
 */
export function managementActionPolicy(
	descriptorOrAction: McpManagementActionDescriptor | McpManagementActionName | string,
	target: McpActionPolicyTarget | undefined,
	body?: unknown,
): McpActionPolicy {
	const action =
		typeof descriptorOrAction === "string" ? descriptorOrAction : descriptorOrAction.action;
	const descriptor = managementAction(action);
	if (descriptor.target === "organization") {
		if (target?.environment !== undefined)
			throw new MerchantError(
				"ACTION_REJECTED",
				"This management change requires an organization target.",
				400,
			);
		return {
			registry: "management",
			action: descriptor.action,
			target: "organization",
			permissionScope: MCP_MANAGEMENT_SCOPE,
			permission: managementPermission(descriptor),
			capability: managementCapability(descriptor),
			sensitive: false,
			stepUpAction: managementStepUpAction(descriptor, body),
			nativeStepUp: descriptor.nativeStepUp,
			alwaysSensitive: descriptor.alwaysSensitive,
		};
	}
	const environment = environmentOf(target);
	return {
		registry: "management",
		action: descriptor.action,
		target: "environment",
		permissionScope: MCP_MANAGEMENT_SCOPE,
		permission: managementPermission(descriptor, environment),
		capability: managementCapability(descriptor, environment),
		sensitive: managementActionSensitive(descriptor, environment),
		stepUpAction: managementStepUpAction(descriptor, body),
		nativeStepUp: descriptor.nativeStepUp,
		alwaysSensitive: descriptor.alwaysSensitive,
	};
}

export type ResolveMcpActionPolicyInput =
	| {
			readonly registry: "billing";
			readonly descriptor: BillingChangeDescriptor;
			readonly target?: McpActionPolicyTarget;
			readonly body?: unknown;
	  }
	| {
			readonly registry: "management";
			readonly descriptor: McpManagementActionDescriptor | McpManagementActionName | string;
			readonly target?: McpActionPolicyTarget;
			readonly body?: unknown;
	  };

/** Derive complete authorization metadata for one registry descriptor and explicit target. */
export function resolveMcpActionPolicy(input: ResolveMcpActionPolicyInput): McpActionPolicy {
	if (input.registry === "billing") return billingActionPolicy(input.descriptor, input.target);
	return managementActionPolicy(input.descriptor, input.target, input.body);
}

/** Whether an entry's canonical descriptor has no environment target. */
export function actionTargetKind(entry: ResolvedActionDescriptor): McpActionTarget {
	return entry.registry === "management" && entry.descriptor.target === "organization"
		? "organization"
		: "environment";
}
