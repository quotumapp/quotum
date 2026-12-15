import { describe, expect, it } from "bun:test";
import type { PlatformProjectInstanceRecord } from "../../../src/platform/application/ports";
import type {
	ConnectionValidationPort,
	EnvironmentBillingPort,
} from "../../../src/platform/connections/ports";
import type { ConnectionRepository } from "../../../src/platform/connections/repository";
import { MerchantConnections } from "../../../src/platform/connections/service";
import type { MerchantSql } from "../../../src/platform/database";
import type { MerchantIdentity, MerchantStore } from "../../../src/platform/store";

const identity = {
	principalId: "principal-1",
	authUserId: "auth-user-1",
	sessionId: "session-1",
	email: "owner@example.test",
} as MerchantIdentity;

function instance(
	environment: "sandbox" | "production",
	id: string,
): PlatformProjectInstanceRecord {
	return {
		id,
		platformProjectId: "project-1",
		key: `app-${environment}`,
		name: "App",
		environment,
		lifecycleStatus: "active",
		internalProject: false,
	};
}

function connections(
	options: {
		role?: string;
		project?: { id: string } | undefined;
		instances?: PlatformProjectInstanceRecord[];
		receipt?: { action: string; result: Record<string, unknown> } | undefined;
		list?: unknown[];
	} = {},
) {
	const statements: { text: string; values: readonly unknown[] }[] = [];
	const instances = options.instances ?? [
		instance("sandbox", "sandbox-1"),
		instance("production", "production-1"),
	];
	const project = "project" in options ? options.project : { id: "project-1" };
	const sql = Object.assign(
		async (strings: TemplateStringsArray, ...values: unknown[]) => {
			const text = strings.join("?");
			statements.push({ text, values });
			if (text.includes("SELECT id FROM platform_projects")) return project ? [project] : [];
			if (text.includes("SELECT action,result FROM platform_connection_operations")) {
				return options.receipt ? [options.receipt] : [];
			}
			return [];
		},
		{
			begin: (work: (tx: MerchantSql) => Promise<unknown>) => work(sql as unknown as MerchantSql),
			query: async () => [],
			instances: { forProject: async () => instances },
		},
	) as unknown as MerchantSql;
	const store = {
		sql,
		now: () => new Date("2026-06-01T00:00:00.000Z"),
		hash: (value: string) => `hash(${value})`,
		config: { origin: "https://app.quotum.test" },
		async membership() {
			return {
				id: "member-1",
				organization_id: "organization-1",
				principal_id: identity.principalId,
				role: options.role ?? "Owner",
				revision: 1,
				name: "Acme",
				slug: "acme",
				member_limit: 5,
			};
		},
		async rateLimit() {
			return undefined;
		},
		async audit() {
			return undefined;
		},
	};
	const repository = {
		cipher: {},
		async list() {
			return options.list ?? [];
		},
	} as unknown as ConnectionRepository;
	const validator = {} as ConnectionValidationPort;
	const promoteCalls: unknown[] = [];
	const billing = {
		async promote(input: unknown) {
			promoteCalls.push(input);
			return { sourceInstanceId: "sandbox-1", targetInstanceId: "production-1" };
		},
	} as unknown as EnvironmentBillingPort;
	const service = new MerchantConnections(
		store as unknown as MerchantStore,
		repository,
		validator,
		billing,
	);
	return { promoteCalls, service, sql, statements };
}

const sandboxScope = {
	kind: "merchant" as const,
	organizationSlug: "acme",
	projectKey: "app",
	environment: "sandbox",
} as const;

describe("MerchantConnections coverage", () => {
	it("resolves active project instances and rejects unavailable environments", async () => {
		const ready = connections();
		expect(await ready.service.scope(identity, sandboxScope)).toMatchObject({
			id: "sandbox-1",
		});

		const missingProject = connections({ project: undefined });
		await expect(missingProject.service.scope(identity, sandboxScope)).rejects.toMatchObject({
			code: "CONTEXT_UNAVAILABLE",
			status: 404,
		});

		const noActiveInstance = connections({ instances: [] });
		await expect(noActiveInstance.service.scope(identity, sandboxScope)).rejects.toMatchObject({
			code: "CONTEXT_UNAVAILABLE",
			status: 404,
		});
	});

	it("prepares promotions only from production with catalog authority", async () => {
		const ready = connections();
		expect(
			await ready.service.preparePromotion(identity, {
				...sandboxScope,
				environment: "production",
			}),
		).toEqual({ sourceInstanceId: "sandbox-1", targetInstanceId: "production-1" });
		expect(ready.promoteCalls).toEqual([
			{
				sourceInstanceId: "sandbox-1",
				targetInstanceId: "production-1",
				actor: identity.principalId,
			},
		]);
		await expect(ready.service.preparePromotion(identity, sandboxScope)).rejects.toMatchObject({
			code: "INVALID_PROMOTION",
		});

		const viewer = connections({ role: "Viewer" });
		await expect(
			viewer.service.preparePromotion(identity, {
				...sandboxScope,
				environment: "production",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("delegates listing and connection operation receipts", async () => {
		const ready = connections({ list: [{ id: "connection-1" }] });
		expect(await ready.service.list(identity, sandboxScope)).toMatchObject({
			connections: [{ id: "connection-1" }],
		});

		const withReceipt = connections({
			receipt: { action: "credential.rotate", result: { access: "full" } },
		});
		expect(
			await withReceipt.service.receipt(
				withReceipt.sql,
				"instance-1",
				"key-1",
				"credential.rotate",
			),
		).toEqual({ access: "full" });
		expect(
			await withReceipt.service.receipt(
				withReceipt.sql,
				"instance-1",
				"key-1",
				"credential.rotate",
			),
		).toEqual({ access: "full" });
		await withReceipt.service.saveReceipt(
			withReceipt.sql,
			"instance-1",
			"key-2",
			"credential.rotate",
			{ access: "full" },
		);
		expect(
			withReceipt.statements.some((statement) =>
				statement.text.includes("INSERT INTO platform_connection_operations"),
			),
		).toBe(true);
	});
});
