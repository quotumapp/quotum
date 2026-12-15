export const coverageAreas = [
	"total",
	"src/admin/",
	"src/app/",
	"src/billing/",
	"src/catalog/",
	"src/composition/",
	"src/db/",
	"src/db/repository/",
	"src/events/",
	"src/http/",
	"src/mcp/",
	"src/observability/",
	"src/operations/",
	"src/platform/",
	"src/projections/",
	"src/projects/",
	"src/providers/",
	"src/sdk/",
	"src/shared/",
	"src/workers/",
] as const;

export type CoverageArea = (typeof coverageAreas)[number];

export function areaPrefix(area: string): string {
	return area === "total" ? "src/" : area;
}

export function parseCoverageFloors(
	text: string,
	source = "coverage-floors.json",
): Record<string, number> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid ${source}: ${reason}`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`${source} must be a JSON object of area floors`);
	}
	const floors: Record<string, number> = {};
	for (const [area, value] of Object.entries(parsed)) {
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
			throw new Error(`${source} has invalid coverage floor for ${area}`);
		}
		floors[area] = value;
	}
	return floors;
}

export function validateCoverageFloorAreas(
	floors: Readonly<Record<string, number>>,
	requiredAreas: readonly string[] = coverageAreas,
): string[] {
	const required = new Set(requiredAreas);
	const errors: string[] = [];
	for (const area of requiredAreas) {
		if (!Object.hasOwn(floors, area)) errors.push(`${area}: missing coverage floor`);
	}
	for (const area of Object.keys(floors)) {
		if (!required.has(area)) errors.push(`${area}: unknown coverage area`);
	}
	return errors;
}

/** Floors may rise or be added for new areas, never fall or be removed against the base. */
export function coverageFloorErrors(
	baseFloors: Readonly<Record<string, number>>,
	currentFloors: Readonly<Record<string, number>>,
): string[] {
	const errors: string[] = [];
	for (const [area, baseFloor] of Object.entries(baseFloors)) {
		if (!Object.hasOwn(currentFloors, area)) {
			errors.push(`${area}: coverage floor was removed (base ${baseFloor.toFixed(2)}%)`);
			continue;
		}
		const currentFloor = currentFloors[area];
		if (
			typeof currentFloor !== "number" ||
			!Number.isFinite(currentFloor) ||
			currentFloor < 0 ||
			currentFloor > 100
		) {
			errors.push(`${area}: invalid coverage floor ${String(currentFloor)}`);
			continue;
		}
		if (currentFloor + 1e-8 < baseFloor) {
			errors.push(
				`${area}: coverage floor decreased from ${baseFloor.toFixed(2)}% to ${currentFloor.toFixed(2)}%`,
			);
		}
	}
	return errors;
}

export function regeneratedFloor(actual: number): number {
	return Math.max(0, Math.floor((actual - 0.5) * 100) / 100);
}

export function updatedCoverageFloors(
	actuals: Readonly<Record<string, number>>,
	areas: readonly string[] = coverageAreas,
): Record<string, number> {
	const floors: Record<string, number> = {};
	for (const area of areas) {
		const actual = actuals[area];
		if (actual === undefined || !Number.isFinite(actual)) {
			throw new Error(`Missing actual coverage for ${area}`);
		}
		floors[area] = regeneratedFloor(actual);
	}
	return floors;
}
