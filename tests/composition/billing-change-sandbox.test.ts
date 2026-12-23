import { describe, expect, it } from "bun:test";
import { sha256Hex, stableJson } from "../../src/billing/decimal";
import { PersistenceConflictError } from "../../src/billing/errors";
import { parseAuthoredIntent } from "../../src/catalog/control-plane";
import type { AuthoredCatalogIntent } from "../../src/catalog/types";
import {
	canExecuteCatalogPublishDirectly,
	canExecuteDirectly,
	canExecuteEntityWriteDirectly,
} from "../../src/composition/billing-change-sandbox";
import { createBillingChangesPort } from "../../src/composition/billing-changes";
import type { BillingRepository } from "../../src/db/repository";
import type { BillingChangePreview } from "../../src/platform/application/billing-changes";
import type {
	MerchantBillingCommand,
	MerchantBillingPort,
} from "../../src/platform/application/billing-port";

const token = "a".repeat(64);
const creditsFeature = {
	key: "credits",
	name: "Credits",
	kind: "metered" as const,
	meterKind: "consumable" as const,
	unit: "credit",
	creditScale: 0,
	filterDimensions: [] as string[],
};
const seatsFeature = {
	key: "seats",
	name: "Seats",
	kind: "metered" as const,
	meterKind: "non_consumable" as const,
	unit: "seat",
	creditScale: 0,
	filterDimensions: [] as string[],
};
const allocation = {
	itemKind: "allocation" as const,
	featureKey: "credits",
	quantity: "100",
	reset: { interval: "month" as const, intervalCount: 1 },
};
const baselinePlan = {
	key: "base",
	name: "Base",
	version: 1,
	items: [allocation],
};
const baseline: AuthoredCatalogIntent = {
	features: [creditsFeature],
	plans: [baselinePlan],
	topups: [],
	rateCards: [],
};
const newPlan = {
	key: "free",
	name: "Free",
	version: 1,
	items: [allocation],
};
const price = {
	key: "pro_price",
	currency: "USD",
	unitAmountMinor: 1000,
	billingUnits: "1",
	billingInterval: "month" as const,
	minimumQuantity: 1,
	maximumQuantity: 1,
	taxBehavior: "exclusive" as const,
	providerBindings: [
		{ productKey: "premium_monthly", provider: "stripe" as const, channel: "web" as const },
	],
};
const stripeTopup = {
	key: "credits_10",
	featureKey: "credits",
	quantity: "10",
	providerBindings: [
		{ productKey: "echo_credits_10", provider: "stripe" as const, channel: "web" as const },
	],
};

function catalogData(catalog: AuthoredCatalogIntent | null, revision: number | null) {
	const canonical = catalog === null ? null : parseAuthoredIntent(catalog).canonical;
	return {
		revisionId: revision === null ? null : String(revision),
		revision,
		intentHash: canonical === null ? null : sha256Hex(stableJson(canonical)),
		publishedAt: canonical === null ? null : "2026-12-23T00:00:00.000Z",
		catalog: canonical,
	};
}

function targetFor(
	catalog: AuthoredCatalogIntent | null,
	extra: Array<{ key: string; active: boolean }> = [],
) {
	const canonical = catalog === null ? null : parseAuthoredIntent(catalog).canonical;
	return [
		{
			features: [
				...(canonical?.features ?? []).map((feature) => ({ key: feature.key, active: true })),
				...extra,
			],
			plans: (canonical?.plans ?? []).map((plan) => ({ key: plan.key, active: true })),
		},
	];
}

function catalogSnapshot(
	catalog: AuthoredCatalogIntent | null,
	options: { revision?: number | null; target?: unknown[] } = {},
) {
	const revision = catalog === null ? null : (options.revision ?? 1);
	return {
		configuration: { success: true, data: catalogData(catalog, revision) },
		target: options.target ?? targetFor(catalog),
	};
}

