import { z } from "zod";
import { hasUnstorableText } from "../../shared/input-bounds";
import type { BillingChangeInput, BillingChangePreview } from "../application/billing-changes";
import { currentCredentialStateFingerprint, validationWindowMs } from "../connections/lifecycle";
import type { ConnectionKind } from "../connections/repository";
import type { MerchantConnections } from "../connections/service";
import type { MerchantCapability, ProvisioningOperationView, TeamView } from "../contracts";
import type { MerchantOnboarding } from "../onboarding";
import { digest, MerchantError, requireCapability } from "../security";
import { canonicalJson, type McpChangeApprovalBinding, mcpChangeApprovalBinding } from "../step-up";
import type { MerchantActor, MerchantStore } from "../store";
import type { MerchantTeam } from "../team";
import {
	managementAction,
	managementActions,
	managementCapability,
	parseManagementBody,
	parseManagementParameters,
} from "./management-actions";
import {
	membershipExpectationFromPreview,
	nativeCredentialDisclosure,
	needsManagementReceipt,
	parseManagementServerKey,
	recoverManagementReceipt,
	safeConnectionCommitResult,
	safeConnectionDisableResult,
	safeConnectionValidationResult,
	safeCredentialRevocationResult,
	safeCredentialRotationResult,
	safeInvitationView,
	safeProvisioningView,
	safeRevokedResult,
	safeSessionTimeoutResult,
	safeUpdatedResult,
	saveManagementReceipt,
	sessionTimeoutExpectationFromPreview,
} from "./management-receipts";
import type {
	McpConnectionList,
	McpCredentialStatus,
	McpEnvironmentContext,
	McpListedDraft,
	McpManagementApproval,
	McpManagementContext,
	McpManagementOutcome,
	McpManagementResult,
	McpOrganizationContext,
	McpReadiness,
	ParsedManagementInput,
} from "./management-types";

export type { McpChangeApproval } from "../step-up";
export type {
	McpManagementActionDescriptor,
	McpManagementActionName,
	McpManagementCapability,
	McpManagementPermission,
	McpManagementStepUpAction,
	McpManagementTarget,
} from "./management-actions";
export {
	managementAction,
	managementActionSchemas,
	managementActionSensitive,
	managementActions,
	managementCapability,
	managementChangeInputSchema,
	managementPermission,
	managementStepUpAction,
	parseManagementBody,
	parseManagementParameters,
} from "./management-actions";
export type {
	McpConnectionList,
	McpCredentialStatus,
	McpDisclosure,
	McpDisclosureKind,
	McpEnvironmentContext,
	McpListedConnection,
	McpListedDraft,
	McpManagementApproval,
	McpManagementContext,
	McpManagementResult,
	McpOrganizationContext,
	McpReadiness,
	McpReadinessConnection,
} from "./management-types";

export interface ConnectionVersionSnapshot {
	readonly id: string;
	readonly status: string;
	readonly validatedAt: string | null;
	readonly expiresAt: string;
	readonly eventVerifiedAt: string | null;
	readonly validationFresh: boolean;
}
export interface ConnectionSnapshot {
	readonly id: string;
	readonly kind: ConnectionKind;
	readonly revision: number;
	readonly enabled: boolean;
	readonly activeVersionId: string | null;
}

function parseManagementInput(input: BillingChangeInput): ParsedManagementInput {
	if (hasUnstorableText(input))
		throw new MerchantError(
			"INVALID_REQUEST",
			"Proposal text cannot contain NUL or unpaired surrogate characters.",
		);
	const descriptor = managementAction(input.action);
	const parameters = descriptor.parameters.safeParse(input.parameters);
	const body = descriptor.body.safeParse(input.body);
	if (!parameters.success || !body.success)
		throw new MerchantError("INVALID_REQUEST", "Invalid management change input.");
	return {
		descriptor,
		action: descriptor.action,
		parameters: parameters.data,
		body: body.data,
		input: {
			action: descriptor.action,
			parameters: parameters.data,
			body: body.data,
		},
	};
}

function failure(error: MerchantError): McpManagementResult {
	return {
		status: error.status,
		body: {
			success: false as const,
			error: {
				code: error.code,
				message: error.message,
				...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
			},
		},
	};
}

function ok(data: unknown): McpManagementResult {
	return { status: 200, body: { success: true as const, data } };
}

function staleFailure(): McpManagementResult {
	return failure(
		new MerchantError(
			"MANAGEMENT_CHANGE_STALE",
			"The reviewed state changed. Prepare a new proposal.",
			409,
		),
	);
}

