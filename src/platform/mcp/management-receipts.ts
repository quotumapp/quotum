import type { CredentialAccess } from "../../shared/credential-access";
import type { BillingChangePreview } from "../application/billing-changes";
import type { InvitationView, ProvisioningOperationView, TeamView } from "../contracts";
import { IdleTimeoutMinutesSchema } from "../schemas";
import { digest, MerchantError } from "../security";
import { canonicalJson } from "../step-up";
import type { MerchantStore } from "../store";
import type { SessionTimeoutExpectation, TeamMemberExpectation } from "../team";
import {
	managementAction,
	parseManagementBody,
	parseManagementParameters,
} from "./management-actions";
import type {
	McpDisclosure,
	McpManagementContext,
	McpOrganizationContext,
	ParsedManagementInput,
} from "./management-types";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const serverKeyPattern = new RegExp(`^mcp:(${uuidPattern.source.slice(1, -1)})$`);
const checkCodePattern = /^[A-Za-z0-9_.:-]{1,100}$/;
const provisioningStatuses = [
	"provisioning",
	"pending",
	"succeeded",
	"failed",
	"partially_provisioned",
] as const;
const stepEnvironments = ["sandbox", "production"] as const;
const stepStatuses = ["pending", "succeeded", "failed"] as const;
const credentialDeliveries = ["available", "delivered", "unavailable"] as const;
const invitationStatuses = [
	"valid",
	"expired",
	"used",
	"revoked",
	"replaced",
	"declined",
	"wrong_email",
	"already_member",
	"inviter_authority_lost",
	"seat_limit",
] as const;
const invitationRoles = ["Admin", "Developer", "Operator", "Viewer"] as const;
const memberRoles = ["Owner", ...invitationRoles] as const;
const memberStatuses = ["active", "suspended", "removed"] as const;

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}
function textField(value: unknown, max: number, min = 0): string | null {
	return typeof value === "string" && value.length >= min && value.length <= max ? value : null;
}
function isOneOf<T extends string>(allowed: readonly T[], value: unknown): value is T {
	return typeof value === "string" && (allowed as readonly string[]).includes(value);
}
function integerField(value: unknown, min = 0): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= min ? value : null;
}

export function parseManagementServerKey(key: string): string | null {
	const match = serverKeyPattern.exec(key);
	return match?.[1] ?? null;
}

export function safeProvisioningView(
	value: unknown,
	expectedOrganizationSlug: string,
	expectedOperationId?: string,
): ProvisioningOperationView | null {
	const item = record(value);
	if (!item) return null;
	const id = textField(item.id, 100, 1);
	const status = isOneOf(provisioningStatuses, item.status) ? item.status : null;
	const projectKey = textField(item.projectKey, 100, 1);
	const organizationSlug = textField(item.organizationSlug, 100, 1);
	const retryable = typeof item.retryable === "boolean" ? item.retryable : null;
	const credentialDelivery = isOneOf(credentialDeliveries, item.credentialDelivery)
		? item.credentialDelivery
		: null;
	const error = item.error === null ? null : textField(item.error, 300, 1);
	if (
		!id ||
		!status ||
		!projectKey ||
		organizationSlug !== expectedOrganizationSlug ||
		(expectedOperationId !== undefined && id !== expectedOperationId) ||
		retryable === null ||
		!credentialDelivery ||
		(item.error !== null && error === null) ||
		!Array.isArray(item.steps) ||
		item.steps.length > 4
	)
		return null;
	const steps: ProvisioningOperationView["steps"] = [];
	for (const candidate of item.steps) {
		const step = record(candidate);
		const environment =
			step && isOneOf(stepEnvironments, step.environment) ? step.environment : null;
		const stepStatus = step && isOneOf(stepStatuses, step.status) ? step.status : null;
		if (!environment || !stepStatus) return null;
		steps.push({ environment, status: stepStatus });
	}
	return {
		id,
		status,
		projectKey,
		organizationSlug,
		steps,
		retryable,
		credentialDelivery,
		error,
	};
}

