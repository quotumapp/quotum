import { describe, expect, it } from "bun:test";
import { BillingError } from "../../src/billing/errors";
import {
	billingChangeActions,
	billingChangeDescriptors,
	prepareBillingChangeSchema,
	webhookChangeActions,
} from "../../src/composition/billing-change-actions";
import { createBillingChangesPort } from "../../src/composition/billing-changes";
import { BillingRepository } from "../../src/db/repository";
import type { QueryExecutor, TransactionalQueryExecutor } from "../../src/db/repository/types";
import type { WebhookDeliveryRecord, WebhookEndpointRecord } from "../../src/events/endpoints";
import type { BillingChangeContext } from "../../src/platform/application/billing-changes";
import {
	type MerchantBillingCommand,
	type MerchantBillingPort,
	merchantBillingOperations,
} from "../../src/platform/application/billing-port";
import { mcpPermissionsForRole } from "../../src/platform/mcp/permissions";
import { capabilitiesFor } from "../../src/platform/security";
import { renderDrizzleSql } from "../helpers/drizzle-sql";
import { driverError } from "../helpers/postgres-errors";

const context: BillingChangeContext = {
	projectInstanceId: "00000000-0000-4000-8000-000000000001",
	actor: "reviewer",
	environment: "production",
};
const endpointId = "11111111-1111-4111-8111-111111111111";
const deliveryId = "22222222-2222-4222-8222-222222222222";

function webhookDescriptor(action: string) {
	const descriptor = webhookChangeActions.find((candidate) => candidate.action === action);
	if (!descriptor) throw new Error(`Missing webhook descriptor ${action}`);
	return descriptor;
}

function endpoint(overrides: Partial<WebhookEndpointRecord> = {}): WebhookEndpointRecord {
	return {
		id: endpointId,
		url: "https://hooks.example.test/events",
		description: "Events",
		eventTypes: ["invoice.paid"],
		enabled: true,
		disabledReason: null,
		secretGeneration: 1,
		previousSecretExpiresAt: null,
		failingSince: null,
		createdBy: "merchant:reviewer",
		createdAt: "2026-12-23T00:00:00.000Z",
		updatedAt: "2026-12-23T00:00:00.000Z",
		...overrides,
	};
}

function delivery(overrides: Partial<WebhookDeliveryRecord> = {}): WebhookDeliveryRecord {
	return {
		id: deliveryId,
		endpointId,
		eventId: "33333333-3333-4333-8333-333333333333",
		eventType: "invoice.paid",
		billingAccountId: null,
		status: "failed",
		attempts: 2,
		nextAttemptAt: null,
		lastError: "synthetic delivery response secret",
		lastStatusCode: 500,
		lastAttemptAt: "2026-12-23T00:00:00.000Z",
		deliveredAt: null,
		occurredAt: "2026-12-23T00:00:00.000Z",
		createdAt: "2026-12-23T00:00:00.000Z",
		...overrides,
	};
}

