import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
	billingChangeActions,
	billingChangeDescriptors,
	webhookChangeActions,
} from "../../src/composition/billing-change-actions";
import { billingActionPermission } from "../../src/composition/mcp-action-policy";
import {
	browserHandoffActionSchemas,
	MCP_BROWSER_HANDOFF_DEFINITIONS,
	MCP_BROWSER_HANDOFF_IDS,
	MCP_BROWSER_HANDOFFS,
	type McpBrowserHandoffId,
} from "../../src/composition/mcp-guidance";
import { mcpWorkflowActions } from "../../src/composition/mcp-workflow-metadata";
import { merchantMcpReadDescriptors } from "../../src/composition/merchant-mcp-reads";
import { billingConfigurationInputSchema } from "../../src/mcp/change-tools";
import type { MerchantReadToolName } from "../../src/mcp/merchant-reads";
import { merchantMcpReadInventory } from "../../src/mcp/merchant-reads";
import {
	mcpBillingOperations,
	merchantBillingOperations,
} from "../../src/platform/application/billing-port";
import type { MerchantRole } from "../../src/platform/contracts";
import {
	managementAction,
	managementActionSensitive,
	managementActions,
	managementCapability,
	managementPermission,
	managementStepUpAction,
} from "../../src/platform/mcp/management-actions";
import {
	MCP_BILLING_PERMISSIONS,
	MCP_MANAGEMENT_PERMISSIONS,
	MCP_MANAGEMENT_SCOPE,
	MCP_PERMISSIONS,
	MCP_READ_SCOPE,
	MCP_WRITE_SCOPE,
	mcpPermissionsForRole,
	permissionScope,
} from "../../src/platform/mcp/permissions";
import {
	canProposeBillingChanges,
	capabilitiesFor,
	MCP_PROPOSAL_CAPABILITIES,
} from "../../src/platform/security";
import {
	AUTH_ROUTE_COVERAGE,
	BILLING_OPERATION_COVERAGE,
	BROWSER_HANDOFF_TOOL_NAME,
	type CapturedToolDescriptor,
	CONFIGURATION_RESOURCES,
	CORE_READ_TOOL_NAMES,
	type Coverage,
	captureChangeTools,
	captureCoreTools,
	captureGuidanceTools,
	consoleOperationsFromOpenApi,
	GUIDANCE_READ_TOOL_NAMES,
	merchantBillingConsolePath,
	PLATFORM_ROUTE_COVERAGE,
} from "../helpers/mcp-workflow-inventory";

const openApiDocument: unknown = JSON.parse(
	readFileSync(resolve(import.meta.dir, "../../contracts/v1/openapi.json"), "utf8"),
);
const openApiOperations = consoleOperationsFromOpenApi(openApiDocument);
const openApiRoutes = openApiOperations.map(({ method, path }) => `${method} ${path}`);

const merchantBillingByOperation = new Map<string, { method: string; suffix: string }>(
	merchantBillingOperations.map(([method, suffix, operation]) => [operation, { method, suffix }]),
);
const mcpBillingByOperation = new Map<string, { method: string; suffix: string }>(
	mcpBillingOperations.map(([method, suffix, operation]) => [operation, { method, suffix }]),
);

const coreTools = captureCoreTools();
const changeTools = captureChangeTools();
const guidanceTools = captureGuidanceTools();
const coreToolsByName = new Map<string, CapturedToolDescriptor>(
	coreTools.map((tool) => [tool.name, tool]),
);
const changeToolsByName = new Map<string, CapturedToolDescriptor>(
	changeTools.map((tool) => [tool.name, tool]),
);
const guidanceToolsByName = new Map<string, (typeof guidanceTools)[number]>(
	guidanceTools.map((tool) => [tool.name, tool]),
);
const merchantReadsByName = new Map<string, (typeof merchantMcpReadDescriptors)[number]>(
	merchantMcpReadDescriptors.map((descriptor) => [descriptor.tool, descriptor]),
);
const billingActionsByName = new Map<string, (typeof billingChangeActions)[number]>(
	billingChangeActions.map((descriptor) => [descriptor.action, descriptor]),
);
const webhookActionsByName = new Map<string, (typeof webhookChangeActions)[number]>(
	webhookChangeActions.map((descriptor) => [descriptor.action, descriptor]),
);
const managementActionsByName = new Map<string, (typeof managementActions)[number]>(
	managementActions.map((descriptor) => [descriptor.action, descriptor]),
);

