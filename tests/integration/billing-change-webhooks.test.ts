import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { projectProviderServiceResolver } from "../../src/app/provider-services";
import { createMerchantBillingPort } from "../../src/composition/merchant-billing";
import { createWebhookSecretSealer } from "../../src/composition/webhook-secrets";
import { AdminBillingRepository } from "../../src/db/admin-repository";
import type { WebhookEndpointServiceLike } from "../../src/events/endpoints";
import type { SealedWebhookSecret } from "../../src/events/secret-sealer";
import { WebhookEndpointService } from "../../src/events/service";
import { ConnectionCipher } from "../../src/platform/connections/cipher";
import { createProviderCapabilityReads } from "../../src/providers/capability-reads";
import { createProviderRegistry } from "../../src/providers/registry";
import { fixtureConnections } from "../../src/testing/connection-fixtures";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	databaseNow,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";

const localDescribe = describeLocalPostgres(describe, describe.skip);
const acme = integrationProjectContext("acme");
const globex = integrationProjectContext("globex");
const contextFor = {
	projectInstanceId: acme.projectInstanceId,
	actor: "webhook-change-test",
	environment: "production" as const,
};
const foreignContext = {
	projectInstanceId: globex.projectInstanceId,
	actor: "foreign-webhook-change-test",
	environment: "production" as const,
};
const cipher = new ConnectionCipher("k1", new Map([["k1", Buffer.alloc(32, 5)]]));
const sealer = createWebhookSecretSealer(cipher);
let context: LocalPostgresContext;

async function changes(
	options: { generateSecret?: () => string; webhooks?: WebhookEndpointServiceLike } = {},
) {
	const service =
		options.webhooks ??
		new WebhookEndpointService({
			store: context.repository.webhookEndpoints,
			sealer: () => sealer,
			allowInsecureHttp: false,
			...(options.generateSecret === undefined ? {} : { generateSecret: options.generateSecret }),
		});
	const registry = createProviderRegistry({
		connections: fixtureConnections(context.env.connectionFixtures),
		getRepository: () => context.repository,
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
		providers: projectProviderServiceResolver(registry),
		capabilityReads: createProviderCapabilityReads({ registry, facts: context.repository }),
		webhooks: service,
	});
	if (!port.changes) throw new Error("Billing changes port missing");
	return { changes: port.changes, service };
}

function sealedSecret(projectId: string, endpointId: string, generation = 1): SealedWebhookSecret {
	return sealer.seal(`whsec_seeded_${endpointId}`, { projectId, endpointId, generation });
}

async function seedEndpoint(
	overrides: {
		projectId?: string;
		id?: string;
		url?: string;
		enabled?: boolean;
		eventTypes?: string[];
		description?: string | null;
	} = {},
) {
	const projectId = overrides.projectId ?? acme.projectInstanceId;
	const id = overrides.id ?? crypto.randomUUID();
	await context.repository.webhookEndpoints.insertEndpoint(projectId, {
		id,
		url: overrides.url ?? "https://hooks.example.test/events",
		description: overrides.description ?? "Seeded endpoint",
		eventTypes: overrides.eventTypes ?? [],
		enabled: overrides.enabled ?? true,
		secretEnvelope: sealedSecret(projectId, id, 1),
		createdBy: "seed",
		idempotencyKey: `seed-${crypto.randomUUID()}`,
		requestHash: "a".repeat(64),
	});
	return id;
}

function parseEnvelope(text: string): SealedWebhookSecret {
	return JSON.parse(text) as SealedWebhookSecret;
}

async function installReceiptRetryTrigger(operationKey: string, sqlstate = "40001") {
	const suffix = crypto.randomUUID().replaceAll("-", "");
	const sequence = `admin_retry_seq_${suffix}`;
	const triggerFunction = `admin_retry_trigger_fn_${suffix}`;
	const trigger = `admin_retry_trigger_${suffix}`;
	await context.sql.unsafe(`CREATE SEQUENCE ${sequence}`);
	await context.sql.unsafe(`
		CREATE FUNCTION ${triggerFunction}() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF NEW.project_id = '${acme.projectInstanceId}'::uuid
				AND NEW.operation_key = '${operationKey}' THEN
				IF nextval('${sequence}') = 1 THEN
					RAISE EXCEPTION 'injected transaction failure' USING ERRCODE = '${sqlstate}';
				END IF;
			END IF;
			RETURN NEW;
		END
		$$;
	`);
	await context.sql.unsafe(`
		CREATE TRIGGER ${trigger} BEFORE UPDATE ON billing_administration_receipts
		FOR EACH ROW EXECUTE FUNCTION ${triggerFunction}();
	`);
	return {
		sequence,
		async drop() {
			await context.sql.unsafe(
				`DROP TRIGGER IF EXISTS ${trigger} ON billing_administration_receipts`,
			);
			await context.sql.unsafe(`DROP FUNCTION IF EXISTS ${triggerFunction}()`);
			await context.sql.unsafe(`DROP SEQUENCE IF EXISTS ${sequence}`);
		},
	};
}