function fakeChanges(
	options: {
		endpoints?: WebhookEndpointRecord[];
		deliveries?: WebhookDeliveryRecord[];
		serviceFailure?: boolean;
		mutateError?: string;
		administrationTarget?: (action: string, parameters: string[]) => Promise<unknown>;
	} = {},
) {
	let endpoints = [...(options.endpoints ?? [])];
	let deliveries = [...(options.deliveries ?? [])];
	const mutations: MerchantBillingCommand[] = [];
	const reads: MerchantBillingCommand[] = [];
	const receipts = new Map<string, { hash: string; result: { status: number; body: unknown } }>();
	const idempotency = new Map<string, { status: number; body: unknown }>();
	let counter = 0;
	let secretCounter = 0;
	let queued = 0;
	const nextSecret = () => `whsec_synthetic_${++secretCounter}`;
	const portState = { options };
	const port = {
		dispatch: async (command: MerchantBillingCommand) => {
			if (command.idempotencyKey?.startsWith("mcp-preview:")) reads.push(command);
			const isRead =
				command.operation === "webhooks.endpoints" ||
				command.operation === "webhooks.endpoints.detail" ||
				command.operation === "webhooks.deliveries";
			if (!isRead && command.operation.startsWith("webhooks.")) {
				if (portState.options.serviceFailure)
					return {
						status: 400,
						body: {
							success: false,
							error: {
								code: "INVALID_REQUEST",
								message: "failure https://user:pass@hooks.example.test/secret",
								details: { secret: "raw-delivery-response" },
							},
						},
					};
				mutations.push(command);
			}
			const [first = ""] = command.parameters;
			switch (command.operation) {
				case "webhooks.endpoints":
					return { status: 200, body: { success: true, data: endpoints } };
				case "webhooks.endpoints.detail": {
					const found = endpoints.find((item) => item.id === first);
					return found
						? { status: 200, body: { success: true, data: found } }
						: {
								status: 404,
								body: {
									success: false,
									error: { code: "WEBHOOK_ENDPOINT_NOT_FOUND", message: "missing" },
								},
							};
				}
				case "webhooks.endpoints.create": {
					const key = command.idempotencyKey ?? "";
					const repeated = idempotency.get(key);
					if (repeated) return repeated;
					const body = command.body as {
						url: string;
						description?: string | null;
						eventTypes: string[];
						enabled: boolean;
					};
					const created = endpoint({
						id: `44444444-4444-4444-8444-${String(++counter).padStart(12, "0")}`,
						url: body.url,
						description: body.description ?? null,
						eventTypes: body.eventTypes,
						enabled: body.enabled,
						createdBy: command.actor,
					});
					endpoints = [...endpoints, created];
					const secret = nextSecret();
					const result = {
						status: 201,
						body: {
							success: true,
							data: { duplicate: false, endpoint: created, secret, secretDisclosed: true },
						},
					};
					idempotency.set(key, result);
					return result;
				}
				case "webhooks.endpoints.update": {
					const body = command.body as Partial<
						Pick<WebhookEndpointRecord, "url" | "description" | "enabled" | "eventTypes">
					>;
					const found = endpoints.find((item) => item.id === first);
					if (!found)
						return {
							status: 404,
							body: {
								success: false,
								error: { code: "WEBHOOK_ENDPOINT_NOT_FOUND", message: "missing" },
							},
						};
					const updated = { ...found, ...body, updatedAt: "2026-12-23T00:01:00.000Z" };
					endpoints = endpoints.map((item) => (item.id === first ? updated : item));
					return { status: 200, body: { success: true, data: updated } };
				}
				case "webhooks.endpoints.delete": {
					const found = endpoints.some((item) => item.id === first);
					if (!found)
						return {
							status: 404,
							body: {
								success: false,
								error: { code: "WEBHOOK_ENDPOINT_NOT_FOUND", message: "missing" },
							},
						};
					endpoints = endpoints.filter((item) => item.id !== first);
					return { status: 200, body: { success: true, data: { id: first, deleted: true } } };
				}
				case "webhooks.endpoints.rotate-secret": {
					const key = command.idempotencyKey ?? "";
					const repeated = idempotency.get(key);
					if (repeated) return repeated;
					const found = endpoints.find((item) => item.id === first);
					if (!found)
						return {
							status: 404,
							body: {
								success: false,
								error: { code: "WEBHOOK_ENDPOINT_NOT_FOUND", message: "missing" },
							},
						};
					const updated = {
						...found,
						secretGeneration: found.secretGeneration + 1,
						updatedAt: "2026-12-23T00:01:00.000Z",
					};
					endpoints = endpoints.map((item) => (item.id === first ? updated : item));
					const secret = nextSecret();
					const result = {
						status: 200,
						body: {
							success: true,
							data: { duplicate: false, endpoint: updated, secret, secretDisclosed: true },
						},
					};
					idempotency.set(key, result);
					return result;
				}
				case "webhooks.endpoints.test": {
					const found = endpoints.find((item) => item.id === first);
					if (!found)
						return {
							status: 404,
							body: {
								success: false,
								error: { code: "WEBHOOK_ENDPOINT_NOT_FOUND", message: "missing" },
							},
						};
					if (!found.enabled)
						return {
							status: 409,
							body: {
								success: false,
								error: { code: "WEBHOOK_ENDPOINT_DISABLED", message: "disabled" },
							},
						};
					return {
						status: 202,
						body: {
							success: true,
							data: {
								eventId: "33333333-3333-4333-8333-333333333333",
								deliveryId,
							},
						},
					};
				}
				case "webhooks.endpoints.replay": {
					const found = endpoints.find((item) => item.id === first);
					if (!found)
						return {
							status: 404,
							body: {
								success: false,
								error: { code: "WEBHOOK_ENDPOINT_NOT_FOUND", message: "missing" },
							},
						};
					queued += 2;
					return { status: 202, body: { success: true, data: { queued } } };
				}
				case "webhooks.deliveries":
					return {
						status: 200,
						body: {
							success: true,
							data: deliveries,
							pagination: { nextCursor: null },
						},
					};
				case "webhooks.deliveries.retry": {
					const found = deliveries.find((item) => item.id === first);
					if (!found)
						return {
							status: 404,
							body: {
								success: false,
								error: { code: "WEBHOOK_DELIVERY_NOT_FOUND", message: "missing" },
							},
						};
					if (found.status !== "failed")
						return {
							status: 409,
							body: {
								success: false,
								error: { code: "WEBHOOK_DELIVERY_NOT_FAILED", message: "not failed" },
							},
						};
					deliveries = deliveries.map((item) =>
						item.id === first ? { ...item, status: "pending", attempts: 0, lastError: null } : item,
					);
					return {
						status: 200,
						body: { success: true, data: { deliveryId: first, status: "pending" } },
					};
				}
				default:
					throw new Error(`Unexpected operation ${command.operation}`);
			}
		},
	} as unknown as MerchantBillingPort;
	const repository = {
		administrationTarget: async (projectId: string, action: string, parameters: string[]) => {
			if (options.administrationTarget !== undefined)
				return await options.administrationTarget(action, parameters);
			if (action !== "webhooks.deliveries.retry") return null;
			if (projectId !== context.projectInstanceId) return [];
			const found = deliveries.find((item) => item.id === parameters[0]);
			if (!found) return [];
			const { lastError: _ignored, ...safe } = found;
			return [safe];
		},
		previewAdministration: async (work: (repository: BillingRepository) => Promise<unknown>) =>
			work(repository),
		withAdministrationReceipt: async (
			_project: string,
			key: string,
			hash: string,
			work: (repository: BillingRepository) => Promise<unknown>,
			options?: { transient?: boolean },
		) => {
			const stored = receipts.get(key);
			if (stored) {
				if (stored.hash !== hash)
					throw new BillingError("Operation input changed", "IDEMPOTENCY_CONFLICT", 409);
				return options?.transient === true
					? { response: { status: stored.result.status, body: stored.result.body } }
					: { status: stored.result.status, body: stored.result.body };
			}
			const value = await work(repository);
			if (options?.transient === true) {
				const attempt = value as {
					response: { status: number; body: unknown };
					transient?: unknown;
				};
				const response = { status: attempt.response.status, body: attempt.response.body };
				if (response.status < 400)
					receipts.set(key, { hash, result: JSON.parse(JSON.stringify(response)) });
				return attempt.transient === undefined
					? { response }
					: { response, transient: attempt.transient };
			}
			const result = value as { status: number; body: unknown };
			const response = { status: result.status, body: result.body };
			if (response.status < 400)
				receipts.set(key, { hash, result: JSON.parse(JSON.stringify(response)) });
			return response;
		},
		administrationReceipt: async (_project: string, key: string) =>
			receipts.get(key)?.result ?? null,
	} as unknown as BillingRepository;
	const changes = createBillingChangesPort(repository, () => port);
	return {
		changes,
		endpoints: () => endpoints,
		deliveries: () => deliveries,
		setEndpoints: (next: WebhookEndpointRecord[]) => {
			endpoints = next;
		},
		setDeliveries: (next: WebhookDeliveryRecord[]) => {
			deliveries = next;
		},
		mutations,
		reads,
		receipts,
		options,
	};
}

