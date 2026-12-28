import { z } from "zod";
import { previewSchema } from "../app/catalog-routes";
import { entityBody } from "../app/controls-routes";
import { stableJson } from "../billing/decimal";
import { checkNewCatalogIntent, decodeStoredIntent } from "../catalog/control-plane";
import type { CanonicalCatalog, CanonicalPlan } from "../catalog/types";
import type { BillingChangePreview } from "../platform/application/billing-changes";

const catalogTokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
const accountParameterSchema = z.tuple([z.string().trim().min(1).max(200)]);

const catalogKeyStateSchema = z
	.object({
		key: z.string(),
		active: z.boolean(),
	})
	.strict();
const catalogTargetSchema = z
	.object({
		features: z.array(catalogKeyStateSchema),
		plans: z.array(catalogKeyStateSchema),
	})
	.strict();
type CatalogTarget = z.infer<typeof catalogTargetSchema>;

const publishedCatalogDataSchema = z
	.object({
		revisionId: z.string().nullable().optional(),
		revision: z.number().int().nullable(),
		intentHash: z.string().nullable().optional(),
		publishedAt: z.string().nullable().optional(),
		catalog: z.unknown().nullable(),
	})
	.strict();

const catalogConfigurationSchema = z
	.object({
		success: z.literal(true),
		data: publishedCatalogDataSchema,
	})
	.strict();

const catalogSnapshotSchema = z
	.object({
		configuration: catalogConfigurationSchema,
		target: z.array(catalogTargetSchema).length(1),
	})
	.strict();

const entityRecordSchema = z
	.object({
		id: z.string(),
		externalId: z.string(),
		version: z.number().int().positive().optional(),
		archivedAt: z.null().optional(),
		kind: z.string(),
		metadata: z.record(z.string(), z.unknown()),
		createdAt: z.string(),
		updatedAt: z.string(),
	})
	.strict();

const entityListSnapshotSchema = z
	.object({
		success: z.literal(true),
		data: z.array(entityRecordSchema),
	})
	.strict();

export const directExecutableActions = ["catalog.publish", "entities.write"] as const;

export function isDirectExecutableAction(
	action: string,
): action is (typeof directExecutableActions)[number] {
	return directExecutableActions.some((candidate) => candidate === action);
}

/**
 * Direct execution is limited to additive sandbox catalog publication and creating an entity that
 * did not exist in the reviewed snapshot. The server derives this from the stored snapshot and
 * validated input, never from a caller-supplied eligibility flag.
 */
export function canExecuteDirectly(preview: BillingChangePreview): boolean {
	if (!preview || typeof preview !== "object" || !preview.input) return false;
	if (preview.input.action === "catalog.publish") return canExecuteCatalogPublishDirectly(preview);
	if (preview.input.action === "entities.write") return canExecuteEntityWriteDirectly(preview);
	return false;
}

export function canExecuteCatalogPublishDirectly(preview: BillingChangePreview): boolean {
	try {
		if (preview.input.action !== "catalog.publish") return false;
		if (!Array.isArray(preview.input.parameters) || preview.input.parameters.length !== 0)
			return false;
		if (!catalogTokenSchema.safeParse(preview.previewToken).success) return false;
		const body = previewSchema.safeParse(preview.input.body);
		if (!body.success) return false;
		const snapshot = parseCatalogSnapshot(preview.before);
		if (snapshot === null) return false;
		if (snapshot.revision !== body.data.expectedRevision) return false;
		const current = currentCatalog(snapshot);
		if (current === null && snapshot.catalog !== null) return false;
		if (snapshot.revision === null && snapshot.catalog !== null) return false;
		if (snapshot.revision !== null && snapshot.catalog === null) return false;
		const proposed = checkNewCatalogIntent(body.data.catalog).canonical;
		return safeCatalogAddition(current, proposed, snapshot.target);
	} catch {
		return false;
	}
}

export function canExecuteEntityWriteDirectly(preview: BillingChangePreview): boolean {
	try {
		if (preview.input.action !== "entities.write") return false;
		if (!accountParameterSchema.safeParse(preview.input.parameters).success) return false;
		const body = entityBody.safeParse(preview.input.body);
		if (!body.success) return false;
		const snapshot = entityListSnapshotSchema.safeParse(preview.before);
		if (!snapshot.success) return false;
		return !snapshot.data.data.some((entity) => entity.externalId === body.data.externalId);
	} catch {
		return false;
	}
}

