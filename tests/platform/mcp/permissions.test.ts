import { describe, expect, it } from "bun:test";
import {
	availableMcpPermissions,
	availableMcpScopes,
	consentedScopes,
	effectiveGrantScopes,
	effectivePermissionsForGrant,
	effectivePermissionsForToken,
	effectiveSandboxExecutionForGrant,
	effectiveSandboxExecutionForToken,
	grantPermissions,
	grantScopes,
	isLegacyWriteGrant,
	MCP_AUTO_SCOPE,
	MCP_BILLING_PERMISSIONS,
	MCP_MANAGEMENT_PERMISSIONS,
	MCP_MANAGEMENT_SCOPE,
	MCP_OPTIONAL_SCOPES,
	MCP_PERMISSIONS,
	MCP_SANDBOX_EXECUTE_SCOPE,
	MCP_SCOPES,
	MCP_SUPPORTED_SCOPES,
	MCP_WRITE_SCOPE,
	mcpEnabledScopes,
	mcpPermissionsForRole,
	mcpResourceScopes,
	parseMcpConsentSelection,
	resolveMcpConsentSelection,
	validateMcpRequestedScopes,
} from "../../../src/platform/mcp/permissions";

const deployment = (writesEnabled = false, sandboxExecutionEnabled = false) => ({
	mcp: {
		origin: "https://api.example.test",
		writesEnabled,
		sandboxExecutionEnabled,
	},
});
const config = deployment(true, true);
const requested = MCP_SUPPORTED_SCOPES.filter((scope) => scope !== MCP_AUTO_SCOPE);
const empty = { permissions: [], sandboxExecution: false } as const;