function isStepUpFailure(error: unknown): boolean {
	return (
		error instanceof MerchantError &&
		(error.code === "STEP_UP_REQUIRED" ||
			error.code === "STEP_UP_EXPIRED" ||
			error.code === "STEP_UP_USED")
	);
}

export class McpManagement {
	readonly actions = managementActions;
	constructor(
		private readonly store: MerchantStore,
		private readonly onboarding: MerchantOnboarding,
		private readonly team: MerchantTeam,
		private readonly connections: MerchantConnections,
	) {}

	private requireWritesEnabled(): void {
		if (this.store.config.mcp?.writesEnabled !== true)
			throw new MerchantError("MCP_WRITES_DISABLED", "MCP writes are disabled.", 403);
	}

	private requireOrganizationTarget(context: McpManagementContext): McpOrganizationContext {
		if (context.target !== "organization")
			throw new MerchantError(
				"ACTION_REJECTED",
				"This management change requires an organization target.",
			);
		return context;
	}

	private requireEnvironmentTarget(context: McpManagementContext): McpEnvironmentContext {
		if (context.target !== "environment")
			throw new MerchantError(
				"ACTION_REJECTED",
				"This management change requires an environment target.",
			);
		if (
			context.scope.kind !== "merchant" ||
			context.scope.organizationSlug !== context.organizationSlug
		)
			throw new MerchantError("FORBIDDEN", "You no longer have access to this organization.", 403);
		return context;
	}

	private async organizationAccess(
		context: McpOrganizationContext,
		capability: MerchantCapability,
	) {
		const member = await this.store.membership(
			this.store.sql,
			context.principalId,
			context.organizationSlug,
		);
		requireCapability(member.role, capability);
		return member;
	}

	private async environmentAccess(context: McpEnvironmentContext, capability: MerchantCapability) {
		if (
			context.scope.kind !== "merchant" ||
			context.scope.organizationSlug !== context.organizationSlug
		)
			throw new MerchantError("FORBIDDEN", "You no longer have access to this organization.", 403);
		const member = await this.store.membership(
			this.store.sql,
			context.principalId,
			context.organizationSlug,
		);
		requireCapability(member.role, capability);
		const instance = await this.connections.scope(
			{ principalId: context.principalId },
			context.scope,
			false,
		);
		if (instance.id !== context.projectInstanceId)
			throw new MerchantError("CONTEXT_UNAVAILABLE", "This environment is unavailable.", 404);
		return { member, instance };
	}

	/** The verified principal's address for the native team view's masking rules. */
	private async principalEmail(principalId: string): Promise<string> {
		const [row] = await this.store.sql<
			{ email: string }[]
		>`SELECT u.email FROM platform_principals p JOIN platform_auth_users u ON u.id=p.auth_user_id WHERE p.id=${principalId} AND p.status='active' AND u.email_verified=true`;
		if (!row) throw new MerchantError("FORBIDDEN", "This account cannot access Quotum.", 403);
		return row.email;
	}

	private async teamManagementView(context: McpOrganizationContext) {
		const member = await this.organizationAccess(context, "team.manage");
		const email = await this.principalEmail(context.principalId);
		const view = await this.team.list(
			{ principalId: context.principalId, email },
			context.organizationSlug,
		);
		return { member, view };
	}

	private async provisioningView(
		context: McpOrganizationContext,
		operationId: string,
	): Promise<ProvisioningOperationView> {
		await this.organizationAccess(context, "billing.read");
		const [row] = await this.store.sql<{ id: string }[]>`
			SELECT op.id
			FROM platform_provisioning_operations op
			JOIN platform_projects p ON p.id=op.logical_project_id
			JOIN platform_organizations o ON o.id=p.organization_id
			WHERE op.id=${operationId} AND o.slug=${context.organizationSlug} AND o.status='active'`;
		if (!row) throw new MerchantError("NOT_FOUND", "Provisioning operation not found.", 404);
		return this.onboarding.view({ principalId: context.principalId }, operationId);
	}

