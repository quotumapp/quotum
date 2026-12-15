import { describe, expect, it } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { shouldRunMigrationInTransaction } from "../src/db/migration-integrity";

describe("package scripts", () => {
	it("keeps Postgres integration tests on an explicit command", () => {
		const packageJson = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
			scripts?: Record<string, string>;
		};
		const runner = readFileSync(join(process.cwd(), "scripts/test-integration.ts"), "utf8");
		const e2eRunner = readFileSync(join(process.cwd(), "scripts/test-e2e.ts"), "utf8");
		const postgresLib = readFileSync(
			join(process.cwd(), "scripts/lib/postgres-container.ts"),
			"utf8",
		);

		expect(packageJson.scripts?.test).toBe("bun test tests");
		expect(packageJson.scripts?.migrate).toBe("bun run src/migrate.ts");
		expect(packageJson.scripts?.["migrate:status"]).toBe("bun run src/migrate.ts status");
		// Operator commands take their settings from the environment only, never a checkout's .env.
		expect(packageJson.scripts?.quotum).toBe("bun --no-env-file src/cli.ts");
		expect(packageJson.scripts?.catalog).toBe("bun run src/composition/cli/catalog.ts");
		expect(packageJson.scripts?.["catalog:provision"]).toBe(
			"bun run src/composition/cli/catalog-provision.ts",
		);
		expect(packageJson.scripts?.["connections:rotate-secrets"]).toBe(
			"bun src/composition/cli/connections-rotate-secrets.ts",
		);
		expect(packageJson.scripts?.["test:e2e"]).toBe("bun run scripts/test-e2e.ts");
		expect(packageJson.scripts?.["test:integration"]).toBe("bun run scripts/test-integration.ts");
		expect(packageJson.scripts?.["check:boundaries"]).toBe(
			"bun run scripts/check-module-boundaries.ts",
		);
		expect(packageJson.scripts?.quality).toContain("bun run check:boundaries");
		expect(postgresLib).toContain("postgres:18-alpine");
		expect(postgresLib).toContain("@testcontainers/postgresql");
		expect(postgresLib).toContain("PostgreSqlContainer");
		expect(postgresLib).not.toContain('"docker"');
		expect(postgresLib).not.toContain("docker inspect");
		expect(postgresLib).not.toContain("docker rm");
		expect(postgresLib).not.toContain("SELECT 1");
		expect(postgresLib).toContain('.withTmpFs({ "/var/lib/postgresql"');
		expect(postgresLib).toContain("/proc/1/comm");
		expect(postgresLib).toContain("pg_isready");
		expect(postgresLib).toContain("Wait.forHealthCheck()");
		expect(runner).toContain("POSTGRES_URI");
		expect(runner).toContain("getConnectionUri");
		expect(runner).toContain("container.stop");
		for (const source of [runner, e2eRunner]) {
			expect(source).toContain("process.env.QUOTUM_TEST_REPORT_DIR");
			expect(source).toContain("reportDirectory !== undefined && !retainedReportDirectory");
			expect(source).toContain("assertLaneReport(readJunitSummary");
		}
		expect(runner).toContain('"scripts/test-migration-integrity.ts"');
		expect(runner).toContain('"bun", ["run", "migrate"]');
		expect(runner).toContain('testTargets.length === 0 ? ["tests/integration"] : testTargets');
		expect(runner).toContain('"--timeout=20000"');
		const workflow = readFileSync(join(process.cwd(), ".github/workflows/validate.yml"), "utf8");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expression is literal YAML.
		expect(workflow).toContain("--shard=${{ matrix.shard }}/2");
		expect(runner).toContain('...(testTargets.length === 0 ? ["tests/integration"] : testTargets)');
		expect(e2eRunner).toContain("createSanitizedProcessEnv");
		expect(e2eRunner).toContain("getConnectionUri");
		expect(e2eRunner).toContain("container.stop");
		expect(e2eRunner).toContain("RUN_BILLING_E2E_TESTS");
		expect(e2eRunner).toContain('"--timeout=20000"');
		expect(e2eRunner).toContain(
			'"bun", ["test", "--timeout=20000", ...junitReporterArgs(reportPath), "tests/e2e"]',
		);
		expect(e2eRunner).toContain('"scripts/test-migration-integrity.ts"');
		expect(runner).toContain("BILLING_TEST_LANE");
		expect(e2eRunner).toContain("BILLING_TEST_LANE");
		expect(runner).not.toContain("POSTGRES_URI is required for integration tests");
		expect(postgresLib).not.toContain("supabase");
	});

	it("makes every test in every lane assert something", () => {
		const bunfig = readFileSync(join(process.cwd(), "bunfig.toml"), "utf8");
		const preload = readFileSync(join(process.cwd(), "tests/preload.ts"), "utf8");
		const postgresLib = readFileSync(
			join(process.cwd(), "scripts/lib/postgres-container.ts"),
			"utf8",
		);

		expect(bunfig).toContain('preload = ["./tests/preload.ts"]');
		expect(preload).toContain("beforeEach(() => {\n\texpect.hasAssertions();\n});");
		// The lane runners start `bun test` in the repository root, where bunfig.toml applies.
		expect(postgresLib).not.toContain("cwd");
	});

	it("keeps migration and runtime entrypoints production-safe", () => {
		const migrate = readFileSync(join(process.cwd(), "src/migrate.ts"), "utf8");
		const integrity = readFileSync(join(process.cwd(), "src/db/migration-integrity.ts"), "utf8");
		const index = readFileSync(join(process.cwd(), "src/index.ts"), "utf8");

		expect(migrate).toContain("pg_advisory_lock");
		expect(migrate).toContain("pg_advisory_unlock");
		expect(migrate).toContain("verifyAppliedMigrations(");
		expect(migrate).toContain("shouldRunMigrationInTransaction(");
		expect(migrate).toContain('from "./db/migration-integrity"');
		expect(migrate).toContain('BILLING_ENV !== "test"');
		expect(integrity).toContain("storedChecksum !== currentChecksum");
		expect(migrate).toContain("assertSafeMigrationExecution(file, content)");
		expect(shouldRunMigrationInTransaction("CREATE INDEX CONCURRENTLY idx ON t (c);")).toBe(false);
		expect(migrate).not.toContain("isAcceptedMigrationChecksum");
		expect(integrity).not.toContain("isAcceptedMigrationChecksum");
		expect(index).not.toContain("await import(");
	});

	it("keeps the billing image free of an operator UI", () => {
		const dockerfile = readFileSync(join(process.cwd(), "Dockerfile"), "utf8");
		expect(dockerfile).not.toContain("console/");
		expect(dockerfile).not.toContain("quotum-ui");
		expect(dockerfile).toContain("COPY --from=prerelease --chown=bun /usr/src/app/src ./src");
		// src/mcp reads the generated contract at ../../contracts/v1 relative to itself.
		expect(dockerfile).toContain(
			"COPY --from=prerelease --chown=bun /usr/src/app/contracts ./contracts",
		);
	});

	it("puts the quotum operator CLI on the image path", () => {
		const dockerfile = readFileSync(join(process.cwd(), "Dockerfile"), "utf8");
		const dockerignore = readFileSync(join(process.cwd(), ".dockerignore"), "utf8");
		const wrapper = join(process.cwd(), "bin/quotum");
		expect(dockerfile).toContain("COPY --from=prerelease --chown=bun /usr/src/app/bin ./bin");
		expect(dockerfile).toMatch(/^ENV PATH="\/usr\/src\/app\/bin:\$\{PATH\}"$/m);
		expect(dockerignore.split("\n")).not.toContain("bin");
		expect(statSync(wrapper).mode & 0o111).toBe(0o111);
		// Operator commands take settings from the environment only, like `bun run mcp`.
		expect(readFileSync(wrapper, "utf8")).toContain(
			'exec bun --no-env-file "$(dirname "$0")/../src/cli.ts" "$@"',
		);
	});
});
