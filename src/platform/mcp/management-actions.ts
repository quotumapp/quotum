import { z } from "zod";
import { credentialAccessLevels } from "../../shared/credential-access";
import { displayNameSchema } from "../../shared/input-bounds";
import type { MerchantCapability, MerchantEnvironment } from "../contracts";
import { IdleTimeoutMinutesSchema } from "../schemas";
import { MerchantError, normalizeEmail } from "../security";
import type { McpPermission } from "./permissions";

const none = z.array(z.string()).max(0);
const uuid = z.uuid();
const uuidParameters = z.tuple([uuid]);
const connectionKind = z.enum(["stripe", "apple", "google", "paddle", "projection"]);
const connectionKindParameters = z.tuple([connectionKind]);
const connectionVersionParameters = z.tuple([connectionKind, uuid]);
const inviteRole = z.enum(["Admin", "Developer", "Operator", "Viewer"]);
const projectKey = z.string().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/);
const projectName = displayNameSchema(2, 100);
const empty = z.strictObject({});

export const managementActionSchemas = {
	"projects.create": {
		parameters: none,
		body: z.strictObject({ name: projectName, key: projectKey }),
	},
	"projects.retry": { parameters: uuidParameters, body: empty },
	"team.invitations.create": {
		parameters: none,
		body: z.strictObject({ email: z.email().transform(normalizeEmail), role: inviteRole }),
	},
	"team.invitations.resend": {
		parameters: uuidParameters,
		body: z.strictObject({ role: inviteRole.optional() }),
	},
	"team.invitations.revoke": { parameters: uuidParameters, body: empty },
	"team.members.update": {
		parameters: uuidParameters,
		body: z
			.strictObject({
				role: inviteRole.optional(),
				status: z.enum(["active", "suspended", "removed"]).optional(),
			})
			.refine((value) => value.role !== undefined || value.status !== undefined),
	},
	"organizations.session-timeout.update": {
		parameters: none,
		body: z.strictObject({ idleTimeoutMinutes: IdleTimeoutMinutesSchema }),
	},
	"credentials.rotate": {
		parameters: none,
		body: z.strictObject({ access: z.enum(credentialAccessLevels) }),
	},
	"credentials.revoke": {
		parameters: none,
		body: z.strictObject({ access: z.literal("read_only") }),
	},
	"connections.validate": { parameters: connectionVersionParameters, body: empty },
	"connections.commit": { parameters: connectionVersionParameters, body: empty },
	"connections.disable": {
		parameters: connectionKindParameters,
		body: z.strictObject({ expectedRevision: z.number().int().nonnegative() }),
	},
} as const;

export type McpManagementActionName = keyof typeof managementActionSchemas;

export type McpManagementTarget = "organization" | "environment";

export type McpManagementStepUpAction =
	| "connections.manage"
	| "credentials.rotate"
	| "credentials.rotate_read_only"
	| "credentials.revoke_read_only";

export type McpManagementPermission =
	| McpPermission
	| Readonly<Record<MerchantEnvironment, McpPermission>>;

export type McpManagementCapability =
	| MerchantCapability
	| Readonly<Record<MerchantEnvironment, MerchantCapability>>;

export interface McpManagementActionDescriptor {
	readonly action: McpManagementActionName;
	readonly summary: string;
	readonly target: McpManagementTarget;
	/** Resource identifiers, validated exactly like path parameters. */
	readonly parameters: z.ZodType<string[]>;
	/** Request body without organization, project or environment; those come from the scoped context. */
	readonly body: z.ZodType;
	readonly permission: McpManagementPermission;
	readonly capability: McpManagementCapability;
	readonly stepUpAction:
		| McpManagementStepUpAction
		| null
		| ((body: unknown) => McpManagementStepUpAction | null);
	/** True when the native service consumes the approval-bound production step-up grant itself. */
	readonly nativeStepUp: boolean;
	/** Organization actions have no step-up and are never always-sensitive. */
	readonly alwaysSensitive: boolean;
}

const credentialPermissions = {
	sandbox: "credentials.sandbox",
	production: "credentials.production",
} as const satisfies Record<MerchantEnvironment, McpPermission>;

const credentialCapabilities = {
	sandbox: "sandbox.credentials.rotate",
	production: "production.credentials.rotate",
} as const satisfies Record<MerchantEnvironment, MerchantCapability>;

const connectionPermissions = {
	sandbox: "integrations.sandbox",
	production: "integrations.production",
} as const satisfies Record<MerchantEnvironment, McpPermission>;

const connectionCapabilities = {
	sandbox: "sandbox.configure",
	production: "production.connections.manage",
} as const satisfies Record<MerchantEnvironment, MerchantCapability>;

const credentialStepUp = (body: unknown): McpManagementStepUpAction =>
	typeof body === "object" &&
	body !== null &&
	"access" in body &&
	(body as { access?: unknown }).access === "read_only"
		? "credentials.rotate_read_only"
		: "credentials.rotate";

const organization = (
	action: McpManagementActionName,
	summary: string,
	permission: McpPermission,
	capability: MerchantCapability,
): McpManagementActionDescriptor => ({
	action,
	summary,
	target: "organization",
	parameters: managementActionSchemas[action].parameters,
	body: managementActionSchemas[action].body,
	permission,
	capability,
	stepUpAction: null,
	nativeStepUp: false,
	alwaysSensitive: false,
});