function catalogPreview(
	catalog: AuthoredCatalogIntent,
	options: {
		current?: AuthoredCatalogIntent | null;
		revision?: number | null;
		target?: unknown[];
		previewToken?: string;
		expectedRevision?: number | null;
		before?: unknown;
		parameters?: string[];
	} = {},
): BillingChangePreview {
	const current = options.current === undefined ? baseline : options.current;
	const revision = current === null ? null : (options.revision ?? 1);
	return {
		input: {
			action: "catalog.publish",
			parameters: options.parameters ?? [],
			body: {
				expectedRevision: options.expectedRevision ?? revision,
				catalog,
			},
		},
		before:
			options.before ??
			catalogSnapshot(current, { revision, ...(options.target ? { target: options.target } : {}) }),
		after: { revision },
		fingerprint: "fingerprint",
		previewToken: options.previewToken ?? token,
	};
}

function entityPreview(
	entities: Array<{
		id: string;
		externalId: string;
		kind: string;
		metadata: Record<string, unknown>;
		createdAt: string;
		updatedAt: string;
	}>,
	body: unknown = { externalId: "team-a", kind: "team" },
	parameters: string[] = ["customer-a"],
): BillingChangePreview {
	return {
		input: { action: "entities.write", parameters, body },
		before: { success: true, data: entities },
		after: body,
		fingerprint: "fingerprint",
	};
}