describe("MCP permission map", () => {
	it("keeps the exact billing and management permission IDs in order", () => {
		expect([...MCP_PERMISSIONS]).toEqual([
			"catalog.publish.sandbox",
			"catalog.publish.production",
			"operations.write",
			"operations.recover",
			"project.create",
			"integrations.sandbox",
			"integrations.production",
			"webhooks.sandbox",
			"webhooks.production",
			"credentials.sandbox",
			"credentials.production",
			"team.manage",
		]);
		expect([...MCP_BILLING_PERMISSIONS]).toEqual([
			"catalog.publish.sandbox",
			"catalog.publish.production",
			"operations.write",
			"operations.recover",
		]);
		expect([...MCP_MANAGEMENT_PERMISSIONS]).toEqual([
			"project.create",
			"integrations.sandbox",
			"integrations.production",
			"webhooks.sandbox",
			"webhooks.production",
			"credentials.sandbox",
			"credentials.production",
			"team.manage",
		]);
	});

	it("derives each role's selectable permissions from capabilitiesFor", () => {
		expect(mcpPermissionsForRole("Owner")).toEqual([...MCP_PERMISSIONS]);
		expect(mcpPermissionsForRole("Admin")).toEqual([...MCP_PERMISSIONS]);
		expect(mcpPermissionsForRole("Developer")).toEqual([
			"catalog.publish.sandbox",
			"project.create",
			"integrations.sandbox",
			"webhooks.sandbox",
			"credentials.sandbox",
		]);
		expect(mcpPermissionsForRole("Operator")).toEqual(["operations.recover"]);
		expect(mcpPermissionsForRole("Viewer")).toEqual([]);
	});

	it("requires writes enabled for both billing and management permissions", () => {
		expect(
			availableMcpPermissions({
				role: "Owner",
				requestedScopes: [...MCP_SCOPES, MCP_WRITE_SCOPE],
				config: deployment(false),
			}),
		).toEqual([]);
		expect(
			availableMcpPermissions({
				role: "Owner",
				requestedScopes: [...MCP_SCOPES, MCP_MANAGEMENT_SCOPE],
				config: deployment(false),
			}),
		).toEqual([]);
		expect(
			availableMcpPermissions({
				role: "Owner",
				requestedScopes: requested,
				config,
			}),
		).toEqual([...MCP_PERMISSIONS]);
		expect(
			availableMcpPermissions({
				role: "Developer",
				requestedScopes: ["quotum.read", "offline_access", "quotum.management"],
				config,
			}),
		).toEqual([
			"project.create",
			"integrations.sandbox",
			"webhooks.sandbox",
			"credentials.sandbox",
		]);
		expect(
			availableMcpPermissions({
				role: "Operator",
				requestedScopes: requested,
				config,
			}),
		).toEqual(["operations.recover"]);
		expect(
			availableMcpPermissions({
				role: "Viewer",
				requestedScopes: requested,
				config,
			}),
		).toEqual([]);
	});

	it("advertises the three deployment scope variants", () => {
		expect(mcpEnabledScopes({ mcp: null })).toEqual([...MCP_SCOPES]);
		expect(mcpResourceScopes({ mcp: null })).toEqual(["quotum.read"]);
		expect(mcpEnabledScopes(deployment(false))).toEqual(["quotum.read", "offline_access"]);
		expect(mcpResourceScopes(deployment(false))).toEqual(["quotum.read"]);
		expect(mcpEnabledScopes(deployment(true, false))).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
			"quotum.management",
		]);
		expect(mcpResourceScopes(deployment(true, false))).toEqual([
			"quotum.read",
			"quotum.billing.write",
			"quotum.management",
		]);
		expect(mcpEnabledScopes(config)).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
			"quotum.management",
			"quotum.sandbox.execute",
		]);
		expect(mcpResourceScopes(config)).toEqual([
			"quotum.read",
			"quotum.billing.write",
			"quotum.management",
			"quotum.sandbox.execute",
		]);
	});

	it("offers only member- and deployment-eligible available scopes", () => {
		expect(availableMcpScopes({ role: "Owner", config: { mcp: null } })).toEqual([]);
		for (const role of ["Owner", "Admin", "Developer", "Operator", "Viewer"] as const) {
			expect(availableMcpScopes({ role, config: deployment(false) })).toEqual([
				"quotum.read",
				"offline_access",
			]);
			expect(availableMcpScopes({ role, config: deployment(false, true) })).toEqual([
				"quotum.read",
				"offline_access",
			]);
		}
		for (const role of ["Owner", "Admin", "Developer"] as const)
			expect(availableMcpScopes({ role, config: deployment(true, false) })).toEqual([
				"quotum.read",
				"offline_access",
				"quotum.billing.write",
				"quotum.management",
			]);
		expect(availableMcpScopes({ role: "Operator", config: deployment(true, false) })).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
		]);
		expect(availableMcpScopes({ role: "Viewer", config: deployment(true, false) })).toEqual([
			"quotum.read",
			"offline_access",
		]);
		for (const role of ["Owner", "Admin", "Developer"] as const)
			expect(availableMcpScopes({ role, config })).toEqual([
				"quotum.read",
				"offline_access",
				"quotum.billing.write",
				"quotum.management",
				"quotum.sandbox.execute",
			]);
		expect(availableMcpScopes({ role: "Operator", config })).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
		]);
		expect(availableMcpScopes({ role: "Viewer", config })).toEqual([
			"quotum.read",
			"offline_access",
		]);
	});

	it("requires the mandatory read scope and enforces deployment gates", () => {
		expect(() =>
			validateMcpRequestedScopes(["quotum.read", "offline_access"], config),
		).not.toThrow();
		for (const scopes of [[], ["offline_access"], [MCP_MANAGEMENT_SCOPE], [MCP_WRITE_SCOPE]])
			expect(() => validateMcpRequestedScopes(scopes, config)).toThrow("quotum.read is required");
		for (const scope of [MCP_WRITE_SCOPE, MCP_MANAGEMENT_SCOPE, MCP_SANDBOX_EXECUTE_SCOPE])
			expect(() => validateMcpRequestedScopes(["quotum.read", scope], deployment(false))).toThrow(
				"MCP writes are disabled",
			);
		expect(() =>
			validateMcpRequestedScopes(
				["quotum.read", MCP_SANDBOX_EXECUTE_SCOPE],
				deployment(true, false),
			),
		).toThrow("MCP sandbox execution is disabled");
		expect(() => validateMcpRequestedScopes(["quotum.read", "openid"], config)).toThrow(
			"Unsupported scope",
		);
	});
});

