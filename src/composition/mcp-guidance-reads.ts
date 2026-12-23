import { z } from "zod";
import type { ProvisioningOperationView, TeamView } from "../platform/contracts";
import { environmentUsable } from "../platform/mcp/authorization";
import type {
	McpConnectionList,
	McpCredentialStatus,
	McpReadiness,
} from "../platform/mcp/management";
import {
	guidanceEnvironmentTargetSchema,
	type McpGuidanceGrant,
	type McpGuidanceRuntime,
} from "./mcp-guidance-access";
import { availableMcpBrowserHandoffs, type McpBrowserHandoffId } from "./mcp-guidance-handoffs";

export const organizationInputSchema = z.strictObject({});
export const environmentInputSchema = guidanceEnvironmentTargetSchema;
export const provisioningInputSchema = z.strictObject({ operationId: z.uuid() });

function availableActionIds(
	runtime: McpGuidanceRuntime,
	grant: McpGuidanceGrant,
	environment?: "sandbox" | "production",
): ReadonlySet<McpBrowserHandoffId> {
	const availability = availableMcpBrowserHandoffs({
		grant,
		role: grant.member.role,
		tokenScopes: runtime.tokenScopes,
		config: runtime.store.config,
		...(environment === undefined ? {} : { environment }),
	});
	return new Set(availability.actionIds);
}

function allowedActions(
	actions: ReadonlySet<McpBrowserHandoffId>,
	candidates: readonly McpBrowserHandoffId[],
): McpBrowserHandoffId[] {
	return candidates.filter((action) => actions.has(action));
}

