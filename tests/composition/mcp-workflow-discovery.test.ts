import { describe, expect, it } from "bun:test";
import {
	openWorkflowRegistration,
	type RegisteredToolCallResult,
	type WorkflowRegistrationOptions,
	type WorkflowRegistrationSession,
} from "../helpers/mcp-workflow-registration";

interface DiscoveryEntry {
	readonly action: string;
	readonly kind: "mutation" | "read" | "browser";
	readonly title: string;
	readonly callingTool: string;
	readonly summary?: string;
	readonly scope?: string;
	readonly approvalMode?: string;
	readonly [key: string]: unknown;
}

interface DiscoveryPayload {
	readonly organizationSlug: string;
	readonly policy: Readonly<Record<string, unknown>>;
	readonly counts: {
		readonly mutation: number;
		readonly read: number;
		readonly browser: number;
	};
	readonly total: number;
	readonly actions: readonly DiscoveryEntry[];
	readonly nextStep?: string;
	readonly note: string;
}

const adminOptions: WorkflowRegistrationOptions = {
	role: "Admin",
	sandboxExecution: true,
	sandboxExecutionEnabled: true,
	managementEnabled: true,
};

async function withSession<T>(
	options: WorkflowRegistrationOptions,
	work: (session: WorkflowRegistrationSession) => Promise<T>,
): Promise<T> {
	const session = await openWorkflowRegistration(options);
	try {
		return await work(session);
	} finally {
		await session.close();
	}
}

function payloadOf(result: RegisteredToolCallResult): DiscoveryPayload {
	expect(result.isError).toBe(false);
	if (typeof result.json !== "object" || result.json === null)
		throw new Error("Expected a JSON discovery payload.");
	return result.json as DiscoveryPayload;
}

function expectCounts(payload: DiscoveryPayload): void {
	const counts = { mutation: 0, read: 0, browser: 0 };
	for (const entry of payload.actions) counts[entry.kind] += 1;
	expect(payload.counts).toEqual(counts);
	expect(payload.total).toBe(payload.actions.length);
}

function expectedQueryIds(entries: readonly DiscoveryEntry[], query: string): string[] {
	const needle = query.trim().toLowerCase();
	return entries
		.filter((entry) =>
			[entry.action, entry.title, entry.summary].some(
				(value) => typeof value === "string" && value.toLowerCase().includes(needle),
			),
		)
		.map((entry) => entry.action);
}

function expectCompactEntry(entry: DiscoveryEntry): void {
	expect(typeof entry.action).toBe("string");
	expect(["mutation", "read", "browser"]).toContain(entry.kind);
	expect(typeof entry.title).toBe("string");
	expect(typeof entry.callingTool).toBe("string");
	expect(entry).not.toHaveProperty("summary");
	expect(entry).not.toHaveProperty("permissions");
	expect(entry).not.toHaveProperty("permittedEnvironments");
	expect(entry).not.toHaveProperty("directExecution");
	expect(entry).not.toHaveProperty("stepUp");
	expect(entry).not.toHaveProperty("parameters");
	expect(entry).not.toHaveProperty("inputSchema");
	if (entry.kind === "mutation") {
		expect(Object.keys(entry).sort()).toEqual([
			"action",
			"approvalMode",
			"callingTool",
			"kind",
			"scope",
			"title",
		]);
		expect(typeof entry.scope).toBe("string");
		expect(entry.approvalMode === "browser" || entry.approvalMode === "conditional").toBe(true);
	} else if (entry.kind === "browser") {
		expect(Object.keys(entry).sort()).toEqual(["action", "callingTool", "kind", "scope", "title"]);
		expect(typeof entry.scope).toBe("string");
	} else {
		expect(Object.keys(entry).sort()).toEqual(["action", "callingTool", "kind", "title"]);
	}
}

