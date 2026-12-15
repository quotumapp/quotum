import { describe, expect, it } from "bun:test";
import { sql as drizzleSql } from "drizzle-orm";
import { BillingRepository } from "../../src/db/repository";
import {
	joinTransaction,
	RepositoryModule,
	runTransaction,
	withTransactionRetry,
} from "../../src/db/repository/base";
import type { QueryExecutor, TransactionalQueryExecutor } from "../../src/db/repository/types";
import { createDeferred } from "../helpers/deferred";
import { renderDrizzleSql } from "../helpers/drizzle-sql";
import { driverError } from "../helpers/postgres-errors";
import { projectInstanceContext } from "../helpers/project-context";

class ProbeModule extends RepositoryModule {
	run<T>(callback: (tx: QueryExecutor) => Promise<T>): Promise<T> {
		return this.transaction(callback);
	}
}

/**
 * A transaction executor whose first attempt aborts at a chosen statement with the given
 * SQLSTATE and then behaves like PostgreSQL's aborted transaction: every later statement fails
 * with 25P02 until the owner opens a fresh transaction.
 */
class FailingOnceDatabase implements TransactionalQueryExecutor {
	attempts = 0;
	readonly queriesByAttempt: string[][] = [];

	constructor(
		private readonly failure: { attempt: number; sqlstate: string; statement: RegExp },
		private readonly requestHash = "hash",
	) {}

	async execute(): Promise<never> {
		throw new Error("queries must run inside a transaction");
	}

	async transaction<T>(callback: (tx: QueryExecutor) => Promise<T>): Promise<T> {
		this.attempts += 1;
		const attempt = this.attempts;
		const queries: string[] = [];
		this.queriesByAttempt.push(queries);
		let aborted = false;
		const tx: QueryExecutor = {
			execute: async <R = Record<string, unknown>>(
				query: Parameters<QueryExecutor["execute"]>[0],
			) => {
				const text = renderDrizzleSql(query);
				queries.push(text);
				if (aborted) {
					throw driverError("25P02", `current transaction is aborted: ${text}`);
				}
				if (attempt === this.failure.attempt && this.failure.statement.test(text)) {
					aborted = true;
					throw driverError(this.failure.sqlstate, `injected ${this.failure.sqlstate}`);
				}
				if (/SELECT clock_timestamp\(\) AS accounting_now/.test(text)) {
					return [{ accounting_now: new Date("2026-06-01T00:00:00.000Z") }] as R[];
				}
				if (/SELECT request_hash,response FROM billing_administration_receipts/.test(text)) {
					return [{ request_hash: this.requestHash, response: null }] as R[];
				}
				return [] as R[];
			},
		};
		return await callback(tx);
	}
}

const project = projectInstanceContext("globex");
const receiptHash = "hash";

