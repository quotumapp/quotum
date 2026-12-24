import { z } from "zod";
import type { ApplePromotionSigner } from "../billing/apple-promotions";
import { InvalidRequestError } from "../billing/errors";
import { requireIdempotencyKey } from "../billing/idempotency-key";
import type {
	CreatePromotionInput,
	GeneratePromotionCodesInput,
	PromotionCodeInput,
	PromotionDiscount,
	PromotionEffect,
	PromotionServiceLike,
	PromotionTermsUpdate,
} from "../billing/promotions";
import { MAX_GENERATED_CODES, PROMOTION_PREFIX_PATTERN } from "../billing/promotions";
import type { ApplePromotionRepository } from "../db/repository/apple-promotions";
import { projectScopedRateLimitGuard, type RateLimiter } from "../http/rate-limit";
import type { ProjectInstanceContext } from "../projects/context";
import { maxExpirySeconds } from "../shared/cadence";
import { LENIENT_JSON_PARSE, operationDetail } from "../shared/http";
import { decimalDigitsQuery, storableDateTimeSchema } from "../shared/input-bounds";
import { operatorKeyPaths } from "../shared/operator-key-paths";
import { operatorApiKeyGuard } from "./admin-routes";
import * as responses from "./contracts/promotion-responses";
import { privateProject, rejectCallerProjectSelectorBody, requireActor } from "./request-context";
import type { BillingElysia, PostAuthGuard } from "./types";

export interface PromotionRoutesDependencies {
	apple?: {
		repository: () => ApplePromotionRepository;
		signer: (project: ProjectInstanceContext) => Promise<ApplePromotionSigner>;
	};
	app: BillingElysia;
	operatorApiKey: string | null;
	service: PromotionServiceLike;
	validationLimiter: RateLimiter;
	rateLimitKeyOptions: { trustProxyHeaders?: boolean };
	registerPostAuthGuard: (guard: PostAuthGuard) => void;
}

const keySchema = z.string().trim().min(1).max(120);
const codeSchema = z
	.string()
	.trim()
	.regex(/^[A-Za-z0-9-]{3,64}$/);
const channelSchema = z.enum(["web", "ios", "android"]);
const durationSchema = z.enum(["once", "repeating", "forever"]);
const durationMonthsSchema = z.number().int().min(1).max(36).nullable().optional();
const timestampSchema = storableDateTimeSchema().nullable().optional();
const positiveIntegerSchema = z.number().int().positive();

const discountBodySchema = z.discriminatedUnion("type", [
	z
		.object({
			type: z.literal("percent"),
			percentOffBps: z.number().int().min(1).max(10_000),
			duration: durationSchema,
			durationMonths: durationMonthsSchema,
		})
		.strict(),
	z
		.object({
			type: z.literal("amount"),
			amounts: z
				.array(
					z
						.object({
							currency: z
								.string()
								.trim()
								.regex(/^[A-Za-z]{3}$/),
							amountOffMinor: positiveIntegerSchema,
						})
						.strict(),
				)
				.min(1)
				.max(20),
			duration: durationSchema,
			durationMonths: durationMonthsSchema,
		})
		.strict(),
]);

const effectBodySchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("discount"), discount: discountBodySchema }).strict(),
	z
		.object({
			kind: z.literal("feature_grant"),
			items: z
				.array(
					z
						.object({
							featureKey: keySchema,
							quantity: z.string().trim().min(1).max(40),
							expiresAfterSeconds: positiveIntegerSchema
								.max(maxExpirySeconds)
								.nullable()
								.optional(),
						})
						.strict(),
				)
				.min(1)
				.max(20),
		})
		.strict(),
	z
		.object({
			kind: z.literal("plan_grant"),
			planKey: keySchema,
			durationUnit: z.enum(["day", "month"]),
			durationCount: z.number().int().min(1).max(730),
		})
		.strict(),
]);