describe("MCP workflow discovery filters and compact index", () => {
	it("advertises compact discovery, query filtering and the get_quotum_action next step", async () => {
		await withSession(adminOptions, async (session) => {
			const tools = await session.listTools();
			const tool = tools.find((candidate) => candidate.name === "list_quotum_actions");
			expect(tool).toBeDefined();
			if (tool === undefined) return;
			const description = tool.description ?? "";
			expect(description).toContain("compact: true");
			expect(description.toLowerCase()).toContain("initial discovery");
			expect(description).toContain("get_quotum_action");
			expect(description).toContain("before any change");
			const schema = tool.inputSchema as {
				readonly properties?: Record<string, Record<string, unknown>>;
				readonly additionalProperties?: unknown;
			};
			const properties = schema.properties ?? {};
			expect(Object.keys(properties).sort()).toEqual([
				"compact",
				"environment",
				"kind",
				"projectKey",
				"query",
			]);
			expect(schema.additionalProperties).toBe(false);
			const compact = properties.compact;
			expect(compact?.type).toBe("boolean");
			expect(typeof compact?.description).toBe("string");
			expect(String(compact?.description).toLowerCase()).toContain("initial discovery");
			const query = properties.query;
			expect(query?.type).toBe("string");
			expect(query?.minLength).toBe(1);
			expect(query?.maxLength).toBe(120);
			expect(typeof query?.description).toBe("string");
			expect(String(query?.description).toLowerCase()).toContain("case-insensitive");
			for (const name of ["kind", "projectKey", "environment"])
				expect(String(properties[name]?.description ?? "").length).toBeGreaterThan(0);
		});
	});

	it("keeps default output unchanged and returns the full admin compact index ordered under 30KB", async () => {
		await withSession(adminOptions, async (session) => {
			const defaultResult = await session.callTool("list_quotum_actions", {});
			const defaultPayload = payloadOf(defaultResult);
			const explicitDefault = payloadOf(
				await session.callTool("list_quotum_actions", { compact: false }),
			);
			expect(explicitDefault).toEqual(defaultPayload);
			expect(defaultPayload.counts.mutation).toBeGreaterThan(0);
			expect(defaultPayload.counts.read).toBeGreaterThan(0);
			expect(defaultPayload.counts.browser).toBeGreaterThan(0);
			expect(defaultPayload.nextStep).toBeUndefined();
			expectCounts(defaultPayload);

			const compactResult = await session.callTool("list_quotum_actions", { compact: true });
			const compactPayload = payloadOf(compactResult);
			expect(compactPayload.total).toBe(defaultPayload.total);
			expect(compactPayload.counts).toEqual(defaultPayload.counts);
			expect(compactPayload.actions.map((entry) => entry.action)).toEqual(
				defaultPayload.actions.map((entry) => entry.action),
			);
			expect(compactPayload.note).toBe(defaultPayload.note);
			expect(compactPayload.nextStep).toContain("get_quotum_action");
			expect(compactPayload.nextStep).toContain("before any change");
			expectCounts(compactPayload);
			expect(Buffer.byteLength(compactResult.text, "utf8")).toBeLessThan(30 * 1024);
			expect(Buffer.byteLength(compactResult.text, "utf8")).toBeLessThan(
				Buffer.byteLength(defaultResult.text, "utf8"),
			);

			const defaultById = new Map(
				defaultPayload.actions.map((entry) => [entry.action, entry] as const),
			);
			for (const entry of compactPayload.actions) {
				expectCompactEntry(entry);
				const full = defaultById.get(entry.action);
				expect(full).toBeDefined();
				if (full === undefined) continue;
				expect(entry.kind).toBe(full.kind);
				expect(entry.title).toBe(full.title);
				expect(entry.callingTool).toBe(full.callingTool);
				if (entry.kind === "mutation") {
					expect(entry.scope).toBe(full.scope);
					expect(entry.approvalMode).toBe(full.approvalMode);
				} else if (entry.kind === "browser") {
					expect(entry.scope).toBe(full.scope);
				}
			}

			const detailedMutation = defaultPayload.actions.find(
				(entry) =>
					entry.kind === "mutation" &&
					typeof entry.summary === "string" &&
					typeof entry.permissions === "object",
			);
			expect(detailedMutation).toBeDefined();
			if (detailedMutation !== undefined) {
				expect(detailedMutation).toHaveProperty("permittedEnvironments");
				expect(detailedMutation).toHaveProperty("directExecution");
				expect(detailedMutation).toHaveProperty("stepUp");
				expect(detailedMutation).not.toHaveProperty("inputSchema");
			}
			const detailedBrowser = defaultPayload.actions.find((entry) => entry.kind === "browser");
			expect(typeof detailedBrowser?.summary).toBe("string");
			expect(JSON.stringify(compactPayload)).not.toContain('"summary"');
		});
	});

	it("filters authorized entries by literal query across roles, kinds and targets", async () => {
		for (const role of ["Admin", "Developer", "Viewer"] as const) {
			await withSession(
				{ role, sandboxExecution: true, sandboxExecutionEnabled: true, managementEnabled: true },
				async (session) => {
					const baseline = payloadOf(await session.callTool("list_quotum_actions", {}));
					expectCounts(baseline);

					const spacedQuery = "  PUBLISH CATALOG  ";
					const spaced = payloadOf(
						await session.callTool("list_quotum_actions", {
							compact: true,
							query: spacedQuery,
						}),
					);
					expectCounts(spaced);
					const expectedSpaced = expectedQueryIds(baseline.actions, spacedQuery);
					expect(spaced.actions.map((entry) => entry.action)).toEqual(expectedSpaced);
					for (const entry of spaced.actions) expectCompactEntry(entry);
					if (role === "Viewer") {
						expect(spaced.actions.map((entry) => entry.action)).not.toContain("catalog.publish");
					} else {
						expect(spaced.actions.map((entry) => entry.action)).toContain("catalog.publish");
					}

					const dotQuery = "catalog.publish";
					const dotted = payloadOf(
						await session.callTool("list_quotum_actions", {
							compact: true,
							query: dotQuery,
						}),
					);
					expectCounts(dotted);
					expect(dotted.actions.map((entry) => entry.action)).toEqual(
						expectedQueryIds(baseline.actions, dotQuery),
					);
					if (role === "Viewer") {
						expect(dotted.actions).toEqual([]);
					} else {
						expect(dotted.actions.find((entry) => entry.action === "catalog.publish")?.kind).toBe(
							"mutation",
						);
					}

					const denied = payloadOf(
						await session.callTool("list_quotum_actions", {
							compact: true,
							query: "team.manage",
						}),
					);
					expectCounts(denied);
					expect(denied.actions.map((entry) => entry.action)).toEqual(
						expectedQueryIds(baseline.actions, "team.manage"),
					);
					if (role === "Admin") {
						expect(denied.actions.find((entry) => entry.action === "team.manage")?.kind).toBe(
							"browser",
						);
					} else {
						expect(denied.actions).toEqual([]);
					}

					const literalSpaces = payloadOf(
						await session.callTool("list_quotum_actions", {
							compact: true,
							query: "publish   catalog",
						}),
					);
					expect(literalSpaces.actions).toEqual([]);
					expectCounts(literalSpaces);
				},
			);
		}

		await withSession(
			{
				role: "Developer",
				sandboxExecution: true,
				sandboxExecutionEnabled: true,
				managementEnabled: true,
			},
			async (session) => {
				const sandboxBaseline = payloadOf(
					await session.callTool("list_quotum_actions", {
						kind: "mutation",
						projectKey: "app",
						environment: "sandbox",
					}),
				);
				const sandboxHits = payloadOf(
					await session.callTool("list_quotum_actions", {
						kind: "mutation",
						projectKey: "app",
						environment: "sandbox",
						compact: true,
						query: "webhook",
					}),
				);
				expectCounts(sandboxHits);
				expect(sandboxHits.actions.length).toBeGreaterThan(0);
				expect(sandboxHits.actions.every((entry) => entry.kind === "mutation")).toBe(true);
				expect(sandboxHits.actions.map((entry) => entry.action)).toEqual(
					expectedQueryIds(sandboxBaseline.actions, "webhook"),
				);

				const productionBaseline = payloadOf(
					await session.callTool("list_quotum_actions", {
						kind: "mutation",
						projectKey: "app",
						environment: "production",
					}),
				);
				expect(productionBaseline.actions.map((entry) => entry.action)).not.toContain(
					"webhooks.endpoints.create",
				);
				const productionHits = payloadOf(
					await session.callTool("list_quotum_actions", {
						kind: "mutation",
						projectKey: "app",
						environment: "production",
						compact: true,
						query: "webhook",
					}),
				);
				expect(productionHits.actions).toEqual([]);
				expect(productionHits.total).toBe(0);
				expectCounts(productionHits);

				const readOnlyQuery = payloadOf(
					await session.callTool("list_quotum_actions", {
						kind: "read",
						projectKey: "app",
						environment: "sandbox",
						compact: true,
						query: "catalog.publish",
					}),
				);
				expectCounts(readOnlyQuery);
				expect(readOnlyQuery.actions.every((entry) => entry.kind === "read")).toBe(true);
				expect(readOnlyQuery.actions.map((entry) => entry.action)).not.toContain("catalog.publish");
			},
		);

		await withSession(adminOptions, async (session) => {
			const baseline = payloadOf(await session.callTool("list_quotum_actions", {}));
			const filteredFull = payloadOf(
				await session.callTool("list_quotum_actions", {
					kind: "mutation",
					query: "publish",
				}),
			);
			expectCounts(filteredFull);
			expect(filteredFull.nextStep).toBeUndefined();
			expect(filteredFull.actions.every((entry) => entry.kind === "mutation")).toBe(true);
			expect(filteredFull.actions.map((entry) => entry.action)).toEqual(
				expectedQueryIds(
					baseline.actions.filter((entry) => entry.kind === "mutation"),
					"publish",
				),
			);
			expect(filteredFull.actions.some((entry) => entry.action === "catalog.publish")).toBe(true);
			expect(
				filteredFull.actions.find((entry) => entry.action === "catalog.publish"),
			).toHaveProperty("permittedEnvironments");
		});
	});

	it("returns valid empty successes for unknown and non-public searches without echoing queries", async () => {
		await withSession(adminOptions, async (session) => {
			for (const query of [
				"no-such-action-xyz",
				"quotum.billing.write",
				"browserApprovalRequired",
				"inputSchema",
				".*",
			]) {
				const result = await session.callTool("list_quotum_actions", {
					compact: true,
					query,
				});
				const payload = payloadOf(result);
				expect(payload.actions).toEqual([]);
				expect(payload.total).toBe(0);
				expect(payload.counts).toEqual({ mutation: 0, read: 0, browser: 0 });
				expectCounts(payload);
				expect(payload.nextStep).toContain("get_quotum_action");
				expect(result.text).not.toContain(query);
			}
			const fullEmpty = payloadOf(
				await session.callTool("list_quotum_actions", { query: "no-such-action-xyz" }),
			);
			expect(fullEmpty.actions).toEqual([]);
			expect(fullEmpty.nextStep).toBeUndefined();
			expectCounts(fullEmpty);
		});
	});

	it("rejects invalid compact and query filters without echoing raw values", async () => {
		await withSession(adminOptions, async (session) => {
			const secret = "synthetic-query-echo-secret";
			const invalidInputs: readonly Record<string, unknown>[] = [
				{ compact: "true" },
				{ compact: 1 },
				{ query: "" },
				{ query: "   " },
				{ query: `${secret}${"x".repeat(120)}` },
				{ query: 7 },
				{ compact: true, query: "ok", search: secret },
				{ compact: true, projectKey: "app" },
				{ compact: true, environment: "sandbox" },
				{ compact: true, query: "ok", projectKey: "app", environment: "staging" },
			];
			for (const input of invalidInputs) {
				const result = await session.callTool("list_quotum_actions", input);
				expect(result.isError).toBe(true);
				expect(result.text).not.toContain(secret);
			}
			const maxLength = payloadOf(
				await session.callTool("list_quotum_actions", {
					compact: true,
					query: "a".repeat(120),
				}),
			);
			expect(maxLength.actions).toEqual([]);
			expectCounts(maxLength);
			const tooLong = await session.callTool("list_quotum_actions", {
				query: "a".repeat(121),
			});
			expect(tooLong.isError).toBe(true);
			expect(tooLong.text).not.toContain("a".repeat(121));
		});
	});
});
