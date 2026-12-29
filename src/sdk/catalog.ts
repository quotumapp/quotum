import type { AuthoredCatalogIntent, AuthoredPlanIntent } from "../catalog/types";

/** Types a canonical catalog-as-code file with optional authoring defaults. */
export function defineCatalog<T extends AuthoredCatalogIntent>(catalog: T): T {
	return catalog;
}

/** Materialize an independent plan. Array and price overrides replace the entire field. */
export function planVariant(
	base: AuthoredPlanIntent,
	overrides: Partial<AuthoredPlanIntent> & Pick<AuthoredPlanIntent, "key" | "name">,
): AuthoredPlanIntent {
	if (!overrides.key.trim() || overrides.key.trim() === base.key.trim())
		throw new Error("A variant needs a distinct plan key");
	return structuredClone({ ...base, version: 1, ...overrides });
}
