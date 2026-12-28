import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { AuthoredCatalogIntent } from "../../src/catalog/types";
import { createEnvironmentBillingPort } from "../../src/composition/environment-billing";
import { createRemoteMcpApp } from "../../src/composition/remote-mcp";
import {
	MCP_OFFLINE_SCOPE,
	MCP_READ_SCOPE,
	MCP_SANDBOX_EXECUTE_SCOPE,
	MCP_WRITE_SCOPE,
} from "../../src/platform/mcp/permissions";
import { merchantFixture, stubConnectionValidation } from "./fixture";
import {
	callTool,
	createOwner,
	redeem,
	remoteOrigin,
	token,
	toolJson,
	toolList,
	toolNames,
	toolText,
} from "./remote-mcp-helpers";

const f = merchantFixture({
	mcp: { origin: remoteOrigin, writesEnabled: true, sandboxExecutionEnabled: true },
	connectionValidation: stubConnectionValidation(),
	environmentBilling: createEnvironmentBillingPort(),
});
if (!f.management) throw new Error("Expected a management port in the catalog fixture");
const remote = createRemoteMcpApp({
	auth: f.auth,
	store: f.store,
	port: f.billingPort,
	management: f.management,
});

beforeEach(async () => {
	await f.reset();
	const mcp = f.store.config.mcp;
	if (!mcp) throw new Error("Missing MCP config");
	mcp.writesEnabled = true;
	mcp.sandboxExecutionEnabled = true;
});
afterAll(() => f.sql.close());

const sandboxTarget = { projectKey: "example", environment: "sandbox" } as const;
const productionTarget = { projectKey: "example", environment: "production" } as const;
const developerScopes = [
	MCP_READ_SCOPE,
	MCP_OFFLINE_SCOPE,
	MCP_WRITE_SCOPE,
	MCP_SANDBOX_EXECUTE_SCOPE,
] as const;
const deniedMarker = "synthetic-renamed-credits-marker";

const creditsFeature: AuthoredCatalogIntent["features"][number] = {
	key: "credits",
	name: "Credits",
	kind: "metered",
	meterKind: "consumable",
	unit: "credit",
	creditScale: 0,
	filterDimensions: [],
};
const allocation = {
	itemKind: "allocation" as const,
	featureKey: "credits",
	quantity: "100",
	reset: { interval: "month" as const, intervalCount: 1 },
};
const baseline: AuthoredCatalogIntent = {
	features: [creditsFeature],
	plans: [{ key: "base", name: "Base", version: 1, items: [allocation] }],
	topups: [],
	rateCards: [],
};
const analyticsFeature: AuthoredCatalogIntent["features"][number] = {
	key: "analytics",
	name: "Analytics",
	kind: "boolean",
	meterKind: null,
	unit: "feature",
	creditScale: 0,
	filterDimensions: [],
};
const additiveCatalog: AuthoredCatalogIntent = {
	features: [...baseline.features, analyticsFeature],
	plans: [
		...baseline.plans,
		{
			key: "starter",
			name: "Starter",
			version: 1,
			items: [
				{ itemKind: "access", featureKey: "analytics" },
				{ ...allocation, quantity: "50" },
			],
		},
	],
	topups: [],
	rateCards: [],
};
const nonAdditiveCatalog: AuthoredCatalogIntent = {
	...baseline,
	features: baseline.features.map((feature) =>
		feature.key === "credits" ? { ...feature, name: `Credits ${deniedMarker}` } : feature,
	),
};

