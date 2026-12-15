import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const exactVersion = /^(\d+)\.(\d+)\.(\d+)$/;

type Version = [number, number, number];

function parseVersion(value: string): Version {
	const match = exactVersion.exec(value);
	expect(match, `Bun version ${value} must be an exact x.y.z release`).not.toBeNull();
	return [Number(match?.[1] ?? 0), Number(match?.[2] ?? 0), Number(match?.[3] ?? 0)];
}

function compare(left: Version, right: Version): number {
	for (let index = 0; index < 3; index += 1) {
		const difference = (left[index] ?? 0) - (right[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

function satisfies(version: string, range: string): boolean {
	const actual = parseVersion(version);
	return range
		.trim()
		.split(/\s+/)
		.every((comparator) => {
			const match = /^(>=|>|<=|<)(\d+\.\d+\.\d+)$/.exec(comparator);
			expect(match, `unsupported engine comparator ${comparator}`).not.toBeNull();
			const expected = parseVersion(match?.[2] ?? "0.0.0");
			const order = compare(actual, expected);
			switch (match?.[1]) {
				case ">=":
					return order >= 0;
				case ">":
					return order > 0;
				case "<=":
					return order <= 0;
				case "<":
					return order < 0;
				default:
					return false;
			}
		});
}

function pinnedDockerVersions(dockerfile: string): string[] {
	return [...dockerfile.matchAll(/\boven\/bun:([^\s"']+)/g)].map((match) => {
		const tag = match[1] ?? "";
		const version = /^(\d+\.\d+\.\d+)(?:-slim)?$/.exec(tag);
		expect(version, `Docker Bun tag ${tag} must pin an exact version`).not.toBeNull();
		return version?.[1] ?? "";
	});
}

describe("Bun runtime pins", () => {
	const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
		engines?: { bun?: string };
	};
	const engineRange = packageJson.engines?.bun ?? "";
	const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
	const dockerVersions = pinnedDockerVersions(dockerfile);
	const action = readFileSync(join(root, ".github/actions/setup-bun/action.yml"), "utf8");
	const actionMatches = [...action.matchAll(/bun-version:\s*(\S+)/g)];

	it("declares the documented Bun engine range", () => {
		expect(engineRange).toBe(">=1.4.0 <1.5.0");
		expect(readFileSync(join(root, "CONTRIBUTING.md"), "utf8")).toContain(
			"Bun 1.4.x (`>=1.4.0 <1.5.0`)",
		);
		expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain("Use Bun `>=1.4.0 <1.5.0`.");
	});

	it("pins every Docker Bun image to one explicit version inside the engine range", () => {
		expect(dockerVersions.length).toBeGreaterThanOrEqual(2);
		const pinned = dockerVersions[0] ?? "";
		expect(pinned).not.toBe("");
		for (const version of dockerVersions) expect(version).toBe(pinned);
		expect(satisfies(pinned, engineRange)).toBe(true);
		expect(readFileSync(join(root, "docs/deployment.md"), "utf8")).toContain(`oven/bun:${pinned}`);
	});

	it("pins CI to the same explicit Bun version as the Docker images", () => {
		expect(actionMatches).toHaveLength(1);
		const actionPin = actionMatches[0]?.[1] ?? "";
		expect(actionPin).toBe(dockerVersions[0]);
		expect(exactVersion.test(actionPin)).toBe(true);
		expect(satisfies(actionPin, engineRange)).toBe(true);
		for (const workflow of readdirSync(join(root, ".github/workflows")).filter((name) =>
			name.endsWith(".yml"),
		)) {
			const source = readFileSync(join(root, ".github/workflows", workflow), "utf8");
			expect(source, workflow).not.toContain("oven-sh/setup-bun@");
		}
	});

	it("runs on a Bun release the package engines support", () => {
		expect(satisfies(Bun.version, engineRange)).toBe(true);
	});
});