export function createGuidanceReadHandlers(runtime: McpGuidanceRuntime) {
	const { management, store } = runtime;

	const getOrganization = async (): Promise<unknown> => {
		const grant = await runtime.freshOrganizationGrant();
		const [team, projects] = await Promise.all([
			management.listTeam(runtime.organizationContext(grant)),
			store.sql.instances.forPrincipal(grant.principal_id),
		]);
		const organizationProjects = projects
			.filter((project) => project.organizationSlug === grant.organizationSlug)
			.sort((left, right) => left.key.localeCompare(right.key) || left.id.localeCompare(right.id));
		const shownProjects = organizationProjects.slice(0, 25).map((project) => ({
			projectKey: project.key,
			name: project.name,
			environments: project.instances
				.filter((instance) => environmentUsable(instance))
				.map((instance) => ({
					environment: instance.environment,
					status: "active" as const,
				})),
		}));
		return {
			organization: {
				slug: grant.member.slug,
				name: grant.member.name,
			},
			role: grant.member.role,
			mcpPermissions: runtime.effectivePermissions(grant, grant.member.role),
			limits: {
				projectLimit: store.config.projectLimit,
				memberLimit: grant.member.member_limit,
			},
			counts: {
				projects: organizationProjects.length,
				activeMembers: team.members.filter((member) => member.status === "active").length,
				pendingInvitations: team.invitations.filter((invitation) => invitation.status === "valid")
					.length,
			},
			setup: {
				projects: shownProjects,
				projectsTruncated: organizationProjects.length > shownProjects.length,
			},
			nextSteps: [
				"Use list_projects for the authorized project keys and available environments.",
				"Use get_environment_readiness with an explicit projectKey and environment for setup findings.",
			],
		};
	};

	const getEnvironmentReadiness = async (input: {
		readonly projectKey: string;
		readonly environment: "sandbox" | "production";
	}): Promise<unknown> => {
		const access = await runtime.freshEnvironmentAccess(input);
		const readiness: McpReadiness = await management.readiness(runtime.environmentContext(access));
		const nextSteps: string[] = [];
		if (readiness.ready) {
			nextSteps.push(
				"Setup checks currently pass. Readiness is informational and does not gate access or credential issuance.",
				"Use list_connections or get_credential_status for current environment state.",
			);
		} else {
			nextSteps.push("Use list_connections to see configured connections and drafts.");
			const setupActions = allowedActions(
				availableActionIds(runtime, access.grant, access.scope.environment),
				["integrations.setup", "projection.setup", "webhooks.manage", "credentials.manage"],
			);
			if (setupActions.length > 0)
				nextSteps.push(
					`Use get_quotum_browser_link with ${setupActions.join(", ")} to finish browser-only setup allowed for this connection.`,
				);
			else
				nextSteps.push(
					"No browser setup action is available to this connection. Ask an organization Owner or Admin with the required permission to finish setup.",
				);
			nextSteps.push(
				"Setup findings are informational and do not gate access or credential issuance.",
			);
		}
		return {
			...readiness,
			target: {
				projectKey: access.scope.projectKey,
				environment: access.scope.environment,
			},
			informational: true,
			nextSteps,
		};
	};

	const listConnections = async (input: {
		readonly projectKey: string;
		readonly environment: "sandbox" | "production";
	}): Promise<unknown> => {
		const access = await runtime.freshEnvironmentAccess(input);
		const connections: McpConnectionList = await management.listConnections(
			runtime.environmentContext(access),
		);
		const nextSteps = ["Connection settings and credentials are not included in this read."];
		const connectionActions = allowedActions(
			availableActionIds(runtime, access.grant, access.scope.environment),
			["integrations.setup", "projection.setup", "webhooks.manage"],
		);
		if (connectionActions.length > 0)
			nextSteps.push(
				`Use get_quotum_browser_link with ${connectionActions.join(", ")} to change connections in the browser.`,
			);
		else
			nextSteps.push(
				"No browser connection setup action is available to this connection. Ask an organization Owner or Admin with the required permission to change connections.",
			);
		nextSteps.push("Use get_environment_readiness to interpret current setup findings.");
		return {
			...connections,
			target: {
				projectKey: access.scope.projectKey,
				environment: access.scope.environment,
			},
			nextSteps,
		};
	};

	const getCredentialStatus = async (input: {
		readonly projectKey: string;
		readonly environment: "sandbox" | "production";
	}): Promise<unknown> => {
		const access = await runtime.freshEnvironmentAccess(input);
		const status: McpCredentialStatus = await management.credentialStatus(
			runtime.environmentContext(access),
		);
		const actions = availableActionIds(runtime, access.grant, access.scope.environment);
		const nextSteps = ["Credential status never includes credential values."];
		if (actions.has("credentials.manage"))
			nextSteps.push(
				"Use get_quotum_browser_link with credentials.manage to issue, rotate, or revoke an API key in the browser.",
			);
		else
			nextSteps.push(
				"No browser credential action is available to this connection. Ask an organization Owner or Admin with the required permission to manage credentials.",
			);
		return {
			...status,
			target: {
				projectKey: access.scope.projectKey,
				environment: access.scope.environment,
			},
			nextSteps,
		};
	};

	const listTeam = async (): Promise<unknown> => {
		const grant = await runtime.freshOrganizationGrant();
		const team: TeamView = await management.listTeam(runtime.organizationContext(grant));
		const actions = availableActionIds(runtime, grant);
		const nextSteps = actions.has("team.manage")
			? [
					"Use get_quotum_browser_link with team.manage to invite members or change roles in the browser.",
					"Use list_team's idleTimeoutMinutes for the current console idle timeout, then prepare organizations.session-timeout.update for browser approval. The timeout affects console members and the shortest timeout across active organizations wins. Shortening it can expire console sessions and it does not change MCP OAuth grants.",
				]
			: [
					"Ask an organization Owner or Admin to manage members, roles and the console idle timeout. This connection has no team management permission.",
					"list_team's idleTimeoutMinutes is the organization's console idle timeout and affects console members. The shortest timeout across active organizations wins.",
				];
		return { ...team, nextSteps };
	};

	const getProvisioningOperation = async (input: {
		readonly operationId: string;
	}): Promise<unknown> => {
		const grant = await runtime.freshOrganizationGrant();
		const operation: ProvisioningOperationView = await management.getProvisioning(
			runtime.organizationContext(grant),
			input.operationId,
		);
		const actions = availableActionIds(runtime, grant, "sandbox");
		const nextSteps: string[] = [];
		if (operation.retryable)
			nextSteps.push(
				"Provisioning is unfinished. Resume it through the browser workflow with an authorized account.",
			);
		if (operation.status === "succeeded" && operation.credentialDelivery === "available") {
			const actionsAllowed = allowedActions(actions, [
				"provisioning.credential",
				"credentials.manage",
			]);
			if (actionsAllowed.length > 0)
				nextSteps.push(
					`Use get_quotum_browser_link with ${actionsAllowed.join(", ")} to receive the initial sandbox credential once in the browser.`,
				);
			else
				nextSteps.push(
					"Ask an organization Owner or Admin with the required credential permission to deliver the sandbox credential in the browser.",
				);
		} else if (operation.status === "succeeded") {
			const actionsAllowed = allowedActions(actions, [
				"provisioning.credential",
				"credentials.manage",
			]);
			if (actionsAllowed.length > 0)
				nextSteps.push(
					`Use get_quotum_browser_link with ${actionsAllowed.join(", ")} to rotate or manage the sandbox credential in the browser.`,
				);
			else
				nextSteps.push(
					"Ask an organization Owner or Admin with the required credential permission to rotate or manage the sandbox credential in the browser.",
				);
		}
		if (nextSteps.length === 0)
			nextSteps.push(
				"Refresh this read after provisioning advances. No credential value is returned here.",
			);
		else if (operation.status === "succeeded")
			nextSteps.push("No credential value is returned here.");
		return { ...operation, nextSteps };
	};

	return {
		getOrganization,
		getEnvironmentReadiness,
		listConnections,
		getCredentialStatus,
		listTeam,
		getProvisioningOperation,
	};
}
