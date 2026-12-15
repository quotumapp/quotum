import { readFileSync, writeFileSync } from "node:fs";
import { createCliBillingLogger } from "../src/observability/logger";
import { writeStderr, writeStdout } from "../src/shared/cli-output";
import {
	completeCoverage,
	mergeLcov,
	ratchetErrors,
	renderLcov,
	trackedSources,
} from "./lib/coverage-map";
import {
	areaPrefix,
	coverageAreas,
	coverageFloorErrors,
	parseCoverageFloors,
	updatedCoverageFloors,
	validateCoverageFloorAreas,
} from "./lib/coverage-ratchet";
import { coverageShortfalls, formatLcovSummary, summarizeLcov } from "./lib/lcov-summary";

interface CoverageCliOptions {
	allowFloorDecrease: boolean;
	baseFile?: string;
	baseRef?: string;
	checkFloors: boolean;
	combined: boolean;
	floorsPath: string;
	paths: string[];
	write: boolean;
}

interface BaseFloors {
	floors: Record<string, number>;
	source: string;
}

try {
	const options = parseOptions(process.argv.slice(2));
	const combined = options.combined || options.write;
	const compareFloorsOnly =
		options.checkFloors ||
		(!combined &&
			options.paths.length === 0 &&
			(options.baseRef !== undefined || options.baseFile !== undefined));
	if (compareFloorsOnly) {
		compareFloorFiles(options);
	} else if (!combined) {
		const summary = summarizeLcov(readFileSync(options.paths[0] ?? "coverage/lcov.info", "utf8"));
		writeStdout(formatLcovSummary(summary));
		for (const error of coverageShortfalls(summary, { lines: 0.48, functions: 0.55 })) {
			writeStderr(error);
			process.exitCode = 1;
		}
	} else if (options.write) {
		await writeCombinedFloors(options);
	} else {
		await checkCombinedCoverage(options);
	}
} catch (error) {
	createCliBillingLogger().error("Coverage check failed", error);
	process.exitCode = 1;
}

function parseOptions(argv: readonly string[]): CoverageCliOptions {
	const options: CoverageCliOptions = {
		allowFloorDecrease: false,
		checkFloors: false,
		combined: false,
		floorsPath: "coverage-floors.json",
		paths: [],
		write: false,
	};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--write") options.write = true;
		else if (arg === "--combined") options.combined = true;
		else if (arg === "--check-floors") options.checkFloors = true;
		else if (arg === "--allow-floor-decrease") options.allowFloorDecrease = true;
		else if (arg === "--base" || arg === "--base-file" || arg === "--floors") {
			const value = argv[++index];
			if (value === undefined || value.length === 0) {
				throw new Error(`${arg} requires a value`);
			}
			assignOption(options, arg, value);
		} else if (
			arg.startsWith("--base=") ||
			arg.startsWith("--base-file=") ||
			arg.startsWith("--floors=")
		) {
			const equals = arg.indexOf("=");
			const name = arg.slice(0, equals);
			const value = arg.slice(equals + 1);
			if (value.length === 0) throw new Error(`${name} requires a value`);
			assignOption(options, name, value);
		} else if (arg.startsWith("--")) {
			throw new Error(`Unknown option ${arg}`);
		} else {
			options.paths.push(arg);
		}
	}
	if (options.baseRef !== undefined && options.baseFile !== undefined) {
		throw new Error("Pass only one of --base and --base-file");
	}
	return options;
}

function assignOption(options: CoverageCliOptions, name: string, value: string): void {
	if (name === "--base") options.baseRef = value;
	else if (name === "--base-file") options.baseFile = value;
	else options.floorsPath = value;
}

function readCurrentFloors(options: CoverageCliOptions): Record<string, number> {
	return parseCoverageFloors(readFileSync(options.floorsPath, "utf8"), options.floorsPath);
}

function readBaseFloors(options: CoverageCliOptions): BaseFloors | undefined {
	if (options.baseFile !== undefined) {
		return {
			floors: parseCoverageFloors(readFileSync(options.baseFile, "utf8"), options.baseFile),
			source: options.baseFile,
		};
	}
	if (options.baseRef !== undefined) {
		return readBaseFloorsFromGit(options.baseRef, options.floorsPath);
	}
	return undefined;
}