describe("sandbox direct eligibility helpers", () => {
	it("accepts only additive unpriced unbound catalog changes", () => {
		expect(
			canExecuteCatalogPublishDirectly(
				catalogPreview({ ...baseline, features: [...baseline.features, seatsFeature] }),
			),
		).toBe(true);
		expect(
			canExecuteCatalogPublishDirectly(
				catalogPreview({ ...baseline, plans: [...baseline.plans, newPlan] }),
			),
		).toBe(true);
		expect(
			canExecuteCatalogPublishDirectly(
				catalogPreview(baseline, { current: null, expectedRevision: null }),
			),
		).toBe(true);
		expect(
			canExecuteDirectly(catalogPreview({ ...baseline, plans: [...baseline.plans, newPlan] })),
		).toBe(true);
	});

	it("rejects no-op, changed, removed and prohibited catalog changes", () => {
		const unsafe: Array<[string, BillingChangePreview]> = [
			["no-op", catalogPreview(baseline)],
			[
				"changed feature",
				catalogPreview({
					...baseline,
					features: [{ ...creditsFeature, name: "Renamed" }],
				}),
			],
			[
				"changed plan",
				catalogPreview({
					...baseline,
					plans: [
						{
							...baselinePlan,
							items: [{ ...allocation, quantity: "200" }],
						},
					],
				}),
			],
			["removed plan", catalogPreview({ ...baseline, plans: [] })],
			[
				"priced new plan",
				catalogPreview({
					...baseline,
					plans: [...baseline.plans, { ...newPlan, basePrice: price }],
				}),
			],
			[
				"provider-bound new plan",
				catalogPreview({
					...baseline,
					plans: [
						...baseline.plans,
						{
							...newPlan,
							providerPriced: {
								billingInterval: "month",
								providerBindings: [
									{ productKey: "premium_monthly", provider: "apple", channel: "ios" },
								],
							},
						},
					],
				}),
			],
			[
				"licensed new plan",
				catalogPreview({
					...baseline,
					features: [...baseline.features, seatsFeature],
					plans: [
						...baseline.plans,
						{
							...newPlan,
							items: [
								{
									itemKind: "licensed_quantity",
									featureKey: "seats",
									quantity: "5",
									price,
								},
							],
						},
					],
				}),
			],
			[
				"overage new plan",
				catalogPreview({
					...baseline,
					plans: [
						...baseline.plans,
						{
							...newPlan,
							items: [
								{
									itemKind: "meter_limit",
									featureKey: "credits",
									quantity: "100",
									reset: { interval: "month", intervalCount: 1 },
									overage: { policy: "allowed", price },
								},
							],
						},
					],
				}),
			],
			[
				"top-up change",
				catalogPreview({
					...baseline,
					topups: [stripeTopup],
				}),
			],
			[
				"rate-card change",
				catalogPreview({
					...baseline,
					features: [
						...baseline.features,
						{
							key: "wallet",
							name: "Wallet",
							kind: "metered",
							meterKind: "consumable",
							unit: "credit",
							creditScale: 0,
							filterDimensions: [],
						},
					],
					rateCards: [{ meterFeatureKey: "credits", walletFeatureKey: "wallet", ratePerUnit: "1" }],
				}),
			],
			[
				"default-plan change",
				catalogPreview({
					...baseline,
					plans: [...baseline.plans, newPlan],
					defaultPlan: { planKey: "free" },
				}),
			],
			[
				"customer-specific new plan",
				catalogPreview({
					...baseline,
					plans: [
						...baseline.plans,
						{
							...newPlan,
							visibility: "customer_specific",
							customerBillingAccountId: "customer-a",
						},
					],
				}),
			],
			[
				"reactivation",
				catalogPreview(
					{ ...baseline, features: [...baseline.features, seatsFeature] },
					{
						target: targetFor(baseline, [{ key: "seats", active: false }]),
					},
				),
			],
			[
				"reused inactive plan key",
				catalogPreview(
					{ ...baseline, plans: [...baseline.plans, newPlan] },
					{
						target: [
							{
								features: [creditsFeature].map((feature) => ({
									key: feature.key,
									active: true,
								})),
								plans: [
									...baseline.plans.map((plan) => ({ key: plan.key, active: true })),
									{ key: "free", active: false },
								],
							},
						],
					},
				),
			],
			[
				"unknown plan item kind",
				catalogPreview({
					...baseline,
					plans: [
						...baseline.plans,
						{
							...newPlan,
							items: [{ itemKind: "mystery", featureKey: "credits" }],
						},
					],
				} as unknown as AuthoredCatalogIntent),
			],
		];
		for (const [name, preview] of unsafe)
			expect([name, canExecuteCatalogPublishDirectly(preview)]).toEqual([name, false]);
	});

	it("fails closed on malformed snapshots, inputs and tokens", () => {
		const valid = catalogPreview({ ...baseline, plans: [...baseline.plans, newPlan] });
		const malformed: Array<[string, BillingChangePreview]> = [
			["missing token", { ...valid, previewToken: undefined }],
			["bad token", { ...valid, previewToken: "preview" }],
			["parameters", { ...valid, input: { ...valid.input, parameters: ["extra"] } }],
			[
				"extra body field",
				{
					...valid,
					input: {
						...valid.input,
						body: { ...(valid.input.body as Record<string, unknown>), direct: true },
					},
				},
			],
			[
				"wrong revision",
				catalogPreview(
					{ ...baseline, plans: [...baseline.plans, newPlan] },
					{
						expectedRevision: 7,
					},
				),
			],
			["missing snapshot", { ...valid, before: null }],
			["malformed snapshot", { ...valid, before: { success: true } }],
			[
				"catalog snapshot without authoritative target",
				{
					...valid,
					before: catalogSnapshot(baseline).configuration,
				},
			],
			[
				"incomplete catalog target",
				catalogPreview(
					{ ...baseline, plans: [...baseline.plans, newPlan] },
					{
						target: [
							{
								features: [],
								plans: baseline.plans.map((plan) => ({ key: plan.key, active: true })),
							},
						],
					},
				),
			],
			[
				"malformed canonical catalog",
				catalogPreview(baseline, {
					before: {
						configuration: {
							success: true,
							data: {
								revision: 1,
								catalog: { features: [] },
							},
						},
						target: [{ features: [], plans: [] }],
					},
				}),
			],
		];
		for (const [name, preview] of malformed)
			expect([name, canExecuteCatalogPublishDirectly(preview)]).toEqual([name, false]);
		expect(
			canExecuteDirectly({ ...valid, input: { ...valid.input, action: "topups.reset" } }),
		).toBe(false);
	});

	it("accepts only creating a new entity from the reviewed snapshot", () => {
		expect(canExecuteEntityWriteDirectly(entityPreview([]))).toBe(true);
		expect(canExecuteDirectly(entityPreview([]))).toBe(true);
		const existing = [
			{
				id: "1",
				externalId: "team-a",
				kind: "team",
				metadata: {},
				createdAt: "2026-12-23T00:00:00.000Z",
				updatedAt: "2026-12-23T00:00:00.000Z",
			},
		];
		expect(canExecuteEntityWriteDirectly(entityPreview(existing))).toBe(false);
		expect(canExecuteEntityWriteDirectly(entityPreview([], undefined, []))).toBe(false);
		expect(canExecuteEntityWriteDirectly(entityPreview([], { externalId: "team-b" }))).toBe(false);
		expect(
			canExecuteEntityWriteDirectly(
				entityPreview([], { externalId: "team-a", kind: "team", actor: "caller" }),
			),
		).toBe(false);
		expect(canExecuteEntityWriteDirectly({ ...entityPreview([]), before: { success: true } })).toBe(
			false,
		);
	});

	it("rejects caller-asserted authority, environment and direct fields", () => {
		const valid = catalogPreview({ ...baseline, plans: [...baseline.plans, newPlan] });
		const body = valid.input.body as Record<string, unknown>;
		for (const extra of [
			{ environment: "sandbox" },
			{ actor: "caller" },
			{ direct: true },
			{ production: false },
		]) {
			expect(
				canExecuteCatalogPublishDirectly({
					...valid,
					input: { ...valid.input, body: { ...body, ...extra } },
				}),
			).toBe(false);
			expect(
				canExecuteEntityWriteDirectly(
					entityPreview([], { externalId: "team-a", kind: "team", ...extra }),
				),
			).toBe(false);
		}
	});
});