export function safeInvitationView(
	value: unknown,
	expectedOrganizationSlug: string,
): InvitationView | null {
	const item = record(value);
	if (!item) return null;
	const id = textField(item.id, 100, 1);
	const organizationName = textField(item.organizationName, 200, 1);
	const organizationSlug = textField(item.organizationSlug, 100, 1);
	const email = textField(item.email, 320, 1);
	const role = isOneOf(invitationRoles, item.role) ? item.role : null;
	const expiresAt = textField(item.expiresAt, 100, 1);
	const status = isOneOf(invitationStatuses, item.status) ? item.status : null;
	if (
		!id ||
		!organizationName ||
		organizationSlug !== expectedOrganizationSlug ||
		!email ||
		!role ||
		!expiresAt ||
		!status
	)
		return null;
	return { id, organizationName, organizationSlug, email, role, expiresAt, status };
}

export function safeRevokedResult(value: unknown): { status: "revoked" } | null {
	return record(value)?.status === "revoked" ? { status: "revoked" } : null;
}

function safeProjectCreatedResult(value: unknown): { id: string } | null {
	const id = textField(record(value)?.id, 100, 1);
	return id && uuidPattern.test(id) ? { id } : null;
}

export function safeUpdatedResult(value: unknown): { status: "updated" } | null {
	return record(value)?.status === "updated" ? { status: "updated" } : null;
}

export function safeCredentialRotationResult(
	value: unknown,
	expectedAccess: CredentialAccess,
): { access: CredentialAccess } | null {
	const item = record(value);
	return item?.access === expectedAccess ? { access: expectedAccess } : null;
}

/** Only a freshly issued plaintext credential is handed to the caller; it is never stored. */
export function nativeCredentialDisclosure(value: unknown): McpDisclosure | undefined {
	const item = record(value);
	if (item?.credentialDisclosed !== true) return undefined;
	const credential = item.credential;
	return typeof credential === "string" && credential.length > 0
		? { kind: "credential", value: credential }
		: undefined;
}

export function safeCredentialRevocationResult(
	value: unknown,
): { access: "read_only"; revoked: boolean } | null {
	const item = record(value);
	return item?.access === "read_only" && typeof item.revoked === "boolean"
		? { access: "read_only", revoked: item.revoked }
		: null;
}

export function safeConnectionValidationResult(
	value: unknown,
	expectedDraftId: string,
): { draftId: string; eventVerified: boolean; checks: { code: string; passed: boolean }[] } | null {
	const item = record(value);
	if (!item || item.draftId !== expectedDraftId || typeof item.eventVerified !== "boolean")
		return null;
	if (!Array.isArray(item.checks) || item.checks.length > 100) return null;
	const checks: { code: string; passed: boolean }[] = [];
	for (const candidate of item.checks) {
		const check = record(candidate);
		const code = check ? textField(check.code, 100, 1) : null;
		const passed = check && typeof check.passed === "boolean" ? check.passed : null;
		if (!code || !checkCodePattern.test(code) || passed === null) return null;
		checks.push({ code, passed });
	}
	return { draftId: expectedDraftId, eventVerified: item.eventVerified, checks };
}

export function safeConnectionCommitResult(
	value: unknown,
): { connectionId: string; revision: number; enabled: boolean } | null {
	const item = record(value);
	if (!item) return null;
	const connectionId = textField(item.connectionId, 100, 1);
	const revision = integerField(item.revision);
	const enabled = typeof item.enabled === "boolean" ? item.enabled : null;
	if (!connectionId || revision === null || enabled === null) return null;
	return { connectionId, revision, enabled };
}

export function safeConnectionDisableResult(
	value: unknown,
): { enabled: false; revision: number } | null {
	const item = record(value);
	if (item?.enabled !== false) return null;
	const revision = integerField(item.revision);
	return revision === null ? null : { enabled: false, revision };
}

function previewInvitationEmailRole(
	preview: BillingChangePreview,
): { email: string; role: string } | null {
	const before = record(preview.before);
	const invitation = before ? record(before.invitation) : null;
	const email = invitation ? textField(invitation.email, 320, 1) : null;
	const role = invitation ? textField(invitation.role, 40, 1) : null;
	return email && role ? { email, role } : null;
}

export function membershipExpectationFromPreview(
	preview: BillingChangePreview,
): TeamMemberExpectation | null {
	const before = record(preview.before);
	const member = before ? record(before.member) : null;
	const memberId = member ? textField(member.id, 100, 1) : null;
	const role = member && isOneOf(memberRoles, member.role) ? member.role : null;
	const status = member && isOneOf(memberStatuses, member.status) ? member.status : null;
	return memberId && role && status ? { memberId, role, status } : null;
}

