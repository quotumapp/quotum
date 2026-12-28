import { describe, expect, it } from "bun:test";
import Ajv from "ajv/dist/2020";
import { z } from "zod";
import { billingChangeActions } from "../../src/composition/billing-change-actions";
import {
	allowedBillingActions,
	billingActionPermission,
	parsePreparedBillingChange,
	prepareBillingChangeSchemaFor,
} from "../../src/composition/mcp-action-policy";
import {
	type BillingMcpChangeService,
	createBillingMcpChangeTools,
	sanitizeBillingConfigurationResult,
	sanitizeChangeView,
} from "../../src/composition/mcp-billing-tools";
import type { McpChangeTools } from "../../src/mcp/change-tools";
import { MerchantError } from "../../src/platform/security";
import { BillingApiError } from "../../src/sdk/index";
import { connectMcp, type McpTestConnection, toolJson, toolText } from "../helpers/mcp";

const sandbox = { projectKey: "example", environment: "sandbox" as const };
const production = { projectKey: "example", environment: "production" as const };
const catalogBody = {
	expectedRevision: null,
	catalog: {
		features: [
			{
				key: "credits",
				name: "Credits",
				kind: "metered",
				meterKind: "consumable",
				unit: "credit",
				creditScale: 0,
				filterDimensions: [],
			},
		],
		plans: [],
		topups: [],
		rateCards: [],
	},
};
const ajv = new Ajv({ strict: false, allErrors: true });

function actionNamesFromSchema(schema: unknown): string[] {
	const names = new Set<string>();
	const visit = (value: unknown) => {
		if (Array.isArray(value)) {
			for (const item of value) visit(item);
			return;
		}
		if (typeof value !== "object" || value === null) return;
		const record = value as Record<string, unknown>;
		const properties = record.properties;
		if (typeof properties === "object" && properties !== null) {
			const action = (properties as Record<string, unknown>).action;
			if (typeof action === "object" && action !== null) {
				const actionRecord = action as Record<string, unknown>;
				if (typeof actionRecord.const === "string") names.add(actionRecord.const);
				if (Array.isArray(actionRecord.enum)) {
					for (const item of actionRecord.enum) if (typeof item === "string") names.add(item);
				}
			}
		}
		for (const item of Object.values(record)) visit(item);
	};
	visit(schema);
	return [...names].sort();
}

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
	return z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" }) as Record<
		string,
		unknown
	>;
}