	private async readConnectionVersionState(
		instanceId: string,
		kind: ConnectionKind,
		versionId: string,
	): Promise<{ version: ConnectionVersionSnapshot; connection: ConnectionSnapshot }> {
		const now = this.store.now();
		const [row] = await this.store.sql<
			{
				id: string;
				connection_id: string;
				status: string;
				validated_at: Date | null;
				expires_at: Date;
				event_verified_at: Date | null;
				connection_kind: ConnectionKind;
				connection_revision: number;
				connection_enabled: boolean;
				active_version_id: string | null;
			}[]
		>`
			SELECT v.id,v.connection_id,v.status,v.validated_at,v.expires_at,v.event_verified_at,
				c.kind AS connection_kind,c.revision AS connection_revision,
				c.enabled AS connection_enabled,c.active_version_id
			FROM platform_connection_versions v
			JOIN platform_connections c ON c.id=v.connection_id
			WHERE v.id=${versionId} AND v.project_instance_id=${instanceId}`;
		if (!row || row.connection_kind !== kind)
			throw new MerchantError("CONNECTION_NOT_FOUND", "Connection draft is unavailable.", 404);
		const effectiveStatus =
			row.status === "draft" || row.status === "validated"
				? row.expires_at.getTime() <= now.getTime()
					? "expired"
					: row.status
				: row.status;
		const validationFresh =
			row.validated_at !== null && row.validated_at.getTime() >= now.getTime() - validationWindowMs;
		return {
			version: {
				id: row.id,
				status: effectiveStatus,
				validatedAt: row.validated_at?.toISOString() ?? null,
				expiresAt: row.expires_at.toISOString(),
				eventVerifiedAt: row.event_verified_at?.toISOString() ?? null,
				validationFresh,
			},
			connection: {
				id: row.connection_id,
				kind: row.connection_kind,
				revision: Number(row.connection_revision),
				enabled: row.connection_enabled,
				activeVersionId: row.active_version_id,
			},
		};
	}

	private async readConnectionState(
		instanceId: string,
		kind: ConnectionKind,
	): Promise<ConnectionSnapshot> {
		const [row] = await this.store.sql<
			{
				id: string;
				kind: ConnectionKind;
				revision: number;
				enabled: boolean;
				active_version_id: string | null;
			}[]
		>`SELECT id,kind,revision,enabled,active_version_id FROM platform_connections WHERE project_instance_id=${instanceId} AND kind=${kind}`;
		if (!row) throw new MerchantError("CONNECTION_CHANGED", "Refresh this connection.", 409);
		return {
			id: row.id,
			kind: row.kind,
			revision: Number(row.revision),
			enabled: row.enabled,
			activeVersionId: row.active_version_id,
		};
	}

