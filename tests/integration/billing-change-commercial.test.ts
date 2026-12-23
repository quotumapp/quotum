import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { projectProviderServiceResolver } from "../../src/app/provider-services";
import { createMerchantBillingPort } from "../../src/composition/merchant-billing";
import { merchantSql } from "../../src/composition/merchant-persistence";
import { AdminBillingRepository } from "../../src/db/admin-repository";
import type { MerchantConfig } from "../../src/platform/config";
import type { McpTarget } from "../../src/platform/mcp/authorization";
import { McpChanges } from "../../src/platform/mcp/changes";
import { type MerchantIdentity, MerchantStore } from "../../src/platform/store";
import type { ProjectInstanceContext } from "../../src/projects/context";
import { createProviderCapabilityReads } from "../../src/providers/capability-reads";
import { createProviderRegistry } from "../../src/providers/registry";
import { StripeBillingService } from "../../src/providers/stripe/service";
import { fixtureConnections } from "../../src/testing/connection-fixtures";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import { createFakeStripeBillingClient } from "./helpers/fake-provider-clients";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import { integrationProjectContexts } from "./helpers/platform-fixture";

const localDescribe = describeLocalPostgres(describe, describe.skip);
const merchantConfig: MerchantConfig = {
	projectLimit: 5,
	organizationLimit: 5,
	signupEnabled: true,
	origin: "https://merchant.example.test",
	publicUrl: "https://quotum.dev",
	secret: "merchant-commercial-integration-secret-at-least-32-characters",
	termsVersion: "test-2026-09-05",
	privacyVersion: "test-2026-09-05",
	google: null,
	email: null,
	testMode: true,
	mcp: { origin: "https://api.example.test", writesEnabled: true },
};
let context: LocalPostgresContext;

function sandboxProject(): ProjectInstanceContext {
	const project = integrationProjectContexts().find(
		(candidate) => candidate.projectInstanceKey === "acme-sandbox",
	);
	if (project === undefined) throw new Error("Sandbox integration project was not bootstrapped");
	return project;
}

function billingPortFor(project: ProjectInstanceContext) {
	const registry = createProviderRegistry({
		connections: fixtureConnections(context.env.connectionFixtures),
		getRepository: () => context.repository,
	});
	const base = projectProviderServiceResolver(registry);
	const stripe = createFakeStripeBillingClient();
	const stripeService = new StripeBillingService({
		config: {
			projectKey: project.logicalProjectKey,
			checkoutSuccessUrl: "https://app.integration.test/billing/success",
			checkoutCancelUrl: "https://app.integration.test/billing/cancel",
			portalReturnUrl: "https://app.integration.test/account/billing",
		},
		client: stripe.client,
		repository: context.repository.forProject(project),
	});
	const port = createMerchantBillingPort({
		repository: context.repository,
		reader: new AdminBillingRepository(
			{
				providerReconciliationStaleAfterMs: context.env.providerReconciliationStaleAfterMs,
			},
			context.db as never,
		),
		resolver: context.projectContextResolver,
		providers: {
			...base,
			async stripeBillingService() {
				return stripeService;
			},
		},
		capabilityReads: createProviderCapabilityReads({ registry, facts: context.repository }),
	});
	if (!port.changes) throw new Error("Billing changes port missing");
	return { port, changes: port.changes, stripe };
}