describe("transaction retry helpers", () => {
	it.each(["40P01", "40001"])(
		"retries a SERIALIZABLE administration transaction after %s and reruns the closure cleanly",
		async (sqlstate) => {
			const database = new FailingOnceDatabase({
				attempt: 1,
				sqlstate,
				statement: /FOR NO KEY UPDATE/,
			});
			const repository = new BillingRepository(database as never);
			let workCalls = 0;

			const response = await repository.withAdministrationReceipt(
				project.projectInstanceId,
				"key",
				receiptHash,
				async (bound) => {
					workCalls += 1;
					const snapshot = await bound.recomputeCustomerEntitlements(project, "user-1");
					return { status: 200, body: { success: true, data: snapshot } };
				},
			);

			expect(response.status).toBe(200);
			expect(workCalls).toBe(2);
			expect(database.attempts).toBe(2);
			// The bound repository joined the failing transaction instead of retrying inside the
			// aborted transaction (which would have surfaced 25P02 and prevented the outer retry).
			expect(
				database.queriesByAttempt[0]?.filter((query) => query.includes("FROM customers c")).length,
			).toBe(1);
			expect(
				database.queriesByAttempt[1]?.some((query) =>
					query.includes("UPDATE billing_administration_receipts"),
				),
			).toBe(true);
		},
	);

	it("retries a preview Administration transaction after a deadlock", async () => {
		const database = new FailingOnceDatabase({
			attempt: 1,
			sqlstate: "40P01",
			statement: /FROM customers c/,
		});
		const repository = new BillingRepository(database as never);
		let workCalls = 0;

		const result = await repository.previewAdministration(async (bound) => {
			workCalls += 1;
			const snapshot = await bound.getEntitlementSnapshot(project, "user-1");
			return { status: 200, body: { success: true, data: snapshot } };
		});

		expect(result.status).toBe(200);
		expect(workCalls).toBe(2);
		expect(database.attempts).toBe(2);
	});

	it("does not retry a unique violation from an administration transaction", async () => {
		const database = new FailingOnceDatabase({
			attempt: 1,
			sqlstate: "23505",
			statement: /FOR NO KEY UPDATE/,
		});
		const repository = new BillingRepository(database as never);
		let workCalls = 0;

		await expect(
			repository.withAdministrationReceipt(
				project.projectInstanceId,
				"key",
				receiptHash,
				async (bound) => {
					workCalls += 1;
					await bound.recomputeCustomerEntitlements(project, "user-1");
					return { status: 200, body: { success: true } };
				},
			),
		).rejects.toMatchObject({ cause: { errno: "23505" } });
		expect(workCalls).toBe(1);
		expect(database.attempts).toBe(1);
	});

	it("does not retry a joined transaction inside its already-open transaction", async () => {
		let executeCalls = 0;
		const tx: QueryExecutor = {
			execute: async () => {
				executeCalls += 1;
				throw driverError("40P01", "deadlock detected");
			},
		};
		const bound = new ProbeModule(joinTransaction(tx));

		await expect(bound.run((inner) => inner.execute(drizzleSql`SELECT 1`))).rejects.toMatchObject({
			cause: { errno: "40P01" },
		});
		expect(executeCalls).toBe(1);
	});

	it("waits for sibling statements in a Promise.all batch before rerunning the transaction", async () => {
		const events: string[] = [];
		let attempts = 0;
		let closureCalls = 0;
		const firstRejected = createDeferred<void>();
		const secondGate = createDeferred<void>();
		const database: TransactionalQueryExecutor = {
			async execute(): Promise<never> {
				throw new Error("unused");
			},
			async transaction<T>(callback: (tx: QueryExecutor) => Promise<T>): Promise<T> {
				attempts += 1;
				const attempt = attempts;
				events.push(`start-${attempt}`);
				const tx: QueryExecutor = {
					execute: async (query: Parameters<QueryExecutor["execute"]>[0]) => {
						const text = renderDrizzleSql(query);
						if (attempt === 1 && text.includes("first_statement")) {
							events.push("first-reject");
							firstRejected.resolve();
							throw driverError("40P01", "deadlock detected");
						}
						if (attempt === 1 && text.includes("second_statement")) {
							await secondGate.promise;
							events.push("second-settled");
							return [];
						}
						return [];
					},
				};
				return await callback(tx);
			},
		};

		const running = runTransaction(database, async (tx) => {
			closureCalls += 1;
			if (closureCalls === 1) {
				// One branch loses the deadlock while its sibling statement is still in flight.
				await Promise.all([
					tx.execute(drizzleSql`SELECT 'first_statement'`),
					tx.execute(drizzleSql`SELECT 'second_statement'`),
				]);
			}
			return "committed";
		});
		await firstRejected.promise;
		secondGate.resolve();
		const result = await running;

		expect(result).toBe("committed");
		expect(attempts).toBe(2);
		expect(closureCalls).toBe(2);
		expect(events).toEqual(["start-1", "first-reject", "second-settled", "start-2"]);
	});

	it("does not retry an application error because a sibling statement hit a deadlock", async () => {
		const events: string[] = [];
		let attempts = 0;
		const siblingStarted = createDeferred<void>();
		let rejectSibling = (_error: unknown) => {};
		const database: TransactionalQueryExecutor = {
			async execute(): Promise<never> {
				throw new Error("unused");
			},
			async transaction<T>(callback: (tx: QueryExecutor) => Promise<T>): Promise<T> {
				attempts += 1;
				events.push(`start-${attempts}`);
				const tx: QueryExecutor = {
					execute: async <R = Record<string, unknown>>(
						_query: Parameters<QueryExecutor["execute"]>[0],
					) => {
						siblingStarted.resolve();
						return await new Promise<R[]>((_, reject) => {
							rejectSibling = reject;
						});
					},
				};
				return await callback(tx);
			},
		};

		const running = runTransaction(database, async (tx) => {
			const sibling = tx.execute(drizzleSql`SELECT 'sibling'`);
			void sibling.catch(() => {});
			throw new Error("business rejection");
		});
		await siblingStarted.promise;
		events.push("sibling-reject");
		rejectSibling(driverError("40P01", "deadlock detected"));
		await expect(running).rejects.toThrow("business rejection");
		expect(attempts).toBe(1);
		expect(events).toEqual(["start-1", "sibling-reject"]);
	});

	it("assimilates a lazy thenable query once per attempt before observing it", async () => {
		let executions = 0;
		const database: TransactionalQueryExecutor = {
			async execute(): Promise<never> {
				throw new Error("unused");
			},
			async transaction<T>(callback: (tx: QueryExecutor) => Promise<T>): Promise<T> {
				const tx: QueryExecutor = {
					execute: (() => {
						const thenable = {
							// biome-ignore lint/suspicious/noThenProperty: models Drizzle's lazy query thenable.
							then(
								onFulfilled: (rows: unknown[]) => unknown,
								onRejected?: (error: unknown) => unknown,
							) {
								executions += 1;
								if (executions === 1) {
									return Promise.resolve(onRejected?.(driverError("40P01", "deadlock")));
								}
								return Promise.resolve(onFulfilled([]));
							},
						};
						return thenable;
					}) as unknown as QueryExecutor["execute"],
				};
				return await callback(tx);
			},
		};

		await expect(
			runTransaction(database, async (tx) => {
				await tx.execute(drizzleSql`SELECT 1`);
				return "ok";
			}),
		).resolves.toBe("ok");
		expect(executions).toBe(2);
	});

	it("retries only the SQLSTATEs it is configured for", async () => {
		let calls = 0;
		await expect(
			withTransactionRetry(
				async () => {
					calls += 1;
					throw driverError("40001", "serialization failure");
				},
				{ sqlstates: ["40001"] },
			),
		).rejects.toMatchObject({ cause: { errno: "40001" } });
		expect(calls).toBe(3);
	});
});
