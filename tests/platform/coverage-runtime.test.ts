import { describe, expect, it } from "bun:test";
import { createMerchantBilling } from "../../src/platform/billing";
import { StripeAppEvents } from "../../src/platform/connections/stripe-events";
import { StripeSetupStore } from "../../src/platform/connections/stripe-setup-store";
import type { MerchantSql } from "../../src/platform/database";
import { MerchantOnboarding } from "../../src/platform/onboarding";
import { renameProject, setEnvironmentSuspension } from "../../src/platform/operator-topology";
import type { MerchantIdentity, MerchantStore } from "../../src/platform/store";

const identity = {
	principalId: "principal-1",
	authUserId: "auth-user-1",
	sessionId: "session-1",
	email: "owner@example.test",
} as MerchantIdentity;

function fakeSql(
	handler: (text: string, values: readonly unknown[]) => unknown[],
	instances: {
		forProject?: () => Promise<unknown[]>;
		suspend?: () => Promise<boolean>;
		resume?: () => Promise<boolean>;
	} = {},
) {
	const statements: { text: string; values: readonly unknown[] }[] = [];
	const answer = (text: string, values: readonly unknown[]) => {
		statements.push({ text, values });
		return handler(text.replace(/\s+/g, " ").trim(), values);
	};
	const query = async (input: { text: string; values?: readonly unknown[] }) =>
		answer(input.text, input.values ?? []);
	const sql = Object.assign(
		async (strings: TemplateStringsArray, ...values: unknown[]) =>
			answer(strings.join("?"), values),
		{
			query,
			begin: (work: (tx: MerchantSql) => Promise<unknown>) => work(sql as unknown as MerchantSql),
			instances: {
				forProject: async () => instances.forProject?.() ?? [],
				suspend: async () => instances.suspend?.() ?? true,
				resume: async () => instances.resume?.() ?? true,
			},
		},
	);
	return { sql: sql as unknown as MerchantSql, statements };
}

