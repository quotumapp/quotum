import { z } from "zod";
import { mcpTargetSchema } from "../mcp/target";
import type { MerchantEnvironment } from "../platform/contracts";
import { hasUnstorableText } from "../shared/input-bounds";
import { prepareBillingChangeSchema } from "./billing-change-actions";
import type { McpWorkflowActionDefinition } from "./mcp-workflow-metadata";
import { workflowEnvironments } from "./mcp-workflow-policy";

export interface McpWorkflowActionBranch {
	readonly definition: McpWorkflowActionDefinition;
	readonly environments: readonly MerchantEnvironment[];
}

export interface McpWorkflowInputSchemaPair<Schema extends z.ZodType = z.ZodType> {
	readonly schema: Schema;
	readonly jsonSchema: Record<string, unknown>;
}

export interface McpWorkflowActionListInput {
	readonly kind?: "mutation" | "read" | "browser";
	readonly projectKey?: string;
	readonly environment?: MerchantEnvironment;
	readonly compact?: boolean;
	readonly query?: string;
}

export interface McpWorkflowActionDetailInput {
	readonly action: string;
	readonly projectKey?: string;
	readonly environment?: MerchantEnvironment;
}

export interface McpWorkflowChangeIdInput {
	readonly id: string;
}

export interface McpWorkflowExecuteChangeInput {
	readonly id: string;
	readonly requestHash: string;
}

export interface McpWorkflowPrepareChangeInput {
	readonly requestKey: string;
	readonly reason: string;
	readonly replacesChangeId?: string;
	readonly projectKey?: string;
	readonly environment?: MerchantEnvironment;
	readonly change: {
		readonly action: string;
		readonly parameters: string[];
		readonly body: unknown;
	};
}