	/**
	 * Fresh safe state for one action. `validate` mirrors native preconditions for previews; apply
	 * compares only the snapshot fingerprint before letting the native service validate again.
	 */
	private async readState(
		context: McpManagementContext,
		parsed: ParsedManagementInput,
		validate: boolean,
	): Promise<{ before: unknown; after: unknown; fingerprint?: string }> {
		const { descriptor } = parsed;
		switch (parsed.action) {
			case "projects.create": {
				const org = this.requireOrganizationTarget(context);
				const body = parseManagementBody("projects.create", parsed.body);
				const member = await this.organizationAccess(org, "project.create");
				const projects = await this.store.sql<
					{ key: string; name: string }[]
				>`SELECT key,name FROM platform_projects WHERE organization_id=${member.organization_id} ORDER BY key,id`;
				if (validate) {
					if (projects.some((project) => project.key === body.key))
						throw new MerchantError(
							"PROJECT_KEY_UNAVAILABLE",
							"Choose a different project key.",
							409,
						);
					if (projects.length >= this.store.config.projectLimit)
						throw new MerchantError(
							"PROJECT_LIMIT_REACHED",
							"The organization has reached its project limit.",
							409,
						);
				}
				return {
					before: {
						organizationSlug: org.organizationSlug,
						projectLimit: this.store.config.projectLimit,
						projects: projects.map((project) => ({ key: project.key, name: project.name })),
					},
					after: {
						organizationSlug: org.organizationSlug,
						project: { name: body.name, key: body.key },
						provisioning: true,
					},
				};
			}
			case "projects.retry": {
				const org = this.requireOrganizationTarget(context);
				const [operationId] = parseManagementParameters("projects.retry", parsed.parameters);
				await this.organizationAccess(org, "project.create");
				const view = await this.provisioningView(org, operationId);
				return { before: view, after: { operationId, retry: true } };
			}
			case "team.invitations.create": {
				const org = this.requireOrganizationTarget(context);
				const body = parseManagementBody("team.invitations.create", parsed.body);
				const { view } = await this.teamManagementView(org);
				const member =
					view.members.find(
						(candidate) => candidate.email === body.email && candidate.status !== "removed",
					) ?? null;
				const invitation =
					view.invitations.find(
						(candidate) =>
							candidate.email === body.email &&
							(candidate.status === "valid" || candidate.status === "expired"),
					) ?? null;
				if (validate) {
					if (member?.status === "active")
						throw new MerchantError(
							"ALREADY_MEMBER",
							"This person is already an organization member.",
							409,
						);
					if (member)
						throw new MerchantError(
							"MEMBER_SUSPENDED",
							"This person is a suspended member. Reactivate their membership instead of inviting them.",
							409,
						);
					if (invitation?.status === "valid")
						throw new MerchantError(
							"INVITATION_EXISTS",
							"An invitation already exists. Resend it to issue a new link.",
							409,
						);
				}
				return {
					before: { organizationSlug: org.organizationSlug, member, invitation },
					after: {
						invitation: {
							email: body.email,
							role: body.role,
							replacesExpiredInvitation: invitation?.status === "expired",
						},
					},
				};
			}
			case "team.invitations.resend": {
				const org = this.requireOrganizationTarget(context);
				const [invitationId] = parseManagementParameters(
					"team.invitations.resend",
					parsed.parameters,
				);
				const body = parseManagementBody("team.invitations.resend", parsed.body);
				const { view } = await this.teamManagementView(org);
				const invitation = view.invitations.find((item) => item.id === invitationId) ?? null;
				if (!invitation)
					throw new MerchantError("INVITATION_NOT_FOUND", "Invitation not found.", 404);
				if (validate && invitation.status === "used")
					throw new MerchantError(
						"INVITATION_NOT_FOUND",
						"This invitation cannot be replaced.",
						404,
					);
				return {
					before: { organizationSlug: org.organizationSlug, invitation },
					after: {
						invitationId,
						email: invitation.email,
						role: body.role ?? invitation.role,
						resend: true,
					},
				};
			}
			case "team.invitations.revoke": {
				const org = this.requireOrganizationTarget(context);
				const [invitationId] = parseManagementParameters(
					"team.invitations.revoke",
					parsed.parameters,
				);
				const { view } = await this.teamManagementView(org);
				const invitation = view.invitations.find((item) => item.id === invitationId) ?? null;
				if (!invitation)
					throw new MerchantError("INVITATION_NOT_FOUND", "Invitation not found.", 404);
				if (validate && invitation.status === "used")
					throw new MerchantError("INVITATION_NOT_FOUND", "Invitation not found.", 404);
				return {
					before: { organizationSlug: org.organizationSlug, invitation },
					after: { invitationId, status: "revoked" },
				};
			}
			case "team.members.update": {
				const org = this.requireOrganizationTarget(context);
				const [memberId] = parseManagementParameters("team.members.update", parsed.parameters);
				const body = parseManagementBody("team.members.update", parsed.body);
				const { member: actor, view } = await this.teamManagementView(org);
				const member = view.members.find((item) => item.id === memberId) ?? null;
				if (!member) throw new MerchantError("NOT_FOUND", "Member not found.", 404);
				if (validate) {
					if (member.status === "removed")
						throw new MerchantError(
							"MEMBER_REMOVED",
							"This person was removed. Invite them again to restore their access.",
							409,
						);
					if (member.role === "Owner")
						throw new MerchantError(
							"OWNER_PROTECTED",
							"Owner changes require an ownership transfer.",
							403,
						);
					const nextStatus = body.status ?? member.status;
					if (nextStatus === "active" && member.status !== "active") {
						const active = view.members.filter((item) => item.status === "active").length;
						if (active >= actor.member_limit)
							throw new MerchantError(
								"SEAT_LIMIT",
								"The organization has reached its member limit.",
								409,
							);
					}
				}
				return {
					before: { organizationSlug: org.organizationSlug, member },
					after: {
						memberId,
						role: body.role ?? member.role,
						status: body.status ?? member.status,
					},
				};
			}
			case "organizations.session-timeout.update": {
				const org = this.requireOrganizationTarget(context);
				const body = parseManagementBody("organizations.session-timeout.update", parsed.body);
				const member = await this.organizationAccess(org, "team.manage");
				return {
					before: {
						organizationSlug: org.organizationSlug,
						idleTimeoutMinutes: member.session_idle_timeout_minutes,
					},
					after: { idleTimeoutMinutes: body.idleTimeoutMinutes },
				};
			}
			case "credentials.rotate": {
				const env = this.requireEnvironmentTarget(context);
				const body = parseManagementBody("credentials.rotate", parsed.body);
				await this.environmentAccess(env, managementCapability(descriptor, env.scope.environment));
				const before = await this.connections.credentialStatus(
					{ principalId: env.principalId },
					env.scope,
				);
				const status = body.access === "full" ? before.full : before.readOnly;
				const fingerprint = await currentCredentialStateFingerprint(
					this.store.sql,
					(value) => this.store.hash(value),
					env.projectInstanceId,
					body.access,
					this.store.now(),
				);
				return {
					before,
					after: {
						access: body.access,
						credentialIssued: true,
						replacesLiveCredential: status.live,
					},
					fingerprint,
				};
			}
			case "credentials.revoke": {
				const env = this.requireEnvironmentTarget(context);
				await this.environmentAccess(env, managementCapability(descriptor, env.scope.environment));
				const before = await this.connections.credentialStatus(
					{ principalId: env.principalId },
					env.scope,
				);
				const fingerprint = await currentCredentialStateFingerprint(
					this.store.sql,
					(value) => this.store.hash(value),
					env.projectInstanceId,
					"read_only",
					this.store.now(),
				);
				return {
					before,
					after: { access: "read_only", revoked: before.readOnly.live },
					fingerprint,
				};
			}
			case "connections.validate": {
				const env = this.requireEnvironmentTarget(context);
				const [kind, versionId] = parseManagementParameters(
					"connections.validate",
					parsed.parameters,
				);
				await this.environmentAccess(env, managementCapability(descriptor, env.scope.environment));
				const state = await this.readConnectionVersionState(env.projectInstanceId, kind, versionId);
				if (
					validate &&
					state.version.status !== "active" &&
					state.version.status !== "draft" &&
					state.version.status !== "validated"
				)
					throw new MerchantError(
						"CONNECTION_DRAFT_EXPIRED",
						"Create a fresh connection draft.",
						409,
					);
				return {
					before: { kind, version: state.version, connection: state.connection },
					after: { kind, versionId, validate: true },
				};
			}
			case "connections.commit": {
				const env = this.requireEnvironmentTarget(context);
				const [kind, versionId] = parseManagementParameters(
					"connections.commit",
					parsed.parameters,
				);
				await this.environmentAccess(env, managementCapability(descriptor, env.scope.environment));
				const state = await this.readConnectionVersionState(env.projectInstanceId, kind, versionId);
				if (validate) {
					if (state.version.status !== "draft" && state.version.status !== "validated")
						throw new MerchantError(
							"CONNECTION_DRAFT_EXPIRED",
							"Create a fresh connection draft.",
							409,
						);
					if (!state.version.validationFresh)
						throw new MerchantError(
							"CONNECTION_VALIDATION_REQUIRED",
							"Verify this connection again.",
							409,
						);
					if (
						env.scope.environment === "production" &&
						kind !== "projection" &&
						!state.version.eventVerifiedAt
					)
						throw new MerchantError(
							"PROVIDER_EVENT_REQUIRED",
							"Verify provider event delivery before enabling this production connection.",
							409,
						);
				}
				return {
					before: { kind, version: state.version, connection: state.connection },
					after: {
						kind,
						connectionId: state.connection.id,
						activeVersionId: versionId,
						enabled: true,
						revision: state.connection.revision + 1,
					},
				};
			}
			case "connections.disable": {
				const env = this.requireEnvironmentTarget(context);
				const [kind] = parseManagementParameters("connections.disable", parsed.parameters);
				const body = parseManagementBody("connections.disable", parsed.body);
				await this.environmentAccess(env, managementCapability(descriptor, env.scope.environment));
				const connection = await this.readConnectionState(env.projectInstanceId, kind);
				if (validate && connection.revision !== body.expectedRevision)
					throw new MerchantError("CONNECTION_CHANGED", "Refresh this connection.", 409);
				return {
					before: { kind, connection },
					after: {
						kind,
						enabled: false,
						revision: body.expectedRevision + 1,
					},
				};
			}
		}
	}

