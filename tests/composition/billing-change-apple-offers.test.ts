import { describe, expect, it } from "bun:test";
import {
	billingChangeActions,
	prepareBillingChangeSchema,
} from "../../src/composition/billing-change-actions";
import { createBillingChangesPort } from "../../src/composition/billing-changes";
import type { BillingRepository } from "../../src/db/repository";
import type {
	MerchantBillingCommand,
	MerchantBillingPort,
} from "../../src/platform/application/billing-port";

const context = {
	projectInstanceId: "00000000-0000-4000-8000-000000000001",
	actor: "reviewer",
	environment: "production" as const,
};
const offerId = "11111111-1111-4111-8111-111111111111";
const linkInput = {
	action: "promotions.apple-offers.link",
	parameters: ["launch"],
	body: {
		objectKind: "apple_promotional_offer",
		productExternalId: "premium_monthly",
		offerIdentifier: "spring20",
	},
};
const retireInput = {
	action: "promotions.apple-offers.retire",
	parameters: ["launch", offerId],
	body: {},
};

interface Offer {
	id: string;
	provider: "apple";
	objectKind: "apple_promotional_offer" | "apple_offer_code";
	externalId: string;
	productExternalId: string;
	providerAccountId: string;
	status: "ready" | "retired";
	desiredActive: boolean;
	providerActive: boolean | null;
	error: string | null;
	attempts: number;
	updatedAt: string;
}

function appleChanges(options: { signer?: boolean; offers?: Offer[] } = {}) {
	let signer = options.signer ?? true;
	let offers = options.offers ?? [];
	const applied: MerchantBillingCommand[] = [];
	const previews: MerchantBillingCommand[] = [];
	const receipts = new Map<string, unknown>();
	const detail = () => ({
		success: true,
		data: {
			id: "promotion-1",
			key: "launch",
			name: "Launch",
			status: "active",
			providerObjects: offers,
		},
	});
	const port = {
		dispatch: async (command: MerchantBillingCommand) => {
			if (command.operation === "promotions.detail") return { status: 200, body: detail() };
			if (command.idempotencyKey?.startsWith("mcp-preview:")) {
				previews.push(command);
				if (command.operation === "promotions.apple-offers.link" && !signer)
					return {
						status: 501,
						body: {
							success: false,
							error: { code: "BILLING_PROVIDER_NOT_CONFIGURED", message: "Apple unavailable" },
						},
					};
				return { status: 200, body: detail() };
			}
			if (command.idempotencyKey?.startsWith("mcp:")) {
				applied.push(command);
				if (command.operation === "promotions.apple-offers.link") {
					const body = command.body as {
						objectKind: Offer["objectKind"];
						productExternalId: string;
						offerIdentifier: string;
					};
					offers = [
						...offers,
						{
							id: offerId,
							provider: "apple",
							objectKind: body.objectKind,
							externalId: body.offerIdentifier,
							productExternalId: body.productExternalId,
							providerAccountId: "com.acme.app",
							status: "ready",
							desiredActive: true,
							providerActive: null,
							error: null,
							attempts: 0,
							updatedAt: "2026-12-23T00:00:00.000Z",
						},
					];
				}
				if (command.operation === "promotions.apple-offers.retire") {
					offers = offers.map((offer) =>
						offer.id === command.parameters[1]
							? { ...offer, status: "retired", desiredActive: false }
							: offer,
					);
				}
				return { status: 200, body: detail() };
			}
			return { status: 200, body: { success: true, data: {} } };
		},
	} as unknown as MerchantBillingPort;
	const repository = {
		administrationTarget: async () => null,
		previewAdministration: async (work: (repository: BillingRepository) => Promise<unknown>) =>
			work(repository),
		withAdministrationReceipt: async (
			_project: string,
			key: string,
			_hash: string,
			work: (repository: BillingRepository) => Promise<{ status: number; body: unknown }>,
		) => {
			if (receipts.has(key)) return receipts.get(key);
			const result = await work(repository);
			receipts.set(key, result);
			return result;
		},
		administrationReceipt: async (_project: string, key: string) => receipts.get(key) ?? null,
	} as unknown as BillingRepository;
	return {
		port: createBillingChangesPort(repository, () => port),
		setSigner: (value: boolean) => {
			signer = value;
		},
		setOffers: (value: Offer[]) => {
			offers = value;
		},
		applied,
		previews,
		receipts,
	};
}

