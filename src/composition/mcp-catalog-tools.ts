export const maxCatalogComparisonKeys = 20;
export const maxCatalogBindingChanges = 10;
export const maxCatalogBindingsPerChange = 5;

export interface PublishedCatalogSnapshot {
	readonly revisionId: string | null;
	readonly revision: number | null;
	readonly intentHash: string | null;
	readonly publishedAt: string | null;
	readonly catalog: unknown;
}

export interface CatalogRevisionSummary {
	readonly revisionId: string | null;
	readonly revision: number | null;
	readonly intentHash: string | null;
	readonly publishedAt: string | null;
	readonly hasCatalog: boolean;
}

export interface CatalogKeyDiff {
	readonly added: readonly string[];
	readonly removed: readonly string[];
	readonly changed: readonly string[];
	readonly truncated: boolean;
}

export interface CatalogRetirementDiff {
	readonly added: readonly string[];
	readonly removed: readonly string[];
	readonly truncated: boolean;
}

export interface CatalogBindingChange {
	readonly kind: CatalogKind;
	readonly key: string;
	readonly added: readonly string[];
	readonly removed: readonly string[];
	readonly truncated: boolean;
}

export type CatalogKind = "features" | "plans" | "topups" | "gifts" | "rateCards";
const catalogKinds: readonly CatalogKind[] = ["features", "plans", "topups", "gifts", "rateCards"];
const retirementFields = [
	["features", "retiredFeatureKeys"],
	["plans", "retiredPlanKeys"],
	["topups", "retiredTopupKeys"],
	["gifts", "retiredGiftKeys"],
] as const;