	async prepare(
		context: McpManagementContext,
		input: BillingChangeInput,
	): Promise<BillingChangePreview> {
		this.requireWritesEnabled();
		const parsed = parseManagementInput(input);
		const { before, after, fingerprint } = await this.readState(context, parsed, true);
		return {
			input: parsed.input,
			before,
			after,
			fingerprint: fingerprint ?? digest(canonicalJson(before)),
		};
	}

	/**
	 * Recover a confirmed, sanitized receipt without running the native action again. Missing,
	 * mismatched, unrelated or no-longer-authorized receipts return null. A receipt exists only
	 * after a successful native operation committed; unknown effects stay for lifecycle review.
	 */
	async recover(
		context: McpManagementContext,
		preview: BillingChangePreview,
		key: string,
	): Promise<McpManagementResult | null> {
		if (parseManagementServerKey(key) === null) return null;
		let parsed: ParsedManagementInput;
		try {
			parsed = parseManagementInput(preview.input);
		} catch (error) {
			if (error instanceof MerchantError) return null;
			throw error;
		}
		const credentialAction =
			parsed.action === "credentials.rotate" || parsed.action === "credentials.revoke";
		if (credentialAction) {
			if (!/^[a-f0-9]{64}$/.test(preview.fingerprint)) return null;
		} else if (preview.fingerprint !== digest(canonicalJson(preview.before))) return null;
		try {
			const descriptor = managementAction(parsed.action);
			if (descriptor.target !== context.target) return null;
			if (context.target === "organization") {
				await this.organizationAccess(context, managementCapability(descriptor));
			} else {
				await this.environmentAccess(
					context,
					managementCapability(descriptor, context.scope.environment),
				);
			}
			const data = await recoverManagementReceipt(this.store, context, parsed, preview, key);
			return data === null ? null : ok(data);
		} catch (error) {
			if (error instanceof MerchantError) return null;
			throw error;
		}
	}