describe("direct billing changes port path", () => {
	it("executes additive catalog publication, retains its receipt and rejects stale apply", async () => {
		let current: AuthoredCatalogIntent | null = baseline;
		let revision: number | null = 1;
		let extraTarget: Array<{ key: string; active: boolean }> = [];
		const published: MerchantBillingCommand[] = [];
		const receipts = new Map<string, { status: number; body: unknown }>();
		const previewCalls: MerchantBillingCommand[] = [];
		const port: MerchantBillingPort = {
			dispatch: async (command) => {
				if (command.operation === "catalog") {
					return { status: 200, body: { success: true, data: catalogData(current, revision) } };
				}
				if (command.operation === "catalog.preview") {
					previewCalls.push(command);
					return {
						status: 200,
						body: {
							success: true,
							data: {
								previewToken: token,
								intentHash: "hash",
								baseRevision: revision,
								nextRevision: (revision ?? 0) + 1,
								expiresAt: "2026-12-23T01:00:00.000Z",
								impact: {},
								providerCompatibility: [],
								advisories: [],
								scopeImpact: [],
							},
						},
					};
				}
				if (command.operation === "catalog.publish") {
					published.push(command);
					const body = command.body as {
						catalog: AuthoredCatalogIntent;
						previewToken: string;
					};
					current = body.catalog;
					revision = (revision ?? 0) + 1;
					return {
						status: 200,
						body: {
							success: true,
							data: { revisionId: String(revision), revision, duplicate: false },
						},
					};
				}
				throw new Error(`Unexpected operation ${command.operation}`);
			},
		};
		const repository = {
			administrationTarget: async (_projectId: string, action: string) =>
				action === "catalog.publish" ? targetFor(current, extraTarget) : null,
			previewAdministration: async (work: (repository: BillingRepository) => Promise<unknown>) =>
				work(repository),
			withAdministrationReceipt: async (
				_project: string,
				key: string,
				_hash: string,
				work: (repository: BillingRepository) => Promise<{ status: number; body: unknown }>,
			) => {
				const stored = receipts.get(key);
				if (stored) return stored;
				const result = await work(repository);
				if (result.status < 400) receipts.set(key, result);
				return result;
			},
			administrationReceipt: async (_project: string, key: string) => receipts.get(key) ?? null,
		} as unknown as BillingRepository;
		const changes = createBillingChangesPort(repository, () => port);
		const context = {
			projectInstanceId: "00000000-0000-4000-8000-000000000001",
			actor: "agent",
			environment: "sandbox" as const,
		};
		const proposed = { ...baseline, plans: [...baseline.plans, newPlan] };
		const preview = await changes.prepare(context, {
			action: "catalog.publish",
			parameters: [],
			body: { expectedRevision: 1, catalog: proposed },
		});
		expect(previewCalls).toHaveLength(1);
		expect(changes.canExecuteDirectly?.(preview)).toBe(true);
		const applied = await changes.apply(context, preview, "mcp:direct-catalog", { direct: true });
		expect(applied).toEqual({
			status: 200,
			body: { success: true, data: { revisionId: "2", revision: 2, duplicate: false } },
		});
		expect(published).toHaveLength(1);
		expect(published[0]?.body).toEqual({
			catalog: proposed,
			expectedRevision: 1,
			previewToken: token,
		});
		expect(await changes.recover(context, "mcp:direct-catalog")).toEqual(applied);
		expect(await changes.apply(context, preview, "mcp:direct-catalog", { direct: true })).toEqual(
			applied,
		);
		expect(published).toHaveLength(1);

		const next = { ...proposed, features: [...proposed.features, seatsFeature] };
		const stalePreview = await changes.prepare(context, {
			action: "catalog.publish",
			parameters: [],
			body: { expectedRevision: 2, catalog: next },
		});
		extraTarget = [{ key: "unrelated", active: false }];
		expect(
			await changes.apply(context, stalePreview, "mcp:stale-catalog", { direct: true }),
		).toEqual({
			status: 409,
			body: {
				success: false,
				error: {
					code: "BILLING_CHANGE_STALE",
					message: "The reviewed state changed. Prepare a new proposal.",
				},
			},
		});
		expect(published).toHaveLength(1);
	});

	it("rejects direct execution outside sandbox, from other actions and for unsafe previews", async () => {
		const receiptCalls: string[] = [];
		const repository = {
			withAdministrationReceipt: async (
				_project: string,
				key: string,
				_hash: string,
				work: (repository: BillingRepository) => Promise<{ status: number; body: unknown }>,
			) => {
				receiptCalls.push(key);
				return await work(repository);
			},
		} as unknown as BillingRepository;
		const changes = createBillingChangesPort(repository, () => ({
			dispatch: async () => {
				throw new Error("dispatch must not run");
			},
		}));
		const preview = catalogPreview({ ...baseline, plans: [...baseline.plans, newPlan] });
		const sandbox = {
			projectInstanceId: "00000000-0000-4000-8000-000000000001",
			actor: "agent",
			environment: "sandbox" as const,
		};
		for (const context of [
			{ ...sandbox, environment: "production" as const },
			{ ...sandbox, environment: undefined },
		]) {
			expect(await changes.apply(context, preview, "mcp:denied", { direct: true })).toMatchObject({
				status: 409,
				body: { success: false, error: { code: "PERSISTENCE_CONFLICT" } },
			});
		}
		expect(
			await changes.apply(
				sandbox,
				{
					input: { action: "topups.reset", parameters: ["customer-a", "7"], body: {} },
					before: { success: true, data: {} },
					after: {},
					fingerprint: "x",
				},
				"mcp:other",
				{ direct: true },
			),
		).toMatchObject({ status: 409 });
		const unsafePreview = catalogPreview({
			...baseline,
			plans: [{ ...baselinePlan, name: "Hall" }],
		});
		expect(
			await changes.apply(sandbox, unsafePreview, "mcp:unsafe", { direct: true }),
		).toMatchObject({
			status: 409,
		});
		expect(receiptCalls).toEqual([]);
	});

	it("inserts a new entity directly without the console upsert and retains stale/duplicate results", async () => {
		const entities: Array<{
			id: string;
			externalId: string;
			kind: string;
			metadata: Record<string, unknown>;
			createdAt: string;
			updatedAt: string;
		}> = [];
		const inserted: Array<{
			billingAccountId: string;
			externalId: string;
			kind: string;
			metadata?: Record<string, unknown>;
		}> = [];
		const dispatched: MerchantBillingCommand[] = [];
		let insertError: Error | null = null;
		const receipts = new Map<string, { status: number; body: unknown }>();
		const port: MerchantBillingPort = {
			dispatch: async (command) => {
				if (command.operation === "entities") {
					return {
						status: 200,
						body: { success: true, data: entities.map((entity) => ({ ...entity })) },
					};
				}
				if (
					command.operation === "entities.write" &&
					command.idempotencyKey?.startsWith("mcp-preview:")
				) {
					return {
						status: 200,
						body: { success: true, data: { id: "preview", ...(command.body as object) } },
					};
				}
				dispatched.push(command);
				return { status: 201, body: { success: true, data: {} } };
			},
		};
		const repository = {
			administrationTarget: async () => null,
			previewAdministration: async (work: (repository: BillingRepository) => Promise<unknown>) =>
				work(repository),
			withAdministrationReceipt: async (
				_project: string,
				key: string,
				_hash: string,
				work: (repository: BillingRepository) => Promise<{ status: number; body: unknown }>,
			) => {
				const stored = receipts.get(key);
				if (stored) return stored;
				const result = await work(repository);
				if (result.status < 400) receipts.set(key, result);
				return result;
			},
			administrationReceipt: async (_project: string, key: string) => receipts.get(key) ?? null,
			controlsEnterprise: {
				insertNewEntity: async (
					_project: { projectInstanceId: string },
					input: {
						billingAccountId: string;
						externalId: string;
						kind: string;
						metadata?: Record<string, unknown>;
					},
				) => {
					if (insertError !== null) throw insertError;
					if (entities.some((entity) => entity.externalId === input.externalId))
						throw new PersistenceConflictError("Entity already exists");
					const entity = {
						id: String(entities.length + 1),
						externalId: input.externalId,
						kind: input.kind,
						metadata: input.metadata ?? {},
						createdAt: "2026-12-23T00:00:00.000Z",
						updatedAt: "2026-12-23T00:00:00.000Z",
					};
					entities.push(entity);
					inserted.push(input);
					return entity;
				},
			},
		} as unknown as BillingRepository;
		const changes = createBillingChangesPort(repository, () => port);
		const context = {
			projectInstanceId: "00000000-0000-4000-8000-000000000001",
			actor: "agent",
			environment: "sandbox" as const,
		};
		const input = {
			action: "entities.write",
			parameters: ["customer-a"],
			body: { externalId: "team-a", kind: "team", metadata: { tier: "gold" } },
		};
		const preview = await changes.prepare(context, input);
		expect(changes.canExecuteDirectly?.(preview)).toBe(true);
		expect(await changes.apply(context, preview, "mcp:direct-entity", { direct: true })).toEqual({
			status: 201,
			body: {
				success: true,
				data: {
					id: "1",
					externalId: "team-a",
					kind: "team",
					metadata: { tier: "gold" },
					createdAt: "2026-12-23T00:00:00.000Z",
					updatedAt: "2026-12-23T00:00:00.000Z",
				},
			},
		});
		expect(inserted).toEqual([
			{
				billingAccountId: "customer-a",
				externalId: "team-a",
				kind: "team",
				metadata: { tier: "gold" },
			},
		]);
		expect(dispatched).toEqual([]);
		expect(await changes.recover(context, "mcp:direct-entity")).toMatchObject({ status: 201 });
		expect(
			await changes.apply(context, preview, "mcp:direct-entity", { direct: true }),
		).toMatchObject({ status: 201 });
		expect(inserted).toHaveLength(1);

		const stale = await changes.prepare(context, {
			...input,
			body: { externalId: "team-b", kind: "team" },
		});
		entities.push({
			id: "99",
			externalId: "other",
			kind: "team",
			metadata: {},
			createdAt: "2026-12-23T00:00:00.000Z",
			updatedAt: "2026-12-23T00:00:00.000Z",
		});
		expect(await changes.apply(context, stale, "mcp:stale-entity", { direct: true })).toMatchObject(
			{
				status: 409,
			},
		);
		entities.pop();

		const raced = await changes.prepare(context, {
			...input,
			body: { externalId: "team-race", kind: "team" },
		});
		insertError = new PersistenceConflictError("Entity already exists");
		expect(await changes.apply(context, raced, "mcp:raced-entity", { direct: true })).toMatchObject(
			{
				status: 409,
				body: { success: false, error: { code: "PERSISTENCE_CONFLICT" } },
			},
		);
		insertError = null;
		expect(inserted).toHaveLength(1);

		const normal = await changes.prepare(context, {
			...input,
			body: { externalId: "team-normal", kind: "team" },
		});
		expect(await changes.apply(context, normal, "mcp:normal-entity")).toMatchObject({
			status: 201,
		});
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]?.operation).toBe("entities.write");
	});
});