async function publishBaselineCatalog(environment: "sandbox" | "production") {
	const [project] = await f.sql<{ id: string }[]>`
		SELECT id FROM projects WHERE environment=${environment}`;
	if (!project) throw new Error(`Missing ${environment} project`);
	const actor = `merchant:test-${environment}`;
	const preview = await f.billingPort.dispatch({
		operation: "catalog.preview",
		parameters: [],
		projectInstanceId: project.id,
		actor,
		query: {},
		body: { expectedRevision: null, catalog: baseline },
		idempotencyKey: null,
	});
	const previewBody = preview.body as { success?: boolean; data?: { previewToken?: unknown } };
	if (
		preview.status !== 200 ||
		previewBody.success !== true ||
		typeof previewBody.data?.previewToken !== "string"
	)
		throw new Error(`Baseline preview failed for ${environment}`);
	const published = await f.billingPort.dispatch({
		operation: "catalog.publish",
		parameters: [],
		projectInstanceId: project.id,
		actor,
		query: {},
		body: {
			expectedRevision: null,
			previewToken: previewBody.data.previewToken,
			catalog: baseline,
		},
		idempotencyKey: null,
	});
	const publishBody = published.body as {
		success?: boolean;
		data?: { revisionId?: unknown; revision?: unknown };
	};
	if (
		published.status !== 200 ||
		publishBody.success !== true ||
		typeof publishBody.data?.revisionId !== "string" ||
		typeof publishBody.data?.revision !== "number"
	)
		throw new Error(`Baseline publish failed for ${environment}`);
	return { revisionId: publishBody.data.revisionId, revision: publishBody.data.revision };
}

async function developerSession() {
	const browser = await createOwner(f);
	await f.sql`
		UPDATE platform_memberships SET role='Developer'
		WHERE organization_id=(SELECT id FROM platform_organizations WHERE slug='acme')`;
	const sandbox = await publishBaselineCatalog("sandbox");
	const production = await publishBaselineCatalog("production");
	const tokens = await redeem(f, remote, browser, {
		scopes: [...developerScopes],
		permissions: ["catalog.publish.sandbox"],
		sandboxExecution: true,
	});
	return { browser, tokens, sandbox, production };
}