	async apply(
		context: McpManagementContext,
		preview: BillingChangePreview,
		key: string,
		identity: MerchantActor,
		approval: McpManagementApproval,
	): Promise<McpManagementResult> {
		this.requireWritesEnabled();
		const parsed = parseManagementInput(preview.input);
		const binding = mcpChangeApprovalBinding(approval);
		if (key !== `mcp:${approval.changeId}`)
			throw new MerchantError("ACTION_REJECTED", "Invalid change idempotency key.");
		if (identity.principalId !== context.principalId)
			throw new MerchantError("FORBIDDEN", "You no longer have access to this organization.", 403);
		if (
			!("authorizeAuto" in identity) &&
			(typeof identity.sessionId !== "string" || identity.sessionId.length === 0)
		)
			throw new MerchantError("UNAUTHORIZED", "Sign in again.", 401);
		const recovered = await this.recover(context, preview, key);
		if (recovered) return recovered;
		let outcome: McpManagementOutcome;
		try {
			const state = await this.readState(context, parsed, false);
			const stateFingerprint = state.fingerprint ?? digest(canonicalJson(state.before));
			if (stateFingerprint !== preview.fingerprint) return staleFailure();
			outcome = await this.perform(context, parsed, preview, key, identity, binding);
		} catch (error) {
			if (isStepUpFailure(error)) throw error;
			if (error instanceof MerchantError)
				return error.status === 409 ? staleFailure() : failure(error);
			throw error;
		}
		if (needsManagementReceipt(parsed.action))
			await saveManagementReceipt(this.store, context, parsed, preview, key, outcome.data);
		return {
			status: 200,
			body: { success: true as const, data: outcome.data },
			...(outcome.disclosure === undefined ? {} : { disclosure: outcome.disclosure }),
		};
	}