describe("billing action policy", () => {
	it("maps catalog publication to the target environment and keeps other capabilities", () => {
		const catalog = billingChangeActions.find((action) => action.action === "catalog.publish");
		const entities = billingChangeActions.find((action) => action.action === "entities.write");
		const retry = billingChangeActions.find((action) => action.action === "projections.retry");
		if (!catalog || !entities || !retry) throw new Error("Missing billing change descriptors");
		expect(billingActionPermission(catalog, "sandbox")).toBe("catalog.publish.sandbox");
		expect(billingActionPermission(catalog, "production")).toBe("catalog.publish.production");
		expect(billingActionPermission(entities, "sandbox")).toBe("operations.write");
		expect(billingActionPermission(retry, "production")).toBe("operations.recover");
		expect(() =>
			billingActionPermission(
				{ action: "unknown.action", capability: "unknown.permission" as never },
				"sandbox",
			),
		).toThrow("Unsupported billing change capability");
	});

	it("selects actions from billingChangeActions for one environment", () => {
		const sandboxCatalog = allowedBillingActions(["catalog.publish.sandbox"]);
		expect(sandboxCatalog.map((action) => action.action)).toEqual([
			"pricing.execute",
			"catalog.publish",
		]);
		const productionOnly = allowedBillingActions(["catalog.publish.production"]);
		expect(productionOnly.map((action) => action.action)).toEqual([
			"pricing.execute",
			"catalog.publish",
		]);
		expect(allowedBillingActions(["operations.recover"]).map((action) => action.action)).toEqual([
			"events.replay",
			"projections.retry",
		]);
		expect(allowedBillingActions(["team.manage"])).toEqual([]);
	});

	it("filters prepare_billing_change branches to allowed actions and starts from the shared schema", () => {
		expect(prepareBillingChangeSchemaFor([])).toBeUndefined();
		expect(prepareBillingChangeSchemaFor(["team.manage"])).toBeUndefined();

		const write = prepareBillingChangeSchemaFor(["operations.write"]);
		if (!write) throw new Error("Expected write schema");
		const writeSchema = jsonSchema(write);
		expect(ajv.validateSchema(writeSchema)).toBe(true);
		const writeNames = actionNamesFromSchema(writeSchema);
		expect(writeNames).toContain("entities.write");
		expect(writeNames).toContain("grants.create");
		expect(writeNames).not.toContain("catalog.publish");
		expect(writeNames).not.toContain("projections.retry");
		expect(writeSchema.required).toEqual(
			expect.arrayContaining(["projectKey", "environment", "requestKey", "reason", "change"]),
		);

		const developer = prepareBillingChangeSchemaFor(["catalog.publish.sandbox"]);
		if (!developer) throw new Error("Expected sandbox catalog schema");
		const developerSchema = jsonSchema(developer);
		expect(ajv.validateSchema(developerSchema)).toBe(true);
		expect(actionNamesFromSchema(developerSchema)).toEqual(["catalog.publish", "pricing.execute"]);
		const developerProperties = developerSchema.properties as Record<
			string,
			Record<string, unknown>
		>;
		const change = developerProperties.change;
		expect(change?.anyOf).toHaveLength(2);
		expect(developerProperties.environment).toMatchObject({ enum: ["sandbox"] });
		const writeEnvironment = (writeSchema.properties as Record<string, Record<string, unknown>>)
			.environment;
		expect(writeEnvironment?.enum).toEqual(["sandbox", "production"]);

		const productionOnly = prepareBillingChangeSchemaFor(["catalog.publish.production"]);
		if (!productionOnly) throw new Error("Expected production catalog schema");
		const productionSchema = jsonSchema(productionOnly);
		expect(ajv.validateSchema(productionSchema)).toBe(true);
		expect(actionNamesFromSchema(productionSchema)).toEqual(["catalog.publish", "pricing.execute"]);
		expect(
			(productionSchema.properties as Record<string, Record<string, unknown>>).environment,
		).toMatchObject({ enum: ["production"] });

		const recover = prepareBillingChangeSchemaFor(["operations.recover"]);
		if (!recover) throw new Error("Expected recover schema");
		expect(actionNamesFromSchema(jsonSchema(recover))).toEqual([
			"events.replay",
			"projections.retry",
		]);
		expect(
			(jsonSchema(recover).properties as Record<string, Record<string, unknown>>).environment,
		).toMatchObject({ enum: ["sandbox", "production"] });
		expect(prepareBillingChangeSchemaFor(["unknown.permission" as never])).toBeUndefined();

		const mixed = prepareBillingChangeSchemaFor(["catalog.publish.sandbox", "operations.write"]);
		if (!mixed) throw new Error("Expected mixed schema");
		const mixedProductionCatalog = {
			projectKey: "example",
			environment: "production",
			requestKey: "prod-catalog",
			reason: "Publish",
			change: { action: "catalog.publish", parameters: [], body: catalogBody },
		};
		expect(parsePreparedBillingChange(mixed, mixedProductionCatalog)).toBeUndefined();
		expect(
			parsePreparedBillingChange(mixed, {
				...mixedProductionCatalog,
				environment: "sandbox",
			}),
		).toBeDefined();
	});

	it("parses only selected action inputs and rejects hidden or malformed actions", () => {
		const recover = prepareBillingChangeSchemaFor(["operations.recover"]);
		if (!recover) throw new Error("Expected recover schema");
		const valid = {
			projectKey: "example",
			environment: "sandbox",
			requestKey: "retry-1",
			reason: "Retry a projection",
			change: {
				action: "projections.retry",
				parameters: ["11111111-1111-4111-8111-111111111111"],
				body: {},
			},
		};
		expect(parsePreparedBillingChange(recover, valid)).toMatchObject({
			projectKey: "example",
			environment: "sandbox",
			change: { action: "projections.retry" },
		});
		expect(
			parsePreparedBillingChange(recover, {
				...valid,
				change: {
					action: "entities.write",
					parameters: ["customer-a"],
					body: { externalId: "team-a", kind: "team" },
				},
			}),
		).toBeUndefined();
		expect(
			parsePreparedBillingChange(recover, { ...valid, environment: "staging" }),
		).toBeUndefined();

		const write = prepareBillingChangeSchemaFor(["operations.write"]);
		if (!write) throw new Error("Expected write schema");
		expect(
			parsePreparedBillingChange(write, {
				...valid,
				environment: "production",
				change: { action: "catalog.publish", parameters: [], body: {} },
			}),
		).toBeUndefined();
	});
});