describe("remote MCP catalog publication", () => {
	it("directly publishes one additive sandbox revision once and keeps promotion reads read-only", async () => {
		const { tokens, sandbox, production } = await developerSession();
		expect(tokens.scope?.split(" ").sort()).toEqual([...developerScopes].sort());

		const tools = await toolList(remote, tokens.access_token);
		const names = tools.map((tool) => tool.name);
		for (const expected of [
			"get_catalog",
			"validate_catalog",
			"compare_catalogs",
			"prepare_catalog_promotion",
			"list_quotum_actions",
			"get_quotum_action",
			"prepare_quotum_change",
			"get_quotum_change",
			"execute_quotum_change",
		])
			expect(names).toContain(expected);
		const prepareTool = tools.find((tool) => tool.name === "prepare_quotum_change");
		if (!prepareTool) throw new Error("Missing prepare_quotum_change tool");
		const prepareSchema = JSON.stringify(prepareTool.inputSchema);
		expect(prepareSchema).toContain('"catalog.publish"');
		expect(prepareSchema).not.toContain('"production"');
		expect(prepareSchema).not.toContain("catalog.publish.production");
		expect(prepareSchema).not.toContain("operations.write");

		const listed = toolJson<{ actions: Array<{ action: string; kind: string }> }>(
			await callTool(remote, tokens.access_token, "list_quotum_actions", sandboxTarget),
		);
		expect(
			listed.actions.filter((entry) => entry.kind === "mutation").map((entry) => entry.action),
		).toEqual(["pricing.execute", "catalog.publish"]);
		const action = toolJson<{
			permittedEnvironments: Array<{ environment: string; permission: string }>;
			permissions: Record<string, string>;
			approvalPolicy: {
				mode: string;
				approvalRequired: boolean | null;
				browserApprovalRequired: boolean | null;
				directExecution: { eligible: boolean; available: boolean; tool: string | null };
				stepUp: { required: boolean | null; requiredIn: string[] };
			};
			policy: { role: string; writesEnabled: boolean; sandboxExecution: boolean };
		}>(
			await callTool(remote, tokens.access_token, "get_quotum_action", {
				action: "catalog.publish",
				...sandboxTarget,
			}),
		);
		expect(action.permissions).toEqual({ sandbox: "catalog.publish.sandbox" });
		expect(action.permittedEnvironments.map((item) => item.environment)).toEqual(["sandbox"]);
		expect(action.permittedEnvironments[0]).toMatchObject({
			environment: "sandbox",
			permission: "catalog.publish.sandbox",
		});
		expect(action.approvalPolicy).toMatchObject({
			mode: "conditional",
			approvalRequired: null,
			browserApprovalRequired: null,
			directExecution: {
				eligible: true,
				available: true,
				tool: "execute_quotum_change",
			},
			stepUp: { required: false, requiredIn: [] },
		});
		expect(action.policy).toMatchObject({
			role: "Developer",
			writesEnabled: true,
			sandboxExecution: true,
		});
		const productionDetail = await callTool(remote, tokens.access_token, "get_quotum_action", {
			action: "catalog.publish",
			...productionTarget,
		});
		expect(productionDetail.isError).toBe(true);
		expect(toolJson<{ error: { code: string } }>(productionDetail).error.code).toBe("NOT_FOUND");
		expect(toolText(productionDetail)).not.toContain("catalog.publish.production");

		const sandboxBefore = toolJson<{
			revisionId: string | null;
			revision: number | null;
			catalog: { features: Array<{ key: string }>; plans: Array<{ key: string }> };
		}>(await callTool(remote, tokens.access_token, "get_catalog", sandboxTarget));
		expect(sandboxBefore).toMatchObject({ revisionId: sandbox.revisionId, revision: 1 });
		expect(sandboxBefore.catalog.features.map((feature) => feature.key)).toEqual(["credits"]);
		expect(sandboxBefore.catalog.plans.map((plan) => plan.key)).toEqual(["base"]);

		const validated = toolJson<{
			valid: boolean;
			readyToPropose: boolean;
			revision: { matches: boolean };
			approvalPolicy: {
				mode: string;
				browserApprovalRequired: boolean | null;
				directExecution: { conditional: boolean };
			};
		}>(
			await callTool(remote, tokens.access_token, "validate_catalog", {
				...sandboxTarget,
				expectedRevision: 1,
				catalog: additiveCatalog,
			}),
		);
		expect(validated.valid).toBe(true);
		expect(validated.readyToPropose).toBe(true);
		expect(validated.revision.matches).toBe(true);
		expect(validated.approvalPolicy).toMatchObject({
			mode: "browser_approval_unless_prepared_direct_eligible",
			browserApprovalRequired: null,
			directExecution: { conditional: true },
		});
		expect(
			await f.sql`
			SELECT revision FROM catalog_revisions
			WHERE project_id=(SELECT id FROM projects WHERE environment='sandbox')`,
		).toEqual([{ revision: 1 }]);

		const preparedResult = await callTool(remote, tokens.access_token, "prepare_quotum_change", {
			...sandboxTarget,
			requestKey: "developer-additive-catalog",
			reason: "Publish a strictly additive sandbox catalog",
			change: {
				action: "catalog.publish",
				parameters: [],
				body: { expectedRevision: 1, catalog: additiveCatalog },
			},
		});
		expect(preparedResult.isError, toolText(preparedResult)).not.toBe(true);
		const prepared = toolJson<{
			id: string;
			requestHash: string;
			status: string;
			scope: Record<string, unknown>;
			approvalUrl: string;
			directEligible: boolean;
			approvalPolicy: {
				mode: string;
				approvalRequired: boolean | null;
				browserApprovalRequired: boolean;
				directExecution: { eligible: boolean; available: boolean; tool: string | null };
				stepUp: { required: boolean | null; requiredIn: string[] };
			};
			nextSteps: string[];
		}>(preparedResult);
		expect(prepared.status).toBe("pending");
		expect(prepared.directEligible).toBe(true);
		expect(prepared.scope).toEqual({
			kind: "merchant",
			organizationSlug: "acme",
			projectKey: "example",
			environment: "sandbox",
		});
		expect(prepared.approvalUrl).toBe(`https://merchant.example.test/mcp/changes/${prepared.id}`);
		expect(prepared.approvalPolicy).toMatchObject({
			mode: "conditional",
			approvalRequired: null,
			browserApprovalRequired: false,
			directExecution: {
				eligible: true,
				available: true,
				tool: "execute_quotum_change",
			},
			stepUp: { required: false, requiredIn: [] },
		});
		expect(prepared.nextSteps[0]).toBe(
			`Call execute_quotum_change with this unchanged proposal's id ${prepared.id} and requestHash ${prepared.requestHash} only if direct execution is intended.`,
		);
		expect(prepared.nextSteps[1].toLowerCase()).toContain("optionally");

		const preparedDetail = toolJson<{
			id: string;
			approvalPolicy: {
				mode: string;
				approvalRequired: boolean | null;
				browserApprovalRequired: boolean;
			};
			nextSteps: string[];
		}>(await callTool(remote, tokens.access_token, "get_quotum_change", { id: prepared.id }));
		expect(preparedDetail).toMatchObject({
			id: prepared.id,
			approvalPolicy: {
				mode: "conditional",
				approvalRequired: null,
				browserApprovalRequired: false,
			},
		});
		expect(preparedDetail.nextSteps[0]).toContain("execute_quotum_change");
		expect(preparedDetail.nextSteps[0]).toContain(prepared.requestHash);
		const preparedList = toolJson<{
			changes: Array<{
				id: string;
				approvalPolicy: {
					mode: string;
					approvalRequired: boolean | null;
					browserApprovalRequired: boolean;
				};
				nextSteps: string[];
			}>;
		}>(await callTool(remote, tokens.access_token, "list_quotum_changes", {}));
		const listedPrepared = preparedList.changes.find((entry) => entry.id === prepared.id);
		if (!listedPrepared) throw new Error("Missing prepared change in list");
		expect(listedPrepared.approvalPolicy).toMatchObject({
			mode: "conditional",
			approvalRequired: null,
			browserApprovalRequired: false,
		});
		expect(listedPrepared.nextSteps[0]).toContain("execute_quotum_change");
		expect(listedPrepared.nextSteps[0]).toContain(prepared.requestHash);

		const executedResult = await callTool(remote, tokens.access_token, "execute_quotum_change", {
			id: prepared.id,
			requestHash: prepared.requestHash,
		});
		expect(executedResult.isError, toolText(executedResult)).not.toBe(true);
		const executed = toolJson<{
			id: string;
			status: string;
			result?: unknown;
			approvalPolicy: { mode: string; approvalRequired: boolean | null };
		}>(executedResult);
		expect(executed).toMatchObject({ id: prepared.id, status: "completed" });
		expect(executed.approvalPolicy).toMatchObject({ mode: "none", approvalRequired: false });
		expect(executed.result).toBeDefined();
		expect(executed.result).toMatchObject({ status: 200, body: { success: true } });

		const revisionsForSandbox = () => f.sql<{ revision: number; status: string }[]>`
			SELECT revision, status FROM catalog_revisions
			WHERE project_id=(SELECT id FROM projects WHERE environment='sandbox')
			ORDER BY revision`;
		expect(await revisionsForSandbox()).toEqual([
			{ revision: 1, status: "published" },
			{ revision: 2, status: "published" },
		]);
		const receipts = () =>
			f.sql<{ operation_key: string }[]>`SELECT operation_key FROM billing_administration_receipts`;
		expect(await receipts()).toEqual([{ operation_key: `mcp:${prepared.id}` }]);
		const directAudits = () =>
			f.sql<{ action: string; count: number }[]>`
				SELECT action, count(*)::int AS count FROM platform_audit_events
				WHERE target=${prepared.id}
					AND action IN ('mcp.change_direct_executed','mcp.change_result')
				GROUP BY action ORDER BY action`;
		const auditsAfterExecute = await directAudits();
		expect(auditsAfterExecute).toEqual([
			{ action: "mcp.change_direct_executed", count: 1 },
			{ action: "mcp.change_result", count: 1 },
		]);

		const replayResult = await callTool(remote, tokens.access_token, "execute_quotum_change", {
			id: prepared.id,
			requestHash: prepared.requestHash,
		});
		expect(replayResult.isError, toolText(replayResult)).not.toBe(true);
		const replayed = toolJson<{ id: string; status: string; result?: unknown }>(replayResult);
		expect(replayed).toMatchObject({ id: prepared.id, status: "completed" });
		expect(replayed.result).toEqual(executed.result);
		expect(await revisionsForSandbox()).toHaveLength(2);
		expect(await receipts()).toEqual([{ operation_key: `mcp:${prepared.id}` }]);
		expect(await directAudits()).toEqual(auditsAfterExecute);

		const sandboxPublished = toolJson<{
			revisionId: string | null;
			revision: number | null;
			catalog: { features: Array<{ key: string }>; plans: Array<{ key: string }> };
		}>(await callTool(remote, tokens.access_token, "get_catalog", sandboxTarget));
		expect(sandboxPublished.revision).toBe(2);
		expect(sandboxPublished.revisionId).not.toBe(sandbox.revisionId);
		expect(sandboxPublished.catalog.features.map((feature) => feature.key)).toEqual([
			"credits",
			"analytics",
		]);
		expect(sandboxPublished.catalog.plans.map((plan) => plan.key)).toEqual(["base", "starter"]);
		const productionPublished = toolJson<{
			revisionId: string | null;
			revision: number | null;
			catalog: { features: Array<{ key: string }>; plans: Array<{ key: string }> };
		}>(await callTool(remote, tokens.access_token, "get_catalog", productionTarget));
		expect(productionPublished).toMatchObject({
			revisionId: production.revisionId,
			revision: 1,
		});
		expect(productionPublished.catalog.features.map((feature) => feature.key)).toEqual(["credits"]);
		expect(productionPublished.catalog.plans.map((plan) => plan.key)).toEqual(["base"]);

		const comparison = toolJson<{
			projectKey: string;
			sandbox: { revisionId: string | null; revision: number | null };
			production: { revisionId: string | null; revision: number | null };
			identical: boolean;
			changes: {
				features: { added: string[]; removed: string[]; changed: string[] };
				plans: { added: string[]; removed: string[]; changed: string[] };
			};
			bindingChanges: unknown[];
		}>(
			await callTool(remote, tokens.access_token, "compare_catalogs", {
				projectKey: "example",
			}),
		);
		expect(comparison.projectKey).toBe("example");
		expect(comparison.sandbox).toMatchObject({
			revisionId: sandboxPublished.revisionId,
			revision: 2,
		});
		expect(comparison.production).toMatchObject({
			revisionId: production.revisionId,
			revision: 1,
		});
		expect(comparison.identical).toBe(false);
		expect(comparison.changes.features).toMatchObject({
			added: [],
			removed: ["analytics"],
			changed: [],
		});
		expect(comparison.changes.plans).toMatchObject({
			added: [],
			removed: ["starter"],
			changed: [],
		});
		expect(comparison.bindingChanges).toEqual([]);

		const promotion = toolJson<{
			tool: string;
			target: { projectKey: string; environment: string };
			sourceRevisionId: string;
			targetRevisionId: string | null;
			targetRevision: number | null;
			expectedRevision: number | null;
			providerBindingsStripped: boolean;
			catalog: { features: Array<{ key: string }>; plans: Array<{ key: string }> };
			approval: {
				action: string;
				requiredPermission: string;
				browserApprovalRequired: boolean;
				remappingRequired: boolean;
			};
		}>(
			await callTool(remote, tokens.access_token, "prepare_catalog_promotion", {
				projectKey: "example",
				environment: "production",
			}),
		);
		expect(promotion).toMatchObject({
			tool: "prepare_catalog_promotion",
			target: { projectKey: "example", environment: "production" },
			sourceRevisionId: sandboxPublished.revisionId,
			targetRevisionId: production.revisionId,
			targetRevision: 1,
			expectedRevision: 1,
			providerBindingsStripped: true,
			approval: {
				action: "catalog.publish",
				requiredPermission: "catalog.publish.production",
				browserApprovalRequired: true,
				remappingRequired: true,
			},
		});
		expect(promotion.catalog.features.map((feature) => feature.key)).toEqual([
			"credits",
			"analytics",
		]);
		expect(promotion.catalog.plans.map((plan) => plan.key)).toEqual(["base", "starter"]);

		const productionDenied = await callTool(remote, tokens.access_token, "prepare_quotum_change", {
			...productionTarget,
			requestKey: "developer-production-catalog",
			reason: "Production publication remains refused",
			change: {
				action: "catalog.publish",
				parameters: [],
				body: { expectedRevision: 1, catalog: additiveCatalog },
			},
		});
		expect(productionDenied.isError).toBe(true);
		expect(
			await f.sql`
				SELECT revision FROM catalog_revisions
				WHERE project_id=(SELECT id FROM projects WHERE environment='production')`,
		).toEqual([{ revision: 1 }]);
		expect(await revisionsForSandbox()).toHaveLength(2);
		expect(await f.sql`SELECT id FROM platform_mcp_changes`).toHaveLength(1);
		expect(await receipts()).toEqual([{ operation_key: `mcp:${prepared.id}` }]);
	});

	it("requires browser review for a non-additive sandbox change and stops after downgrade or scope attenuation", async () => {
		const { tokens } = await developerSession();
		const unsafeResult = await callTool(remote, tokens.access_token, "prepare_quotum_change", {
			...sandboxTarget,
			requestKey: "developer-non-additive-catalog",
			reason: "Review a non-additive sandbox catalog",
			change: {
				action: "catalog.publish",
				parameters: [],
				body: { expectedRevision: 1, catalog: nonAdditiveCatalog },
			},
		});
		expect(unsafeResult.isError, toolText(unsafeResult)).not.toBe(true);
		const unsafe = toolJson<{
			id: string;
			requestHash: string;
			status: string;
			directEligible: boolean;
			approvalPolicy: {
				mode: string;
				approvalRequired: boolean | null;
				browserApprovalRequired: boolean;
				directExecution: { eligible: boolean; available: boolean; tool: string | null };
			};
			nextSteps: string[];
		}>(unsafeResult);
		expect(unsafe.status).toBe("pending");
		expect(unsafe.directEligible).toBe(false);
		expect(unsafe.approvalPolicy).toMatchObject({
			mode: "browser",
			approvalRequired: true,
			browserApprovalRequired: true,
			directExecution: { eligible: true, available: false, tool: null },
		});
		expect(unsafe.nextSteps[0]).toContain("Ask the connected user");
		expect(unsafe.nextSteps.join(" ")).not.toContain("execute_quotum_change");

		const deniedResult = await callTool(remote, tokens.access_token, "execute_quotum_change", {
			id: unsafe.id,
			requestHash: unsafe.requestHash,
		});
		expect(deniedResult.isError).toBe(true);
		expect(toolJson<{ error: { code: string } }>(deniedResult).error.code).toBe("ACTION_REJECTED");
		expect(toolText(deniedResult)).not.toContain(deniedMarker);
		expect(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${unsafe.id}`).toEqual([
			{ status: "pending" },
		]);
		expect(
			await f.sql`
				SELECT revision FROM catalog_revisions
				WHERE project_id=(SELECT id FROM projects WHERE environment='sandbox')`,
		).toEqual([{ revision: 1 }]);
		expect(await f.sql`SELECT count(*)::int AS count FROM billing_administration_receipts`).toEqual(
			[{ count: 0 }],
		);
		expect(
			await f.sql`
				SELECT id FROM platform_audit_events
				WHERE action='mcp.change_direct_executed' AND target=${unsafe.id}`,
		).toHaveLength(0);

		await f.sql`
			UPDATE platform_memberships SET role='Viewer'
			WHERE organization_id=(SELECT id FROM platform_organizations WHERE slug='acme')`;
		const viewerNames = await toolNames(remote, tokens.access_token);
		for (const hidden of [
			"prepare_quotum_change",
			"execute_quotum_change",
			"validate_catalog",
			"prepare_catalog_promotion",
		])
			expect(viewerNames).not.toContain(hidden);
		const viewerDenied = await callTool(remote, tokens.access_token, "execute_quotum_change", {
			id: unsafe.id,
			requestHash: unsafe.requestHash,
		});
		expect(viewerDenied.isError).toBe(true);
		expect(toolText(viewerDenied)).not.toContain(deniedMarker);
		expect(await f.sql`SELECT status FROM platform_mcp_changes WHERE id=${unsafe.id}`).toEqual([
			{ status: "pending" },
		]);
		expect(
			await f.sql`
				SELECT count(*)::int AS count FROM catalog_revisions
				WHERE project_id=(SELECT id FROM projects WHERE environment='sandbox')`,
		).toEqual([{ count: 1 }]);

		await f.sql`
			UPDATE platform_memberships SET role='Developer'
			WHERE organization_id=(SELECT id FROM platform_organizations WHERE slug='acme')`;
		const eligibleResult = await callTool(remote, tokens.access_token, "prepare_quotum_change", {
			...sandboxTarget,
			requestKey: "developer-attenuated-eligible-catalog",
			reason: "Prepare an additive change before scope attenuation",
			change: {
				action: "catalog.publish",
				parameters: [],
				body: { expectedRevision: 1, catalog: additiveCatalog },
			},
		});
		expect(eligibleResult.isError, toolText(eligibleResult)).not.toBe(true);
		const eligible = toolJson<{
			id: string;
			requestHash: string;
			status: string;
			directEligible: boolean;
			approvalPolicy: {
				mode: string;
				approvalRequired: boolean | null;
				browserApprovalRequired: boolean;
			};
			nextSteps: string[];
		}>(eligibleResult);
		expect(eligible).toMatchObject({ status: "pending", directEligible: true });
		expect(eligible.approvalPolicy).toMatchObject({
			mode: "conditional",
			approvalRequired: null,
			browserApprovalRequired: false,
		});
		expect(eligible.nextSteps[0]).toContain("execute_quotum_change");
		expect(eligible.nextSteps[0]).toContain(eligible.requestHash);

		const refreshed = await token(remote, {
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token,
			scope: `${MCP_READ_SCOPE} ${MCP_OFFLINE_SCOPE} ${MCP_WRITE_SCOPE}`,
		});
		expect(refreshed.status).toBe(200);
		const attenuated = (await refreshed.json()) as { access_token?: unknown };
		if (typeof attenuated.access_token !== "string")
			throw new Error("Missing attenuated access token");
		const attenuatedNames = await toolNames(remote, attenuated.access_token);
		expect(attenuatedNames).not.toContain("execute_quotum_change");
		expect(attenuatedNames).toContain("prepare_quotum_change");
		const attenuatedDenied = await callTool(
			remote,
			attenuated.access_token,
			"execute_quotum_change",
			{ id: eligible.id, requestHash: eligible.requestHash },
		);
		expect(attenuatedDenied.isError).toBe(true);
		expect(toolText(attenuatedDenied)).not.toContain(deniedMarker);
		const attenuatedDetail = toolJson<{
			id: string;
			approvalPolicy: {
				mode: string;
				approvalRequired: boolean | null;
				browserApprovalRequired: boolean;
				directExecution: { available: boolean; tool: string | null };
			};
			nextSteps: string[];
		}>(
			await callTool(remote, attenuated.access_token, "get_quotum_change", {
				id: eligible.id,
			}),
		);
		expect(attenuatedDetail).toMatchObject({
			id: eligible.id,
			approvalPolicy: {
				mode: "browser",
				approvalRequired: true,
				browserApprovalRequired: true,
				directExecution: { available: false, tool: null },
			},
		});
		expect(attenuatedDetail.nextSteps[0]).toContain("Ask the connected user");
		expect(attenuatedDetail.nextSteps.join(" ")).not.toContain("execute_quotum_change");

		expect(
			await f.sql`
				SELECT revision FROM catalog_revisions
				WHERE project_id=(SELECT id FROM projects WHERE environment='sandbox')`,
		).toEqual([{ revision: 1 }]);
		expect(await f.sql`SELECT count(*)::int AS count FROM billing_administration_receipts`).toEqual(
			[{ count: 0 }],
		);
		expect(await f.sql`SELECT status FROM platform_mcp_changes ORDER BY request_key`).toEqual([
			{ status: "pending" },
			{ status: "pending" },
		]);
	});
});
