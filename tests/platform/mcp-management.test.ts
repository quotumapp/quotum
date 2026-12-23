import { describe, expect, it } from "bun:test";
import { credentialStateFingerprint } from "../../src/platform/connections/lifecycle";
import {
	managementAction,
	managementActionSensitive,
	managementActions,
	managementCapability,
	managementChangeInputSchema,
	managementPermission,
	managementStepUpAction,
} from "../../src/platform/mcp/management-actions";
import {
	isMcpChangeApprovalBinding,
	isMcpChangeApprovalTarget,
	mcpChangeApprovalBinding,
	mcpChangeApprovalTarget,
	mutationTarget,
} from "../../src/platform/step-up";

describe("MCP management action registry", () => {
	it("registers exact actions, targets and capability metadata", () => {
		expect(managementActions.map((descriptor) => descriptor.action)).toEqual([
			"projects.create",
			"projects.retry",
			"team.invitations.create",
			"team.invitations.resend",
			"team.invitations.revoke",
			"team.members.update",
			"organizations.session-timeout.update",
			"credentials.rotate",
			"credentials.revoke",
			"connections.validate",
			"connections.commit",
			"connections.disable",
		]);
		for (const descriptor of managementActions) {
			expect(descriptor.summary.length).toBeGreaterThan(10);
			expect(descriptor.alwaysSensitive).toBe(false);
		}
		for (const action of [
			"projects.create",
			"projects.retry",
			"team.invitations.create",
			"team.invitations.resend",
			"team.invitations.revoke",
			"team.members.update",
			"organizations.session-timeout.update",
		] as const) {
			expect(managementAction(action).target).toBe("organization");
			expect(managementStepUpAction(action, {})).toBeNull();
			expect(managementAction(action).nativeStepUp).toBe(false);
			expect(managementActionSensitive(action, "production")).toBe(false);
		}
		for (const action of [
			"credentials.rotate",
			"credentials.revoke",
			"connections.validate",
			"connections.commit",
			"connections.disable",
		] as const) {
			expect(managementAction(action).target).toBe("environment");
			expect(managementActionSensitive(action, "sandbox")).toBe(false);
			expect(managementActionSensitive(action, "production")).toBe(true);
		}
		expect(managementPermission("projects.create")).toBe("project.create");
		expect(managementCapability("projects.retry")).toBe("project.create");
		expect(managementPermission("team.invitations.create")).toBe("team.manage");
		expect(managementCapability("team.members.update")).toBe("team.manage");
		expect(managementPermission("organizations.session-timeout.update")).toBe("team.manage");
		expect(managementCapability("organizations.session-timeout.update")).toBe("team.manage");
		for (const action of ["credentials.rotate", "credentials.revoke"] as const) {
			expect(managementPermission(action, "sandbox")).toBe("credentials.sandbox");
			expect(managementPermission(action, "production")).toBe("credentials.production");
			expect(managementCapability(action, "sandbox")).toBe("sandbox.credentials.rotate");
			expect(managementCapability(action, "production")).toBe("production.credentials.rotate");
		}
		for (const action of [
			"connections.validate",
			"connections.commit",
			"connections.disable",
		] as const) {
			expect(managementPermission(action, "sandbox")).toBe("integrations.sandbox");
			expect(managementPermission(action, "production")).toBe("integrations.production");
			expect(managementCapability(action, "sandbox")).toBe("sandbox.configure");
			expect(managementCapability(action, "production")).toBe("production.connections.manage");
			expect(managementStepUpAction(action, {})).toBe("connections.manage");
		}
		expect(managementStepUpAction("credentials.rotate", { access: "full" })).toBe(
			"credentials.rotate",
		);
		expect(managementStepUpAction("credentials.rotate", { access: "read_only" })).toBe(
			"credentials.rotate_read_only",
		);
		expect(managementStepUpAction("credentials.revoke", { access: "read_only" })).toBe(
			"credentials.revoke_read_only",
		);
		expect(managementAction("credentials.rotate").nativeStepUp).toBe(true);
		expect(managementAction("credentials.revoke").nativeStepUp).toBe(true);
		expect(managementAction("connections.validate").nativeStepUp).toBe(false);
		expect(managementAction("connections.commit").nativeStepUp).toBe(true);
		expect(managementAction("connections.disable").nativeStepUp).toBe(true);
	});

	it("rejects unknown actions and fields outside the strict schemas", () => {
		expect(() => managementAction("webhooks.create")).toThrow(
			expect.objectContaining({ code: "ACTION_REJECTED" }),
		);
		const project = managementAction("projects.create");
		expect(
			project.body.safeParse({ name: "Example", key: "example", organizationSlug: "acme" }).success,
		).toBe(false);
		expect(project.body.safeParse({ name: "Example", key: "example" }).success).toBe(true);
		expect(project.parameters.safeParse([]).success).toBe(true);
		expect(project.parameters.safeParse(["extra"]).success).toBe(false);
		expect(
			managementAction("projects.retry").parameters.safeParse([crypto.randomUUID()]).success,
		).toBe(true);
		expect(managementAction("projects.retry").parameters.safeParse(["bad"]).success).toBe(false);

		const invite = managementAction("team.invitations.create");
		expect(invite.body.safeParse({ email: "Person@Example.com", role: "Developer" })).toMatchObject(
			{
				success: true,
				data: { email: "person@example.com", role: "Developer" },
			},
		);
		expect(invite.body.safeParse({ email: "person@example.com", role: "Owner" }).success).toBe(
			false,
		);
		expect(
			invite.body.safeParse({
				email: "person@example.com",
				role: "Developer",
				organizationSlug: "acme",
			}).success,
		).toBe(false);
		const member = managementAction("team.members.update");
		expect(member.body.safeParse({}).success).toBe(false);
		expect(member.body.safeParse({ status: "removed" }).success).toBe(true);
		expect(member.body.safeParse({ role: "Owner" }).success).toBe(false);

		const timeout = managementAction("organizations.session-timeout.update");
		expect(timeout.parameters.safeParse([]).success).toBe(true);
		expect(timeout.parameters.safeParse(["extra"]).success).toBe(false);
		for (const minutes of [15, 30, 60, 240, 480, 720, 1440, 4320, 10080]) {
			expect(timeout.body.safeParse({ idleTimeoutMinutes: minutes }).success).toBe(true);
		}
		for (const invalid of [0, 14, 16, 30.5, 10081, "15", null]) {
			expect(timeout.body.safeParse({ idleTimeoutMinutes: invalid }).success).toBe(false);
		}
		for (const extra of [
			{ organizationSlug: "acme" },
			{ projectKey: "app" },
			{ environment: "sandbox" },
			{ parameters: [] },
		]) {
			expect(timeout.body.safeParse({ idleTimeoutMinutes: 60, ...extra }).success).toBe(false);
		}
		expect(
			managementChangeInputSchema.safeParse({
				action: "organizations.session-timeout.update",
				parameters: [],
				body: { idleTimeoutMinutes: 60 },
			}).success,
		).toBe(true);
		expect(
			managementChangeInputSchema.safeParse({
				action: "organizations.session-timeout.update",
				parameters: [],
				body: { idleTimeoutMinutes: 16 },
			}).success,
		).toBe(false);

		const credentials = managementAction("credentials.rotate");
		expect(credentials.body.safeParse({}).success).toBe(false);
		expect(credentials.body.parse({ access: "full" })).toEqual({ access: "full" });
		expect(credentials.body.safeParse({ access: "read_only" }).success).toBe(true);
		expect(credentials.body.safeParse({ access: "full", settings: {} }).success).toBe(false);
		expect(credentials.body.safeParse({ access: "other" }).success).toBe(false);
		expect(
			managementChangeInputSchema.safeParse({
				action: "credentials.rotate",
				parameters: [],
				body: {},
			}).success,
		).toBe(false);
		const revoke = managementAction("credentials.revoke");
		expect(revoke.body.safeParse({ access: "read_only" }).success).toBe(true);
		expect(revoke.body.safeParse({ access: "full" }).success).toBe(false);

		const versionId = crypto.randomUUID();
		const validate = managementAction("connections.validate");
		expect(validate.parameters.safeParse(["projection", versionId]).success).toBe(true);
		expect(validate.parameters.safeParse(["unsupported", versionId]).success).toBe(false);
		expect(validate.parameters.safeParse(["projection"]).success).toBe(false);
		expect(validate.body.safeParse({ settings: {} }).success).toBe(false);
		const disable = managementAction("connections.disable");
		expect(disable.parameters.safeParse(["stripe"]).success).toBe(true);
		expect(disable.parameters.safeParse(["stripe", versionId]).success).toBe(false);
		expect(disable.body.safeParse({ expectedRevision: 0 }).success).toBe(true);
		expect(disable.body.safeParse({ expectedRevision: -1 }).success).toBe(false);
		expect(disable.body.safeParse({ expectedRevision: 1, scope: {} }).success).toBe(false);

		expect(
			managementChangeInputSchema.safeParse({
				action: "team.invitations.revoke",
				parameters: [crypto.randomUUID()],
				body: {},
			}).success,
		).toBe(true);
		expect(
			managementChangeInputSchema.safeParse({ action: "not.real", parameters: [], body: {} })
				.success,
		).toBe(false);
	});
});