const view = {
	id: "11111111-1111-4111-8111-111111111111",
	action: "entities.write",
	parameters: ["customer-a"],
	reason: "Create the team",
	scope: {
		kind: "merchant",
		organizationSlug: "acme",
		projectKey: "example",
		environment: "sandbox",
	},
	requestHash: "a".repeat(64),
	status: "pending",
	summary: "Trusted summary",
	before: {
		entities: [
			{
				id: "entity-1",
				metadata: { secret: "before-metadata-secret" },
				secret: "before-secret",
				link: "https://checkout.example.com/session/live",
				url: "https://hooks.example.com/events",
			},
		],
	},
	after: {
		externalId: "team-a",
		metadata: { note: "after-metadata-secret" },
		apiKey: "after-api-key",
	},
	result: {
		status: 200,
		body: {
			id: "entity-2",
			secret: "result-secret",
			url: "https://hooks.example.com/events",
			result: { token: "nested-result-secret" },
		},
	},
	approvalUrl: "https://merchant.example.test/mcp/changes/11111111-1111-4111-8111-111111111111",
	stepUp: {
		action: "operations.write",
		target: `POST /api/platform/mcp/changes/11111111-1111-4111-8111-111111111111/approve ${"a".repeat(64)}`,
	},
};

describe("billing change result sanitization", () => {
	const sanitized = sanitizeChangeView(view) as Record<string, unknown>;
	const text = JSON.stringify(sanitized);
	for (const secret of [
		"before-metadata-secret",
		"before-secret",
		"after-metadata-secret",
		"after-api-key",
		"result-secret",
		"nested-result-secret",
		"checkout.example.com",
	]) {
		expect(text).not.toContain(secret);
	}
	expect(sanitized).toMatchObject({
		id: view.id,
		action: view.action,
		parameters: view.parameters,
		reason: view.reason,
		requestHash: view.requestHash,
		status: "pending",
		summary: "Trusted summary",
		approvalUrl: view.approvalUrl,
		stepUp: view.stepUp,
	});
	expect(sanitized.before).toEqual({
		entities: [
			{
				id: "entity-1",
				url: "https://hooks.example.com/events",
			},
		],
	});
	expect(sanitized.after).toEqual({ externalId: "team-a" });
	expect(sanitized.result).toEqual({
		status: 200,
		body: { id: "entity-2", url: "https://hooks.example.com/events" },
	});

	const configuration = sanitizeBillingConfigurationResult({
		success: true,
		data: {
			id: "entity-1",
			metadata: { secret: "configuration-metadata-secret" },
			secret: "configuration-secret",
			url: "https://hooks.example.com/events",
		},
	});
	expect(configuration).toEqual({
		success: true,
		data: { id: "entity-1", url: "https://hooks.example.com/events" },
	});

	it("allowlists action view envelopes and omits disclosure, raw body, idempotency and secret fields", () => {
		const browserLike = {
			...view,
			body: { secret: "browser-body-secret", externalId: "team-b" },
			disclosure: { kind: "webhookSecret", value: "disclosure-secret" },
			idempotencyKey: "idempotency-key-secret",
			adminSecret: "admin-secret",
			unknownExtra: "unknown-extra-secret",
			lifecycle: { status: "pending", disclosure: { value: "nested-disclosure-secret" } },
			permission: "operations.write",
			nextSteps: ["Review in the browser", "Cancel if not needed"],
			scope: { ...view.scope, secret: "scope-secret", token: "scope-token" },
			stepUp: { ...view.stepUp, secret: "stepup-secret" },
			result: {
				status: 200,
				body: {
					id: "entity-2",
					secret: "result-secret",
					disclosure: { kind: "credential", value: "result-disclosure-secret" },
					proof: "safe-proof",
				},
				disclosure: { kind: "credential", value: "outer-result-disclosure-secret" },
			},
		};
		const cleaned = sanitizeChangeView(browserLike) as Record<string, unknown>;
		const serialized = JSON.stringify(cleaned);
		for (const forbidden of [
			"browser-body-secret",
			"disclosure-secret",
			"idempotency-key-secret",
			"admin-secret",
			"unknown-extra-secret",
			"nested-disclosure-secret",
			"scope-secret",
			"scope-token",
			"stepup-secret",
			"result-disclosure-secret",
			"outer-result-disclosure-secret",
			'"disclosure"',
			'"idempotencyKey"',
		]) {
			expect(serialized).not.toContain(forbidden);
		}
		expect(cleaned).toMatchObject({
			id: view.id,
			action: view.action,
			parameters: view.parameters,
			reason: view.reason,
			requestHash: view.requestHash,
			status: "pending",
			summary: "Trusted summary",
			approvalUrl: view.approvalUrl,
			permission: "operations.write",
			nextSteps: ["Review in the browser", "Cancel if not needed"],
			scope: view.scope,
			stepUp: view.stepUp,
			lifecycle: { status: "pending" },
			result: { status: 200, body: { id: "entity-2", proof: "safe-proof" } },
		});
		expect(cleaned).not.toHaveProperty("body");
		expect(cleaned).not.toHaveProperty("disclosure");
		expect(cleaned).not.toHaveProperty("idempotencyKey");

		const list = sanitizeChangeView([view, browserLike]) as Record<string, unknown>[];
		expect(list).toHaveLength(2);
		expect(JSON.stringify(list)).not.toContain("disclosure-secret");
	});
});

