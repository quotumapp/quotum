import { describe, expect, it } from "bun:test";
import type { MerchantSql } from "../../src/platform/database";
import { MerchantStore } from "../../src/platform/store";

const now = new Date("2026-06-01T00:00:00.000Z");

function fakeSql(handler: (text: string) => unknown[]) {
	const statements: { text: string; values: readonly unknown[] }[] = [];
	const answer = (text: string, values: readonly unknown[]) => {
		statements.push({ text, values });
		return handler(text.replace(/\s+/g, " ").trim());
	};
	const sql = Object.assign(
		async (strings: TemplateStringsArray, ...values: unknown[]) =>
			answer(strings.join("?"), values),
		{
			query: async (input: { text: string; values?: readonly unknown[] }) =>
				answer(input.text, input.values ?? []),
			begin: (work: (tx: MerchantSql) => Promise<unknown>) => work(sql as unknown as MerchantSql),
			instances: {
				forPrincipal: async () => [
					{
						id: "project-1",
						key: "app",
						name: "App",
						organizationSlug: "acme",
						instances: [
							{
								environment: "sandbox",
								lifecycleStatus: "active",
							},
							{ environment: "internal", lifecycleStatus: "active" },
						],
					},
				],
			},
		},
	);
	return { sql: sql as unknown as MerchantSql, statements };
}

function storeFor(handler: (text: string) => unknown[]) {
	const { sql, statements } = fakeSql(handler);
	const store = new MerchantStore(sql, { secret: "secret", mcp: null } as never, () => now);
	return { sql, statements, store };
}

const identity = {
	principalId: "principal-1",
	authUserId: "auth-user-1",
	sessionId: "session-1",
	name: "Owner",
	email: "owner@example.test",
	authMethod: "google",
	issuer: "issuer",
	subject: "subject",
	createdAt: now,
	lastSeenAt: now,
	idleTimeoutMinutes: 1440,
	absoluteExpiresAt: new Date(now.getTime() + 60_000),
} as never;

describe("MerchantStore coverage", () => {
	it("creates service principals and logs out with an audit event", async () => {
		const { statements, store } = storeFor(() => []);
		const token = await store.createServicePrincipal("service");
		expect(token).toHaveLength(43);
		expect(
			statements.some((statement) =>
				statement.text.includes("INSERT INTO platform_service_principals"),
			),
		).toBe(true);
		await store.logout(identity);
		expect(
			statements.some((statement) =>
				statement.text.includes("UPDATE platform_merchant_sessions SET revoked_at="),
			),
		).toBe(true);
		expect(
			statements.some((statement) => statement.text.includes("INSERT INTO platform_audit_events")),
		).toBe(true);
	});

	it("rejects inaccessible organization membership and expired idempotent sessions", async () => {
		const { sql, store } = storeFor(() => []);
		await expect(
			store.membershipByOrganizationId(sql as never, "principal-1", "org-1"),
		).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
		await expect(
			store.idempotent(identity, "key", { a: 1 }, async () => ({ ok: true })),
		).rejects.toMatchObject({ code: "SESSION_EXPIRED", status: 401 });
		await expect(
			store.idempotentDispatch(
				identity,
				"key",
				{ a: 1 },
				async () => undefined,
				async () => ({ status: 200, body: {} }),
			),
		).rejects.toMatchObject({ code: "SESSION_EXPIRED", status: 401 });
	});

	it("maps empty organization fields and validates the active session context", async () => {
		const { sql, store } = storeFor((text) => {
			if (text.includes("FROM platform_onboarding_drafts"))
				return [
					{
						id: "draft-1",
						organization_id: "org-1",
						name: null,
						slug: null,
						project_name: null,
						project_key: null,
						revision: 1,
						status: "project",
						operation_id: null,
					},
				];
			return [];
		});
		expect(await store.draft("principal-1")).toMatchObject({
			organization: null,
			project: null,
		});
		const context = {
			kind: "merchant",
			organizationSlug: "acme",
			projectKey: "app",
			environment: "sandbox",
		} as const;
		const view = await store.view(identity, "csrf", context);
		expect(view.context).toEqual(context);
		expect(view.projects[0]?.environments).toEqual([{ environment: "sandbox", active: true }]);
		await expect(
			store.view(identity, "csrf", { ...context, projectKey: "missing" }),
		).resolves.toMatchObject({ context: null });
		expect(sql).toBeDefined();
	});

	it("rejects removed principals and conflicting external identities during exchange", async () => {
		const proof = {
			id: "auth-session-1",
			user_id: "user-1",
			auth_method: "google",
			auth_issuer: "issuer",
			auth_subject: "subject",
			email_verified: true,
			terms_version: null,
			privacy_version: null,
		};
		const removed = storeFor((text) => {
			if (text.includes("FROM platform_auth_sessions")) return [proof];
			if (text.includes("INSERT INTO platform_principals"))
				return [{ id: "principal-1", status: "removed" }];
			return [];
		});
		await expect(removed.store.exchange("auth-token")).rejects.toMatchObject({
			code: "ACCESS_REMOVED",
			status: 403,
		});

		const conflict = storeFor((text) => {
			if (text.includes("FROM platform_auth_sessions")) return [proof];
			if (text.includes("INSERT INTO platform_principals"))
				return [{ id: "principal-1", status: "active" }];
			if (text.includes("INSERT INTO platform_external_identities"))
				return [{ principal_id: "principal-2" }];
			return [];
		});
		await expect(conflict.store.exchange("auth-token")).rejects.toMatchObject({
			code: "IDENTITY_CONFLICT",
			status: 409,
		});
	});
});