	private async perform(
		context: McpManagementContext,
		parsed: ParsedManagementInput,
		preview: BillingChangePreview,
		key: string,
		identity: MerchantActor,
		binding: McpChangeApprovalBinding,
	): Promise<McpManagementOutcome> {
		switch (parsed.action) {
			case "projects.create": {
				const org = this.requireOrganizationTarget(context);
				const body = parseManagementBody("projects.create", parsed.body);
				const result = await this.onboarding.createProject(identity, key, {
					organizationSlug: org.organizationSlug,
					name: body.name,
					key: body.key,
				});
				const data = safeProvisioningView(result, org.organizationSlug);
				if (!data) throw new Error("Unexpected provisioning operation result.");
				return { data };
			}
			case "projects.retry": {
				const org = this.requireOrganizationTarget(context);
				const [operationId] = parseManagementParameters("projects.retry", parsed.parameters);
				const result = await this.onboarding.resume(identity, operationId);
				const data = safeProvisioningView(result, org.organizationSlug, operationId);
				if (!data) throw new Error("Unexpected provisioning operation result.");
				return { data };
			}
			case "team.invitations.create": {
				const org = this.requireOrganizationTarget(context);
				const body = parseManagementBody("team.invitations.create", parsed.body);
				const result = await this.team.invite(identity, key, {
					organizationSlug: org.organizationSlug,
					email: body.email,
					role: body.role,
				});
				const data = safeInvitationView(result, org.organizationSlug);
				if (!data || data.email !== body.email || data.role !== body.role)
					throw new Error("Unexpected invitation result.");
				return { data };
			}
			case "team.invitations.resend": {
				const org = this.requireOrganizationTarget(context);
				const [invitationId] = parseManagementParameters(
					"team.invitations.resend",
					parsed.parameters,
				);
				const body = parseManagementBody("team.invitations.resend", parsed.body);
				const result = await this.team.resend(
					identity,
					key,
					invitationId,
					org.organizationSlug,
					body.role,
				);
				const data = safeInvitationView(result, org.organizationSlug);
				if (!data) throw new Error("Unexpected invitation result.");
				return { data };
			}
			case "team.invitations.revoke": {
				const org = this.requireOrganizationTarget(context);
				const [invitationId] = parseManagementParameters(
					"team.invitations.revoke",
					parsed.parameters,
				);
				const result = await this.team.revoke(identity, key, invitationId, org.organizationSlug);
				const data = safeRevokedResult(result);
				if (!data) throw new Error("Unexpected invitation result.");
				return { data };
			}
			case "team.members.update": {
				const org = this.requireOrganizationTarget(context);
				const [memberId] = parseManagementParameters("team.members.update", parsed.parameters);
				const body = parseManagementBody("team.members.update", parsed.body);
				const expectation = membershipExpectationFromPreview(preview);
				if (!expectation) throw new Error("Unexpected member preview.");
				const result = await this.team.updateMember(
					identity,
					key,
					memberId,
					{
						organizationSlug: org.organizationSlug,
						...(body.role === undefined ? {} : { role: body.role }),
						...(body.status === undefined ? {} : { status: body.status }),
					},
					expectation,
				);
				const data = safeUpdatedResult(result);
				if (!data) throw new Error("Unexpected member result.");
				return { data };
			}
			case "organizations.session-timeout.update": {
				const org = this.requireOrganizationTarget(context);
				const body = parseManagementBody("organizations.session-timeout.update", parsed.body);
				const expectation = sessionTimeoutExpectationFromPreview(preview);
				if (!expectation || expectation.organizationSlug !== org.organizationSlug)
					throw new MerchantError(
						"MANAGEMENT_CHANGE_STALE",
						"The reviewed state changed. Prepare a new proposal.",
						409,
					);
				const result = await this.team.setSessionTimeout(
					identity,
					key,
					{
						organizationSlug: org.organizationSlug,
						idleTimeoutMinutes: body.idleTimeoutMinutes,
					},
					expectation,
				);
				const data = safeSessionTimeoutResult(
					result,
					org.organizationSlug,
					body.idleTimeoutMinutes,
				);
				if (!data) throw new Error("Unexpected session timeout result.");
				return { data };
			}
			case "credentials.rotate": {
				const env = this.requireEnvironmentTarget(context);
				const body = parseManagementBody("credentials.rotate", parsed.body);
				const result = await this.connections.rotateCredential(
					identity,
					env.scope,
					key,
					binding,
					body.access,
					{ access: body.access, fingerprint: preview.fingerprint },
				);
				const disclosure = nativeCredentialDisclosure(result);
				const data = safeCredentialRotationResult(result, body.access);
				if (!data) throw new Error("Unexpected credential result.");
				return { data, ...(disclosure === undefined ? {} : { disclosure }) };
			}
			case "credentials.revoke": {
				const env = this.requireEnvironmentTarget(context);
				const result = await this.connections.revokeCredential(identity, env.scope, key, binding, {
					access: "read_only",
					fingerprint: preview.fingerprint,
				});
				const data = safeCredentialRevocationResult(result);
				if (!data) throw new Error("Unexpected credential result.");
				return { data };
			}
			case "connections.validate": {
				const env = this.requireEnvironmentTarget(context);
				const [kind, versionId] = parseManagementParameters(
					"connections.validate",
					parsed.parameters,
				);
				const result = await this.connections.validate(identity, env.scope, kind, versionId);
				const data = safeConnectionValidationResult(result, versionId);
				if (!data) throw new Error("Unexpected connection validation result.");
				return { data };
			}
			case "connections.commit": {
				const env = this.requireEnvironmentTarget(context);
				const [kind, versionId] = parseManagementParameters(
					"connections.commit",
					parsed.parameters,
				);
				const result = await this.connections.commit(
					identity,
					env.scope,
					kind,
					versionId,
					key,
					binding,
				);
				const data = safeConnectionCommitResult(result);
				if (!data) throw new Error("Unexpected connection commit result.");
				return { data };
			}
			case "connections.disable": {
				const env = this.requireEnvironmentTarget(context);
				const [kind] = parseManagementParameters("connections.disable", parsed.parameters);
				const body = parseManagementBody("connections.disable", parsed.body);
				const result = await this.connections.disable(
					identity,
					env.scope,
					kind,
					key,
					body.expectedRevision,
					binding,
				);
				const data = safeConnectionDisableResult(result);
				if (!data) throw new Error("Unexpected connection disable result.");
				return { data };
			}
		}
	}