describe("webhook proposal descriptors and schemas", () => {
	it("keeps billingChangeActions pure and adds seven strongly typed webhook actions", () => {
		expect(billingChangeActions.some((action) => action.action.startsWith("webhooks."))).toBe(
			false,
		);
		expect(webhookChangeActions.map((action) => action.action)).toEqual([
			"webhooks.endpoints.create",
			"webhooks.endpoints.update",
			"webhooks.endpoints.delete",
			"webhooks.endpoints.rotate-secret",
			"webhooks.endpoints.test",
			"webhooks.endpoints.replay",
			"webhooks.deliveries.retry",
		]);
		for (const action of webhookChangeActions) {
			expect(action).toMatchObject({
				capability: "sandbox.configure",
				stepUpAction: "webhooks.manage",
				alwaysSensitive: false,
				scope: "quotum.management",
				permission: { sandbox: "webhooks.sandbox", production: "webhooks.production" },
			});
		}
		expect(billingChangeDescriptors).toEqual([...billingChangeActions, ...webhookChangeActions]);
		const routed = new Set(
			merchantBillingOperations
				.filter(([method]) => method === "POST" || method === "PATCH" || method === "DELETE")
				.map(([, , operation]) => operation),
		);
		for (const action of webhookChangeActions) expect(routed.has(action.action)).toBe(true);
		const { changes } = fakeChanges();
		expect(changes.actions.filter((action) => action.action.startsWith("webhooks."))).toHaveLength(
			7,
		);
		for (const action of changes.actions.filter((entry) => entry.action.startsWith("webhooks."))) {
			expect(action).toMatchObject({
				capability: "sandbox.configure",
				stepUpAction: "webhooks.manage",
				scope: "quotum.management",
				alwaysSensitive: false,
			});
		}
	});

	it("caps webhook permissions at the role capability", () => {
		expect(capabilitiesFor("Owner")).toEqual(
			expect.arrayContaining(["sandbox.configure", "production.connections.manage"]),
		);
		expect(capabilitiesFor("Admin")).toEqual(
			expect.arrayContaining(["sandbox.configure", "production.connections.manage"]),
		);
		expect(capabilitiesFor("Developer")).toContain("sandbox.configure");
		expect(capabilitiesFor("Developer")).not.toContain("production.connections.manage");
		for (const role of ["Operator", "Viewer"] as const) {
			expect(capabilitiesFor(role)).not.toContain("sandbox.configure");
			expect(capabilitiesFor(role)).not.toContain("production.connections.manage");
		}
		expect(mcpPermissionsForRole("Owner")).toEqual(
			expect.arrayContaining(["webhooks.sandbox", "webhooks.production"]),
		);
		expect(mcpPermissionsForRole("Admin")).toEqual(
			expect.arrayContaining(["webhooks.sandbox", "webhooks.production"]),
		);
		expect(mcpPermissionsForRole("Developer")).toContain("webhooks.sandbox");
		expect(mcpPermissionsForRole("Developer")).not.toContain("webhooks.production");
		for (const role of ["Operator", "Viewer"] as const)
			expect(mcpPermissionsForRole(role)).not.toContain("webhooks.sandbox");
	});

	it("reuses webhook schemas while keeping the legacy prepare schema billing-only", () => {
		const validCreate = {
			url: "https://hooks.example.test/events",
			eventTypes: ["invoice.paid"],
		};
		for (const descriptor of webhookChangeActions) {
			expect(
				prepareBillingChangeSchema.safeParse({
					requestKey: "webhook-schema",
					reason: "No webhook proposals on legacy schema",
					change: { action: descriptor.action, parameters: [], body: {} },
				}).success,
			).toBe(false);
		}
		const create = webhookDescriptor("webhooks.endpoints.create");
		expect(create.parameters.safeParse([]).success).toBe(true);
		expect(create.parameters.safeParse(["unexpected"]).success).toBe(false);
		expect(create.body.safeParse(validCreate).success).toBe(true);
		expect(create.body.safeParse({ ...validCreate, enabled: false }).success).toBe(true);
		expect(create.body.safeParse({ ...validCreate, secret: "x" }).success).toBe(false);
		for (const url of [
			"http://hooks.example.test/events",
			"https://user:pass@hooks.example.test/events",
			"https://hooks.example.test/events#fragment",
			"https://hooks.example.test/events?token=synthetic",
			"https://hooks.example.test/events?api_key=synthetic",
			"https://hooks.example.test/events?X-Amz-Signature=synthetic",
			"https://hooks.example.test/events?foo=AbCdEf1234567890XYZ",
			"https://hooks.example.test/events?env=prod",
			"https://hooks.example.test/events?%74oken=synthetic",
			"https://hooks.example.test/events?TOKEN=synthetic",
			"https://hooks.example.test/services/AbCdEf1234567890XYZ",
			"https://hooks.example.test/hooks/token/deliver",
			"https://hooks.example.test/hooks/abc123",
			"https://hooks.example.test/hooks/AbC123",
			"https://hooks.example.test/hooks/AbCdEf",
			"https://hooks.example.test/hooks/deadbeef",
		])
			expect(create.body.safeParse({ url }).success, url).toBe(false);

		const update = webhookDescriptor("webhooks.endpoints.update");
		expect(update.parameters.safeParse([endpointId]).success).toBe(true);
		expect(update.parameters.safeParse(["not-a-uuid"]).success).toBe(false);
		expect(update.body.safeParse({}).success).toBe(false);
		expect(update.body.safeParse({ description: null, enabled: false }).success).toBe(true);
		expect(
			update.body.safeParse({ url: "https://hooks.example.test/events?token=x" }).success,
		).toBe(false);
		expect(update.body.safeParse({ extra: true }).success).toBe(false);

		const rotate = webhookDescriptor("webhooks.endpoints.rotate-secret");
		expect(rotate.body.safeParse({}).success).toBe(true);
		expect(rotate.body.safeParse({ overlapHours: 1 }).success).toBe(true);
		for (const overlapHours of [-1, 169, 1.5, "24"])
			expect(rotate.body.safeParse({ overlapHours }).success).toBe(false);

		const replay = webhookDescriptor("webhooks.endpoints.replay");
		const window = { from: "2026-12-23T00:00:00.000Z", to: "2026-12-23T01:00:00.000Z" };
		expect(replay.body.safeParse(window).success).toBe(true);
		expect(replay.body.safeParse({ ...window, eventTypes: ["invoice.paid"] }).success).toBe(true);
		expect(replay.body.safeParse({ ...window, from: window.to }).success).toBe(false);
		expect(replay.body.safeParse({ ...window, eventTypes: ["unknown.event"] }).success).toBe(false);
		for (const action of ["delete", "test"] as const) {
			const descriptor = webhookDescriptor(`webhooks.endpoints.${action}`);
			expect(descriptor.body.safeParse({}).success).toBe(true);
			expect(descriptor.body.safeParse({ extra: true }).success).toBe(false);
			expect(descriptor.parameters.safeParse([endpointId]).success).toBe(true);
		}
		const retry = webhookDescriptor("webhooks.deliveries.retry");
		expect(retry.body.safeParse({}).success).toBe(true);
		expect(retry.parameters.safeParse([deliveryId]).success).toBe(true);
		expect(retry.parameters.safeParse(["bad"]).success).toBe(false);
	});
});

