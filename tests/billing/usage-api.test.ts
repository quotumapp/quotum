import { describe, expect, it } from "bun:test";
import { publicUsageValue } from "../../src/billing/usage-api";

describe("public usage values", () => {
	it("canonicalizes decimal zeroes before applying storage and feature bounds", () => {
		for (const value of ["1", "0001", "1.000", "0001.000"]) {
			expect(publicUsageValue(value)).toBe("1");
		}
		expect(publicUsageValue("0000.01000000000")).toBe("0.01");
		expect(publicUsageValue("9999999999999999999.000000001")).toBe("9999999999999999999.000000001");
	});
	it("rejects invalid, zero, imprecise and out-of-range inputs", () => {
		const cases: Array<[string, string]> = [
			["", "value must be a positive plain decimal string"],
			[" 1", "value must be a positive plain decimal string"],
			["1 ", "value must be a positive plain decimal string"],
			["+1", "value must be a positive plain decimal string"],
			["-1", "value must be a positive plain decimal string"],
			["1e3", "value must be a positive plain decimal string"],
			[".1", "value must be a positive plain decimal string"],
			["1.", "value must be a positive plain decimal string"],
			[`${"0".repeat(80)}1`, "value must be a positive plain decimal string"],
			["0", "value must be greater than zero"],
			["000.000", "value must be greater than zero"],
			["0.0000000001", "value supports at most 9 decimal places"],
			["10000000000000000000", "value supports at most 19 digits before the decimal point"],
		];
		for (const [value, message] of cases) {
			expect(() => publicUsageValue(value), value).toThrow(message);
		}
	});
});
