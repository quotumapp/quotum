import { sqlstateOf } from "../postgres-errors";
import type { QueryExecutor, TransactionalQueryExecutor } from "./types";

const joinedTransactionExecutor = Symbol("quotum.joinedTransactionExecutor");

interface JoinedTransactionExecutor extends TransactionalQueryExecutor {
	[joinedTransactionExecutor]?: true;
}

/**
 * Binds a repository to an already-open transaction. Nested repository `transaction` calls join
 * that transaction instead of opening (or retrying) one of their own: retrying inside an aborted
 * PostgreSQL transaction would only turn the original SQLSTATE into 25P02, and the owner of the
 * outer transaction is the only layer allowed to run the closure again cleanly.
 */
export function joinTransaction(tx: QueryExecutor): TransactionalQueryExecutor {
	const executor: JoinedTransactionExecutor = {
		execute: <T = Record<string, unknown>>(query: Parameters<QueryExecutor["execute"]>[0]) =>
			Promise.resolve(tx.execute<T>(query)),
		transaction: (callback) => callback(tx),
	};
	Object.defineProperty(executor, joinedTransactionExecutor, { value: true });
	return executor;
}

export function isJoinedTransactionExecutor(database: TransactionalQueryExecutor): boolean {
	return (database as JoinedTransactionExecutor)[joinedTransactionExecutor] === true;
}

export abstract class RepositoryModule {
	constructor(protected readonly database: TransactionalQueryExecutor) {}

	protected async transaction<T>(callback: (tx: QueryExecutor) => Promise<T>): Promise<T> {
		return await runTransaction(this.database, callback);
	}
}

export interface TransactionRetryOptions {
	/** SQLSTATEs that mean PostgreSQL rolled the transaction back and the closure may run again. */
	sqlstates?: readonly string[];
	maxAttempts?: number;
}

export const deadlockSqlState = "40P01";
export const serializationFailureSqlState = "40001";
export const serializableTransactionRetrySqlStates = [
	deadlockSqlState,
	serializationFailureSqlState,
] as const;

/**
 * Runs `run` again when PostgreSQL aborts its transaction with a retryable SQLSTATE. `run` must
 * open its own transaction and keep every side effect inside it, so a re-run starts clean. The
 * SQLSTATE is captured before any delay; errors that are not the listed PostgreSQL failures are
 * never retried.
 */
export async function withTransactionRetry<T>(
	run: () => Promise<T>,
	options: TransactionRetryOptions = {},
): Promise<T> {
	const sqlstates = options.sqlstates ?? [deadlockSqlState];
	const maxAttempts = options.maxAttempts ?? 3;
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await run();
		} catch (error) {
			const state = sqlstateOf(error);
			if (state === null || !sqlstates.includes(state) || attempt >= maxAttempts) {
				throw error;
			}
			await delay(attempt * 10);
		}
	}
}

/** Runs a whole transaction again when PostgreSQL aborts it as a deadlock loser (40P01). */
export async function withDeadlockRetry<T>(run: () => Promise<T>): Promise<T> {
	return await withTransactionRetry(run, { sqlstates: [deadlockSqlState] });
}

/**
 * Runs a transaction closure with retry. A bound transaction executor joins its caller's
 * transaction without retrying so a 40P01/40001 loser reaches the outer owner intact. For real
 * transactions, in-flight statements started together (for example through `Promise.all`) are
 * allowed to settle before a retry, so a completed batch is never re-run over a half-settled
 * previous attempt.
 */
export async function runTransaction<T>(
	database: TransactionalQueryExecutor,
	callback: (tx: QueryExecutor) => Promise<T>,
	options: TransactionRetryOptions = {},
): Promise<T> {
	if (isJoinedTransactionExecutor(database)) {
		return await database.transaction((tx) => callback(tx));
	}
	const sqlstates = options.sqlstates ?? [deadlockSqlState];
	const maxAttempts = options.maxAttempts ?? 3;
	for (let attempt = 1; ; attempt += 1) {
		const pending = new Set<Promise<unknown>>();
		try {
			return await database.transaction(async (tx) => {
				const tracked: QueryExecutor = {
					execute: <R = Record<string, unknown>>(
						query: Parameters<QueryExecutor["execute"]>[0],
					) => {
						// Drizzle's execute returns a lazy thenable that runs the statement each time
						// `.then` is called. Assimilate it once before observing its settlement, or the
						// tracking handler would execute every query a second time.
						const promise = Promise.resolve(tx.execute<R>(query));
						pending.add(promise);
						promise.then(
							() => {
								pending.delete(promise);
							},
							() => {
								pending.delete(promise);
							},
						);
						return promise;
					},
				};
				return await callback(tracked);
			});
		} catch (error) {
			// Capture the transaction's SQLSTATE before waiting: a retry is decided only by the
			// error that ended the transaction, never by an application error alongside a sibling.
			const state = sqlstateOf(error);
			if (pending.size > 0) {
				await Promise.allSettled([...pending]);
			}
			if (state === null || !sqlstates.includes(state) || attempt >= maxAttempts) {
				throw error;
			}
			await delay(attempt * 10);
		}
	}
}

async function delay(milliseconds: number): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}