/** Server-only reviewed prior timeout for the organization settings action. */
export function sessionTimeoutExpectationFromPreview(
	preview: BillingChangePreview,
): SessionTimeoutExpectation | null {
	const before = record(preview.before);
	if (!before) return null;
	const organizationSlug = textField(before.organizationSlug, 100, 1);
	const idleTimeoutMinutes = IdleTimeoutMinutesSchema.safeParse(before.idleTimeoutMinutes);
	return organizationSlug && idleTimeoutMinutes.success
		? { organizationSlug, idleTimeoutMinutes: idleTimeoutMinutes.data }
		: null;
}

export function safeSessionTimeoutResult(
	value: unknown,
	expectedOrganizationSlug: string,
	expectedIdleTimeoutMinutes: TeamView["idleTimeoutMinutes"],
): Pick<TeamView, "organizationSlug" | "idleTimeoutMinutes"> | null {
	const item = record(value);
	if (!item) return null;
	const organizationSlug = textField(item.organizationSlug, 100, 1);
	const idleTimeoutMinutes = IdleTimeoutMinutesSchema.safeParse(item.idleTimeoutMinutes);
	if (
		!organizationSlug ||
		organizationSlug !== expectedOrganizationSlug ||
		!idleTimeoutMinutes.success ||
		idleTimeoutMinutes.data !== expectedIdleTimeoutMinutes
	)
		return null;
	return { organizationSlug, idleTimeoutMinutes: idleTimeoutMinutes.data };
}

/** Exact request hash `MerchantOnboarding`/`MerchantTeam` pass to `store.idempotent`. */
function nativeOrganizationRequestHash(
	context: McpOrganizationContext,
	parsed: ParsedManagementInput,
	preview: BillingChangePreview,
): string | null {
	switch (parsed.action) {
		case "projects.create": {
			const body = parseManagementBody("projects.create", parsed.body);
			return digest(
				JSON.stringify([
					"project.create",
					{ organizationSlug: context.organizationSlug, name: body.name, key: body.key },
				]),
			);
		}
		case "team.invitations.create": {
			const body = parseManagementBody("team.invitations.create", parsed.body);
			return digest(
				JSON.stringify([
					"invitation.create",
					{
						organizationSlug: context.organizationSlug,
						email: body.email,
						role: body.role,
					},
					undefined,
				]),
			);
		}
		case "team.invitations.resend": {
			const body = parseManagementBody("team.invitations.resend", parsed.body);
			const [invitationId] = parseManagementParameters(
				"team.invitations.resend",
				parsed.parameters,
			);
			const invitation = previewInvitationEmailRole(preview);
			if (!invitation || !invitationId) return null;
			return digest(
				JSON.stringify([
					"invitation.create",
					{
						organizationSlug: context.organizationSlug,
						email: invitation.email,
						role: body.role ?? invitation.role,
					},
					invitationId,
				]),
			);
		}
		case "team.invitations.revoke": {
			const [invitationId] = parseManagementParameters(
				"team.invitations.revoke",
				parsed.parameters,
			);
			if (!invitationId) return null;
			return digest(JSON.stringify(["invitation.revoke", invitationId, context.organizationSlug]));
		}
		case "team.members.update": {
			const body = parseManagementBody("team.members.update", parsed.body);
			const [memberId] = parseManagementParameters("team.members.update", parsed.parameters);
			if (!memberId) return null;
			const input: Record<string, unknown> = { organizationSlug: context.organizationSlug };
			if (body.role !== undefined) input.role = body.role;
			if (body.status !== undefined) input.status = body.status;
			return digest(JSON.stringify(["membership.update", memberId, input]));
		}
		case "organizations.session-timeout.update": {
			const body = parseManagementBody("organizations.session-timeout.update", parsed.body);
			return digest(
				JSON.stringify([
					"organization.session_timeout",
					{
						organizationSlug: context.organizationSlug,
						idleTimeoutMinutes: body.idleTimeoutMinutes,
					},
				]),
			);
		}
		default:
			return null;
	}
}