function readBaseFloorsFromGit(ref: string, floorsPath: string): BaseFloors {
	if (ref.trim().length === 0) throw new Error("Base revision is empty");
	const repositoryPath = floorsPath.replace(/^\.\//, "");
	const result = Bun.spawnSync(["git", "show", `${ref}:${repositoryPath}`], { stderr: "pipe" });
	if (result.exitCode !== 0) {
		throw new Error(
			`Cannot read ${repositoryPath} at base revision ${ref}: ${result.stderr.toString().trim()}`,
		);
	}
	return {
		floors: parseCoverageFloors(result.stdout.toString(), `${ref}:${repositoryPath}`),
		source: ref,
	};
}

function readWriteBaseFloors(options: CoverageCliOptions): BaseFloors {
	const explicit = readBaseFloors(options);
	if (explicit !== undefined) return explicit;
	try {
		return readBaseFloorsFromGit("HEAD", options.floorsPath);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(
			`--write requires a base coverage-floors.json to prevent lowering floors; pass --base or --base-file (${reason})`,
		);
	}
}

function compareFloorFiles(options: CoverageCliOptions): void {
	const base = readBaseFloors(options);
	if (base === undefined) {
		throw new Error("Floor comparison requires --base <git-ref> or --base-file <path>");
	}
	const current = readCurrentFloors(options);
	const errors = [
		...validateCoverageFloorAreas(current),
		...coverageFloorErrors(base.floors, current),
	];
	for (const error of errors) writeStderr(`${error}`);
	if (errors.length > 0) process.exitCode = 1;
	else writeStdout(`Coverage floors do not decrease from ${base.source}`);
}

async function combinedCoverageMap(paths: readonly string[]) {
	if (paths.length < 3)
		throw new Error("Combined coverage requires unit, integration and merchant reports");
	const map = mergeLcov(paths.map((path) => readFileSync(path, "utf8")));
	await completeCoverage(map, trackedSources());
	return map;
}

function areaCoverage(map: Awaited<ReturnType<typeof combinedCoverageMap>>) {
	const actuals: Record<string, number> = {};
	const summaries = new Map<string, ReturnType<typeof summarizeLcov>>();
	for (const area of coverageAreas) {
		const summary = summarizeLcov(renderLcov(map, areaPrefix(area)));
		summaries.set(area, summary);
		actuals[area] = summary.lines.found ? (100 * summary.lines.hit) / summary.lines.found : 100;
	}
	return { actuals, summaries };
}

async function writeCombinedFloors(options: CoverageCliOptions): Promise<void> {
	const map = await combinedCoverageMap(options.paths);
	const { actuals, summaries } = areaCoverage(map);
	for (const area of coverageAreas) {
		const summary = summaries.get(area);
		if (summary !== undefined) {
			writeStdout(`${area}: ${formatLcovSummary(summary).split(", functions")[0]}`);
		}
	}
	const candidate = updatedCoverageFloors(actuals);
	const base = readWriteBaseFloors(options);
	const errors = [
		...validateCoverageFloorAreas(candidate),
		...coverageFloorErrors(base.floors, candidate),
	];
	if (errors.length > 0) {
		if (!options.allowFloorDecrease) {
			for (const error of errors) writeStderr(`${error}`);
			throw new Error(
				"Refusing to write coverage floors that decrease against the base; pass --allow-floor-decrease to override",
			);
		}
		for (const error of errors) writeStderr(`Warning: ${error}`);
	}
	writeFileSync(options.floorsPath, `${JSON.stringify(candidate, null, "\t")}\n`);
	writeStdout(`Wrote coverage floors to ${options.floorsPath}`);
}

async function checkCombinedCoverage(options: CoverageCliOptions): Promise<void> {
	const map = await combinedCoverageMap(options.paths);
	const floors = readCurrentFloors(options);
	const base = readBaseFloors(options);
	const areaErrors = validateCoverageFloorAreas(floors);
	for (const error of areaErrors) writeStderr(`${error}`);
	if (areaErrors.length > 0) process.exitCode = 1;
	if (base !== undefined) {
		const baseErrors = coverageFloorErrors(base.floors, floors);
		for (const error of baseErrors) writeStderr(`base ratchet: ${error}`);
		if (baseErrors.length > 0) process.exitCode = 1;
	}
	const { actuals, summaries } = areaCoverage(map);
	for (const area of coverageAreas) {
		const summary = summaries.get(area);
		if (summary !== undefined) {
			writeStdout(`${area}: ${formatLcovSummary(summary).split(", functions")[0]}`);
		}
		for (const error of ratchetErrors(actuals[area] ?? 100, floors[area] ?? Number.NaN)) {
			writeStderr(`${area}: ${error}`);
			process.exitCode = 1;
		}
	}
}