describe("webhook proposal previews and redaction", () => {
	it("previews without mutation, masks secret URLs and detects masked URL changes", async () => {
		const secretUrl =
			"https://hooks.example.test/services/AbCdEf1234567890XYZ?token=synthetic-secret";
		const state = fakeChanges({ endpoints: [endpoint({ url: secretUrl })] });
		const preview = await state.changes.prepare(context, {
			action: "webhooks.endpoints.update",
			parameters: [endpointId],
			body: { description: "Updated" },
		});
		expect(state.mutations).toEqual([]);
		expect(state.receipts.size).toBe(0);
		expect(JSON.stringify(preview)).not.toContain("synthetic-secret");
		expect(JSON.stringify(preview)).not.toContain("AbCdEf1234567890XYZ");
		expect(preview.before).toEqual({
			success: true,
			data: expect.objectContaining({
				id: endpointId,
				url: "https://hooks.example.test",
			}),
		});
		expect(preview.after).toEqual({ description: "Updated" });

		const clean = fakeChanges({ endpoints: [endpoint()] });
		const cleanPreview = await clean.changes.prepare(context, {
			action: "webhooks.endpoints.update",
			parameters: [endpointId],
			body: { url: "https://hooks.example.test/new-events" },
		});
		expect(cleanPreview.before).toMatchObject({
			success: true,
			data: { url: "https://hooks.example.test/events" },
		});
		expect(cleanPreview.after).toEqual({ url: "https://hooks.example.test/new-events" });

		const secretUrlChanged = fakeChanges({
			endpoints: [endpoint({ url: "https://hooks.example.test/services/FirstSecret12345" })],
		});
		const stalePreview = await secretUrlChanged.changes.prepare(context, {
			action: "webhooks.endpoints.update",
			parameters: [endpointId],
			body: { description: "Retry" },
		});
		expect(JSON.stringify(stalePreview)).not.toContain("FirstSecret12345");
		secretUrlChanged.setEndpoints([
			endpoint({ url: "https://hooks.example.test/services/SecondSecret67890" }),
		]);
		const staleResult = await secretUrlChanged.changes.apply(
			context,
			stalePreview,
			"mcp:stale-secret-url",
		);
		expect(staleResult).toEqual({
			status: 409,
			body: {
				success: false,
				error: {
					code: "BILLING_CHANGE_STALE",
					message: "The reviewed state changed. Prepare a new proposal.",
				},
			},
		});
		expect(secretUrlChanged.mutations).toEqual([]);
	});

	it("rejects secret proposal URLs and invalid targets in previews", async () => {
		const state = fakeChanges({
			endpoints: [
				endpoint(),
				endpoint({ id: "55555555-5555-4555-8555-555555555555", enabled: false }),
			],
			deliveries: [
				delivery({ status: "succeeded" }),
				delivery({ lastError: "raw-delivery-secret" }),
			],
		});
		for (const url of [
			"http://hooks.example.test/events",
			"https://user:pass@hooks.example.test/events",
			"https://hooks.example.test/events?token=synthetic",
			"https://hooks.example.test/services/AbCdEf1234567890XYZ",
		]) {
			await expect(
				state.changes.prepare(context, {
					action: "webhooks.endpoints.create",
					parameters: [],
					body: { url },
				}),
			).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
		}
		await expect(
			state.changes.prepare(context, {
				action: "webhooks.endpoints.create",
				parameters: [],
				body: { url: "https://hooks.example.test/events?token=secret" },
			}),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
		await expect(
			state.changes.prepare(context, {
				action: "webhooks.endpoints.test",
				parameters: ["55555555-5555-4555-8555-555555555555"],
				body: {},
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_ENDPOINT_DISABLED", status: 409 });
		await expect(
			state.changes.prepare(context, {
				action: "webhooks.endpoints.update",
				parameters: ["66666666-6666-4666-8666-666666666666"],
				body: { enabled: false },
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_ENDPOINT_NOT_FOUND", status: 404 });
		await expect(
			state.changes.prepare(context, {
				action: "webhooks.deliveries.retry",
				parameters: [deliveryId],
				body: {},
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_DELIVERY_NOT_FAILED", status: 409 });

		const failed = fakeChanges({ deliveries: [delivery({ lastError: "raw-delivery-secret" })] });
		const retryPreview = await failed.changes.prepare(context, {
			action: "webhooks.deliveries.retry",
			parameters: [deliveryId],
			body: {},
		});
		expect(JSON.stringify(retryPreview)).not.toContain("raw-delivery-secret");
		expect(retryPreview.before).toMatchObject({
			success: true,
			data: { id: deliveryId, endpointId, status: "failed" },
		});
		expect(failed.mutations).toEqual([]);

		const missingTarget = fakeChanges({
			administrationTarget: async () => null,
			deliveries: [delivery()],
		});
		await expect(
			missingTarget.changes.prepare(context, {
				action: "webhooks.deliveries.retry",
				parameters: [deliveryId],
				body: {},
			}),
		).rejects.toMatchObject({ code: "BILLING_CHANGE_PREVIEW_FAILED", status: 502 });
		const foreignTarget = fakeChanges({
			administrationTarget: async () => [
				{ ...delivery(), projectId: "99999999-9999-4999-8999-999999999999" },
			],
		});
		await expect(
			foreignTarget.changes.prepare(context, {
				action: "webhooks.deliveries.retry",
				parameters: [deliveryId],
				body: {},
			}),
		).rejects.toMatchObject({ code: "BILLING_CHANGE_PREVIEW_FAILED", status: 502 });
		const missingDelivery = fakeChanges({
			administrationTarget: async () => [],
			deliveries: [delivery()],
		});
		await expect(
			missingDelivery.changes.prepare(context, {
				action: "webhooks.deliveries.retry",
				parameters: [deliveryId],
				body: {},
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_DELIVERY_NOT_FOUND", status: 404 });

		const full = fakeChanges({
			endpoints: Array.from({ length: 20 }, (_, index) =>
				endpoint({ id: `full-${index}`, url: `https://hooks.example.test/${index}` }),
			),
		});
		await expect(
			full.changes.prepare(context, {
				action: "webhooks.endpoints.create",
				parameters: [],
				body: { url: "https://hooks.example.test/new" },
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_ENDPOINT_LIMIT_REACHED", status: 409 });
	});

	it("redacts token-like URLs in labels and previews, and rejects query strings on proposals", async () => {
		const state = fakeChanges({
			endpoints: [
				endpoint({
					description: "Callback https://user:pass@hooks.example.test/path?token=label-secret",
				}),
			],
		});
		const preview = await state.changes.prepare(context, {
			action: "webhooks.endpoints.update",
			parameters: [endpointId],
			body: { enabled: false },
		});
		const serialized = JSON.stringify(preview);
		expect(serialized).not.toContain("label-secret");
		expect(serialized).not.toContain("user:pass");
		expect(preview.before).toMatchObject({
			success: true,
			data: { description: "Callback https://hooks.example.test" },
		});
		await expect(
			state.changes.prepare(context, {
				action: "webhooks.endpoints.update",
				parameters: [endpointId],
				body: { url: "https://hooks.example.test/callback?env=prod" },
			}),
		).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
		const created = await fakeChanges().changes.prepare(context, {
			action: "webhooks.endpoints.create",
			parameters: [],
			body: {
				url: "https://hooks.example.test/events",
				description: "See https://hooks.example.test/callback?token=label-secret",
			},
		});
		expect(JSON.stringify(created)).not.toContain("label-secret");
		expect(created.input).toMatchObject({
			body: { description: "See https://hooks.example.test" },
		});
	});

	it("detects stale endpoint and delivery state without mutating on preview", async () => {
		const endpointState = fakeChanges({ endpoints: [endpoint()] });
		const deletePreview = await endpointState.changes.prepare(context, {
			action: "webhooks.endpoints.delete",
			parameters: [endpointId],
			body: {},
		});
		expect(endpointState.mutations).toEqual([]);
		endpointState.setEndpoints([endpoint({ description: "Changed" })]);
		const staleDelete = await endpointState.changes.apply(
			context,
			deletePreview,
			"mcp:stale-delete",
		);
		expect(staleDelete.status).toBe(409);
		expect(staleDelete.body).toMatchObject({ error: { code: "BILLING_CHANGE_STALE" } });
		expect(endpointState.mutations).toEqual([]);
		expect(endpointState.receipts.size).toBe(0);

		const deliveryState = fakeChanges({ deliveries: [delivery()] });
		const retryPreview = await deliveryState.changes.prepare(context, {
			action: "webhooks.deliveries.retry",
			parameters: [deliveryId],
			body: {},
		});
		expect(deliveryState.mutations).toEqual([]);
		deliveryState.setDeliveries([delivery({ status: "succeeded" })]);
		const staleRetry = await deliveryState.changes.apply(context, retryPreview, "mcp:stale-retry");
		expect(staleRetry.status).toBe(409);
		expect(staleRetry.body).toMatchObject({ error: { code: "BILLING_CHANGE_STALE" } });
		expect(deliveryState.mutations).toEqual([]);
		expect(deliveryState.deliveries()[0]?.status).toBe("succeeded");

		await expect(
			endpointState.changes.prepare(context, {
				action: "webhooks.endpoints.delete",
				parameters: ["77777777-7777-4777-8777-777777777777"],
				body: {},
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_ENDPOINT_NOT_FOUND", status: 404 });
		await expect(
			deliveryState.changes.prepare(context, {
				action: "webhooks.deliveries.retry",
				parameters: ["88888888-8888-4888-8888-888888888888"],
				body: {},
			}),
		).rejects.toMatchObject({ code: "WEBHOOK_DELIVERY_NOT_FOUND", status: 404 });
	});

	it("does not return failure details or secrets from apply errors", async () => {
		const state = fakeChanges({ endpoints: [endpoint()] });
		const preview = await state.changes.prepare(context, {
			action: "webhooks.endpoints.update",
			parameters: [endpointId],
			body: { description: "Changed" },
		});
		state.options.serviceFailure = true;
		const result = await state.changes.apply(context, preview, "mcp:failure");
		expect(result.status).toBe(400);
		const serialized = JSON.stringify(result);
		expect(serialized).not.toContain("user:pass");
		expect(serialized).not.toContain("raw-delivery-response");
		expect(serialized).not.toContain("secret");
	});
});

describe("webhook proposal apply, receipts and one-time disclosure", () => {
	it("creates an endpoint once, discloses the secret once and stores a withheld receipt", async () => {
		const state = fakeChanges();
		const input = {
			action: "webhooks.endpoints.create",
			parameters: [],
			body: { url: "https://hooks.example.test/events", eventTypes: ["invoice.paid"] },
		};
		const preview = await state.changes.prepare(context, input);
		expect(state.mutations).toEqual([]);
		expect(state.changes.canExecuteDirectly?.(preview)).toBe(false);
		const applied = await state.changes.apply(context, preview, "mcp:create-1");
		expect(applied.status).toBe(201);
		expect(applied.disclosure).toEqual({ kind: "webhookSecret", value: "whsec_synthetic_1" });
		expect(applied.body).toMatchObject({
			success: true,
			data: {
				duplicate: false,
				endpoint: { url: "https://hooks.example.test/events" },
				secret: null,
				secretDisclosed: false,
			},
		});
		expect(JSON.stringify(applied.body)).not.toContain("whsec_synthetic_1");
		expect(state.mutations.map((command) => command.operation)).toEqual([
			"webhooks.endpoints.create",
		]);
		expect(state.mutations[0]).toMatchObject({
			parameters: [],
			idempotencyKey: "mcp:create-1",
			body: { url: "https://hooks.example.test/events", eventTypes: ["invoice.paid"] },
		});
		const receipt = state.receipts.get("mcp:create-1");
		expect(receipt?.result).toEqual({ status: 201, body: applied.body });
		expect(JSON.stringify(receipt)).not.toContain("whsec_synthetic_1");
		expect(JSON.stringify(receipt)).not.toContain("disclosure");

		const repeated = await state.changes.apply(context, preview, "mcp:create-1");
		expect(repeated).toEqual({ status: 201, body: applied.body });
		expect(repeated.disclosure).toBeUndefined();
		expect(await state.changes.recover(context, "mcp:create-1")).toEqual({
			status: 201,
			body: applied.body,
		});
		expect(state.mutations).toHaveLength(1);
		expect(state.endpoints()).toHaveLength(1);
	});

	it("rotates a secret once with the same one-time disclosure and never leaks it in recovery", async () => {
		const state = fakeChanges({
			endpoints: [endpoint({ url: "https://hooks.example.test/hook?token=existing" })],
		});
		const input = {
			action: "webhooks.endpoints.rotate-secret",
			parameters: [endpointId],
			body: { overlapHours: 12 },
		};
		const preview = await state.changes.prepare(context, input);
		expect(JSON.stringify(preview)).not.toContain("existing");
		expect(state.mutations).toEqual([]);
		const applied = await state.changes.apply(context, preview, "mcp:rotate-1");
		expect(applied.status).toBe(200);
		expect(applied.disclosure).toEqual({ kind: "webhookSecret", value: "whsec_synthetic_1" });
		expect(JSON.stringify(applied.body)).not.toContain("whsec_synthetic_1");
		expect(JSON.stringify(applied.body)).not.toContain("existing");
		expect(applied.body).toMatchObject({
			data: {
				endpoint: { url: "https://hooks.example.test" },
				secret: null,
				secretDisclosed: false,
			},
		});
		expect(state.mutations[0]).toMatchObject({
			operation: "webhooks.endpoints.rotate-secret",
			parameters: [endpointId],
			body: { overlapHours: 12 },
		});
		const receipt = state.receipts.get("mcp:rotate-1");
		expect(JSON.stringify(receipt)).not.toContain("whsec_synthetic_1");
		expect(await state.changes.recover(context, "mcp:rotate-1")).toEqual({
			status: 200,
			body: applied.body,
		});
		expect(
			(await state.changes.apply(context, preview, "mcp:rotate-1")).disclosure,
		).toBeUndefined();
		expect(state.mutations).toHaveLength(1);
	});

	it("applies update, delete, test, replay and retry with exact merchant operations", async () => {
		const state = fakeChanges({
			endpoints: [endpoint()],
			deliveries: [delivery()],
		});
		const updatePreview = await state.changes.prepare(context, {
			action: "webhooks.endpoints.update",
			parameters: [endpointId],
			body: { enabled: false, eventTypes: ["invoice.paid"] },
		});
		expect(state.mutations).toEqual([]);
		const updated = await state.changes.apply(context, updatePreview, "mcp:update-1");
		expect(updated).toEqual({
			status: 200,
			body: {
				success: true,
				data: expect.objectContaining({ id: endpointId, enabled: false }),
			},
		});
		expect(state.mutations.at(-1)).toMatchObject({
			operation: "webhooks.endpoints.update",
			parameters: [endpointId],
			body: { enabled: false, eventTypes: ["invoice.paid"] },
			idempotencyKey: "mcp:update-1",
		});

		const testState = fakeChanges({ endpoints: [endpoint()] });
		const testPreview = await testState.changes.prepare(context, {
			action: "webhooks.endpoints.test",
			parameters: [endpointId],
			body: {},
		});
		expect(testPreview.after).toEqual({});
		expect(testState.mutations).toEqual([]);
		const tested = await testState.changes.apply(context, testPreview, "mcp:test-1");
		expect(tested).toEqual({
			status: 202,
			body: {
				success: true,
				data: {
					eventId: "33333333-3333-4333-8333-333333333333",
					deliveryId,
				},
			},
		});
		expect(testState.mutations.map((command) => command.operation)).toEqual([
			"webhooks.endpoints.test",
		]);

		const replayWindow = {
			from: "2026-12-23T00:00:00.000Z",
			to: "2026-12-23T01:00:00.000Z",
		};
		const replayPreview = await state.changes.prepare(context, {
			action: "webhooks.endpoints.replay",
			parameters: [endpointId],
			body: replayWindow,
		});
		expect(state.mutations).toHaveLength(1);
		const replayed = await state.changes.apply(context, replayPreview, "mcp:replay-1");
		expect(replayed).toEqual({ status: 202, body: { success: true, data: { queued: 2 } } });
		expect(state.mutations.at(-1)).toMatchObject({
			operation: "webhooks.endpoints.replay",
			parameters: [endpointId],
			body: { ...replayWindow, eventTypes: [] },
		});

		const retryPreview = await state.changes.prepare(context, {
			action: "webhooks.deliveries.retry",
			parameters: [deliveryId],
			body: {},
		});
		expect(state.deliveries()[0]?.status).toBe("failed");
		const retried = await state.changes.apply(context, retryPreview, "mcp:retry-1");
		expect(retried).toEqual({
			status: 200,
			body: { success: true, data: { deliveryId, status: "pending" } },
		});
		expect(state.mutations.at(-1)).toMatchObject({
			operation: "webhooks.deliveries.retry",
			parameters: [deliveryId],
		});
		expect(state.deliveries()[0]?.status).toBe("pending");

		const deletePreview = await state.changes.prepare(context, {
			action: "webhooks.endpoints.delete",
			parameters: [endpointId],
			body: {},
		});
		const deleted = await state.changes.apply(context, deletePreview, "mcp:delete-1");
		expect(deleted).toEqual({
			status: 200,
			body: { success: true, data: { id: endpointId, deleted: true } },
		});
		expect(state.endpoints().some((item) => item.id === endpointId)).toBe(false);
	});

	it("rejects direct execution of webhook proposals", async () => {
		const state = fakeChanges({ endpoints: [endpoint()] });
		const preview = await state.changes.prepare(context, {
			action: "webhooks.endpoints.test",
			parameters: [endpointId],
			body: {},
		});
		expect(state.changes.canExecuteDirectly?.(preview)).toBe(false);
		const result = await state.changes.apply(
			{ ...context, environment: "sandbox" },
			preview,
			"mcp:direct-webhook",
			{ direct: true },
		);
		expect(result).toMatchObject({
			status: 409,
			body: { success: false, error: { code: "PERSISTENCE_CONFLICT" } },
		});
		expect(state.mutations).toEqual([]);
		expect(state.receipts.size).toBe(0);
	});
});

class ReceiptTestDatabase implements TransactionalQueryExecutor {
	attempts = 0;
	readonly updates: string[] = [];

	constructor(
		private readonly mode: "winner" | "retry" | "fail",
		private readonly winner?: unknown,
		private readonly readResponse?: unknown,
	) {}

	async execute<R = Record<string, unknown>>(
		query: Parameters<QueryExecutor["execute"]>[0],
	): Promise<R[]> {
		const text = renderDrizzleSql(query);
		if (text.includes("SELECT response FROM billing_administration_receipts"))
			return [{ response: this.readResponse }] as R[];
		return [] as R[];
	}

	async transaction<T>(callback: (tx: QueryExecutor) => Promise<T>): Promise<T> {
		this.attempts += 1;
		const attempt = this.attempts;
		const tx: QueryExecutor = {
			execute: async <R = Record<string, unknown>>(
				query: Parameters<QueryExecutor["execute"]>[0],
			) => {
				const text = renderDrizzleSql(query);
				if (text.includes("SELECT request_hash,response FROM billing_administration_receipts")) {
					if (this.mode === "winner" && attempt >= 2)
						return [{ request_hash: "hash", response: this.winner }] as R[];
					return [{ request_hash: "hash", response: null }] as R[];
				}
				if (text.includes("UPDATE billing_administration_receipts")) {
					if (this.mode === "fail") throw driverError("55000", "unexpected commit failure");
					if (attempt === 1) throw driverError("40001", "injected serialization failure");
					this.updates.push(text);
				}
				return [] as R[];
			},
		};
		return await callback(tx);
	}
}

describe("administration receipt attempts", () => {
	const projectId = context.projectInstanceId;

	it("skips the callback on a retry that finds a winning receipt and drops stored extras", async () => {
		const database = new ReceiptTestDatabase("winner", {
			status: 201,
			body: { winner: true },
			disclosure: "stale-secret",
			extra: "ignored",
		});
		const repository = new BillingRepository(database as never);
		let callbackCalls = 0;
		const attempt = await repository.withAdministrationReceipt(
			projectId,
			"key",
			"hash",
			async () => {
				callbackCalls += 1;
				return {
					response: { status: 201, body: { fresh: true } },
					transient: { disclosure: "rolled-back-secret" },
				};
			},
			{ transient: true },
		);
		expect(callbackCalls).toBe(1);
		expect(attempt).toEqual({ response: { status: 201, body: { winner: true } } });
		expect(attempt.transient).toBeUndefined();
		expect(Object.keys(attempt)).toEqual(["response"]);
		expect(JSON.stringify(attempt)).not.toContain("secret");
	});

	it("returns only the committed attempt transient and persists safe fields", async () => {
		const database = new ReceiptTestDatabase("retry");
		const repository = new BillingRepository(database as never);
		let callbackCalls = 0;
		const attempt = await repository.withAdministrationReceipt(
			projectId,
			"key",
			"hash",
			async () => {
				callbackCalls += 1;
				return {
					response: { status: 201, body: { fresh: callbackCalls } },
					transient: { disclosure: `secret-${callbackCalls}` },
				};
			},
			{ transient: true },
		);
		expect(callbackCalls).toBe(2);
		expect(attempt.response).toEqual({ status: 201, body: { fresh: 2 } });
		expect(attempt.transient).toEqual({ disclosure: "secret-2" });
		expect(database.updates).toHaveLength(1);
		const persisted = database.updates[0] ?? "";
		expect(persisted).toContain("fresh");
		expect(persisted).toContain("201");
		expect(persisted).not.toContain("secret-1");
		expect(persisted).not.toContain("secret-2");
		expect(persisted).not.toContain("disclosure");
	});

	it("returns no transient when an unexpected failed commit aborts the receipt", async () => {
		const database = new ReceiptTestDatabase("fail");
		const repository = new BillingRepository(database as never);
		await expect(
			repository.withAdministrationReceipt(
				projectId,
				"key",
				"hash",
				async () => ({
					response: { status: 201, body: { ok: true } },
					transient: { disclosure: "failed-secret" },
				}),
				{ transient: true },
			),
		).rejects.toThrow("unexpected commit failure");
		expect(database.updates).toHaveLength(0);
	});

	it("sanitizes durable receipt reads and never spreads extra fields to callers", async () => {
		const database = new ReceiptTestDatabase("winner", undefined, {
			status: 201,
			body: { ok: true },
			disclosure: "stored-secret",
			extra: true,
		});
		const repository = new BillingRepository(database as never);
		const recovered = await repository.administrationReceipt(projectId, "key");
		expect(recovered).toEqual({ status: 201, body: { ok: true } });
		expect(Object.keys(recovered ?? {})).toEqual(["status", "body"]);
		expect(JSON.stringify(recovered)).not.toContain("secret");
	});
});