localDescribe("webhook billing changes", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});
	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
	});
	afterEach(async () => {
		await context.sql`DELETE FROM billing_administration_receipts`;
	});
	afterAll(async () => {
		await context.sql.close();
	});

	it("previews purely, seals and discloses a created endpoint secret once, and never stores it in receipts or recovery", async () => {
		const { changes: port } = await changes();
		const input = {
			action: "webhooks.endpoints.create",
			parameters: [],
			body: {
				url: "https://hooks.example.test/events",
				description: "Billing events",
				eventTypes: ["invoice.paid"],
			},
		};
		const preview = await port.prepare(contextFor, input);
		expect(preview.before).toEqual({ success: true, data: [] });
		expect(preview.after).toEqual({
			url: "https://hooks.example.test/events",
			description: "Billing events",
			eventTypes: ["invoice.paid"],
			enabled: true,
		});
		expect(preview.fingerprint).toMatch(/^[a-f0-9]{64}$/);
		expect(preview.previewToken).toBeUndefined();
		expect(port.canExecuteDirectly?.(preview)).toBe(false);
		expect(await context.sql`SELECT id FROM webhook_endpoints`).toHaveLength(0);
		expect(
			await context.sql`SELECT operation_key FROM billing_administration_receipts`,
		).toHaveLength(0);
		expect(await context.sql`SELECT id FROM domain_events`).toHaveLength(0);

		const applied = await port.apply(contextFor, preview, "mcp:webhook-create-1");
		expect(applied.status).toBe(201);
		expect(applied.disclosure?.kind).toBe("webhookSecret");
		const secret = applied.disclosure?.value ?? "";
		expect(secret).toMatch(/^whsec_/);
		expect(applied.body).toMatchObject({
			success: true,
			data: {
				duplicate: false,
				endpoint: {
					url: "https://hooks.example.test/events",
					description: "Billing events",
					eventTypes: ["invoice.paid"],
					enabled: true,
				},
				secret: null,
				secretDisclosed: false,
			},
		});
		expect(JSON.stringify(applied.body)).not.toContain(secret);
		const rows = await context.sql<
			Array<{ id: string; envelope: string; created_by: string }>
		>`SELECT id, secret_envelope::text AS envelope, created_by FROM webhook_endpoints`;
		expect(rows).toHaveLength(1);
		const endpoint = rows[0];
		if (!endpoint) throw new Error("Missing created endpoint");
		expect(
			sealer.open(parseEnvelope(endpoint.envelope), {
				projectId: acme.projectInstanceId,
				endpointId: endpoint.id,
				generation: 1,
			}),
		).toBe(secret);
		expect(endpoint.envelope).not.toContain(secret);
		expect(endpoint.created_by).toBe(contextFor.actor);

		const receiptRows = await context.sql<Array<{ response: { status: number; body: unknown } }>>`
			SELECT response FROM billing_administration_receipts WHERE operation_key = 'mcp:webhook-create-1'`;
		expect(receiptRows).toHaveLength(1);
		expect(receiptRows[0]?.response).toEqual({ status: 201, body: applied.body });
		expect(JSON.stringify(receiptRows)).not.toContain(secret);
		expect(JSON.stringify(receiptRows)).not.toContain("disclosure");

		const repeated = await port.apply(contextFor, preview, "mcp:webhook-create-1");
		expect(repeated).toEqual({ status: 201, body: applied.body });
		expect(repeated.disclosure).toBeUndefined();
		expect(await port.recover(contextFor, "mcp:webhook-create-1")).toEqual({
			status: 201,
			body: applied.body,
		});
		expect(await context.sql`SELECT id FROM webhook_endpoints`).toHaveLength(1);
		const dump = await context.sql<Array<{ text: string }>>`
			SELECT concat(
				(SELECT string_agg(row_to_json(r)::text, '') FROM billing_administration_receipts r),
				(SELECT string_agg(row_to_json(e)::text, '') FROM webhook_endpoints e)
			) AS text`;
		expect(dump[0]?.text ?? "").not.toContain(secret);
		expect(dump[0]?.text ?? "").not.toContain("disclosure");
	});

	it("masks existing endpoint URLs, rejects secret proposals, detects stale and isolates projects", async () => {
		const { changes: port } = await changes();
		const secretUrl =
			"https://hooks.example.test/services/AbCdEf1234567890XYZ?token=synthetic-secret";
		const endpointId = await seedEndpoint({ url: secretUrl });
		const update = {
			action: "webhooks.endpoints.update",
			parameters: [endpointId],
			body: { description: "Updated", enabled: false },
		};
		const preview = await port.prepare(contextFor, update);
		expect(JSON.stringify(preview)).not.toContain("synthetic-secret");
		expect(JSON.stringify(preview)).not.toContain("AbCdEf1234567890XYZ");
		expect(preview.before).toEqual({
			success: true,
			data: expect.objectContaining({
				id: endpointId,
				url: "https://hooks.example.test",
				description: "Seeded endpoint",
				enabled: true,
			}),
		});
		expect(preview.after).toEqual({ description: "Updated", enabled: false });
		expect(
			await context.sql`SELECT operation_key FROM billing_administration_receipts`,
		).toHaveLength(0);
		expect(
			await context.sql<Array<{ description: string; enabled: boolean }>>`
				SELECT description, enabled FROM webhook_endpoints WHERE id = ${endpointId}`,
		).toEqual([{ description: "Seeded endpoint", enabled: true }]);

		await expect(
			port.prepare(contextFor, {
				action: "webhooks.endpoints.update",
				parameters: [endpointId],
				body: { url: "https://hooks.example.test/hook?token=synthetic-secret" },
			}),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
		await expect(
			port.prepare(contextFor, {
				action: "webhooks.endpoints.create",
				parameters: [],
				body: { url: "https://hooks.example.test/services/AbCdEf1234567890XYZ" },
			}),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
		await expect(
			port.prepare(contextFor, {
				action: "webhooks.endpoints.create",
				parameters: [],
				body: { url: "https://user:pass@hooks.example.test/events" },
			}),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });

		const updated = await port.apply(contextFor, preview, "mcp:webhook-update-1");
		expect(updated.status).toBe(200);
		expect(updated.body).toMatchObject({
			success: true,
			data: {
				id: endpointId,
				url: "https://hooks.example.test",
				description: "Updated",
				enabled: false,
			},
		});
		expect(JSON.stringify(updated)).not.toContain("synthetic-secret");
		expect(JSON.stringify(updated)).not.toContain("AbCdEf1234567890XYZ");
		expect(
			await context.sql<Array<{ description: string; enabled: boolean }>>`
				SELECT description, enabled FROM webhook_endpoints WHERE id = ${endpointId}`,
		).toEqual([{ description: "Updated", enabled: false }]);
		expect(
			JSON.stringify(
				await context.sql`SELECT response FROM billing_administration_receipts WHERE operation_key = 'mcp:webhook-update-1'`,
			),
		).not.toContain("synthetic-secret");

		// A raw endpoint change, including one that keeps the same masked origin, makes the preview stale.
		const stalePreview = await port.prepare(contextFor, {
			action: "webhooks.endpoints.update",
			parameters: [endpointId],
			body: { description: "Second update" },
		});
		await context.repository.webhookEndpoints.updateEndpoint(acme.projectInstanceId, endpointId, {
			url: "https://hooks.example.test/services/OtherSecret67890?token=other-secret",
		});
		expect(await port.apply(contextFor, stalePreview, "mcp:webhook-stale-1")).toEqual({
			status: 409,
			body: {
				success: false,
				error: {
					code: "BILLING_CHANGE_STALE",
					message: "The reviewed state changed. Prepare a new proposal.",
				},
			},
		});
		expect(
			await context.sql<Array<{ description: string }>>`
				SELECT description FROM webhook_endpoints WHERE id = ${endpointId}`,
		).toEqual([{ description: "Updated" }]);
		expect(
			await context.sql`SELECT operation_key FROM billing_administration_receipts WHERE operation_key = 'mcp:webhook-stale-1'`,
		).toHaveLength(0);

		for (const action of [
			"webhooks.endpoints.update",
			"webhooks.endpoints.delete",
			"webhooks.endpoints.rotate-secret",
			"webhooks.endpoints.test",
			"webhooks.endpoints.replay",
		] as const) {
			await expect(
				port.prepare(foreignContext, {
					action,
					parameters: [endpointId],
					body:
						action === "webhooks.endpoints.update"
							? { description: "Cross-project" }
							: action === "webhooks.endpoints.replay"
								? {
										from: "2026-12-23T00:00:00.000Z",
										to: "2026-12-23T01:00:00.000Z",
									}
								: {},
				}),
			).rejects.toMatchObject({ code: "WEBHOOK_ENDPOINT_NOT_FOUND", status: 404 });
		}
	});

	it("queues test, replay and retry effects only on apply, validates their targets and detects stale delivery state", async () => {
		const { changes: port } = await changes();
		const endpointId = await seedEndpoint({ eventTypes: [] });
		const testPreview = await port.prepare(contextFor, {
			action: "webhooks.endpoints.test",
			parameters: [endpointId],
			body: {},
		});
		expect(testPreview.after).toEqual({});
		expect(await context.sql`SELECT id FROM domain_events`).toHaveLength(0);
		expect(await context.sql`SELECT id FROM webhook_deliveries`).toHaveLength(0);
		const tested = await port.apply(contextFor, testPreview, "mcp:webhook-test-1");
		expect(tested).toEqual({
			status: 202,
			body: {
				success: true,
				data: {
					eventId: expect.any(String),
					deliveryId: expect.any(String),
				},
			},
		});
		expect(tested.disclosure).toBeUndefined();
		expect(await context.sql`SELECT id FROM domain_events`).toHaveLength(1);
		expect(await context.sql<Array<{ type: string }>>`SELECT type FROM domain_events`).toEqual([
			{ type: "webhook.test" },
		]);
		const deliveries = await context.sql<
			Array<{ id: string; status: string; attempts: number }>
		>`SELECT id, status, attempts FROM webhook_deliveries`;
		expect(deliveries).toEqual([{ id: expect.any(String), status: "pending", attempts: 0 }]);
		const testDeliveryId = deliveries[0]?.id ?? "";
		expect(
			JSON.stringify(
				await context.sql`SELECT response FROM billing_administration_receipts WHERE operation_key = 'mcp:webhook-test-1'`,
			),
		).not.toContain("previewToken");

		const replayNow = await databaseNow(context.sql);
		await context.sql`
			INSERT INTO domain_events (project_id, type, source_key, data, occurred_at, dispatched_at)
			VALUES (${acme.projectInstanceId}, 'invoice.paid', 'webhook-replay-source', '{}'::jsonb, now(), now())`;
		const replayBody = {
			from: new Date(replayNow.getTime() - 60 * 60_000).toISOString(),
			to: new Date(replayNow.getTime() + 60 * 60_000).toISOString(),
		};
		const replayPreview = await port.prepare(contextFor, {
			action: "webhooks.endpoints.replay",
			parameters: [endpointId],
			body: replayBody,
		});
		expect(replayPreview.after).toEqual({ ...replayBody, eventTypes: [] });
		expect(await context.sql`SELECT id FROM webhook_deliveries`).toHaveLength(1);
		const replayed = await port.apply(contextFor, replayPreview, "mcp:webhook-replay-1");
		expect(replayed).toMatchObject({
			status: 202,
			body: { success: true, data: { queued: 1 } },
		});
		expect(await context.sql`SELECT id FROM webhook_deliveries`).toHaveLength(2);
		await expect(
			port.prepare(contextFor, {
				action: "webhooks.endpoints.replay",
				parameters: [endpointId],
				body: { ...replayBody, from: replayBody.to },
			}),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });

		const disabledId = await seedEndpoint({ enabled: false });
		await expect(
			port.prepare(contextFor, {
				action: "webhooks.endpoints.test",
				parameters: [disabledId],
				body: {},
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_ENDPOINT_DISABLED", status: 409 });
		expect(await context.sql`SELECT id FROM domain_events`).toHaveLength(2);

		await expect(
			port.prepare(contextFor, {
				action: "webhooks.deliveries.retry",
				parameters: [testDeliveryId],
				body: {},
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_DELIVERY_NOT_FAILED", status: 409 });
		const rawDeliveryError = "synthetic raw delivery response token";
		await context.sql`
			UPDATE webhook_deliveries
			SET status='failed', attempts=3, last_error=${rawDeliveryError}, last_status_code=500
			WHERE id=${testDeliveryId}`;
		const retryPreview = await port.prepare(contextFor, {
			action: "webhooks.deliveries.retry",
			parameters: [testDeliveryId],
			body: {},
		});
		expect(JSON.stringify(retryPreview)).not.toContain(rawDeliveryError);
		expect(retryPreview.before).toMatchObject({
			success: true,
			data: {
				id: testDeliveryId,
				endpointId,
				status: "failed",
				attempts: 3,
			},
		});
		expect(retryPreview.before).not.toHaveProperty("data.lastError");
		expect(
			await context.sql<Array<{ status: string; attempts: number }>>`
				SELECT status, attempts FROM webhook_deliveries WHERE id=${testDeliveryId}`,
		).toEqual([{ status: "failed", attempts: 3 }]);
		const retried = await port.apply(contextFor, retryPreview, "mcp:webhook-retry-1");
		expect(retried).toEqual({
			status: 200,
			body: { success: true, data: { deliveryId: testDeliveryId, status: "pending" } },
		});
		expect(
			await context.sql<
				Array<{ status: string; attempts: number; last_error: string | null }>
			>`SELECT status, attempts, last_error FROM webhook_deliveries WHERE id=${testDeliveryId}`,
		).toEqual([{ status: "pending", attempts: 0, last_error: null }]);
		expect(
			JSON.stringify(
				await context.sql`SELECT response FROM billing_administration_receipts WHERE operation_key = 'mcp:webhook-retry-1'`,
			),
		).not.toContain(rawDeliveryError);

		await context.sql`
			UPDATE webhook_deliveries
			SET status='failed', attempts=2, last_error='second failure'
			WHERE id=${testDeliveryId}`;
		const staleRetryPreview = await port.prepare(contextFor, {
			action: "webhooks.deliveries.retry",
			parameters: [testDeliveryId],
			body: {},
		});
		await context.sql`
			UPDATE webhook_deliveries SET status='succeeded', attempts=4 WHERE id=${testDeliveryId}`;
		expect(
			await port.apply(contextFor, staleRetryPreview, "mcp:webhook-retry-stale"),
		).toMatchObject({
			status: 409,
			body: { error: { code: "BILLING_CHANGE_STALE" } },
		});
		expect(
			await context.sql<Array<{ status: string; attempts: number }>>`
				SELECT status, attempts FROM webhook_deliveries WHERE id=${testDeliveryId}`,
		).toEqual([{ status: "succeeded", attempts: 4 }]);
		expect(
			await context.sql`SELECT operation_key FROM billing_administration_receipts WHERE operation_key = 'mcp:webhook-retry-stale'`,
		).toHaveLength(0);

		await expect(
			port.prepare(foreignContext, {
				action: "webhooks.deliveries.retry",
				parameters: [testDeliveryId],
				body: {},
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_DELIVERY_NOT_FOUND", status: 404 });
	});

	it("rolls back a created endpoint and discloses only the committed secret after a transaction retry", async () => {
		const generated: string[] = [];
		const { changes: port } = await changes({
			generateSecret: () => {
				const secret = `whsec_retry_${generated.length + 1}`;
				generated.push(secret);
				return secret;
			},
		});
		const operationKey = "mcp:webhook-retry-create";
		const trigger = await installReceiptRetryTrigger(operationKey);
		try {
			const preview = await port.prepare(contextFor, {
				action: "webhooks.endpoints.create",
				parameters: [],
				body: { url: "https://hooks.example.test/retry-create" },
			});
			const applied = await port.apply(contextFor, preview, operationKey);
			expect(applied.status).toBe(201);
			expect(generated).toEqual(["whsec_retry_1", "whsec_retry_2"]);
			expect(applied.disclosure).toEqual({ kind: "webhookSecret", value: "whsec_retry_2" });
			expect(JSON.stringify(applied.body)).not.toContain("whsec_retry_");
			const rows = await context.sql<
				Array<{ id: string; envelope: string }>
			>`SELECT id, secret_envelope::text AS envelope FROM webhook_endpoints`;
			expect(rows).toHaveLength(1);
			const retryRow = rows[0];
			if (!retryRow) throw new Error("Missing retried endpoint");
			expect(
				sealer.open(parseEnvelope(retryRow.envelope), {
					projectId: acme.projectInstanceId,
					endpointId: retryRow.id,
					generation: 1,
				}),
			).toBe("whsec_retry_2");
			const receipt = await context.sql<
				Array<{ response: { status: number; body: unknown } }>
			>`SELECT response FROM billing_administration_receipts WHERE operation_key=${operationKey}`;
			expect(receipt).toHaveLength(1);
			expect(receipt[0]?.response).toEqual({ status: 201, body: applied.body });
			expect(JSON.stringify(receipt)).not.toContain("whsec_retry_");
			expect(
				await context.sql`SELECT id FROM webhook_endpoints WHERE url LIKE '%whsec_retry_%'`,
			).toHaveLength(0);
			expect(
				(
					await context.sql<Array<{ last_value: string }>>`
					SELECT last_value::text FROM ${context.sql.unsafe(trigger.sequence)}`
				)[0]?.last_value,
			).toBe("2");
			expect(await port.apply(contextFor, preview, operationKey)).toEqual({
				status: 201,
				body: applied.body,
			});
			expect(await port.recover(contextFor, operationKey)).toEqual({
				status: 201,
				body: applied.body,
			});
		} finally {
			await trigger.drop();
		}
	});

	it("rolls back a rotated secret and discloses only the committed rotation after a transaction retry", async () => {
		const endpointId = await seedEndpoint({
			url: "https://hooks.example.test/services/OldSecret1234567890?token=old",
		});
		const generated: string[] = [];
		const { changes: port } = await changes({
			generateSecret: () => {
				const secret = `whsec_rotate_${generated.length + 1}`;
				generated.push(secret);
				return secret;
			},
		});
		const operationKey = "mcp:webhook-retry-rotate";
		const trigger = await installReceiptRetryTrigger(operationKey);
		try {
			const preview = await port.prepare(contextFor, {
				action: "webhooks.endpoints.rotate-secret",
				parameters: [endpointId],
				body: { overlapHours: 12 },
			});
			expect(JSON.stringify(preview)).not.toContain("OldSecret1234567890");
			const applied = await port.apply(contextFor, preview, operationKey);
			expect(applied.status).toBe(200);
			expect(generated).toEqual(["whsec_rotate_1", "whsec_rotate_2"]);
			expect(applied.disclosure).toEqual({ kind: "webhookSecret", value: "whsec_rotate_2" });
			expect(JSON.stringify(applied.body)).not.toContain("whsec_rotate_");
			const row = (
				await context.sql<
					Array<{
						envelope: string;
						generation: number;
						url: string;
					}>
				>`SELECT secret_envelope::text AS envelope, secret_generation AS generation, url
					FROM webhook_endpoints WHERE id=${endpointId}`
			)[0];
			if (!row) throw new Error("Missing rotated endpoint");
			expect(row.generation).toBe(2);
			expect(row.url).toContain("OldSecret1234567890");
			expect(
				sealer.open(parseEnvelope(row.envelope), {
					projectId: acme.projectInstanceId,
					endpointId,
					generation: 2,
				}),
			).toBe("whsec_rotate_2");
			expect(JSON.stringify(applied)).not.toContain("whsec_rotate_1");
			const receipt = await context.sql<
				Array<{ response: { status: number; body: unknown } }>
			>`SELECT response FROM billing_administration_receipts WHERE operation_key=${operationKey}`;
			expect(receipt[0]?.response).toEqual({ status: 200, body: applied.body });
			expect(JSON.stringify(receipt)).not.toContain("whsec_rotate_");
			expect(await port.recover(contextFor, operationKey)).toEqual({
				status: 200,
				body: applied.body,
			});
		} finally {
			await trigger.drop();
		}
	});

	it("keeps deletion and all mutation effects transactional with the receipt", async () => {
		const { changes: port } = await changes();
		const endpointId = await seedEndpoint();
		const preview = await port.prepare(contextFor, {
			action: "webhooks.endpoints.delete",
			parameters: [endpointId],
			body: {},
		});
		const applied = await port.apply(contextFor, preview, "mcp:webhook-delete-1");
		expect(applied).toEqual({
			status: 200,
			body: { success: true, data: { id: endpointId, deleted: true } },
		});
		expect(await context.sql`SELECT id FROM webhook_endpoints WHERE id=${endpointId}`).toHaveLength(
			0,
		);
		expect(await port.apply(contextFor, preview, "mcp:webhook-delete-1")).toEqual(applied);
	});
	it("fails closed for suspended/unavailable tenants and injected webhook services", async () => {
		const { changes: port } = await changes();
		const createInput = {
			action: "webhooks.endpoints.create",
			parameters: [],
			body: { url: "https://hooks.example.test/guard" },
		};
		const preview = await port.prepare(contextFor, createInput);
		await context.sql`UPDATE projects SET lifecycle_status='suspended' WHERE id=${acme.projectInstanceId}`;
		try {
			const suspended = await port.apply(contextFor, preview, "mcp:webhook-suspended");
			expect(suspended).toMatchObject({
				status: 404,
				body: { error: { code: "CONTEXT_UNAVAILABLE" } },
			});
			expect(await context.sql`SELECT id FROM webhook_endpoints`).toHaveLength(0);
			expect(
				await context.sql`SELECT operation_key FROM billing_administration_receipts`,
			).toHaveLength(0);
		} finally {
			await context.sql`UPDATE projects SET lifecycle_status='active' WHERE id=${acme.projectInstanceId}`;
		}
		const foreignPreview = await port.prepare(contextFor, {
			...createInput,
			body: { url: "https://hooks.example.test/foreign-project" },
		});
		expect(
			await port.apply(foreignContext, foreignPreview, "mcp:webhook-foreign-project"),
		).toMatchObject({
			status: 409,
			body: { error: { code: "BILLING_CHANGE_STALE" } },
		});
		const envPreview = await port.prepare(contextFor, {
			...createInput,
			body: { url: "https://hooks.example.test/wrong-environment" },
		});
		expect(
			await port.apply(
				{ ...contextFor, environment: "sandbox" },
				envPreview,
				"mcp:webhook-wrong-environment",
			),
		).toMatchObject({
			status: 409,
			body: { error: { code: "BILLING_CHANGE_STALE" } },
		});
		expect(
			await context.sql`
				SELECT id FROM webhook_endpoints
				WHERE url IN ('https://hooks.example.test/foreign-project', 'https://hooks.example.test/wrong-environment')`,
		).toHaveLength(0);
		await expect(
			port.prepare({ ...contextFor, projectInstanceId: crypto.randomUUID() }, createInput),
		).rejects.toMatchObject({ code: "CONTEXT_UNAVAILABLE", status: 404 });

		const calls: string[] = [];
		const fake: WebhookEndpointServiceLike = {
			withStore() {
				calls.push("withStore");
				return fake;
			},
			async createEndpoint() {
				calls.push("create");
				throw new Error("injected fake must not run");
			},
			async listEndpoints() {
				calls.push("list");
				throw new Error("injected fake must not run");
			},
			async getEndpoint() {
				calls.push("get");
				throw new Error("injected fake must not run");
			},
			async updateEndpoint() {
				calls.push("update");
				throw new Error("injected fake must not run");
			},
			async deleteEndpoint() {
				calls.push("delete");
				throw new Error("injected fake must not run");
			},
			async rotateSecret() {
				calls.push("rotate");
				throw new Error("injected fake must not run");
			},
			async sendTestEvent() {
				calls.push("test");
				throw new Error("injected fake must not run");
			},
			async replay() {
				calls.push("replay");
				throw new Error("injected fake must not run");
			},
			async listDeliveries() {
				calls.push("deliveries");
				throw new Error("injected fake must not run");
			},
			async retryDelivery() {
				calls.push("retry");
				throw new Error("injected fake must not run");
			},
		};
		const injected = await changes({ webhooks: fake });
		await expect(injected.changes.prepare(contextFor, createInput)).rejects.toMatchObject({
			code: "BILLING_ADMIN_NOT_CONFIGURED",
			status: 503,
		});
		expect(calls).toEqual([]);
		expect(await context.sql`SELECT id FROM webhook_endpoints`).toHaveLength(0);
	});

	it("sanitizes persisted receipts and never returns a disclosure on an unexpected failed commit", async () => {
		const { changes: port } = await changes();
		const preview = await port.prepare(contextFor, {
			action: "webhooks.endpoints.create",
			parameters: [],
			body: { url: "https://hooks.example.test/receipt-safe" },
		});
		const applied = await port.apply(contextFor, preview, "mcp:webhook-receipt-safe");
		expect(applied.status).toBe(201);
		expect(applied.disclosure?.kind).toBe("webhookSecret");
		await context.sql`
			UPDATE billing_administration_receipts
			SET response = jsonb_set(response, '{disclosure}', '"stored-extra-secret"')
			WHERE operation_key = 'mcp:webhook-receipt-safe'`;
		const recovered = await port.recover(contextFor, "mcp:webhook-receipt-safe");
		expect(recovered).toEqual({ status: 201, body: applied.body });
		expect(recovered).not.toHaveProperty("disclosure");
		expect(JSON.stringify(recovered)).not.toContain("stored-extra-secret");
		const replayed = await port.apply(contextFor, preview, "mcp:webhook-receipt-safe");
		expect(replayed).toEqual({ status: 201, body: applied.body });
		expect(replayed).not.toHaveProperty("disclosure");
		expect(JSON.stringify(replayed)).not.toContain("stored-extra-secret");
		expect(JSON.stringify(replayed)).not.toContain(applied.disclosure?.value ?? "");

		const generated: string[] = [];
		const failedPort = (
			await changes({
				generateSecret: () => {
					const secret = `whsec_failed_${generated.length + 1}`;
					generated.push(secret);
					return secret;
				},
			})
		).changes;
		const failureKey = "mcp:webhook-failed-commit";
		const failurePreview = await failedPort.prepare(contextFor, {
			action: "webhooks.endpoints.create",
			parameters: [],
			body: { url: "https://hooks.example.test/failed-commit" },
		});
		const trigger = await installReceiptRetryTrigger(failureKey, "55000");
		try {
			await expect(failedPort.apply(contextFor, failurePreview, failureKey)).rejects.toBeDefined();
			expect(generated).toEqual(["whsec_failed_1"]);
			expect(
				await context.sql`SELECT id FROM webhook_endpoints WHERE url='https://hooks.example.test/failed-commit'`,
			).toHaveLength(0);
			expect(
				await context.sql`SELECT operation_key FROM billing_administration_receipts WHERE operation_key=${failureKey}`,
			).toHaveLength(0);
			expect(
				JSON.stringify(await context.sql`SELECT response FROM billing_administration_receipts`),
			).not.toContain("whsec_failed_");
		} finally {
			await trigger.drop();
		}
	});

	it("invalidates delivery retry when its endpoint snapshot changes", async () => {
		const { changes: port } = await changes();
		const endpointId = await seedEndpoint();
		const testPreview = await port.prepare(contextFor, {
			action: "webhooks.endpoints.test",
			parameters: [endpointId],
			body: {},
		});
		const tested = await port.apply(contextFor, testPreview, "mcp:webhook-retry-endpoint-test");
		const testData = (tested.body as { data: { deliveryId: string } }).data;
		const deliveryId = testData.deliveryId;
		await context.sql`
			UPDATE webhook_deliveries SET status='failed', attempts=2 WHERE id=${deliveryId}`;
		const retryPreview = await port.prepare(contextFor, {
			action: "webhooks.deliveries.retry",
			parameters: [deliveryId],
			body: {},
		});
		expect(retryPreview.before).toMatchObject({
			success: true,
			data: {
				endpoint: { id: endpointId, enabled: true, secretGeneration: 1 },
			},
		});
		await context.repository.webhookEndpoints.updateEndpoint(acme.projectInstanceId, endpointId, {
			enabled: false,
		});
		const stale = await port.apply(contextFor, retryPreview, "mcp:webhook-retry-endpoint-stale");
		expect(stale).toMatchObject({
			status: 409,
			body: { error: { code: "BILLING_CHANGE_STALE" } },
		});
		expect(
			await context.sql<Array<{ status: string }>>`
				SELECT status FROM webhook_deliveries WHERE id=${deliveryId}`,
		).toEqual([{ status: "failed" }]);
		await expect(
			port.prepare(foreignContext, {
				action: "webhooks.deliveries.retry",
				parameters: [deliveryId],
				body: {},
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_DELIVERY_NOT_FOUND", status: 404 });
	});

	it("fingerprints secret rotation metadata without exposing secret values", async () => {
		const { changes: port } = await changes();
		const endpointId = await seedEndpoint();
		const first = await port.prepare(contextFor, {
			action: "webhooks.endpoints.rotate-secret",
			parameters: [endpointId],
			body: { overlapHours: 12 },
		});
		const concurrent = await port.prepare(contextFor, {
			action: "webhooks.endpoints.rotate-secret",
			parameters: [endpointId],
			body: { overlapHours: 24 },
		});
		expect(JSON.stringify(first)).not.toContain("whsec_seeded");
		const applied = await port.apply(contextFor, concurrent, "mcp:webhook-rotate-concurrent");
		expect(applied.status).toBe(200);
		expect(applied.disclosure?.kind).toBe("webhookSecret");
		const stale = await port.apply(contextFor, first, "mcp:webhook-rotate-stale");
		expect(stale).toMatchObject({
			status: 409,
			body: { error: { code: "BILLING_CHANGE_STALE" } },
		});
		expect(
			await context.sql<Array<{ secret_generation: number }>>`
				SELECT secret_generation FROM webhook_endpoints WHERE id=${endpointId}`,
		).toEqual([{ secret_generation: 2 }]);
	});
});
