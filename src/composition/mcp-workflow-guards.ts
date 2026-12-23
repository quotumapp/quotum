import { maxResultBytes } from "../mcp/results";
import type { McpTarget } from "../mcp/target";
import type { MerchantEnvironment, MerchantRole } from "../platform/contracts";
import type { McpWorkflowActionDefinition } from "./mcp-workflow-metadata";
import type { McpWorkflowGrant } from "./mcp-workflow-policy";
import { type SanitizedChangeView, workflowError } from "./mcp-workflow-views";

const roles: ReadonlySet<string> = new Set(["Owner", "Admin", "Developer", "Operator", "Viewer"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRole(value: unknown): value is MerchantRole {
	return typeof value === "string" && roles.has(value);
}

export function boundedText(value: string, limit = 400): string {
	const clean = Array.from(value, (character) => {
		const code = character.codePointAt(0) ?? 0;
		return code < 32 || code === 127 ? " " : character;
	})
		.join("")
		.replace(/\s+/gu, " ")
		.trim();
	return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`;
}

export function grantWithRole(grant: McpWorkflowGrant, role: MerchantRole): McpWorkflowGrant {
	if (grant.member.role === role) return grant;
	return { ...grant, member: { ...grant.member, role } };
}

export function validGrantShape(value: unknown): value is McpWorkflowGrant {
	if (!isRecord(value)) return false;
	if (
		typeof value.id !== "string" ||
		typeof value.principal_id !== "string" ||
		typeof value.organization_id !== "string" ||
		typeof value.organizationSlug !== "string" ||
		!isRecord(value.member) ||
		!isRole(value.member.role)
	)
		return false;
	return true;
}

export function ensureResultWithinBudget<T>(value: T): T {
	const text = JSON.stringify(value);
	if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > maxResultBytes)
		throw workflowError("RESULT_TOO_LARGE");
	return value;
}

export function validateViewAgainstGrant(
	view: SanitizedChangeView,
	definition: McpWorkflowActionDefinition,
):
	| {
			readonly kind: "organization";
			readonly environments: readonly MerchantEnvironment[];
	  }
	| {
			readonly kind: "merchant";
			readonly target: McpTarget;
			readonly environments: readonly MerchantEnvironment[];
	  } {
	if (definition.scope === "organization") {
		if (view.scope.kind !== "organization") throw workflowError("NOT_FOUND");
		return { kind: "organization", environments: [] };
	}
	if (
		view.scope.kind !== "merchant" ||
		view.scope.projectKey === undefined ||
		view.scope.environment === undefined
	)
		throw workflowError("NOT_FOUND");
	return {
		kind: "merchant",
		target: { projectKey: view.scope.projectKey, environment: view.scope.environment },
		environments: [view.scope.environment],
	};
}

const recoverableExecutionStatuses: ReadonlySet<string> = new Set([
	"completed",
	"applying",
	"needs_review",
	"stale",
	"failed",
]);

/**
 * Allows a direct execution only for an eligible pending proposal or a replay/recovery state.
 * Withdrawn, rejected, expired, pending and unknown statuses are refused without applying.
 */
export function assertDirectExecutionStatus(
	phase: "preflight" | "result",
	view: Pick<SanitizedChangeView, "status" | "directEligible">,
): void {
	if (phase === "preflight" && view.status === "pending" && view.directEligible === true) return;
	if (recoverableExecutionStatuses.has(view.status)) return;
	throw workflowError("ACTION_REJECTED");
}