/** The native connection receipt action and keyed fingerprint the lifecycle stores. */
function nativeConnectionBinding(
	store: MerchantStore,
	parsed: ParsedManagementInput,
): { action: string; fingerprint: string } | null {
	let action: string;
	switch (parsed.action) {
		case "credentials.rotate": {
			const body = parseManagementBody("credentials.rotate", parsed.body);
			action = body.access === "full" ? "credential.rotate" : "credential.rotate:read_only";
			break;
		}
		case "credentials.revoke":
			action = "credential.revoke:read_only";
			break;
		case "connections.commit": {
			const [, versionId] = parseManagementParameters("connections.commit", parsed.parameters);
			if (!versionId) return null;
			action = `commit:${versionId}`;
			break;
		}
		case "connections.disable": {
			const [kind] = parseManagementParameters("connections.disable", parsed.parameters);
			const body = parseManagementBody("connections.disable", parsed.body);
			if (!kind) return null;
			action = `disable:${kind}:${body.expectedRevision}`;
			break;
		}
		default:
			return null;
	}
	return { action, fingerprint: store.hash(action) };
}

export function needsManagementReceipt(action: ParsedManagementInput["action"]): boolean {
	return (
		action === "projects.retry" ||
		action === "credentials.rotate" ||
		action === "credentials.revoke" ||
		action === "connections.validate" ||
		action === "connections.commit" ||
		action === "connections.disable"
	);
}

function managementReceiptHash(
	store: MerchantStore,
	context: McpManagementContext,
	parsed: ParsedManagementInput,
	preview: BillingChangePreview,
	key: string,
): string {
	const native = context.target === "environment" ? nativeConnectionBinding(store, parsed) : null;
	return digest(
		canonicalJson([
			"mcp.management.receipt",
			parsed.action,
			parsed.parameters,
			parsed.body,
			context.target,
			context.organizationSlug,
			context.target === "environment" ? context.scope : null,
			context.target === "environment" ? context.projectInstanceId : null,
			context.principalId,
			key,
			preview.fingerprint,
			native?.action ?? null,
			native?.fingerprint ?? null,
		]),
	);
}

export async function saveManagementReceipt(
	store: MerchantStore,
	context: McpManagementContext,
	parsed: ParsedManagementInput,
	preview: BillingChangePreview,
	key: string,
	data: unknown,
): Promise<void> {
	const hash = managementReceiptHash(store, context, parsed, preview, key);
	await store.sql.begin(async (tx) => {
		await tx`
			INSERT INTO platform_idempotency(principal_id,key,request_hash,result)
			VALUES(${context.principalId},${key},${hash},${JSON.stringify(data)}::text::jsonb)
			ON CONFLICT(principal_id,key) DO NOTHING`;
		const [row] = await tx<{ request_hash: string; result: unknown }[]>`
			SELECT request_hash,result FROM platform_idempotency
			WHERE principal_id=${context.principalId} AND key=${key} FOR UPDATE`;
		if (!row || row.request_hash !== hash)
			throw new MerchantError(
				"IDEMPOTENCY_CONFLICT",
				"Use a new idempotency key when the action changes.",
				409,
			);
		if (row.result === null) {
			await tx`
				UPDATE platform_idempotency SET result=${JSON.stringify(data)}::text::jsonb
				WHERE principal_id=${context.principalId} AND key=${key}`;
		} else if (digest(canonicalJson(row.result)) !== digest(canonicalJson(data))) {
			throw new MerchantError(
				"IDEMPOTENCY_CONFLICT",
				"Use a new idempotency key when the action changes.",
				409,
			);
		}
	});
}

