import { createCliBillingLogger } from "../observability/logger";

const noTransactionMarker = /^\s*--\s*migrate:\s*no-transaction/im;

export type MigrationSource = (filename: string) => Promise<string | null>;

export function calculateMigrationChecksum(content: string): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(content);
	return hasher.digest("hex");
}

export async function findMigrationIntegrityProblems(
	applied: ReadonlyMap<string, string>,
	readMigration: MigrationSource,
): Promise<string[]> {
	const problems: string[] = [];
	for (const [id, storedChecksum] of applied) {
		const filename = `${id}.sql`;
		const content = await readMigration(filename);
		if (content === null) {
			problems.push(`${filename} - FILE NOT FOUND`);
			continue;
		}

		const currentChecksum = calculateMigrationChecksum(content);
		if (storedChecksum !== currentChecksum) {
			problems.push(`${filename} - CHECKSUM MISMATCH`);
		}
	}
	return problems;
}

export async function verifyAppliedMigrations(
	applied: ReadonlyMap<string, string>,
	readMigration: MigrationSource,
	reportProblem?: (line: string) => void,
): Promise<void> {
	const problems = await findMigrationIntegrityProblems(applied, readMigration);
	if (problems.length === 0) {
		return;
	}
	const logger = reportProblem === undefined ? createCliBillingLogger() : undefined;
	for (const problem of problems) {
		if (reportProblem) reportProblem(problem);
		else logger?.error(problem, undefined);
	}
	throw new Error("Migration integrity check failed");
}

export function shouldRunMigrationInTransaction(content: string): boolean {
	return (
		!noTransactionMarker.test(content) &&
		!splitSqlStatements(content).some((statement) => concurrentOnlyStatement.test(statement))
	);
}

const concurrentOnlyStatement =
	/^(?:CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b|DROP\s+INDEX\s+CONCURRENTLY\b|REINDEX\s+[\s\S]*\bCONCURRENTLY\b)/i;

/**
 * A migration that runs outside a transaction has no automatic rollback and no applied-row
 * marker when it fails halfway. Only concurrent index operations are safe there: each is one
 * statement, and re-running the file after fixing the cause does not replay older table or row
 * DDL. Anything else belongs in a transactional file (or its own incremental migration).
 */
export function findNonTransactionalMigrationProblems(content: string): string[] {
	const problems: string[] = [];
	if (shouldRunMigrationInTransaction(content)) return problems;
	const statements = splitSqlStatements(content);
	for (const statement of statements) {
		if (concurrentOnlyStatement.test(statement)) continue;
		const snippet = statement.replace(/\s+/g, " ").slice(0, 120);
		problems.push(snippet);
	}
	// The driver submits the whole file in one request. PostgreSQL wraps multiple
	// statements in an implicit transaction, which concurrent indexes cannot use.
	if (problems.length === 0 && statements.length !== 1)
		problems.push("Expected exactly one concurrent index statement per migration");
	return problems;
}

export function assertSafeMigrationExecution(filename: string, content: string): void {
	const problems = findNonTransactionalMigrationProblems(content);
	if (problems.length === 0) return;
	throw new Error(
		`Migration ${filename} runs outside a transaction but contains SQL that is not safe to retry after a partial failure: ${problems.join(" | ")}. ` +
			"A non-transactional migration requires exactly one CREATE INDEX CONCURRENTLY, DROP INDEX CONCURRENTLY or REINDEX CONCURRENTLY statement. " +
			"Move each concurrent index into its own numbered migration and keep every other statement in a transactional file. " +
			"If a partial no-transaction migration already ran, restore a backup or remove the partially created objects before retrying.",
	);
}

/** Splits SQL into statements, ignoring comments and semicolons inside quoted text. */
function splitSqlStatements(sql: string): string[] {
	const statements: string[] = [];
	let current = "";
	let index = 0;
	let quote: "'" | '"' | "`" | null = null;
	let dollarTag: string | null = null;
	while (index < sql.length) {
		const char = sql[index] ?? "";
		const next = sql[index + 1] ?? "";
		if (quote !== null) {
			current += char;
			if (quote === "'" && char === "'" && next === "'") {
				current += next;
				index += 2;
				continue;
			}
			if (char === quote) quote = null;
			index += 1;
			continue;
		}
		if (dollarTag !== null) {
			if (sql.startsWith(dollarTag, index)) {
				current += dollarTag;
				index += dollarTag.length;
				dollarTag = null;
				continue;
			}
			current += char;
			index += 1;
			continue;
		}
		if (char === "-" && next === "-") {
			while (index < sql.length && sql[index] !== "\n") index += 1;
			continue;
		}
		if (char === "/" && next === "*") {
			current += " ";
			index += 2;
			while (index < sql.length && !(sql[index] === "*" && sql[index + 1] === "/")) index += 1;
			index += 2;
			continue;
		}
		if (char === "'" || char === '"' || char === "`") {
			quote = char;
			current += char;
			index += 1;
			continue;
		}
		if (char === "$") {
			const match = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(index));
			if (match !== null) {
				dollarTag = match[0];
				current += dollarTag;
				index += dollarTag.length;
				continue;
			}
		}
		if (char === ";") {
			const statement = current.trim();
			if (statement !== "") statements.push(statement);
			current = "";
			index += 1;
			continue;
		}
		current += char;
		index += 1;
	}
	const trailing = current.trim();
	if (trailing !== "") statements.push(trailing);
	return statements;
}