describe("management credential state fingerprints", () => {
	it("binds the exact credential row even when timestamps match", () => {
		const hash = (value: string) => `hash(${value})`;
		const created_at = new Date("2026-01-01T00:00:00.000Z");
		const first = credentialStateFingerprint(hash, {
			id: "row-a",
			access: "full",
			created_at,
			expires_at: null,
		});
		const second = credentialStateFingerprint(hash, {
			id: "row-b",
			access: "full",
			created_at,
			expires_at: null,
		});
		expect(first).toBe(
			credentialStateFingerprint(hash, {
				id: "row-a",
				access: "full",
				created_at,
				expires_at: null,
			}),
		);
		expect(first).not.toBe(second);
		expect(first).not.toBe(credentialStateFingerprint(hash, null));
	});
});

describe("MCP approval step-up binding", () => {
	it("computes the exact approval target and validates server-only bindings", () => {
		const approval = {
			changeId: crypto.randomUUID(),
			requestHash: "a".repeat(64),
			token: "step-up-token",
		};
		const target = mcpChangeApprovalTarget(approval);
		expect(target).toBe(
			mutationTarget("POST", `/api/platform/mcp/changes/${approval.changeId}/approve`, {
				requestHash: approval.requestHash,
			}),
		);
		expect(isMcpChangeApprovalTarget(target)).toBe(true);
		expect(isMcpChangeApprovalTarget(target.replace("POST", "GET"))).toBe(false);
		expect(isMcpChangeApprovalTarget(`${target.slice(0, -1)}z`)).toBe(false);
		const binding = mcpChangeApprovalBinding(approval);
		expect(binding).toEqual({ kind: "mcp-change-approval", ...approval });
		expect(isMcpChangeApprovalBinding(binding)).toBe(true);
		expect(isMcpChangeApprovalBinding(null)).toBe(false);
		expect(isMcpChangeApprovalBinding({ ...binding, changeId: "not-a-uuid" })).toBe(false);
		expect(isMcpChangeApprovalBinding({ ...binding, token: 1 })).toBe(false);
		expect(() =>
			mcpChangeApprovalTarget({ changeId: "not-a-uuid", requestHash: approval.requestHash }),
		).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
		expect(() => mcpChangeApprovalBinding({ ...approval, requestHash: "not-a-digest" })).toThrow(
			expect.objectContaining({ code: "INVALID_REQUEST" }),
		);
	});
});
