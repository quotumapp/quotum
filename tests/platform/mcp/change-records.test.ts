import { describe, expect, it } from "bun:test";
import { parseChangeScope, withoutDisclosure } from "../../../src/platform/mcp/change-records";

const legacyMerchant = {
	kind: "merchant",
	organizationSlug: "legacy_org-",
	projectKey: "legacy_key-",
	environment: "sandbox",
} as const;
const organization = { kind: "organization", organizationSlug: "a" } as const;

describe("MCP change records", () => {
	it("accepts all nonblank persisted identifiers and rejects malformed or extra scope fields", () => {
		expect(parseChangeScope(legacyMerchant)).toEqual(legacyMerchant);
		expect(
			parseChangeScope({
				kind: "merchant",
				organizationSlug: "o".repeat(80),
				projectKey: "p".repeat(80),
				environment: "production",
			}),
		).toEqual({
			kind: "merchant",
			organizationSlug: "o".repeat(80),
			projectKey: "p".repeat(80),
			environment: "production",
		});
		expect(parseChangeScope(organization)).toEqual(organization);
		expect(parseChangeScope({ ...legacyMerchant, extra: true })).toBeNull();
		expect(parseChangeScope({ ...organization, extra: true })).toBeNull();
		expect(parseChangeScope({ ...organization, projectKey: "x" })).toBeNull();
		expect(parseChangeScope({ ...legacyMerchant, organizationSlug: "   " })).toBeNull();
		expect(parseChangeScope({ ...legacyMerchant, projectKey: "" })).toBeNull();
	});

	it("removes disclosures from parsed JSON without mutating inputs or invoking prototype keys", () => {
		const parsed: unknown = JSON.parse(
			'{"__proto__":{"polluted":true,"disclosure":{"value":"drop"}},"constructor":{"prototype":{"x":1}},"metadata":{"keep":"yes","nested":{"disclosure":"drop","value":1},"items":[{"disclosure":"drop","ok":true},null,2]},"disclosure":{"value":"top"},"empty":{},"array":[]}',
		);
		const clean = withoutDisclosure(parsed) as Record<string, unknown>;
		expect(Object.getPrototypeOf(clean)).toBe(Object.prototype);
		expect(Object.prototype).not.toHaveProperty("polluted");
		expect(Object.getOwnPropertyDescriptor(clean, "__proto__")).toMatchObject({
			enumerable: true,
		});
		const proto = Object.getOwnPropertyDescriptor(clean, "__proto__")?.value as Record<
			string,
			unknown
		>;
		expect(proto).toEqual({ polluted: true });
		expect(Object.hasOwn(proto, "disclosure")).toBe(false);
		expect(Object.hasOwn(clean, "constructor")).toBe(true);
		const constructorValue = Object.getOwnPropertyDescriptor(clean, "constructor")?.value as {
			prototype: { x: number };
		};
		expect(constructorValue.prototype).toEqual({ x: 1 });
		expect(Object.hasOwn(clean, "disclosure")).toBe(false);
		expect(clean.metadata).toEqual({
			keep: "yes",
			nested: { value: 1 },
			items: [{ ok: true }, null, 2],
		});
		expect(clean.empty).toEqual({});
		expect(clean.array).toEqual([]);
		const metadata = clean.metadata as { nested: Record<string, unknown> };
		expect(clean.metadata).not.toBe((parsed as { metadata: unknown }).metadata);
		expect(Object.hasOwn(metadata.nested, "disclosure")).toBe(false);
		const parsedRecord = parsed as Record<string, unknown>;
		expect(Object.getOwnPropertyDescriptor(parsedRecord, "__proto__")?.value).toEqual({
			polluted: true,
			disclosure: { value: "drop" },
		});
		expect(parsedRecord.disclosure).toEqual({ value: "top" });
		expect(parsedRecord.metadata).toEqual({
			keep: "yes",
			nested: { disclosure: "drop", value: 1 },
			items: [{ disclosure: "drop", ok: true }, null, 2],
		});
		expect(Object.getOwnPropertyDescriptor(parsedRecord, "constructor")?.value).toEqual({
			prototype: { x: 1 },
		});
	});

	it("clones nested arrays and returns primitives unchanged", () => {
		const input: unknown = [{ disclosure: "drop", ok: 1 }, [{ disclosure: "drop", value: 2 }]];
		const clean = withoutDisclosure(input);
		expect(clean).toEqual([{ ok: 1 }, [{ value: 2 }]]);
		expect(clean).not.toBe(input);
		expect(input).toEqual([{ disclosure: "drop", ok: 1 }, [{ disclosure: "drop", value: 2 }]]);
		expect(withoutDisclosure(null)).toBeNull();
		expect(withoutDisclosure("value")).toBe("value");
		expect(withoutDisclosure(7)).toBe(7);
	});
});