interface PrepareJsonConditions {
	readonly orgActions: readonly string[];
	readonly environmentGroups: readonly {
		readonly actions: readonly string[];
		readonly environments: readonly MerchantEnvironment[];
	}[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireTargetPair(
	value: { readonly projectKey?: unknown; readonly environment?: unknown },
	context: z.RefinementCtx,
): void {
	const hasProjectKey = value.projectKey !== undefined;
	const hasEnvironment = value.environment !== undefined;
	if (hasProjectKey === hasEnvironment) return;
	context.addIssue({
		code: "custom",
		message: "projectKey and environment must be supplied together.",
		path: [hasProjectKey ? "environment" : "projectKey"],
	});
}

function environmentSelection(
	environments: readonly MerchantEnvironment[],
): z.ZodType<MerchantEnvironment> {
	const ordered = workflowEnvironments.filter((environment) => environments.includes(environment));
	const [first, second] = ordered;
	if (first === undefined) throw new Error("At least one environment is required.");
	if (second === undefined) return z.literal(first);
	return z.enum([first, second]);
}

function actionCondition(actions: readonly string[]): Record<string, unknown> {
	return {
		required: ["change"],
		properties: {
			change: {
				type: "object",
				required: ["action"],
				properties: { action: { enum: [...actions] } },
			},
		},
	};
}

function implies(
	condition: Record<string, unknown>,
	consequence: Record<string, unknown>,
): Record<string, unknown> {
	return { anyOf: [{ not: condition }, consequence] };
}

function noTargetConsequence(): Record<string, unknown> {
	return {
		not: {
			anyOf: [{ required: ["projectKey"] }, { required: ["environment"] }],
		},
	};
}

function environmentTargetConsequence(
	environments: readonly MerchantEnvironment[],
): Record<string, unknown> {
	return {
		required: ["projectKey", "environment"],
		properties: { environment: { enum: [...environments] } },
	};
}

/**
 * Adds per-action target implications only where the base object schema cannot express them:
 * mixed organization and environment actions, or environment actions with different allowed sets.
 */
function prepareJsonSchema(
	baseJson: Record<string, unknown>,
	conditions: PrepareJsonConditions,
): Record<string, unknown> {
	const allOf: Record<string, unknown>[] = [];
	const hasEnvironmentActions = conditions.environmentGroups.length > 0;
	const hasOrganizationActions = conditions.orgActions.length > 0;
	if (hasEnvironmentActions && hasOrganizationActions) {
		allOf.push(implies(actionCondition(conditions.orgActions), noTargetConsequence()));
	}
	if (
		hasEnvironmentActions &&
		(hasOrganizationActions || conditions.environmentGroups.length > 1)
	) {
		for (const group of conditions.environmentGroups) {
			allOf.push(
				implies(actionCondition(group.actions), environmentTargetConsequence(group.environments)),
			);
		}
	}
	if (allOf.length === 0) return baseJson;
	const existing = Array.isArray(baseJson.allOf) ? baseJson.allOf : [];
	return { ...baseJson, allOf: [...existing, ...allOf] };
}

export function workflowJsonSchema(schema: z.ZodType): Record<string, unknown> {
	const json: unknown = z.toJSONSchema(schema, {
		target: "draft-2020-12",
		io: "input",
	});
	if (!isRecord(json) || json.type !== "object" || !isRecord(json.properties))
		throw new Error("Workflow input schema must have an object root with explicit properties.");
	if (json.additionalProperties !== false)
		throw new Error("Workflow input schema must reject additional properties.");
	return json;
}

function withTargetPairJsonSchema(schema: z.ZodType): Record<string, unknown> {
	const json = workflowJsonSchema(schema);
	return {
		...json,
		dependentRequired: {
			projectKey: ["environment"],
			environment: ["projectKey"],
		},
	};
}

const requestKeySchema = prepareBillingChangeSchema.shape.requestKey;
const reasonSchema = prepareBillingChangeSchema.shape.reason;
const replacesChangeIdSchema = prepareBillingChangeSchema.shape.replacesChangeId;

/** Builds the exact runtime and JSON Schema forms for the currently available actions. */
export function buildPrepareChangeSchema(
	branches: readonly McpWorkflowActionBranch[],
): McpWorkflowInputSchemaPair<z.ZodType<McpWorkflowPrepareChangeInput>> {
	if (branches.length === 0) throw new Error("At least one available action is required.");
	const orgBranches: McpWorkflowActionBranch[] = [];
	const envBranches: McpWorkflowActionBranch[] = [];
	for (const branch of branches) {
		if (branch.definition.scope === "organization") orgBranches.push(branch);
		else envBranches.push(branch);
	}
	const envByAction = new Map<string, readonly MerchantEnvironment[]>();
	for (const branch of envBranches) {
		if (branch.environments.length === 0)
			throw new Error(`Action ${branch.definition.action} has no allowed environment.`);
		envByAction.set(
			branch.definition.action,
			workflowEnvironments.filter((environment) => branch.environments.includes(environment)),
		);
	}
	const orgActions = new Set(orgBranches.map((branch) => branch.definition.action));
	const envs = workflowEnvironments.filter((environment) =>
		envBranches.some((branch) => branch.environments.includes(environment)),
	);
	const changeBranches = branches.map((branch) =>
		z.strictObject({
			action: z.literal(branch.definition.action),
			parameters: branch.definition.parametersSchema,
			body: branch.definition.bodySchema,
		}),
	);
	const [firstChange, ...remainingChanges] = changeBranches;
	if (firstChange === undefined) throw new Error("At least one available action is required.");
	const change =
		remainingChanges.length === 0 ? firstChange : z.union([firstChange, ...remainingChanges]);
	const base: z.ZodType<McpWorkflowPrepareChangeInput> =
		envBranches.length === 0
			? z.strictObject({
					requestKey: requestKeySchema,
					reason: reasonSchema,
					replacesChangeId: replacesChangeIdSchema,
					change,
				})
			: orgBranches.length === 0
				? z.strictObject({
						requestKey: requestKeySchema,
						reason: reasonSchema,
						replacesChangeId: replacesChangeIdSchema,
						projectKey: mcpTargetSchema.shape.projectKey,
						environment: environmentSelection(envs),
						change,
					})
				: z.strictObject({
						requestKey: requestKeySchema,
						reason: reasonSchema,
						replacesChangeId: replacesChangeIdSchema,
						projectKey: mcpTargetSchema.shape.projectKey.optional(),
						environment: environmentSelection(envs).optional(),
						change,
					});
	const schema = base.superRefine((value, context) => {
		if (hasUnstorableText(value)) {
			context.addIssue({
				code: "custom",
				message: "Proposal text cannot contain NUL or unpaired surrogate characters.",
				path: [],
			});
			return;
		}
		if (envBranches.length === 0) return;
		const action = value.change.action;
		if (orgActions.has(action)) {
			if (value.projectKey !== undefined)
				context.addIssue({
					code: "custom",
					message: "Organization actions do not accept projectKey.",
					path: ["projectKey"],
				});
			if (value.environment !== undefined)
				context.addIssue({
					code: "custom",
					message: "Organization actions do not accept environment.",
					path: ["environment"],
				});
			return;
		}
		const allowedEnvironments = envByAction.get(action);
		if (allowedEnvironments === undefined) return;
		if (value.projectKey === undefined)
			context.addIssue({
				code: "custom",
				message: "projectKey is required for environment actions.",
				path: ["projectKey"],
			});
		if (value.environment === undefined) {
			context.addIssue({
				code: "custom",
				message: "environment is required for environment actions.",
				path: ["environment"],
			});
			return;
		}
		if (!allowedEnvironments.includes(value.environment))
			context.addIssue({
				code: "custom",
				message: "environment is not permitted for this action.",
				path: ["environment"],
			});
	});
	const groups = new Map<
		string,
		{ readonly actions: string[]; readonly environments: MerchantEnvironment[] }
	>();
	for (const branch of envBranches) {
		const branchEnvironments = workflowEnvironments.filter((environment) =>
			branch.environments.includes(environment),
		);
		const key = branchEnvironments.join(",");
		const group = groups.get(key) ?? {
			actions: [],
			environments: branchEnvironments,
		};
		group.actions.push(branch.definition.action);
		groups.set(key, group);
	}
	const baseJson = workflowJsonSchema(base);
	const jsonSchema = prepareJsonSchema(baseJson, {
		orgActions: orgBranches.map((branch) => branch.definition.action),
		environmentGroups: [...groups.values()].map((group) => ({
			actions: group.actions,
			environments: group.environments,
		})),
	});
	return { schema, jsonSchema };
}

/** The exact prepare schema restricted to one action and its currently permitted environments. */
export function prepareChangeSchemaForAction(
	branch: McpWorkflowActionBranch,
): McpWorkflowInputSchemaPair<z.ZodType<McpWorkflowPrepareChangeInput>> {
	return buildPrepareChangeSchema([branch]);
}

function buildActionListInput() {
	const schema = z
		.strictObject({
			kind: z
				.enum(["mutation", "read", "browser"])
				.optional()
				.describe("Optional action kind filter."),
			projectKey: mcpTargetSchema.shape.projectKey
				.optional()
				.describe("Project key for an explicit environment target; pair with environment."),
			environment: mcpTargetSchema.shape.environment
				.optional()
				.describe("Environment for an explicit environment target; pair with projectKey."),
			compact: z
				.boolean()
				.optional()
				.describe(
					"Prefer true for initial discovery to return a concise action index without detailed policy. Defaults to false.",
				),
			query: z
				.string()
				.trim()
				.min(1)
				.max(120)
				.optional()
				.describe(
					"Optional case-insensitive literal substring filter over available action ids, titles and short summaries. Trimmed, nonempty, at most 120 characters.",
				),
		})
		.superRefine((value, context) => requireTargetPair(value, context));
	return { schema, jsonSchema: withTargetPairJsonSchema(schema) };
}

function buildActionDetailInput() {
	const schema = z
		.strictObject({
			action: z.string().trim().min(1).max(160),
			projectKey: mcpTargetSchema.shape.projectKey.optional(),
			environment: mcpTargetSchema.shape.environment.optional(),
		})
		.superRefine((value, context) => requireTargetPair(value, context));
	return { schema, jsonSchema: withTargetPairJsonSchema(schema) };
}

export const workflowActionListInput = buildActionListInput();
export const workflowActionDetailInput = buildActionDetailInput();

export const workflowChangeIdInputSchema = z.strictObject({
	id: z.uuid(),
});

export const workflowChangeListInputSchema = z.strictObject({});

export const workflowExecuteChangeInputSchema = z.strictObject({
	id: z.uuid(),
	requestHash: z.string().regex(/^[a-f0-9]{64}$/u),
});