export interface CatalogComparison {
	readonly projectKey: string;
	readonly sandbox: CatalogRevisionSummary;
	readonly production: CatalogRevisionSummary;
	readonly identical: boolean;
	readonly defaultPlan: {
		readonly sandbox: unknown;
		readonly production: unknown;
		readonly changed: boolean;
	};
	readonly changes: Readonly<Record<CatalogKind, CatalogKeyDiff>>;
	readonly retirements: Readonly<
		Record<(typeof retirementFields)[number][0], CatalogRetirementDiff>
	>;
	readonly bindingChanges: readonly CatalogBindingChange[];
	readonly bindingChangesTruncated: boolean;
	readonly limits: {
		readonly maxKeysPerList: number;
		readonly maxBindingChanges: number;
		readonly maxBindingsPerChange: number;
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRevision(value: unknown): number | null | undefined {
	if (value === null) return null;
	if (typeof value === "number")
		return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
	if (typeof value === "bigint")
		return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
	if (typeof value === "string" && /^\d{1,16}$/u.test(value)) {
		const parsed = Number(value);
		return Number.isSafeInteger(parsed) ? parsed : undefined;
	}
	return undefined;
}

/** Validates the small published-catalog envelope before any diff or revision use. */
export function normalizePublishedCatalogSnapshot(value: unknown): PublishedCatalogSnapshot | null {
	if (!isRecord(value)) return null;
	const revisionId =
		value.revisionId === null
			? null
			: typeof value.revisionId === "string"
				? value.revisionId
				: undefined;
	const revision = normalizeRevision(value.revision);
	const intentHash =
		value.intentHash === null
			? null
			: typeof value.intentHash === "string"
				? value.intentHash
				: undefined;
	const publishedAt =
		value.publishedAt === null
			? null
			: typeof value.publishedAt === "string"
				? value.publishedAt
				: undefined;
	const catalog =
		value.catalog === null ? null : isRecord(value.catalog) ? value.catalog : undefined;
	if (
		revisionId === undefined ||
		revision === undefined ||
		intentHash === undefined ||
		publishedAt === undefined ||
		catalog === undefined
	)
		return null;
	return { revisionId, revision, intentHash, publishedAt, catalog };
}

export function publishedCatalogSummary(
	snapshot: PublishedCatalogSnapshot,
): CatalogRevisionSummary {
	return {
		revisionId: snapshot.revisionId,
		revision: snapshot.revision,
		intentHash: snapshot.intentHash,
		publishedAt: snapshot.publishedAt,
		hasCatalog: snapshot.catalog !== null,
	};
}

const unsafeKeys = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Strips every provider binding from a promotion preview. Provider product and price identifiers
 * belong to one environment and must be remapped in the browser against the target environment.
 */
export function nonBindingCatalogPreview(catalog: unknown, depth = 0): unknown {
	if (depth > 64) return null;
	if (Array.isArray(catalog))
		return catalog.map((item) => nonBindingCatalogPreview(item, depth + 1));
	if (!isRecord(catalog)) return catalog;
	const output: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(catalog)) {
		if (unsafeKeys.has(key)) continue;
		output[key] = key === "providerBindings" ? [] : nonBindingCatalogPreview(value, depth + 1);
	}
	return output;
}

function canonicalValue(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(canonicalValue).join(",")}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.sort()
		.filter((key) => record[key] !== undefined)
		.map((key) => `${JSON.stringify(key)}:${canonicalValue(record[key])}`)
		.join(",")}}`;
}

function entriesOf(catalog: unknown, kind: CatalogKind): readonly unknown[] {
	if (!isRecord(catalog)) return [];
	const entries = catalog[kind];
	return Array.isArray(entries) ? entries : [];
}

function entryKey(kind: CatalogKind, entry: unknown): string | null {
	if (!isRecord(entry)) return null;
	const key = kind === "rateCards" ? entry.meterFeatureKey : entry.key;
	return typeof key === "string" && key.length > 0 ? key : null;
}

function keyedEntries(catalog: unknown, kind: CatalogKind): Map<string, unknown> {
	const indexed = new Map<string, unknown>();
	for (const entry of entriesOf(catalog, kind)) {
		const key = entryKey(kind, entry);
		if (key !== null) indexed.set(key, entry);
	}
	return indexed;
}

function boundedStrings(
	values: readonly string[],
	limit: number,
): {
	readonly items: readonly string[];
	readonly truncated: boolean;
} {
	const sorted = [...new Set(values)].sort();
	return {
		items: sorted.slice(0, limit),
		truncated: sorted.length > limit,
	};
}

function diffKeyMaps(
	left: ReadonlyMap<string, unknown>,
	right: ReadonlyMap<string, unknown>,
	limit: number,
): CatalogKeyDiff {
	const added: string[] = [];
	const removed: string[] = [];
	const changed: string[] = [];
	for (const key of right.keys()) if (!left.has(key)) added.push(key);
	for (const key of left.keys()) if (!right.has(key)) removed.push(key);
	for (const [key, leftValue] of left) {
		if (right.has(key) && canonicalValue(leftValue) !== canonicalValue(right.get(key))) {
			changed.push(key);
		}
	}
	const addedBounded = boundedStrings(added, limit);
	const removedBounded = boundedStrings(removed, limit);
	const changedBounded = boundedStrings(changed, limit);
	return {
		added: addedBounded.items,
		removed: removedBounded.items,
		changed: changedBounded.items,
		truncated: addedBounded.truncated || removedBounded.truncated || changedBounded.truncated,
	};
}

function stringSet(values: unknown): string[] {
	if (!Array.isArray(values)) return [];
	return values.filter((value): value is string => typeof value === "string");
}

function diffRetirement(left: unknown, right: unknown, limit: number): CatalogRetirementDiff {
	const leftSet = new Set(stringSet(left));
	const rightSet = new Set(stringSet(right));
	const added = [...rightSet].filter((key) => !leftSet.has(key));
	const removed = [...leftSet].filter((key) => !rightSet.has(key));
	const addedBounded = boundedStrings(added, limit);
	const removedBounded = boundedStrings(removed, limit);
	return {
		added: addedBounded.items,
		removed: removedBounded.items,
		truncated: addedBounded.truncated || removedBounded.truncated,
	};
}

function bindingIdentities(value: unknown): string[] {
	const identities = new Set<string>();
	const visit = (current: unknown, depth: number): void => {
		if (depth > 64 || current === null || typeof current !== "object") return;
		if (Array.isArray(current)) {
			for (const item of current) visit(item, depth + 1);
			return;
		}
		for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
			if (key === "providerBindings" && Array.isArray(child)) {
				for (const binding of child) {
					if (
						isRecord(binding) &&
						typeof binding.provider === "string" &&
						typeof binding.channel === "string" &&
						typeof binding.productKey === "string"
					) {
						identities.add(`${binding.provider}:${binding.channel}:${binding.productKey}`);
					}
				}
				continue;
			}
			visit(child, depth + 1);
		}
	};
	visit(value, 0);
	return [...identities].sort();
}

function bindingChangesFor(
	left: unknown,
	right: unknown,
): {
	readonly changes: CatalogBindingChange[];
	readonly truncated: boolean;
} {
	let truncated = false;
	const all: CatalogBindingChange[] = [];
	for (const kind of catalogKinds) {
		const leftEntries = keyedEntries(left, kind);
		const rightEntries = keyedEntries(right, kind);
		const keys = new Set([...leftEntries.keys(), ...rightEntries.keys()]);
		for (const key of [...keys].sort()) {
			const leftIds = new Set(leftEntries.has(key) ? bindingIdentities(leftEntries.get(key)) : []);
			const rightIds = new Set(
				rightEntries.has(key) ? bindingIdentities(rightEntries.get(key)) : [],
			);
			const added = boundedStrings(
				[...rightIds].filter((identity) => !leftIds.has(identity)),
				maxCatalogBindingsPerChange,
			);
			const removed = boundedStrings(
				[...leftIds].filter((identity) => !rightIds.has(identity)),
				maxCatalogBindingsPerChange,
			);
			if (
				added.items.length === 0 &&
				removed.items.length === 0 &&
				!added.truncated &&
				!removed.truncated
			)
				continue;
			truncated ||= added.truncated || removed.truncated;
			all.push({
				kind,
				key,
				added: added.items,
				removed: removed.items,
				truncated: added.truncated || removed.truncated,
			});
		}
	}
	if (all.length > maxCatalogBindingChanges) {
		truncated = true;
		return { changes: all.slice(0, maxCatalogBindingChanges), truncated };
	}
	return { changes: all, truncated };
}

/** Compares the authorized sandbox published catalog with the production published catalog. */
export function comparePublishedCatalogs(input: {
	readonly projectKey: string;
	readonly sandbox: PublishedCatalogSnapshot;
	readonly production: PublishedCatalogSnapshot;
}): CatalogComparison {
	const left = input.sandbox.catalog;
	const right = input.production.catalog;
	const changes = Object.fromEntries(
		catalogKinds.map((kind) => [
			kind,
			diffKeyMaps(keyedEntries(left, kind), keyedEntries(right, kind), maxCatalogComparisonKeys),
		]),
	) as Record<CatalogKind, CatalogKeyDiff>;
	const retirements = Object.fromEntries(
		retirementFields.map(([kind, field]) => [
			kind,
			diffRetirement(
				isRecord(left) ? left[field] : undefined,
				isRecord(right) ? right[field] : undefined,
				maxCatalogComparisonKeys,
			),
		]),
	) as Record<(typeof retirementFields)[number][0], CatalogRetirementDiff>;
	const sandboxDefault = isRecord(left) ? (left.defaultPlan ?? null) : null;
	const productionDefault = isRecord(right) ? (right.defaultPlan ?? null) : null;
	const bindings = bindingChangesFor(left, right);
	const identical =
		left === null && right === null
			? true
			: left === null || right === null
				? false
				: canonicalValue(left) === canonicalValue(right);
	return {
		projectKey: input.projectKey,
		sandbox: publishedCatalogSummary(input.sandbox),
		production: publishedCatalogSummary(input.production),
		identical,
		defaultPlan: {
			sandbox: sandboxDefault,
			production: productionDefault,
			changed: canonicalValue(sandboxDefault) !== canonicalValue(productionDefault),
		},
		changes,
		retirements,
		bindingChanges: bindings.changes,
		bindingChangesTruncated: bindings.truncated,
		limits: {
			maxKeysPerList: maxCatalogComparisonKeys,
			maxBindingChanges: maxCatalogBindingChanges,
			maxBindingsPerChange: maxCatalogBindingsPerChange,
		},
	};
}