async function createIdentity(project: ProjectInstanceContext) {
	const email = `mcp-commercial-${crypto.randomUUID()}@example.test`;
	const [user] = await context.sql<{ id: string }[]>`
		INSERT INTO platform_auth_users(name,email,email_verified)
		VALUES('Mcp Commercial',${email},true) RETURNING id`;
	if (!user) throw new Error("Could not create test auth user");
	const [principal] = await context.sql<{ id: string }[]>`
		INSERT INTO platform_principals(auth_user_id) VALUES(${user.id}) RETURNING id`;
	if (!principal) throw new Error("Could not create test principal");
	await context.sql`
		INSERT INTO platform_memberships(organization_id,principal_id,role)
		VALUES(${project.organizationId},${principal.id},'Owner')`;
	const [grant] = await context.sql<{ id: string }[]>`
		INSERT INTO platform_mcp_authorizations(
			principal_id,organization_id,client_id,client_name,scopes,permissions,approved_at,expires_at
		) VALUES(
			${principal.id},${project.organizationId},'quotum-claude-code','Commercial integration test',
			'["quotum.read","quotum.billing.write"]'::jsonb,'["operations.write"]'::jsonb,
			now(),now()+interval '30 days'
		) RETURNING id`;
	if (!grant) throw new Error("Could not create test MCP grant");
	const now = new Date();
	const expiresAt = new Date(now.getTime() + 86_400_000);
	const [session] = await context.sql<{ id: string }[]>`
		INSERT INTO platform_merchant_sessions(
			principal_id,token_hash,csrf_hash,auth_method,issuer,subject,created_at,last_seen_at,absolute_expires_at
		) VALUES(
			${principal.id},${crypto.randomUUID()},${crypto.randomUUID()},'password',
			'integration','commercial',${now},${now},${expiresAt}
		) RETURNING id`;
	if (!session) throw new Error("Could not create test merchant session");
	const identity: MerchantIdentity = {
		principalId: principal.id,
		authUserId: user.id,
		sessionId: session.id,
		name: "Mcp Commercial",
		email,
		authMethod: "password",
		issuer: "integration",
		subject: "commercial",
		createdAt: now,
		lastSeenAt: now,
		idleTimeoutMinutes: 1440,
		absoluteExpiresAt: expiresAt,
	};
	return { grantId: grant.id, identity };
}