describe("permission-filtered remote billing tools", () => {
	function service(overrides: Partial<BillingMcpChangeService> = {}) {
		const calls: Array<{ method: string; args: unknown[] }> = [];
		const changes: BillingMcpChangeService = {
			async capabilities(...args) {
				calls.push({ method: "capabilities", args });
				return [
					{
						action: "catalog.publish",
						capability: "catalog.publish.sandbox",
						stepUpAction: "catalog.publish",
						alwaysSensitive: false,
						available: true,
						disclosure: { kind: "credential", value: "raw-capability-secret" },
						secret: "raw-capability-secret",
						summary: "raw summary",
					},
					{
						action: "entities.write",
						capability: "operations.write",
						stepUpAction: "operations.write",
						alwaysSensitive: false,
						available: true,
					},
					{
						action: "unknown.action",
						capability: "unknown.permission",
						stepUpAction: "unknown.permission",
						alwaysSensitive: false,
						available: true,
						secret: "raw-capability-secret",
					},
				];
			},
			async inspect(...args) {
				calls.push({ method: "inspect", args });
				return {
					success: true,
					data: {
						id: "entity-1",
						metadata: { secret: "inspect-metadata-secret" },
						secret: "inspect-secret",
						link: "https://checkout.example.com/session/live",
					},
				};
			},
			async prepare(...args) {
				calls.push({ method: "prepare", args });
				return {
					...view,
					id: "22222222-2222-4222-8222-222222222222",
				};
			},
			async get(...args) {
				calls.push({ method: "get", args });
				return view;
			},
			async list(...args) {
				calls.push({ method: "list", args });
				return [view];
			},
			async cancel(...args) {
				calls.push({ method: "cancel", args });
				return { ...view, status: "cancelled" };
			},
			...overrides,
		};
		return { calls, changes };
	}

	it("hides the family without effective billing permissions and gates configuration on operations.write", async () => {
		const { changes } = service();
		expect(
			createBillingMcpChangeTools({
				authorizationId: "grant-1",
				changes,
				effectivePermissions: [],
			}),
		).toBeUndefined();
		expect(
			createBillingMcpChangeTools({
				authorizationId: "grant-1",
				changes,
				effectivePermissions: ["team.manage"],
			}),
		).toBeUndefined();
		expect(
			createBillingMcpChangeTools({
				authorizationId: "grant-1",
				changes,
				effectivePermissions: ["unknown.permission" as never],
			}),
		).toBeUndefined();
		const recover = createBillingMcpChangeTools({
			authorizationId: "grant-1",
			changes,
			effectivePermissions: ["operations.recover"],
		});
		expect(recover?.configuration).toBe(false);
		await expect(
			recover?.inspect({ ...sandbox, resource: "entities", parameters: [], query: {} }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const write = createBillingMcpChangeTools({
			authorizationId: "grant-1",
			changes,
			effectivePermissions: ["operations.write"],
		});
		expect(write?.configuration).toBe(true);
	});

	it("reports per-target availability and rejects forged or cross-environment actions", async () => {
		const { calls, changes } = service();
		const tools = createBillingMcpChangeTools({
			authorizationId: "grant-1",
			changes,
			effectivePermissions: ["catalog.publish.sandbox", "operations.write"],
		});
		if (!tools) throw new Error("Expected billing tools");
		const sandboxCaps = (await tools.capabilities(sandbox)) as Record<string, unknown>[];
		expect(sandboxCaps).toEqual([
			{
				action: "catalog.publish",
				capability: "catalog.publish.sandbox",
				stepUpAction: "catalog.publish",
				alwaysSensitive: false,
				available: true,
				approvalRequired: true,
			},
			{
				action: "entities.write",
				capability: "operations.write",
				stepUpAction: "operations.write",
				alwaysSensitive: false,
				available: true,
				approvalRequired: true,
			},
		]);
		const productionCaps = (await tools.capabilities(production)) as Record<string, unknown>[];
		expect(productionCaps).toEqual([
			{
				action: "catalog.publish",
				capability: "catalog.publish.production",
				stepUpAction: "catalog.publish",
				alwaysSensitive: false,
				available: false,
				approvalRequired: true,
			},
			{
				action: "entities.write",
				capability: "operations.write",
				stepUpAction: "operations.write",
				alwaysSensitive: false,
				available: true,
				approvalRequired: true,
			},
		]);

		const validWrite = {
			projectKey: "example",
			environment: "production",
			requestKey: "entity-prod",
			reason: "Create an entity",
			change: {
				action: "entities.write",
				parameters: ["customer-a"],
				body: { externalId: "team-a", kind: "team" },
			},
		};
		await expect(tools.prepare(validWrite)).resolves.toMatchObject({
			id: "22222222-2222-4222-8222-222222222222",
		});
		expect(calls.filter((call) => call.method === "prepare")).toHaveLength(1);
		await expect(
			tools.prepare({
				...validWrite,
				change: {
					action: "catalog.publish",
					parameters: [],
					body: {
						expectedRevision: null,
						catalog: {
							features: [
								{
									key: "credits",
									name: "Credits",
									kind: "metered",
									meterKind: "consumable",
									unit: "credit",
									creditScale: 0,
									filterDimensions: [],
								},
							],
							plans: [],
							topups: [],
							rateCards: [],
						},
					},
				},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(tools.prepare({ ...validWrite, projectKey: "Missing Key" })).rejects.toMatchObject(
			{
				code: "INVALID_REQUEST",
			},
		);
		expect(calls.filter((call) => call.method === "prepare")).toHaveLength(1);

		const inspectInput = {
			...sandbox,
			resource: "entities",
			parameters: ["customer-a"],
			query: {},
		};
		const inspected = await tools.inspect(inspectInput);
		expect(JSON.stringify(inspected)).not.toContain("inspect-secret");
		expect(JSON.stringify(inspected)).not.toContain("metadata");
		expect(inspected).toEqual({
			success: true,
			data: { id: "entity-1" },
		});
		expect(calls.find((call) => call.method === "inspect")?.args).toEqual([
			"grant-1",
			sandbox,
			{ resource: "entities", parameters: ["customer-a"], query: {} },
		]);
	});

	it("sanitizes hidden domain values in prepare/get/list/cancel results", async () => {
		const { changes } = service();
		const tools = createBillingMcpChangeTools({
			authorizationId: "grant-1",
			changes,
			effectivePermissions: ["operations.write"],
		});
		if (!tools) throw new Error("Expected billing tools");
		const prepared = await tools.prepare({
			projectKey: "example",
			environment: "sandbox",
			requestKey: "entity-a",
			reason: "Create an entity",
			change: {
				action: "entities.write",
				parameters: ["customer-a"],
				body: { externalId: "team-a", kind: "team" },
			},
		});
		const text = JSON.stringify([
			prepared,
			await tools.get(view.id),
			await tools.list(),
			await tools.cancel(view.id),
		]);
		for (const secret of [
			"before-metadata-secret",
			"before-secret",
			"after-metadata-secret",
			"after-api-key",
			"result-secret",
			"nested-result-secret",
		]) {
			expect(text).not.toContain(secret);
		}
	});

	it("maps arbitrary errors to safe bounded errors without raw messages", async () => {
		const { changes } = service({
			async list() {
				throw new Error("synthetic-secret-token");
			},
			async inspect() {
				throw new MerchantError("CONTEXT_UNAVAILABLE", "synthetic-secret-message", 404);
			},
			async get() {
				throw new BillingApiError("synthetic-secret-message", "SYNTHETIC_SECRET_CODE", 500, {
					adminSecret: "synthetic-secret-detail",
				});
			},
		});
		const tools = createBillingMcpChangeTools({
			authorizationId: "grant-1",
			changes,
			effectivePermissions: ["operations.write"],
		});
		if (!tools) throw new Error("Expected billing tools");
		await expect(tools.list()).rejects.toMatchObject({
			code: "BILLING_API_UNAVAILABLE",
			message: "The billing API could not be reached or returned an unreadable response.",
		});
		await expect(
			tools.inspect({ ...sandbox, resource: "entities", parameters: [], query: {} }),
		).rejects.toMatchObject({ code: "CONTEXT_UNAVAILABLE" });
		await expect(tools.get(view.id)).rejects.toMatchObject({
			code: "BILLING_API_UNAVAILABLE",
			message: "The billing API could not be reached or returned an unreadable response.",
		});
	});

	it("bounds malformed input errors at the tool boundary without echoing input", async () => {
		let connection: McpTestConnection | undefined;
		try {
			connection = await connectMcp(() => Response.json({ success: true, data: {} }), {
				changes: {
					schema: prepareBillingChangeSchemaFor(["operations.write"]) ?? z.object({}),
					configuration: false,
					capabilities: async () => ({}),
					inspect: async () => ({}),
					prepare: async () => {
						throw new Error("port must not run for invalid input");
					},
					get: async () => ({}),
					list: async () => ({}),
					cancel: async () => ({}),
				},
			});
			const names = (await connection.client.listTools()).tools.map((tool) => tool.name);
			expect(names).not.toContain("get_billing_configuration");
			expect(names).toContain("prepare_billing_change");
			const secret = "synthetic-hidden-secret-value";
			const result = await connection.client.callTool({
				name: "prepare_billing_change",
				arguments: {
					...sandbox,
					requestKey: "invalid",
					reason: "Invalid",
					[`x-${"k".repeat(5000)}`]: secret,
					change: { action: "entities.write", parameters: [], body: {} },
				},
			});
			const text = toolText(result);
			expect(result.isError).toBe(true);
			expect(text.length).toBeLessThan(1000);
			expect(text).not.toContain(secret);
			expect(text).not.toContain("kkkk");
			expect(connection.logs).toEqual([]);
		} finally {
			await connection?.close();
		}
	});

	it("returns bounded hints for quota and permission errors without logging secrets", async () => {
		let connection: McpTestConnection | undefined;
		try {
			const secret = "synthetic-credential-bearing-message";
			const toolPort: McpChangeTools = {
				schema: prepareBillingChangeSchemaFor(["operations.write"]) ?? z.object({}),
				configuration: true,
				capabilities: async () => ({}),
				inspect: async () => {
					throw new BillingApiError(secret, "FORBIDDEN", 403, { secret });
				},
				prepare: async () => {
					throw new BillingApiError(secret, "MCP_QUOTA_EXCEEDED", 429, { secret });
				},
				get: async () => {
					throw new Error(secret);
				},
				list: async () => ({}),
				cancel: async () => ({}),
			};
			connection = await connectMcp(() => Response.json({ success: true, data: {} }), {
				changes: toolPort,
			});
			const forbidden = await connection.client.callTool({
				name: "get_billing_configuration",
				arguments: { ...sandbox, resource: "entities", parameters: [], query: {} },
			});
			expect(toolJson(forbidden)).toMatchObject({
				error: {
					code: "FORBIDDEN",
					hint: expect.stringContaining("get_mcp_capabilities"),
				},
			});
			const quota = await connection.client.callTool({
				name: "prepare_billing_change",
				arguments: {
					projectKey: "example",
					environment: "sandbox",
					requestKey: "quota",
					reason: "Quota test",
					change: {
						action: "entities.write",
						parameters: ["customer-a"],
						body: { externalId: "team-a", kind: "team" },
					},
				},
			});
			expect(toolJson(quota)).toMatchObject({
				error: {
					code: "MCP_QUOTA_EXCEEDED",
					hint: expect.stringContaining("Cancel pending proposals"),
				},
			});
			const unknown = await connection.client.callTool({
				name: "get_billing_change",
				arguments: { id: "11111111-1111-4111-8111-111111111111" },
			});
			expect(toolJson(unknown)).toEqual({
				error: {
					code: "BILLING_API_UNAVAILABLE",
					status: 503,
					message: "The billing API could not be reached or returned an unreadable response.",
					hint: "Try again later or use the read tools to inspect the target.",
				},
			});
			expect(connection.logs.join("\n")).not.toContain(secret);
			expect(toolText(forbidden)).not.toContain(secret);
			expect(toolText(quota)).not.toContain(secret);
			expect(toolText(unknown)).not.toContain(secret);
		} finally {
			await connection?.close();
		}
	});
});

describe("legacy billing change compatibility", () => {
	it("filters mixed-grant legacy lists and denies get/cancel for non-billing proposals", async () => {
		const billingId = view.id;
		const managementEnvironmentId = "33333333-3333-4333-8333-333333333333";
		const managementOrganizationId = "44444444-4444-4444-8444-444444444444";
		const webhookId = "55555555-5555-4555-8555-555555555555";
		const productionCatalogId = "66666666-6666-4666-8666-666666666666";
		const managementEnvironment = {
			...view,
			id: managementEnvironmentId,
			action: "credentials.rotate",
			parameters: [],
			reason: "Rotate credentials",
		};
		const managementOrganization = {
			...view,
			id: managementOrganizationId,
			action: "team.invitations.create",
			parameters: [],
			reason: "Invite a teammate",
			scope: { kind: "organization", organizationSlug: "acme" },
		};
		const webhook = {
			...view,
			id: webhookId,
			action: "webhooks.endpoints.create",
			parameters: [],
			reason: "Create a webhook",
		};
		const productionCatalog = {
			...view,
			id: productionCatalogId,
			action: "catalog.publish",
			parameters: [],
			reason: "Publish production catalog",
			scope: { ...view.scope, environment: "production" },
		};
		const stored = new Map<string, unknown>([
			[billingId, view],
			[managementEnvironmentId, managementEnvironment],
			[managementOrganizationId, managementOrganization],
			[webhookId, webhook],
			[productionCatalogId, productionCatalog],
		]);
		const calls: Array<{ method: string; args: unknown[] }> = [];
		const changes: BillingMcpChangeService = {
			async capabilities(...args) {
				calls.push({ method: "capabilities", args });
				return [];
			},
			async inspect(...args) {
				calls.push({ method: "inspect", args });
				return {};
			},
			async prepare(...args) {
				calls.push({ method: "prepare", args });
				return view;
			},
			async get(...args) {
				calls.push({ method: "get", args });
				const item = stored.get(String(args[1]));
				if (!item) throw new MerchantError("NOT_FOUND", "Change not found.", 404);
				return item;
			},
			async list(...args) {
				calls.push({ method: "list", args });
				return [managementEnvironment, productionCatalog, webhook, view, managementOrganization];
			},
			async cancel(...args) {
				calls.push({ method: "cancel", args });
				return { ...view, status: "cancelled" };
			},
		};
		const tools = createBillingMcpChangeTools({
			authorizationId: "grant-1",
			changes,
			effectivePermissions: [
				"operations.write",
				"catalog.publish.sandbox",
				"credentials.sandbox",
				"team.manage",
			],
		});
		if (!tools) throw new Error("Expected billing tools");

		const listed = (await tools.list()) as Array<Record<string, unknown>>;
		expect(listed.map((item) => item.id)).toEqual([billingId]);
		expect(listed[0]).toMatchObject({
			id: billingId,
			action: "entities.write",
			stepUp: view.stepUp,
			approvalUrl: view.approvalUrl,
		});

		await expect(tools.get(billingId)).resolves.toMatchObject({
			id: billingId,
			action: "entities.write",
		});
		for (const id of [
			managementEnvironmentId,
			managementOrganizationId,
			webhookId,
			productionCatalogId,
			"99999999-9999-4999-8999-999999999999",
		]) {
			await expect(tools.get(id)).rejects.toMatchObject({
				code: "NOT_FOUND",
				status: 404,
				message: "The requested item was not found.",
			});
		}

		for (const id of [
			managementEnvironmentId,
			managementOrganizationId,
			webhookId,
			productionCatalogId,
			"99999999-9999-4999-8999-999999999999",
		]) {
			await expect(tools.cancel(id)).rejects.toMatchObject({
				code: "NOT_FOUND",
				status: 404,
				message: "The requested item was not found.",
			});
		}
		expect(calls.filter((call) => call.method === "cancel")).toHaveLength(0);

		await expect(tools.cancel(billingId)).resolves.toMatchObject({
			id: billingId,
			status: "cancelled",
		});
		expect(calls.filter((call) => call.method === "cancel").map((call) => call.args)).toEqual([
			["grant-1", billingId],
		]);
	});

	it("prevents legacy replacements from targeting management, webhook or missing proposals", async () => {
		const billingId = view.id;
		const newId = "77777777-7777-4777-8777-777777777777";
		const managementId = "88888888-8888-4888-8888-888888888888";
		const webhookId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const missingId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const stored = new Map<string, unknown>([
			[billingId, view],
			[
				managementId,
				{
					...view,
					id: managementId,
					action: "credentials.rotate",
					parameters: [],
					reason: "Rotate",
				},
			],
			[
				webhookId,
				{
					...view,
					id: webhookId,
					action: "webhooks.endpoints.create",
					parameters: [],
					reason: "Create webhook",
				},
			],
		]);
		const calls: Array<{ method: string; args: unknown[] }> = [];
		const changes: BillingMcpChangeService = {
			async capabilities(...args) {
				calls.push({ method: "capabilities", args });
				return [];
			},
			async inspect(...args) {
				calls.push({ method: "inspect", args });
				return {};
			},
			async prepare(...args) {
				calls.push({ method: "prepare", args });
				return { ...view, id: newId, stepUp: null, status: "pending" };
			},
			async get(...args) {
				calls.push({ method: "get", args });
				const item = stored.get(String(args[1]));
				if (!item) throw new MerchantError("NOT_FOUND", "Change not found.", 404);
				return item;
			},
			async list(...args) {
				calls.push({ method: "list", args });
				return [view];
			},
			async cancel(...args) {
				calls.push({ method: "cancel", args });
				return view;
			},
		};
		const tools = createBillingMcpChangeTools({
			authorizationId: "grant-1",
			changes,
			effectivePermissions: ["operations.write", "credentials.sandbox"],
		});
		if (!tools) throw new Error("Expected billing tools");
		const input = {
			projectKey: "example",
			environment: "sandbox",
			requestKey: "replacement",
			reason: "Replace a billing proposal",
			change: {
				action: "entities.write",
				parameters: ["customer-a"],
				body: { externalId: "team-a", kind: "team" },
			},
		};

		for (const id of [managementId, webhookId, missingId]) {
			await expect(tools.prepare({ ...input, replacesChangeId: id })).rejects.toMatchObject({
				code: "NOT_FOUND",
				status: 404,
				message: "The requested item was not found.",
			});
		}
		expect(calls.filter((call) => call.method === "prepare")).toHaveLength(0);

		await expect(tools.prepare({ ...input, replacesChangeId: billingId })).resolves.toMatchObject({
			id: newId,
			status: "pending",
		});
		const prepareCalls = calls.filter((call) => call.method === "prepare");
		expect(prepareCalls).toHaveLength(1);
		expect(prepareCalls[0]?.args[2]).toMatchObject({ replacesChangeId: billingId });
	});
});

describe("legacy change view untrusted text", () => {
	it("redacts legacy untrusted strings, bearer URLs and nested error details while keeping trusted fields", () => {
		const id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		const requestHash = "d".repeat(64);
		const approvalUrl = `https://merchant.example.test/mcp/changes/${id}`;
		const stepUp = {
			action: "operations.write",
			target: `POST /api/platform/mcp/changes/${id}/approve ${"e".repeat(64)}`,
		};
		const providerKey = `sk_live_${"A".repeat(24)}`;
		const webhookSecret = `whsec_${"B".repeat(24)}`;
		const callbackUrl =
			"https://callback.example.test/oauth/callback?code=callback-code-secret&token=callback-token-secret";
		const legacy = {
			...view,
			id,
			reason: `Rotate ${providerKey} via ${callbackUrl} with Bearer bearer-secret-token`,
			parameters: [
				"customer-a",
				"sub_1234567890",
				"11111111-1111-4111-8111-111111111111",
				providerKey,
				"postgres://user:db-password-secret@db.example.test/main",
			],
			summary: `Summary ${webhookSecret} https://checkout.example.com/session/live`,
			nextSteps: ["Review the proposal in Quotum", `Open ${callbackUrl}`, `Use ${providerKey}`],
			requestHash,
			approvalUrl,
			stepUp,
			directEligible: true,
			before: {
				entities: [
					{
						id: "entity-1",
						note: `nested ${providerKey}`,
						metadata: { note: "nested-metadata-secret", secret: "nested-secret" },
					},
				],
			},
			after: { externalId: "team-a", callbackUrl },
			result: {
				status: 403,
				body: {
					success: false,
					error: {
						code: "INVALID_REQUEST",
						message: `raw error ${providerKey}`,
						details: { adminSecret: "error-detail-secret" },
						status: 403,
					},
				},
			},
			lifecycle: { status: "pending", note: `Bearer ${providerKey}`, token: "lifecycle-token" },
			receipt: { detail: callbackUrl, token: "receipt-token-secret" },
		};

		const cleaned = sanitizeChangeView(legacy) as Record<string, unknown>;
		const serialized = JSON.stringify(cleaned);
		for (const forbidden of [
			providerKey,
			webhookSecret,
			"callback-code-secret",
			"callback-token-secret",
			"bearer-secret-token",
			"db-password-secret",
			"nested-metadata-secret",
			"nested-secret",
			"error-detail-secret",
			"lifecycle-token",
			"receipt-token-secret",
			"checkout.example.com",
		]) {
			expect(serialized).not.toContain(forbidden);
		}
		expect(cleaned).toMatchObject({
			id,
			requestHash,
			approvalUrl,
			stepUp,
			directEligible: true,
			parameters: [
				"customer-a",
				"sub_1234567890",
				"11111111-1111-4111-8111-111111111111",
				"[redacted]",
				"[redacted-url]",
			],
			result: {
				status: 403,
				body: {
					success: false,
					error: {
						code: "INVALID_REQUEST",
						status: 403,
						message: "The request is invalid.",
						hint: "Check the tool arguments and try again.",
					},
				},
			},
			before: { entities: [{ id: "entity-1", note: "nested [redacted]" }] },
		});
		expect(serialized).not.toContain('"metadata"');
		expect(serialized).not.toContain('"details"');

		const cleared = sanitizeChangeView({
			...view,
			id,
			requestHash,
			approvalUrl: `${approvalUrl}?token=${providerKey}`,
			stepUp: { action: "operations.write", target: "https://evil.example.test/step-up" },
			directEligible: false,
		}) as Record<string, unknown>;
		expect(cleared).not.toHaveProperty("approvalUrl");
		expect(cleared).not.toHaveProperty("stepUp");
		expect(cleared.directEligible).toBe(false);
		expect(
			sanitizeChangeView({ ...view, id, requestHash, directEligible: "true" }),
		).not.toHaveProperty("directEligible");
	});
});
