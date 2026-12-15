import { describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { sqlstateOf } from "../../src/db/postgres-errors";
import { driverError } from "../helpers/postgres-errors";

describe("sqlstateOf", () => {
	it("reads the SQLSTATE from Bun's wrapped driver error", () => {
		expect(sqlstateOf(driverError("40P01", "deadlock detected"))).toBe("40P01");
	});

	it("reads a five-character code from the top-level error", () => {
		expect(sqlstateOf(Object.assign(new Error("unique violation"), { code: "23505" }))).toBe(
			"23505",
		);
	});

	it("ignores a driver code with no SQLSTATE and keeps walking", () => {
		const error = new Error("wrapped", {
			cause: new SQL.PostgresError("server error", { code: "ERR_POSTGRES_SERVER_ERROR" }),
		});

		expect(sqlstateOf(error)).toBeNull();
	});

	it("resolves through a double wrap", () => {
		const error = new Error("wrapped", {
			cause: driverError("40001", "serialization failure"),
		});

		expect(sqlstateOf(error)).toBe("40001");
	});

	it("terminates on a cyclic cause chain", () => {
		const error = new Error("cyclic");
		error.cause = error;

		expect(sqlstateOf(error)).toBeNull();
	});

	it("ignores numeric errno values from system errors", () => {
		const error = Object.assign(new Error("no such file"), { errno: -2, code: "ENOENT" });

		expect(sqlstateOf(error)).toBeNull();
	});

	it("ignores five-letter system codes, which contain no digit", () => {
		const error = Object.assign(new Error("broken pipe"), { errno: -32, code: "EPIPE" });

		expect(sqlstateOf(error)).toBeNull();
	});

	it("keeps walking past a five-letter system code to the SQLSTATE beneath it", () => {
		const error = Object.assign(
			new Error("write failed", { cause: driverError("40P01", "deadlock detected") }),
			{ code: "EPIPE" },
		);

		expect(sqlstateOf(error)).toBe("40P01");
	});

	it("reads a SQLSTATE from a joined AggregateError", () => {
		const error = new AggregateError(
			[new Error("sibling"), driverError("40P01", "deadlock detected")],
			"joined statements failed",
		);

		expect(sqlstateOf(error)).toBe("40P01");
	});

	it("returns null for null, strings and undefined", () => {
		expect(sqlstateOf(null)).toBeNull();
		expect(sqlstateOf("40P01")).toBeNull();
		expect(sqlstateOf(undefined)).toBeNull();
	});
});