describe("MCP grant persistence helpers", () => {
	it("decodes saved permissions canonically and fails closed on corrupt values", () => {
		expect(grantPermissions(null)).toBeNull();
		expect(grantPermissions(undefined)).toBeNull();
		expect(grantPermissions("not-json")).toEqual([]);
		expect(grantPermissions({})).toEqual([]);
		expect(grantPermissions([])).toEqual([]);
		expect(grantPermissions(["operations.write", "unknown.permission"])).toEqual([]);
		expect(grantPermissions(["team.manage", "operations.write", "operations.write"])).toEqual([
			"operations.write",
			"team.manage",
		]);
		expect(grantPermissions('["operations.recover"]')).toEqual(["operations.recover"]);
	});

	it("reads legacy scope strings but rejects malformed scope storage", () => {
		expect(grantScopes(["quotum.read", "offline_access"])).toEqual([
			"quotum.read",
			"offline_access",
		]);
		expect(grantScopes('["quotum.read","quotum.billing.write"]')).toEqual([
			"quotum.read",
			"quotum.billing.write",
		]);
		for (const stored of [
			null,
			undefined,
			"quotum.read",
			'{"a":1}',
			7,
			[1, null],
			["quotum.read", 5],
		])
			expect(grantScopes(stored)).toEqual([]);
	});

	it("drops optional scopes from unsaved legacy grants and reports legacy writes", () => {
		const legacy = {
			scopes: '["quotum.read","offline_access","quotum.billing.write","quotum.management"]',
			permissions: null,
			sandbox_execution: true,
		};
		expect(effectiveGrantScopes(legacy)).toEqual(["quotum.read", "offline_access"]);
		expect(effectiveGrantScopes(legacy, config)).toEqual(["quotum.read", "offline_access"]);
		expect(isLegacyWriteGrant(legacy)).toBe(true);
		expect(
			isLegacyWriteGrant({
				scopes: ["quotum.read", "offline_access"],
				permissions: null,
				sandbox_execution: false,
			}),
		).toBe(false);
		expect(effectivePermissionsForGrant(legacy, "Owner", config)).toEqual([]);
		expect(effectiveSandboxExecutionForGrant(legacy, "Owner", config)).toBe(false);
		const explicitRead = {
			scopes: ["quotum.read", "offline_access"],
			permissions: [],
			sandbox_execution: false,
		};
		expect(effectiveGrantScopes(explicitRead, config)).toEqual(["quotum.read", "offline_access"]);
		expect(isLegacyWriteGrant(explicitRead)).toBe(false);
		expect(
			effectivePermissionsForGrant(
				{ scopes: ["quotum.read", "offline_access"], permissions: null },
				"Owner",
				config,
			),
		).toEqual([]);
	});

	it("denies persisted grants without mandatory read or with malformed selections", () => {
		expect(effectiveGrantScopes({ scopes: ["offline_access"], permissions: [] })).toEqual([]);
		expect(effectiveGrantScopes({ scopes: ["offline_access"], permissions: null })).toEqual([]);
		expect(effectiveGrantScopes({ scopes: '"malformed"', permissions: [] })).toEqual([]);
		expect(
			effectivePermissionsForGrant(
				{ scopes: ["offline_access"], permissions: [] },
				"Owner",
				config,
			),
		).toEqual([]);
		const corrupt = {
			scopes: requested,
			permissions: ["operations.write", "unknown.permission"],
			sandbox_execution: true,
		};
		expect(effectiveGrantScopes(corrupt, config)).toEqual(["quotum.read", "offline_access"]);
		expect(effectivePermissionsForGrant(corrupt, "Owner", config)).toEqual([]);
		expect(effectivePermissionsForToken(corrupt, requested, "Owner", config)).toEqual([]);
		expect(effectiveSandboxExecutionForGrant(corrupt, "Owner", config)).toBe(false);
	});

	it("drops optional scopes that the saved selection no longer backs", () => {
		const billingOnly = {
			scopes: requested,
			permissions: ["operations.write"],
			sandbox_execution: false,
		};
		expect(effectiveGrantScopes(billingOnly, config)).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.billing.write",
		]);
		expect(effectiveGrantScopes(billingOnly, deployment(false))).toEqual([
			"quotum.read",
			"offline_access",
		]);
		const managementOnly = {
			scopes: requested,
			permissions: ["team.manage"],
			sandbox_execution: true,
		};
		expect(effectiveGrantScopes(managementOnly, config)).toEqual([
			"quotum.read",
			"offline_access",
			"quotum.management",
		]);
		expect(effectiveSandboxExecutionForGrant(managementOnly, "Owner", config)).toBe(false);
	});

	it("caps effective permissions by deployment, role, grant and token scopes", () => {
		const grant = {
			scopes: requested,
			permissions: ["operations.write", "team.manage"],
			sandbox_execution: true,
		};
		expect(effectivePermissionsForGrant(grant, "Owner", config)).toEqual([
			"operations.write",
			"team.manage",
		]);
		expect(effectivePermissionsForGrant(grant, "Admin", config)).toEqual([
			"operations.write",
			"team.manage",
		]);
		expect(effectivePermissionsForGrant(grant, "Developer", config)).toEqual([]);
		expect(effectivePermissionsForGrant(grant, "Owner", deployment(false))).toEqual([]);
		expect(effectivePermissionsForToken(grant, requested, "Owner", deployment(false))).toEqual([]);
		expect(
			effectivePermissionsForToken(
				grant,
				["quotum.read", "offline_access", "quotum.management"],
				"Owner",
				config,
			),
		).toEqual(["team.manage"]);
		expect(
			effectivePermissionsForToken(
				grant,
				["quotum.read", "offline_access", "quotum.billing.write"],
				"Owner",
				config,
			),
		).toEqual(["operations.write"]);
		expect(
			effectivePermissionsForToken(
				grant,
				["offline_access", "quotum.billing.write", "quotum.management"],
				"Owner",
				config,
			),
		).toEqual([]);
		expect(
			effectivePermissionsForToken(grant, ["quotum.read", "offline_access"], "Owner", config),
		).toEqual([]);
	});

	it("does not restore ungranted permissions after role downgrade and promotion", () => {
		const grant = {
			scopes: requested,
			permissions: ["operations.write"],
			sandbox_execution: false,
		};
		expect(effectivePermissionsForGrant(grant, "Owner", config)).toEqual(["operations.write"]);
		expect(effectivePermissionsForGrant(grant, "Developer", config)).toEqual([]);
		expect(effectivePermissionsForGrant(grant, "Admin", config)).toEqual(["operations.write"]);
		expect(effectivePermissionsForGrant(grant, "Operator", config)).toEqual([]);
		const developerGrant = {
			scopes: requested,
			permissions: ["catalog.publish.sandbox", "team.manage"],
			sandbox_execution: false,
		};
		expect(effectivePermissionsForGrant(developerGrant, "Developer", config)).toEqual([
			"catalog.publish.sandbox",
		]);
		expect(effectivePermissionsForGrant(developerGrant, "Owner", config)).toEqual([
			"catalog.publish.sandbox",
			"team.manage",
		]);
	});

	it("requires deployment flags, scopes, role and token scope for direct execution", () => {
		const grant = {
			scopes: requested,
			permissions: ["operations.write"],
			sandbox_execution: true,
		};
		expect(effectiveSandboxExecutionForGrant(grant, "Owner", config)).toBe(true);
		expect(effectiveSandboxExecutionForToken(grant, requested, "Owner", config)).toBe(true);
		expect(effectiveSandboxExecutionForGrant(grant, "Owner", deployment(true, false))).toBe(false);
		expect(effectiveSandboxExecutionForGrant(grant, "Owner", deployment(false))).toBe(false);
		expect(
			effectiveSandboxExecutionForGrant({ ...grant, sandbox_execution: false }, "Owner", config),
		).toBe(false);
		expect(effectiveSandboxExecutionForGrant(grant, "Developer", config)).toBe(false);
		expect(
			effectiveSandboxExecutionForToken(
				grant,
				["quotum.read", "offline_access", "quotum.billing.write"],
				"Owner",
				config,
			),
		).toBe(false);
		expect(
			effectiveSandboxExecutionForToken(
				grant,
				["offline_access", "quotum.billing.write", "quotum.sandbox.execute"],
				"Owner",
				config,
			),
		).toBe(false);
		const eligibleDeveloper = {
			scopes: requested,
			permissions: ["catalog.publish.sandbox"],
			sandbox_execution: true,
		};
		expect(effectiveSandboxExecutionForGrant(eligibleDeveloper, "Developer", config)).toBe(true);
		expect(effectiveSandboxExecutionForGrant(eligibleDeveloper, "Viewer", config)).toBe(false);
		const ineligible = {
			scopes: requested,
			permissions: ["operations.recover"],
			sandbox_execution: true,
		};
		expect(effectiveSandboxExecutionForGrant(ineligible, "Operator", config)).toBe(false);
	});
});