interface ParsedCatalogSnapshot {
	revision: number | null;
	catalog: unknown;
	target: CatalogTarget;
}

function parseCatalogSnapshot(before: unknown): ParsedCatalogSnapshot | null {
	const parsed = catalogSnapshotSchema.safeParse(before);
	if (!parsed.success) return null;
	const [target] = parsed.data.target;
	if (target === undefined) return null;
	const { data } = parsed.data.configuration;
	return { revision: data.revision, catalog: data.catalog, target };
}

function currentCatalog(snapshot: ParsedCatalogSnapshot): CanonicalCatalog | null {
	return snapshot.catalog === null ? null : decodeStoredIntent(snapshot.catalog);
}

function safeCatalogAddition(
	current: CanonicalCatalog | null,
	proposed: CanonicalCatalog,
	target: CatalogTarget,
): boolean {
	const currentFeatures = current?.features ?? [];
	const currentPlans = current?.plans ?? [];
	if (!sameJson(current?.rateCards ?? [], proposed.rateCards)) return false;
	if (!sameJson(current?.topups ?? [], proposed.topups)) return false;
	if (!sameJson(current?.gifts ?? [], proposed.gifts ?? [])) return false;
	if (!sameJson(current?.retiredFeatureKeys ?? [], proposed.retiredFeatureKeys)) return false;
	if (!sameJson(current?.retiredPlanKeys ?? [], proposed.retiredPlanKeys)) return false;
	if (!sameJson(current?.retiredTopupKeys ?? [], proposed.retiredTopupKeys)) return false;
	if (!sameJson(current?.retiredGiftKeys ?? [], proposed.retiredGiftKeys ?? [])) return false;
	if (!sameJson(current?.defaultPlan ?? null, proposed.defaultPlan ?? null)) return false;

	const currentFeatureMap = new Map(
		currentFeatures.map((feature) => [feature.key, stableJson(feature)]),
	);
	const currentPlanMap = new Map(currentPlans.map((plan) => [plan.key, stableJson(plan)]));
	const proposedFeatureMap = new Map(
		proposed.features.map((feature) => [feature.key, stableJson(feature)]),
	);
	const proposedPlanMap = new Map(proposed.plans.map((plan) => [plan.key, stableJson(plan)]));
	for (const [key, value] of currentFeatureMap) {
		if (proposedFeatureMap.get(key) !== value) return false;
	}
	for (const [key, value] of currentPlanMap) {
		if (proposedPlanMap.get(key) !== value) return false;
	}
	const newFeatures = proposed.features.filter((feature) => !currentFeatureMap.has(feature.key));
	const newPlans = proposed.plans.filter((plan) => !currentPlanMap.has(plan.key));
	if (newFeatures.length === 0 && newPlans.length === 0) return false;
	if (!newPlans.every(newPlanIsUnboundAndUnpriced)) return false;

	const featureStates = keyStates(target.features);
	const planStates = keyStates(target.plans);
	if (featureStates === null || planStates === null) return false;
	for (const feature of proposed.features) {
		const state = featureStates.get(feature.key);
		if (currentFeatureMap.has(feature.key)) {
			if (state?.active !== true) return false;
		} else if (state !== undefined) return false;
	}
	for (const plan of proposed.plans) {
		const state = planStates.get(plan.key);
		if (currentPlanMap.has(plan.key)) {
			if (state?.active !== true) return false;
		} else if (state !== undefined) return false;
	}
	return true;
}

function newPlanIsUnboundAndUnpriced(plan: CanonicalPlan): boolean {
	if (plan.visibility !== "public" || plan.customerBillingAccountId !== null) return false;
	if (plan.basePrice !== null || plan.providerPriced !== null) return false;
	for (const item of plan.items) {
		switch (item.itemKind) {
			case "access":
			case "allocation":
			case "unlimited_usage":
				break;
			case "meter_limit":
				if (item.overage.policy !== "blocked") return false;
				break;
			case "licensed_quantity":
				return false;
			default:
				return false;
		}
	}
	return true;
}

function keyStates(
	entries: readonly { key: string; active: boolean }[],
): Map<string, { key: string; active: boolean }> | null {
	const states = new Map<string, { key: string; active: boolean }>();
	for (const entry of entries) {
		if (states.has(entry.key)) return null;
		states.set(entry.key, entry);
	}
	return states;
}

function sameJson(left: unknown, right: unknown): boolean {
	return stableJson(left) === stableJson(right);
}