describe("Apple offer billing change descriptors", () => {
	it("declares both console shapes with the existing operations role and confirmation path", () => {
		for (const [action, parameters, body] of [
			["promotions.apple-offers.link", ["launch"], linkInput.body],
			["promotions.apple-offers.retire", ["launch", offerId], {}],
		] as const) {
			const descriptor = billingChangeActions.find((candidate) => candidate.action === action);
			expect(descriptor).toMatchObject({
				action,
				capability: "operations.write",
				stepUpAction: "operations.write",
				alwaysSensitive: false,
				read: "promotions.detail",
			});
			expect(descriptor?.preview).toBeUndefined();
			expect(
				prepareBillingChangeSchema.safeParse({
					requestKey: "apple-request",
					reason: "Manage Apple offer",
					change: { action, parameters, body },
				}).success,
			).toBe(true);
		}
		expect(
			prepareBillingChangeSchema.safeParse({
				requestKey: "apple-request",
				reason: "Manage Apple offer",
				change: {
					...linkInput,
					body: { ...linkInput.body, objectKind: "coupon" },
				},
			}).success,
		).toBe(false);
		expect(
			prepareBillingChangeSchema.safeParse({
				requestKey: "apple-request",
				reason: "Manage Apple offer",
				change: { ...linkInput, parameters: [] },
			}).success,
		).toBe(false);
		expect(
			prepareBillingChangeSchema.safeParse({
				requestKey: "apple-request",
				reason: "Manage Apple offer",
				change: { ...retireInput, parameters: ["launch", "not-a-uuid"] },
			}).success,
		).toBe(false);
		expect(
			prepareBillingChangeSchema.safeParse({
				requestKey: "apple-request",
				reason: "Manage Apple offer",
				change: { ...retireInput, body: { extra: true } },
			}).success,
		).toBe(false);
	});

	it("previews a link without mutating offers, requires the signer, and applies it", async () => {
		const changes = appleChanges();
		const preview = await changes.port.prepare(context, linkInput);
		expect(changes.previews).toHaveLength(1);
		expect(changes.previews[0]).toMatchObject({
			operation: "promotions.apple-offers.link",
			parameters: ["launch"],
			body: linkInput.body,
		});
		expect(changes.previews[0]?.idempotencyKey).toMatch(/^mcp-preview:/);
		expect(changes.applied).toEqual([]);
		expect(
			(preview.before as { data: { providerObjects: unknown[] } }).data.providerObjects,
		).toEqual([]);
		expect(changes.port.canExecuteDirectly?.(preview)).toBe(false);
		const applied = await changes.port.apply(context, preview, "mcp:link-1");
		expect(applied.status).toBe(200);
		expect(changes.applied).toHaveLength(1);
		expect(changes.applied[0]).toMatchObject({
			operation: "promotions.apple-offers.link",
			parameters: ["launch"],
			body: linkInput.body,
			idempotencyKey: "mcp:link-1",
		});
		expect(await changes.port.recover(context, "mcp:link-1")).toEqual(applied);

		changes.setSigner(false);
		await expect(changes.port.prepare(context, linkInput)).rejects.toMatchObject({
			code: "BILLING_CHANGE_PREVIEW_FAILED",
			status: 501,
		});
	});

	it("previews and applies a retirement, including when the Apple signer is unavailable", async () => {
		const offer: Offer = {
			id: offerId,
			provider: "apple",
			objectKind: "apple_promotional_offer",
			externalId: "spring20",
			productExternalId: "premium_monthly",
			providerAccountId: "com.acme.app",
			status: "ready",
			desiredActive: true,
			providerActive: null,
			error: null,
			attempts: 0,
			updatedAt: "2026-12-23T00:00:00.000Z",
		};
		const changes = appleChanges({ signer: false, offers: [offer] });
		const preview = await changes.port.prepare(context, retireInput);
		expect(changes.previews).toHaveLength(1);
		expect(changes.previews[0]).toMatchObject({
			operation: "promotions.apple-offers.retire",
			parameters: ["launch", offerId],
			body: {},
		});
		expect(changes.applied).toEqual([]);
		expect(
			(preview.before as { data: { providerObjects: Offer[] } }).data.providerObjects[0]?.status,
		).toBe("ready");
		const applied = await changes.port.apply(context, preview, "mcp:retire-1");
		expect(applied.status).toBe(200);
		expect(changes.applied).toHaveLength(1);
		expect(changes.applied[0]).toMatchObject({
			operation: "promotions.apple-offers.retire",
			parameters: ["launch", offerId],
			body: {},
		});
		expect(changes.applied[0]?.idempotencyKey).toBe("mcp:retire-1");
	});

	it("refuses a stale offer snapshot, including a retired or newly linked offer", async () => {
		const first: Offer = {
			id: offerId,
			provider: "apple",
			objectKind: "apple_promotional_offer",
			externalId: "spring20",
			productExternalId: "premium_monthly",
			providerAccountId: "com.acme.app",
			status: "ready",
			desiredActive: true,
			providerActive: null,
			error: null,
			attempts: 0,
			updatedAt: "2026-12-23T00:00:00.000Z",
		};
		const changes = appleChanges({ offers: [first] });
		const linkPreview = await changes.port.prepare(context, linkInput);
		changes.setOffers([{ ...first, status: "retired", desiredActive: false }]);
		expect(await changes.port.apply(context, linkPreview, "mcp:link-stale")).toEqual({
			status: 409,
			body: {
				success: false,
				error: {
					code: "BILLING_CHANGE_STALE",
					message: "The reviewed state changed. Prepare a new proposal.",
				},
			},
		});
		expect(changes.applied).toEqual([]);

		const retiredChanges = appleChanges({ offers: [first] });
		const retirePreview = await retiredChanges.port.prepare(context, retireInput);
		retiredChanges.setOffers([
			first,
			{
				...first,
				id: "22222222-2222-4222-8222-222222222222",
				externalId: "summer10",
				updatedAt: "2026-12-23T00:01:00.000Z",
			},
		]);
		expect(
			(await retiredChanges.port.apply(context, retirePreview, "mcp:retire-stale")).status,
		).toBe(409);
		expect(retiredChanges.applied).toEqual([]);
	});
});