localDescribe("commercial change private output integration", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
		const project = sandboxProject();
		await context.sql`
			INSERT INTO customers (project_id, billing_account_id)
			VALUES (${project.projectInstanceId}, 'customer-a')`;
	});
	afterAll(async () => {
		await context.sql.close();
	});

	it("delivers a payment setup link only on fresh approval and keeps durable MCP state sanitized", async () => {
		const project = sandboxProject();
		const { port, changes, stripe } = billingPortFor(project);
		const store = new MerchantStore(merchantSql(context.sql), merchantConfig);
		const mcp = new McpChanges(store, changes);
		const { grantId, identity } = await createIdentity(project);
		const target: McpTarget = { projectKey: project.logicalProjectKey, environment: "sandbox" };
		const prepared = await mcp.prepare(grantId, target, {
			action: "commercial.execute",
			parameters: ["customer-a"],
			body: { intent: { kind: "setup_payment", currency: "usd" } },
			requestKey: "commercial-setup-private-output",
			reason: "Exercise hosted payment setup safety",
		});
		expect(prepared.status).toBe("pending");
		expect(JSON.stringify(prepared)).not.toContain("checkout.stripe.test");
		expect(JSON.stringify(prepared)).not.toContain("cs_setup");

		const applied = await mcp.decide(identity, prepared.id, true, null);
		expect(applied.status).toBe("completed");
		const disclosure = applied.disclosure as { kind: string; value: string } | undefined;
		expect(disclosure?.kind).toBe("hostedUrl");
		const setupUrl = disclosure?.value ?? "";
		expect(setupUrl).toMatch(/^https:\/\/checkout\.stripe\.test\/setup\/cs_setup_integration_/);
		const result = applied.result as {
			status: number;
			body: {
				success: true;
				data: {
					kind: string;
					setupId: string;
					status: string;
					expiresAt: string;
					reused: boolean;
					plan: null;
				};
			};
		};
		expect(result).toMatchObject({
			status: 200,
			body: {
				success: true,
				data: {
					kind: "payment_setup",
					status: "awaiting_customer",
					reused: false,
					plan: null,
				},
			},
		});
		expect(result.body.data.setupId).toEqual(expect.any(String));
		expect(result.body.data.expiresAt).toEqual(expect.any(String));
		const resultText = JSON.stringify(result.body);
		expect(resultText).not.toContain(setupUrl);
		expect(resultText).not.toContain("cs_setup");
		expect(resultText).not.toContain("sessionId");
		expect(resultText).not.toContain('"url"');

		const [receipt] = await context.sql<Array<{ result: unknown }>>`
			SELECT result FROM platform_mcp_changes WHERE id=${prepared.id}`;
		expect(receipt?.result).toEqual(result);
		const receiptText = JSON.stringify(receipt?.result ?? null);
		expect(receiptText).not.toContain(setupUrl);
		expect(receiptText).not.toContain("cs_setup");
		expect(receiptText).not.toContain("sessionId");
		expect(receiptText).not.toContain('"url"');
		expect(receiptText).not.toContain("disclosure");

		const viewed = await mcp.get(grantId, prepared.id);
		expect(viewed.result).toEqual(result);
		expect(JSON.stringify(viewed)).not.toContain(setupUrl);
		expect(JSON.stringify(viewed)).not.toContain("cs_setup");
		const recovered = await changes.recover(
			{
				projectInstanceId: project.projectInstanceId,
				actor: "integration-reviewer",
				environment: "sandbox",
			},
			`mcp:${prepared.id}`,
		);
		expect(recovered).toEqual({ status: 200, body: result.body });
		expect(recovered).not.toHaveProperty("disclosure");
		expect(JSON.stringify(recovered)).not.toContain(setupUrl);
		expect(JSON.stringify(recovered)).not.toContain("cs_setup");

		expect(stripe.calls.filter((call) => call === "createCheckoutSession")).toHaveLength(1);
		const setup = await context.repository.getPaymentSetupSession(
			project,
			"customer-a",
			result.body.data.setupId,
		);
		expect(setup.url).toBe(setupUrl);

		const [preview] = await context.sql<Array<{ preview_token: string }>>`
			SELECT preview_token FROM commercial_action_previews
			WHERE project_id=${project.projectInstanceId}
				AND billing_account_id='customer-a'
				AND execution_idempotency_key=${`mcp:${prepared.id}`}
			ORDER BY created_at DESC LIMIT 1`;
		if (!preview) throw new Error("Missing commercial preview row");
		const repeated = await port.dispatch({
			projectInstanceId: project.projectInstanceId,
			actor: `merchant:${identity.principalId}`,
			operation: "commercial.execute",
			parameters: ["customer-a"],
			body: { previewToken: preview.preview_token },
			query: {},
			idempotencyKey: `mcp:${prepared.id}`,
		});
		expect(repeated.status).toBe(200);
		expect(stripe.calls.filter((call) => call === "createCheckoutSession")).toHaveLength(1);

		const later = await mcp.prepare(grantId, target, {
			action: "commercial.execute",
			parameters: ["customer-a"],
			body: { intent: { kind: "setup_payment", currency: "usd" } },
			requestKey: "commercial-setup-reused-link",
			reason: "Exercise an independent proposal reusing an open setup",
		});
		const laterApplied = await mcp.decide(identity, later.id, true, null);
		expect(laterApplied.status).toBe("completed");
		expect(laterApplied).not.toHaveProperty("disclosure");
		const laterResult = laterApplied.result as typeof result;
		expect(laterResult).toEqual({
			status: 200,
			body: {
				success: true,
				data: {
					kind: "payment_setup",
					setupId: result.body.data.setupId,
					status: "awaiting_customer",
					expiresAt: result.body.data.expiresAt,
					reused: true,
					plan: null,
				},
			},
		});
		expect(JSON.stringify(laterApplied)).not.toContain(setupUrl);
		expect(JSON.stringify(laterApplied)).not.toContain("cs_setup");
		expect(JSON.stringify(laterApplied)).not.toContain("sessionId");
		expect(stripe.calls.filter((call) => call === "createCheckoutSession")).toHaveLength(1);
		const [laterReceipt] = await context.sql<Array<{ result: unknown }>>`
			SELECT result FROM platform_mcp_changes WHERE id=${later.id}`;
		expect(laterReceipt?.result).toEqual(laterResult);
		expect(JSON.stringify(laterReceipt?.result ?? null)).not.toContain(setupUrl);
		expect(JSON.stringify(laterReceipt?.result ?? null)).not.toContain("sessionId");
	});
});