export const promotionCodeBodySchema = z
	.object({
		code: codeSchema,
		startsAt: timestampSchema,
		expiresAt: timestampSchema,
		maxRedemptions: positiveIntegerSchema.nullable().optional(),
		maxRedemptionsPerCustomer: positiveIntegerSchema.nullable().optional(),
		firstPurchaseOnly: z.boolean().optional(),
		billingAccountId: z.string().trim().min(1).max(200).nullable().optional(),
		hostedCheckoutEnabled: z.boolean().optional(),
	})
	.strict();

export const appleOfferBodySchema = z
	.object({
		objectKind: z.enum(["apple_promotional_offer", "apple_offer_code"]),
		productExternalId: z.string().trim().min(1).max(255),
		offerIdentifier: z.string().trim().min(1).max(255),
	})
	.strict();

export const createPromotionBodySchema = z
	.object({
		appleOffers: z.array(appleOfferBodySchema).max(50).optional(),
		key: keySchema,
		name: z.string().trim().min(1).max(200),
		effect: effectBodySchema,
		targets: z
			.array(z.object({ kind: z.enum(["plan", "product"]), key: keySchema }).strict())
			.max(50)
			.optional(),
		allowedChannels: z.array(channelSchema).min(1).max(3).optional(),
		metadata: z.record(z.string(), z.unknown()).optional(),
		codes: z.array(promotionCodeBodySchema).max(100).optional(),
	})
	.strict();

/** The terms an operator can change on a promotion; targets, channels and effect kind are fixed. */
export const promotionTermsBodySchema = z
	.object({
		name: z.string().trim().min(1).max(200).optional(),
		metadata: z.record(z.string(), z.unknown()).optional(),
		discount: discountBodySchema.optional(),
	})
	.strict()
	.refine((body) => Object.keys(body).length > 0, {
		message: "name, metadata or discount is required",
	});

export const addPromotionCodesBodySchema = z
	.object({ codes: z.array(promotionCodeBodySchema).min(1).max(100) })
	.strict();

export const generatePromotionCodesBodySchema = z
	.object({
		quantity: z.number().int().min(1).max(MAX_GENERATED_CODES),
		prefix: z.string().regex(PROMOTION_PREFIX_PATTERN).optional(),
		startsAt: timestampSchema,
		expiresAt: timestampSchema,
		firstPurchaseOnly: z.boolean().optional(),
		hostedCheckoutEnabled: z.boolean().optional(),
		createPromotion: createPromotionBodySchema
			.omit({ key: true, codes: true, appleOffers: true })
			.optional(),
	})
	.strict();

export const listPromotionsQuerySchema = z
	.object({
		limit: decimalDigitsQuery(z.coerce.number().int().positive().max(100).default(25)),
		cursor: z.string().trim().min(1).optional(),
		status: z.enum(["active", "archived"]).optional(),
	})
	.strict();

export const listPromotionCodeBatchesQuerySchema = listPromotionsQuerySchema
	.omit({ status: true })
	.extend({ batchId: z.uuid().optional() });

export const listPromotionCodesQuerySchema = listPromotionCodeBatchesQuerySchema
	.extend({
		active: z.enum(["true", "false"]).optional(),
		/** Only codes an operator created, or only codes a gift purchase minted. */
		source: z.enum(["operator", "gift", "referral"]).optional(),
	})
	.strict();

export const listPromotionRedemptionsQuerySchema = z
	.object({
		limit: decimalDigitsQuery(z.coerce.number().int().positive().max(100).default(25)),
		cursor: z.string().trim().min(1).optional(),
		status: z.enum(["reserved", "applied", "released", "reversed"]).optional(),
		billingAccountId: z.string().trim().min(1).max(200).optional(),
	})
	.strict();

export const validatePromotionCodeBodySchema = z
	.object({
		code: codeSchema,
		channel: channelSchema.optional(),
		target: z
			.object({ kind: z.enum(["plan", "product"]), key: keySchema })
			.strict()
			.optional(),
	})
	.strict();

export const redeemPromotionCodeBodySchema = z
	.object({
		code: codeSchema,
		channel: channelSchema,
		appleOfferId: z.uuid().optional(),
		subscriptionId: z.uuid().optional(),
	})
	.strict();