function safeStoredData(
	context: McpManagementContext,
	parsed: ParsedManagementInput,
	preview: BillingChangePreview,
	value: unknown,
): unknown | null {
	switch (parsed.action) {
		case "projects.create":
			return context.target === "organization" ? safeProjectCreatedResult(value) : null;
		case "projects.retry": {
			if (context.target !== "organization") return null;
			const [operationId] = parseManagementParameters("projects.retry", parsed.parameters);
			return operationId
				? safeProvisioningView(value, context.organizationSlug, operationId)
				: null;
		}
		case "team.invitations.create": {
			if (context.target !== "organization") return null;
			const body = parseManagementBody("team.invitations.create", parsed.body);
			const invitation = safeInvitationView(value, context.organizationSlug);
			return invitation && invitation.email === body.email && invitation.role === body.role
				? invitation
				: null;
		}
		case "team.invitations.resend": {
			if (context.target !== "organization") return null;
			const body = parseManagementBody("team.invitations.resend", parsed.body);
			const invitation = safeInvitationView(value, context.organizationSlug);
			const before = previewInvitationEmailRole(preview);
			if (!invitation || !before) return null;
			return invitation.email === before.email && invitation.role === (body.role ?? before.role)
				? invitation
				: null;
		}
		case "team.invitations.revoke":
			return context.target === "organization" ? safeRevokedResult(value) : null;
		case "team.members.update":
			return context.target === "organization" ? safeUpdatedResult(value) : null;
		case "organizations.session-timeout.update": {
			if (context.target !== "organization") return null;
			const body = parseManagementBody("organizations.session-timeout.update", parsed.body);
			return safeSessionTimeoutResult(value, context.organizationSlug, body.idleTimeoutMinutes);
		}
		case "credentials.rotate": {
			if (context.target !== "environment") return null;
			const body = parseManagementBody("credentials.rotate", parsed.body);
			return safeCredentialRotationResult(value, body.access);
		}
		case "credentials.revoke":
			return context.target === "environment" ? safeCredentialRevocationResult(value) : null;
		case "connections.validate": {
			if (context.target !== "environment") return null;
			const [, draftId] = parseManagementParameters("connections.validate", parsed.parameters);
			return draftId ? safeConnectionValidationResult(value, draftId) : null;
		}
		case "connections.commit":
			return context.target === "environment" ? safeConnectionCommitResult(value) : null;
		case "connections.disable":
			return context.target === "environment" ? safeConnectionDisableResult(value) : null;
	}
}

export async function recoverManagementReceipt(
	store: MerchantStore,
	context: McpManagementContext,
	parsed: ParsedManagementInput,
	preview: BillingChangePreview,
	key: string,
): Promise<unknown | null> {
	const descriptor = managementAction(parsed.action);
	if (descriptor.target !== context.target) return null;
	if (!needsManagementReceipt(parsed.action)) {
		if (context.target !== "organization") return null;
		const expectedHash = nativeOrganizationRequestHash(context, parsed, preview);
		if (!expectedHash) return null;
		const [row] = await store.sql<{ request_hash: string; result: unknown }[]>`
			SELECT request_hash,result FROM platform_idempotency
			WHERE principal_id=${context.principalId} AND key=${key}`;
		if (!row || row.request_hash !== expectedHash || row.result === null) return null;
		const sanitized = safeStoredData(context, parsed, preview, row.result);
		if (sanitized === null) return null;
		if (parsed.action === "projects.create") {
			const id = textField(record(sanitized)?.id, 100, 1);
			if (!id) return null;
			const [operation] = await store.sql<{ id: string }[]>`
				SELECT op.id
				FROM platform_provisioning_operations op
				JOIN platform_projects p ON p.id=op.logical_project_id
				JOIN platform_organizations o ON o.id=p.organization_id
				WHERE op.id=${id} AND o.slug=${context.organizationSlug} AND o.status='active'`;
			if (!operation) return null;
		}
		return sanitized;
	}
	const expectedHash = managementReceiptHash(store, context, parsed, preview, key);
	const [row] = await store.sql<{ request_hash: string; result: unknown }[]>`
		SELECT request_hash,result FROM platform_idempotency
		WHERE principal_id=${context.principalId} AND key=${key}`;
	if (!row || row.request_hash !== expectedHash || row.result === null) return null;
	const sanitized = safeStoredData(context, parsed, preview, row.result);
	if (sanitized === null) return null;
	const native = context.target === "environment" ? nativeConnectionBinding(store, parsed) : null;
	if (native) {
		if (context.target !== "environment") return null;
		const [nativeRow] = await store.sql<
			{ action: string; request_fingerprint: string; result: unknown }[]
		>`
			SELECT action,request_fingerprint,result FROM platform_connection_operations
			WHERE project_instance_id=${context.projectInstanceId} AND request_key=${key}`;
		if (
			!nativeRow ||
			nativeRow.action !== native.action ||
			nativeRow.request_fingerprint !== native.fingerprint
		)
			return null;
		const nativeSanitized = safeStoredData(context, parsed, preview, nativeRow.result);
		if (
			nativeSanitized === null ||
			digest(canonicalJson(nativeSanitized)) !== digest(canonicalJson(sanitized))
		)
			return null;
	}
	return sanitized;
}
