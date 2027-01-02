import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createApp } from "../../src/app";
import { PostgresProjectInstanceContextResolver } from "../../src/composition/project-instance-persistence";
import { createBillingReadinessCheck } from "../../src/composition/runtime-readiness";
import type {
	InvitationView,
	MerchantSessionView,
	OnboardingDraftView,
	ProvisioningOperationView,
	StepUpChallengeView,
	TeamView,
} from "../../src/platform/contracts";
import { capabilitiesFor, SESSION_COOKIE } from "../../src/platform/security";
import { mutationTarget } from "../../src/platform/step-up";
import type { ProviderEnvironmentCapabilities } from "../../src/providers/capability-read-types";
import { storedCommercialPreview } from "../../tests/helpers/commercial-preview";
import { createDeferred } from "../../tests/helpers/deferred";
import {
	assertOpenApiResponse,
	testRequest,
	withOpenApiAssertions,
} from "../../tests/helpers/openapi";
import { createIntegrationBillingEnv } from "../../tests/integration/helpers/local-postgres";
import {
	MerchantBrowser,
	merchantFixture,
	serviceToken,
	grant as stepUpGrant,
	testConfig,
} from "./fixture";

const f = merchantFixture();
beforeEach(async () => {
	f.store.config.projectLimit = 5;
	await f.reset();
});
afterAll(() => f.sql.close());
async function onboard(browser: MerchantBrowser, orgSlug = "acme") {
	const org = await browser.json<OnboardingDraftView>("/api/platform/onboarding/organization", {
		name: "Acme Company",
		slug: orgSlug,
	});
	const draft = await browser.json<OnboardingDraftView>("/api/platform/onboarding/project", {
		name: "Example Project",
		key: "example",
		revision: org.revision,
	});
	const operation = await browser.json<ProvisioningOperationView>(
		"/api/platform/onboarding/provision",
		{ revision: draft.revision },
		{ key: "provision-one" },
	);
	return { org, draft, operation };
}
const sandbox = {
	"x-quotum-organization": "acme",
	"x-quotum-project": "example",
	"x-quotum-environment": "sandbox",
};
const promotionBody = {
	name: "Launch discount",
	effect: {
		kind: "discount",
		discount: { type: "percent", percentOffBps: 1500, duration: "forever" },
	},
	codes: [{ code: "LAUNCH" }],
};
// The fixture pool is shared by the app and this file, so a blocked request, the transaction
// holding the lock and each poll each occupy one of its connections.
async function waitForOrganizationLockWaiter(): Promise<void> {
	const deadline = Date.now() + 3_000;
	while (Date.now() < deadline) {
		// The pattern matches the lock by id and the older lock by slug, so a step that is not fixed
		// still reaches its assertion instead of hanging here.
		const [waiter] = await f.sql<
			{ waiting: number }[]
		>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock' AND query LIKE '%platform_organizations%FOR UPDATE%'`;
		if (waiter && waiter.waiting > 0) return;
		await Bun.sleep(20);
	}
	throw new Error("No onboarding step waited on the organization lock");
}
describe("merchant platform transactions", () => {
	it("uses canonical sandbox credentials without deployment customer configuration", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		const { operation } = await onboard(browser);
		const team = await browser.json<TeamView>("/api/platform/team?organization=acme");
		expect(team.roleDefinitions.map((definition) => definition.role)).toEqual([
			"Owner",
			"Admin",
			"Developer",
			"Operator",
			"Viewer",
		]);
		for (const definition of team.roleDefinitions)
			expect(definition.capabilities).toEqual(capabilitiesFor(definition.role));
		const issued = await browser.json<{ credential: string }>(
			`/api/platform/provisioning/${operation.id}/credential`,
			{},
		);
		expect(issued.credential).toMatch(/^sqpk_[A-Za-z0-9_-]{43}$/u);
		const resolver = new PostgresProjectInstanceContextResolver(f.client);
		const resolved = await resolver.resolveCredential(issued.credential);
		expect(resolved.kind).toBe("resolved");
		if (resolved.kind !== "resolved") throw new Error("Expected canonical credential");
		expect(resolved.context).toMatchObject({
			organizationSlug: "acme",
			logicalProjectKey: "example",
			environment: "sandbox",
		});
		const env = createIntegrationBillingEnv(process.env.POSTGRES_URI ?? "");
		const billing = withOpenApiAssertions(createApp({ env, projectContextResolver: resolver }));
		expect(
			(
				await testRequest(billing, "/v1/admin/stats/summary", {
					headers: { authorization: `Bearer ${issued.credential}` },
				})
			).status,
		).toBe(200);
		expect(await createBillingReadinessCheck(f.client)()).toBe(true);
		await f.sql`UPDATE platform_organizations SET status='suspended' WHERE slug='acme'`;
		expect(
			(
				await testRequest(billing, "/v1/admin/stats/summary", {
					headers: { authorization: `Bearer ${issued.credential}` },
				})
			).status,
		).toBe(401);
	});
	it("lists each visible project once in the session, with its environments", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		const projects = async () =>
			(await browser.json<MerchantSessionView>("/api/platform/session")).projects.map(
				({ key, name, organizationSlug, environments }) => ({
					key,
					name,
					organizationSlug,
					environments,
				}),
			);
		const example = {
			key: "example",
			name: "Example Project",
			organizationSlug: "acme",
			environments: [
				{ environment: "production" as const, active: true },
				{ environment: "sandbox" as const, active: true },
			],
		};
		expect(await projects()).toEqual([example]);

		// A project exists before provisioning creates its instances; it is still listed.
		await f.sql`INSERT INTO platform_projects(organization_id,name,key) SELECT id,'Pending Project','pending' FROM platform_organizations WHERE slug='acme'`;
		expect(await projects()).toEqual([
			example,
			{ key: "pending", name: "Pending Project", organizationSlug: "acme", environments: [] },
		]);

		// Visibility follows the membership and the organization, exactly as the memberships do.
		await f.sql`UPDATE platform_memberships SET status='suspended'`;
		expect(await projects()).toEqual([]);
		await f.sql`UPDATE platform_memberships SET status='active'`;
		expect(await projects()).toHaveLength(2);
		await f.sql`UPDATE platform_organizations SET status='suspended' WHERE slug='acme'`;
		expect(await projects()).toEqual([]);
	});
	it("answers another organization's provisioning operation as not found", async () => {
		const owner = new MerchantBrowser(f);
		await owner.signup();
		const { operation } = await onboard(owner);
		const other = new MerchantBrowser(f);
		await other.signup("other@example.com");
		const unknown = crypto.randomUUID();
		for (const id of [operation.id, unknown]) {
			for (const [path, body] of [
				[`/api/platform/provisioning/${id}`, undefined],
				[`/api/platform/provisioning/${id}/retry`, {}],
				[`/api/platform/provisioning/${id}/credential`, {}],
				[`/api/platform/provisioning/${id}/rotate`, {}],
			] as const) {
				const response = await other.request(path, body);
				expect([path, response.status, (await response.json()).error?.code]).toEqual([
					path,
					404,
					"NOT_FOUND",
				]);
			}
		}
		expect(await f.sql`SELECT id FROM platform_project_api_credentials`).toHaveLength(0);
	});
	it("resumes partial provisioning without duplicating environments or exposing credentials", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		f.failProvisioning("production");
		const { operation, draft } = await onboard(browser);
		expect(operation.status).toBe("partially_provisioned");
		expect(operation.steps.find((s) => s.environment === "sandbox")?.status).toBe("succeeded");
		expect(await f.sql`SELECT id FROM projects`).toHaveLength(1);
		f.failProvisioning(null);
		const complete = await browser.json<ProvisioningOperationView>(
			`/api/platform/provisioning/${operation.id}/retry`,
			{},
		);
		expect(complete.status).toBe("succeeded");
		await browser.json(
			"/api/platform/onboarding/provision",
			{ revision: draft.revision },
			{ key: "provision-one" },
		);
		expect(await f.sql`SELECT id FROM platform_projects`).toHaveLength(1);
		expect(await f.sql`SELECT id FROM projects`).toHaveLength(2);
		expect(
			(
				await f.sql`SELECT lifecycle_status='active' AS active FROM projects WHERE environment='production'`
			)[0].active,
		).toBe(true);
		const credential = await browser.json<{ credential: string }>(
			`/api/platform/provisioning/${operation.id}/credential`,
			{},
			{ key: "deliver-once" },
		);
		expect(credential.credential).toMatch(/^sqpk_[A-Za-z0-9_-]{43}$/u);
		expect(
			(
				await browser.json<{ credential: string | null }>(
					`/api/platform/provisioning/${operation.id}/credential`,
					{},
					{ key: "deliver-once" },
				)
			).credential,
		).toBeNull();
		const stored = JSON.stringify(await f.sql`SELECT result FROM platform_idempotency`);
		expect(stored.includes(credential.credential)).toBe(false);
		// The database dates the key it issued; an application clock running behind it must not make
		// the replaced key's revocation precede its creation.
		f.advance(-60_000);
		const rotated = await browser.json<{ credential: string }>(
			`/api/platform/provisioning/${operation.id}/rotate`,
			{},
			{ key: "rotate-once" },
		);
		expect(rotated.credential).toMatch(/^sqpk_[A-Za-z0-9_-]{43}$/u);
		expect(rotated.credential !== credential.credential).toBe(true);
		await browser.json(
			`/api/platform/provisioning/${operation.id}/rotate`,
			{},
			{ key: "rotate-once" },
		);
		expect(await f.sql`SELECT id FROM platform_project_api_credentials`).toHaveLength(2);
		expect(
			await f.sql`SELECT id FROM platform_project_api_credentials WHERE revoked_at IS NULL`,
		).toHaveLength(1);
		const resolver = new PostgresProjectInstanceContextResolver(f.client);
		expect(await resolver.resolveCredential(credential.credential)).toEqual({
			kind: "ineligible",
		});
		expect(await resolver.resolveCredential(rotated.credential)).toMatchObject({
			kind: "resolved",
			context: { environment: "sandbox" },
		});
	});
	it("adds a project to an existing organization outside the onboarding draft", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		const { operation: first } = await onboard(browser);
		const body = { organizationSlug: "acme", name: "Second Project", key: "second" };
		const created = await browser.json<ProvisioningOperationView>("/api/platform/projects", body, {
			key: "create-second",
		});
		expect(created).toMatchObject({
			status: "succeeded",
			projectKey: "second",
			organizationSlug: "acme",
			credentialDelivery: "available",
		});
		expect(created.id).not.toBe(first.id);
		expect(created.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
		// The operation belongs to no draft, and the first project's draft is left as it was.
		expect(
			await f.sql`SELECT draft_id FROM platform_provisioning_operations WHERE id=${created.id}`,
		).toEqual([{ draft_id: null }]);
		expect(await browser.json<OnboardingDraftView>("/api/platform/onboarding")).toMatchObject({
			status: "ready",
			operationId: first.id,
			project: { key: "example" },
		});
		const session = await browser.json<MerchantSessionView>("/api/platform/session");
		expect(session.projects.map(({ key }) => key).sort()).toEqual(["example", "second"]);
		expect(session.projects.find(({ key }) => key === "second")?.environments).toEqual([
			{ environment: "production", active: true },
			{ environment: "sandbox", active: true },
		]);
		const credential = await browser.json<{ credential: string }>(
			`/api/platform/provisioning/${created.id}/credential`,
			{},
			{ key: "deliver-second" },
		);
		expect(credential.credential).toMatch(/^sqpk_[A-Za-z0-9_-]{43}$/u);

		// The same key answers with the same operation and creates nothing more.
		expect(
			(
				await browser.json<ProvisioningOperationView>("/api/platform/projects", body, {
					key: "create-second",
				})
			).id,
		).toBe(created.id);
		expect(await f.sql`SELECT id FROM platform_projects`).toHaveLength(2);
		expect(await f.sql`SELECT id FROM projects`).toHaveLength(4);
		const changed = await browser.request(
			"/api/platform/projects",
			{ ...body, name: "Renamed Project" },
			{ key: "create-second" },
		);
		expect([changed.status, (await changed.json()).error?.code]).toEqual([
			409,
			"IDEMPOTENCY_CONFLICT",
		]);
	});
	it("refuses a project key the organization uses and a project beyond the organization's cap", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		const create = async (key: string, projectKey: string) => {
			const response = await browser.request(
				"/api/platform/projects",
				{ organizationSlug: "acme", name: "Another Project", key: projectKey },
				{ key },
			);
			return [response.status, (await response.json()).error?.code ?? null];
		};
		expect(await create("duplicate-key", "example")).toEqual([409, "PROJECT_KEY_UNAVAILABLE"]);
		expect(await f.sql`SELECT id FROM platform_projects`).toHaveLength(1);
		// A key is unique within its organization only.
		const other = new MerchantBrowser(f);
		await f.sql`DELETE FROM platform_rate_limits`;
		await other.signup("other@example.com");
		await other.json("/api/platform/onboarding/organization", { name: "Other", slug: "other-co" });
		expect(
			(
				await other.json<ProvisioningOperationView>("/api/platform/projects", {
					organizationSlug: "other-co",
					name: "Example Project",
					key: "example",
				})
			).projectKey,
		).toBe("example");

		await f.sql`UPDATE projects SET lifecycle_status='suspended' WHERE platform_project_id IN (SELECT p.id FROM platform_projects p JOIN platform_organizations o ON o.id=p.organization_id WHERE o.slug='acme')`;
		f.store.config.projectLimit = 1;
		expect(await create("over-the-cap", "third")).toEqual([409, "PROJECT_LIMIT_REACHED"]);
		expect(await f.sql`SELECT key FROM platform_projects`).toHaveLength(2);
		f.store.config.projectLimit = 2;
		expect(await create("under-the-cap", "third")).toEqual([200, null]);
	});
	it("lets only members who may create projects add one", async () => {
		const owner = new MerchantBrowser(f);
		await owner.signup();
		await onboard(owner);
		const create = async (key: string) => {
			const response = await owner.request(
				"/api/platform/projects",
				{ organizationSlug: "acme", name: "Second Project", key: "second" },
				{ key },
			);
			return [response.status, (await response.json()).error?.code ?? null];
		};
		for (const role of ["Viewer", "Operator"]) {
			await f.sql`UPDATE platform_memberships SET role=${role}`;
			expect([role, ...(await create(`denied-${role}`))]).toEqual([role, 403, "FORBIDDEN"]);
		}
		expect(await f.sql`SELECT id FROM platform_projects`).toHaveLength(1);
		const stranger = new MerchantBrowser(f);
		await f.sql`DELETE FROM platform_rate_limits`;
		await stranger.signup("stranger@example.com");
		const refused = await stranger.request(
			"/api/platform/projects",
			{ organizationSlug: "acme", name: "Second Project", key: "second" },
			{ key: "stranger-key" },
		);
		expect([refused.status, (await refused.json()).error?.code]).toEqual([403, "FORBIDDEN"]);
		await f.sql`UPDATE platform_memberships SET role='Developer'`;
		expect(await create("developer-key")).toEqual([200, null]);
		expect(await f.sql`SELECT id FROM platform_projects`).toHaveLength(2);
	});
	it("resumes a project added to an existing organization after a failed environment", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		f.failProvisioning("production");
		const partial = await browser.json<ProvisioningOperationView>("/api/platform/projects", {
			organizationSlug: "acme",
			name: "Second Project",
			key: "second",
		});
		expect(partial).toMatchObject({ status: "partially_provisioned", retryable: true });
		f.failProvisioning(null);
		const complete = await browser.json<ProvisioningOperationView>(
			`/api/platform/provisioning/${partial.id}/retry`,
			{},
		);
		expect(complete.status).toBe("succeeded");
		expect(
			await f.sql`SELECT i.environment FROM projects i JOIN platform_projects p ON p.id=i.platform_project_id WHERE p.key='second' ORDER BY i.environment`,
		).toEqual([{ environment: "production" }, { environment: "sandbox" }]);
	});
	it("renames the draft's organization when step 1 is revisited before provisioning", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		const org = await browser.json<OnboardingDraftView>("/api/platform/onboarding/organization", {
			name: "Acme Company",
			slug: "acme",
		});
		const unchanged = await browser.json<OnboardingDraftView>(
			"/api/platform/onboarding/organization",
			{ name: "Acme Company", slug: "acme", revision: org.revision },
		);
		expect(unchanged.revision).toBe(org.revision);
		const errorCode = async (body: unknown) => {
			const response = await browser.request("/api/platform/onboarding/organization", body);
			return [response.status, (await response.json()).error?.code];
		};
		await f.sql`INSERT INTO platform_organizations(name,slug) VALUES('Taken','taken')`;
		expect(await errorCode({ name: "Acme", slug: "taken", revision: org.revision })).toEqual([
			409,
			"SLUG_UNAVAILABLE",
		]);
		expect(await errorCode({ name: "Acme", slug: "acme-labs" })).toEqual([409, "DRAFT_CHANGED"]);
		expect(await errorCode({ name: "Acme", slug: "acme-labs", revision: 999 })).toEqual([
			409,
			"DRAFT_CHANGED",
		]);
		const renamed = await browser.json<OnboardingDraftView>(
			"/api/platform/onboarding/organization",
			{ name: "Acme Labs", slug: "acme-labs", revision: org.revision },
		);
		expect(renamed.organization).toMatchObject({ name: "Acme Labs", slug: "acme-labs" });
		expect(renamed.organization?.id).toBe(org.organization?.id);
		expect(renamed.revision).toBe(org.revision + 1);
		const session = await browser.json<MerchantSessionView>("/api/platform/session");
		expect(session.memberships.map((m) => m.organizationSlug)).toEqual(["acme-labs"]);
		expect(
			await f.sql`SELECT metadata FROM platform_audit_events WHERE action='organization.updated'`,
		).toEqual([{ metadata: { previous: { name: "Acme Company", slug: "acme" } } }]);
		const draft = await browser.json<OnboardingDraftView>("/api/platform/onboarding/project", {
			name: "Example Project",
			key: "example",
			revision: renamed.revision,
		});
		await browser.json("/api/platform/onboarding/provision", { revision: draft.revision });
		const started = await browser.json<OnboardingDraftView>("/api/platform/onboarding");
		expect(
			await errorCode({ name: "Acme", slug: "acme-labs", revision: started.revision }),
		).toEqual([409, "DRAFT_CHANGED"]);
	});
	it("refuses organization and project names with control or text-direction characters", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		const errorCode = async (path: string, body: unknown) => {
			const response = await browser.request(path, body);
			return [response.status, (await response.json()).error?.code];
		};
		for (const name of [
			"Acme\u0000Company",
			"Acme\r\nBcc: victim@example.com",
			"Acme\u202eynapmoC",
			"Acme\u2066Company\u2069",
			"a".repeat(101),
		])
			expect(
				await errorCode("/api/platform/onboarding/organization", { name, slug: "acme" }),
			).toEqual([400, "INVALID_REQUEST"]);
		const org = await browser.json<OnboardingDraftView>("/api/platform/onboarding/organization", {
			name: "  شركة Acme 🙂  ",
			slug: "acme",
		});
		expect(org.organization?.name).toBe("شركة Acme 🙂");
		for (const name of ["Example\u0000Project", "Example\nProject", "Example\u202eProject"])
			expect(
				await errorCode("/api/platform/onboarding/project", {
					name,
					key: "example",
					revision: org.revision,
				}),
			).toEqual([400, "INVALID_REQUEST"]);
		expect(await f.sql`SELECT name FROM platform_organizations`).toEqual([
			{ name: "شركة Acme 🙂" },
		]);
	});
	it("reports a concurrent organization rename loser as a changed draft", async () => {
		const first = new MerchantBrowser(f);
		await first.signup();
		const original = await first.json<OnboardingDraftView>(
			"/api/platform/onboarding/organization",
			{ name: "Acme Company", slug: "acme" },
		);
		const second = new MerchantBrowser(f);
		await f.sql`DELETE FROM platform_rate_limits`;
		await second.login("owner@example.com");

		const responses = await Promise.all([
			first.request(
				"/api/platform/onboarding/organization",
				{ name: "First Rename", slug: "first-rename", revision: original.revision },
				{ key: "first-concurrent-rename" },
			),
			second.request(
				"/api/platform/onboarding/organization",
				{ name: "Second Rename", slug: "second-rename", revision: original.revision },
				{ key: "second-concurrent-rename" },
			),
		]);
		expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
		const loser = responses.find((response) => response.status === 409);
		if (!loser) throw new Error("Expected one concurrent rename to lose");
		expect((await loser.json()).error?.code).toBe("DRAFT_CHANGED");
	});
	it("reports a rename that commits while a draft step waits as a changed draft", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		const org = await browser.json<OnboardingDraftView>("/api/platform/onboarding/organization", {
			name: "Acme Company",
			slug: "acme",
		});
		const organizationId = org.organization?.id;
		await browser.json("/api/platform/onboarding/project", {
			name: "Example Project",
			key: "example",
			revision: org.revision,
		});
		const steps = [
			// Unchanged name and slug: before the fix this answered 200 with the stale draft.
			{
				path: "/api/platform/onboarding/organization",
				slug: "acme-one",
				body: (revision: number) => ({ name: "Acme Company", slug: "acme", revision }),
			},
			{
				path: "/api/platform/onboarding/project",
				slug: "acme-two",
				body: (revision: number) => ({ name: "Other Project", key: "other", revision }),
			},
			{
				path: "/api/platform/onboarding/provision",
				slug: "acme-three",
				body: (revision: number) => ({ revision }),
			},
		];
		for (const step of steps) {
			const before = await browser.json<OnboardingDraftView>("/api/platform/onboarding");
			let pending: Promise<Response> | undefined;
			try {
				await f.client.begin(async (tx) => {
					await tx`SELECT id FROM platform_organizations WHERE id=${organizationId} FOR UPDATE`;
					// Never awaited inside the transaction: the request cannot finish until it commits.
					pending = browser.request(step.path, step.body(before.revision));
					await waitForOrganizationLockWaiter();
					// What a committed rename writes: a new slug and a bumped draft revision.
					await tx`UPDATE platform_onboarding_drafts SET revision=revision+1 WHERE id=${before.id}`;
					await tx`UPDATE platform_organizations SET slug=${step.slug} WHERE id=${organizationId}`;
				});
			} finally {
				const response = await pending;
				expect(response, step.path).toBeDefined();
				expect([step.path, response?.status, (await response?.json())?.error?.code]).toEqual([
					step.path,
					409,
					"DRAFT_CHANGED",
				]);
			}
		}
		const draft = await browser.json<OnboardingDraftView>("/api/platform/onboarding");
		expect(draft).toMatchObject({
			organization: { id: organizationId, slug: "acme-three" },
			project: { key: "example" },
			operationId: null,
		});
	}, 20_000);
	it("rejects stale drafts, changed idempotency requests, and cross-organization reads", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		const { org } = await onboard(browser);
		expect(
			(
				await browser.request("/api/platform/onboarding/project", {
					name: "Changed",
					key: "changed",
					revision: org.revision,
				})
			).status,
		).toBe(409);
		expect(
			(
				await browser.request(
					"/api/platform/onboarding/provision",
					{ revision: 999 },
					{ key: "provision-one" },
				)
			).status,
		).toBe(409);
		const headers = {
			"x-quotum-organization": "acme",
			"x-quotum-project": "example",
			"x-quotum-environment": "sandbox",
		};
		expect(
			(await browser.request("/api/billing/admin/stats/summary", undefined, { headers })).status,
		).toBe(200);
		expect(
			(
				await browser.request("/api/billing/admin/stats/summary", undefined, {
					headers: { ...headers, "x-quotum-organization": "another" },
				})
			).status,
		).toBe(403);
		expect(
			(
				await browser.request("/api/billing/admin/stats/summary", undefined, {
					headers: { ...headers, "x-quotum-environment": "production" },
				})
			).status,
		).toBe(200);
	});
	it("serves the capability reads to organization members in active environments", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		const headers = {
			"x-quotum-organization": "acme",
			"x-quotum-project": "example",
			"x-quotum-environment": "sandbox",
		};
		const capabilities = "/api/billing/admin/providers/capabilities";
		const actions = "/api/billing/admin/billing-accounts/user_unknown/available-actions";

		const environment = await browser.request(capabilities, undefined, { headers });
		expect(environment.status).toBe(200);
		const { providers } = (await environment.json()).data as ProviderEnvironmentCapabilities;
		expect(providers.map(({ provider, connection }) => ({ provider, connection }))).toEqual(
			(["apple", "google", "stripe", "paddle"] as const).map((provider) => ({
				provider,
				connection: {
					configured: false,
					enabled: false,
					validated: false,
					validatedAt: null,
					accountIdentity: null,
				},
			})),
		);
		const account = await browser.request(actions, undefined, { headers });
		expect(account.status).toBe(200);
		expect((await account.json()).data).toMatchObject({
			billingAccountId: "user_unknown",
			customerExists: false,
			subscriptions: [],
		});
		for (const path of [capabilities, actions]) {
			expect(
				(
					await browser.request(path, undefined, {
						headers: { ...headers, "x-quotum-organization": "another" },
					})
				).status,
				path,
			).toBe(403);
			expect(
				(
					await browser.request(path, undefined, {
						headers: { ...headers, "x-quotum-environment": "production" },
					})
				).status,
				path,
			).toBe(200);
		}
	});
	it("allows actionable setup reads without mutation idempotency while denying viewers", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		const setupId = crypto.randomUUID();
		const path = `/api/billing/admin/billing-accounts/payer/payment-setup-sessions/${setupId}`;
		const session = {
			setupId,
			billingAccountId: "payer",
			provider: "stripe",
			status: "awaiting_customer",
			currency: "usd",
			sessionId: "cs_setup",
			url: "https://checkout.stripe.com/c/pay/cs_setup",
			card: null,
			attention: null,
			plan: null,
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
			completedAt: null,
		};
		const dispatch = spyOn(f.billingPort, "dispatch").mockResolvedValue({
			status: 200,
			body: { success: true, data: session },
		});
		const read = () =>
			f.app.handle(
				new Request(new URL(path, testConfig.origin), {
					headers: {
						"x-quotum-service-token": serviceToken,
						"x-quotum-client-ip": "192.0.2.10",
						cookie: [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
						"x-quotum-organization": "acme",
						"x-quotum-project": "example",
						"x-quotum-environment": "sandbox",
					},
				}),
			);
		try {
			const allowed = await read();
			await assertOpenApiResponse("GET", path, allowed);
			expect(allowed.status).toBe(200);
			expect((await allowed.json()).data).toEqual(session);
			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
				operation: "account.payment-setup",
				parameters: ["payer", setupId],
				idempotencyKey: null,
			});
			await f.sql`UPDATE platform_memberships SET role='Viewer'`;
			const denied = await read();
			await assertOpenApiResponse("GET", path, denied);
			expect(denied.status).toBe(403);
			expect(dispatch).toHaveBeenCalledTimes(1);
		} finally {
			dispatch.mockRestore();
		}
	});
	it("generates and retrieves one batch through the console with idempotency and production step-up", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		const headers = {
			"x-quotum-organization": "acme",
			"x-quotum-project": "example",
			"x-quotum-environment": "sandbox",
		};
		const path = "/api/billing/admin/promotions/launch";
		const createPromotion = {
			name: "Launch",
			effect: {
				kind: "discount",
				discount: { type: "percent", duration: "once", percentOffBps: 5000 },
			},
		};
		const body = { quantity: 1000, createPromotion, prefix: "SPRING-" };
		const generate = () =>
			browser.request(`${path}/codes/generate`, body, { headers, key: "batch-one" });
		const first = await generate();
		expect(first.status).toBe(200);
		const batch = (await first.json()).data;
		expect(batch).toMatchObject({ quantity: 1000, prefix: "SPRING-" });
		expect((await (await generate()).json()).data).toEqual(batch);
		const history = await browser.request(`${path}/code-batches`, undefined, { headers });
		expect((await history.json()).data).toEqual([batch]);
		const page = await browser.request(
			`${path}/codes?batchId=${batch.batchId}&limit=100`,
			undefined,
			{ headers },
		);
		expect((await page.json()).data).toHaveLength(100);
		const prod = await browser.request(`${path}/codes/generate`, body, {
			headers: { ...headers, "x-quotum-environment": "production" },
			key: "batch-production",
		});
		expect(prod.status).toBe(403);
		expect((await prod.json()).error.code).toBe("STEP_UP_REQUIRED");
		expect(await f.sql`SELECT id FROM promotion_code_batches`).toHaveLength(1);
	});

	it("manages promotions through the merchant billing proxy", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		const headers = {
			"x-quotum-organization": "acme",
			"x-quotum-project": "example",
			"x-quotum-environment": "sandbox",
		};
		const body = {
			key: "launch",
			name: "Launch discount",
			effect: {
				kind: "discount",
				discount: { type: "percent", percentOffBps: 1500, duration: "forever" },
			},
			codes: [{ code: "LAUNCH" }],
		};

		const created = await browser.request("/api/billing/admin/promotions", body, {
			key: "promotion-create",
			headers,
		});
		const replay = await browser.request("/api/billing/admin/promotions", body, {
			key: "promotion-create-again",
			headers,
		});
		const listed = await browser.request("/api/billing/admin/promotions", undefined, { headers });
		const codes = await browser.request("/api/billing/admin/promotions/launch/codes", undefined, {
			headers,
		});
		const [launch] = (await codes.json()).data;
		const deactivated = await browser.request(
			`/api/billing/admin/promotions/launch/codes/${launch.id}/deactivate`,
			{},
			{ key: "promotion-deactivate", headers },
		);

		const revised = await browser.request(
			"/api/billing/admin/promotions/launch/terms",
			{
				name: "Launch discount 2",
				discount: { type: "percent", percentOffBps: 1000, duration: "forever" },
			},
			{ key: "promotion-terms", headers },
		);

		expect(created.status).toBe(201);
		expect((await created.json()).data).toMatchObject({
			key: "launch",
			createdBy: expect.any(String),
		});
		expect(replay.status).toBe(200);
		expect((await listed.json()).data.map((item: { key: string }) => item.key)).toEqual(["launch"]);
		expect((await deactivated.json()).data).toMatchObject({ code: "LAUNCH", active: false });
		expect(revised.status).toBe(200);
		expect((await revised.json()).data).toMatchObject({
			name: "Launch discount 2",
			effect: { kind: "discount", discount: { type: "percent", percentOffBps: 1000 } },
		});
	});
	it.each([
		["/api/billing/admin/promotions/launch/apple-offers", "promotions.apple-offers.link"],
		[
			"/api/billing/admin/promotions/launch/apple-offers/90000000-0000-4000-8000-0000000000a2/retire",
			"promotions.apple-offers.retire",
		],
	])(
		"guards the Apple mapping operation %s by merchant scope and production step-up",
		async (path, operation) => {
			const browser = new MerchantBrowser(f);
			await browser.signup();
			await onboard(browser);
			await f.sql`UPDATE projects SET lifecycle_status='active' WHERE environment='production'`;
			const body = path.endsWith("retire")
				? {}
				: {
						objectKind: "apple_promotional_offer",
						productExternalId: "monthly",
						offerIdentifier: "spring20",
					};
			const created = await (
				await browser.request(
					"/api/billing/admin/promotions",
					{ ...promotionBody, key: "launch" },
					{
						key: "seed-promotion",
						headers: sandbox,
					},
				)
			).json();
			const dispatch = spyOn(f.billingPort, "dispatch").mockResolvedValue({
				status: 200,
				body: created,
			});
			try {
				const linked = await browser.request(path, body, {
					key: "apple-mapping",
					headers: sandbox,
				});
				expect(linked.status).toBe(200);
				expect(dispatch.mock.calls[0]?.[0]).toMatchObject({ operation });
				const production = await browser.request(path, body, {
					key: "apple-production",
					headers: { ...sandbox, "x-quotum-environment": "production" },
				});
				expect(production.status).toBe(403);
				expect((await production.json()).error.code).toBe("STEP_UP_REQUIRED");
				await f.sql`UPDATE platform_memberships SET role='Viewer'`;
				expect(
					(await browser.request(path, body, { key: "apple-viewer", headers: sandbox })).status,
				).toBe(403);
				expect(dispatch).toHaveBeenCalledTimes(1);
			} finally {
				dispatch.mockRestore();
			}
		},
	);

	it("answers a repeated billing write from its stored response without dispatching again", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		const path = "/api/billing/admin/promotions";
		const body = { ...promotionBody, key: "replayed" };
		const dispatch = spyOn(f.billingPort, "dispatch");
		try {
			const first = await browser.request(path, body, { key: "promotion-once", headers: sandbox });
			const repeat = await browser.request(path, body, { key: "promotion-once", headers: sandbox });
			const changed = await browser.request(
				path,
				{ ...body, name: "Changed" },
				{ key: "promotion-once", headers: sandbox },
			);

			expect(first.status).toBe(201);
			expect(repeat.status).toBe(201);
			expect(await repeat.json()).toEqual(await first.json());
			expect(changed.status).toBe(409);
			expect((await changed.json()).error.code).toBe("IDEMPOTENCY_CONFLICT");
			expect(dispatch).toHaveBeenCalledTimes(1);
			const [accepted] = await f.sql<
				{ count: number }[]
			>`SELECT count(*)::int AS count FROM platform_audit_events WHERE action='billing.action_accepted'`;
			expect(accepted?.count).toBe(1);
		} finally {
			dispatch.mockRestore();
		}
	});
	it("refuses a duplicate that arrives while the first dispatch is running", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		const path = "/api/billing/admin/promotions";
		const body = { ...promotionBody, key: "concurrent" };
		const original = f.billingPort.dispatch.bind(f.billingPort);
		const release = createDeferred();
		const dispatch = spyOn(f.billingPort, "dispatch").mockImplementation(async (command) => {
			await release.promise;
			return await original(command);
		});
		try {
			const first = browser.request(path, body, { key: "promotion-concurrent", headers: sandbox });
			const deadline = Date.now() + 3_000;
			while (dispatch.mock.calls.length === 0 && Date.now() < deadline) await Bun.sleep(5);
			expect(dispatch).toHaveBeenCalledTimes(1);

			const duplicate = await browser.request(path, body, {
				key: "promotion-concurrent",
				headers: sandbox,
			});
			expect(duplicate.status).toBe(409);
			expect((await duplicate.json()).error.code).toBe("OPERATION_IN_PROGRESS");

			release.resolve();
			const completed = await first;
			const repeat = await browser.request(path, body, {
				key: "promotion-concurrent",
				headers: sandbox,
			});
			expect(completed.status).toBe(201);
			expect(repeat.status).toBe(201);
			expect(await repeat.json()).toEqual(await completed.json());
			expect(dispatch).toHaveBeenCalledTimes(1);
		} finally {
			release.resolve();
			dispatch.mockRestore();
		}
	});
	it("releases the key when a dispatch fails, so the same request can be retried", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		const path = "/api/billing/admin/promotions";
		const body = { ...promotionBody, key: "retried" };
		const dispatch = spyOn(f.billingPort, "dispatch")
			.mockImplementationOnce(async () => {
				throw new Error("synthetic dispatch failure");
			})
			.mockImplementationOnce(async () => ({
				status: 503,
				body: {
					success: false,
					error: { code: "BILLING_PROJECT_CONTEXT_UNAVAILABLE", message: "Unavailable" },
				},
			}));
		try {
			const thrown = await browser.request(path, body, {
				key: "promotion-retry",
				headers: sandbox,
			});
			const unavailable = await browser.request(path, body, {
				key: "promotion-retry",
				headers: sandbox,
			});
			const retried = await browser.request(path, body, {
				key: "promotion-retry",
				headers: sandbox,
			});

			expect([thrown.status, unavailable.status, retried.status]).toEqual([503, 503, 201]);
			expect(dispatch).toHaveBeenCalledTimes(3);
		} finally {
			dispatch.mockRestore();
		}
	});
	it("forwards capability error details through the merchant billing proxy", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		const headers = {
			"x-quotum-organization": "acme",
			"x-quotum-project": "example",
			"x-quotum-environment": "sandbox",
		};
		const catalog = {
			features: [
				{
					key: "ai_credits",
					name: "AI credits",
					kind: "metered",
					meterKind: "consumable",
					unit: "credit",
					creditScale: 0,
					filterDimensions: [],
				},
			],
			plans: [
				{
					key: "pro",
					name: "Pro",
					version: 1,
					trialDays: 14,
					items: [
						{
							featureKey: "ai_credits",
							itemKind: "allocation",
							quantity: "1000",
							reset: {
								interval: "month",
								intervalCount: 1,
							},
						},
					],
					providerPriced: {
						billingInterval: "month",
						providerBindings: [{ productKey: "pro_monthly", provider: "apple", channel: "ios" }],
					},
				},
			],
			topups: [],
			rateCards: [],
		};

		const response = await browser.request(
			"/api/billing/admin/catalog/preview",
			{ expectedRevision: null, catalog },
			{ headers },
		);
		expect(response.status).toBe(400);
		const body = await response.json();
		expect(body).toMatchObject({
			success: false,
			error: {
				code: "PROVIDER_CAPABILITY_UNSUPPORTED",
				message: "Plan pro cannot bind apple: catalog.trial is not supported",
			},
		});
		expect(body.error.details.providerCompatibility).toEqual([
			{
				target: { kind: "plan", key: "pro" },
				provider: "apple",
				channel: "ios",
				productKey: "pro_monthly",
				requiredOperations: ["catalog.trial"],
				compatible: false,
				verdicts: [
					expect.objectContaining({
						provider: "apple",
						operation: "catalog.trial",
						outcome: "blocked",
						blockingLayer: "provider",
					}),
				],
			},
		]);
	});
	it("accepts an invitation once under concurrent requests and immediately ends a removed member's access", async () => {
		const owner = new MerchantBrowser(f);
		await owner.signup();
		await onboard(owner);
		const invitee = new MerchantBrowser(f);
		await invitee.signup("invitee@example.com");
		const invite = await owner.json<InvitationView>("/api/platform/team/invitations", {
			organizationSlug: "acme",
			email: "invitee@example.com",
			role: "Viewer",
		});
		const token = f.mailer.link("invitation", "invitee@example.com");
		const preview = await invitee.json<InvitationView>("/api/platform/invitations/preview", {
			token,
		});
		expect(preview.status).toBe("valid");
		expect(
			(await invitee.json<MerchantSessionView>("/api/platform/session")).pendingInvitation,
		).toBe(true);
		const replies = await Promise.all([
			invitee.request("/api/platform/invitations/accept", { token }),
			invitee.request("/api/platform/invitations/accept", { token }),
		]);
		expect(replies.map((r) => r.status)).toEqual([200, 200]);
		const members =
			await f.sql`SELECT m.id,m.role FROM platform_memberships m JOIN platform_principals p ON p.id=m.principal_id JOIN platform_auth_users u ON u.id=p.auth_user_id WHERE u.email='invitee@example.com'`;
		expect(members).toHaveLength(1);
		expect(members[0].role).toBe("Viewer");
		expect(
			(await f.sql`SELECT status FROM platform_invitations WHERE id=${invite.id}`)[0].status,
		).toBe("used");
		expect(
			(
				await invitee.request("/api/platform/team/invitations", {
					organizationSlug: "acme",
					email: "third@example.com",
					role: "Admin",
				})
			).status,
		).toBe(403);
		await owner.json(`/api/platform/team/members/${members[0].id}`, {
			organizationSlug: "acme",
			status: "removed",
		});
		// The session is the person's, not the organization's: it stays, and the access is gone.
		const session = await invitee.json<MerchantSessionView>("/api/platform/session");
		expect(session.memberships).toEqual([]);
		expect((await invitee.request("/api/platform/team?organization=acme")).status).toBe(403);
	});
	it("rejects replaced, expired, wrong-email, and revoked invitation tokens", async () => {
		const owner = new MerchantBrowser(f);
		await owner.signup();
		await onboard(owner);
		const invite = await owner.json<InvitationView>("/api/platform/team/invitations", {
			organizationSlug: "acme",
			email: "invitee@example.com",
			role: "Viewer",
		});
		const old = f.mailer.link("invitation", "invitee@example.com");
		expect(
			(await owner.json<InvitationView>("/api/platform/invitations/preview", { token: old }))
				.status,
		).toBe("wrong_email");
		const newInvite = await owner.json<InvitationView>(
			`/api/platform/team/invitations/${invite.id}/resend`,
			{ organizationSlug: "acme", role: "Developer" },
		);
		expect(
			(await owner.json<InvitationView>("/api/platform/invitations/preview", { token: old }))
				.status,
		).toBe("replaced");
		const current = f.mailer.link("invitation", "invitee@example.com");
		await f.sql`UPDATE platform_invitations SET expires_at=now()-interval '1 minute' WHERE id=${newInvite.id}`;
		expect(
			(await owner.json<InvitationView>("/api/platform/invitations/preview", { token: current }))
				.status,
		).toBe("expired");
		await owner.json(`/api/platform/team/invitations/${newInvite.id}/revoke`, {
			organizationSlug: "acme",
		});
		expect(
			(await owner.json<InvitationView>("/api/platform/invitations/preview", { token: current }))
				.status,
		).toBe("revoked");
		// Revoking it again answers the same and records nothing new.
		const again = await owner.json<{ status: string }>(
			`/api/platform/team/invitations/${newInvite.id}/revoke`,
			{ organizationSlug: "acme" },
		);
		expect(again.status).toBe("revoked");
		expect(
			await f.sql`SELECT target FROM platform_audit_events WHERE action='invitation.revoked'`,
		).toEqual([{ target: newInvite.id }]);
	});
	it("limits invitation previews that register a link", async () => {
		const owner = new MerchantBrowser(f);
		await owner.signup();
		await onboard(owner);
		await owner.json("/api/platform/team/invitations", {
			organizationSlug: "acme",
			email: "invitee@example.com",
			role: "Viewer",
		});
		const token = f.mailer.link("invitation", "invitee@example.com");
		const anon = new MerchantBrowser(f);
		await anon.json("/api/platform/config");
		const statuses = [];
		for (let attempt = 0; attempt < 21; attempt++)
			statuses.push((await anon.request("/api/platform/invitations/preview", { token })).status);
		expect(statuses.slice(0, 20).every((status) => status === 200)).toBe(true);
		expect(statuses[20]).toBe(429);
		expect(
			await f.sql`SELECT count(*)::int AS links FROM platform_auth_links WHERE kind='invitation'`,
		).toEqual([{ links: 20 }]);
		// Reading the invitation back through its cookie registers nothing and stays available.
		expect((await anon.request("/api/platform/invitations/preview", {})).status).toBe(200);
	});
	it("checks current inviter authority and seat capacity transactionally", async () => {
		const owner = new MerchantBrowser(f);
		await owner.signup();
		await onboard(owner);
		await owner.json("/api/platform/team/invitations", {
			organizationSlug: "acme",
			email: "invitee@example.com",
			role: "Viewer",
		});
		const token = f.mailer.link("invitation", "invitee@example.com");
		await f.sql`UPDATE platform_organizations SET member_limit=1 WHERE slug='acme'`;
		const anon = new MerchantBrowser(f);
		await anon.json("/api/platform/config");
		expect(
			(await anon.json<InvitationView>("/api/platform/invitations/preview", { token })).status,
		).toBe("seat_limit");
		await f.sql`UPDATE platform_memberships SET revision=revision+1 WHERE role='Owner'`;
		expect(
			(await anon.json<InvitationView>("/api/platform/invitations/preview", { token })).status,
		).toBe("inviter_authority_lost");
	});
	it("publishes one credit pack decision, deduplicates a retry and requires production step-up", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		await f.sql`INSERT INTO catalog_revisions(project_id,revision,status,intent_hash,created_by,published_at)
        SELECT id,1,'published',repeat('a',64),'merchant',now() FROM projects WHERE environment='sandbox'`;
		await f.sql`UPDATE projects p SET published_catalog_revision_id=r.id FROM catalog_revisions r
        WHERE p.id=r.project_id AND p.environment='sandbox'`;
		await f.sql`INSERT INTO features(project_id,key,name,kind,meter_kind,unit) SELECT id,'credits','Credits',
        'metered','consumable','credit' FROM projects WHERE environment='sandbox'`;
		await f.sql`INSERT INTO topup_options(project_id,catalog_revision_id,key,feature_id,quantity)
        SELECT p.id,p.published_catalog_revision_id,'pack',f.id,10 FROM projects p JOIN features f
         ON f.project_id=p.id AND f.key='credits' WHERE p.environment='sandbox'`;
		await f.sql`INSERT INTO products(project_id,key,entitlement_key,type,credit_amount)
        SELECT id,'pack','credits','consumable',10 FROM projects WHERE environment='sandbox'`;
		await f.sql`INSERT INTO store_products(project_id,product_id,provider,channel,external_product_id,external_price_id,
        billing_period,currency,price_amount) SELECT project_id,id,'stripe','web','prod_pack','price_pack','one_time','usd',499
        FROM products WHERE key='pack'`;
		await f.sql`INSERT INTO provider_topup_bindings(project_id,topup_option_id,store_product_id,provider,channel,status)
        SELECT o.project_id,o.id,sp.id,'stripe','web','published' FROM topup_options o
        JOIN store_products sp ON sp.project_id=o.project_id AND sp.external_price_id='price_pack' WHERE o.key='pack'`;
		const path = "/api/billing/admin/catalog/purchases";
		const permission = { kind: "credit_pack", key: "pack", version: 1, enabled: true };
		const read = () => browser.json<unknown[]>(path, undefined, { headers: sandbox });
		expect(await read()).toEqual([{ ...permission, enabled: false }]);
		const options = { headers: sandbox, key: "enable-one-pack" };
		expect(await browser.json<typeof permission>(path, permission, options)).toEqual(permission);
		expect(await browser.json<typeof permission>(path, permission, options)).toEqual(permission);
		expect(await read()).toEqual([permission]);
		expect(
			await f.sql`SELECT id FROM purchase_permissions WHERE enabled AND actor<>'' AND topup_option_id IS NOT NULL`,
		).toHaveLength(1);
		expect(await f.sql`SELECT id FROM plan_checkout_permissions`).toHaveLength(0);
		expect(await f.sql`SELECT id FROM self_service_plan_permissions`).toHaveLength(0);
		expect(
			(
				await browser.request(path, permission, {
					headers: { ...sandbox, "x-quotum-environment": "production" },
				})
			).status,
		).toBe(403);
	});

	it("audits customer billing permissions independently in each environment", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		const path = "/api/billing/admin/catalog/customer-billing",
			action = "payment_methods";
		const read = () => browser.json<unknown[]>(path, undefined, { headers: sandbox });
		expect(await read()).toContainEqual({ action, enabled: false });
		const options = { headers: sandbox, key: "enable-card-setup" };
		for (let i = 0; i < 2; i++)
			expect(
				await browser.json<unknown[]>(path, { action, enabled: true }, options),
			).toContainEqual({ action, enabled: true });
		expect(await read()).toContainEqual({ action, enabled: true });
		expect(
			await f.sql`SELECT id FROM buyer_billing_permissions WHERE actor<>'' AND enabled`,
		).toHaveLength(1);
		expect(
			(
				await browser.request(
					path,
					{ action, enabled: true },
					{ headers: { ...sandbox, "x-quotum-environment": "production" } },
				)
			).status,
		).toBe(403);
	});

	it("publishes checkout permission for one sandbox version and requires production step-up", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		await f.sql`INSERT INTO catalog_revisions(project_id,revision,status,intent_hash,created_by,published_at)
			SELECT id,1,'published',repeat('a',64),'merchant',now() FROM projects WHERE environment='sandbox'`;
		await f.sql`INSERT INTO plans(project_id,key,name) SELECT id,'team','Team' FROM projects WHERE environment='sandbox'`;
		await f.sql`INSERT INTO plan_versions(project_id,plan_id,catalog_revision_id,version,status)
			SELECT p.project_id,p.id,c.id,2,'published' FROM plans p JOIN catalog_revisions c ON p.project_id=c.project_id WHERE p.key='team'`;
		await f.sql`UPDATE plans p SET active_version_id=v.id FROM plan_versions v WHERE p.id=v.plan_id AND p.project_id=v.project_id`;
		const path = "/api/billing/admin/catalog/self-service";
		const permission = { planKey: "team", version: 2, enabled: true };
		const read = () => browser.json<unknown[]>(path, undefined, { headers: sandbox });
		expect(await read()).toEqual([{ ...permission, enabled: false }]);
		const options = { headers: sandbox, key: "enable-team-checkout" };
		expect(await browser.json<typeof permission>(path, permission, options)).toEqual(permission);
		expect(await browser.json<typeof permission>(path, permission, options)).toEqual(permission);
		expect(await read()).toEqual([permission]);
		expect(
			await f.sql`SELECT id FROM plan_checkout_permissions WHERE enabled AND actor <> ''`,
		).toHaveLength(1);
		expect(
			(
				await browser.request(path, permission, {
					headers: { ...sandbox, "x-quotum-environment": "production" },
				})
			).status,
		).toBe(403);
	});
	it("binds a fresh second-factor step-up to one session, scope, action, and payload", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		await f.sql`UPDATE projects SET lifecycle_status='active' WHERE environment='production'`;
		// The challenge and grant are dated by the application clock; one running behind the
		// database clock must still work.
		f.advance(-60_000);

		const scope = {
			kind: "merchant" as const,
			organizationSlug: "acme",
			projectKey: "example",
			environment: "production" as const,
		};
		const path = "/api/billing/admin/catalog/publish";
		const body = { previewToken: "synthetic-preview" };
		const headers = {
			"x-quotum-organization": "acme",
			"x-quotum-project": "example",
			"x-quotum-environment": "production",
		};
		expect((await browser.request(path, body, { headers })).status).toBe(403);
		const challenge = await browser.json<StepUpChallengeView>("/api/platform/step-up", {
			scope,
			action: "catalog.publish",
			target: mutationTarget("POST", path, body),
			returnTo: "/orgs/acme/projects/example/production/catalog",
			request: { method: "POST", path, body, idempotencyKey: "publish-once" },
		});
		expect(
			(await browser.json<StepUpChallengeView>(`/api/platform/step-up/${challenge.id}`)).request
				?.idempotencyKey,
		).toBe("publish-once");
		// A code is required, and a wrong one is spent against this challenge.
		expect(
			(await browser.request(`/api/platform/step-up/${challenge.id}/complete`, {})).status,
		).toBe(400);
		const wrong = await browser.request(`/api/platform/step-up/${challenge.id}/complete`, {
			code: await browser.wrongCode(),
		});
		expect([wrong.status, (await wrong.json()).error.code]).toEqual([400, "INVALID_CODE"]);
		await f.sql`DELETE FROM platform_rate_limits`;
		const previous = browser.cookies.get(SESSION_COOKIE);
		const complete = { grant: await browser.completeStepUp(challenge.id) };
		expect(browser.cookies.get(SESSION_COOKIE) !== previous).toBe(true);
		const changed = await browser.request(
			path,
			{ previewToken: "changed" },
			{ headers: { ...headers, "x-quotum-step-up-grant": complete.grant } },
		);
		expect(changed.status).toBe(409);
		const submitted = await browser.request(path, body, {
			key: "publish-once",
			headers: { ...headers, "x-quotum-step-up-grant": complete.grant },
		});
		// The fake preview is rejected by billing validation, after successful capability and step-up checks.
		expect(submitted.status).toBe(400);
		expect(
			(
				await browser.request(path, body, {
					key: "other-publish",
					headers: { ...headers, "x-quotum-step-up-grant": complete.grant },
				})
			).status,
		).toBe(409);
		expect(
			(await f.sql`SELECT consumed_at FROM platform_step_up_grants WHERE id=${challenge.id}`)[0]
				.consumed_at,
		).not.toBeNull();
	});
	it("replays a step-up-protected write from its stored response instead of running it again", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		await f.sql`UPDATE projects SET lifecycle_status='active' WHERE environment='production'`;
		const eventId = crypto.randomUUID();
		const path = `/api/billing/admin/store-events/${eventId}/replay`;
		const body = {};
		const headers = { ...sandbox, "x-quotum-environment": "production" };
		const replayed = { success: true, data: { eventId, status: "processed" } };
		const challenge = await browser.json<StepUpChallengeView>("/api/platform/step-up", {
			scope: {
				kind: "merchant",
				organizationSlug: "acme",
				projectKey: "example",
				environment: "production",
			},
			action: "operations.recover",
			target: mutationTarget("POST", path, body),
			returnTo: "/orgs/acme/projects/example/production/catalog",
			request: { method: "POST", path, body, idempotencyKey: "replay-once" },
		});
		await f.sql`DELETE FROM platform_rate_limits`;
		const grant = await browser.completeStepUp(challenge.id);
		// Store-event replay has no downstream idempotency: every dispatch would replay the event.
		const dispatch = spyOn(f.billingPort, "dispatch").mockResolvedValue({
			status: 200,
			body: replayed,
		});
		try {
			const first = await browser.request(path, body, {
				key: "replay-once",
				headers: { ...headers, "x-quotum-step-up-grant": grant },
			});
			const repeat = await browser.request(path, body, { key: "replay-once", headers });
			const fresh = await browser.request(path, body, { key: "replay-twice", headers });

			expect(first.status).toBe(200);
			expect(await first.json()).toEqual(replayed);
			expect(repeat.status).toBe(200);
			expect(await repeat.json()).toEqual(replayed);
			expect(fresh.status).toBe(403);
			expect((await fresh.json()).error.code).toBe("STEP_UP_REQUIRED");
			expect(dispatch).toHaveBeenCalledTimes(1);
		} finally {
			dispatch.mockRestore();
		}
	});

	it("protects completed commercial replay with production step-up and preserves key ownership", async () => {
		const browser = new MerchantBrowser(f);
		await browser.signup();
		await onboard(browser);
		await f.sql`UPDATE projects SET lifecycle_status='active' WHERE environment='production'`;
		const stored = storedCommercialPreview("paddle");
		stored.status = "executed";
		stored.executionIdempotencyKey = "purchase";
		stored.executionResult = {
			kind: "checkout",
			sessionId: "txn_test",
			url: "https://example.com/pay",
			duplicate: false,
		};
		const path = `/api/billing/admin/billing-accounts/user_1/commercial-actions`;
		const body = { previewToken: stored.preview.previewToken };
		const headers = { ...sandbox, "x-quotum-environment": "production" };
		// Keep the real merchant port and authorization; only the account-scoped billing read is synthetic.
		const read = spyOn(f.repository, "getCommercialActionPreview").mockResolvedValue(stored);
		try {
			const unauthorized = await browser.request(path, body, { key: "purchase", headers });
			expect(unauthorized.status).toBe(403);
			expect((await unauthorized.json()).error.code).toBe("STEP_UP_REQUIRED");
			const grant = await stepUpGrant(
				f,
				browser,
				mutationTarget("POST", path, body),
				"operations.write",
			);
			const first = await browser.request(path, body, {
				key: "purchase",
				headers: { ...headers, "x-quotum-step-up-grant": grant },
			});
			expect(first.status).toBe(200);
			const receipt = await first.json();
			expect(receipt.data).toEqual(stored.executionResult);
			const repeated = await browser.request(path, body, { key: "purchase", headers });
			expect(repeated.status).toBe(200);
			expect(await repeated.json()).toEqual(receipt);
			expect(read).toHaveBeenCalledTimes(1);
			const unauthorizedNewKey = await browser.request(path, body, {
				key: "other-purchase",
				headers,
			});
			expect(unauthorizedNewKey.status).toBe(403);
			expect((await unauthorizedNewKey.json()).error.code).toBe("STEP_UP_REQUIRED");
			const nextGrant = await stepUpGrant(
				f,
				browser,
				mutationTarget("POST", path, body),
				"operations.write",
			);
			const conflict = await browser.request(path, body, {
				key: "other-purchase",
				headers: { ...headers, "x-quotum-step-up-grant": nextGrant },
			});
			expect(conflict.status).toBe(409);
			expect((await conflict.json()).error.code).toBe("IDEMPOTENCY_CONFLICT");
			expect(read).toHaveBeenCalledTimes(2);
		} finally {
			read.mockRestore();
		}
	});
});
