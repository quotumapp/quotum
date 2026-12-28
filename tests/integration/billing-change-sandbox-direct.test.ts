import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { projectProviderServiceResolver } from "../../src/app/provider-services";
import type { AuthoredCatalogIntent } from "../../src/catalog/types";
import { createMerchantBillingPort } from "../../src/composition/merchant-billing";
import { AdminBillingRepository } from "../../src/db/admin-repository";
import type { ProjectInstanceContext } from "../../src/projects/context";
import { createProviderCapabilityReads } from "../../src/providers/capability-reads";
import { createProviderRegistry } from "../../src/providers/registry";
import { fixtureConnections } from "../../src/testing/connection-fixtures";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import { integrationProjectContextResolver } from "./helpers/platform-fixture";

const localDescribe = describeLocalPostgres(describe, describe.skip);
const creditsFeature = {
	key: "credits",
	name: "Credits",
	kind: "metered" as const,
	meterKind: "consumable" as const,
	unit: "credit",
	creditScale: 0,
	filterDimensions: [] as string[],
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
const analyticsFeature = {
	key: "analytics",
	name: "Analytics",
	kind: "boolean" as const,
	meterKind: null,
	unit: "feature",
	creditScale: 0,
	filterDimensions: [] as string[],
};
const proposed: AuthoredCatalogIntent = {
	...baseline,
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
};
let context: LocalPostgresContext;
let sandboxProject: ProjectInstanceContext;
let sandboxContext: {
	projectInstanceId: string;
	actor: string;
	environment: "sandbox";
};

function billingPort() {
	const registry = createProviderRegistry({
		connections: fixtureConnections(context.env.connectionFixtures),
		getRepository: () => context.repository,
	});
	const port = createMerchantBillingPort({
		repository: context.repository,
		reader: new AdminBillingRepository(
			{
				providerReconciliationStaleAfterMs: context.env.providerReconciliationStaleAfterMs,
			},
			context.db as never,
		),
		resolver: integrationProjectContextResolver(),
		providers: projectProviderServiceResolver(registry),
		capabilityReads: createProviderCapabilityReads({ registry, facts: context.repository }),
	});
	return port;
}
async function billingChanges() {
	const port = billingPort();
	if (!port.changes) throw new Error("Billing changes port missing");
	return port.changes;
}

async function publish(
	catalog: AuthoredCatalogIntent,
	expectedRevision: number | null,
): Promise<number> {
	const preview = await context.repository.previewCatalog(sandboxProject, {
		expectedRevision,
		actor: "test-operator",
		catalog,
	});
	const published = await context.repository.publishCatalog(sandboxProject, {
		expectedRevision,
		actor: "test-operator",
		previewToken: preview.previewToken,
		catalog,
	});
	return published.revision;
}

localDescribe("direct sandbox billing changes", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
		sandboxProject = integrationProjectContext("acme-sandbox");
		sandboxContext = {
			projectInstanceId: sandboxProject.projectInstanceId,
			actor: "sandbox-agent",
			environment: "sandbox",
		};
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
	});
	afterAll(async () => {
		await context.sql.close();
	});

	it("applies additive catalog updates directly with a receipt and rejects stale or non-sandbox apply", async () => {
		await publish(baseline, null);
		const changes = await billingChanges();
		const preview = await changes.prepare(sandboxContext, {
			action: "catalog.publish",
			parameters: [],
			body: { expectedRevision: 1, catalog: proposed },
		});
		expect(preview.before).toMatchObject({
			configuration: {
				success: true,
				data: {
					revision: 1,
					catalog: {
						features: [{ key: "credits" }],
						plans: [{ key: "base" }],
					},
				},
			},
			target: [
				{
					features: [{ key: "credits", active: true }],
					plans: [{ key: "base", active: true }],
				},
			],
		});
		expect(changes.canExecuteDirectly?.(preview)).toBe(true);
		expect(await context.sql`SELECT id FROM catalog_revisions`).toHaveLength(1);
		const applied = await changes.apply(sandboxContext, preview, "mcp:direct-catalog-1", {
			direct: true,
		});
		expect(applied).toMatchObject({
			status: 200,
			body: { success: true, data: { revision: 2, duplicate: false } },
		});
		const published = await context.repository.getPublishedCatalog(sandboxProject);
		expect(published.revision).toBe(2);
		expect(published.catalog?.features.map((feature) => feature.key)).toEqual([
			"credits",
			"analytics",
		]);
		expect(published.catalog?.plans.map((plan) => plan.key)).toEqual(["base", "starter"]);
		expect(await context.sql`SELECT id FROM catalog_revisions`).toHaveLength(2);
		expect(
			await context.sql<Array<{ created_by: string }>>`
				SELECT created_by FROM catalog_revisions WHERE revision = 2`,
		).toEqual([{ created_by: sandboxContext.actor }]);
		expect(await changes.recover(sandboxContext, "mcp:direct-catalog-1")).toEqual(applied);
		expect(
			await context.sql`SELECT response FROM billing_administration_receipts WHERE operation_key = 'mcp:direct-catalog-1'`,
		).toHaveLength(1);
		expect(
			await changes.apply(sandboxContext, preview, "mcp:direct-catalog-1", { direct: true }),
		).toEqual(applied);
		expect(await context.sql`SELECT id FROM catalog_revisions`).toHaveLength(2);

		const reporting: AuthoredCatalogIntent = {
			...proposed,
			features: [
				...proposed.features,
				{ ...analyticsFeature, key: "reporting", name: "Reporting" },
			],
		};
		const stalePreview = await changes.prepare(sandboxContext, {
			action: "catalog.publish",
			parameters: [],
			body: { expectedRevision: 2, catalog: reporting },
		});
		const audit: AuthoredCatalogIntent = {
			...proposed,
			features: [...proposed.features, { ...analyticsFeature, key: "audit", name: "Audit" }],
		};
		await publish(audit, 2);
		expect(
			await changes.apply(sandboxContext, stalePreview, "mcp:direct-catalog-stale", {
				direct: true,
			}),
		).toMatchObject({
			status: 409,
			body: { success: false, error: { code: "BILLING_CHANGE_STALE" } },
		});
		const afterStale = await context.repository.getPublishedCatalog(sandboxProject);
		expect(afterStale.revision).toBe(3);
		expect(afterStale.catalog?.features.some((feature) => feature.key === "reporting")).toBe(false);

		const unsafeCatalog: AuthoredCatalogIntent = {
			...audit,
			features: audit.features.map((feature) =>
				feature.key === "credits" ? { ...feature, name: "Credits renamed" } : feature,
			),
		};
		const unsafePreview = await changes.prepare(sandboxContext, {
			action: "catalog.publish",
			parameters: [],
			body: { expectedRevision: 3, catalog: unsafeCatalog },
		});
		expect(changes.canExecuteDirectly?.(unsafePreview)).toBe(false);
		for (const environment of ["production", undefined] as const) {
			expect(
				await changes.apply(
					{ ...sandboxContext, environment },
					unsafePreview,
					`mcp:catalog-${environment ?? "unset"}`,
					{ direct: true },
				),
			).toMatchObject({ status: 409 });
		}
		expect(
			await changes.apply(sandboxContext, unsafePreview, "mcp:catalog-unsafe", { direct: true }),
		).toMatchObject({ status: 409 });
		expect(
			await changes.apply(
				{ ...sandboxContext, environment: "production" },
				preview,
				"mcp:catalog-production",
				{ direct: true },
			),
		).toMatchObject({ status: 409 });
		expect(await context.sql`SELECT id FROM catalog_revisions`).toHaveLength(3);
		expect(
			await context.sql<
				Array<{ name: string }>
			>`SELECT name FROM features WHERE project_id = ${sandboxProject.projectInstanceId} AND key = 'credits'`,
		).toEqual([{ name: "Credits" }]);
	});

	it("fails closed for previously inactive features and reused plan keys from the real catalog target", async () => {
		await publish(baseline, null);
		const legacyFeature = { ...analyticsFeature, key: "legacy_feature", name: "Legacy feature" };
		const legacyPlan = { ...baseline.plans[0], key: "legacy_plan", name: "Legacy plan" };
		if (!legacyPlan) throw new Error("Expected baseline plan");
		await context.sql`
			INSERT INTO features (
				project_id, key, name, kind, meter_kind, unit, credit_scale, filter_dimensions, active
			) VALUES (
				${sandboxProject.projectInstanceId}, 'legacy_feature', 'Legacy feature', 'boolean',
				NULL, 'feature', 0, '{}', false
			)`;
		await context.sql`
			INSERT INTO plans (project_id, key, name, active)
			VALUES (${sandboxProject.projectInstanceId}, 'legacy_plan', 'Legacy plan', false)`;
		const changes = await billingChanges();
		const featurePreview = await changes.prepare(sandboxContext, {
			action: "catalog.publish",
			parameters: [],
			body: {
				expectedRevision: 1,
				catalog: { ...baseline, features: [...baseline.features, legacyFeature] },
			},
		});
		expect(featurePreview.before).toMatchObject({
			target: [
				{
					features: expect.arrayContaining([{ key: "legacy_feature", active: false }]),
				},
			],
		});
		expect(changes.canExecuteDirectly?.(featurePreview)).toBe(false);
		expect(
			await changes.apply(sandboxContext, featurePreview, "mcp:direct-legacy-feature", {
				direct: true,
			}),
		).toMatchObject({
			status: 409,
			body: { success: false, error: { code: "PERSISTENCE_CONFLICT" } },
		});

		const planPreview = await changes.prepare(sandboxContext, {
			action: "catalog.publish",
			parameters: [],
			body: {
				expectedRevision: 1,
				catalog: { ...baseline, plans: [...baseline.plans, legacyPlan] },
			},
		});
		expect(planPreview.before).toMatchObject({
			target: [
				{
					plans: expect.arrayContaining([{ key: "legacy_plan", active: false }]),
				},
			],
		});
		expect(changes.canExecuteDirectly?.(planPreview)).toBe(false);
		expect(
			await changes.apply(sandboxContext, planPreview, "mcp:direct-legacy-plan", {
				direct: true,
			}),
		).toMatchObject({
			status: 409,
			body: { success: false, error: { code: "PERSISTENCE_CONFLICT" } },
		});
		expect(
			await context.sql<
				Array<{ key: string; active: boolean }>
			>`SELECT key, active FROM features WHERE project_id = ${sandboxProject.projectInstanceId} ORDER BY key`,
		).toEqual([
			{ key: "credits", active: true },
			{ key: "legacy_feature", active: false },
		]);
		expect(
			await context.sql<
				Array<{ key: string; active: boolean }>
			>`SELECT key, active FROM plans WHERE project_id = ${sandboxProject.projectInstanceId} ORDER BY key`,
		).toEqual([
			{ key: "base", active: true },
			{ key: "legacy_plan", active: false },
		]);
		expect(await context.sql`SELECT id FROM catalog_revisions`).toHaveLength(1);
	});

	it("rejects a console entity create that races another editor", async () => {
		const service = billingPort();
		const parameters = ["existing"];
		const command = { ...sandboxContext, parameters, query: {}, idempotencyKey: null };
		await context.repository.customers.create(
			sandboxProject,
			"existing",
			{ name: "Existing" },
			"operator",
		);
		const matches = await service.dispatch({
			...command,
			operation: "customers.list",
			parameters: [],
			query: { q: "Existing" },
			body: undefined,
		});
		expect(matches.body).toMatchObject({ success: true, data: { items: [{ name: "Existing" }] } });
		const create = (kind: string) =>
			service.dispatch({
				...command,
				operation: "entities.write",
				body: { externalId: "team", kind },
			});
		expect((await create("workspace")).status).toBe(201);
		expect((await create("replacement")).status).toBe(409);
		const list = await service.dispatch({ ...command, operation: "entities", body: undefined });
		expect(list.body).toMatchObject({ data: [{ kind: "workspace", version: 1 }] });
	});
	it("requires reviewed customer changes and rejects a stale entity snapshot", async () => {
		const changes = await billingChanges();
		const parameters = ["customer-edit"];
		const create = await changes.prepare(sandboxContext, {
			action: "customers.create",
			parameters,
			body: { name: "Company", email: "buyer@example.com" },
		});
		expect(changes.canExecuteDirectly?.(create)).toBe(false);
		expect((await changes.apply(sandboxContext, create, "mcp:customer-create")).status).toBe(200);
		const update = await changes.prepare(sandboxContext, {
			action: "customers.update",
			parameters,
			body: { name: "Company II", version: 1 },
		});
		expect(JSON.stringify(update.before)).not.toContain("buyer@");
		expect((await changes.apply(sandboxContext, update, "mcp:customer-update")).status).toBe(200);
		await context.repository.controlsEnterprise.createEntity(sandboxProject, {
			billingAccountId: "customer-edit",
			kind: "team",
			externalId: "alpha",
		});
		const edit = await changes.prepare(sandboxContext, {
			action: "entities.edit",
			parameters: [...parameters, "alpha"],
			body: { action: "archive", version: 1 },
		});
		expect(changes.canExecuteDirectly?.(edit)).toBe(false);
		await context.repository.customers.entity(
			sandboxProject,
			"customer-edit",
			"alpha",
			{ action: "update", version: 1, kind: "org" },
			"agent",
		);
		expect(await changes.apply(sandboxContext, edit, "mcp:customer-archive")).toMatchObject({
			status: 409,
			body: { error: { code: "BILLING_CHANGE_STALE" } },
		});
	});
	it("creates new entities insert-only, preserves console upsert, and rejects existing/stale/raced writes", async () => {
		await context.sql`INSERT INTO customers (project_id, billing_account_id) VALUES (${sandboxProject.projectInstanceId}, 'customer-a')`;
		const changes = await billingChanges();
		const input = {
			action: "entities.write",
			parameters: ["customer-a"],
			body: { externalId: "team-a", kind: "team", metadata: { tier: "gold" } },
		};
		const preview = await changes.prepare(sandboxContext, input);
		expect(changes.canExecuteDirectly?.(preview)).toBe(true);
		const applied = await changes.apply(sandboxContext, preview, "mcp:direct-entity-1", {
			direct: true,
		});
		expect(applied).toMatchObject({
			status: 201,
			body: {
				success: true,
				data: { externalId: "team-a", kind: "team", metadata: { tier: "gold" } },
			},
		});
		expect(
			await context.sql<
				Array<{ external_id: string; kind: string }>
			>`SELECT external_id, kind FROM entities WHERE project_id = ${sandboxProject.projectInstanceId}`,
		).toEqual([{ external_id: "team-a", kind: "team" }]);
		expect(await changes.recover(sandboxContext, "mcp:direct-entity-1")).toEqual(applied);
		expect(
			await context.sql`SELECT response FROM billing_administration_receipts WHERE operation_key = 'mcp:direct-entity-1'`,
		).toHaveLength(1);
		expect(
			await changes.apply(sandboxContext, preview, "mcp:direct-entity-1", { direct: true }),
		).toEqual(applied);
		expect(
			await context.sql`SELECT id FROM entities WHERE project_id = ${sandboxProject.projectInstanceId}`,
		).toHaveLength(1);

		const existingPreview = await changes.prepare(sandboxContext, {
			...input,
			body: { externalId: "team-a", kind: "team-updated" },
		});
		expect(changes.canExecuteDirectly?.(existingPreview)).toBe(false);
		expect(
			await changes.apply(sandboxContext, existingPreview, "mcp:entity-existing", { direct: true }),
		).toMatchObject({
			status: 409,
			body: { success: false, error: { code: "PERSISTENCE_CONFLICT" } },
		});
		expect(
			await context.sql<
				Array<{ kind: string }>
			>`SELECT kind FROM entities WHERE project_id = ${sandboxProject.projectInstanceId}`,
		).toEqual([{ kind: "team" }]);

		const upserted = await context.repository.controlsEnterprise.createEntity(sandboxProject, {
			billingAccountId: "customer-a",
			externalId: "team-a",
			kind: "team-console",
			metadata: { console: true },
		});
		expect(upserted).toMatchObject({ externalId: "team-a", kind: "team-console" });
		await expect(
			context.repository.controlsEnterprise.insertNewEntity(sandboxProject, {
				billingAccountId: "customer-a",
				externalId: "team-a",
				kind: "team-duplicate",
			}),
		).rejects.toMatchObject({ code: "PERSISTENCE_CONFLICT", status: 409 });

		const stale = await changes.prepare(sandboxContext, {
			...input,
			body: { externalId: "team-b", kind: "team" },
		});
		await context.repository.controlsEnterprise.createEntity(sandboxProject, {
			billingAccountId: "customer-a",
			externalId: "team-c",
			kind: "team",
		});
		expect(
			await changes.apply(sandboxContext, stale, "mcp:entity-stale", { direct: true }),
		).toMatchObject({
			status: 409,
			body: { success: false, error: { code: "BILLING_CHANGE_STALE" } },
		});
		expect(
			await context.sql`SELECT id FROM entities WHERE project_id = ${sandboxProject.projectInstanceId} AND external_id = 'team-b'`,
		).toHaveLength(0);

		const raced = await Promise.allSettled([
			context.repository.controlsEnterprise.insertNewEntity(sandboxProject, {
				billingAccountId: "customer-a",
				externalId: "team-race",
				kind: "team",
			}),
			context.repository.controlsEnterprise.insertNewEntity(sandboxProject, {
				billingAccountId: "customer-a",
				externalId: "team-race",
				kind: "team",
			}),
		]);
		expect(raced.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		const rejected = raced.find((result) => result.status === "rejected");
		expect(rejected).toMatchObject({
			status: "rejected",
			reason: { code: "PERSISTENCE_CONFLICT", status: 409 },
		});
		expect(
			await context.sql`SELECT id FROM entities WHERE project_id = ${sandboxProject.projectInstanceId} AND external_id = 'team-race'`,
		).toHaveLength(1);
	});

	it("rejects racing direct entity applies without overwriting the winner", async () => {
		await context.sql`INSERT INTO customers (project_id, billing_account_id) VALUES (${sandboxProject.projectInstanceId}, 'customer-a')`;
		const changes = await billingChanges();
		const preview = (kind: string) =>
			changes.prepare(sandboxContext, {
				action: "entities.write",
				parameters: ["customer-a"],
				body: { externalId: "team-race-port", kind },
			});
		const [first, second] = await Promise.all([preview("team-a"), preview("team-b")]);
		expect(changes.canExecuteDirectly?.(first)).toBe(true);
		expect(changes.canExecuteDirectly?.(second)).toBe(true);
		const [left, right] = await Promise.all([
			changes.apply(sandboxContext, first, "mcp:entity-race-a", { direct: true }),
			changes.apply(sandboxContext, second, "mcp:entity-race-b", { direct: true }),
		]);
		expect([left.status, right.status].sort()).toEqual([201, 409]);
		const winner = left.status === 201 ? left : right;
		const winnerData = winner.body as {
			success: true;
			data: { externalId: string; kind: string };
		};
		expect(winnerData.data).toMatchObject({
			externalId: "team-race-port",
			kind: left.status === 201 ? "team-a" : "team-b",
		});
		const rows = await context.sql<
			Array<{ kind: string; count: number }>
		>`SELECT kind, count(*)::int AS count FROM entities WHERE project_id = ${sandboxProject.projectInstanceId} AND external_id = 'team-race-port' GROUP BY kind`;
		expect(rows).toEqual([{ kind: winnerData.data.kind, count: 1 }]);
	});
});