export const revokePromotionRedemptionBodySchema = z
	.object({ reason: z.string().trim().min(1).max(500) })
	.strict();

export const listAccountRedemptionsQuerySchema = z
	.object({
		limit: decimalDigitsQuery(z.coerce.number().int().positive().max(100).default(25)),
		cursor: z.string().trim().min(1).optional(),
	})
	.strict();

export const listAccountGiftsQuerySchema = listAccountRedemptionsQuerySchema;

const redemptionParams = z.object({ redemptionId: z.uuid() }).strict();
const accountRedemptionParams = z
	.object({ billingAccountId: z.string().trim().min(1).max(200), redemptionId: z.uuid() })
	.strict();

function optionalActor(headers: Headers): string | null {
	const actor = headers.get("x-billing-actor")?.trim();
	if (actor === undefined || actor === "") return null;
	if (actor.length > 200) {
		throw new InvalidRequestError(
			"X-Billing-Actor header must contain between 1 and 200 characters",
		);
	}
	return actor;
}

const promotionParams = z.object({ promotionKey: keySchema }).strict();
const codeParams = promotionParams.extend({ codeId: z.uuid() }).strict();
const accountParams = z.object({ billingAccountId: z.string().trim().min(1).max(200) }).strict();

type EffectBody = z.infer<typeof effectBodySchema>;
type CodeBody = z.infer<typeof promotionCodeBodySchema>;

type DiscountBody = z.infer<typeof discountBodySchema>;

function discountInput(discount: DiscountBody): PromotionDiscount {
	return discount.type === "percent"
		? { ...discount, durationMonths: discount.durationMonths ?? null }
		: { ...discount, durationMonths: discount.durationMonths ?? null };
}

export function promotionEffectInput(effect: EffectBody): PromotionEffect {
	switch (effect.kind) {
		case "discount":
			return { kind: "discount", discount: discountInput(effect.discount) };
		case "feature_grant":
			return {
				kind: "feature_grant",
				items: effect.items.map((item) => ({
					...item,
					expiresAfterSeconds: item.expiresAfterSeconds ?? null,
				})),
			};
		case "plan_grant":
			return effect;
	}
}

export function promotionTermsUpdateInput(
	body: z.infer<typeof promotionTermsBodySchema>,
): PromotionTermsUpdate {
	return {
		...(body.name === undefined ? {} : { name: body.name }),
		...(body.metadata === undefined ? {} : { metadata: body.metadata }),
		...(body.discount === undefined ? {} : { discount: discountInput(body.discount) }),
	};
}

export function promotionCodeInputs(codes: readonly CodeBody[]): PromotionCodeInput[] {
	return codes.map((code) => ({ ...code }));
}

export function generatePromotionCodesInput(
	body: z.infer<typeof generatePromotionCodesBodySchema>,
): GeneratePromotionCodesInput {
	const { createPromotion, ...settings } = body;
	return createPromotion === undefined
		? settings
		: {
				...settings,
				createPromotion: {
					...createPromotion,
					effect: promotionEffectInput(createPromotion.effect),
				},
			};
}

export function createPromotionInput(
	body: z.infer<typeof createPromotionBodySchema>,
	actor: string,
): CreatePromotionInput {
	return {
		...body,
		effect: promotionEffectInput(body.effect),
		codes: body.codes === undefined ? undefined : promotionCodeInputs(body.codes),
		actor,
	};
}

