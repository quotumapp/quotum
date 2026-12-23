import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { projectProviderServiceResolver } from "../../src/app/provider-services";
import type { ApplePromotionSigner } from "../../src/billing/apple-promotions";
import { createMerchantBillingPort } from "../../src/composition/merchant-billing";
import { AdminBillingRepository } from "../../src/db/admin-repository";
import { AppleStoreKitService } from "../../src/providers/apple/service";
import { createProviderCapabilityReads } from "../../src/providers/capability-reads";
import { createProviderRegistry } from "../../src/providers/registry";
import { fixtureConnections } from "../../src/testing/connection-fixtures";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import { createFakeAppleStoreKitClient } from "./helpers/fake-provider-clients";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import { publishAiCreditsCatalog } from "./helpers/metering-catalog";

const localDescribe = describeLocalPostgres(describe, describe.skip);
const project = integrationProjectContext();
const contextFor = {
	projectInstanceId: project.projectInstanceId,
	actor: "apple-change-test",
	environment: "production" as const,
};
const linkBody = {
	objectKind: "apple_promotional_offer" as const,
	productExternalId: "premium_monthly",
	offerIdentifier: "spring20",
};
const linkInput = {
	action: "promotions.apple-offers.link",
	parameters: ["launch"],
	body: linkBody,
};
const secondLinkInput = {
	...linkInput,
	body: { ...linkBody, offerIdentifier: "summer10" },
};
let context: LocalPostgresContext;
let signCalls = 0;

function signer(): ApplePromotionSigner {
	return {
		bundleId: "com.acme.app",
		keyId: "TESTKEY",
		sign: () => {
			signCalls += 1;
			throw new Error("Apple offer link management must not sign");
		},
	};
}

function billingChanges(apple: { available: boolean }) {
	const registry = createProviderRegistry({
		connections: fixtureConnections(context.env.connectionFixtures),
		getRepository: () => context.repository,
	});
	const base = projectProviderServiceResolver(registry);
	const fakeApple = createFakeAppleStoreKitClient({
		transactionId: "unused",
		originalTransactionId: "unused",
	});
	const providers = {
		...base,
		async appleStoreKitService(resolvedProject: typeof project) {
			if (!apple.available) return null;
			const promotionSigner = signer();
			return new AppleStoreKitService({
				promotionSigner,
				bundleId: promotionSigner.bundleId,
				environment: "sandbox",
				client: fakeApple.client,
				repository: context.repository.forProject(resolvedProject),
			});
		},
	};
	const port = createMerchantBillingPort({
		repository: context.repository,
		reader: new AdminBillingRepository(
			{
				providerReconciliationStaleAfterMs: context.env.providerReconciliationStaleAfterMs,
			},
			context.db as never,
		),
		resolver: context.projectContextResolver,
		providers,
		capabilityReads: createProviderCapabilityReads({ registry, facts: context.repository }),
	});
	if (!port.changes) throw new Error("Billing changes port missing");
	return { changes: port.changes, appleCalls: fakeApple.calls };
}

async function createPromotion(withOffer: boolean) {
	const result = await context.repository.promotions.createPromotion(
		project,
		{
			key: "launch",
			name: "Launch",
			effect: {
				kind: "discount",
				discount: {
					type: "percent",
					percentOffBps: 1500,
					duration: "forever",
					durationMonths: null,
				},
			},
			allowedChannels: ["ios"],
			targets: [{ kind: "plan", key: "premium" }],
			actor: "test-operator",
			...(withOffer
				? {
						appleOffers: [
							{
								objectKind: "apple_promotional_offer" as const,
								productExternalId: "premium_monthly",
								offerIdentifier: "spring20",
							},
						],
					}
				: {}),
		},
		signer().bundleId,
	);
	return result.promotion;
}