describe("platform runtime coverage", () => {
	it("requires billing context headers and an active project instance", async () => {
		const { sql } = fakeSql(() => []);
		const store = {
			sql,
			async membership() {
				return { organization_id: "org-1", role: "Owner" };
			},
		};
		const handler = createMerchantBilling(
			store as unknown as MerchantStore,
			{
				async dispatch() {
					return { status: 200, body: { data: {} } };
				},
			} as never,
		);
		await expect(
			handler(
				new Request("https://app.example.test/api/billing/admin/catalog", {
					headers: { "x-quotum-organization": "acme" },
				}),
				identity,
			),
		).rejects.toMatchObject({ code: "CONTEXT_REQUIRED", status: 400 });
		await expect(
			handler(
				new Request("https://app.example.test/api/billing/admin/catalog", {
					headers: {
						"x-quotum-organization": "acme",
						"x-quotum-project": "app",
						"x-quotum-environment": "sandbox",
					},
				}),
				identity,
			),
		).rejects.toMatchObject({ code: "CONTEXT_UNAVAILABLE", status: 404 });
	});

	it("marks processed Stripe app events and reads setup rows", async () => {
		const { sql, statements } = fakeSql((text) => {
			if (text.includes("SELECT * FROM platform_stripe_setups WHERE project_instance_id"))
				return [{ id: "run-1", fingerprint: "stored" }];
			return [];
		});
		await new StripeAppEvents(sql).processed("evt-1");
		expect(
			statements.some((statement) =>
				statement.text.includes("SET processed_at=now() WHERE event_id="),
			),
		).toBe(true);

		const store = new StripeSetupStore(sql as never, {} as never);
		expect(await store.forInstance("instance-1")).toMatchObject({
			id: "run-1",
			fingerprint: "stored",
		});
		await expect(
			store.prepare("run-1", "instance-1", "app-sandbox", "ops", "different-fingerprint", {}),
		).rejects.toThrow("A different Stripe setup already owns this instance");
	});

	it("reports suspended organizations and failed environment suspension", async () => {
		const suspended = fakeSql((text) => {
			if (text.includes("SELECT id,status FROM platform_organizations"))
				return [{ id: "org-1", status: "suspended" }];
			return [];
		});
		await expect(
			renameProject(suspended.sql, {
				organizationSlug: "acme",
				projectKey: "app",
				name: "Renamed",
				operator: "ops",
			}),
		).rejects.toThrow("Organization acme is suspended");

		const activeInstance = {
			id: "instance-1",
			platformProjectId: "project-1",
			key: "app-sandbox",
			name: "App",
			environment: "sandbox",
			lifecycleStatus: "active",
			internalProject: false,
		};
		const failed = fakeSql(
			(text) => {
				if (text.includes("SELECT id FROM platform_organizations")) return [{ id: "org-1" }];
				if (text.includes("AS has_members")) return [{ status: "active", has_members: false }];
				return [];
			},
			{ forProject: async () => [activeInstance], suspend: async () => false },
		);
		await expect(
			setEnvironmentSuspension(failed.sql, {
				target: {
					instanceKey: "app-sandbox",
					organizationId: "org-1",
					platformProjectId: "project-1",
					instanceId: "instance-1",
				},
				suspended: true,
				operator: "ops",
			}),
		).rejects.toThrow("Environment app-sandbox could not be suspended");
	});

	it("rejects stale onboarding drafts and missing organization, project and sandbox", async () => {
		let draft: Record<string, unknown> | null = {
			id: "draft-1",
			organization: { id: "org-1", name: "Acme", slug: "acme" },
			project: null,
			revision: 1,
			status: "project",
			operationId: null,
		};
		const { sql } = fakeSql((text) => {
			if (text.includes("SELECT credential_delivery FROM platform_provisioning_operations"))
				return [{ credential_delivery: "available" }];
			if (text.includes("FROM platform_provisioning_operations"))
				return [
					{
						id: "op-1",
						draft_id: null,
						logical_project_id: "project-1",
						status: "succeeded",
						error_code: null,
						credential_delivery: "available",
						project_key: "app",
						project_name: "App",
						slug: "acme",
						organization_id: "org-1",
					},
				];
			return [];
		});
		const store = {
			sql,
			config: { organizationLimit: 5, secret: "secret" },
			now: () => new Date("2026-06-01T00:00:00.000Z"),
			async idempotent(
				_identity: MerchantIdentity,
				_key: string,
				_input: unknown,
				work: (tx: MerchantSql) => Promise<unknown>,
			) {
				return work(sql);
			},
			async draft() {
				return draft;
			},
			async membershipByOrganizationId() {
				return { organization_id: "org-1", role: "Owner" };
			},
			async membership() {
				return { organization_id: "org-1", role: "Owner" };
			},
			async audit() {
				return undefined;
			},
		};
		const onboarding = new MerchantOnboarding(store as unknown as MerchantStore);

		await expect(
			onboarding.organization(identity, "key-stale", {
				name: "Acme New",
				slug: "acme-new",
				revision: 1,
			}),
		).rejects.toMatchObject({ code: "DRAFT_CHANGED", status: 409 });

		draft = null;
		await expect(
			onboarding.project(identity, "key-project", {
				name: "App",
				key: "app",
				revision: 1,
			}),
		).rejects.toMatchObject({ code: "ORGANIZATION_REQUIRED" });

		draft = {
			id: "draft-1",
			organization: { id: "org-1", name: "Acme", slug: "acme" },
			project: null,
			revision: 1,
			status: "project",
			operationId: null,
		};
		await expect(onboarding.start(identity, "key-start", 1)).rejects.toMatchObject({
			code: "PROJECT_REQUIRED",
		});

		draft = {
			id: "draft-1",
			organization: { id: "org-1", name: "Acme", slug: "acme" },
			project: { name: "App", key: "app" },
			revision: 1,
			status: "ready",
			operationId: "op-1",
		};
		await expect(
			onboarding.credential(identity, "op-1", false, "key-credential"),
		).rejects.toMatchObject({ code: "SANDBOX_NOT_READY", status: 409 });
	});
});