const handoffSampleInputs: Readonly<Record<McpBrowserHandoffId, Record<string, unknown>>> = {
	"account.sign_in": { action: "account.sign_in" },
	"account.organization": { action: "account.organization" },
	"account.mcp_connections": { action: "account.mcp_connections" },
	"team.manage": { action: "team.manage" },
	"integrations.setup": {
		action: "integrations.setup",
		projectKey: "acme",
		environment: "sandbox",
	},
	"projection.setup": {
		action: "projection.setup",
		projectKey: "acme",
		environment: "sandbox",
	},
	"webhooks.manage": {
		action: "webhooks.manage",
		projectKey: "acme",
		environment: "sandbox",
	},
	"credentials.manage": {
		action: "credentials.manage",
		projectKey: "acme",
		environment: "sandbox",
	},
	"provisioning.credential": {
		action: "provisioning.credential",
		operationId: "11111111-1111-4111-8111-111111111111",
	},
	"payment_setup.open": {
		action: "payment_setup.open",
		projectKey: "acme",
		environment: "production",
	},
};

const roles: readonly MerchantRole[] = ["Owner", "Admin", "Developer", "Operator", "Viewer"];

function coverageEntries(record: object): ReadonlyArray<readonly [string, Coverage]> {
	return Object.entries(record).map(([key, value]) => [key, value as Coverage] as const);
}

function billingCoverage(operation: string): Coverage | undefined {
	return Object.hasOwn(BILLING_OPERATION_COVERAGE, operation)
		? (BILLING_OPERATION_COVERAGE as Readonly<Record<string, Coverage>>)[operation]
		: undefined;
}

function tableOperation(operation: string): { method: string; suffix: string } | undefined {
	return merchantBillingByOperation.get(operation) ?? mcpBillingByOperation.get(operation);
}

function expectsNonEmpty(value: string | undefined, label: string, minimum = 1): void {
	expect(value?.trim().length ?? 0, label).toBeGreaterThanOrEqual(minimum);
}

function validateReadCoverage(operation: string, coverage: Extract<Coverage, { kind: "read" }>) {
	if (coverage.tool === "get_billing_configuration") {
		expect(CONFIGURATION_RESOURCES).toContain(coverage.resource);
		expect(
			billingConfigurationInputSchema.safeParse({
				projectKey: "acme",
				environment: "sandbox",
				resource: coverage.resource,
				parameters: [],
				query: {},
			}).success,
		).toBe(true);
		expect(tableOperation(operation)?.method).toBe("GET");
		const tool = changeToolsByName.get("get_billing_configuration");
		expect(tool, "get_billing_configuration descriptor").toBeDefined();
		expectsNonEmpty(tool?.description, "get_billing_configuration description", 20);
		expect(tool?.annotations?.readOnlyHint).toBe(true);
		expect(tool?.inputSchema).toBeDefined();
		return;
	}
	const merchantRead = merchantReadsByName.get(coverage.tool as MerchantReadToolName);
	if (merchantRead !== undefined) {
		expect(operation, `${operation} merchant read operation`).toBe(merchantRead.operation);
		expect<string>(merchantRead.tool).toBe(coverage.tool);
		expectsNonEmpty(merchantRead.title, `${operation} title`);
		expectsNonEmpty(merchantRead.description, `${operation} description`, 20);
		expect(merchantRead.inputSchema).toBeDefined();
		expect(
			merchantMcpReadInventory.some(
				(entry) => entry.tool === merchantRead.tool && entry.operation === operation,
			),
		).toBe(true);
		return;
	}
	const coreRead = coreToolsByName.get(coverage.tool);
	if (coreRead !== undefined) {
		expectsNonEmpty(coreRead.title, `${coverage.tool} title`);
		expectsNonEmpty(coreRead.description, `${coverage.tool} description`, 20);
		expect(coreRead.annotations?.readOnlyHint).toBe(true);
		expect(coreRead.inputSchema).toBeDefined();
		return;
	}
	const guidanceRead = guidanceToolsByName.get(coverage.tool);
	if (guidanceRead !== undefined) {
		expectsNonEmpty(guidanceRead.title, `${coverage.tool} title`, 5);
		expectsNonEmpty(guidanceRead.description, `${coverage.tool} description`, 20);
		expectsNonEmpty(guidanceRead.operation, `${coverage.tool} operation`, 3);
		expectsNonEmpty(guidanceRead.approval.summary, `${coverage.tool} approval summary`, 10);
		expect(guidanceRead.inputSchema).toBeDefined();
		return;
	}
	throw new Error(`Unresolved named read tool ${coverage.tool} for ${operation}`);
}