describe("MCP consent validation", () => {
	it("parses explicit selections canonically and rejects forged shapes", () => {
		expect(parseMcpConsentSelection({})).toEqual(empty);
		expect(
			parseMcpConsentSelection({
				permissions: ["team.manage", "operations.write"],
				sandboxExecution: true,
			}),
		).toEqual({
			permissions: ["operations.write", "team.manage"],
			sandboxExecution: true,
		});
		for (const [input, message] of [
			[{ permissions: "team.manage" }, "permissions must be an array"],
			[{ permissions: ["unknown.permission"] }, "Unknown MCP permission"],
			[{ permissions: ["team.manage", "team.manage"] }, "Duplicate MCP permission"],
			[{ sandboxExecution: "true" }, "sandboxExecution must be a boolean"],
		] as const)
			expect(() => parseMcpConsentSelection(input)).toThrow(message);
	});
});

describe("MCP consent resolution", () => {
	const base = {
		role: "Owner" as const,
		requestedScopes: requested,
		grantedScopes: requested,
		config,
	};
	it("requires Auto scope, opt-in, deployment and a separate write permission", () => {
		const enabled = { mcp: { ...config.mcp, autoExecutionEnabled: true } };
		const request = {
			...base,
			requestedScopes: MCP_SUPPORTED_SCOPES,
			grantedScopes: MCP_SUPPORTED_SCOPES,
			config: enabled,
		};
		const selection = {
			permissions: ["operations.write"] as const,
			sandboxExecution: false,
			autoExecution: true,
		};
		const grant = resolveMcpConsentSelection({ ...request, selection });
		expect(grant.scopes).toContain(MCP_AUTO_SCOPE);
		expect(effectiveGrantScopes(grant, config)).not.toContain(MCP_AUTO_SCOPE);
		expect(effectiveGrantScopes(grant, enabled)).toContain(MCP_AUTO_SCOPE);
		expect(
			resolveMcpConsentSelection({ ...request, selection: { ...selection, autoExecution: false } })
				.scopes,
		).not.toContain(MCP_AUTO_SCOPE);
		const invalidAuto =
			"Auto requires separate consent, a write permission and the quotum.auto scope.";
		expect(() =>
			resolveMcpConsentSelection({ ...request, selection: { ...selection, permissions: [] } }),
		).toThrow(invalidAuto);
		expect(() =>
			resolveMcpConsentSelection({
				...request,
				selection: { ...selection, sandboxExecution: true },
			}),
		).toThrow(invalidAuto);
		expect(() =>
			resolveMcpConsentSelection({ ...request, selection, grantedScopes: requested }),
		).toThrow(invalidAuto);
		expect(() => resolveMcpConsentSelection({ ...base, selection })).toThrow(invalidAuto);
		expect(() => validateMcpRequestedScopes(MCP_SUPPORTED_SCOPES, config)).toThrow(
			"MCP Auto is disabled.",
		);
		expect(() => parseMcpConsentSelection({ autoExecution: "yes" })).toThrow(
			"autoExecution must be a boolean.",
		);
	});
	it("drops optional scopes without an explicit selection, including old consents", () => {
		expect(resolveMcpConsentSelection({ ...base, selection: empty })).toEqual({
			scopes: ["quotum.read", "offline_access"],
			permissions: [],
			sandboxExecution: false,
		});
		expect(
			resolveMcpConsentSelection({
				...base,
				grantedScopes: [...requested, "quotum.read"],
				selection: empty,
			}),
		).toEqual({
			scopes: ["quotum.read", "offline_access"],
			permissions: [],
			sandboxExecution: false,
		});
	});

	it("retains billing and management scopes only for selected permission groups", () => {
		expect(
			resolveMcpConsentSelection({
				...base,
				selection: {
					permissions: ["team.manage", "operations.write"],
					sandboxExecution: false,
				},
			}),
		).toEqual({
			scopes: ["quotum.read", "offline_access", "quotum.billing.write", "quotum.management"],
			permissions: ["operations.write", "team.manage"],
			sandboxExecution: false,
		});
		expect(
			resolveMcpConsentSelection({
				...base,
				grantedScopes: ["quotum.read", "offline_access", "quotum.management"],
				selection: { permissions: ["team.manage"], sandboxExecution: false },
			}),
		).toEqual({
			scopes: ["quotum.read", "offline_access", "quotum.management"],
			permissions: ["team.manage"],
			sandboxExecution: false,
		});
	});

	it("requires writes and per-scope deployment flags", () => {
		const writeScopes = [...MCP_SCOPES, MCP_WRITE_SCOPE, MCP_MANAGEMENT_SCOPE];
		expect(
			resolveMcpConsentSelection({
				...base,
				requestedScopes: writeScopes,
				grantedScopes: writeScopes,
				config: deployment(true, false),
				selection: { permissions: ["operations.write", "team.manage"], sandboxExecution: false },
			}),
		).toEqual({
			scopes: ["quotum.read", "offline_access", "quotum.billing.write", "quotum.management"],
			permissions: ["operations.write", "team.manage"],
			sandboxExecution: false,
		});
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				config: deployment(false, false),
				selection: { permissions: ["team.manage"], sandboxExecution: false },
			}),
		).toThrow("MCP writes are disabled");
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				config: deployment(false, true),
				selection: { permissions: ["team.manage"], sandboxExecution: false },
			}),
		).toThrow("MCP writes are disabled");
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				config: deployment(false),
				requestedScopes: ["quotum.read", "offline_access", MCP_MANAGEMENT_SCOPE],
				grantedScopes: ["quotum.read", "offline_access", MCP_MANAGEMENT_SCOPE],
				selection: empty,
			}),
		).toThrow("MCP writes are disabled");
	});

	it("rejects unknown, stale, forged and mismatched permissions", () => {
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				selection: { permissions: ["unknown.permission" as never], sandboxExecution: false },
			}),
		).toThrow("Unknown MCP permission");
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				role: "Developer",
				selection: { permissions: ["catalog.publish.production"], sandboxExecution: false },
			}),
		).toThrow("Your role cannot grant that permission");
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				role: "Viewer",
				selection: { permissions: ["operations.recover"], sandboxExecution: false },
			}),
		).toThrow("Your role cannot connect with change proposals");
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				requestedScopes: ["quotum.read", "offline_access", "quotum.billing.write"],
				grantedScopes: ["quotum.read", "offline_access", "quotum.billing.write"],
				selection: { permissions: ["team.manage"], sandboxExecution: false },
			}),
		).toThrow("requires the quotum.management scope");
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				grantedScopes: ["quotum.read", "offline_access", "quotum.management"],
				selection: { permissions: ["operations.write"], sandboxExecution: false },
			}),
		).toThrow("requires the quotum.billing.write scope");
	});

	it("allows read-only trades and declines individual optional scopes", () => {
		expect(
			resolveMcpConsentSelection({
				...base,
				grantedScopes: ["quotum.read", "offline_access"],
				selection: empty,
			}),
		).toEqual({
			scopes: ["quotum.read", "offline_access"],
			permissions: [],
			sandboxExecution: false,
		});
		expect(() => consentedScopes([...MCP_SCOPES, ...MCP_OPTIONAL_SCOPES], ["quotum.read"])).toThrow(
			"Only optional scopes can be left out",
		);
		expect(() =>
			consentedScopes([...MCP_SCOPES, MCP_WRITE_SCOPE], [...MCP_SCOPES, MCP_WRITE_SCOPE, "openid"]),
		).toThrow("Only optional scopes can be left out");
		expect(() => consentedScopes(["offline_access"], null)).toThrow("quotum.read is required");
	});

	it("requires deployment, scopes and an eligible permission for direct sandbox execution", () => {
		const selection = {
			permissions: ["operations.write"] as const,
			sandboxExecution: true,
		};
		expect(resolveMcpConsentSelection({ ...base, selection })).toEqual({
			scopes: ["quotum.read", "offline_access", "quotum.billing.write", "quotum.sandbox.execute"],
			permissions: ["operations.write"],
			sandboxExecution: true,
		});
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				config: deployment(true, false),
				selection,
			}),
		).toThrow("MCP sandbox execution is disabled");
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				config: deployment(false, true),
				selection,
			}),
		).toThrow("MCP writes are disabled");
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				requestedScopes: ["quotum.read", "offline_access", "quotum.billing.write"],
				grantedScopes: ["quotum.read", "offline_access", "quotum.billing.write"],
				selection,
			}),
		).toThrow("requires the quotum.sandbox.execute scope");
		expect(() =>
			resolveMcpConsentSelection({
				...base,
				selection: { permissions: ["project.create"], sandboxExecution: true },
			}),
		).toThrow("requires catalog.publish.sandbox or operations.write");
	});
});
