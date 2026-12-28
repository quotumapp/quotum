import { sql as drizzleSql } from "drizzle-orm";
import {
	canonicalDecimal,
	decimalToUnits,
	positiveDecimal,
	sha256Hex,
	stableJson,
} from "../billing/decimal";
import { validateDefinitions, validateRules } from "../billing/dimensions";
import { BillingError, InvalidRequestError, PersistenceConflictError } from "../billing/errors";
import { validateBook } from "../billing/price-books";
import { type BillingProvider, isBillingProvider } from "../billing/types";
import { RepositoryModule } from "../db/repository/base";
import { heldBasePlanSql } from "../db/repository/base-plan-sources";
import { controlWindowKey } from "../db/repository/controls-enterprise";
import {
	type DefaultPlanTarget,
	readDefaultPlanTarget,
	sameDefaultPlanTarget,
} from "../db/repository/default-plan-grants";
import { executeOne, executeRows, jsonb } from "../db/repository/query";
import type { QueryExecutor, TransactionalQueryExecutor } from "../db/repository/types";
import type { ProjectInstanceContext } from "../projects/context";
import {
	type ProviderCapabilityLookup,
	providerCapabilityCatalog,
} from "../providers/capabilities";
import { type CadenceUnit, describeCadence, isCadenceUnit, sameCadence } from "../shared/cadence";
import { toIso } from "../shared/date";
import { maxInt4, minInt4 } from "../shared/input-bounds";
import { type PreviewOptions, previewExpiry } from "../shared/preview-lifetime";
import {
	assertPlanCadences,
	assertTopupCadences,
	planBillingCadence,
	priceBillingCadence,
	rolloverExpiryCadence,
} from "./cadence-rules";
import {
	assertAuthoredShape,
	canonicalFromWorking,
	catalogAdvisories,
	toWorkingShape,
	unionBindings,
} from "./canonical-intent";
import { assertDefaultPlan } from "./default-plan-rules";
import { assertRetiringFeaturesAreNotHeld } from "./feature-retirement";
import { catalogIntentSchema } from "./intent-schema";
import { planVersionCurrency } from "./price-rules";
import {
	assertCatalogProviderCompatibility,
	catalogProviderCompatibility,
} from "./provider-compatibility";
import type {
	AuthoredCatalogIntent,
	CanonicalCatalog,
	CatalogAdvisory,
	CatalogControlIntent,
	CatalogControlPlaneLike,
	CatalogDefaultPlanIntent,
	CatalogFeatureIntent,
	CatalogGiftIntent,
	CatalogImpact,
	CatalogIntent,
	CatalogPlanIntent,
	CatalogPreview,
	CatalogPreviewInput,
	CatalogPriceIntent,
	CatalogProviderBindingIntent,
	CatalogPublishInput,
	CatalogPublishResult,
	CatalogScopeImpact,
	CatalogTopupIntent,
	PublishedCatalog,
} from "./types";

/** The bounds `gift_options` enforces; a gift outside them could not be published. */
const MAX_GIFT_CODES = 100;
const MAX_GIFT_VALID_DAYS = 730;

/**
 * An authored intent read every way the control plane needs it. Preview stores and hashes
 * `canonical`; validation and publishing read the same normalized `working` representation.
 */
export interface ParsedCatalogIntent {
	canonical: CanonicalCatalog;
	working: CatalogIntent;
	advisories: CatalogAdvisory[];
}

/** Parses canonical authoring once, deriving the catalog validation and publication both use. */
export function parseAuthoredIntent(
	authored: AuthoredCatalogIntent,
	capabilities: ProviderCapabilityLookup = providerCapabilityCatalog,
): ParsedCatalogIntent {
	const parsed = catalogIntentSchema.safeParse(authored);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw new InvalidRequestError(
			`Catalog is invalid at ${issue?.path.join(".") ?? "catalog"}: ${issue?.message ?? "invalid canonical intent"}`,
		);
	}
	assertAuthoredShape(parsed.data);
	const working = normalizeCatalog(toWorkingShape(parsed.data), capabilities);
	const canonical = canonicalFromWorking(working);
	return { canonical, working, advisories: catalogAdvisories(canonical) };
}

/** Checks a new canonical intent before consulting the database. */
export function checkNewCatalogIntent(
	authored: AuthoredCatalogIntent,
	capabilities: ProviderCapabilityLookup = providerCapabilityCatalog,
): ParsedCatalogIntent {
	const parsed = parseAuthoredIntent(authored, capabilities);
	assertNewCatalogIntent(parsed, capabilities);
	return parsed;
}

/** Reads canonical stored data without applying current provider capability or lifecycle rules. */
export function decodeStoredIntent(
	stored: unknown,
	capabilities: ProviderCapabilityLookup = providerCapabilityCatalog,
): CanonicalCatalog {
	return parseAuthoredIntent(stored as AuthoredCatalogIntent, capabilities).canonical;
}

interface ProjectCatalogRow {
	id: string;
	revision: number | null;
	revision_id: string | number | bigint | null;
}

interface DraftRow {
	intent_hash: string;
	intent: CanonicalCatalog;
	base_revision: number | null;
	next_revision: number;
	status: "previewed" | "published" | "expired";
	expires_at: Date | string;
	published_revision_id: string | number | bigint | null;
}

export class CatalogControlPlane extends RepositoryModule implements CatalogControlPlaneLike {
	private readonly capabilities: ProviderCapabilityLookup;

	constructor(
		database: TransactionalQueryExecutor,
		options: { capabilities?: ProviderCapabilityLookup } = {},
	) {
		super(database);
		this.capabilities = options.capabilities ?? providerCapabilityCatalog;
	}

	async getPublished(project: ProjectInstanceContext): Promise<PublishedCatalog> {
		const projectState = await readProjectCatalog(this.database, project, false);
		if (projectState.revision_id === null || projectState.revision === null) {
			return {
				revisionId: null,
				revision: null,
				intentHash: null,
				publishedAt: null,
				catalog: null,
			};
		}
		const row = await executeOne<{
			intent_hash: string;
			published_at: Date | string;
			intent: unknown;
		}>(
			this.database,
			drizzleSql`
				SELECT revision.intent_hash, revision.published_at, draft.intent
				FROM catalog_revisions revision
				JOIN catalog_drafts draft
					ON draft.project_id = revision.project_id
					AND draft.published_revision_id = revision.id
					AND draft.status = 'published'
				WHERE revision.project_id = ${projectState.id}
					AND revision.id = ${String(projectState.revision_id)}::bigint
			`,
		);
		if (row === null) throw new Error("Published catalog intent was not found");
		// The canonical intent and its hash, so that previewing it unchanged reports the same hash;
		// the revision keeps the hash recorded when it was published.
		const catalog = decodeStoredIntent(row.intent, this.capabilities);
		return {
			revisionId: String(projectState.revision_id),
			revision: projectState.revision,
			intentHash: sha256Hex(stableJson(catalog)),
			publishedAt: toIso(row.published_at),
			catalog,
		};
	}

	async preview(
		project: ProjectInstanceContext,
		input: CatalogPreviewInput,
		options?: PreviewOptions,
	): Promise<CatalogPreview> {
		const parsed = checkNewCatalogIntent(input.catalog, this.capabilities);
		const providerCompatibility = catalogProviderCompatibility(parsed.working, {
			capabilities: this.capabilities,
			includeUnbound: true,
		});
		return await this.transaction(async (tx) => {
			const projectState = await readProjectCatalog(tx, project, false);
			assertExpectedRevision(input.expectedRevision, projectState.revision);
			await validateCatalogLifecycle(tx, projectState.id, parsed.canonical, this.capabilities);
			const changedKeys = changedPlanKeys(
				await readCurrentCatalogIntent(tx, projectState.id, this.capabilities),
				parsed.canonical,
			);
			await assertPublishable(tx, projectState.id, parsed.working, changedKeys);
			const intentHash = sha256Hex(stableJson(parsed.canonical));
			const nextRevision = (projectState.revision ?? 0) + 1;
			const previewToken = sha256Hex(
				stableJson({
					projectId: projectState.id,
					baseRevision: projectState.revision,
					nextRevision,
					intentHash,
					nonce: crypto.randomUUID(),
				}),
			);
			const expiresAt = previewExpiry(options?.ttlSeconds ?? 1800);
			const impact = await calculateImpact(tx, projectState.id, parsed, this.capabilities);
			const scopeImpact = await calculateScopeImpact(tx, projectState.id, parsed.canonical);
			await executeOne(
				tx,
				drizzleSql`
					INSERT INTO catalog_drafts (
						project_id,
						base_revision,
						next_revision,
						intent_hash,
						preview_token,
						intent,
						created_by,
						expires_at
					)
					VALUES (
						${projectState.id},
						${projectState.revision},
						${nextRevision},
						${intentHash},
						${previewToken},
						${jsonb(parsed.canonical)},
						${requireActor(input.actor)},
						${expiresAt.toISOString()}
					)
					RETURNING id
				`,
			);
			return {
				previewToken,
				intentHash,
				baseRevision: projectState.revision,
				nextRevision,
				expiresAt: expiresAt.toISOString(),
				impact,
				providerCompatibility,
				advisories: parsed.advisories,
				scopeImpact,
			};
		});
	}

	async publish(
		project: ProjectInstanceContext,
		input: CatalogPublishInput,
	): Promise<CatalogPublishResult> {
		const parsed = parseAuthoredIntent(input.catalog, this.capabilities);
		const catalog = parsed.working;
		return await this.transaction(async (tx) => {
			const projectState = await readProjectCatalog(tx, project, true);
			const token = input.previewToken.trim();
			if (!/^[a-f0-9]{64}$/.test(token)) {
				throw new InvalidRequestError("previewToken must be a SHA-256 token");
			}
			const draft = await executeOne<DraftRow>(
				tx,
				drizzleSql`
					SELECT
						intent_hash,
						intent,
						base_revision,
						next_revision,
						status,
						expires_at,
						published_revision_id
					FROM catalog_drafts
					WHERE project_id = ${projectState.id}
						AND preview_token = ${token}
					FOR UPDATE
				`,
			);
			if (draft === null) {
				throw new PersistenceConflictError(
					"Catalog preview was not found",
					"CATALOG_PREVIEW_NOT_FOUND",
				);
			}
			if (draft.status === "published" && draft.published_revision_id !== null) {
				// A retry repeats the request that was published. Another revision or catalog under
				// its token is a different request, and that success is not its answer.
				if (input.expectedRevision !== draft.base_revision) {
					const base =
						draft.base_revision === null
							? "an empty catalog"
							: `revision ${String(draft.base_revision)}`;
					throw new PersistenceConflictError(
						`Expected catalog revision ${String(input.expectedRevision)}, but this preview was published from ${base}`,
						"CATALOG_REVISION_CONFLICT",
					);
				}
				if (stableJson(draft.intent) !== stableJson(parsed.canonical)) {
					throw catalogPreviewMismatch();
				}
				return await readPublishedResult(
					tx,
					projectState.id,
					String(draft.published_revision_id),
					true,
				);
			}
			// After the retry branch: a published draft replays its result even if a declaration or
			// rule narrowed since, while every new publish is still checked before any write.
			assertNewCatalogIntent(parsed, this.capabilities);
			if (draft.status !== "previewed" || new Date(draft.expires_at).getTime() <= Date.now()) {
				throw new PersistenceConflictError(
					"Catalog preview has expired",
					"CATALOG_PREVIEW_EXPIRED",
				);
			}
			assertExpectedRevision(input.expectedRevision, projectState.revision);
			if (draft.base_revision !== projectState.revision) {
				throw new PersistenceConflictError(
					"Published catalog changed after preview",
					"CATALOG_PREVIEW_STALE",
				);
			}
			const intentHash = sha256Hex(stableJson(parsed.canonical));
			if (
				draft.intent_hash !== intentHash ||
				stableJson(draft.intent) !== stableJson(parsed.canonical)
			) {
				throw catalogPreviewMismatch();
			}

			await validateCatalogLifecycle(tx, projectState.id, parsed.canonical, this.capabilities);
			const impact = await calculateImpact(tx, projectState.id, parsed, this.capabilities);
			const previousDefault = await readDefaultPlanTarget(tx, projectState.id);
			const currentCatalog = await readCurrentCatalogIntent(tx, projectState.id, this.capabilities);
			const changedKeys = changedPlanKeys(currentCatalog, parsed.canonical);
			const changedCatalog = {
				...catalog,
				plans: catalog.plans.filter((plan) => changedKeys.has(plan.key)),
			};
			const revision = await executeOne<{ id: string | number | bigint }>(
				tx,
				drizzleSql`
					INSERT INTO catalog_revisions (
						project_id,
						revision,
						status,
						intent_hash,
						created_by,
						published_at,
						metadata
					)
					VALUES (
						${projectState.id},
						${draft.next_revision},
						'validating',
						${intentHash},
						${requireActor(input.actor)},
						NULL,
						${jsonb({ impact })}
					)
					RETURNING id
				`,
			);
			if (revision === null) throw new Error("Catalog revision could not be persisted");
			const featureIds = await publishFeatures(tx, projectState.id, catalog.features);
			const publishedPlans = await publishPlans(
				tx,
				projectState.id,
				String(revision.id),
				changedCatalog,
				featureIds,
			);
			await publishRateCards(tx, projectState.id, String(revision.id), catalog, featureIds);
			await publishDefaultPlan(tx, projectState.id, String(revision.id), catalog);
			await publishProviderBindings(
				tx,
				projectState.id,
				String(revision.id),
				changedCatalog,
				publishedPlans.versionIds,
			);
			await publishProviderPriceBindings(
				tx,
				projectState.id,
				String(revision.id),
				changedCatalog,
				publishedPlans.priceComponentIds,
			);
			const topupOptionIds = await publishTopupOptions(
				tx,
				projectState.id,
				String(revision.id),
				catalog,
				featureIds,
			);
			await publishTopupProviderBindings(
				tx,
				projectState.id,
				String(revision.id),
				catalog,
				topupOptionIds,
			);
			const giftOptionIds = await publishGiftOptions(
				tx,
				projectState.id,
				String(revision.id),
				catalog,
			);
			await publishGiftProviderBindings(
				tx,
				projectState.id,
				String(revision.id),
				catalog,
				giftOptionIds,
			);
			await applyCatalogRetirements(tx, projectState.id, catalog);
			const activatedRevision = await executeOne<{ published_at: Date | string }>(
				tx,
				drizzleSql`
					UPDATE catalog_revisions
					SET status = 'published', published_at = now(), updated_at = now()
					WHERE project_id = ${projectState.id}
						AND id = ${String(revision.id)}::bigint
						AND status = 'validating'
						AND NOT EXISTS (
							SELECT 1
							FROM catalog_provider_operations operations
							WHERE operations.project_id = ${projectState.id}
								AND operations.catalog_revision_id = ${String(revision.id)}::bigint
								AND operations.status <> 'ready'
						)
					RETURNING published_at
				`,
			);
			if (activatedRevision === null) {
				throw new BillingError(
					"Catalog provider operations are not ready",
					"PROVIDER_BINDING_NOT_READY",
					409,
					{ classification: "persistence_conflict" },
				);
			}
			await executeOne(
				tx,
				drizzleSql`
					UPDATE projects
					SET published_catalog_revision_id = ${String(revision.id)}::bigint, updated_at = now()
					WHERE id = ${projectState.id}
					RETURNING id
				`,
			);
			await scheduleDefaultPlanPass(tx, projectState.id, String(revision.id), previousDefault);
			await executeOne(
				tx,
				drizzleSql`
					UPDATE catalog_drafts
					SET
						status = 'published',
						published_revision_id = ${String(revision.id)}::bigint,
						updated_at = now()
					WHERE project_id = ${projectState.id}
						AND preview_token = ${token}
					RETURNING id
				`,
			);
			await executeOne(
				tx,
				drizzleSql`
					INSERT INTO catalog_audit_log (
						project_id,
						catalog_revision_id,
						action,
						actor,
						intent_hash,
						details
					)
					VALUES (
						${projectState.id},
						${String(revision.id)}::bigint,
						'catalog_published',
						${requireActor(input.actor)},
						${intentHash},
						${jsonb({ impact, previewToken: token, defaultPlan: catalog.defaultPlan ?? null })}
					)
					RETURNING id
				`,
			);
			return {
				revisionId: String(revision.id),
				revision: draft.next_revision,
				intentHash,
				publishedAt: toIso(activatedRevision.published_at),
				duplicate: false,
				impact,
			};
		});
	}
}