const environment = (
	action: McpManagementActionName,
	summary: string,
	permission: McpManagementPermission,
	capability: McpManagementCapability,
	stepUpAction: McpManagementStepUpAction | ((body: unknown) => McpManagementStepUpAction | null),
	nativeStepUp: boolean,
): McpManagementActionDescriptor => ({
	action,
	summary,
	target: "environment",
	parameters: managementActionSchemas[action].parameters,
	body: managementActionSchemas[action].body,
	permission,
	capability,
	stepUpAction,
	nativeStepUp,
	alwaysSensitive: false,
});

export const managementActions: readonly McpManagementActionDescriptor[] = [
	organization(
		"projects.create",
		"Create a project and start provisioning its sandbox and production environments.",
		"project.create",
		"project.create",
	),
	organization(
		"projects.retry",
		"Retry provisioning for a project operation in this organization.",
		"project.create",
		"project.create",
	),
	organization(
		"team.invitations.create",
		"Invite an email address to this organization with a role.",
		"team.manage",
		"team.manage",
	),
	organization(
		"team.invitations.resend",
		"Replace an invitation with a fresh link and email.",
		"team.manage",
		"team.manage",
	),
	organization(
		"team.invitations.revoke",
		"Revoke an invitation in this organization.",
		"team.manage",
		"team.manage",
	),
	organization(
		"team.members.update",
		"Change an organization member's role or status.",
		"team.manage",
		"team.manage",
	),
	organization(
		"organizations.session-timeout.update",
		"Change the console idle session timeout for this organization.",
		"team.manage",
		"team.manage",
	),
	environment(
		"credentials.rotate",
		"Issue a new environment API credential of the selected access level.",
		credentialPermissions,
		credentialCapabilities,
		credentialStepUp,
		true,
	),
	environment(
		"credentials.revoke",
		"Revoke the environment's read-only API credential.",
		credentialPermissions,
		credentialCapabilities,
		"credentials.revoke_read_only",
		true,
	),
	environment(
		"connections.validate",
		"Validate a connection draft or active version against its provider.",
		connectionPermissions,
		connectionCapabilities,
		"connections.manage",
		false,
	),
	environment(
		"connections.commit",
		"Activate a validated connection version.",
		connectionPermissions,
		connectionCapabilities,
		"connections.manage",
		true,
	),
	environment(
		"connections.disable",
		"Disable an environment connection at the expected revision.",
		connectionPermissions,
		connectionCapabilities,
		"connections.manage",
		true,
	),
];

export const managementChangeInputSchema = z.union(
	managementActions.map((descriptor) =>
		z
			.strictObject({
				action: z.literal(descriptor.action),
				parameters: descriptor.parameters,
				body: descriptor.body,
			})
			.strict(),
	),
);

export type ManagementActionBody<K extends McpManagementActionName> = z.output<
	(typeof managementActionSchemas)[K]["body"]
>;
export type ManagementActionParameters<K extends McpManagementActionName> = z.output<
	(typeof managementActionSchemas)[K]["parameters"]
>;

export function parseManagementBody<K extends McpManagementActionName>(
	action: K,
	value: unknown,
): ManagementActionBody<K> {
	return managementActionSchemas[action].body.parse(value) as ManagementActionBody<K>;
}

export function parseManagementParameters<K extends McpManagementActionName>(
	action: K,
	value: unknown,
): ManagementActionParameters<K> {
	return managementActionSchemas[action].parameters.parse(value) as ManagementActionParameters<K>;
}

export function managementAction(action: string): McpManagementActionDescriptor {
	const found = managementActions.find((descriptor) => descriptor.action === action);
	if (!found) throw new MerchantError("ACTION_REJECTED", "Unsupported management change.");
	return found;
}

function descriptorOf(
	descriptorOrAction: McpManagementActionDescriptor | string,
): McpManagementActionDescriptor {
	return typeof descriptorOrAction === "string"
		? managementAction(descriptorOrAction)
		: descriptorOrAction;
}

function environmentValue<T>(
	value: T | Readonly<Record<MerchantEnvironment, T>>,
	environment: MerchantEnvironment | undefined,
): T {
	if (typeof value === "string") return value;
	if (!environment)
		throw new MerchantError(
			"INVALID_REQUEST",
			"An environment is required for this management action.",
		);
	return (value as Readonly<Record<MerchantEnvironment, T>>)[environment];
}

export function managementPermission(
	descriptorOrAction: McpManagementActionDescriptor | string,
	environment?: MerchantEnvironment,
): McpPermission {
	return environmentValue(descriptorOf(descriptorOrAction).permission, environment);
}

export function managementCapability(
	descriptorOrAction: McpManagementActionDescriptor | string,
	environment?: MerchantEnvironment,
): MerchantCapability {
	return environmentValue(descriptorOf(descriptorOrAction).capability, environment);
}

export function managementStepUpAction(
	descriptorOrAction: McpManagementActionDescriptor | string,
	body?: unknown,
): McpManagementStepUpAction | null {
	const descriptor = descriptorOf(descriptorOrAction);
	if (descriptor.stepUpAction === null) return null;
	return typeof descriptor.stepUpAction === "function"
		? descriptor.stepUpAction(body)
		: descriptor.stepUpAction;
}

/** Production environment actions need step-up; organization actions and sandbox do not. */
export function managementActionSensitive(
	descriptorOrAction: McpManagementActionDescriptor | string,
	environment?: MerchantEnvironment,
): boolean {
	const descriptor = descriptorOf(descriptorOrAction);
	return (
		descriptor.alwaysSensitive ||
		(descriptor.target === "environment" && environment === "production")
	);
}