function validateActionCoverage(
	operation: string,
	coverage: Extract<Coverage, { kind: "action" }>,
): void {
	if (coverage.registry === "billing") {
		const descriptor = billingActionsByName.get(coverage.action);
		expect(descriptor, `${operation} -> ${coverage.action}`).toBeDefined();
		if (descriptor === undefined) return;
		expect<string>(descriptor.action).toBe(coverage.action);
		if (coverage.role === "mutation") {
			expect<string>(descriptor.action).toBe(operation);
			expect(tableOperation(operation)).toBeDefined();
		} else {
			expect<string | undefined>(descriptor.preview).toBe(operation);
			expect(tableOperation(operation)?.method).toBe("POST");
		}
		expectsNonEmpty(descriptor.capability, `${coverage.action} capability`);
		expectsNonEmpty(descriptor.stepUpAction, `${coverage.action} stepUpAction`);
		expectsNonEmpty(descriptor.read, `${coverage.action} read operation`);
		expect(descriptor.parameters).toBeDefined();
		expect(descriptor.body).toBeDefined();
		return;
	}
	if (coverage.registry === "webhook") {
		const descriptor = webhookActionsByName.get(coverage.action);
		expect(descriptor, `${operation} -> ${coverage.action}`).toBeDefined();
		if (descriptor === undefined) return;
		expect<string>(descriptor.action).toBe(coverage.action);
		expect<string>(descriptor.action).toBe(operation);
		expect(tableOperation(operation)).toBeDefined();
		expect(descriptor.capability).toBe("sandbox.configure");
		expect(descriptor.stepUpAction).toBe("webhooks.manage");
		expect(descriptor.alwaysSensitive).toBe(false);
		expect(descriptor.scope).toBe("quotum.management");
		expect(descriptor.permission).toEqual({
			sandbox: "webhooks.sandbox",
			production: "webhooks.production",
		});
		expect(descriptor).not.toHaveProperty("preview");
		expect(descriptor.parameters).toBeDefined();
		expect(descriptor.body).toBeDefined();
		expect(billingCoverage(descriptor.read)?.kind, `${descriptor.action} read`).toBe("read");
		return;
	}
	const descriptor = managementActionsByName.get(coverage.action);
	expect(descriptor, `${operation} -> ${coverage.action}`).toBeDefined();
	if (descriptor === undefined) return;
	expect(descriptor.action).toBe(coverage.action);
	expect(managementAction(coverage.action).action).toBe(coverage.action);
	expectsNonEmpty(descriptor.summary, `${coverage.action} summary`, 10);
	expect(descriptor.parameters).toBeDefined();
	expect(descriptor.body).toBeDefined();
	expect(operation).toMatch(/^POST \/api\/platform\//);
}

function validateHandoffCoverage(
	route: string,
	coverage: Extract<Coverage, { kind: "handoff" }>,
): void {
	if ("approvalRoute" in coverage) {
		expect(coverage.approvalRoute).toBe("/mcp/changes/{id}");
		expect(route).toMatch(
			/^(?:GET \/api\/platform\/mcp\/changes\/\{id\}|POST \/api\/platform\/mcp\/changes\/\{id\}\/(?:approve|reject|pickup))$/,
		);
		return;
	}
	expect(coverage.handoffs.length).toBeGreaterThan(0);
	for (const id of coverage.handoffs) {
		expect(MCP_BROWSER_HANDOFF_IDS).toContain(id);
		const definition = MCP_BROWSER_HANDOFFS[id];
		expect(definition, `handoff ${id}`).toBeDefined();
		if (definition === undefined) continue;
		expect(definition.id).toBe(id);
		expectsNonEmpty(definition.title, `${id} title`, 5);
		expectsNonEmpty(definition.description, `${id} description`, 20);
		expect(definition.routeTemplate.startsWith("/")).toBe(true);
		expect(definition.humanSteps.length).toBeGreaterThan(0);
		expect(definition.resumeWith.length).toBeGreaterThan(0);
		expect(browserHandoffActionSchemas[id].safeParse(handoffSampleInputs[id]).success).toBe(true);
	}
}

function configurationResourcesFromSchema(): readonly string[] {
	const schema = z.toJSONSchema(billingConfigurationInputSchema, {
		target: "draft-2020-12",
	}) as {
		properties?: { resource?: { enum?: unknown } };
	};
	const values = schema.properties?.resource?.enum;
	if (
		!Array.isArray(values) ||
		!values.every((value): value is string => typeof value === "string")
	)
		throw new Error("billingConfigurationInputSchema resource enum is unavailable");
	return values;
}

describe("merchant console MCP workflow inventory", () => {
	it("pins every committed /api operation and resolves billing paths from the operation table", () => {
		expect(openApiOperations).toHaveLength(177);
		expect(openApiOperations.length).toBeGreaterThan(0);
		expect(new Set(openApiRoutes).size).toBe(openApiRoutes.length);
		const billingRoutes = openApiOperations
			.filter(({ path }) => path.startsWith("/api/billing/"))
			.map(({ method, path }) => `${method} ${path}`);
		const platformRoutes = openApiOperations
			.filter(({ path }) => path.startsWith("/api/platform/"))
			.map(({ method, path }) => `${method} ${path}`);
		const authRoutes = openApiOperations
			.filter(({ path }) => path.startsWith("/api/auth/"))
			.map(({ method, path }) => `${method} ${path}`);
		expect(billingRoutes.length).toBeGreaterThan(0);
		expect(platformRoutes.length).toBeGreaterThan(0);
		expect(authRoutes.length).toBeGreaterThan(0);
		expect(billingRoutes.length + platformRoutes.length + authRoutes.length).toBe(
			openApiRoutes.length,
		);
		for (const route of openApiRoutes)
			expect(route, route).toMatch(/^[A-Z]+ \/api\/(?:billing|platform|auth)\//);

		expect(merchantBillingOperations.length).toBeGreaterThan(0);
		expect(mcpBillingOperations.length).toBeGreaterThan(0);
		const expectedBillingRoutes = merchantBillingOperations.map(
			([method, suffix]) => `${method} ${merchantBillingConsolePath(suffix)}`,
		);
		expect(new Set(expectedBillingRoutes).size).toBe(expectedBillingRoutes.length);
		expect([...billingRoutes].sort()).toEqual([...expectedBillingRoutes].sort());

		const allTableOperations = [
			...merchantBillingOperations.map(([, , operation]) => operation),
			...mcpBillingOperations.map(([, , operation]) => operation),
		];
		expect(new Set(allTableOperations).size).toBe(allTableOperations.length);
		expect(
			new Set(merchantBillingOperations.map(([method, suffix]) => `${method} ${suffix}`)).size,
		).toBe(merchantBillingOperations.length);
		expect(
			new Set(mcpBillingOperations.map(([method, suffix]) => `${method} ${suffix}`)).size,
		).toBe(mcpBillingOperations.length);
		expect(Object.keys(BILLING_OPERATION_COVERAGE).sort()).toEqual([...allTableOperations].sort());
		expect(Object.keys(BILLING_OPERATION_COVERAGE).length).toBe(allTableOperations.length);
		expect(Object.keys(PLATFORM_ROUTE_COVERAGE).sort()).toEqual([...platformRoutes].sort());
		expect(PLATFORM_ROUTE_COVERAGE["POST /api/platform/organizations/session-timeout"]).toEqual({
			kind: "action",
			registry: "management",
			action: "organizations.session-timeout.update",
		});
		expect(Object.keys(AUTH_ROUTE_COVERAGE).sort()).toEqual([...authRoutes].sort());
	});

	it("classifies every console and MCP billing operation with exact registered references", () => {
		const counts: Record<Coverage["kind"], number> = {
			read: 0,
			action: 0,
			handoff: 0,
			excluded: 0,
		};
		for (const [operation, coverage] of [
			...coverageEntries(BILLING_OPERATION_COVERAGE),
			...coverageEntries(PLATFORM_ROUTE_COVERAGE),
			...coverageEntries(AUTH_ROUTE_COVERAGE),
		]) {
			counts[coverage.kind] += 1;
			if (coverage.kind === "read") validateReadCoverage(operation, coverage);
			else if (coverage.kind === "action") validateActionCoverage(operation, coverage);
			else if (coverage.kind === "handoff") validateHandoffCoverage(operation, coverage);
			else {
				expectsNonEmpty(coverage.reason, `${operation} exclusion reason`, 20);
			}
		}
		expect(counts.read).toBeGreaterThan(0);
		expect(counts.action).toBeGreaterThan(0);
		expect(counts.handoff).toBeGreaterThan(0);
		expect(counts.excluded).toBeGreaterThan(0);

		for (const [operation, coverage] of Object.entries(BILLING_OPERATION_COVERAGE)) {
			if (
				[
					"catalog.self-service",
					"catalog.plan-changes",
					"catalog.self-service.set",
					"catalog.plan-changes.set",
					"catalog.customer-billing",
					"catalog.customer-billing.set",
					"catalog.purchases",
					"catalog.purchases.set",
					"catalog.renewal-changes",
					"catalog.renewal-changes.set",
					"catalog.seat-changes",
					"catalog.seat-changes.set",
					"schedules.retry",
					"invoices.details",
					"invoices.preferences",
					"invoices.list",
					"invoices.templates",
					"invoices.preview",
					"invoices.execute",
				].includes(operation)
			) {
				expect(coverage.kind, operation).toBe("excluded");
			} else expect(coverage.kind, operation).not.toBe("excluded");
		}
		for (const operation of mcpBillingByOperation.keys()) {
			const coverage = billingCoverage(operation);
			expect(coverage, operation).toBeDefined();
			expect(coverage?.kind, operation).not.toBe("handoff");
			expect(coverage?.kind, operation).not.toBe("excluded");
			expect(coverage?.kind === "read" || coverage?.kind === "action").toBe(true);
		}

		expect(CONFIGURATION_RESOURCES.length).toBeGreaterThan(0);
		expect(new Set(CONFIGURATION_RESOURCES).size).toBe(CONFIGURATION_RESOURCES.length);
		expect([...configurationResourcesFromSchema()].sort()).toEqual(
			[...CONFIGURATION_RESOURCES].sort(),
		);
		for (const resource of CONFIGURATION_RESOURCES) {
			expect(
				billingConfigurationInputSchema.safeParse({
					projectKey: "acme",
					environment: "sandbox",
					resource,
					parameters: [],
					query: {},
				}).success,
				resource,
			).toBe(true);
			const coverage = billingCoverage(resource);
			expect(coverage?.kind, resource).toBe("read");
			if (coverage?.kind !== "read") continue;
			if (resource === "controls") {
				expect(coverage.tool, resource).toBe("get_controls");
			} else {
				expect(coverage.tool, resource).toBe("get_billing_configuration");
				expect("resource" in coverage ? coverage.resource : null, resource).toBe(resource);
			}
			expect(tableOperation(resource)?.method, resource).toBe("GET");
		}
		const configReads = coverageEntries(BILLING_OPERATION_COVERAGE).filter(
			([, coverage]) => coverage.kind === "read" && coverage.tool === "get_billing_configuration",
		);
		expect(configReads.length).toBe(CONFIGURATION_RESOURCES.length - 1);
		const configResources = configReads.map(([, coverage]) =>
			coverage.kind === "read" && "resource" in coverage ? coverage.resource : null,
		);
		expect(new Set(configResources).size).toBe(configResources.length);
		expect(
			[...configResources, "controls"]
				.filter((resource): resource is string => resource !== null)
				.sort(),
		).toEqual([...CONFIGURATION_RESOURCES].sort());

		expect(merchantMcpReadDescriptors.length).toBeGreaterThan(0);
		expect(merchantMcpReadInventory).toHaveLength(merchantMcpReadDescriptors.length);
		expect(merchantMcpReadInventory).toEqual(
			merchantMcpReadDescriptors.map(({ tool, operation }) => ({ tool, operation })),
		);
		const billingExcluded = coverageEntries(BILLING_OPERATION_COVERAGE).filter(
			([, coverage]) => coverage.kind === "excluded",
		);
		expect(billingExcluded.map(([operation]) => operation).sort()).toEqual([
			"catalog.customer-billing",
			"catalog.customer-billing.set",
			"catalog.plan-changes",
			"catalog.plan-changes.set",
			"catalog.purchases",
			"catalog.purchases.set",
			"catalog.renewal-changes",
			"catalog.renewal-changes.set",
			"catalog.seat-changes",
			"catalog.seat-changes.set",
			"catalog.self-service",
			"catalog.self-service.set",
			"invoices.details",
			"invoices.execute",
			"invoices.list",
			"invoices.preferences",
			"invoices.preview",
			"invoices.templates",
			"schedules.retry",
		]);
		for (const entry of merchantMcpReadInventory) {
			expect(tableOperation(entry.operation)?.method).toBe("GET");
			const coverage = billingCoverage(entry.operation);
			expect(coverage?.kind, entry.operation).toBe("read");
			if (coverage?.kind === "read") expect(coverage.tool).toBe(entry.tool);
		}
	});

	it("pins billing, webhook and management actions against their descriptors", () => {
		expect(billingChangeActions.length).toBeGreaterThan(0);
		expect(new Set(billingChangeActions.map((descriptor) => descriptor.action)).size).toBe(
			billingChangeActions.length,
		);
		expect(webhookChangeActions.length).toBeGreaterThan(0);
		expect(new Set(webhookChangeActions.map((descriptor) => descriptor.action)).size).toBe(
			webhookChangeActions.length,
		);
		expect(billingChangeDescriptors).toEqual([...billingChangeActions, ...webhookChangeActions]);
		expect(managementActions.length).toBeGreaterThan(0);
		expect(mcpWorkflowActions).toHaveLength(54);
		expect(managementActions).toHaveLength(12);
		expect(new Set(managementActions.map((descriptor) => descriptor.action)).size).toBe(
			managementActions.length,
		);

		const billingMutations = coverageEntries(BILLING_OPERATION_COVERAGE).filter(
			([, coverage]) =>
				coverage.kind === "action" &&
				coverage.registry === "billing" &&
				coverage.role === "mutation",
		);
		const mutationActions = billingMutations.flatMap(([, coverage]) =>
			coverage.kind === "action" && coverage.registry === "billing" ? [coverage.action] : [],
		);
		expect(new Set(mutationActions).size).toBe(mutationActions.length);
		expect([...mutationActions].sort()).toEqual(
			billingChangeActions.map((descriptor) => descriptor.action).sort(),
		);

		const webhookMutations = coverageEntries(BILLING_OPERATION_COVERAGE).filter(
			([, coverage]) =>
				coverage.kind === "action" &&
				coverage.registry === "webhook" &&
				coverage.role === "mutation",
		);
		const webhookMutationActions = webhookMutations.flatMap(([_operation, coverage]) =>
			coverage.kind === "action" && coverage.registry === "webhook" ? [coverage.action] : [],
		);
		expect(new Set(webhookMutationActions).size).toBe(webhookMutationActions.length);
		expect([...webhookMutationActions].sort()).toEqual(
			webhookChangeActions.map((descriptor) => descriptor.action).sort(),
		);
		for (const [operation, coverage] of webhookMutations) {
			expect<string | null>(coverage.kind === "action" ? coverage.action : null, operation).toBe(
				operation,
			);
		}

		const billingPreviews = coverageEntries(BILLING_OPERATION_COVERAGE).filter(
			([, coverage]) =>
				coverage.kind === "action" &&
				coverage.registry === "billing" &&
				coverage.role === "preview",
		);
		const previewOperations = merchantBillingOperations
			.map(([, , operation]) => operation)
			.filter((operation) => operation.endsWith(".preview") && operation !== "invoices.preview")
			.sort();
		expect(billingPreviews.map(([operation]) => operation).sort()).toEqual(previewOperations);
		expect(previewOperations.length).toBeGreaterThan(0);

		const mutationByAction = new Map<string, string>();
		for (const [operation, coverage] of billingMutations) {
			if (coverage.kind === "action" && coverage.registry === "billing")
				mutationByAction.set(coverage.action, operation);
		}
		for (const descriptor of billingChangeActions) {
			expect(mutationByAction.get(descriptor.action), descriptor.action).toBe(descriptor.action);
			const readCoverage = billingCoverage(descriptor.read);
			expect(readCoverage?.kind, `${descriptor.action} read`).toBe("read");
			if (descriptor.preview !== undefined) {
				const previewCoverage = billingCoverage(descriptor.preview);
				expect(previewCoverage?.kind, `${descriptor.action} preview`).toBe("action");
				if (previewCoverage?.kind === "action" && previewCoverage.registry === "billing") {
					expect(previewCoverage.role).toBe("preview");
					expect(previewCoverage.action).toBe(descriptor.action);
				}
			} else {
				expect(
					billingPreviews.some(
						([, coverage]) =>
							coverage.kind === "action" &&
							coverage.registry === "billing" &&
							coverage.action === descriptor.action,
					),
				).toBe(false);
			}
		}

		const managementCoverageNames: string[] = [];
		for (const [operation, coverage] of coverageEntries(PLATFORM_ROUTE_COVERAGE)) {
			if (coverage.kind === "action" && coverage.registry === "management") {
				expect(operation).toMatch(/^POST \/api\/platform\//);
				managementCoverageNames.push(coverage.action);
			}
		}
		expect(new Set(managementCoverageNames).size).toBe(managementCoverageNames.length);
		expect([...managementCoverageNames].sort()).toEqual(
			managementActions.map((descriptor) => descriptor.action).sort(),
		);
		for (const descriptor of managementActions)
			expect(managementActionsByName.get(descriptor.action)).toBe(descriptor);
	});

	it("pins browser handoffs and keeps exclusions narrow and concrete", () => {
		expect(MCP_BROWSER_HANDOFF_IDS.length).toBeGreaterThan(0);
		expect(new Set(MCP_BROWSER_HANDOFF_IDS).size).toBe(MCP_BROWSER_HANDOFF_IDS.length);
		expect(MCP_BROWSER_HANDOFF_DEFINITIONS).toHaveLength(MCP_BROWSER_HANDOFF_IDS.length);
		for (const id of MCP_BROWSER_HANDOFF_IDS) {
			const definition = MCP_BROWSER_HANDOFFS[id];
			expect(definition.id).toBe(id);
			expectsNonEmpty(definition.title, `${id} title`, 5);
			expectsNonEmpty(definition.description, `${id} description`, 20);
			expect(definition.routeTemplate.startsWith("/")).toBe(true);
			expect(definition.humanSteps.length).toBeGreaterThan(0);
			expect(definition.resumeWith.length).toBeGreaterThan(0);
			expect(browserHandoffActionSchemas[id].safeParse(handoffSampleInputs[id]).success).toBe(true);
			expect([MCP_READ_SCOPE, MCP_WRITE_SCOPE, MCP_MANAGEMENT_SCOPE]).toContain(definition.scope);
			if (definition.permission !== null) {
				const permissions =
					typeof definition.permission === "string"
						? [definition.permission]
						: [definition.permission.sandbox, definition.permission.production];
				for (const permission of permissions) {
					expect((MCP_PERMISSIONS as readonly string[]).includes(permission)).toBe(true);
					expect<string>(permissionScope(permission)).toBe<string>(definition.scope);
				}
			}
		}
		expect(handoffSampleInputs["account.sign_in"]).toBeDefined();
		for (const id of MCP_BROWSER_HANDOFF_IDS)
			expect(browserHandoffActionSchemas[id].safeParse(handoffSampleInputs[id]).success).toBe(true);

		const handoffTool = guidanceToolsByName.get(BROWSER_HANDOFF_TOOL_NAME);
		expect(handoffTool).toBeDefined();
		expectsNonEmpty(handoffTool?.title, "get_quotum_browser_link title", 5);
		expectsNonEmpty(handoffTool?.description, "get_quotum_browser_link description", 20);
		expectsNonEmpty(handoffTool?.operation, "get_quotum_browser_link operation", 3);
		expect(handoffTool?.inputSchema).toBeDefined();
		expect(handoffTool?.inputSchema.safeParse({ action: "open_url" }).success).toBe(false);
		for (const id of MCP_BROWSER_HANDOFF_IDS)
			expect(handoffTool?.inputSchema.safeParse(handoffSampleInputs[id]).success, id).toBe(true);

		const approvalRoutes: Array<readonly [string, string]> = [];
		for (const [operation, coverage] of [
			...coverageEntries(BILLING_OPERATION_COVERAGE),
			...coverageEntries(PLATFORM_ROUTE_COVERAGE),
			...coverageEntries(AUTH_ROUTE_COVERAGE),
		]) {
			if (coverage.kind !== "handoff" || !("approvalRoute" in coverage)) continue;
			approvalRoutes.push([operation, coverage.approvalRoute]);
		}
		expect(approvalRoutes.sort(([left], [right]) => left.localeCompare(right))).toEqual([
			["GET /api/platform/mcp/changes/{id}", "/mcp/changes/{id}"],
			["POST /api/platform/mcp/changes/{id}/approve", "/mcp/changes/{id}"],
			["POST /api/platform/mcp/changes/{id}/pickup", "/mcp/changes/{id}"],
			["POST /api/platform/mcp/changes/{id}/reject", "/mcp/changes/{id}"],
		]);

		const excludedRoutes = coverageEntries({
			...PLATFORM_ROUTE_COVERAGE,
			...AUTH_ROUTE_COVERAGE,
		}).filter(([, coverage]) => coverage.kind === "excluded");
		expect(excludedRoutes.length).toBeGreaterThan(0);
		for (const [route, coverage] of excludedRoutes) {
			expect(route, route).not.toContain("*");
			expect(coverage.kind).toBe("excluded");
			if (coverage.kind === "excluded") {
				expectsNonEmpty(coverage.reason, `${route} reason`, 20);
			}
		}
	});

	it("pins registered read descriptor catalogs with positive sizes and descriptions", () => {
		expect(coreTools.length).toBeGreaterThan(0);
		expect(coreTools.map((tool) => tool.name).sort()).toEqual([...CORE_READ_TOOL_NAMES].sort());
		expect(new Set(coreTools.map((tool) => tool.name)).size).toBe(coreTools.length);
		for (const tool of coreTools) {
			expectsNonEmpty(tool.title, `${tool.name} title`);
			expectsNonEmpty(tool.description, `${tool.name} description`, 20);
			expect(tool.annotations?.readOnlyHint).toBe(true);
			expect(tool.inputSchema).toBeDefined();
		}
		expect(changeTools.length).toBeGreaterThan(0);
		expect(changeToolsByName.get("get_billing_configuration")).toBeDefined();
		for (const tool of changeTools) {
			expectsNonEmpty(tool.description, `${tool.name} description`, 20);
			expect(tool.inputSchema).toBeDefined();
		}
		expect(guidanceTools.length).toBeGreaterThan(0);
		expect(new Set(guidanceTools.map((tool) => tool.name)).size).toBe(guidanceTools.length);
		expect(new Set(guidanceTools.map((tool) => tool.operation)).size).toBe(guidanceTools.length);
		for (const tool of guidanceTools) {
			expectsNonEmpty(tool.title, `${tool.name} title`, 5);
			expectsNonEmpty(tool.description, `${tool.name} description`, 20);
			expectsNonEmpty(tool.operation, `${tool.name} operation`, 3);
			expectsNonEmpty(tool.approval.summary, `${tool.name} approval summary`, 10);
			expect(tool.inputSchema).toBeDefined();
		}
		for (const name of GUIDANCE_READ_TOOL_NAMES)
			expect(guidanceToolsByName.get(name), name).toBeDefined();
		expect(guidanceToolsByName.get(BROWSER_HANDOFF_TOOL_NAME)).toBeDefined();
	});

	it("keeps management and billing permissions scoped to the right roles", () => {
		expect(MCP_BILLING_PERMISSIONS.length).toBeGreaterThan(0);
		expect(MCP_MANAGEMENT_PERMISSIONS.length).toBeGreaterThan(0);
		expect(new Set(MCP_PERMISSIONS).size).toBe(MCP_PERMISSIONS.length);
		expect(MCP_PERMISSIONS).toEqual([...MCP_BILLING_PERMISSIONS, ...MCP_MANAGEMENT_PERMISSIONS]);
		for (const permission of MCP_BILLING_PERMISSIONS) {
			expect(MCP_MANAGEMENT_PERMISSIONS).not.toContain(permission);
			expect(permissionScope(permission)).toBe(MCP_WRITE_SCOPE);
		}
		for (const permission of MCP_MANAGEMENT_PERMISSIONS) {
			expect(permissionScope(permission)).toBe(MCP_MANAGEMENT_SCOPE);
		}

		for (const descriptor of managementActions) {
			expect(descriptor.alwaysSensitive).toBe(false);
			if (descriptor.target === "organization") {
				const permission = managementPermission(descriptor);
				const capability = managementCapability(descriptor);
				expect((MCP_MANAGEMENT_PERMISSIONS as readonly string[]).includes(permission)).toBe(true);
				expect(permissionScope(permission)).toBe(MCP_MANAGEMENT_SCOPE);
				expect(managementActionSensitive(descriptor, "production")).toBe(false);
				expect(managementStepUpAction(descriptor, {})).toBeNull();
				for (const role of roles) {
					expect(mcpPermissionsForRole(role).includes(permission)).toBe(
						capabilitiesFor(role).includes(capability),
					);
				}
			} else {
				for (const environment of ["sandbox", "production"] as const) {
					const permission = managementPermission(descriptor, environment);
					const capability = managementCapability(descriptor, environment);
					expect((MCP_MANAGEMENT_PERMISSIONS as readonly string[]).includes(permission)).toBe(true);
					expect(permissionScope(permission)).toBe(MCP_MANAGEMENT_SCOPE);
					expect(managementActionSensitive(descriptor, environment)).toBe(
						environment === "production",
					);
					expect(typeof managementStepUpAction(descriptor, {})).toBe("string");
					for (const role of roles) {
						expect(mcpPermissionsForRole(role).includes(permission)).toBe(
							capabilitiesFor(role).includes(capability),
						);
					}
				}
			}
		}

		for (const descriptor of webhookChangeActions) {
			expect(descriptor.capability).toBe("sandbox.configure");
			expect(descriptor.stepUpAction).toBe("webhooks.manage");
			expect(descriptor.alwaysSensitive).toBe(false);
			expect(descriptor.scope).toBe(MCP_MANAGEMENT_SCOPE);
			expect(descriptor.permission).toEqual({
				sandbox: "webhooks.sandbox",
				production: "webhooks.production",
			});
			expect(descriptor.parameters).toBeDefined();
			expect(descriptor.body).toBeDefined();
			expect(billingCoverage(descriptor.read)?.kind, descriptor.action).toBe("read");
			for (const environment of ["sandbox", "production"] as const) {
				const permission = descriptor.permission[environment];
				expect((MCP_MANAGEMENT_PERMISSIONS as readonly string[]).includes(permission)).toBe(true);
				expect(permissionScope(permission)).toBe(MCP_MANAGEMENT_SCOPE);
				const requiredCapability =
					environment === "sandbox" ? "sandbox.configure" : "production.connections.manage";
				for (const role of roles) {
					expect(mcpPermissionsForRole(role).includes(permission)).toBe(
						capabilitiesFor(role).includes(requiredCapability),
					);
				}
			}
		}

		for (const descriptor of billingChangeActions) {
			expect(MCP_PROPOSAL_CAPABILITIES).toContain(descriptor.capability);
			expect(["catalog.publish", "operations.recover", "operations.write"]).toContain(
				descriptor.stepUpAction,
			);
			for (const environment of ["sandbox", "production"] as const) {
				const permission = billingActionPermission(descriptor, environment);
				expect((MCP_BILLING_PERMISSIONS as readonly string[]).includes(permission)).toBe(true);
				expect(permissionScope(permission)).toBe(MCP_WRITE_SCOPE);
				const requiredCapability =
					(descriptor.action === "catalog.publish" || descriptor.action === "pricing.execute") &&
					environment === "production"
						? "catalog.publish.production"
						: descriptor.capability;
				for (const role of roles) {
					expect(mcpPermissionsForRole(role).includes(permission)).toBe(
						capabilitiesFor(role).includes(requiredCapability),
					);
				}
			}
		}

		for (const role of roles) {
			expect(canProposeBillingChanges(role)).toBe(
				mcpPermissionsForRole(role).some((permission) =>
					(MCP_BILLING_PERMISSIONS as readonly string[]).includes(permission),
				),
			);
		}
	});

	it("keys billing coverage by exact operation identifiers rather than wildcard paths", () => {
		for (const operation of Object.keys(BILLING_OPERATION_COVERAGE)) {
			expect(operation).not.toContain("/");
			expect(operation).not.toContain("*");
		}
		expect(Object.keys(BILLING_OPERATION_COVERAGE)).toHaveLength(
			merchantBillingOperations.length + mcpBillingOperations.length,
		);
		expect(Object.keys(PLATFORM_ROUTE_COVERAGE).length).toBeGreaterThan(0);
		expect(Object.keys(AUTH_ROUTE_COVERAGE).length).toBeGreaterThan(0);
		for (const route of [
			...Object.keys(PLATFORM_ROUTE_COVERAGE),
			...Object.keys(AUTH_ROUTE_COVERAGE),
		])
			expect(route).not.toContain("*");
	});
});
