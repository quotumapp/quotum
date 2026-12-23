import { describe, expect, it } from "bun:test";
import { createBillingChangesPort } from "../../src/composition/billing-changes";
import type { BillingRepository } from "../../src/db/repository";
import type {
	MerchantBillingCommand,
	MerchantBillingPort,
} from "../../src/platform/application/billing-port";

const context = {
	projectInstanceId: "00000000-0000-4000-8000-000000000001",
	actor: "reviewer",
	environment: "production" as const,
};
const eventId = "11111111-1111-4111-8111-111111111111";
const stale = {
	status: 409,
	body: {
		success: false,
		error: {
			code: "BILLING_CHANGE_STALE",
			message: "The reviewed state changed. Prepare a new proposal.",
		},
	},
};

function externalChanges(options: {
	state: { value: string };
	previewOperation?: string;
	readOperation: string;
}) {
	const dispatched: MerchantBillingCommand[] = [];
	let previewAdministrations = 0;
	let receiptCalls = 0;
	const port = {
		dispatch: async (command: MerchantBillingCommand) => {
			dispatched.push(command);
			if (command.operation === options.readOperation) {
				return {
					status: 200,
					body: { success: true, data: { revision: options.state.value } },
				};
			}
			if (
				options.previewOperation !== undefined &&
				command.operation === options.previewOperation
			) {
				return {
					status: 200,
					body: {
						success: true,
						data: {
							previewToken: "preview-token",
							expiresAt: "2026-12-23T01:00:00.000Z",
						},
					},
				};
			}
			return { status: 200, body: { success: true, data: { effect: true } } };
		},
	} as unknown as MerchantBillingPort;
	const repository = {
		administrationTarget: async () => null,
		previewAdministration: async () => {
			previewAdministrations += 1;
			throw new Error("external prepare must not validate by applying");
		},
		withAdministrationReceipt: async (
			_project: string,
			_key: string,
			_hash: string,
			work: (repository: BillingRepository) => Promise<{ status: number; body: unknown }>,
		) => {
			receiptCalls += 1;
			return await work(repository);
		},
		administrationReceipt: async () => null,
	} as unknown as BillingRepository;
	return {
		port: createBillingChangesPort(repository, () => port),
		dispatched,
		state: options.state,
		counts: () => ({ previewAdministrations, receiptCalls }),
	};
}

describe("external billing changes", () => {
	it("prepares events.replay by reading only and returns 409 stale without replay", async () => {
		const changes = externalChanges({ state: { value: "before" }, readOperation: "events.detail" });
		const input = { action: "events.replay", parameters: [eventId], body: {} };
		const preview = await changes.port.prepare(context, input);
		expect(preview.after).toEqual({});
		expect(preview.before).toEqual({
			success: true,
			data: { revision: "before" },
		});
		expect(changes.dispatched.map((command) => command.operation)).toEqual(["events.detail"]);
		expect(changes.counts()).toEqual({ previewAdministrations: 0, receiptCalls: 0 });
		changes.state.value = "changed";
		expect(await changes.port.apply(context, preview, "mcp:events-stale")).toEqual(stale);
		expect(changes.dispatched.map((command) => command.operation)).toEqual([
			"events.detail",
			"events.detail",
		]);
		expect(changes.counts()).toEqual({ previewAdministrations: 0, receiptCalls: 0 });
	});

	it("prepares commercial.execute with preview only and returns 409 stale without execute", async () => {
		const changes = externalChanges({
			state: { value: "before" },
			readOperation: "account.summary",
			previewOperation: "commercial.preview",
		});
		const input = {
			action: "commercial.execute",
			parameters: ["customer-a"],
			body: { intent: { kind: "setup_payment", currency: "usd" } },
		};
		const preview = await changes.port.prepare(context, input, { ttlSeconds: 60 });
		expect(preview.previewToken).toBe("preview-token");
		expect(preview.after).not.toHaveProperty("previewToken");
		expect(changes.dispatched.map((command) => command.operation)).toEqual([
			"account.summary",
			"commercial.preview",
		]);
		expect(changes.counts()).toEqual({ previewAdministrations: 0, receiptCalls: 0 });
		changes.state.value = "changed";
		expect(await changes.port.apply(context, preview, "mcp:commercial-stale")).toEqual(stale);
		expect(changes.dispatched.map((command) => command.operation)).toEqual([
			"account.summary",
			"commercial.preview",
			"account.summary",
		]);
		expect(changes.counts()).toEqual({ previewAdministrations: 0, receiptCalls: 0 });
	});
});
