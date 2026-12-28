import { describe, expect, it } from "bun:test";
import { coversPreview, needsPickup } from "../../../src/platform/mcp/preferences";

const preview = (action: string, body: unknown = {}) => ({
	input: { action, body, parameters: [] },
	before: null,
	after: null,
	fingerprint: "test",
});

describe("MCP approval settings", () => {
	it("always requires review for profile and versioned entity changes", () => {
		for (const action of ["customers.create", "customers.update", "entities.edit"]) {
			for (const additive of [true, false])
				expect(
					coversPreview(
						[action, "entities.write.update", "entities.write.new"],
						preview(action),
						additive,
					),
				).toBe(false);
		}
	});
	it("matches the classified entity or catalog operation independently", () => {
		for (const [action, create, other] of [
			["entities.write", "entities.write.new", "entities.write.update"],
			["catalog.publish", "catalog.publish.additive", "catalog.publish.other"],
		] as const) {
			expect(coversPreview([create], preview(action), true)).toBe(true);
			expect(coversPreview([create], preview(action), false)).toBe(false);
			expect(coversPreview([other], preview(action), true)).toBe(false);
			expect(coversPreview([other], preview(action), false)).toBe(true);
		}
	});
	it("requires Auto for each embedded promotion action", () => {
		const create = "promotions.create";
		const add = "promotions.codes.add";
		const link = "promotions.apple-offers.link";
		const combined = preview(create, { codes: ["ABC"], appleOffers: [{}] });
		expect(coversPreview([create, add], combined, false)).toBe(false);
		expect(coversPreview([create, link], combined, false)).toBe(false);
		expect(coversPreview([create, link, add], combined, false)).toBe(true);
		expect(coversPreview([create], preview(create), false)).toBe(true);
	});
	it("reserves hosted payment links and secrets for the browser", () => {
		for (const kind of ["checkout_plan", "checkout_product", "setup_payment"])
			expect(needsPickup(preview("commercial.execute", { intent: { kind } }))).toBe(true);
		for (const kind of ["cancel", "uncancel", "subscription_change"])
			expect(needsPickup(preview("commercial.execute", { intent: { kind } }))).toBe(false);
		for (const action of [
			"credentials.rotate",
			"webhooks.endpoints.create",
			"webhooks.endpoints.rotate-secret",
		])
			expect(needsPickup(preview(action))).toBe(true);
	});
});