export function registerPromotionRoutes({
	apple,
	app,
	operatorApiKey,
	service,
	validationLimiter,
	rateLimitKeyOptions,
	registerPostAuthGuard,
}: PromotionRoutesDependencies): void {
	registerPostAuthGuard(operatorApiKeyGuard(operatorApiKey, operatorKeyPaths.promotions));
	// Code entry is limited like purchase verification so codes cannot be guessed; ledger reads are not.
	const codeEntryLimit = projectScopedRateLimitGuard({
		limiter: validationLimiter,
		matches: (path) =>
			/^\/v1\/billing-accounts\/[^/]+\/promotion-(?:codes\/validate|redemptions(?:\/[^/]+\/apple-signatures)?)$/.test(
				path,
			),
		trustProxyHeaders: rateLimitKeyOptions.trustProxyHeaders,
	});
	registerPostAuthGuard({
		matches: codeEntryLimit.matches,
		guard: (input) => {
			if (input.request.method === "POST") codeEntryLimit.guard(input);
		},
	});

	const appleRepository = () => {
		if (!apple) throw new InvalidRequestError("Apple promotions are unavailable");
		return apple.repository();
	};
	const signer = (project: ProjectInstanceContext) => {
		if (!apple) throw new InvalidRequestError("Apple promotions are unavailable");
		return apple.signer(project);
	};
	app.post(
		"/v1/admin/promotions/:promotionKey/apple-offers",
		async ({ body, params, request, project }) => {
			const context = privateProject(project);
			return {
				success: true,
				data: await appleRepository().link(
					context,
					params.promotionKey,
					body,
					await signer(context),
					requireActor(request.headers),
				),
			};
		},
		{
			parse: [LENIENT_JSON_PARSE],
			params: promotionParams,
			body: appleOfferBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1AdminPromotionsAppleOffers",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey/apple-offers",
				responses: { 200: responses.getV1AdminPromotionsByPromotionKeyResponse200Schema },
			}),
		},
	);
	app.post(
		"/v1/admin/promotions/:promotionKey/apple-offers/:offerId/retire",
		async ({ params, request, project }) => ({
			success: true,
			data: await appleRepository().retire(
				privateProject(project),
				params.promotionKey,
				params.offerId,
				requireActor(request.headers),
			),
		}),
		{
			parse: "none",
			params: promotionParams.extend({ offerId: z.uuid() }),
			detail: operationDetail({
				operationId: "postV1AdminPromotionsAppleOffersRetire",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey/apple-offers/:offerId/retire",
				responses: { 200: responses.getV1AdminPromotionsByPromotionKeyResponse200Schema },
			}),
		},
	);
	app.post(
		"/v1/billing-accounts/:billingAccountId/promotion-redemptions/:redemptionId/apple-signatures",
		async ({ params, request, project }) => {
			const context = privateProject(project);
			return {
				success: true,
				data: await appleRepository().refresh(
					context,
					params.billingAccountId,
					params.redemptionId,
					requireIdempotencyKey(request.headers.get("idempotency-key")),
					await signer(context),
				),
			};
		},
		{
			parse: "none",
			params: accountRedemptionParams,
			detail: operationDetail({
				operationId: "postV1BillingAccountsApplePromotionSignatures",
				tags: ["promotions"],
				path: "/v1/billing-accounts/:billingAccountId/promotion-redemptions/:redemptionId/apple-signatures",
				responses: { 200: responses.applePromotionActionResponseSchema },
			}),
		},
	);

	app.post(
		"/v1/admin/promotions",
		async ({ body, request, project, set }) => {
			const result = await service.createPromotion(
				privateProject(project),
				createPromotionInput(body, requireActor(request.headers)),
				body.appleOffers?.length
					? (await apple?.signer(privateProject(project)))?.bundleId
					: undefined,
			);
			set.status = result.created ? 201 : 200;
			return { success: true, data: result.promotion };
		},
		{
			parse: [LENIENT_JSON_PARSE],
			body: createPromotionBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1AdminPromotions",
				tags: ["promotions"],
				path: "/v1/admin/promotions",
				responses: {
					200: responses.postV1AdminPromotionsResponse200Schema,
					201: responses.postV1AdminPromotionsResponse201Schema,
				},
			}),
		},
	);

	app.get(
		"/v1/admin/promotions",
		async ({ query, project }) => {
			const result = await service.listPromotions(privateProject(project), {
				limit: query.limit,
				cursor: query.cursor ?? null,
				status: query.status ?? null,
			});
			return { success: true, data: result.items, pagination: { nextCursor: result.nextCursor } };
		},
		{
			query: listPromotionsQuerySchema,
			detail: operationDetail({
				operationId: "getV1AdminPromotions",
				tags: ["promotions"],
				path: "/v1/admin/promotions",
				responses: { 200: responses.getV1AdminPromotionsResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/promotions/:promotionKey",
		async ({ params, project }) => ({
			success: true,
			data: await service.getPromotion(privateProject(project), params.promotionKey),
		}),
		{
			params: promotionParams,
			detail: operationDetail({
				operationId: "getV1AdminPromotionsByPromotionKey",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey",
				responses: { 200: responses.getV1AdminPromotionsByPromotionKeyResponse200Schema },
			}),
		},
	);

	app.post(
		"/v1/admin/promotions/:promotionKey/archive",
		async ({ params, request, project }) => ({
			success: true,
			data: await service.archivePromotion(
				privateProject(project),
				params.promotionKey,
				requireActor(request.headers),
			),
		}),
		{
			parse: "none",
			params: promotionParams,
			detail: operationDetail({
				operationId: "postV1AdminPromotionsByPromotionKeyArchive",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey/archive",
				responses: {
					200: responses.postV1AdminPromotionsByPromotionKeyArchiveResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/admin/promotions/:promotionKey/terms",
		async ({ body, params, request, project }) => ({
			success: true,
			data: await service.updatePromotionTerms(
				privateProject(project),
				params.promotionKey,
				promotionTermsUpdateInput(body),
				requireActor(request.headers),
			),
		}),
		{
			parse: [LENIENT_JSON_PARSE],
			params: promotionParams,
			body: promotionTermsBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1AdminPromotionsByPromotionKeyTerms",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey/terms",
				responses: {
					200: responses.postV1AdminPromotionsByPromotionKeyTermsResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/admin/promotions/:promotionKey/provider-sync",
		async ({ params, request, project }) => ({
			success: true,
			data: await service.requestPromotionProviderSync(
				privateProject(project),
				params.promotionKey,
				requireActor(request.headers),
			),
		}),
		{
			parse: "none",
			params: promotionParams,
			detail: operationDetail({
				operationId: "postV1AdminPromotionsByPromotionKeyProviderSync",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey/provider-sync",
				responses: {
					200: responses.postV1AdminPromotionsByPromotionKeyProviderSyncResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/admin/promotions/:promotionKey/codes/generate",
		async ({ body, params, project, request }) => ({
			success: true,
			data: await service.generatePromotionCodes(
				privateProject(project),
				params.promotionKey,
				generatePromotionCodesInput(body),
				requireActor(request.headers),
				requireIdempotencyKey(request.headers.get("idempotency-key")),
			),
		}),
		{
			parse: [LENIENT_JSON_PARSE],
			params: promotionParams,
			body: generatePromotionCodesBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1AdminPromotionsByPromotionKeyCodesGenerate",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey/codes/generate",
				responses: {
					200: responses.postV1AdminPromotionsByPromotionKeyCodesGenerateResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/admin/promotions/:promotionKey/codes",
		async ({ body, params, request, project }) => ({
			success: true,
			data: await service.addPromotionCodes(
				privateProject(project),
				params.promotionKey,
				promotionCodeInputs(body.codes),
				requireActor(request.headers),
			),
		}),
		{
			parse: [LENIENT_JSON_PARSE],
			params: promotionParams,
			body: addPromotionCodesBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1AdminPromotionsByPromotionKeyCodes",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey/codes",
				responses: { 200: responses.postV1AdminPromotionsByPromotionKeyCodesResponse200Schema },
			}),
		},
	);

	app.get(
		"/v1/admin/promotions/:promotionKey/code-batches",
		async ({ params, query, project }) => {
			const result = await service.listPromotionCodeBatches(
				privateProject(project),
				params.promotionKey,
				query,
			);
			return { success: true, data: result.items, pagination: { nextCursor: result.nextCursor } };
		},
		{
			params: promotionParams,
			query: listPromotionCodeBatchesQuerySchema,
			detail: operationDetail({
				operationId: "getV1AdminPromotionsByPromotionKeyCodeBatches",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey/code-batches",
				responses: {
					200: responses.getV1AdminPromotionsByPromotionKeyCodeBatchesResponse200Schema,
				},
			}),
		},
	);

	app.get(
		"/v1/admin/promotions/:promotionKey/codes",
		async ({ params, query, project }) => {
			const result = await service.listPromotionCodes(
				privateProject(project),
				params.promotionKey,
				{
					limit: query.limit,
					cursor: query.cursor ?? null,
					active: query.active === undefined ? null : query.active === "true",
					source: query.source ?? null,
					batchId: query.batchId,
				},
			);
			return { success: true, data: result.items, pagination: { nextCursor: result.nextCursor } };
		},
		{
			params: promotionParams,
			query: listPromotionCodesQuerySchema,
			detail: operationDetail({
				operationId: "getV1AdminPromotionsByPromotionKeyCodes",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey/codes",
				responses: { 200: responses.getV1AdminPromotionsByPromotionKeyCodesResponse200Schema },
			}),
		},
	);

	app.post(
		"/v1/admin/promotions/:promotionKey/codes/:codeId/deactivate",
		async ({ params, request, project }) => ({
			success: true,
			data: await service.deactivatePromotionCode(
				privateProject(project),
				params.promotionKey,
				params.codeId,
				requireActor(request.headers),
			),
		}),
		{
			parse: "none",
			params: codeParams,
			detail: operationDetail({
				operationId: "postV1AdminPromotionsByPromotionKeyCodesByCodeIdDeactivate",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey/codes/:codeId/deactivate",
				responses: {
					200: responses.postV1AdminPromotionsByPromotionKeyCodesByCodeIdDeactivateResponse200Schema,
				},
			}),
		},
	);

	app.get(
		"/v1/admin/promotions/:promotionKey/redemptions",
		async ({ params, query, project }) => {
			const result = await service.listPromotionRedemptions(
				privateProject(project),
				params.promotionKey,
				{
					limit: query.limit,
					cursor: query.cursor ?? null,
					status: query.status ?? null,
					billingAccountId: query.billingAccountId ?? null,
				},
			);
			return { success: true, data: result.items, pagination: { nextCursor: result.nextCursor } };
		},
		{
			params: promotionParams,
			query: listPromotionRedemptionsQuerySchema,
			detail: operationDetail({
				operationId: "getV1AdminPromotionsByPromotionKeyRedemptions",
				tags: ["promotions"],
				path: "/v1/admin/promotions/:promotionKey/redemptions",
				responses: {
					200: responses.getV1AdminPromotionsByPromotionKeyRedemptionsResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/billing-accounts/:billingAccountId/promotion-codes/validate",
		async ({ body, params, project }) => ({
			success: true,
			data: await service.validatePromotionCode(privateProject(project), {
				billingAccountId: params.billingAccountId,
				code: body.code,
				channel: body.channel ?? "web",
				target: body.target ?? null,
			}),
		}),
		{
			parse: [LENIENT_JSON_PARSE],
			params: accountParams,
			body: validatePromotionCodeBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1BillingAccountsByBillingAccountIdPromotionCodesValidate",
				tags: ["promotions"],
				path: "/v1/billing-accounts/:billingAccountId/promotion-codes/validate",
				responses: {
					200: responses.postV1BillingAccountsByBillingAccountIdPromotionCodesValidateResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/billing-accounts/:billingAccountId/promotion-redemptions",
		async ({ body, params, request, project }) => ({
			success: true,
			data: await (body.channel === "ios" && body.appleOfferId && body.subscriptionId
				? (async () => {
						const context = privateProject(project);
						return appleRepository().redeem(
							context,
							{
								...body,
								billingAccountId: params.billingAccountId,
								actor: optionalActor(request.headers),
								idempotencyKey: requireIdempotencyKey(request.headers.get("idempotency-key")),
							},
							await signer(context),
						);
					})()
				: service.redeemPromotionCode(privateProject(project), {
						billingAccountId: params.billingAccountId,
						code: body.code,
						channel: body.channel,
						idempotencyKey: requireIdempotencyKey(request.headers.get("idempotency-key")),
						actor: optionalActor(request.headers),
					})),
		}),
		{
			parse: [LENIENT_JSON_PARSE],
			params: accountParams,
			body: redeemPromotionCodeBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1BillingAccountsByBillingAccountIdPromotionRedemptions",
				tags: ["promotions"],
				path: "/v1/billing-accounts/:billingAccountId/promotion-redemptions",
				responses: {
					200: responses.postV1BillingAccountsByBillingAccountIdPromotionRedemptionsResponse200Schema,
				},
			}),
		},
	);

	app.get(
		"/v1/billing-accounts/:billingAccountId/promotion-redemptions",
		async ({ params, query, project }) => {
			const result = await service.listAccountRedemptions(
				privateProject(project),
				params.billingAccountId,
				{ limit: query.limit, cursor: query.cursor ?? null },
			);
			return { success: true, data: result.items, pagination: { nextCursor: result.nextCursor } };
		},
		{
			params: accountParams,
			query: listAccountRedemptionsQuerySchema,
			detail: operationDetail({
				operationId: "getV1BillingAccountsByBillingAccountIdPromotionRedemptions",
				tags: ["promotions"],
				path: "/v1/billing-accounts/:billingAccountId/promotion-redemptions",
				responses: {
					200: responses.getV1BillingAccountsByBillingAccountIdPromotionRedemptionsResponse200Schema,
				},
			}),
		},
	);

	// Not opted in to read-only credentials: a gift's codes are bearer secrets, like the codes the
	// redemption routes take, so only a full project key reads them.
	app.get(
		"/v1/billing-accounts/:billingAccountId/gifts",
		async ({ params, query, project }) => {
			const result = await service.listAccountGifts(
				privateProject(project),
				params.billingAccountId,
				{ limit: query.limit, cursor: query.cursor ?? null },
			);
			return { success: true, data: result.items, pagination: { nextCursor: result.nextCursor } };
		},
		{
			params: accountParams,
			query: listAccountGiftsQuerySchema,
			detail: operationDetail({
				operationId: "getV1BillingAccountsByBillingAccountIdGifts",
				tags: ["promotions"],
				path: "/v1/billing-accounts/:billingAccountId/gifts",
				responses: {
					200: responses.getV1BillingAccountsByBillingAccountIdGiftsResponse200Schema,
				},
			}),
		},
	);

	app.get(
		"/v1/billing-accounts/:billingAccountId/promotion-redemptions/:redemptionId",
		async ({ params, project }) => ({
			success: true,
			data: await service.getAccountRedemption(
				privateProject(project),
				params.billingAccountId,
				params.redemptionId,
			),
		}),
		{
			params: accountRedemptionParams,
			detail: operationDetail({
				operationId: "getV1BillingAccountsByBillingAccountIdPromotionRedemptionsByRedemptionId",
				tags: ["promotions"],
				path: "/v1/billing-accounts/:billingAccountId/promotion-redemptions/:redemptionId",
				responses: {
					200: responses.getV1BillingAccountsByBillingAccountIdPromotionRedemptionsByRedemptionIdResponse200Schema,
				},
			}),
		},
	);

	app.post(
		"/v1/admin/promotion-redemptions/:redemptionId/revoke",
		async ({ body, params, request, project }) => ({
			success: true,
			data: await service.revokePromotionRedemption(privateProject(project), {
				redemptionId: params.redemptionId,
				reason: body.reason,
				actor: requireActor(request.headers),
				idempotencyKey: requireIdempotencyKey(request.headers.get("idempotency-key")),
			}),
		}),
		{
			parse: [LENIENT_JSON_PARSE],
			params: redemptionParams,
			body: revokePromotionRedemptionBodySchema,
			transform: rejectCallerProjectSelectorBody,
			detail: operationDetail({
				operationId: "postV1AdminPromotionRedemptionsByRedemptionIdRevoke",
				tags: ["promotions"],
				path: "/v1/admin/promotion-redemptions/:redemptionId/revoke",
				responses: {
					200: responses.postV1AdminPromotionRedemptionsByRedemptionIdRevokeResponse200Schema,
				},
			}),
		},
	);
}
