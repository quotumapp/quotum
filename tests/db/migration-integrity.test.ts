import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSanitizedProcessEnv } from "../../scripts/lib/sanitized-env";
import { sha256Hex } from "../../src/billing/decimal";
import {
	assertSafeMigrationExecution,
	calculateMigrationChecksum,
	findMigrationIntegrityProblems,
	findNonTransactionalMigrationProblems,
	shouldRunMigrationInTransaction,
	verifyAppliedMigrations,
} from "../../src/db/migration-integrity";

const repositoryRoot = resolve(import.meta.dir, "../..");
const migrationsDir = join(repositoryRoot, "migrations");

describe("calculateMigrationChecksum", () => {
	it("hashes empty, abc, and untrimmed content", () => {
		expect(calculateMigrationChecksum("")).toBe(
			"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		);
		expect(calculateMigrationChecksum("abc")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
		expect(calculateMigrationChecksum("a\n")).not.toBe(calculateMigrationChecksum("a"));
	});

	it("matches sha256Hex on the platform baseline", () => {
		const content = readFileSync(join(migrationsDir, "001_platform.sql"), "utf8");
		expect(calculateMigrationChecksum(content)).toBe(sha256Hex(content));
	});
});

describe("findMigrationIntegrityProblems", () => {
	it("lists checksum mismatches and missing files in applied order", async () => {
		const platform = readFileSync(join(migrationsDir, "001_platform.sql"), "utf8");
		const core = readFileSync(join(migrationsDir, "002_billing_core.sql"), "utf8");
		const applied = new Map([
			["001_platform", calculateMigrationChecksum(platform)],
			["002_billing_core", "wrong"],
			["003_missing", "x"],
		]);
		const readMigration = async (filename: string): Promise<string | null> => {
			if (filename === "001_platform.sql") return platform;
			if (filename === "002_billing_core.sql") return core;
			return null;
		};

		expect(await findMigrationIntegrityProblems(applied, readMigration)).toEqual([
			"002_billing_core.sql - CHECKSUM MISMATCH",
			"003_missing.sql - FILE NOT FOUND",
		]);
	});

	it("never calls the source for an empty applied map", async () => {
		let calls = 0;
		await findMigrationIntegrityProblems(new Map(), async () => {
			calls += 1;
			return null;
		});
		expect(calls).toBe(0);
	});
});

describe("verifyAppliedMigrations", () => {
	it("reports every problem then rejects", async () => {
		const reported: string[] = [];
		const applied = new Map([
			["002_billing_core", "wrong"],
			["003_missing", "x"],
		]);
		await expect(
			verifyAppliedMigrations(
				applied,
				async (filename) => {
					if (filename === "002_billing_core.sql") return "content";
					return null;
				},
				(line) => {
					reported.push(line);
				},
			),
		).rejects.toThrow("Migration integrity check failed");
		expect(reported).toEqual([
			"002_billing_core.sql - CHECKSUM MISMATCH",
			"003_missing.sql - FILE NOT FOUND",
		]);
	});

	it("resolves without reporting when every checksum matches", async () => {
		let reported = 0;
		await verifyAppliedMigrations(
			new Map([["001_ok", calculateMigrationChecksum("ok")]]),
			async () => "ok",
			() => {
				reported += 1;
			},
		);
		expect(reported).toBe(0);
	});
});

describe("shouldRunMigrationInTransaction", () => {
	it("treats CONCURRENTLY and the no-transaction marker as non-transactional", () => {
		expect(shouldRunMigrationInTransaction("CREATE INDEX CONCURRENTLY idx ON t (c);")).toBe(false);
		expect(shouldRunMigrationInTransaction("create   index\n\tconcurrently idx on t (c);")).toBe(
			false,
		);
		expect(shouldRunMigrationInTransaction("-- migrate: no-transaction")).toBe(false);
		expect(shouldRunMigrationInTransaction("--migrate:no-transaction")).toBe(false);
		expect(shouldRunMigrationInTransaction("  -- migrate: no-transaction")).toBe(false);
		expect(shouldRunMigrationInTransaction("SELECT 1;\n-- migrate: no-transaction")).toBe(false);
	});

	it("keeps comments that mention concurrently transactional", () => {
		expect(
			shouldRunMigrationInTransaction("-- runs concurrently with writes\nCREATE TABLE t (c int);"),
		).toBe(true);
		expect(shouldRunMigrationInTransaction("CREATE INDEX idx ON t (c);")).toBe(true);
		expect(shouldRunMigrationInTransaction("")).toBe(true);
		expect(shouldRunMigrationInTransaction("SELECT 1; -- migrate: no-transaction")).toBe(true);
	});

	it("treats every current baseline as transactional", () => {
		const files = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql"));
		expect(files.length).toBeGreaterThan(0);
		for (const file of files) {
			expect(shouldRunMigrationInTransaction(readFileSync(join(migrationsDir, file), "utf8"))).toBe(
				true,
			);
		}
	});
});

describe("non-transactional migration safety", () => {
	it.each([
		"CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_a ON t (a) WHERE a <> 'a;b';",
		"CREATE UNIQUE INDEX /* not a statement; */ CONCURRENTLY idx_a ON t (a);",
		"DROP INDEX CONCURRENTLY IF EXISTS idx_old;",
		"REINDEX INDEX CONCURRENTLY idx_a;",
	])("runs one concurrent index statement outside a transaction: %s", (statement) => {
		const content = `/* DROP TABLE t; */\n${statement}`;
		expect(shouldRunMigrationInTransaction(content)).toBe(false);
		expect(findNonTransactionalMigrationProblems(content)).toEqual([]);
		expect(() => assertSafeMigrationExecution("005_index.sql", content)).not.toThrow();
	});

	it("refuses multiple concurrent statements in a single driver request", () => {
		const content = "CREATE INDEX CONCURRENTLY idx_a ON t (a); DROP INDEX CONCURRENTLY idx_old;";
		expect(() => assertSafeMigrationExecution("005_indexes.sql", content)).toThrow(
			"Expected exactly one concurrent index statement",
		);
	});

	it("ignores an index mentioned inside a comment or literal", () => {
		expect(
			shouldRunMigrationInTransaction(
				"/* CREATE INDEX CONCURRENTLY */ SELECT 'DROP INDEX CONCURRENTLY';",
			),
		).toBe(true);
	});

	it("rejects non-idempotent DDL in a no-transaction migration", () => {
		const content = [
			"-- migrate: no-transaction",
			"CREATE TABLE platform_probe (id int);",
			"CREATE INDEX CONCURRENTLY idx_probe ON platform_probe (id);",
			"",
		].join("\n");

		expect(findNonTransactionalMigrationProblems(content)).toEqual([
			"CREATE TABLE platform_probe (id int)",
		]);
		expect(() => assertSafeMigrationExecution("001_platform.sql", content)).toThrow(
			/Migration 001_platform\.sql runs outside a transaction.*CREATE TABLE platform_probe.*Move each concurrent index/,
		);
	});

	it("rejects a future CONCURRENTLY statement added to each baseline's DDL", () => {
		for (const file of ["001_platform.sql", "004_merchant.sql"]) {
			const content = `${readFileSync(join(migrationsDir, file), "utf8")}\nCREATE INDEX CONCURRENTLY idx_probe ON projects (id);\n`;
			expect(shouldRunMigrationInTransaction(content)).toBe(false);
			expect(findNonTransactionalMigrationProblems(content).length).toBeGreaterThan(0);
			expect(() => assertSafeMigrationExecution(file, content)).toThrow(
				new RegExp(`${file.replace(".", "\\.")} runs outside a transaction`),
			);
		}
	});

	it("keeps transactional migrations unchanged by the guard", async () => {
		for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql"))) {
			const content = readFileSync(join(migrationsDir, file), "utf8");
			expect(findNonTransactionalMigrationProblems(content)).toEqual([]);
			expect(() => assertSafeMigrationExecution(file, content)).not.toThrow();
		}
	});

	it("fails a dangerous non-transactional migration before connecting or running SQL", async () => {
		const directory = mkdtempSync(join(tmpdir(), "quotum-migrate-guard-"));
		try {
			writeFileSync(
				join(directory, "001_probe.sql"),
				[
					"-- migrate: no-transaction",
					"CREATE TABLE guard_probe (id int);",
					"CREATE INDEX CONCURRENTLY idx_guard_probe ON guard_probe (id);",
					"",
				].join("\n"),
			);
			const processHandle = Bun.spawn([process.execPath, "run", "src/migrate.ts"], {
				cwd: repositoryRoot,
				env: {
					...createSanitizedProcessEnv(),
					POSTGRES_URI: "postgresql://postgres:postgres@127.0.0.1:1/unreachable",
					BILLING_ENV: "test",
					BILLING_MIGRATIONS_DIR: directory,
				},
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(processHandle.stdout).text(),
				new Response(processHandle.stderr).text(),
				processHandle.exited,
			]);

			expect(exitCode).toBe(1);
			expect(stdout).toBe("");
			expect(stderr).toContain("001_probe.sql runs outside a transaction");
			expect(stderr).toContain("CREATE TABLE guard_probe");
			expect(stderr).not.toContain("ECONNREFUSED");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

describe("BILLING_MIGRATIONS_DIR", () => {
	it("exits 1 when the override is set outside BILLING_ENV=test", async () => {
		const processHandle = Bun.spawn([process.execPath, "run", "src/migrate.ts"], {
			cwd: repositoryRoot,
			env: {
				...createSanitizedProcessEnv(),
				POSTGRES_URI: "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
				BILLING_MIGRATIONS_DIR: join(repositoryRoot, "migrations"),
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(processHandle.stdout).text(),
			new Response(processHandle.stderr).text(),
			processHandle.exited,
		]);
		expect(exitCode).toBe(1);
		expect(stderr).toContain("BILLING_MIGRATIONS_DIR is only honoured when BILLING_ENV=test");
		expect(stdout).toBe("");
	});
});
