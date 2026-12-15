import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	areaPrefix,
	coverageAreas,
	coverageFloorErrors,
	parseCoverageFloors,
	regeneratedFloor,
	updatedCoverageFloors,
	validateCoverageFloorAreas,
} from "../../scripts/lib/coverage-ratchet";

function completeFloors(floor = 90): Record<string, number> {
	return Object.fromEntries(coverageAreas.map((area) => [area, floor]));
}

function runCheckCoverage(args: readonly string[]) {
	const result = Bun.spawnSync(["bun", "scripts/check-coverage.ts", ...args], {
		stderr: "pipe",
		stdout: "pipe",
	});
	return {
		exitCode: result.exitCode,
		stderr: result.stderr.toString(),
		stdout: result.stdout.toString(),
	};
}

describe("coverage floor areas", () => {
	it("tracks every source area directory and the total", () => {
		const directories = readdirSync("src", { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && entry.name !== "testing")
			.map((entry) => `src/${entry.name}/`);
		expect(coverageAreas).toContain("total");
		expect(coverageAreas).toContain("src/db/repository/");
		for (const directory of directories) {
			expect(coverageAreas.some((area) => area === directory)).toBe(true);
		}
		expect(new Set(coverageAreas).size).toBe(coverageAreas.length);
		expect(areaPrefix("total")).toBe("src/");
		expect(areaPrefix("src/workers/")).toBe("src/workers/");
	});

	it("parses floors and rejects malformed objects or values", () => {
		expect(parseCoverageFloors('{"total": 95.25, "src/sdk/": 90}')).toEqual({
			total: 95.25,
			"src/sdk/": 90,
		});
		expect(() => parseCoverageFloors("not json", "base-floors.json")).toThrow(
			"Invalid base-floors.json",
		);
		expect(() => parseCoverageFloors("[]", "base-floors.json")).toThrow("must be a JSON object");
		expect(() => parseCoverageFloors('{"total": 100.01}', "base-floors.json")).toThrow(
			"invalid coverage floor for total",
		);
		expect(() => parseCoverageFloors('{"total": "95"}', "base-floors.json")).toThrow(
			"invalid coverage floor for total",
		);
	});

	it("requires every known area and rejects unknown area keys", () => {
		expect(validateCoverageFloorAreas(completeFloors())).toEqual([]);
		const committed = parseCoverageFloors(readFileSync("coverage-floors.json", "utf8"));
		expect(validateCoverageFloorAreas(committed)).toEqual([]);
		const missing = completeFloors();
		delete missing["src/workers/"];
		expect(validateCoverageFloorAreas(missing)).toEqual(["src/workers/: missing coverage floor"]);
		expect(validateCoverageFloorAreas({ ...completeFloors(), "src/other/": 90 })).toEqual([
			"src/other/: unknown coverage area",
		]);
	});
});

describe("coverage floor ratchet against a base", () => {
	it("accepts equal floors and floor increases", () => {
		expect(
			coverageFloorErrors({ total: 90, "src/sdk/": 80 }, { total: 90, "src/sdk/": 80 }),
		).toEqual([]);
		expect(
			coverageFloorErrors({ total: 90, "src/sdk/": 80 }, { total: 95, "src/sdk/": 82.5 }),
		).toEqual([]);
	});

	it("accepts new areas added after the base", () => {
		expect(coverageFloorErrors({ total: 90 }, { total: 90, "src/workers/": 96.88 })).toEqual([]);
	});

	it("rejects a decreased floor with both values", () => {
		expect(coverageFloorErrors({ total: 95.34 }, { total: 94.46 })).toEqual([
			"total: coverage floor decreased from 95.34% to 94.46%",
		]);
		expect(coverageFloorErrors({ "src/providers/": 94.72 }, { "src/providers/": 94.71 })).toEqual([
			"src/providers/: coverage floor decreased from 94.72% to 94.71%",
		]);
	});

	it("rejects a removed floor and invalid current values", () => {
		expect(coverageFloorErrors({ "src/mcp/": 94.79 }, {})).toEqual([
			"src/mcp/: coverage floor was removed (base 94.79%)",
		]);
		expect(coverageFloorErrors({ total: 90 }, { total: Number.NaN })).toEqual([
			"total: invalid coverage floor NaN",
		]);
	});

	it("regenerates floors half a point below actuals for all areas", () => {
		expect(regeneratedFloor(94.96)).toBe(94.46);
		expect(regeneratedFloor(100)).toBe(99.5);
		expect(regeneratedFloor(0)).toBe(0);
		const updated = updatedCoverageFloors({ total: 94.96, "src/sdk/": 94.5 }, [
			"total",
			"src/sdk/",
		]);
		expect(updated).toEqual({ total: 94.46, "src/sdk/": 94 });
		expect(() => updatedCoverageFloors({ total: 94.96 }, ["total", "src/sdk/"])).toThrow(
			"Missing actual coverage for src/sdk/",
		);
	});
});

describe("check-coverage floor comparison CLI", () => {
	it("passes when floors match the base and rejects a floor decrease", () => {
		const directory = mkdtempSync(join(tmpdir(), "quotum-coverage-ratchet-"));
		try {
			const currentPath = join(process.cwd(), "coverage-floors.json");
			const current = parseCoverageFloors(readFileSync(currentPath, "utf8"));
			const basePath = join(directory, "base-floors.json");
			writeFileSync(basePath, `${JSON.stringify(current, null, "\t")}\n`);
			const passing = runCheckCoverage(["--check-floors", "--base-file", basePath]);
			expect(passing.exitCode).toBe(0);
			expect(passing.stdout).toContain("Coverage floors do not decrease");

			writeFileSync(
				basePath,
				`${JSON.stringify({ ...current, total: (current.total ?? 0) + 0.01 }, null, "\t")}\n`,
			);
			const failing = runCheckCoverage(["--check-floors", "--base-file", basePath]);
			expect(failing.exitCode).toBe(1);
			expect(failing.stderr).toContain("total: coverage floor decreased");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("rejects a floor removal against the base", () => {
		const directory = mkdtempSync(join(tmpdir(), "quotum-coverage-ratchet-"));
		try {
			const currentPath = join(process.cwd(), "coverage-floors.json");
			const current = parseCoverageFloors(readFileSync(currentPath, "utf8"));
			const basePath = join(directory, "base-floors.json");
			writeFileSync(basePath, `${JSON.stringify(current, null, "\t")}\n`);
			const trimmed = join(directory, "current-floors.json");
			const withoutSdk = { ...current };
			delete withoutSdk["src/sdk/"];
			writeFileSync(trimmed, `${JSON.stringify(withoutSdk, null, "\t")}\n`);
			const result = runCheckCoverage([
				"--check-floors",
				"--base-file",
				basePath,
				"--floors",
				trimmed,
			]);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("src/sdk/: missing coverage floor");
			expect(result.stderr).toContain("src/sdk/: coverage floor was removed");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
