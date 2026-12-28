import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { ensureCustomer } from "../../src/db/repository/identities";
import { testRequest } from "../helpers/openapi";
import { createIntegrationApp } from "./helpers/app-fixture";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";
import { integrationProjectContexts } from "./helpers/platform-fixture";

const project = integrationProjectContext();
const other = integrationProjectContexts().find(
	(c) => c.projectInstanceId !== project.projectInstanceId,
);
const path = "/v1/billing-accounts/zoom";
const list = "/v1/admin/customers";
describeLocalPostgres(describe, describe.skip)("Customer management", () => {
	let ctx: LocalPostgresContext;
	beforeAll(async () => {
		ctx = await createLocalPostgresContext();
	});
	afterAll(async () => {
		await ctx.sql.close();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(ctx.sql);
	});
	function client() {
		const { app, authHeaders } = createIntegrationApp({ env: ctx.env, repository: ctx.repository });
		return async (url: string, method = "GET", body?: unknown, status = 200) => {
			const headers = new Headers(authHeaders());
			if (body) headers.set("content-type", "application/json");
			const r = await testRequest(app, url, {
				method,
				headers,
				body: body ? JSON.stringify(body) : undefined,
			});
			const result = await r.json();
			expect({ status: r.status, detail: r.status === status ? undefined : result }).toEqual({
				status,
				detail: undefined,
			});
			return result.data;
		};
	}
	it("creates once, merges and removes metadata and refuses stale or crossed writes", async () => {
		const request = client();
		const profile = {
			name: "Zoom",
			email: "a@example.org",
			metadata: { seat: 1, team: { a: 2, b: 3 } },
		};
		expect(await request(path, "PUT", profile)).toMatchObject({ id: "zoom" });
		await request(path, "PUT", { ...profile, metadata: { team: { b: 3, a: 2 } } });
		await request(path, "PUT", { name: "Another" }, 409);
		await ensureCustomer(ctx.db as never, project.projectInstanceId, "zoom", "webhook@example.net");
		const before = await request(`${path}/profile`);
		expect(before).toMatchObject({ ...profile, version: 1 });
		expect(
			await request(path, "PATCH", {
				version: 1,
				email: null,
				metadata: { seat: 2 },
				removeMetadata: ["team"],
			}),
		).toEqual({
			...before,
			updatedAt: expect.any(String),
			email: null,
			version: 2,
			metadata: { seat: 2 },
		});
		await request(path, "PATCH", { version: 1, email: "b@example.org" }, 409);
		await request(path, "PATCH", { version: 2, billingAccountId: "another" }, 400);
		await request(path, "PATCH", { version: 2, metadata: { key: "z".repeat(17000) } }, 400);
		const repo = ctx.repository.customers;
		const race = await Promise.allSettled(
			["Alpha", "Beta"].map((name) =>
				repo.update(project, "zoom", { name, version: 2, replaceMetadata: true }, "agent"),
			),
		);
		expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(await repo.profile(project, "zoom")).toMatchObject({ metadata: {}, version: 3 });
		if (!other) throw Error("missing second project");
		await expect(
			repo.update(other, "zoom", { version: 3, name: "Cross" }, "agent"),
		).rejects.toThrow("not found");
		expect((await repo.directory(other, { sort: "newest", limit: 1 })).items).toHaveLength(0);
		expect(
			Array.from(
				await ctx.sql`select version from customer_changes order by version`,
				(r: { version: number }) => r.version,
			),
		).toEqual([1, 2, 3]);
	});
	it("takes ownership of the same provider email exactly once", async () => {
		const request = client();
		const email = "contact@example.net";
		await ensureCustomer(ctx.db as never, project.projectInstanceId, "zoom", email);
		await request(path, "PUT", { email });
		await request(path, "PUT", { email });
		await ensureCustomer(ctx.db as never, project.projectInstanceId, "zoom", "another@example.net");
		expect(await request(`${path}/profile`)).toMatchObject({ email, version: 2 });
	});
	it("paginates tied creation times, escapes search and combines filters", async () => {
		const request = client();
		for (const name of ["Zo_1", "Zo_2", "Zoe"]) await request(`${path}${name}`, "PUT", { name });
		await ctx.sql`update customers set created_at='2025-12-01' where project_id=${project.projectInstanceId}`;
		const first = await request(`${list}?q=Zo_&limit=1&sort=oldest`);
		expect(first.items).toHaveLength(1);
		expect(first.items[0]).toMatchObject({ providers: [], plans: [] });
		expect(first.items[0]).not.toHaveProperty("metadata");
		const next = await request(`${list}?q=Zo_&limit=1&sort=oldest&cursor=${first.nextCursor}`);
		expect(next.nextCursor).toBeNull();
		expect(next.items[0].id).not.toBe(first.items[0].id);
		const descending = await request(`${list}?limit=2`);
		expect((await request(`${list}?cursor=${descending.nextCursor}`)).items).toHaveLength(1);
		for (const query of [
			"planKey=none",
			"provider=stripe",
			"provider=stripe&planKey=starter&status=active",
			"from=2026-01-01T00:00:00Z",
			"to=2025-12-01T00:00:00Z",
		])
			expect((await request(`${list}?${query}`)).items).toEqual([]);
		for (const query of [
			"cursor=bad",
			`cursor=${first.nextCursor}`,
			"from=2026-01-01T00:00:00Z&to=2025-01-01T00:00:00Z",
		])
			await request(`${list}?${query}`, "GET", undefined, 400);
	});
	it("edits, archives and restores the same entity without reusing its identifier", async () => {
		const request = client();
		await request(path, "PUT", { name: "Zoom" });
		const entities = `${path}/entities`;
		const entity = `${entities}/room`;
		const body = { kind: "space", externalId: "room", metadata: { key: "value" } };
		const created = await request(entities, "POST", body, 201);
		expect(created).toMatchObject({ ...body, version: 1, archivedAt: null });
		const edit = (action: string, version: number, status = 200) =>
			request(entity, "PATCH", { action, version }, status);
		await request(`${entities}/missing`, "PATCH", { action: "archive", version: 1 }, 404);
		expect(
			await request(entity, "PATCH", {
				action: "update",
				version: 1,
				kind: "group",
				removeMetadata: ["key"],
			}),
		).toMatchObject({ kind: "group", metadata: {}, version: 2 });
		await edit("archive", 1, 409);
		await edit("restore", 2, 409);
		expect(await edit("archive", 2)).toMatchObject({ version: 3, archivedAt: expect.any(String) });
		expect(await request(entities)).toEqual([]);
		expect(await request(`${entities}?includeArchived=true`)).toHaveLength(1);
		await request(entities, "POST", body, 409);
		await edit("update", 3, 409);
		expect(await edit("restore", 3)).toMatchObject({
			version: 4,
			archivedAt: null,
			id: created.id,
		});
		expect(await request(entities)).toHaveLength(1);
	});
});