	async listTeam(context: McpOrganizationContext): Promise<TeamView> {
		const org = this.requireOrganizationTarget(context);
		await this.organizationAccess(org, "billing.read");
		const email = await this.principalEmail(org.principalId);
		return this.team.list({ principalId: org.principalId, email }, org.organizationSlug);
	}

	async getProvisioning(
		context: McpOrganizationContext,
		operationId: string,
	): Promise<ProvisioningOperationView> {
		const org = this.requireOrganizationTarget(context);
		const parsed = z.uuid().safeParse(operationId);
		if (!parsed.success)
			throw new MerchantError("INVALID_REQUEST", "Invalid provisioning operation.");
		return this.provisioningView(org, parsed.data);
	}

	async listConnections(context: McpEnvironmentContext): Promise<McpConnectionList> {
		const env = this.requireEnvironmentTarget(context);
		const { instance } = await this.environmentAccess(env, "billing.read");
		const rows = await this.store.sql<
			{
				id: string;
				kind: ConnectionKind;
				revision: number;
				enabled: boolean;
				active_version_id: string | null;
				validated_at: Date | null;
				event_verified_at: Date | null;
			}[]
		>`
			SELECT c.id,c.kind,c.revision,c.enabled,c.active_version_id,v.validated_at,v.event_verified_at
			FROM platform_connections c
			LEFT JOIN platform_connection_versions v ON v.connection_id=c.id AND v.id=c.active_version_id
			WHERE c.project_instance_id=${instance.id}
			ORDER BY c.kind`;
		const drafts = await this.store.sql<
			{
				id: string;
				connection_id: string;
				status: "draft" | "validated";
				validated_at: Date | null;
				expires_at: Date;
			}[]
		>`
			SELECT id,connection_id,status,validated_at,expires_at
			FROM (
				SELECT id,connection_id,status,validated_at,expires_at,
					row_number() OVER (
						PARTITION BY connection_id ORDER BY created_at DESC,id DESC
					) AS position
				FROM platform_connection_versions
				WHERE project_instance_id=${instance.id}
					AND status IN ('draft','validated') AND expires_at>${this.store.now()}
			) ranked
			WHERE position<=20
			ORDER BY connection_id,position`;
		const byConnection = new Map<string, McpListedDraft[]>();
		for (const draft of drafts) {
			const list = byConnection.get(draft.connection_id) ?? [];
			list.push({
				id: draft.id,
				status: draft.status,
				validatedAt: draft.validated_at?.toISOString() ?? null,
				expiresAt: draft.expires_at.toISOString(),
			});
			byConnection.set(draft.connection_id, list);
		}
		return {
			connections: rows.map((row) => ({
				id: row.id,
				kind: row.kind,
				revision: Number(row.revision),
				enabled: row.enabled,
				activeVersionId: row.active_version_id,
				validatedAt: row.validated_at?.toISOString() ?? null,
				eventVerifiedAt: row.event_verified_at?.toISOString() ?? null,
				drafts: byConnection.get(row.id) ?? [],
			})),
		};
	}

	async readiness(context: McpEnvironmentContext): Promise<McpReadiness> {
		const env = this.requireEnvironmentTarget(context);
		await this.environmentAccess(env, "billing.read");
		const result = await this.connections.readiness({ principalId: env.principalId }, env.scope);
		return {
			instanceId: result.instanceId,
			instanceKey: result.instanceKey,
			lifecycleStatus: result.lifecycleStatus,
			ready: result.ready,
			blockers: [...result.blockers],
			blockerDetails: [...result.blockerDetails],
			catalogRevisionId: result.catalogRevisionId,
			connections: result.connections.map((connection) => ({
				id: connection.id,
				kind: connection.kind,
				revision: Number(connection.revision),
				enabled: connection.enabled,
				activeVersionId: connection.active_version_id,
				validatedAt: connection.validated_at?.toISOString() ?? null,
				eventVerifiedAt: connection.event_verified_at?.toISOString() ?? null,
			})),
			fingerprint: result.fingerprint,
		};
	}

	async credentialStatus(context: McpEnvironmentContext): Promise<McpCredentialStatus> {
		const env = this.requireEnvironmentTarget(context);
		await this.environmentAccess(env, "billing.read");
		return this.connections.credentialStatus({ principalId: env.principalId }, env.scope);
	}

	async preparePromotion(context: McpEnvironmentContext): Promise<unknown> {
		const env = this.requireEnvironmentTarget(context);
		if (env.scope.environment !== "production")
			throw new MerchantError("INVALID_PROMOTION", "Select the production environment.");
		await this.environmentAccess(env, "catalog.author");
		return this.connections.preparePromotion({ principalId: env.principalId }, env.scope);
	}
}
