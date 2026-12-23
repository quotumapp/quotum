import { z } from "zod";
import { type McpTarget, mcpTargetSchema } from "../mcp/target";
import type { BillingChangeDescriptor } from "../platform/application/billing-changes";
import { billingActionPermission as sharedBillingActionPermission } from "../platform/mcp/change-policy";
import { MCP_BILLING_PERMISSIONS, type McpPermission } from "../platform/mcp/permissions";
import { MerchantError } from "../platform/security";
import { hasUnstorableText } from "../shared/input-bounds";
import {
	type Action,
	billingChangeActions,
	prepareBillingChangeSchema,
} from "./billing-change-actions";

export const MCP_BILLING_CHANGE_ENVIRONMENTS = ["sandbox", "production"] as const;
export type McpBillingChangeEnvironment = (typeof MCP_BILLING_CHANGE_ENVIRONMENTS)[number];
export type McpBillingPermission = Extract<McpPermission, (typeof MCP_BILLING_PERMISSIONS)[number]>;

export interface McpBillingChangeInput {
	readonly projectKey: string;
	readonly environment: McpBillingChangeEnvironment;
	readonly requestKey: string;
	readonly reason: string;
	readonly replacesChangeId?: string;
	readonly change: {
		readonly action: string;
		readonly parameters: string[];
		readonly body: unknown;
	};
}

export function isMcpBillingPermission(value: unknown): value is McpBillingPermission {
	return (
		typeof value === "string" && (MCP_BILLING_PERMISSIONS as readonly string[]).includes(value)
	);
}

/**
 * The permission required for an action in one environment. Delegates to the shared platform
 * policy so composition and the remote MCP adapter cannot drift.
 */
export function billingActionPermission(
	descriptor: Pick<BillingChangeDescriptor, "action" | "capability">,
	environment: McpBillingChangeEnvironment,
): McpBillingPermission {
	try {
		const permission = sharedBillingActionPermission(
			descriptor as BillingChangeDescriptor,
			environment,
		);
		if (isMcpBillingPermission(permission)) return permission;
		throw new Error("Unsupported billing change capability");
	} catch (error) {
		if (error instanceof MerchantError && error.code === "ACTION_REJECTED")
			throw new Error("Unsupported billing change capability");
		throw error;
	}
}

function knownActionPermission(
	action: Pick<BillingChangeDescriptor, "action" | "capability">,
	environment: McpBillingChangeEnvironment,
): McpBillingPermission | undefined {
	try {
		return billingActionPermission(action, environment);
	} catch {
		// Unknown configured capabilities fail closed instead of widening a registry.
		return undefined;
	}
}

/** Actions allowed for one environment under the given effective permissions. */
export function eligibleBillingActions(
	permissions: readonly McpPermission[],
	environment: McpBillingChangeEnvironment,
): Action[] {
	const held = new Set<McpPermission>(permissions);
	return billingChangeActions.filter((action) => {
		const permission = knownActionPermission(action, environment);
		return permission !== undefined && held.has(permission);
	});
}

/**
 * Actions allowed in at least one target environment. The action union is kept in
 * billingChangeActions order so callers and generated contracts stay stable.
 */
export function allowedBillingActions(permissions: readonly McpPermission[]): Action[] {
	const held = new Set<McpPermission>(permissions);
	return billingChangeActions.filter((action) =>
		MCP_BILLING_CHANGE_ENVIRONMENTS.some((environment) => {
			const permission = knownActionPermission(action, environment);
			return permission !== undefined && held.has(permission);
		}),
	);
}

function actionBranch(action: Action) {
	return z
		.object({
			action: z.literal(action.action),
			parameters: action.parameters,
			body: action.body,
		})
		.strict();
}

/**
 * Builds prepare_billing_change's schema from the same action descriptors and parameter/body
 * schemas the API uses. Branches outside the effective permissions are absent, and a single
 * eligible action is emitted as one object branch instead of a one-element union.
 */