localDescribe("Apple offer billing changes", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
		await publishAiCreditsCatalog(context.repository, project);
		signCalls = 0;
	});
	afterAll(async () => {
		await context.sql.close();
	});

	it("prepares and applies a link through the immutable approval path without signing or early mutation", async () => {
		await createPromotion(false);
		const { changes, appleCalls } = billingChanges({ available: true });
		const preview = await changes.prepare(contextFor, linkInput);
		expect(preview.after).toEqual(linkInput.body);
		expect(preview.before).toMatchObject({
			data: { key: "launch", providerObjects: [] },
		});
		expect(preview.previewToken).toBeUndefined();
		expect(changes.canExecuteDirectly?.(preview)).toBe(false);
		expect(await context.sql`SELECT id FROM promotion_provider_objects`).toHaveLength(0);
		expect(
			await context.sql`SELECT operation_key FROM billing_administration_receipts`,
		).toHaveLength(0);
		expect(signCalls).toBe(0);
		expect(appleCalls).toEqual([]);

		const applied = await changes.apply(contextFor, preview, "mcp:apple-link");
		expect(applied.status).toBe(200);
		const promotion = await context.repository.promotions.getPromotion(project, "launch");
		expect(promotion.providerObjects).toMatchObject([
			{
				provider: "apple",
				objectKind: "apple_promotional_offer",
				productExternalId: "premium_monthly",
				providerAccountId: "com.acme.app",
				externalId: "spring20",
				status: "ready",
			},
		]);
		const receipt =
			await context.sql`SELECT response FROM billing_administration_receipts WHERE operation_key = 'mcp:apple-link'`;
		expect(receipt).toHaveLength(1);
		expect(
			await context.sql<Array<{ actor: string }>>`
				SELECT actor FROM promotion_audit_events
				WHERE project_id = ${project.projectInstanceId} AND action = 'provider_mapping_added'`,
		).toEqual([{ actor: contextFor.actor }]);
		expect(await changes.recover(contextFor, "mcp:apple-link")).toEqual(applied);
		const replay = await changes.apply(contextFor, preview, "mcp:apple-link");
		expect(replay).toEqual(applied);
		expect(await context.sql`SELECT id FROM promotion_provider_objects`).toHaveLength(1);
		expect(signCalls).toBe(0);
		expect(appleCalls).toEqual([]);
	});

	it("refuses stale link and retire previews and retires without a signer", async () => {
		const promotion = await createPromotion(true);
		const offer = promotion.providerObjects[0];
		if (!offer) throw new Error("Expected linked Apple offer");
		const auditBefore = await context.sql`SELECT id FROM promotion_audit_events`;
		const { changes, appleCalls } = billingChanges({ available: false });
		const retireInput = {
			action: "promotions.apple-offers.retire",
			parameters: ["launch", offer.id],
			body: {},
		};
		const retirePreview = await changes.prepare(contextFor, retireInput);
		expect(retirePreview.after).toEqual({});
		expect(retirePreview.before).toMatchObject({
			data: {
				providerObjects: [{ id: offer.id, status: "ready", desiredActive: true }],
			},
		});
		expect(changes.canExecuteDirectly?.(retirePreview)).toBe(false);
		expect(
			await context.sql<
				Array<{ status: string }>
			>`SELECT status FROM promotion_provider_objects WHERE id = ${offer.id}`,
		).toEqual([{ status: "ready" }]);
		expect(await context.sql`SELECT id FROM promotion_audit_events`).toHaveLength(
			auditBefore.length,
		);
		const retired = await changes.apply(contextFor, retirePreview, "mcp:apple-retire");
		expect(retired.status).toBe(200);
		expect(
			await context.sql<
				Array<{ status: string; desired_active: boolean }>
			>`SELECT status, desired_active FROM promotion_provider_objects WHERE id = ${offer.id}`,
		).toEqual([{ status: "retired", desired_active: false }]);
		expect((await context.sql`SELECT id FROM promotion_audit_events`).length).toBe(
			auditBefore.length + 1,
		);

		const { changes: linkChanges, appleCalls: linkAppleCalls } = billingChanges({
			available: true,
		});
		const linkPreview = await linkChanges.prepare(contextFor, secondLinkInput);
		await context.repository.applePromotions.link(
			project,
			"launch",
			secondLinkInput.body,
			signer(),
			"other-operator",
		);
		const staleLink = await linkChanges.apply(contextFor, linkPreview, "mcp:apple-link-stale");
		expect(staleLink).toMatchObject({
			status: 409,
			body: { success: false, error: { code: "BILLING_CHANGE_STALE" } },
		});

		const linked = await context.repository.promotions.getPromotion(project, "launch");
		const second = linked.providerObjects.find((entry) => entry.externalId === "summer10");
		if (!second) throw new Error("Expected second linked Apple offer");
		const staleRetirePreview = await changes.prepare(contextFor, {
			action: "promotions.apple-offers.retire",
			parameters: ["launch", second.id],
			body: {},
		});
		await context.repository.applePromotions.retire(project, "launch", second.id, "other-operator");
		const staleRetire = await changes.apply(
			contextFor,
			staleRetirePreview,
			"mcp:apple-retire-stale",
		);
		expect(staleRetire).toMatchObject({
			status: 409,
			body: { success: false, error: { code: "BILLING_CHANGE_STALE" } },
		});
		expect(signCalls).toBe(0);
		expect(appleCalls).toEqual([]);
		expect(linkAppleCalls).toEqual([]);
	});

	it("requires the Apple signer while preparing a link and leaves offers unchanged on refusal", async () => {
		await createPromotion(false);
		const { changes, appleCalls } = billingChanges({ available: false });
		await expect(changes.prepare(contextFor, linkInput)).rejects.toMatchObject({
			code: "BILLING_CHANGE_PREVIEW_FAILED",
			status: 501,
		});
		expect(await context.sql`SELECT id FROM promotion_provider_objects`).toHaveLength(0);
		expect(
			await context.sql`SELECT operation_key FROM billing_administration_receipts`,
		).toHaveLength(0);
		expect(signCalls).toBe(0);
		expect(appleCalls).toEqual([]);
	});
});
