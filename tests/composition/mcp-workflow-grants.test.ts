import { describe, expect, it } from "bun:test";
import type { MerchantEnvironment, MerchantRole } from "../../src/platform/contracts";
import type { McpPermission } from "../../src/platform/mcp/permissions";
import {
	type ListedMcpTool,
	openWorkflowRegistration,
	type RegisteredToolCallResult,
} from "../helpers/mcp-workflow-registration";

interface ActionFixture {
	readonly actions: readonly string[];
	readonly target: "organization" | readonly MerchantEnvironment[];
}
const list = (value: string): string[] => value.trim().split(/\s+/);
const connections = ["connections.validate", "connections.commit", "connections.disable"];
const credentials = ["credentials.rotate", "credentials.revoke"];
const webhooks = list(
	"webhooks.endpoints.create webhooks.endpoints.update webhooks.endpoints.delete webhooks.endpoints.rotate-secret webhooks.endpoints.test webhooks.endpoints.replay webhooks.deliveries.retry",
);
const PERMISSION_ACTIONS = {
	"catalog.publish.sandbox": {
		actions: ["catalog.publish", "pricing.execute"],
		target: ["sandbox"],
	},
	"catalog.publish.production": {
		actions: ["catalog.publish", "pricing.execute"],
		target: ["production"],
	},
	"operations.write": {
		actions: list(`
			contracts.publish migrations.publish commercial.execute controls.write customers.create customers.update entities.edit entities.write
			grants.create grants.revoke debits.create trials.start trials.end alerts.create
			topups.write topups.reset licenses.assign licenses.release contracts.terminate
			promotions.create promotions.apple-offers.link promotions.apple-offers.retire promotions.archive
			promotions.terms.update promotions.sync promotions.codes.add promotions.codes.generate promotions.codes.deactivate
			promotions.redemptions.revoke promotions.redeem usage.correct
		`),
		target: ["sandbox", "production"],
	},
	"operations.recover": {
		actions: ["events.replay", "projections.retry"],
		target: ["sandbox", "production"],
	},
	"project.create": { actions: ["projects.create", "projects.retry"], target: "organization" },
	"integrations.sandbox": { actions: connections, target: ["sandbox"] },
	"integrations.production": { actions: connections, target: ["production"] },
	"webhooks.sandbox": { actions: webhooks, target: ["sandbox"] },
	"webhooks.production": { actions: webhooks, target: ["production"] },
	"credentials.sandbox": { actions: credentials, target: ["sandbox"] },
	"credentials.production": { actions: credentials, target: ["production"] },
	"team.manage": {
		actions: list(
			"team.invitations.create team.invitations.resend team.invitations.revoke team.members.update organizations.session-timeout.update",
		),
		target: "organization",
	},
} as const satisfies Record<McpPermission, ActionFixture>;
const PERMISSIONS = Object.keys(PERMISSION_ACTIONS) as McpPermission[];
const SCOPES = list(
	"quotum.read offline_access quotum.billing.write quotum.management quotum.sandbox.execute",
);
const ROLE_PERMISSIONS = {
	Owner: PERMISSIONS,
	Admin: PERMISSIONS,
	Developer: [
		"catalog.publish.sandbox",
		"project.create",
		"integrations.sandbox",
		"webhooks.sandbox",
		"credentials.sandbox",
	],
	Operator: ["operations.recover"],
	Viewer: [],
} satisfies Record<MerchantRole, readonly McpPermission[]>;
const ALL_ACTIONS = Object.values(PERMISSION_ACTIONS).flatMap((fixture) =>
	fixture.actions.map((action) => ({ action, target: fixture.target })),
);
interface Entry {
	readonly action: string;
	readonly kind: string;
	readonly scope?: string;
	readonly permissions?: Record<string, string>;
	readonly permission?: unknown;
	readonly permittedEnvironments?: ReadonlyArray<{
		readonly environment: string;
		readonly permission: string;
	}>;
	readonly directExecution?: { readonly eligible: boolean; readonly available: boolean };
}
interface Policy {
	readonly role: string;
	readonly writesEnabled: boolean;
	readonly managementEnabled: boolean;
	readonly sandboxExecution: boolean;
	readonly readAllowed: boolean;
}
interface Payload {
	readonly policy: Policy;
	readonly actions: readonly Entry[];
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isStringRecord = (value: unknown): value is Record<string, string> =>
	isRecord(value) && Object.values(value).every((item) => typeof item === "string");
const isEntry = (value: unknown): value is Entry =>
	isRecord(value) &&
	typeof value.action === "string" &&
	typeof value.kind === "string" &&
	(value.scope === undefined || typeof value.scope === "string") &&
	(value.permissions === undefined || isStringRecord(value.permissions)) &&
	(value.permission === undefined ||
		value.permission === null ||
		typeof value.permission === "string" ||
		isStringRecord(value.permission)) &&
	(value.permittedEnvironments === undefined ||
		(Array.isArray(value.permittedEnvironments) &&
			value.permittedEnvironments.every(
				(item: unknown) =>
					isRecord(item) &&
					typeof item.environment === "string" &&
					typeof item.permission === "string",
			))) &&
	(value.directExecution === undefined ||
		(isRecord(value.directExecution) &&
			typeof value.directExecution.eligible === "boolean" &&
			typeof value.directExecution.available === "boolean"));
const isPolicy = (value: unknown): value is Policy =>
	isRecord(value) &&
	typeof value.role === "string" &&
	typeof value.writesEnabled === "boolean" &&
	typeof value.managementEnabled === "boolean" &&
	typeof value.sandboxExecution === "boolean" &&
	typeof value.readAllowed === "boolean";
const isPayload = (value: unknown): value is Payload =>
	isRecord(value) &&
	isPolicy(value.policy) &&
	Array.isArray(value.actions) &&
	value.actions.every(isEntry);
function payloadOf(result: RegisteredToolCallResult): Payload {
	expect(result.isError).toBe(false);
	const value: unknown = result.json;
	if (!isPayload(value)) throw new Error("Expected a valid discovery payload object.");
	return value;
}
function addPermissionNames(value: unknown, names: Set<string>): void {
	if (typeof value === "string") names.add(value);
	else if (typeof value === "object" && value !== null)
		for (const item of Array.isArray(value) ? value : Object.values(value))
			addPermissionNames(item, names);
}
function prepareActionNames(tool: ListedMcpTool): string[] {
	const schema: Record<string, unknown> = isRecord(tool.inputSchema) ? tool.inputSchema : {};
	const props: Record<string, unknown> = isRecord(schema.properties) ? schema.properties : {};
	const change: Record<string, unknown> = isRecord(props.change) ? props.change : {};
	const variants: readonly unknown[] = Array.isArray(change.anyOf) ? change.anyOf : [change];
	return variants
		.flatMap((variant) => {
			const fields = isRecord(variant) && isRecord(variant.properties) ? variant.properties : {};
			const action = fields.action;
			return isRecord(action) && typeof action.const === "string" ? [action.const] : [];
		})
		.sort();
}

describe("MCP workflow singleton grant boundaries", () => {
	for (const role of Object.keys(ROLE_PERMISSIONS) as MerchantRole[]) {
		it(`limits each single consent permission for ${role}`, async () => {
			const allowedPermissions: readonly McpPermission[] = ROLE_PERMISSIONS[role];
			const observedForRole = new Set<string>();
			for (const permission of PERMISSIONS) {
				const session = await openWorkflowRegistration({
					role,
					permissions: [permission],
					grantScopes: SCOPES,
					tokenScopes: SCOPES,
					sandboxExecution: true,
					writesEnabled: true,
					sandboxExecutionEnabled: true,
					managementEnabled: true,
				});
				try {
					const fixture = allowedPermissions.includes(permission)
						? PERMISSION_ACTIONS[permission]
						: undefined;
					const expectedPermissions: readonly string[] = fixture ? [permission] : [];
					const expectedMutations: readonly string[] = fixture?.actions ?? [];
					const sortedMutations = [...expectedMutations].sort();
					const expectedEnvironments: readonly string[] =
						fixture && fixture.target !== "organization" ? fixture.target : [];
					const expectedConfig = expectedPermissions.includes("operations.write");
					const expectedExecute =
						expectedPermissions.includes("catalog.publish.sandbox") || expectedConfig;

					const tools = await session.listTools();
					const toolsByName = new Map(tools.map((tool) => [tool.name, tool] as const));
					expect(toolsByName.has("get_billing_configuration")).toBe(expectedConfig);
					expect(toolsByName.has("prepare_quotum_change")).toBe(expectedMutations.length > 0);
					expect(toolsByName.has("execute_quotum_change")).toBe(expectedExecute);
					const prepareTool = toolsByName.get("prepare_quotum_change");
					if (prepareTool !== undefined)
						expect(prepareActionNames(prepareTool)).toEqual(sortedMutations);

					const payload = payloadOf(await session.callTool("list_quotum_actions", {}));
					expect(payload.policy.role).toBe(role);
					expect(payload.policy.writesEnabled).toBe(true);
					expect(payload.policy.managementEnabled).toBe(true);
					expect(payload.policy.sandboxExecution).toBe(expectedExecute);
					expect(payload.policy.readAllowed).toBe(true);
					expect(
						payload.actions.some(
							(entry) => entry.kind === "read" && entry.action === "get_billing_configuration",
						),
					).toBe(expectedConfig);

					const mutations = payload.actions.filter((entry) => entry.kind === "mutation");
					expect(mutations.map((entry) => entry.action).sort()).toEqual(sortedMutations);
					const observedPermissions = new Set<string>();
					for (const entry of mutations) {
						if (fixture === undefined) throw new Error("Unexpected mutation entry");
						if (fixture.target === "organization") {
							expect(entry.scope, entry.action).toBe("organization");
							expect(entry.permissions, entry.action).toEqual({ organization: permission });
							expect(entry.permission, entry.action).toBe(permission);
							expect(entry.permittedEnvironments, entry.action).toEqual([]);
						} else {
							expect(entry.scope, entry.action).toBe("environment");
							expect(entry.permissions, entry.action).toEqual(
								Object.fromEntries(fixture.target.map((env) => [env, permission])),
							);
							expect(
								entry.permittedEnvironments?.map((item) => [item.environment, item.permission]),
							).toEqual(fixture.target.map((env) => [env, permission]));
						}
						for (const value of Object.values(entry.permissions ?? {}))
							observedPermissions.add(value);
						const direct =
							expectedExecute &&
							expectedEnvironments.includes("sandbox") &&
							["catalog.publish", "entities.write"].includes(entry.action);
						expect(entry.directExecution).toMatchObject({ eligible: direct, available: direct });
					}
					expect([...observedPermissions].sort()).toEqual([...expectedPermissions].sort());
					for (const name of observedPermissions) observedForRole.add(name);

					const allPermissionNames = new Set<string>();
					for (const entry of payload.actions) {
						addPermissionNames(entry.permissions, allPermissionNames);
						addPermissionNames(entry.permission, allPermissionNames);
						for (const item of entry.permittedEnvironments ?? []) {
							expect(expectedEnvironments, entry.action).toContain(item.environment);
							expect(expectedPermissions, entry.action).toContain(item.permission);
						}
						for (const key of Object.keys(entry.permissions ?? {}))
							if (key !== "organization") expect(expectedEnvironments, entry.action).toContain(key);
					}
					expect(
						[...allPermissionNames].filter((name) => !expectedPermissions.includes(name)),
						permission,
					).toEqual([]);

					const denied = ALL_ACTIONS.find((item) => !expectedMutations.includes(item.action));
					if (denied === undefined) throw new Error("Expected a denied action fixture");
					const deniedResult = await session.callTool("get_quotum_action", {
						action: denied.action,
						...(denied.target === "organization"
							? {}
							: { projectKey: "app", environment: denied.target[0] }),
					});
					expect(deniedResult.isError, denied.action).toBe(true);
					expect(deniedResult.json, denied.action).toMatchObject({
						error: { code: "NOT_FOUND" },
					});
					expect(session.changeCalls, permission).toHaveLength(0);
				} finally {
					await session.close();
				}
			}
			expect([...observedForRole].sort()).toEqual([...allowedPermissions].sort());
		});
	}
});