export function prepareBillingChangeSchemaFor(
	permissions: readonly McpPermission[],
): z.ZodObject | undefined {
	const held = new Set<McpPermission>(permissions);
	const byEnvironment = MCP_BILLING_CHANGE_ENVIRONMENTS.map((environment) => ({
		environment,
		actions: eligibleBillingActions(permissions, environment),
	}));
	const activeEnvironments = byEnvironment
		.filter((entry) => entry.actions.length > 0)
		.map((entry) => entry.environment);
	if (activeEnvironments.length === 0) return undefined;
	const allowedNames = new Set(
		byEnvironment.flatMap((entry) => entry.actions.map((action) => action.action)),
	);
	const allowed = billingChangeActions.filter((action) => allowedNames.has(action.action));
	const branches = allowed.map(actionBranch);
	const [first, ...rest] = branches;
	const change = first !== undefined && rest.length === 0 ? first : z.union(branches);
	const [onlyEnvironment] = activeEnvironments;
	const environment =
		activeEnvironments.length === 1 && onlyEnvironment !== undefined
			? z.enum([onlyEnvironment])
			: z.enum(MCP_BILLING_CHANGE_ENVIRONMENTS);
	const shared = prepareBillingChangeSchema.shape;
	const schema = z
		.object({
			projectKey: mcpTargetSchema.shape.projectKey,
			environment,
			requestKey: shared.requestKey,
			reason: shared.reason,
			replacesChangeId: shared.replacesChangeId,
			change,
		})
		.strict()
		// Text Postgres cannot store would fail the proposal insert as if the API were unreachable.
		.refine((proposal) => !hasUnstorableText(proposal), {
			message: "Proposal text cannot contain NUL or unpaired surrogate characters",
		})
		.superRefine((proposal, context) => {
			const descriptor = billingChangeActions.find(
				(action) => action.action === proposal.change.action,
			);
			const permission = descriptor
				? knownActionPermission(descriptor, proposal.environment as McpBillingChangeEnvironment)
				: undefined;
			if (permission === undefined || !held.has(permission))
				context.addIssue({
					code: "custom",
					path: ["change", "action"],
					message: "Action is not allowed for this environment.",
				});
		});
	return schema;
}

/** Full schema used only to distinguish an unselected action from malformed input. */
export function prepareBillingChangeValidationSchema(): z.ZodObject {
	return prepareBillingChangeSchema.extend(mcpTargetSchema.shape);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates a parsed proposal and extracts only the fields McpChanges accepts. */
export function parsePreparedBillingChange(
	schema: z.ZodType,
	input: unknown,
): McpBillingChangeInput | undefined {
	const parsed = schema.safeParse(input);
	if (!parsed.success) return undefined;
	const value: unknown = parsed.data;
	if (!isRecord(value) || !isRecord(value.change)) return undefined;
	const target = mcpTargetSchema.safeParse({
		projectKey: value.projectKey,
		environment: value.environment,
	});
	if (!target.success) return undefined;
	const action = value.change.action;
	const parameters = value.change.parameters;
	if (
		typeof action !== "string" ||
		!Array.isArray(parameters) ||
		!parameters.every((parameter) => typeof parameter === "string")
	)
		return undefined;
	if (
		typeof value.requestKey !== "string" ||
		typeof value.reason !== "string" ||
		(value.replacesChangeId !== undefined && typeof value.replacesChangeId !== "string")
	)
		return undefined;
	return {
		projectKey: target.data.projectKey,
		environment: target.data.environment as McpBillingChangeEnvironment,
		requestKey: value.requestKey,
		reason: value.reason,
		...(value.replacesChangeId === undefined ? {} : { replacesChangeId: value.replacesChangeId }),
		change: { action, parameters, body: value.change.body },
	};
}

/** Target for diagnostics and policy checks; only projectKey and environment are read. */
export function isMcpTarget(value: unknown): value is McpTarget {
	return mcpTargetSchema.safeParse(value).success;
}
