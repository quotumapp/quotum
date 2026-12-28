import { createHash } from "node:crypto";
import type { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { previewSchema } from "../app/catalog-routes";
import { entityBody } from "../app/controls-routes";
import { BillingError, PersistenceConflictError } from "../billing/errors";
import { BillingRepository } from "../db/repository";
import {
	joinTransaction,
	serializableTransactionRetrySqlStates,
	withTransactionRetry,
} from "../db/repository/base";
import type { QueryExecutor } from "../db/repository/types";
import type {
	BillingChangeApplyOptions,
	BillingChangeContext,
	BillingChangeInput,
	BillingChangePreview,
	BillingChangeResult,
	BillingChangesPort,
} from "../platform/application/billing-changes";
import type {
	MerchantBillingCommand,
	MerchantBillingPort,
} from "../platform/application/billing-port";
import { MerchantError } from "../platform/security";
import { canonicalJson } from "../platform/step-up";
import type { McpAutoActor } from "../platform/store";
import type { PreviewOptions } from "../shared/preview-lifetime";
import {
	type Action,
	billingChangeDescriptors,
	type WebhookChangeAction,
} from "./billing-change-actions";
import {
	assertMerchantCommercialInput,
	commercialChangeAction,
	commercialFailureResult,
	sanitizeCommercialMutationResult,
	sanitizeRecoveredCommercialResult,
} from "./billing-change-commercial";
import {
	canExecuteDirectly as canExecuteBillingChangeDirectly,
	isDirectExecutableAction,
} from "./billing-change-sandbox";
import {
	assertWebhookTargetUsable,
	isWebhookChangeActionName,
	missingWebhookTargetError,
	parseWebhookChangeInput,
	readWebhookTarget,
	sanitizeWebhookMutationResult,
	webhookChangeCommand,
} from "./billing-change-webhooks";
import { merchantSql } from "./merchant-persistence";

const hash = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
type CombinedAction = Action | WebhookChangeAction;
const isWebhookAction = (action: CombinedAction): action is WebhookChangeAction =>
	isWebhookChangeActionName(action.action);

function parseBody<T>(
	schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
	value: unknown,
): T {
	const parsed = schema.safeParse(value);
	if (!parsed.success)
		throw new BillingError("Invalid billing change input", "INVALID_REQUEST", 400);
	return parsed.data;
}

function withPreviewToken(
	body: unknown,
	previewToken: string | undefined,
): Record<string, unknown> {
	if (!isRecord(body))
		throw new BillingError("Invalid billing change input", "INVALID_REQUEST", 400);
	return { ...body, previewToken };
}

/**
 * A read without the time it was generated. `generatedAt` says when the answer was produced, not
 * what it holds; kept in the reviewed snapshot, no later read could match its fingerprint, and
 * every change reviewed through such a read (the account summary) would be refused as stale.
 */
function withoutReadTime(body: unknown): unknown {
	if (!isRecord(body)) return body;
	const { generatedAt: _ignored, ...rest } = body;
	return "data" in rest ? { ...rest, data: withoutReadTime(rest.data) } : rest;
}
export function createBillingChangesPort(
	repo: BillingRepository,
	makePort: (repository: BillingRepository, mode?: "preview") => MerchantBillingPort,
	autoSql?: SQL,
): BillingChangesPort {
	const port = makePort(repo);
	const autoClient = () => {
		if (!autoSql) throw new MerchantError("NOT_CONFIGURED", "Auto execution is unavailable.", 503);
		return autoSql;
	};
	const recover = async (context: BillingChangeContext, key: string) => {
		const recovered = await repo.administrationReceipt(context.projectInstanceId, key);
		return recovered === null ? null : sanitizeRecoveredCommercialResult(recovered);
	};
	type Mutation<T> = (repository: BillingRepository) => Promise<T>;
	// The receipt sets SERIALIZABLE before any queries. Join its writes and platform locks
	// on one connection, reauthorizing on every retry of the entire transaction.
	async function withReceipt<T, R>(
		auto: McpAutoActor | undefined,
		execute: Mutation<T>,
		commit: (repository: BillingRepository, mutate: Mutation<T>) => Promise<R>,
	): Promise<R> {
		if (!auto) return commit(repo, execute);
		const client = autoClient();
		return withTransactionRetry(
			async () =>
				(await client.begin(async (tx) => {
					const db = drizzle({ client: tx }) as unknown as QueryExecutor;
					const bound = new BillingRepository(joinTransaction(db));
					return commit(bound, async (repository) => {
						await auto.authorizeAuto(merchantSql(tx));
						return execute(repository);
					});
				})) as R,
			{ sqlstates: serializableTransactionRetrySqlStates },
		);
	}
	const descriptor = (input: BillingChangeInput): CombinedAction => {
		const found = billingChangeDescriptors.find((a) => a.action === input.action);
		if (!found) throw new BillingError("Unsupported billing action", "INVALID_REQUEST", 400);
		return found;
	};
	const command = (
		context: BillingChangeContext,
		input: BillingChangeInput,
		key: string | null,
	): MerchantBillingCommand => ({
		projectInstanceId: context.projectInstanceId,
		actor: context.actor,
		operation: descriptor(input).action,
		...(input.action === "entities.write" ? { reviewedEntityUpsert: true as const } : {}),
		parameters: input.parameters,
		body: input.body,
		query: {},
		idempotencyKey: key,
	});
	const snapshot = async (
		p: MerchantBillingPort,
		context: BillingChangeContext,
		input: BillingChangeInput,
		repository: BillingRepository = repo,
	) => {
		const a = descriptor(input);
		const query: Record<string, string> = {};
		if (
			a.action === "pricing.execute" &&
			isRecord(input.body) &&
			typeof input.body.billingAccountId === "string"
		)
			query.billingAccountId = input.body.billingAccountId;
		if (a.action === "entities.edit") query.includeArchived = "true";
		if (a.read === "topups" && isRecord(input.body) && typeof input.body.featureKey === "string")
			query.featureKey = input.body.featureKey;
		if (isRecord(input.body) && typeof input.body.entityId === "string")
			query.entityId = input.body.entityId;
		const result = await p.dispatch({
			...command(context, input, null),
			operation: a.read,
			parameters: input.parameters,
			body: undefined,
			query,
		});
		if (result.status === 404) return null;
		if (result.status >= 400)
			throw new BillingError(
				"Cannot read the target of this change",
				"BILLING_CHANGE_PREVIEW_FAILED",
				result.status,
			);
		if (a.read === "customers.profile" && isRecord(result.body) && isRecord(result.body.data)) {
			const { id, billingAccountId, version } = result.body.data;
			return { id, billingAccountId, version };
		}
		if (a.action === "entities.edit" && isRecord(result.body) && Array.isArray(result.body.data)) {
			const entity = result.body.data.find(
				(item: unknown) => isRecord(item) && item.externalId === input.parameters[1],
			);
			if (!isRecord(entity)) return null;
			const { externalId, kind, version, archivedAt } = entity;
			return { externalId, kind, version, archivedAt };
		}
		// A hosted batch can have thousands of Stripe objects. Review the offer itself.
		// Sync progress and other customers' redemptions do not change what a new code buys.
		if (
			input.action === "promotions.codes.generate" &&
			isRecord(result.body) &&
			isRecord(result.body.data)
		) {
			const { id, key, name, status, effect, targets, allowedChannels, termsHash, codeCounts } =
				result.body.data;
			return {
				success: true,
				data: { id, key, name, status, effect, targets, allowedChannels, termsHash, codeCounts },
			};
		}
		const target = await repository.administrationTarget(
			context.projectInstanceId,
			input.action,
			input.parameters,
			input.body,
		);
		const configuration = withoutReadTime(result.body);
		return target === null ? configuration : { configuration, target };
	};
	const parseInput = (a: CombinedAction, requested: BillingChangeInput): BillingChangeInput => {
		if (isWebhookAction(a)) return parseWebhookChangeInput(a, requested);
		const params = a.parameters.safeParse(requested.parameters);
		const body = a.body.safeParse(requested.body);
		if (!params.success || !body.success)
			throw new BillingError("Invalid billing change input", "INVALID_REQUEST", 400);
		return { action: a.action, parameters: params.data, body: body.data };
	};
	const prepare = async (
		context: BillingChangeContext,
		requested: BillingChangeInput,
		previewOptions?: PreviewOptions,
	): Promise<BillingChangePreview> => {
		const a = descriptor(requested);
		if (a.action === commercialChangeAction) assertMerchantCommercialInput(requested.body);
		const input = parseInput(a, requested);
		if (isWebhookAction(a)) {
			const snapshot = await readWebhookTarget(a, input, context, repo, (command) =>
				port.dispatch(command),
			);
			if (snapshot === null) throw missingWebhookTargetError(a.action);
			assertWebhookTargetUsable(a.action, snapshot.raw);
			return {
				input,
				before: snapshot.visible,
				after: input.body,
				fingerprint: hash(snapshot.fingerprint),
			};
		}
		let before: unknown;
		try {
			before = await snapshot(port, context, input);
		} catch (error) {
			if (a.action === commercialChangeAction) {
				const status = error instanceof BillingError ? error.status : 502;
				throw new BillingError(
					"Cannot read the target of this change",
					"BILLING_CHANGE_PREVIEW_FAILED",
					status,
				);
			}
			throw error;
		}
		if (!a.preview) {
			if (!a.external) {
				const validation = await repo.previewAdministration((repository) =>
					makePort(repository, "preview").dispatch(
						command(context, input, `mcp-preview:${crypto.randomUUID()}`),
					),
				);
				if (validation.status >= 400)
					throw new BillingError(
						"The proposed change was rejected by billing validation",
						"BILLING_CHANGE_PREVIEW_FAILED",
						validation.status,
					);
			}
			return { input, before, after: input.body, fingerprint: hash(before) };
		}
		let previewResult: { status: number; body: unknown };
		try {
			previewResult = await port.dispatch({
				...command(context, input, null),
				operation: a.preview,
				previewOptions,
			});
		} catch (error) {
			if (a.action === commercialChangeAction) {
				const status = error instanceof BillingError ? error.status : 502;
				throw new BillingError(
					"The billing preview was rejected",
					"BILLING_CHANGE_PREVIEW_FAILED",
					status,
				);
			}
			throw error;
		}
		if (previewResult.status >= 400) {
			if (a.action === commercialChangeAction)
				throw new BillingError(
					"The billing preview was rejected",
					"BILLING_CHANGE_PREVIEW_FAILED",
					previewResult.status,
				);
			throw new BillingError(
				"The billing preview was rejected",
				"BILLING_CHANGE_PREVIEW_FAILED",
				previewResult.status,
				{ details: { response: previewResult.body } },
			);
		}
		const data =
			isRecord(previewResult.body) && isRecord(previewResult.body.data)
				? previewResult.body.data
				: null;
		if (data === null || typeof data.previewToken !== "string") {
			if (a.action === commercialChangeAction)
				throw new BillingError(
					"The billing preview was rejected",
					"BILLING_CHANGE_PREVIEW_FAILED",
					previewResult.status,
				);
			throw new BillingError(
				"The billing preview was rejected",
				"BILLING_CHANGE_PREVIEW_FAILED",
				previewResult.status,
				{ details: { response: previewResult.body } },
			);
		}
		return {
			input,
			before,
			after: Object.fromEntries(Object.entries(data).filter(([key]) => key !== "previewToken")),
			fingerprint: hash(before),
			previewToken: data.previewToken,
			...(typeof data.expiresAt === "string" ? { expiresAt: data.expiresAt } : {}),
		};
	};
	const failure = (error: BillingError) => ({
		status: error.status,
		body: { success: false, error: { code: error.code, message: error.message } },
	});
	const authorizeDirect = (
		context: BillingChangeContext,
		preview: BillingChangePreview,
	): Action => {
		if (context.environment !== "sandbox")
			throw new PersistenceConflictError("Direct billing changes are only allowed in sandbox.");
		if (
			!preview ||
			typeof preview !== "object" ||
			!preview.input ||
			typeof preview.input !== "object"
		)
			throw new PersistenceConflictError(
				"This billing change is not eligible for direct execution.",
			);
		const a = descriptor(preview.input);
		if (isWebhookAction(a) || !isDirectExecutableAction(a.action))
			throw new PersistenceConflictError("This billing change cannot be applied directly.");
		if (!canExecuteBillingChangeDirectly(preview))
			throw new PersistenceConflictError(
				"This billing change is not eligible for direct execution.",
			);
		return a;
	};
	const applyWebhook = async (
		context: BillingChangeContext,
		a: WebhookChangeAction,
		preview: BillingChangePreview,
		key: string,
		auto?: McpAutoActor,
	): Promise<BillingChangeResult> => {
		let input: BillingChangeInput;
		try {
			input = parseWebhookChangeInput(a, preview.input);
		} catch (error) {
			if (error instanceof BillingError) return failure(error);
			throw error;
		}
		const execute = async (repository: BillingRepository) => {
			const p = makePort(repository);
			const snapshot = await readWebhookTarget(a, input, context, repository, (command) =>
				p.dispatch(command),
			);
			if (snapshot === null || hash(snapshot.fingerprint) !== preview.fingerprint)
				throw new BillingError(
					"The reviewed state changed. Prepare a new proposal.",
					"BILLING_CHANGE_STALE",
					409,
				);
			const result = await p.dispatch(webhookChangeCommand(context, input, key));
			const sanitized = sanitizeWebhookMutationResult(a.action, result);
			return {
				response: { status: sanitized.result.status, body: sanitized.result.body },
				...(sanitized.disclosure === undefined
					? {}
					: { transient: { disclosure: sanitized.disclosure } }),
			};
		};
		try {
			const attempt = await withReceipt(auto, execute, (repository, mutate) =>
				repository.withAdministrationReceipt(context.projectInstanceId, key, hash(input), mutate, {
					transient: true,
				}),
			);
			const disclosure = attempt.transient?.disclosure;
			return {
				status: attempt.response.status,
				body: attempt.response.body,
				...(disclosure === undefined ? {} : { disclosure }),
			};
		} catch (error) {
			if (error instanceof BillingError) return failure(error);
			throw error;
		}
	};
	return {
		actions: billingChangeDescriptors.map(
			({ action, capability, stepUpAction, alwaysSensitive, scope }) => ({
				action,
				capability,
				stepUpAction,
				alwaysSensitive,
				...(scope === undefined ? {} : { scope }),
			}),
		),
		canExecuteDirectly: canExecuteBillingChangeDirectly,
		async inspect(context, input) {
			const resources = [
				"entities",
				"grants",
				"debits",
				"trials",
				"alerts",
				"topups",
				"licenses",
				"contracts",
				"controls",
				"promotions",
				"promotions.detail",
				"promotions.codes",
				"promotions.code-batches",
				"promotions.redemptions",
				"account.promotion-redemptions",
			] as const;
			const resource = resources.find((value) => value === input.resource);
			if (!resource)
				throw new BillingError("Unsupported configuration resource", "INVALID_REQUEST", 400);
			const result = await port.dispatch({
				projectInstanceId: context.projectInstanceId,
				actor: context.actor,
				operation: resource,
				parameters: input.parameters,
				query: input.query,
				body: undefined,
				idempotencyKey: null,
			});
			if (result.status >= 400)
				throw new BillingError(
					"Configuration could not be read",
					"BILLING_CONFIGURATION_UNAVAILABLE",
					result.status,
				);
			return result.body;
		},
		prepare,
		recover,
		async apply(context, preview, key, options?: BillingChangeApplyOptions) {
			const direct = options?.direct === true;
			let a: Action;
			if (direct) {
				try {
					a = authorizeDirect(context, preview);
				} catch (error) {
					if (error instanceof BillingError) return failure(error);
					throw error;
				}
			} else {
				a = descriptor(preview.input);
			}
			const auto = options?.auto;
			if (isWebhookAction(a)) return await applyWebhook(context, a, preview, key, auto);
			let externalDispatch: Promise<BillingChangeResult> | undefined;
			const execute = async (repository: BillingRepository) => {
				const input = direct || auto ? parseInput(a, preview.input) : preview.input;
				if (a.action === commercialChangeAction) assertMerchantCommercialInput(input.body);
				const p = makePort(repository);
				const liveBefore = await snapshot(p, context, input, repository);
				if (hash(liveBefore) !== preview.fingerprint)
					throw new BillingError(
						"The reviewed state changed. Prepare a new proposal.",
						"BILLING_CHANGE_STALE",
						409,
					);
				if (direct || (auto && canExecuteBillingChangeDirectly(preview))) {
					if (
						!canExecuteBillingChangeDirectly({
							...preview,
							input,
							before: liveBefore,
						})
					)
						throw new PersistenceConflictError(
							"This billing change is not eligible for direct execution.",
						);
					if (a.action === "catalog.publish") {
						const body = parseBody(previewSchema, input.body);
						const cmd = command(context, input, key);
						cmd.body = { ...body, previewToken: preview.previewToken };
						return await p.dispatch(cmd);
					}
					if (a.action === "entities.write") {
						const body = parseBody(entityBody, input.body);
						const [billingAccountId] = input.parameters;
						if (input.parameters.length !== 1 || billingAccountId === undefined)
							throw new BillingError("Invalid billing change input", "INVALID_REQUEST", 400);
						const entity = await repository.controlsEnterprise.insertNewEntity(
							{ projectInstanceId: context.projectInstanceId },
							{ billingAccountId, ...body },
						);
						return { status: 201, body: { success: true, data: entity } };
					}
					throw new PersistenceConflictError("This billing change cannot be applied directly.");
				}
				const cmd = command(context, input, key);
				if (a.preview)
					cmd.body =
						a.action === commercialChangeAction
							? { previewToken: preview.previewToken }
							: withPreviewToken(input.body, preview.previewToken);
				const dispatch = async () => {
					const dispatched = await p.dispatch(cmd);
					return a.action === commercialChangeAction
						? sanitizeCommercialMutationResult(dispatched)
						: dispatched;
				};
				if (!a.external || !auto) return dispatch();
				// Provider work commits independently. Keep the grant locked for the whole
				// call, even while this connection is idle. Retain the statement timeout.
				return merchantSql(autoClient()).begin(async (tx) => {
					await tx`SET LOCAL transaction_timeout = 0`;
					await tx`SET LOCAL idle_in_transaction_session_timeout = 0`;
					await auto.authorizeAuto(tx);
					externalDispatch = dispatch();
					return externalDispatch;
				});
			};
			try {
				if (a.external) return await execute(repo);
				return await withReceipt(auto, execute, (repository, mutate) =>
					repository.withAdministrationReceipt(
						context.projectInstanceId,
						key,
						hash(preview.input),
						mutate,
					),
				);
			} catch (error) {
				if (externalDispatch) {
					// A lost lock transaction cannot roll back the provider. Never redispatch
					// or disclose a one-time URL from a failed transaction.
					const outcome = await externalDispatch.catch(() => null);
					if (a.action === commercialChangeAction) {
						const stored = await recover(context, key);
						if (stored) return stored;
					}
					if (outcome) return { status: outcome.status, body: outcome.body };
					// The caller records needs_review when neither source confirms the result.
					throw new Error("External billing outcome could not be confirmed.");
				}
				if (error instanceof MerchantError) throw error;
				if (a.action === commercialChangeAction) {
					if (error instanceof BillingError)
						return commercialFailureResult(error.status, error.code);
					return commercialFailureResult(502, "COMMERCIAL_CHANGE_FAILED");
				}
				if (error instanceof BillingError) return failure(error);
				throw error;
			}
		},
	};
}