async function readProjectCatalog(
	executor: QueryExecutor,
	project: ProjectInstanceContext,
	lock: boolean,
): Promise<ProjectCatalogRow> {
	const projectId = project.projectInstanceId;
	// Lock in a statement of its own. Under READ COMMITTED a statement that waited for the lock
	// re-checks only the locked row against the winner's commit and keeps the joined revision row
	// of its own snapshot, so a publish that lost the race would read the revision before the
	// winner's (null for a first publish) and fail with a unique violation or a wrong conflict.
	if (lock) {
		await executeOne(
			executor,
			drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`,
		);
	}
	const row = await executeOne<ProjectCatalogRow>(
		executor,
		drizzleSql`
			SELECT p.id, cr.id AS revision_id, cr.revision
			FROM projects p
			LEFT JOIN catalog_revisions cr
				ON cr.project_id = p.id
				AND cr.id = p.published_catalog_revision_id
			WHERE p.id = ${projectId}
		`,
	);
	if (row === null) throw new Error(`Billing project ${project.projectInstanceKey} was not found`);
	return row;
}

function catalogPreviewMismatch(): PersistenceConflictError {
	return new PersistenceConflictError(
		"Catalog publish intent differs from its preview",
		"CATALOG_PREVIEW_MISMATCH",
	);
}

function assertExpectedRevision(expected: number | null, actual: number | null): void {
	if (expected !== actual) {
		throw new PersistenceConflictError(
			`Expected catalog revision ${String(expected)}, current revision is ${String(actual)}`,
			"CATALOG_REVISION_CONFLICT",
		);
	}
}

/** Domain rules for a new canonical catalog, applied to the representation publication writes. */
function assertNewCatalogIntent(
	parsed: ParsedCatalogIntent,
	capabilities: ProviderCapabilityLookup,
): void {
	assertFeatureKinds(parsed.working);
	for (const plan of parsed.working.plans) assertPlanCadences(plan);
	for (const topup of parsed.working.topups) assertTopupCadences(topup);
	assertDefaultPlan(parsed.working);
	assertCatalogProviderCompatibility(parsed.working, capabilities);
}

/**
 * A boolean feature has no quantity and refuses usage, so an allocation of one, or a rate card that
 * meters one, would publish and never apply. A spend limit's currency is matched against the
 * currency usage is priced in, so a code that is no currency never limits anything.
 */
function assertFeatureKinds(catalog: CatalogIntent): void {
	const kinds = new Map(catalog.features.map((feature) => [feature.key, feature.kind]));
	for (const plan of catalog.plans) {
		for (const item of plan.items) {
			if (item.itemKind === "allocation" && kinds.get(item.featureKey) !== "metered") {
				throw new InvalidRequestError(
					`Plan ${plan.key} allocation ${item.featureKey} requires a metered feature; a boolean feature takes an access item`,
				);
			}
		}
		for (const control of plan.controls ?? []) {
			if (control.controlKind === "spend_limit" && !/^[A-Z]{3}$/.test(control.currency ?? "")) {
				throw new InvalidRequestError(
					`Plan ${plan.key} spend-limit currency must be a three-letter code`,
				);
			}
		}
	}
	for (const entry of catalog.rateCards) {
		if (kinds.get(entry.meterFeatureKey) !== "metered") {
			throw new InvalidRequestError(
				`Rate-card meter ${entry.meterFeatureKey} must be a metered feature`,
			);
		}
	}
}

/** A calendar expiry's columns spelled out: an interval with its count, or neither. */
function normalizedExpiryInterval(source: {
	expiryInterval?: CadenceUnit | null;
	expiryIntervalCount?: number | null;
}): { expiryInterval: CadenceUnit | null; expiryIntervalCount: number | null } {
	const expiryInterval = source.expiryInterval ?? null;
	return {
		expiryInterval,
		// A count without an interval is kept so that preview can reject it.
		expiryIntervalCount: source.expiryIntervalCount ?? (expiryInterval === null ? null : 1),
	};
}

/**
 * Structural checks only: provider capabilities and reset intervals are asserted on new intents in
 * preview and publish, never on stored catalogs. `capabilities` supplies each provider's binding
 * channel.
 */
function normalizeCatalog(
	catalog: CatalogIntent,
	capabilities: ProviderCapabilityLookup,
): CatalogIntent {
	const retiredFeatureKeys = normalizedRetirementKeys(
		catalog.retiredFeatureKeys,
		"retired feature key",
	);
	const retiredPlanKeys = normalizedRetirementKeys(catalog.retiredPlanKeys, "retired plan key");
	const retiredTopupKeys = normalizedRetirementKeys(catalog.retiredTopupKeys, "retired top-up key");
	const retiredGiftKeys = normalizedRetirementKeys(catalog.retiredGiftKeys, "retired gift key");
	const features = catalog.features.map((feature) => ({
		...feature,
		key: normalizedKey(feature.key, "feature key"),
		name: requiredText(feature.name, "feature name", 200),
		unit: normalizedKey(feature.unit, "feature unit"),
		filterDimensions: [
			...new Set(feature.filterDimensions.map((key) => normalizedKey(key, "filter dimension"))),
		].sort(),
	}));
	for (const feature of features)
		if (feature.dimensions) {
			validateDefinitions(feature.dimensions);
			if (feature.kind !== "metered")
				throw new InvalidRequestError("Only meters support pricing dimensions");
		}
	assertUnique(
		features.map(({ key }) => key),
		"feature key",
	);
	assertNoActiveRetirementOverlap(
		features.map(({ key }) => key),
		retiredFeatureKeys,
		"feature",
	);
	if (features.length === 0 || features.length > 100) {
		throw new InvalidRequestError("A catalog must define between 1 and 100 features");
	}
	const featureByKey = new Map(features.map((feature) => [feature.key, feature]));
	for (const feature of features) validateFeature(feature);

	const plans = catalog.plans.map((plan) => {
		const planBindings = plan.providerBindings
			.map((binding) => normalizeProviderBinding(binding, capabilities))
			.sort((left, right) =>
				providerBindingIdentity(left).localeCompare(providerBindingIdentity(right)),
			);
		const explicitBasePrice =
			plan.basePrice === undefined
				? null
				: plan.basePrice === null
					? null
					: normalizePrice(plan.basePrice, "base price", capabilities);
		const basePrice = explicitBasePrice;
		return {
			...plan,
			key: normalizedKey(plan.key, "plan key"),
			name: requiredText(plan.name, "plan name", 200),
			kind: plan.kind ?? "base",
			visibility: plan.visibility ?? "public",
			customerBillingAccountId:
				plan.customerBillingAccountId === undefined || plan.customerBillingAccountId === null
					? null
					: requiredText(plan.customerBillingAccountId, "customer billing account id", 200),
			tierRank: plan.tierRank ?? 0,
			trialRequiresPaymentMethod: plan.trialRequiresPaymentMethod ?? true,
			trialEndBehavior: plan.trialEndBehavior ?? "cancel",
			upgradeProrationBehavior: plan.upgradeProrationBehavior ?? "always_invoice",
			downgradeProrationBehavior: plan.downgradeProrationBehavior ?? "none",
			basePrice,
			currency: basePrice?.currency ?? plan.currency?.trim().toUpperCase() ?? null,
			baseAmountMinor: basePrice?.unitAmountMinor ?? plan.baseAmountMinor,
			billingInterval: basePrice?.billingInterval ?? plan.billingInterval,
			// A count without an interval is kept so that preview can reject it.
			billingIntervalCount:
				basePrice?.billingIntervalCount ??
				plan.billingIntervalCount ??
				(plan.billingInterval === null ? null : 1),
			items: plan.items.map((item) => ({
				...item,
				featureKey: normalizedKey(item.featureKey, "plan item feature key"),
				// A count without an interval is kept so that preview can reject it.
				resetIntervalCount: item.resetIntervalCount ?? (item.resetInterval === null ? null : 1),
				...normalizedExpiryInterval(item),
				quantity:
					item.quantity === null ? null : positiveDecimal(item.quantity, "plan item quantity"),
				price:
					item.price === undefined || item.price === null
						? null
						: normalizePrice(
								item.price,
								`price for ${item.featureKey}`,
								capabilities,
								item.overagePolicy === "allowed",
							),
				allocationScope: item.allocationScope ?? "account",
				rollover:
					item.rollover === undefined || item.rollover === null
						? null
						: {
								maxQuantity:
									item.rollover.maxQuantity === null
										? null
										: positiveDecimal(item.rollover.maxQuantity, "rollover maxQuantity"),
								expiry: item.rollover.expiry,
							},
			})),
			controls: (plan.controls ?? []).map((control) => normalizeControl(control, featureByKey)),
			// The plan's products span both price blocks: a Stripe base price and the store
			// products whose price the provider owns both identify this plan.
			providerBindings: unionBindings(planBindings, basePrice?.providerBindings ?? []),
		};
	});
	assertUnique(
		plans.map(({ key }) => key),
		"plan key",
	);
	assertNoActiveRetirementOverlap(
		plans.map(({ key }) => key),
		retiredPlanKeys,
		"plan",
	);
	for (const plan of plans) {
		if (!Number.isInteger(plan.version) || plan.version < 1) {
			throw new InvalidRequestError(`Plan ${plan.key} version must be a positive integer`);
		}
		if (plan.version > maxInt4) {
			throw new InvalidRequestError(`Plan ${plan.key} version cannot exceed ${maxInt4}`);
		}
		if (!Number.isInteger(plan.tierRank) || plan.tierRank < minInt4 || plan.tierRank > maxInt4) {
			throw new InvalidRequestError(
				`Plan ${plan.key} tierRank must be a whole number from ${minInt4} to ${maxInt4}`,
			);
		}
		if ((plan.visibility === "customer_specific") !== (plan.customerBillingAccountId !== null)) {
			throw new InvalidRequestError(
				`Plan ${plan.key} customer-specific visibility requires one billing account`,
			);
		}
		assertUnique((plan.controls ?? []).map(controlIdentity), `plan ${plan.key} control`);
		assertUnique(
			plan.items.map(({ featureKey }) => featureKey),
			`plan ${plan.key} item feature`,
		);
		for (const item of plan.items) {
			const feature = featureByKey.get(item.featureKey);
			if (feature === undefined) {
				throw new InvalidRequestError(
					`Plan ${plan.key} references unknown feature ${item.featureKey}`,
				);
			}
			if (item.itemKind === "access" && item.quantity !== null) {
				throw new InvalidRequestError(`Access item ${item.featureKey} cannot have a quantity`);
			}
			// Quantities are held at the feature's credit scale; a finer one would publish and then
			// fail every balance read and write for the accounts that hold the plan.
			if (item.quantity !== null) {
				positiveDecimal(
					item.quantity,
					`Plan ${plan.key} item ${item.featureKey} quantity`,
					feature.creditScale,
				);
			}
			if (item.rollover?.maxQuantity != null) {
				positiveDecimal(
					item.rollover.maxQuantity,
					`Plan ${plan.key} item ${item.featureKey} rollover maxQuantity`,
					feature.creditScale,
				);
			}
			if (item.itemKind === "unlimited_usage") {
				if (feature.kind !== "metered") {
					throw new InvalidRequestError(
						`Unlimited usage ${item.featureKey} requires a metered feature`,
					);
				}
			} else if (item.itemKind !== "access" && item.quantity === null) {
				throw new InvalidRequestError(`Metered item ${item.featureKey} requires a quantity`);
			}
			if (
				item.itemKind === "meter_limit" &&
				(feature.kind !== "metered" || item.resetInterval === null)
			) {
				throw new InvalidRequestError(
					`Meter limit ${item.featureKey} requires a metered feature and reset interval`,
				);
			}
			if (item.itemKind === "licensed_quantity" && feature.meterKind !== "non_consumable") {
				throw new InvalidRequestError(
					`Licensed quantity ${item.featureKey} requires a non-consumable metered feature`,
				);
			}
			if (item.itemKind === "licensed_quantity" && item.price === null) {
				throw new InvalidRequestError(`Licensed quantity ${item.featureKey} requires a price`);
			}
			if (item.overagePolicy === "allowed" && item.itemKind !== "meter_limit") {
				throw new InvalidRequestError("Only meter limits can allow postpaid overage");
			}
			if (item.overagePolicy === "allowed" && item.price === null) {
				throw new InvalidRequestError(`Meter limit ${item.featureKey} requires an overage price`);
			}
			if (
				item.itemKind === "meter_limit" &&
				item.overagePolicy === "allowed" &&
				item.allocationScope === "entity"
			) {
				// Postpaid overage is invoiced with the included quantity applied once across entities, so
				// a limit per entity would promise an allowance rating does not give (PC-04, option A).
				throw new InvalidRequestError(
					`Meter limit ${item.featureKey} on plan ${plan.key} allows postpaid overage, so it must cap the account: entity scope is only available to blocked limits`,
				);
			}
			if (item.price !== null && item.itemKind === "access") {
				throw new InvalidRequestError(`Access item ${item.featureKey} cannot declare a price`);
			}
			const planCadence = planBillingCadence(plan);
			if (
				item.price !== null &&
				(planCadence === null || !sameCadence(priceBillingCadence(item.price), planCadence))
			) {
				throw new InvalidRequestError(`Plan ${plan.key} price intervals must match`);
			}
			if (item.price !== null && plan.currency !== null && item.price.currency !== plan.currency) {
				throw new InvalidRequestError(`Plan ${plan.key} price currencies must match`);
			}
			if (item.rollover !== null) {
				if (item.itemKind !== "allocation" || item.resetInterval === null) {
					throw new InvalidRequestError(
						`Rollover for ${item.featureKey} requires a resetting allocation`,
					);
				}
			}
			if (item.allocationScope === "license_pool" && item.itemKind !== "licensed_quantity") {
				throw new InvalidRequestError(
					`License-pool scope for ${item.featureKey} requires licensed quantity pricing`,
				);
			}
		}
		// A plan version keeps one price component per key.
		const priceKeys = [plan.basePrice ?? null, ...plan.items.map((item) => item.price ?? null)]
			.filter((price): price is CatalogPriceIntent => price !== null)
			.map(({ key }) => key);
		const repeatedPriceKey = priceKeys.find((key, index) => priceKeys.indexOf(key) !== index);
		if (repeatedPriceKey !== undefined) {
			throw new InvalidRequestError(
				`Plan ${plan.key} uses price key ${repeatedPriceKey} more than once`,
			);
		}
		assertUnique(
			plan.providerBindings.map(providerBindingIdentity),
			`plan ${plan.key} provider binding`,
		);
		assertUnique(
			allPlanPriceBindings(plan).map(providerBindingIdentity),
			`plan ${plan.key} price provider binding`,
		);
	}

	const topups = catalog.topups.map((topup) => {
		const featureKey = normalizedKey(topup.featureKey, "top-up feature key");
		const feature = featureByKey.get(featureKey);
		if (feature === undefined || feature.kind !== "metered" || feature.meterKind !== "consumable") {
			throw new InvalidRequestError(`Top-up ${topup.key} must grant a consumable metered feature`);
		}
		return {
			...topup,
			key: normalizedKey(topup.key, "top-up key"),
			featureKey,
			quantity: positiveDecimal(topup.quantity, "top-up quantity", feature.creditScale),
			...normalizedExpiryInterval(topup),
			providerBindings: topup.providerBindings
				.map((binding) => normalizeProviderBinding(binding, capabilities))
				.sort((left, right) =>
					providerBindingIdentity(left).localeCompare(providerBindingIdentity(right)),
				),
		};
	});
	assertUnique(
		topups.map(({ key }) => key),
		"top-up key",
	);
	assertNoActiveRetirementOverlap(
		topups.map(({ key }) => key),
		retiredTopupKeys,
		"top-up",
	);
	for (const topup of topups) {
		assertUnique(
			fullBindings(topup).map(providerBindingIdentity),
			`top-up ${topup.key} provider binding`,
		);
	}
	const gifts = (catalog.gifts ?? []).map((gift): CatalogGiftIntent => {
		for (const binding of gift.providerBindings) {
			if (binding.provider !== "stripe" || binding.channel !== "web") {
				throw new InvalidRequestError(
					`Gift ${gift.key} binds only to Stripe web, not ${binding.provider}/${binding.channel}`,
				);
			}
		}
		for (const [value, label, min, max] of [
			[gift.codeCount, "gift code count", 1, MAX_GIFT_CODES],
			[gift.codeValidDays, "gift code validity in days", 1, MAX_GIFT_VALID_DAYS],
		] as const) {
			if (!Number.isInteger(value) || value < min || value > max) {
				throw new InvalidRequestError(`${label} must be an integer from ${min} to ${max}`);
			}
		}
		return {
			key: normalizedKey(gift.key, "gift key"),
			name: requiredText(gift.name, "gift name", 200),
			promotionKey: requiredText(gift.promotionKey, "gift promotion key", 120),
			codeCount: gift.codeCount,
			codeValidDays: gift.codeValidDays,
			providerBindings: gift.providerBindings
				.map((binding) => normalizeProviderBinding(binding, capabilities))
				.sort((left, right) =>
					providerBindingIdentity(left).localeCompare(providerBindingIdentity(right)),
				),
		};
	});
	assertUnique(
		gifts.map(({ key }) => key),
		"gift key",
	);
	assertNoActiveRetirementOverlap(
		gifts.map(({ key }) => key),
		retiredGiftKeys,
		"gift",
	);
	for (const gift of gifts) {
		assertUnique(
			gift.providerBindings.map(providerBindingIdentity),
			`gift ${gift.key} provider binding`,
		);
	}
	// One provider product is one catalog entry: a Stripe product cannot be a top-up and a gift.
	assertUnique(
		[
			...plans.flatMap((plan) => allPlanPriceBindings(plan).map(providerBindingIdentity)),
			...topups.flatMap((topup) => fullBindings(topup).map(providerBindingIdentity)),
			...gifts.flatMap((gift) => gift.providerBindings.map(providerBindingIdentity)),
		],
		"provider product binding",
	);

	for (const plan of plans) {
		if (plan.basePrice?.multipliers?.length)
			throw new InvalidRequestError("Only metered overages support price multipliers");
		for (const item of plan.items) {
			if (!item.price?.multipliers?.length) continue;
			if (item.itemKind !== "meter_limit")
				throw new InvalidRequestError("Only metered overages support price multipliers");
			validateRules(featureByKey.get(item.featureKey)?.dimensions, item.price);
		}
	}
	for (const t of topups) validateBook(t);
	for (const plan of plans) {
		const components = [
			...(plan.basePrice ? [plan.basePrice] : []),
			...plan.items.flatMap((i) => (i.price ? [i.price] : [])),
		];
		const options = new Set<string>();
		for (const p of components) {
			validateBook(p);
			for (const alt of p.priceBook ?? []) options.add(alt.currency);
		}
		for (const currency of options) {
			if (components.some((p) => !p.priceBook?.some((c) => c.currency === currency)))
				throw new InvalidRequestError("Missing plan component in alternate currency");
			const caps = plan.controls?.filter((c) => c.controlKind === "spend_limit") ?? [];
			if (
				caps.length &&
				![...components.map((p) => p.currency), currency].every((code) =>
					caps.some((c) => c.currency?.toUpperCase() === code),
				)
			)
				throw new InvalidRequestError("Missing spend limit for a price-book currency");
		}
	}
	const rateCards = catalog.rateCards.map((entry) => {
		const pricingModel = entry.pricingModel ?? "flat";
		const tiers = (entry.tiers ?? []).map((tier) => ({
			upToQuantity:
				tier.upToQuantity === null
					? null
					: positiveDecimal(tier.upToQuantity, "rate-card tier boundary", 9),
			ratePerUnit: positiveDecimal(tier.ratePerUnit, "rate-card tier rate", 18),
		}));
		validateTierBoundaries(
			pricingModel,
			tiers.map(({ upToQuantity }) => upToQuantity),
			"rate card",
		);
		return {
			...(entry.rates ? { rates: entry.rates } : {}),
			...(entry.multipliers ? { multipliers: entry.multipliers } : {}),
			meterFeatureKey: normalizedKey(entry.meterFeatureKey, "meter feature key"),
			walletFeatureKey: normalizedKey(entry.walletFeatureKey, "wallet feature key"),
			ratePerUnit: positiveDecimal(entry.ratePerUnit, "ratePerUnit", 18),
			pricingModel,
			tiers,
		};
	});
	assertUnique(
		rateCards.map(({ meterFeatureKey }) => meterFeatureKey),
		"rate-card meter",
	);
	for (const entry of rateCards) {
		const meter = featureByKey.get(entry.meterFeatureKey);
		const wallet = featureByKey.get(entry.walletFeatureKey);
		if (meter === undefined || wallet === undefined) {
			throw new InvalidRequestError(
				"Rate cards must reference features in the same catalog intent",
			);
		}
		validateRules(meter.dimensions, entry, entry.pricingModel !== "flat");
		if (
			meter.key === wallet.key ||
			wallet.kind !== "metered" ||
			wallet.meterKind !== "consumable"
		) {
			throw new InvalidRequestError(
				"Rate-card wallets must be distinct consumable metered features",
			);
		}
	}
	// An unlimited quota lifts a feature's meter limits, so it counts usage in windows like them.
	const meterLimitFeatures = new Set(
		plans.flatMap((plan) =>
			plan.items
				.filter((item) => item.itemKind === "meter_limit" || item.itemKind === "unlimited_usage")
				.map((item) => item.featureKey),
		),
	);
	const allocationFeatures = new Set([
		...plans.flatMap((plan) =>
			plan.items.filter((item) => item.itemKind === "allocation").map((item) => item.featureKey),
		),
		...topups.map((topup) => topup.featureKey),
		...rateCards.map((entry) => entry.walletFeatureKey),
	]);
	const rateCardMeterFeatures = new Set(rateCards.map((entry) => entry.meterFeatureKey));
	for (const featureKey of meterLimitFeatures) {
		if (allocationFeatures.has(featureKey)) {
			throw new InvalidRequestError(
				`Feature ${featureKey} cannot use both a usage window and an allocation stack`,
			);
		}
		// A meter limit preempts rate-card rating for its feature, so the rate card would never
		// charge its wallet; refuse the combination at publication instead of silently ignoring it.
		if (rateCardMeterFeatures.has(featureKey)) {
			throw new InvalidRequestError(
				`Feature ${featureKey} cannot use both a usage window and a rate-card meter`,
			);
		}
	}
	assertMeterLimitsCombine(plans);
	const defaultPlan = normalizeDefaultPlan(catalog.defaultPlan);
	return {
		features,
		plans,
		topups,
		rateCards,
		gifts,
		retiredFeatureKeys,
		retiredPlanKeys,
		retiredTopupKeys,
		retiredGiftKeys,
		// Left out when unset, so a catalog that marks no default keeps its intent hash.
		...(defaultPlan === null ? {} : { defaultPlan }),
	};
}

function normalizeDefaultPlan(
	marker: CatalogDefaultPlanIntent | null | undefined,
): Required<CatalogDefaultPlanIntent> | null {
	if (marker === undefined || marker === null) return null;
	const entitlementKeys = [
		...new Set(
			(marker.entitlementKeys ?? []).map((key) =>
				requiredText(key, "default plan entitlement key", 120),
			),
		),
	].sort();
	if (entitlementKeys.length > 100) {
		throw new InvalidRequestError("A default plan declares at most 100 entitlement keys");
	}
	return { planKey: normalizedKey(marker.planKey, "default plan key"), entitlementKeys };
}

function normalizedRetirementKeys(keys: string[] | undefined, field: string): string[] {
	return [...new Set((keys ?? []).map((key) => normalizedKey(key, field)))].sort();
}

function assertNoActiveRetirementOverlap(
	activeKeys: string[],
	retiredKeys: string[],
	label: string,
): void {
	const retired = new Set(retiredKeys);
	const overlap = activeKeys.find((key) => retired.has(key));
	if (overlap !== undefined) {
		throw new InvalidRequestError(`${label} ${overlap} cannot be active and retired`);
	}
}

function normalizeProviderBinding(
	binding: CatalogProviderBindingIntent,
	capabilities: ProviderCapabilityLookup,
): CatalogProviderBindingIntent {
	const expectedChannel = isBillingProvider(binding.provider)
		? capabilities.get(binding.provider)?.channel
		: undefined;
	if (binding.channel !== expectedChannel) {
		throw new InvalidRequestError(
			`${binding.provider} catalog bindings must use the ${expectedChannel} channel`,
		);
	}
	return {
		...binding,
		productKey: normalizedKey(binding.productKey, "provider product key"),
	};
}

function normalizePrice(
	price: CatalogPriceIntent,
	label: string,
	capabilities: ProviderCapabilityLookup,
	overage = false,
): CatalogPriceIntent {
	if (
		price.thresholdBilling &&
		(!overage || price.providerBindings.some((b) => b.provider !== "stripe"))
	)
		throw new InvalidRequestError("Threshold billing requires a Stripe postpaid overage price");
	if (!Number.isSafeInteger(price.unitAmountMinor) || price.unitAmountMinor < 0) {
		throw new InvalidRequestError(`${label} unitAmountMinor must be a nonnegative safe integer`);
	}
	if (!Number.isSafeInteger(price.minimumQuantity) || price.minimumQuantity < 1) {
		throw new InvalidRequestError(`${label} minimumQuantity must be a positive integer`);
	}
	if (
		price.maximumQuantity !== null &&
		(!Number.isSafeInteger(price.maximumQuantity) || price.maximumQuantity < price.minimumQuantity)
	) {
		throw new InvalidRequestError(`${label} maximumQuantity must be at least minimumQuantity`);
	}
	// Quantities are stored as a Postgres integer.
	if (price.minimumQuantity > maxInt4 || (price.maximumQuantity ?? 0) > maxInt4) {
		throw new InvalidRequestError(`${label} quantities cannot exceed ${maxInt4}`);
	}
	const providerBindings = price.providerBindings
		.map((binding) => normalizeProviderBinding(binding, capabilities))
		.sort((left, right) =>
			providerBindingIdentity(left).localeCompare(providerBindingIdentity(right)),
		);
	if (providerBindings.length === 0) {
		throw new InvalidRequestError(`${label} requires at least one provider binding`);
	}
	const pricingModel = price.pricingModel ?? "flat";
	const tiers = (price.tiers ?? []).map((tier) => {
		if (!Number.isSafeInteger(tier.unitAmountMinor) || tier.unitAmountMinor < 0) {
			throw new InvalidRequestError(`${label} tier unitAmountMinor must be nonnegative`);
		}
		const flatAmountMinor = tier.flatAmountMinor ?? 0;
		if (!Number.isSafeInteger(flatAmountMinor) || flatAmountMinor < 0) {
			throw new InvalidRequestError(`${label} tier flatAmountMinor must be nonnegative`);
		}
		return {
			upToQuantity:
				tier.upToQuantity === null
					? null
					: positiveDecimal(tier.upToQuantity, `${label} tier boundary`, 9),
			unitAmountMinor: tier.unitAmountMinor,
			flatAmountMinor,
		};
	});
	validateTierBoundaries(
		pricingModel,
		tiers.map(({ upToQuantity }) => upToQuantity),
		label,
	);
	return {
		...price,
		key: normalizedKey(price.key, `${label} key`),
		currency: requiredText(price.currency, `${label} currency`, 3).toUpperCase(),
		billingUnits: positiveDecimal(price.billingUnits, `${label} billingUnits`, 9),
		billingIntervalCount: price.billingIntervalCount ?? 1,
		pricingModel,
		tiers,
		providerBindings,
	};
}

function validateTierBoundaries(
	pricingModel: "flat" | "graduated" | "volume",
	boundaries: Array<string | null>,
	label: string,
): void {
	if (pricingModel === "flat") {
		if (boundaries.length > 0)
			throw new InvalidRequestError(`${label} flat pricing cannot use tiers`);
		return;
	}
	if (boundaries.length === 0) {
		throw new InvalidRequestError(`${label} tiered pricing requires tiers`);
	}
	let previous = 0n;
	for (const [index, boundary] of boundaries.entries()) {
		if (boundary === null) {
			if (index !== boundaries.length - 1) {
				throw new InvalidRequestError(`${label} only the final tier can be unbounded`);
			}
			continue;
		}
		const units = decimalToUnits(boundary, 9);
		if (units <= previous) {
			throw new InvalidRequestError(`${label} tier boundaries must be strictly increasing`);
		}
		previous = units;
	}
	if (boundaries.at(-1) !== null) {
		throw new InvalidRequestError(`${label} final tier must be unbounded`);
	}
}

function normalizeControl(
	control: CatalogControlIntent,
	featureByKey: Map<string, CatalogFeatureIntent>,
): CatalogControlIntent {
	const limitValue = canonicalDecimal(control.limitValue, "control limitValue", 9);
	// A count on a lifetime control is kept so that preview can reject it.
	const intervalCount = control.intervalCount ?? (control.interval === "lifetime" ? null : 1);
	if (control.controlKind === "spend_limit") {
		if (control.featureKey !== null || control.currency === null) {
			throw new InvalidRequestError("Spend limits require currency and cannot select a feature");
		}
		if (!/^\w{3}$/.test(control.currency.trim())) {
			throw new InvalidRequestError("Spend-limit currency must be a three-letter code");
		}
		if (limitValue.includes(".")) {
			throw new InvalidRequestError("Spend limits are integer minor-unit values");
		}
		return {
			...control,
			intervalCount,
			featureKey: null,
			currency: control.currency.trim().toUpperCase(),
			limitValue,
		};
	}
	if (control.currency !== null || control.featureKey === null) {
		throw new InvalidRequestError("Usage limits require a feature and cannot declare currency");
	}
	const featureKey = normalizedKey(control.featureKey, "control feature key");
	const feature = featureByKey.get(featureKey);
	if (feature === undefined || feature.kind !== "metered") {
		throw new InvalidRequestError(`Usage limit references unknown metered feature ${featureKey}`);
	}
	return {
		...control,
		intervalCount,
		featureKey,
		currency: null,
		limitValue: canonicalDecimal(control.limitValue, "control limitValue", feature.creditScale),
	};
}

/** Two controls with the same window are duplicates, whichever way the cadence is spelled. */
function controlIdentity(control: CatalogControlIntent): string {
	return [
		control.controlKind,
		control.featureKey ?? "",
		control.currency ?? "",
		controlWindowKey(control.interval, control.intervalCount ?? null),
	].join(":");
}

/**
 * Every product a plan binds: each price's bindings (a binding two prices share stays twice, so the
 * uniqueness check can refuse it), then the provider-priced products no price binds.
 */
function fullBindings(price: Pick<CatalogPriceIntent, "providerBindings" | "priceBook">) {
	return [...price.providerBindings, ...(price.priceBook ?? []).flatMap((e) => e.providerBindings)];
}
function allPlanPriceBindings(
	plan: Pick<CatalogPlanIntent, "basePrice" | "items" | "providerBindings">,
): CatalogProviderBindingIntent[] {
	const prices = [plan.basePrice ?? null, ...plan.items.map((item) => item.price ?? null)].filter(
		(price): price is CatalogPriceIntent => price !== null,
	);
	const priced = prices.flatMap(fullBindings);
	const pricedIdentities = new Set(priced.map(providerBindingIdentity));
	return [
		...priced,
		...plan.providerBindings.filter(
			(binding) => !pricedIdentities.has(providerBindingIdentity(binding)),
		),
	];
}

/**
 * The products that identify a plan, which is how a provider's subscription finds its version: the
 * base price's and the provider-priced ones. A plan without a base price that sells seats, such as
 * a seat-only plan, has no product of its own, so its licensed prices' products identify it: they
 * are the first lines its Checkout creates, and so the product its subscription reports.
 */
function planProductBindings(
	plan: Pick<CatalogPlanIntent, "basePrice" | "items" | "providerBindings">,
): CatalogProviderBindingIntent[] {
	if (plan.basePrice) return unionBindings(plan.providerBindings, fullBindings(plan.basePrice));
	return unionBindings(
		plan.providerBindings,
		plan.items.flatMap((item) =>
			item.itemKind === "licensed_quantity" && item.price ? fullBindings(item.price) : [],
		),
	);
}

function providerBindingIdentity(binding: CatalogProviderBindingIntent): string {
	return `${binding.provider}:${binding.channel}:${binding.productKey}`;
}

function validateFeature(feature: CatalogFeatureIntent): void {
	if (
		!Number.isInteger(feature.creditScale) ||
		feature.creditScale < 0 ||
		feature.creditScale > 9
	) {
		throw new InvalidRequestError(`Feature ${feature.key} creditScale must be between 0 and 9`);
	}
	if (feature.filterDimensions.length > 8) {
		throw new InvalidRequestError(`Feature ${feature.key} declares too many filter dimensions`);
	}
	if (feature.kind === "boolean" && (feature.meterKind !== null || feature.creditScale !== 0)) {
		throw new InvalidRequestError(`Boolean feature ${feature.key} cannot declare meter semantics`);
	}
	if (feature.kind === "metered" && feature.meterKind === null) {
		throw new InvalidRequestError(`Metered feature ${feature.key} requires meterKind`);
	}
}

async function calculateImpact(
	executor: QueryExecutor,
	projectId: string,
	parsed: ParsedCatalogIntent,
	capabilities: ProviderCapabilityLookup,
): Promise<CatalogImpact> {
	const catalog = parsed.canonical;
	const featureRows = await executeRows<{ key: string; active: boolean }>(
		executor,
		drizzleSql`SELECT key, active FROM features WHERE project_id = ${projectId}`,
	);
	const planRows = await executeRows<{ key: string; active: boolean }>(
		executor,
		drizzleSql`SELECT key, active FROM plans WHERE project_id = ${projectId}`,
	);
	const existingFeatures = new Set(featureRows.map(({ key }) => key));
	const existingPlans = new Set(planRows.map(({ key }) => key));
	const currentCatalog = await readCurrentCatalogIntent(executor, projectId, capabilities);
	const changedKeys = changedPlanKeys(currentCatalog, catalog);
	const planVersionsCreated = changedKeys.size;
	const currentTopups = new Map(
		(currentCatalog?.topups ?? []).map((topup) => [topup.key, stableJson(topup)]),
	);
	const currentGifts = new Map(
		(currentCatalog?.gifts ?? []).map((gift) => [gift.key, stableJson(gift)]),
	);
	const retiredFeatures = new Set(catalog.retiredFeatureKeys);
	const retiredPlans = new Set(catalog.retiredPlanKeys);
	const retiredTopups = new Set(catalog.retiredTopupKeys);
	const retiredGifts = new Set(catalog.retiredGiftKeys ?? []);
	// Subscriptions that keep the version they hold while their plan moves on: the live ones on a
	// plan this revision gives a new version or retires.
	const leftBehind = [
		...changedKeys,
		...planRows.filter(({ key, active }) => active && retiredPlans.has(key)).map(({ key }) => key),
	];
	const grandfathered =
		leftBehind.length === 0
			? null
			: await executeOne<{ count: number | string }>(
					executor,
					drizzleSql`
						SELECT count(*)::text AS count
						FROM subscriptions subscription
						JOIN plan_versions version
							ON version.project_id = subscription.project_id
							AND version.id = subscription.plan_version_id
						JOIN plans plan ON plan.project_id = version.project_id AND plan.id = version.plan_id
						WHERE subscription.project_id = ${projectId}
							AND plan.key IN (SELECT jsonb_array_elements_text(${jsonb(leftBehind)}))
							AND subscription.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
							AND (subscription.expires_at IS NULL OR subscription.expires_at > now())
					`,
				);
	const marksDefaultPlan = (intent: CanonicalCatalog | null) =>
		intent?.defaultPlan !== undefined && intent.defaultPlan !== null;
	// The accounts without a base plan: those the marked default plan covers, or, when this
	// publish removes the marker, those that lose it.
	const defaultPlanAccounts =
		!marksDefaultPlan(catalog) && !marksDefaultPlan(currentCatalog)
			? null
			: await executeOne<{ count: number | string }>(
					executor,
					drizzleSql`
						SELECT count(*)::text AS count
						FROM customers c
						WHERE c.project_id = ${projectId}
							AND NOT ${heldBasePlanSql(projectId, drizzleSql`c.id`)}
					`,
				);
	return {
		featuresCreated: catalog.features.filter(({ key }) => !existingFeatures.has(key)).length,
		featuresReused: catalog.features.filter(({ key }) => existingFeatures.has(key)).length,
		featuresRetired: featureRows.filter(({ key, active }) => active && retiredFeatures.has(key))
			.length,
		plansCreated: catalog.plans.filter(({ key }) => !existingPlans.has(key)).length,
		planVersionsCreated,
		plansRetired: planRows.filter(({ key, active }) => active && retiredPlans.has(key)).length,
		// Publish writes every top-up again; the ones that are new or changed are what it adds.
		topupOptionsCreated: catalog.topups.filter(
			(topup) => currentTopups.get(topup.key) !== stableJson(topup),
		).length,
		topupsRetired: [...currentTopups.keys()].filter((key) => retiredTopups.has(key)).length,
		giftOptionsCreated: (catalog.gifts ?? []).filter(
			(gift) => currentGifts.get(gift.key) !== stableJson(gift),
		).length,
		giftsRetired: [...currentGifts.keys()].filter((key) => retiredGifts.has(key)).length,
		providerBindingsValidated: parsed.working.plans
			.filter((plan) => changedKeys.has(plan.key))
			.reduce(
				(total, plan) => total + allPlanPriceBindings(plan).length,
				catalog.topups.reduce((total, topup) => total + topup.providerBindings.length, 0) +
					(catalog.gifts ?? []).reduce((total, gift) => total + gift.providerBindings.length, 0),
			),
		existingSubscriptionsGrandfathered: Number(grandfathered?.count ?? 0),
		defaultPlanAccounts: Number(defaultPlanAccounts?.count ?? 0),
	};
}

/**
 * The keys of the plans a publish gives a new version: those whose canonical form differs from the
 * published one. Comparing normalized canonical forms means optional defaults create
 * no version.
 */
function changedPlanKeys(
	currentCatalog: CanonicalCatalog | null,
	nextCatalog: CanonicalCatalog,
): Set<string> {
	const currentPlans = new Map(
		(currentCatalog?.plans ?? []).map((plan) => [plan.key, stableJson(plan)]),
	);
	return new Set(
		nextCatalog.plans
			.filter((plan) => currentPlans.get(plan.key) !== stableJson(plan))
			.map(({ key }) => key),
	);
}

async function validateCatalogLifecycle(
	executor: QueryExecutor,
	projectId: string,
	catalog: CanonicalCatalog,
	capabilities: ProviderCapabilityLookup,
): Promise<void> {
	const featureRows = await executeRows<{ key: string; active: boolean }>(
		executor,
		drizzleSql`SELECT key, active FROM features WHERE project_id = ${projectId}`,
	);
	const planRows = await executeRows<{ key: string; active: boolean }>(
		executor,
		drizzleSql`SELECT key, active FROM plans WHERE project_id = ${projectId}`,
	);
	const topupRows = await executeRows<{ key: string }>(
		executor,
		drizzleSql`SELECT DISTINCT key FROM topup_options WHERE project_id = ${projectId}`,
	);
	const activeFeatureKeys = new Set(catalog.features.map(({ key }) => key));
	const activePlanKeys = new Set(catalog.plans.map(({ key }) => key));
	const activeTopupKeys = new Set(catalog.topups.map(({ key }) => key));
	const activeGiftKeys = new Set((catalog.gifts ?? []).map(({ key }) => key));
	const retiredFeatureKeys = new Set(catalog.retiredFeatureKeys);
	const retiredPlanKeys = new Set(catalog.retiredPlanKeys);
	const retiredTopupKeys = new Set(catalog.retiredTopupKeys);
	const retiredGiftKeys = new Set(catalog.retiredGiftKeys ?? []);
	assertKnownRetirements(retiredFeatureKeys, new Set(featureRows.map(({ key }) => key)), "feature");
	assertKnownRetirements(retiredPlanKeys, new Set(planRows.map(({ key }) => key)), "plan");
	assertKnownRetirements(retiredTopupKeys, new Set(topupRows.map(({ key }) => key)), "top-up");
	// Only a retirement needs the gifts ever published; a catalog that retires none skips the read.
	if (retiredGiftKeys.size > 0) {
		const giftRows = await executeRows<{ key: string }>(
			executor,
			drizzleSql`SELECT DISTINCT key FROM gift_options WHERE project_id = ${projectId}`,
		);
		assertKnownRetirements(retiredGiftKeys, new Set(giftRows.map(({ key }) => key)), "gift");
	}
	for (const row of featureRows) {
		if (row.active && !activeFeatureKeys.has(row.key) && !retiredFeatureKeys.has(row.key)) {
			throw new InvalidRequestError(
				`Active feature ${row.key} must remain in the catalog or be explicitly retired`,
			);
		}
	}
	for (const row of planRows) {
		if (row.active && !activePlanKeys.has(row.key) && !retiredPlanKeys.has(row.key)) {
			throw new InvalidRequestError(
				`Active plan ${row.key} must remain in the catalog or be explicitly retired`,
			);
		}
	}
	const currentCatalog = await readCurrentCatalogIntent(executor, projectId, capabilities);
	for (const topup of currentCatalog?.topups ?? []) {
		if (!activeTopupKeys.has(topup.key) && !retiredTopupKeys.has(topup.key)) {
			throw new InvalidRequestError(
				`Active top-up ${topup.key} must remain in the catalog or be explicitly retired`,
			);
		}
	}
	for (const gift of currentCatalog?.gifts ?? []) {
		if (!activeGiftKeys.has(gift.key) && !retiredGiftKeys.has(gift.key)) {
			throw new InvalidRequestError(
				`Active gift ${gift.key} must remain in the catalog or be explicitly retired`,
			);
		}
	}
	assertScopesAgreeWithPinnedVersions(catalog, await readPinnedMeterLimits(executor, projectId));
	await assertRetiringFeaturesAreNotHeld(
		executor,
		projectId,
		featureRows
			.filter((row) => row.active && retiredFeatureKeys.has(row.key))
			.map(({ key }) => key),
	);
}

interface PinnedMeterLimit {
	plan_key: string;
	version: number;
	plan_kind: "base" | "addon";
	feature_key: string;
	scope: "account" | "entity";
	item_kind: "meter_limit" | "unlimited_usage";
	subscriptions: number | string;
}

/** The meter limits of every plan version live subscriptions are pinned to. */
function readPinnedMeterLimits(
	executor: QueryExecutor,
	projectId: string,
): Promise<PinnedMeterLimit[]> {
	return executeRows<PinnedMeterLimit>(
		executor,
		drizzleSql`
			SELECT
				plan.key AS plan_key,
				version.version,
				version.plan_kind,
				feature.key AS feature_key,
				CASE WHEN item.allocation_scope = 'entity' THEN 'entity' ELSE 'account' END AS scope,
				item.item_kind,
				pinned.subscriptions
			FROM plan_items item
			JOIN plan_versions version
				ON version.project_id = item.project_id AND version.id = item.plan_version_id
			JOIN plans plan ON plan.project_id = version.project_id AND plan.id = version.plan_id
			JOIN features feature ON feature.project_id = item.project_id AND feature.id = item.feature_id
			CROSS JOIN LATERAL (
				SELECT count(*)::integer AS subscriptions
				FROM subscriptions subscription
				WHERE subscription.project_id = version.project_id
					AND subscription.plan_version_id = version.id
					AND subscription.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
					AND (subscription.expires_at IS NULL OR subscription.expires_at > now())
			) pinned
			WHERE item.project_id = ${projectId}
				AND item.item_kind IN ('meter_limit', 'unlimited_usage')
				AND pinned.subscriptions > 0
			ORDER BY feature.key, plan.key, version.version
		`,
	);
}

/**
 * Refuses a meter limit that an account could hold together with a pinned plan version that caps
 * the same feature with another declared scope: an add-on with any other plan, or two add-ons of
 * different plans. Base plans are mutually exclusive, so two base plans may differ; and publishing
 * does not move pinned subscriptions, so their versions count until a catalog migration moves them
 * (PC-04).
 */
function assertScopesAgreeWithPinnedVersions(
	catalog: CanonicalCatalog,
	pinned: readonly PinnedMeterLimit[],
): void {
	for (const plan of catalog.plans) {
		for (const item of plan.items) {
			if (item.itemKind !== "meter_limit" && item.itemKind !== "unlimited_usage") continue;
			// An unlimited usage item declares no scope: it covers the account.
			const scope = item.itemKind === "unlimited_usage" ? "account" : meterLimitScopeOf(item);
			// Two unlimited sources have no cap to combine; any pair with a meter limit does.
			const conflict = pinned.find(
				(row) =>
					row.feature_key === item.featureKey &&
					row.plan_key !== plan.key &&
					row.scope !== scope &&
					!(item.itemKind === "unlimited_usage" && row.item_kind === "unlimited_usage") &&
					!(plan.kind === "base" && row.plan_kind === "base"),
			);
			if (conflict !== undefined) {
				throw new InvalidRequestError(
					`Meter limit ${item.featureKey} on plan ${plan.key} declares ${scope} scope, but ${conflict.subscriptions} subscriptions still use plan ${conflict.plan_key} version ${conflict.version}, which caps it with ${conflict.scope} scope and can be held together with it; migrate them or declare the same allocationScope`,
				);
			}
		}
	}
}

/** The preview's `scopeImpact`: declared scopes, and pinned versions left on another scope. */
async function calculateScopeImpact(
	executor: QueryExecutor,
	projectId: string,
	catalog: CanonicalCatalog,
): Promise<CatalogScopeImpact[]> {
	const pinned = await readPinnedMeterLimits(executor, projectId);
	const impact = new Map<string, CatalogScopeImpact>();
	for (const plan of catalog.plans) {
		for (const item of plan.items) {
			if (item.itemKind !== "meter_limit") continue;
			const entry = impact.get(item.featureKey) ?? {
				featureKey: item.featureKey,
				scopes: [],
				pinnedVersions: [],
			};
			entry.scopes.push({ plan: plan.key, scope: meterLimitScopeOf(item) });
			impact.set(item.featureKey, entry);
		}
	}
	for (const entry of impact.values()) {
		const declared = new Map(entry.scopes.map(({ plan, scope }) => [plan, scope]));
		entry.pinnedVersions = pinned
			.filter(
				(row) => row.feature_key === entry.featureKey && declared.get(row.plan_key) !== row.scope,
			)
			.map((row) => ({
				plan: row.plan_key,
				version: Number(row.version),
				scope: row.scope,
				subscriptions: Number(row.subscriptions),
			}));
	}
	return [...impact.values()];
}

function assertKnownRetirements(
	retiredKeys: Set<string>,
	knownKeys: Set<string>,
	label: string,
): void {
	const unknown = [...retiredKeys].find((key) => !knownKeys.has(key));
	if (unknown !== undefined) {
		throw new InvalidRequestError(`Cannot retire unknown ${label} ${unknown}`);
	}
}

async function readCurrentCatalogIntent(
	executor: QueryExecutor,
	projectId: string,
	capabilities: ProviderCapabilityLookup,
): Promise<CanonicalCatalog | null> {
	const row = await executeOne<{ intent: unknown }>(
		executor,
		drizzleSql`
			SELECT draft.intent
			FROM projects project
			JOIN catalog_revisions revision
				ON revision.project_id = project.id
				AND revision.id = project.published_catalog_revision_id
			JOIN catalog_drafts draft
				ON draft.project_id = revision.project_id
				AND draft.published_revision_id = revision.id
				AND draft.status = 'published'
			WHERE project.id = ${projectId}
		`,
	);
	return row === null ? null : decodeStoredIntent(row.intent, capabilities);
}

async function applyCatalogRetirements(
	executor: QueryExecutor,
	projectId: string,
	catalog: CatalogIntent,
): Promise<void> {
	const retiredPlanKeys = catalog.retiredPlanKeys ?? [];
	if (retiredPlanKeys.length > 0) {
		await executeRows(
			executor,
			drizzleSql`
				UPDATE plans
				SET active = false, updated_at = now()
				WHERE project_id = ${projectId}
					AND key IN (SELECT jsonb_array_elements_text(${jsonb(retiredPlanKeys)}))
				RETURNING id
			`,
		);
	}
	const retiredFeatureKeys = catalog.retiredFeatureKeys ?? [];
	if (retiredFeatureKeys.length > 0) {
		await executeRows(
			executor,
			drizzleSql`
				UPDATE features
				SET active = false, updated_at = now()
				WHERE project_id = ${projectId}
					AND key IN (SELECT jsonb_array_elements_text(${jsonb(retiredFeatureKeys)}))
				RETURNING id
			`,
		);
	}
}

async function publishFeatures(
	executor: QueryExecutor,
	projectId: string,
	features: CatalogFeatureIntent[],
): Promise<Map<string, string>> {
	const ids = new Map<string, string>();
	for (const feature of features) {
		const row = await executeOne<{ id: string | number | bigint }>(
			executor,
			drizzleSql`
				INSERT INTO features (
					project_id, key, name, kind, meter_kind, unit, credit_scale, filter_dimensions
				)
				VALUES (
					${projectId}, ${feature.key}, ${feature.name}, ${feature.kind},
					${feature.meterKind}, ${feature.unit}, ${feature.creditScale},
					ARRAY(SELECT jsonb_array_elements_text(${jsonb(feature.filterDimensions)}))
				)
				ON CONFLICT (project_id, key) DO UPDATE SET
					name = EXCLUDED.name,
					active = true,
					updated_at = now()
				WHERE features.kind = EXCLUDED.kind
					AND features.meter_kind IS NOT DISTINCT FROM EXCLUDED.meter_kind
					AND features.unit = EXCLUDED.unit
					AND features.credit_scale = EXCLUDED.credit_scale
					AND features.filter_dimensions = EXCLUDED.filter_dimensions
				RETURNING id
			`,
		);
		if (row === null) {
			throw new PersistenceConflictError(
				`Feature ${feature.key} changes immutable meter semantics`,
				"FEATURE_IDENTITY_CONFLICT",
			);
		}
		ids.set(feature.key, String(row.id));
	}
	return ids;
}

async function publishPlans(
	executor: QueryExecutor,
	projectId: string,
	revisionId: string,
	catalog: CatalogIntent,
	featureIds: Map<string, string>,
): Promise<{ versionIds: Map<string, string>; priceComponentIds: Map<string, string> }> {
	const versionIds = new Map<string, string>();
	const priceComponentIds = new Map<string, string>();
	for (const plan of catalog.plans) {
		const customerId = await resolveCustomPlanCustomerId(
			executor,
			projectId,
			plan.visibility ?? "public",
			plan.customerBillingAccountId ?? null,
		);
		const stablePlan = await executeOne<{ id: string | number | bigint }>(
			executor,
			drizzleSql`
				INSERT INTO plans (project_id, key, name)
				VALUES (${projectId}, ${plan.key}, ${plan.name})
				ON CONFLICT (project_id, key) DO UPDATE SET
					name = EXCLUDED.name,
					active = true,
					updated_at = now()
				RETURNING id
			`,
		);
		if (stablePlan === null) throw new Error(`Plan ${plan.key} could not be persisted`);
		const version = await executeOne<{ id: string | number | bigint }>(
			executor,
			drizzleSql`
				INSERT INTO plan_versions (
					project_id, plan_id, catalog_revision_id, version, status,
					currency, base_amount_minor, billing_interval, billing_interval_count, trial_days,
					plan_kind, tier_rank, trial_requires_payment_method, trial_end_behavior,
					upgrade_proration_behavior, downgrade_proration_behavior,
					visibility, customer_id
				)
				VALUES (
					${projectId}, ${String(stablePlan.id)}::bigint, ${revisionId}::bigint,
					${plan.version}, 'published', ${planVersionCurrency(plan)}, ${plan.baseAmountMinor},
					${plan.billingInterval}, ${plan.billingIntervalCount ?? 1}, ${plan.trialDays},
					${plan.kind ?? "base"},
					${plan.tierRank ?? 0}, ${plan.trialRequiresPaymentMethod ?? true},
					${plan.trialEndBehavior ?? "cancel"},
					${plan.upgradeProrationBehavior ?? "always_invoice"},
					${plan.downgradeProrationBehavior ?? "none"},
					${plan.visibility ?? "public"}, ${customerId}
				)
				ON CONFLICT (project_id, plan_id, version) DO NOTHING
				RETURNING id
			`,
		);
		if (version === null) {
			throw new PersistenceConflictError(
				`Plan ${plan.key} version ${plan.version} already exists`,
				"PLAN_VERSION_CONFLICT",
			);
		}
		const versionId = String(version.id);
		versionIds.set(plan.key, versionId);
		const planItemIds = new Map<string, string>();
		for (const item of plan.items) {
			const rolloverExpiry =
				item.rollover === undefined || item.rollover === null
					? undefined
					: rolloverExpiryCadence(item.rollover.expiry);
			const persistedItem = await executeOne<{ id: string | number | bigint }>(
				executor,
				drizzleSql`
					INSERT INTO plan_items (
						project_id, plan_version_id, feature_id, item_kind, quantity,
						reset_interval, reset_interval_count, expires_after_seconds, expiry_interval,
						expiry_interval_count, overage_policy,
						allocation_scope, rollover_enabled, rollover_max_quantity, rollover_expiry_mode,
						rollover_expiry_interval, rollover_expiry_interval_count
					)
					VALUES (
						${projectId}, ${versionId}::bigint, ${requireMap(featureIds, item.featureKey)}::bigint,
						${item.itemKind}, ${item.quantity}::numeric, ${item.resetInterval},
						${item.resetIntervalCount ?? 1}, ${item.expiresAfterSeconds},
						${item.expiryInterval ?? null}, ${item.expiryIntervalCount ?? 1}, ${item.overagePolicy},
						${item.allocationScope ?? "account"}, ${item.rollover !== null},
						${item.rollover?.maxQuantity ?? null}::numeric,
						${rolloverExpiry === undefined ? "none" : rolloverExpiry === null ? "forever" : "after"},
						${rolloverExpiry?.unit ?? null}, ${rolloverExpiry?.count ?? 1}
					)
					RETURNING id
				`,
			);
			if (persistedItem === null)
				throw new Error(`Plan item ${item.featureKey} could not be persisted`);
			planItemIds.set(item.featureKey, String(persistedItem.id));
		}
		const prices = [
			...(plan.basePrice === undefined || plan.basePrice === null
				? []
				: [{ price: plan.basePrice, componentKind: "base" as const, planItemId: null }]),
			...plan.items.flatMap((item) =>
				item.price === undefined || item.price === null
					? []
					: [
							{
								price: item.price,
								componentKind:
									item.itemKind === "licensed_quantity"
										? ("licensed" as const)
										: ("metered_overage" as const),
								planItemId: requireMap(planItemIds, item.featureKey),
								dimensions: catalog.features.find((f) => f.key === item.featureKey)?.dimensions,
							},
						],
			),
		];
		for (const component of prices) {
			const persistedPrice = await executeOne<{ id: string | number | bigint }>(
				executor,
				drizzleSql`
					INSERT INTO price_components (
						project_id, plan_version_id, plan_item_id, key, component_kind,
						charge_timing, currency, unit_amount_minor, billing_units,
						billing_interval, billing_interval_count, minimum_quantity, maximum_quantity,
						tax_behavior, pricing_model,threshold_amount_minor,rating_policy,price_book
					)
					VALUES (
						${projectId}, ${versionId}::bigint, ${component.planItemId}::bigint,
						${component.price.key}, ${component.componentKind},
						${component.componentKind === "metered_overage" ? "in_arrears" : "in_advance"},
						${component.price.currency}, ${component.price.unitAmountMinor},
						${component.price.billingUnits}::numeric, ${component.price.billingInterval},
						${component.price.billingIntervalCount ?? 1},
						${component.price.minimumQuantity}, ${component.price.maximumQuantity},
						${component.price.taxBehavior}, ${component.price.pricingModel ?? "flat"},${component.price.thresholdBilling?.amountMinor ?? null},${"dimensions" in component && component.dimensions?.length ? JSON.stringify({ dimensions: component.dimensions, multipliers: component.price.multipliers }) : null}::text::jsonb,${component.price.priceBook ? JSON.stringify(component.price.priceBook) : null}::text::jsonb
					)
					RETURNING id
				`,
			);
			if (persistedPrice === null)
				throw new Error(`Price ${component.price.key} could not be persisted`);
			priceComponentIds.set(`${plan.key}:${component.price.key}`, String(persistedPrice.id));
			for (const [ordinal, tier] of (component.price.tiers ?? []).entries()) {
				await executeOne(
					executor,
					drizzleSql`
						INSERT INTO price_tiers (
							project_id, price_component_id, ordinal, up_to_quantity,
							unit_amount_minor, flat_amount_minor
						)
						VALUES (
							${projectId}, ${String(persistedPrice.id)}::bigint, ${ordinal},
							${tier.upToQuantity}::numeric, ${tier.unitAmountMinor},
							${tier.flatAmountMinor ?? 0}
						)
						RETURNING id
					`,
				);
			}
		}
		for (const control of plan.controls ?? []) {
			await executeOne(
				executor,
				drizzleSql`
					INSERT INTO control_policies (
						project_id, source_type, plan_version_id, control_kind, feature_id,
						currency, limit_value, interval, interval_count, revision, created_by
					)
					VALUES (
						${projectId}, 'plan_default', ${versionId}::bigint, ${control.controlKind},
						${control.featureKey === null ? null : requireMap(featureIds, control.featureKey)}::bigint,
						${control.currency}, ${control.limitValue}::numeric, ${control.interval},
						${control.intervalCount ?? 1}, ${plan.version}, 'catalog'
					)
					RETURNING id
				`,
			);
		}
		await executeOne(
			executor,
			drizzleSql`
				UPDATE plans
				SET active_version_id = ${versionId}::bigint, updated_at = now()
				WHERE project_id = ${projectId} AND id = ${String(stablePlan.id)}::bigint
				RETURNING id
			`,
		);
	}
	return { versionIds, priceComponentIds };
}

/**
 * Queues one pass over the project's customers when the publish changed the default plan: its plan,
 * version or keys, or whether there is one. Accounts are moved in batches by the worker, never in
 * the publish transaction; a later change supersedes a pass still pending.
 */
async function scheduleDefaultPlanPass(
	executor: QueryExecutor,
	projectId: string,
	revisionId: string,
	previous: DefaultPlanTarget | null,
): Promise<void> {
	const next = await readDefaultPlanTarget(executor, projectId);
	if (sameDefaultPlanTarget(previous, next)) return;
	await executeRows(
		executor,
		drizzleSql`
			UPDATE default_plan_reconciliations
			SET status = 'superseded', updated_at = now()
			WHERE project_id = ${projectId} AND status = 'pending'
		`,
	);
	await executeOne(
		executor,
		drizzleSql`
			INSERT INTO default_plan_reconciliations (project_id, catalog_revision_id)
			VALUES (${projectId}, ${revisionId}::bigint)
			RETURNING id
		`,
	);
}

/** Records the revision's default plan; the plan row exists once its plans are published. */
async function publishDefaultPlan(
	executor: QueryExecutor,
	projectId: string,
	revisionId: string,
	catalog: CatalogIntent,
): Promise<void> {
	const marker = catalog.defaultPlan;
	if (marker === undefined || marker === null) return;
	const recorded = await executeOne<{ plan_id: string | number | bigint }>(
		executor,
		drizzleSql`
			INSERT INTO catalog_default_plans (project_id, catalog_revision_id, plan_id, entitlement_keys)
			SELECT
				${projectId},
				${revisionId}::bigint,
				plan.id,
				ARRAY(SELECT jsonb_array_elements_text(${jsonb(marker.entitlementKeys ?? [])}))
			FROM plans plan
			WHERE plan.project_id = ${projectId} AND plan.key = ${marker.planKey}
			RETURNING plan_id
		`,
	);
	if (recorded === null) throw new Error(`Default plan ${marker.planKey} was not published`);
}

async function publishRateCards(
	executor: QueryExecutor,
	projectId: string,
	revisionId: string,
	catalog: CatalogIntent,
	featureIds: Map<string, string>,
): Promise<void> {
	for (const entry of catalog.rateCards) {
		const persisted = await executeOne<{ id: string | number | bigint }>(
			executor,
			drizzleSql`
				INSERT INTO rate_card_entries (
					project_id, catalog_revision_id, meter_feature_id, wallet_feature_id,
					rate_per_unit, pricing_model, rating_policy
				)
				VALUES (
					${projectId}, ${revisionId}::bigint,
					${requireMap(featureIds, entry.meterFeatureKey)}::bigint,
					${requireMap(featureIds, entry.walletFeatureKey)}::bigint,
					${canonicalDecimal(entry.ratePerUnit, "ratePerUnit", 18)}::numeric,
					${entry.pricingModel ?? "flat"},
 ${catalog.features.find((f) => f.key === entry.meterFeatureKey)?.dimensions?.length ? JSON.stringify({ dimensions: catalog.features.find((f) => f.key === entry.meterFeatureKey)?.dimensions, rates: entry.rates, multipliers: entry.multipliers }) : null}::text::jsonb
				)
				RETURNING id
			`,
		);
		if (persisted === null) throw new Error("Rate-card entry could not be persisted");
		for (const [ordinal, tier] of (entry.tiers ?? []).entries()) {
			await executeOne(
				executor,
				drizzleSql`
					INSERT INTO rate_card_tiers (
						project_id, rate_card_entry_id, ordinal, up_to_quantity, rate_per_unit
					)
					VALUES (
						${projectId}, ${String(persisted.id)}::bigint, ${ordinal},
						${tier.upToQuantity}::numeric, ${tier.ratePerUnit}::numeric
					)
					RETURNING id
				`,
			);
		}
	}
}

async function resolveCustomPlanCustomerId(
	executor: QueryExecutor,
	projectId: string,
	visibility: "public" | "customer_specific",
	billingAccountId: string | null,
): Promise<string | null> {
	if (visibility === "public") return null;
	if (billingAccountId === null) throw new InvalidRequestError("Custom plan customer is required");
	const customer = await executeOne<{ id: string }>(
		executor,
		drizzleSql`
			SELECT id
			FROM customers
			WHERE project_id = ${projectId} AND billing_account_id = ${billingAccountId}
		`,
	);
	if (customer === null) {
		throw new InvalidRequestError(`Custom plan customer ${billingAccountId} was not found`);
	}
	return customer.id;
}

/** A binding the catalog cannot publish: its store product is missing, or sells something else. */
function bindingNotReady(message: string): BillingError {
	return new BillingError(message, "PROVIDER_BINDING_NOT_READY", 409, {
		classification: "persistence_conflict",
	});
}

/** What a store product sells, as the binding messages spell it. */
function describeSold(period: string | null, count: number): string {
	return isCadenceUnit(period)
		? `every ${describeCadence({ unit: period, count })}`
		: `${period ?? "no billing period"}`;
}

/**
 * The active subscription store product a plan-level binding names. A plan billed on a cadence
 * needs a product that sells that cadence: a provider prices its own products, so a yearly plan on
 * a monthly product would grant a year's allowance every month.
 */
async function resolvePlanBinding(
	executor: QueryExecutor,
	projectId: string,
	plan: Pick<CatalogPlanIntent, "key" | "billingInterval" | "billingIntervalCount">,
	binding: CatalogProviderBindingIntent,
): Promise<{ id: string }> {
	const label = `${binding.provider}/${binding.channel}/${binding.productKey}`;
	const storeProduct = await executeOne<{
		id: string;
		billing_period: string | null;
		billing_period_count: number;
	}>(
		executor,
		drizzleSql`
			SELECT sp.id, sp.billing_period, sp.billing_period_count
			FROM store_products sp
			JOIN products p ON p.project_id = sp.project_id AND p.id = sp.product_id
			WHERE sp.project_id = ${projectId}
				AND p.key = ${normalizedKey(binding.productKey, "provider product key")}
				AND sp.provider = ${binding.provider}
				AND sp.channel = ${binding.channel}
				AND sp.active = true
				AND p.active = true
				AND p.type = 'subscription'
 LIMIT 1
		`,
	);
	if (storeProduct === null) {
		throw bindingNotReady(
			`Provider binding ${label} for plan ${plan.key} is not ready: no active subscription product is mapped`,
		);
	}
	const billing = planBillingCadence(plan);
	if (
		billing !== null &&
		!(
			isCadenceUnit(storeProduct.billing_period) &&
			sameCadence(
				{ unit: storeProduct.billing_period, count: storeProduct.billing_period_count },
				billing,
			)
		)
	) {
		throw bindingNotReady(
			`Provider binding ${label} sells ${describeSold(storeProduct.billing_period, storeProduct.billing_period_count)} but plan ${plan.key} bills every ${describeCadence(billing)}`,
		);
	}
	return storeProduct;
}

async function publishProviderBindings(
	executor: QueryExecutor,
	projectId: string,
	revisionId: string,
	catalog: CatalogIntent,
	planVersionIds: Map<string, string>,
): Promise<void> {
	for (const plan of catalog.plans) {
		for (const binding of planProductBindings(plan)) {
			const storeProduct = await resolvePlanBinding(executor, projectId, plan, binding);
			await recordProviderAdoption(executor, {
				projectId,
				revisionId,
				provider: binding.provider,
				channel: binding.channel,
				action: "adopt_plan",
				storeProductId: storeProduct.id,
			});
			await executeOne(
				executor,
				drizzleSql`
					INSERT INTO provider_plan_bindings (
						project_id, plan_version_id, store_product_id, provider, channel, status
					)
					VALUES (
						${projectId}, ${requireMap(planVersionIds, plan.key)}::bigint,
						${storeProduct.id}, ${binding.provider}, ${binding.channel}, 'published'
					)
					ON CONFLICT (project_id, store_product_id) DO UPDATE SET
						plan_version_id = EXCLUDED.plan_version_id,
						provider = EXCLUDED.provider,
						channel = EXCLUDED.channel,
						status = 'published',
						error = NULL,
						updated_at = now()
					RETURNING id
				`,
			);
		}
	}
}

/** The active subscription store product a price binding names, which must sell that exact price. */
async function resolvePriceBinding(
	executor: QueryExecutor,
	projectId: string,
	plan: Pick<CatalogPlanIntent, "key">,
	price: CatalogPriceIntent,
	binding: CatalogProviderBindingIntent,
): Promise<{ id: string }> {
	const storeProduct = await executeOne<{
		id: string;
		price_amount: number | string | null;
		currency: string | null;
		billing_period: string | null;
		billing_period_count: number;
	}>(
		executor,
		drizzleSql`
			SELECT sp.id, sp.price_amount, sp.currency, sp.billing_period, sp.billing_period_count
			FROM store_products sp
			JOIN products p ON p.project_id = sp.project_id AND p.id = sp.product_id
			WHERE sp.project_id = ${projectId}
				AND p.key = ${binding.productKey} AND (${!price.priceBook} OR sp.external_price_id IS NOT NULL)
 AND sp.provider = ${binding.provider}
				AND sp.channel = ${binding.channel}
				AND sp.active = true
				AND p.active = true
				AND p.type = 'subscription'
			LIMIT 1
		`,
	);
	if (
		storeProduct === null ||
		(price.priceBook && storeProduct.price_amount === null) ||
		((price.pricingModel ?? "flat") === "flat" &&
			Number(storeProduct.price_amount) !== price.unitAmountMinor) ||
		storeProduct.currency?.toUpperCase() !== price.currency ||
		!isCadenceUnit(storeProduct.billing_period) ||
		!sameCadence(
			{ unit: storeProduct.billing_period, count: storeProduct.billing_period_count },
			priceBillingCadence(price),
		)
	) {
		throw bindingNotReady(
			`Price binding ${binding.provider}/${binding.channel}/${binding.productKey} does not match ${plan.key}/${price.key}`,
		);
	}
	return storeProduct;
}

/**
 * Refuses, before anything is stored, what the publish step would refuse against the database: a
 * preview must not promise a revision it cannot write. Only the plans the intent changes are
 * checked, as publish writes only those; features and top-ups are written every time.
 */
async function assertPublishable(
	executor: QueryExecutor,
	projectId: string,
	catalog: CatalogIntent,
	changedKeys: ReadonlySet<string>,
): Promise<void> {
	const changedPlans = catalog.plans.filter((plan) => changedKeys.has(plan.key));
	await assertFeatureIdentities(executor, projectId, catalog.features);
	await assertPlanVersionsAvailable(executor, projectId, changedPlans);
	for (const plan of changedPlans) {
		await resolveCustomPlanCustomerId(
			executor,
			projectId,
			plan.visibility ?? "public",
			plan.customerBillingAccountId ?? null,
		);
	}
	await assertPlanBindingsReady(executor, projectId, changedPlans);
	for (const topup of catalog.topups) {
		for (const binding of fullBindings(topup)) {
			await resolveTopupBinding(executor, projectId, topup, binding);
		}
	}
	for (const gift of catalog.gifts ?? []) {
		await resolveGiftPromotion(executor, projectId, gift);
		for (const binding of gift.providerBindings) {
			await resolveGiftBinding(executor, projectId, gift, binding);
		}
	}
}

/** Refuses a feature whose meter semantics differ from the stored feature of the same key. */
async function assertFeatureIdentities(
	executor: QueryExecutor,
	projectId: string,
	features: readonly CatalogFeatureIntent[],
): Promise<void> {
	if (features.length === 0) return;
	const stored = await executeRows<{
		key: string;
		kind: string;
		meter_kind: string | null;
		unit: string;
		credit_scale: number;
		filter_dimensions: string[];
	}>(
		executor,
		drizzleSql`
			SELECT key, kind, meter_kind, unit, credit_scale, filter_dimensions
			FROM features
			WHERE project_id = ${projectId}
				AND key IN (SELECT jsonb_array_elements_text(${jsonb(features.map(({ key }) => key))}))
		`,
	);
	const byKey = new Map(stored.map((row) => [row.key, row]));
	for (const feature of features) {
		const existing = byKey.get(feature.key);
		if (
			existing !== undefined &&
			!(
				existing.kind === feature.kind &&
				existing.meter_kind === feature.meterKind &&
				existing.unit === feature.unit &&
				Number(existing.credit_scale) === feature.creditScale &&
				stableJson(existing.filter_dimensions) === stableJson(feature.filterDimensions)
			)
		) {
			throw new PersistenceConflictError(
				`Feature ${feature.key} changes immutable meter semantics`,
				"FEATURE_IDENTITY_CONFLICT",
			);
		}
	}
}

/**
 * Refuses a changed plan that reuses a version number its plan already has, or takes one below a
 * version it has: the version just published becomes the active one, so a lower number would put
 * the plan's newest terms under an older-looking version.
 */
async function assertPlanVersionsAvailable(
	executor: QueryExecutor,
	projectId: string,
	plans: readonly CatalogPlanIntent[],
): Promise<void> {
	if (plans.length === 0) return;
	const rows = await executeRows<{ key: string; version: number }>(
		executor,
		drizzleSql`
			SELECT plan.key, version.version
			FROM plan_versions version
			JOIN plans plan ON plan.project_id = version.project_id AND plan.id = version.plan_id
			WHERE version.project_id = ${projectId}
				AND plan.key IN (SELECT jsonb_array_elements_text(${jsonb(plans.map(({ key }) => key))}))
		`,
	);
	const taken = new Set(rows.map((row) => `${row.key}:${Number(row.version)}`));
	const latest = new Map<string, number>();
	for (const row of rows) {
		latest.set(row.key, Math.max(latest.get(row.key) ?? 0, Number(row.version)));
	}
	for (const plan of plans) {
		if (taken.has(`${plan.key}:${plan.version}`)) {
			throw new PersistenceConflictError(
				`Plan ${plan.key} version ${plan.version} already exists`,
				"PLAN_VERSION_CONFLICT",
			);
		}
		const highest = latest.get(plan.key);
		if (highest !== undefined && plan.version < highest) {
			throw new PersistenceConflictError(
				`Plan ${plan.key} version ${plan.version} is below its latest version ${highest}; a changed plan takes a higher version`,
				"PLAN_VERSION_CONFLICT",
			);
		}
	}
}

/** The active consumable store product a top-up binding names. */
async function resolveTopupBinding(
	executor: QueryExecutor,
	projectId: string,
	topup: CatalogTopupIntent,
	binding: CatalogProviderBindingIntent,
): Promise<{ id: string }> {
	const alternate = topup.priceBook?.find((e) =>
		e.providerBindings.some((b) => providerBindingIdentity(b) === providerBindingIdentity(binding)),
	);
	const storeProduct = await executeOne<{ id: string }>(
		executor,
		drizzleSql`
 SELECT sp.id
 FROM store_products sp
			JOIN products p ON p.project_id = sp.project_id AND p.id = sp.product_id
			WHERE sp.project_id = ${projectId}
				AND p.key = ${binding.productKey}
				AND sp.provider = ${binding.provider}
				AND sp.channel = ${binding.channel}
				AND sp.active = true
				AND p.active = true
				AND p.type = 'consumable' AND (sp.channel <> 'web' OR ${alternate !== undefined} OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(${JSON.stringify(topup.priceBook ?? [])}::text::jsonb) b WHERE b->>'currency'=upper(sp.currency))) AND (${alternate?.currency ?? null}::text IS NULL OR (upper(sp.currency)=${alternate?.currency ?? null} AND sp.price_amount=${alternate?.unitAmountMinor ?? null} AND sp.external_price_id IS NOT NULL))
 LIMIT 1
		`,
	);
	if (storeProduct === null) {
		throw bindingNotReady(
			`Top-up binding ${binding.provider}/${binding.channel}/${binding.productKey} for top-up ${topup.key} is not ready: no active consumable product is mapped`,
		);
	}
	return storeProduct;
}

/**
 * Refuses, before anything is stored, a changed plan whose bindings publish would refuse: a preview
 * must not promise a revision the publish step cannot write.
 */
async function assertPlanBindingsReady(
	executor: QueryExecutor,
	projectId: string,
	plans: readonly CatalogPlanIntent[],
): Promise<void> {
	for (const plan of plans) {
		for (const binding of planProductBindings(plan)) {
			await resolvePlanBinding(executor, projectId, plan, binding);
		}
		const prices = [
			...(plan.basePrice === undefined || plan.basePrice === null ? [] : [plan.basePrice]),
			...plan.items.flatMap((item) =>
				item.price === undefined || item.price === null ? [] : [item.price],
			),
		];
		for (const price of prices) {
			for (const binding of price.providerBindings) {
				await resolvePriceBinding(executor, projectId, plan, price, binding);
			}
			for (const alt of price.priceBook ?? [])
				for (const binding of alt.providerBindings)
					await resolvePriceBinding(
						executor,
						projectId,
						plan,
						{ ...price, currency: alt.currency, unitAmountMinor: alt.unitAmountMinor },
						binding,
					);
		}
	}
}

async function publishProviderPriceBindings(
	executor: QueryExecutor,
	projectId: string,
	revisionId: string,
	catalog: CatalogIntent,
	priceComponentIds: Map<string, string>,
): Promise<void> {
	for (const plan of catalog.plans) {
		const prices = [
			...(plan.basePrice === undefined || plan.basePrice === null ? [] : [plan.basePrice]),
			...plan.items.flatMap((item) =>
				item.price === undefined || item.price === null ? [] : [item.price],
			),
		];
		for (const price of prices) {
			for (const variant of [
				price,
				...(price.priceBook ?? []).map((entry) => ({ ...price, ...entry, tiers: price.tiers })),
			])
				for (const binding of variant.providerBindings) {
					const storeProduct = await resolvePriceBinding(
						executor,
						projectId,
						plan,
						variant,
						binding,
					);
					await recordProviderAdoption(executor, {
						projectId,
						revisionId,
						provider: binding.provider,
						channel: binding.channel,
						action: "adopt_price",
						storeProductId: storeProduct.id,
					});
					await executeOne(
						executor,
						drizzleSql`
						INSERT INTO provider_price_bindings (
 book_currency,							project_id, price_component_id, store_product_id, provider, channel, status
						)
						VALUES (
							${variant === price ? "" : variant.currency},${projectId}, ${requireMap(priceComponentIds, `${plan.key}:${price.key}`)}::bigint,
							${storeProduct.id}, ${binding.provider}, ${binding.channel}, 'published'
						)
						RETURNING id
					`,
					);
				}
		}
	}
}

async function publishTopupOptions(
	executor: QueryExecutor,
	projectId: string,
	revisionId: string,
	catalog: CatalogIntent,
	featureIds: Map<string, string>,
): Promise<Map<string, string>> {
	const ids = new Map<string, string>();
	for (const topup of catalog.topups) {
		const row = await executeOne<{ id: string | number | bigint }>(
			executor,
			drizzleSql`
				INSERT INTO topup_options (
 price_book, project_id,
					catalog_revision_id,
					key,
					feature_id,
					quantity,
					expires_after_seconds,
					expiry_interval,
					expiry_interval_count
				)
				VALUES (
					${topup.priceBook ? JSON.stringify(topup.priceBook) : null}::text::jsonb,${projectId},
					${revisionId}::bigint,
					${topup.key},
					${requireMap(featureIds, topup.featureKey)}::bigint,
					${topup.quantity}::numeric,
					${topup.expiresAfterSeconds},
					${topup.expiryInterval ?? null},
					${topup.expiryIntervalCount ?? 1}
				)
				RETURNING id
			`,
		);
		if (row === null) throw new Error(`Top-up ${topup.key} could not be persisted`);
		ids.set(topup.key, String(row.id));
	}
	return ids;
}

async function publishTopupProviderBindings(
	executor: QueryExecutor,
	projectId: string,
	revisionId: string,
	catalog: CatalogIntent,
	topupOptionIds: Map<string, string>,
): Promise<void> {
	for (const topup of catalog.topups) {
		for (const binding of fullBindings(topup)) {
			const storeProduct = await resolveTopupBinding(executor, projectId, topup, binding);
			await recordProviderAdoption(executor, {
				projectId,
				revisionId,
				provider: binding.provider,
				channel: binding.channel,
				action: "adopt_topup",
				storeProductId: storeProduct.id,
			});
			await executeOne(
				executor,
				drizzleSql`
					INSERT INTO provider_topup_bindings (
						project_id, topup_option_id, store_product_id, provider, channel, status
					)
					VALUES (
						${projectId}, ${requireMap(topupOptionIds, topup.key)}::bigint,
						${storeProduct.id}, ${binding.provider}, ${binding.channel}, 'published'
					)
					ON CONFLICT (project_id, store_product_id) DO UPDATE SET
						topup_option_id = EXCLUDED.topup_option_id,
						provider = EXCLUDED.provider,
						channel = EXCLUDED.channel,
						status = 'published',
						error = NULL,
						updated_at = now()
					RETURNING id
				`,
			);
		}
	}
}

/**
 * The promotion a gift sells codes for: it exists, is active and gives a plan. Promotions live
 * outside the catalog and are not versioned, so this reads the database at preview and again at
 * publish, like a binding.
 */
async function resolveGiftPromotion(
	executor: QueryExecutor,
	projectId: string,
	gift: Pick<CatalogGiftIntent, "key" | "promotionKey">,
): Promise<{ id: string }> {
	const promotion = await executeOne<{ id: string; effect_kind: string; status: string }>(
		executor,
		drizzleSql`
			SELECT id, effect_kind, status
			FROM promotions
			WHERE project_id = ${projectId} AND key = ${gift.promotionKey}
		`,
	);
	if (promotion === null) {
		throw new InvalidRequestError(
			`Gift ${gift.key} names promotion ${gift.promotionKey}, which does not exist`,
		);
	}
	if (promotion.effect_kind !== "plan_grant") {
		throw new InvalidRequestError(
			`Gift ${gift.key} must name a plan_grant promotion; ${gift.promotionKey} is ${promotion.effect_kind}`,
		);
	}
	if (promotion.status !== "active") {
		throw new InvalidRequestError(
			`Gift ${gift.key} names promotion ${gift.promotionKey}, which is archived`,
		);
	}
	return { id: promotion.id };
}

/**
 * The active store product a gift binding names. A gift is a consumable that carries no credits,
 * which is what tells it from a top-up product.
 */
async function resolveGiftBinding(
	executor: QueryExecutor,
	projectId: string,
	gift: Pick<CatalogGiftIntent, "key">,
	binding: CatalogProviderBindingIntent,
): Promise<{ id: string }> {
	const storeProduct = await executeOne<{ id: string }>(
		executor,
		drizzleSql`
			SELECT sp.id
			FROM store_products sp
			JOIN products p ON p.project_id = sp.project_id AND p.id = sp.product_id
			WHERE sp.project_id = ${projectId}
				AND p.key = ${binding.productKey}
				AND sp.provider = ${binding.provider}
				AND sp.channel = ${binding.channel}
				AND sp.active = true
				AND p.active = true
				AND p.type = 'consumable'
				AND p.credit_amount = 0
			LIMIT 1
		`,
	);
	if (storeProduct === null) {
		throw bindingNotReady(
			`Gift binding ${binding.provider}/${binding.channel}/${binding.productKey} for gift ${gift.key} is not ready: no active credit-free consumable product is mapped`,
		);
	}
	return storeProduct;
}

async function publishGiftOptions(
	executor: QueryExecutor,
	projectId: string,
	revisionId: string,
	catalog: CatalogIntent,
): Promise<Map<string, string>> {
	const ids = new Map<string, string>();
	for (const gift of catalog.gifts ?? []) {
		const promotion = await resolveGiftPromotion(executor, projectId, gift);
		const row = await executeOne<{ id: string | number | bigint }>(
			executor,
			drizzleSql`
				INSERT INTO gift_options (
					project_id, catalog_revision_id, key, name, promotion_id, code_count, code_valid_days
				)
				VALUES (
					${projectId}, ${revisionId}::bigint, ${gift.key}, ${gift.name}, ${promotion.id}::uuid,
					${gift.codeCount}, ${gift.codeValidDays}
				)
				RETURNING id
			`,
		);
		if (row === null) throw new Error(`Gift ${gift.key} could not be persisted`);
		ids.set(gift.key, String(row.id));
	}
	return ids;
}

async function publishGiftProviderBindings(
	executor: QueryExecutor,
	projectId: string,
	revisionId: string,
	catalog: CatalogIntent,
	giftOptionIds: Map<string, string>,
): Promise<void> {
	for (const gift of catalog.gifts ?? []) {
		for (const binding of gift.providerBindings) {
			const storeProduct = await resolveGiftBinding(executor, projectId, gift, binding);
			await recordProviderAdoption(executor, {
				projectId,
				revisionId,
				provider: binding.provider,
				channel: binding.channel,
				action: "adopt_gift",
				storeProductId: storeProduct.id,
			});
			await executeOne(
				executor,
				drizzleSql`
					INSERT INTO provider_gift_bindings (
						project_id, gift_option_id, store_product_id, provider, channel, status
					)
					VALUES (
						${projectId}, ${requireMap(giftOptionIds, gift.key)}::bigint,
						${storeProduct.id}, ${binding.provider}, ${binding.channel}, 'published'
					)
					ON CONFLICT (project_id, store_product_id) DO UPDATE SET
						gift_option_id = EXCLUDED.gift_option_id,
						provider = EXCLUDED.provider,
						channel = EXCLUDED.channel,
						status = 'published',
						error = NULL,
						updated_at = now()
					RETURNING id
				`,
			);
		}
	}
}

async function recordProviderAdoption(
	executor: QueryExecutor,
	input: {
		projectId: string;
		revisionId: string;
		provider: BillingProvider;
		channel: "ios" | "android" | "web";
		action: "adopt_plan" | "adopt_topup" | "adopt_gift" | "adopt_price";
		storeProductId: string;
	},
): Promise<void> {
	const operationKey = [
		"catalog",
		input.revisionId,
		input.action,
		input.provider,
		input.channel,
		input.storeProductId,
	].join(":");
	await executeOne(
		executor,
		drizzleSql`
			INSERT INTO catalog_provider_operations (
				project_id,
				catalog_revision_id,
				provider,
				channel,
				action,
				operation_key,
				store_product_id,
				status,
				attempts,
				completed_at
			)
			VALUES (
				${input.projectId},
				${input.revisionId}::bigint,
				${input.provider},
				${input.channel},
				${input.action},
				${operationKey},
				${input.storeProductId},
				'ready',
				1,
				now()
			)
			RETURNING id
		`,
	);
}

async function readPublishedResult(
	executor: QueryExecutor,
	projectId: string,
	revisionId: string,
	duplicate: boolean,
): Promise<CatalogPublishResult> {
	const row = await executeOne<{
		revision: number;
		intent_hash: string;
		published_at: Date | string;
		metadata: { impact?: CatalogImpact };
	}>(
		executor,
		drizzleSql`
			SELECT revision, intent_hash, published_at, metadata
			FROM catalog_revisions
			WHERE project_id = ${projectId} AND id = ${revisionId}::bigint
		`,
	);
	if (row === null || row.published_at === null) throw new Error("Published catalog was not found");
	return {
		revisionId,
		revision: row.revision,
		intentHash: row.intent_hash,
		publishedAt: toIso(row.published_at),
		duplicate,
		// A revision published before a field existed replays it as zero.
		impact: {
			featuresCreated: 0,
			featuresReused: 0,
			featuresRetired: 0,
			plansCreated: 0,
			planVersionsCreated: 0,
			plansRetired: 0,
			topupOptionsCreated: 0,
			topupsRetired: 0,
			giftOptionsCreated: 0,
			giftsRetired: 0,
			providerBindingsValidated: 0,
			existingSubscriptionsGrandfathered: 0,
			defaultPlanAccounts: 0,
			...row.metadata.impact,
		},
	};
}

function normalizedKey(value: string, field: string): string {
	const normalized = value.trim();
	if (!/^[a-z][a-z0-9_:-]{0,119}$/.test(normalized)) {
		throw new InvalidRequestError(`${field} must be a lowercase stable key`);
	}
	return normalized;
}

function requiredText(value: string, field: string, max: number): string {
	const normalized = value.trim();
	if (normalized === "" || normalized.length > max) {
		throw new InvalidRequestError(`${field} must contain between 1 and ${max} characters`);
	}
	return normalized;
}

function requireActor(value: string): string {
	return requiredText(value, "actor", 200);
}

function assertUnique(values: string[], field: string): void {
	if (new Set(values).size !== values.length) {
		throw new InvalidRequestError(`Duplicate ${field} values are not allowed`);
	}
}

/** A meter limit's declared scope: `entity`, or the account by default. */
function meterLimitScopeOf(item: { allocationScope?: string | null }): "account" | "entity" {
	return item.allocationScope === "entity" ? "entity" : "account";
}

function requireMap(map: Map<string, string>, key: string): string {
	const value = map.get(key);
	if (value === undefined) throw new Error(`Catalog reference ${key} was not resolved`);
	return value;
}

/**
 * Refuses meter limits that could not add up. An add-on's meter limit adds its quantity to the
 * account's other limits on the feature within one window, and any base plan can hold any add-on,
 * so once an add-on limits a feature every meter limit on it must be a hard cap with one reset and
 * one declared scope. Postpaid overage is invoiced against one item's own quantity and so never
 * sums, and an account cap and an entity cap have no agreed combination (PC-04).
 *
 * Unlimited usage lifts hard caps only: a postpaid limit has no cap to lift, so an unlimited item and
 * a postpaid limit that an account could hold together, because one of them is on an add-on, are
 * refused. An unlimited item lifts only a cap of its own declared scope, so one that an account could
 * hold together with a meter limit of another scope is a mixed scope and is refused too.
 */
function assertMeterLimitsCombine(
	plans: ReadonlyArray<{
		key: string;
		kind: "base" | "addon";
		items: ReadonlyArray<{
			featureKey: string;
			itemKind: string;
			overagePolicy: "blocked" | "allowed";
			resetInterval: string | null;
			resetIntervalCount: number | null;
			allocationScope?: string | null;
		}>;
	}>,
): void {
	const limits = plans.flatMap((plan) =>
		plan.items.filter((item) => item.itemKind === "meter_limit").map((item) => ({ plan, item })),
	);
	const unlimited = plans.flatMap((plan) =>
		plan.items
			.filter((item) => item.itemKind === "unlimited_usage")
			.map((item) => ({ plan, item })),
	);
	for (const { plan, item } of unlimited) {
		const postpaid = limits.find(
			(limit) =>
				limit.item.featureKey === item.featureKey &&
				limit.item.overagePolicy === "allowed" &&
				(plan.kind === "addon" || limit.plan.kind === "addon"),
		);
		if (postpaid !== undefined) {
			throw new InvalidRequestError(
				`Plan ${postpaid.plan.key} cannot allow postpaid overage on ${item.featureKey}, because plan ${plan.key} grants unlimited usage of it; unlimited usage lifts hard caps only`,
			);
		}
		const otherScope = limits.find(
			(limit) =>
				limit.item.featureKey === item.featureKey &&
				meterLimitScopeOf(limit.item) !== meterLimitScopeOf(item) &&
				(plan.kind === "addon" || limit.plan.kind === "addon"),
		);
		if (otherScope !== undefined) {
			throw new InvalidRequestError(
				`Unlimited usage of ${item.featureKey} on plan ${plan.key} declares ${meterLimitScopeOf(item)} scope, but plan ${otherScope.plan.key} caps it with ${meterLimitScopeOf(otherScope.item)} scope and can be held together with it; declare the same allocationScope`,
			);
		}
	}
	for (const featureKey of new Set(limits.map(({ item }) => item.featureKey))) {
		const onFeature = limits.filter(({ item }) => item.featureKey === featureKey);
		const [first] = onFeature;
		if (first === undefined || onFeature.length < 2) continue;
		if (!onFeature.some(({ plan }) => plan.kind === "addon")) continue;
		const scopes = new Set(onFeature.map(({ item }) => meterLimitScopeOf(item)));
		if (scopes.size > 1) {
			throw new InvalidRequestError(
				`Meter limits on ${featureKey} must all declare the same allocationScope, because add-on ${
					onFeature.find(({ plan }) => plan.kind === "addon")?.plan.key
				} can be held together with them`,
			);
		}
		const combinable = onFeature.every(
			({ item }) =>
				item.overagePolicy === "blocked" &&
				isCadenceUnit(item.resetInterval) &&
				isCadenceUnit(first.item.resetInterval) &&
				sameCadence(
					{ unit: item.resetInterval, count: item.resetIntervalCount ?? 1 },
					{ unit: first.item.resetInterval, count: first.item.resetIntervalCount ?? 1 },
				),
		);
		if (!combinable) {
			throw new InvalidRequestError(
				`Meter limits on ${featureKey} must all be blocked caps with the same reset, because add-on ${
					onFeature.find(({ plan }) => plan.kind === "addon")?.plan.key
				} adds to them`,
			);
		}
	}
}
