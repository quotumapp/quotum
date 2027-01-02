import type { SQL } from "bun";
import { z } from "zod";
import * as queries from "../admin/query";
import type { AdminBillingReader, AdminListResult } from "../admin/types";
import { buyerPermissionBody } from "../app/buyer-billing-routes";
import { previewSchema, publishSchema } from "../app/catalog-routes";
import { executeCommercial, previewCommercial } from "../app/commercial-actions";
import { checkBodySchema, operationLookupQuerySchema } from "../app/contracts/usage-api";
import { contractBody, controlBody, migrationBody } from "../app/controls-routes";
import {
	commercialActionExecuteBodySchema,
	commercialActionPreviewBodySchema,
} from "../app/customer-routes";
import {
	invoiceIdSchema,
	invoicesQuerySchema,
	parseInvoiceCursor,
	parseUsageEventsRangeAndCursor,
	projectUsageEventsQuerySchema,
	seriesInput,
	usageEventsQuerySchema,
	usageSeriesQuerySchema,
} from "../app/insights-routes";
import {
	executeBody as executeInvoice,
	previewBody as previewInvoice,
	receivablesQuery,
} from "../app/invoice-routes";
import {
	balanceParamsSchema,
	balanceQuerySchema,
	correctionBodySchema,
	operationParamsSchema,
	publicUsageInput,
} from "../app/metering-routes";
import { planCheckoutPermission } from "../app/plan-checkout-routes";
import {
	addPromotionCodesBodySchema,
	appleOfferBodySchema,
	createPromotionBodySchema,
	createPromotionInput,
	generatePromotionCodesBodySchema,
	generatePromotionCodesInput,
	listAccountRedemptionsQuerySchema,
	listPromotionCodeBatchesQuerySchema,
	listPromotionCodesQuerySchema,
	listPromotionRedemptionsQuerySchema,
	listPromotionsQuerySchema,
	promotionCodeInputs,
	promotionTermsBodySchema,
	promotionTermsUpdateInput,
	revokePromotionRedemptionBodySchema,
} from "../app/promotion-routes";
import { providerOperationParamsSchema } from "../app/provider-operation-routes";
import {
	requireApplePromotionSigner,
	requireProviderMethod,
	requireStripeBillingService,
} from "../app/provider-services";
import { purchasePermission } from "../app/purchase-routes";
import { listAccountReferralsQuerySchema } from "../app/referral-routes";
import type { ProjectProviderServiceResolver } from "../app/types";
import { analyticsFilters, seriesResponse } from "../app/usage-analytics";
import { refuseEmbeddedCheckout, refuseRefund } from "../billing/commercial";
import { currencyReview, merchantPricingExecution } from "../billing/currency";
import {
	contact,
	directoryQuery,
	entityEdit,
	preferenceEdit,
	profileEdit,
} from "../billing/customer-management";
import {
	BillingError,
	classifyBillingError,
	InvalidRequestError,
	isBillingError,
} from "../billing/errors";
import { requireIdempotencyKey } from "../billing/idempotency-key";
import { encodeInvoiceCursor, encodeUsageCursor, withoutInvoiceLinks } from "../billing/insights";
import { MeteringService } from "../billing/metering";
import { providerOperationReceipt } from "../billing/provider-operations";
import { publicRefundRequest } from "../billing/refunds";
import { publicOperationLookup } from "../billing/usage-api";
import { simulatePricing, simulationInput } from "../catalog/pricing-simulation";
import type { BillingRepository } from "../db/repository";
import type { WebhookEndpointServiceLike } from "../events/endpoints";
import { WebhookEndpointService } from "../events/service";
import type { BillingAdminOperations } from "../operations/admin";
import type {
	MerchantBillingCommand,
	MerchantBillingPort,
} from "../platform/application/billing-port";
import { isTenantTrafficEligible, type ProjectInstanceContextResolver } from "../projects/context";
import type { ProviderCapabilityReads } from "../providers/capability-read-types";
import { describeRequestIssues, requestIssues } from "../shared/request-issues";
import { createBillingChangesPort } from "./billing-changes";
import { dispatchExtendedBilling } from "./merchant-billing-extended";
import { dispatchWebhookOperation, isWebhookOperation } from "./merchant-webhooks";
import { lazyWebhookSecretSealer } from "./webhook-secrets";

function unavailableWebhookService(): WebhookEndpointServiceLike {
	const fail = async (): Promise<never> => {
		throw new BillingError("Webhook service is unavailable", "BILLING_ADMIN_NOT_CONFIGURED", 503);
	};
	return {
		createEndpoint: fail,
		listEndpoints: fail,
		getEndpoint: fail,
		updateEndpoint: fail,
		deleteEndpoint: fail,
		rotateSecret: fail,
		sendTestEvent: fail,
		replay: fail,
		listDeliveries: fail,
		retryDelivery: fail,
	};
}

export function createMerchantBillingPort(
	input: {
		invoicing?: import("../providers/stripe/invoicing").StripeInvoicing;
		repository: BillingRepository;
		autoSql?: SQL;
		includeChanges?: boolean;
		reader: AdminBillingReader;
		resolver: ProjectInstanceContextResolver;
		providers: ProjectProviderServiceResolver;
		capabilityReads: ProviderCapabilityReads;
		operations?: BillingAdminOperations | null;
		/** The runtime's webhook endpoint service, which the operator `/v1` routes share. */
		webhooks?: WebhookEndpointServiceLike;
	},
	options: { readonly transactionWebhooks?: boolean; readonly mode?: "preview" } = {},
): MerchantBillingPort {
	const { repository: repo, reader, resolver, providers, capabilityReads } = input;
	const meter = new MeteringService(repo);
	const webhooks = (() => {
		const provided = input.webhooks;
		if (provided === undefined)
			return new WebhookEndpointService({
				store: repo.webhookEndpoints,
				sealer: lazyWebhookSecretSealer(),
				allowInsecureHttp: false,
			});
		if (options.transactionWebhooks !== true) return provided;
		if (!(provided instanceof WebhookEndpointService)) return unavailableWebhookService();
		return provided.withStore(repo.webhookEndpoints);
	})();
	const run = async (command: MerchantBillingCommand) => {
		const resolved = await resolver.resolveInstanceId(command.projectInstanceId);
		if (resolved.kind !== "resolved" || !isTenantTrafficEligible(resolved.context))
			throw new BillingError("The selected environment is unavailable", "CONTEXT_UNAVAILABLE", 404);
		const project = resolved.context;
		const [id = "", event = ""] = command.parameters;
		const query = new URLSearchParams(command.query);
		const { actor } = command;
		const account = () => queries.parseBillingAccountIdParam(id);
		const ok = (data: unknown, status = 200) => ({ status, body: { success: true, data } });
		const list = <T>(result: AdminListResult<T>) => ({
			status: 200,
			body: { success: true, data: result.items, pagination: { nextCursor: result.nextCursor } },
		});
		const operations = () => {
			if (!input.operations)
				throw new BillingError(
					"Billing operations are not configured",
					"BILLING_ADMIN_NOT_CONFIGURED",
					501,
				);
			return input.operations;
		};
		const stripe = async () =>
			requireStripeBillingService(await providers.stripeBillingService(project));
		switch (command.operation) {
			case "stripe.catalog": {
				const service = await stripe();
				return ok(
					await requireProviderMethod(
						service,
						"stripe",
						"reads.catalog",
						"Stripe catalog is not available",
					)(),
				);
			}
			case "usage.balance": {
				const params = parse(balanceParamsSchema, { billingAccountId: id, featureKey: event });
				return ok(
					await meter.getBalance(
						project,
						params.billingAccountId,
						params.featureKey,
						parse(balanceQuerySchema, command.query).entityId,
					),
				);
			}
			case "usage.operation":
				return ok(
					publicOperationLookup(
						await meter.getOperation(project, {
							...parse(operationParamsSchema, {
								billingAccountId: id,
								operation: event,
								operationId: command.parameters[2],
							}),
							...parse(operationLookupQuerySchema, command.query),
						}),
					),
				);
			case "usage.check":
				return ok(
					await repo.usageApi.check(project, {
						billingAccountId: account(),
						...publicUsageInput(parse(checkBodySchema, command.body)),
					}),
				);
			case "stats":
				return ok(await reader.getStatsSummary(project, queries.parseStatsSummaryQuery(query)));
			case "customers.list":
				return ok(await repo.customers.directory(project, parse(directoryQuery, command.query)));
			case "customers.profile":
				return ok(await repo.customers.profile(project, account()));
			case "customers.create":
				return ok(
					await repo.customers.create(project, account(), parse(contact, command.body), actor),
				);
			case "customers.update":
				return ok(
					await repo.customers.update(project, account(), parse(profileEdit, command.body), actor),
				);
			case "entities.edit":
				return ok(
					await repo.customers.entity(
						project,
						account(),
						event,
						parse(entityEdit, command.body),
						actor,
					),
				);
			case "customers.search":
				return list(await reader.searchCustomers(project, queries.parseCustomerSearchQuery(query)));
			case "customers.account":
				return ok(await reader.getCustomerByBillingAccountId(project, account()));
			case "customers.detail":
				return ok(await reader.getCustomerById(project, queries.parseCustomerIdParam(id)));
			case "customers.purchases":
				return list(
					await reader.listPurchases(project, queries.parseCustomerPurchaseListQuery(id, query)),
				);
			case "customers.subscriptions":
				return list(
					await reader.listSubscriptions(
						project,
						queries.parseCustomerSubscriptionListQuery(id, query),
					),
				);
			case "customers.events":
				return list(
					await reader.listStoreEvents(
						project,
						queries.parseCustomerStoreEventListQuery(id, query),
					),
				);
			case "customers.projections":
				return list(
					await reader.listProjectionJobs(
						project,
						queries.parseCustomerProjectionJobListQuery(id, query),
					),
				);
			case "purchases":
				return list(await reader.listPurchases(project, queries.parsePurchaseListQuery(query)));
			case "subscriptions":
				return list(
					await reader.listSubscriptions(project, queries.parseSubscriptionListQuery(query)),
				);
			case "events":
				return list(await reader.listStoreEvents(project, queries.parseStoreEventListQuery(query)));
			case "events.detail":
				return ok(
					await reader.getStoreEvent(project, {
						eventId: queries.parseEventIdParam(id),
						...queries.parseStoreEventDetailQuery(query),
					}),
				);
			case "projections":
				return list(
					await reader.listProjectionJobs(project, queries.parseProjectionJobListQuery(query)),
				);
			case "catalog":
				return ok(await repo.getPublishedCatalog(project));
			case "catalog.plan-changes":
				return ok(await repo.planChanges.scope(project).permissions());
			case "catalog.plan-changes.set":
				return ok(
					await repo.planChanges
						.scope(project)
						.permission(parse(planCheckoutPermission, command.body), actor),
				);
			case "catalog.customer-billing":
				return ok(
					await repo.buyerBilling
						.scope(project)
						.permissions(input.invoicing?.enabled.includes(project.projectInstanceId)),
				);
			case "catalog.customer-billing.set":
				return ok(
					await repo.buyerBilling
						.scope(project)
						.setPermission(
							parse(buyerPermissionBody, command.body),
							actor,
							input.invoicing?.enabled.includes(project.projectInstanceId),
						),
				);
			case "catalog.purchases":
				return ok(await repo.planCheckouts.scope(project).purchasePermissions());
			case "catalog.purchases.set":
				return ok(
					await repo.planCheckouts
						.scope(project)
						.setPurchasePermission(parse(purchasePermission, command.body), actor),
				);
			case "catalog.seat-changes":
				return ok(await repo.planChanges.scope(project).seatPermissions());
			case "catalog.seat-changes.set":
				return ok(
					await repo.planChanges
						.scope(project)
						.seatPermission(parse(planCheckoutPermission, command.body), actor),
				);
			case "catalog.renewal-changes":
				return ok(await repo.renewalChanges.scope(project).permissions());
			case "catalog.renewal-changes.set":
				return ok(
					await repo.renewalChanges
						.scope(project)
						.permission(parse(planCheckoutPermission, command.body), actor),
				);
			case "catalog.self-service":
				return ok(await repo.planCheckouts.scope(project).permissions());
			case "catalog.self-service.set":
				return ok(
					await repo.planCheckouts
						.scope(project)
						.permission(parse(planCheckoutPermission, command.body), actor),
				);
			case "catalog.products":
				return list(
					await reader.listCatalogProducts(project, queries.parseCatalogProductListQuery(query)),
				);
			case "catalog.store-products":
				return list(
					await reader.listCatalogStoreProducts(
						project,
						queries.parseCatalogStoreProductListQuery(query),
					),
				);
			case "schedules.list":
				return ok(await repo.schedules.scope(project).list(account()));
			case "schedules.detail":
				return ok(await repo.schedules.scope(project).detail(account(), parse(z.uuid(), event)));
			case "schedules.operation":
				return ok(await repo.schedules.scope(project).operation(account(), parse(z.uuid(), event)));
			case "schedules.retry":
				return ok(
					await repo.schedules
						.scope(project)
						.retry(account(), parse(z.uuid(), event), actor, requireKey(command)),
				);
			case "commercial.operation": {
				const params = parse(providerOperationParamsSchema, {
					billingAccountId: id,
					operationId: event,
				});
				return ok(
					providerOperationReceipt(
						await repo.providerOperations.get(project, params.billingAccountId, params.operationId),
					),
				);
			}
			case "providers.capabilities":
				return ok(await capabilityReads.environment(project));
			case "pricing.inspect":
				return ok(
					await repo.customers.pricing(
						project,
						"inspection",
						parse(currencyReview, command.query ?? {}),
					),
				);
			case "pricing.simulate":
				return ok(simulatePricing(parse(simulationInput, command.body)));
			case "pricing.preview": {
				const data = await repo.customers.pricing(
					project,
					actor,
					parse(currencyReview, command.body),
				);
				return ok({ ...data, previewToken: data.reviewHash });
			}
			case "pricing.execute": {
				const { previewToken, ...query } = parse(merchantPricingExecution, command.body);
				return ok(
					await repo.customers.pricing(project, actor, query, {
						reviewHash: previewToken,
						key: requireKey(command),
					}),
				);
			}
			case "catalog.preview":
				return ok(
					await repo.previewCatalog(
						project,
						{ ...parse(previewSchema, command.body), actor },
						command.previewOptions,
					),
				);
			case "catalog.publish":
				return ok(
					await repo.publishCatalog(project, { ...parse(publishSchema, command.body), actor }),
				);
			case "account.summary":
				return ok(await repo.getCustomerBillingSummary(project, account()));
			case "invoices.preferences":
			case "invoices.details":
			case "invoices.list":
			case "invoices.templates":
			case "invoices.preview":
			case "invoices.execute": {
				const ar = input.invoicing;
				if (!ar) throw new BillingError("Invoicing unavailable", "INVOICING_DISABLED", 403);
				if (command.operation === "invoices.details")
					return ok(await ar.details(project, account()));
				if (command.operation === "invoices.preferences")
					return ok(
						await ar.savePreferences(
							project,
							account(),
							parse(preferenceEdit, command.body),
							actor,
						),
					);
				if (command.operation === "invoices.list")
					return ok({
						invoicingEnabled: ar.enabled.includes(project.projectInstanceId),
						...(await ar.repo.list(
							project.projectInstanceId,
							parse(receivablesQuery, command.query),
						)),
					});
				if (command.operation === "invoices.templates") return ok(await ar.templates(project));
				if (command.operation === "invoices.preview")
					return ok(
						(await ar.review(project, account(), parse(previewInvoice, command.body).action))
							.preview,
					);
				const body = parse(executeInvoice, command.body);
				return ok(
					await ar.execute(
						project,
						account(),
						body.action,
						body.previewToken,
						requireKey(command),
						actor,
					),
				);
			}
			case "account.invoices": {
				const body = parse(invoicesQuerySchema, command.query);
				const page = await repo.listInvoices(project, {
					billingAccountId: account(),
					status: body.status,
					limit: body.limit,
					cursor: parseInvoiceCursor(body.cursor),
				});
				return {
					status: 200,
					body: {
						success: true,
						data: page.items,
						pagination: {
							nextCursor: page.nextCursor === null ? null : encodeInvoiceCursor(page.nextCursor),
						},
					},
				};
			}
			case "account.invoice":
				// The console and MCP act without a project credential, so no bearer links.
				return ok(
					withoutInvoiceLinks(
						await repo.getInvoice(project, account(), parse(invoiceIdSchema, event)),
					),
				);
			case "account.billing": {
				const getBillingAccount = requireProviderMethod(
					await stripe(),
					"stripe",
					"reads.billingAccount",
					"Billing account is unavailable",
				);
				return ok(await getBillingAccount(account()));
			}
			case "account.actions":
				return ok(await capabilityReads.availableActions(project, account()));
			case "account.refunds":
				return ok(
					(
						await repo.refundRequests.listRefundRequests(project, {
							billingAccountId: account(),
							limit: 25,
						})
					).map(publicRefundRequest),
				);
			case "controls": {
				const q = parse(
					z.object({ entityId: z.string().trim().min(1).max(200).optional() }).strict(),
					command.query,
				);
				return ok(
					await repo.controlsEnterprise.listEffectiveControls(project, account(), q.entityId),
				);
			}
			case "controls.write": {
				const body = parse(controlBody, command.body);
				return ok(
					await repo.controlsEnterprise.upsertControl(project, {
						billingAccountId: account(),
						...body,
						featureKey: body.featureKey ?? null,
						currency: body.currency ?? null,
						actor,
					}),
				);
			}
			case "usage.events": {
				const body = parse(usageEventsQuerySchema, command.query);
				const { from, to, cursor } = parseUsageEventsRangeAndCursor(body);
				const page = await repo.listUsageEvents(project, {
					featureKey: body.featureKey,
					limit: body.limit,
					operation: body.operation,
					...analyticsFilters(body),
					from,
					to,
					billingAccountId: account(),
					cursor,
				});
				return {
					status: 200,
					body: {
						success: true,
						data: page.items,
						pagination: {
							nextCursor: page.nextCursor === null ? null : encodeUsageCursor(page.nextCursor),
						},
					},
				};
			}
			case "usage-events": {
				const body = parse(projectUsageEventsQuerySchema, command.query);
				const { from, to, cursor } = parseUsageEventsRangeAndCursor(body);
				const page = await repo.listProjectUsageEvents(project, {
					...body,
					from,
					to,
					cursor,
				});
				return {
					status: 200,
					body: {
						success: true,
						data: page.items,
						pagination: {
							nextCursor: page.nextCursor === null ? null : encodeUsageCursor(page.nextCursor),
						},
					},
				};
			}
			case "usage.series": {
				const body = parse(usageSeriesQuerySchema, command.query);
				const input = seriesInput(account(), body);
				return {
					status: 200,
					body: seriesResponse(input, await repo.getUsageSeries(project, input)),
				};
			}
			case "usage.correct": {
				const body = parse(correctionBodySchema, command.body);
				return ok(
					await meter.correct(project, {
						billingAccountId: account(),
						originalUsageEventId: parse(z.uuid(), event),
						originalRecordedAt: new Date(body.originalRecordedAt),
						quantity: body.quantity,
						reason: body.reason,
						metadata: body.metadata,
						occurredAt: body.occurredAt == null ? body.occurredAt : new Date(body.occurredAt),
						actor,
						idempotencyKey: requireKey(command),
					}),
				);
			}
			case "events.replay":
				return ok(await operations().replayStoreEvent(project, queries.parseEventIdParam(id)));
			case "projections.retry":
				return ok(
					await (input.includeChanges === false ? repo : operations()).retryProjectionSyncJob(
						project,
						parse(z.uuid(), id),
					),
				);
			case "contracts.preview":
			case "contracts.publish": {
				const body = parse(
					command.operation === "contracts.publish"
						? contractBody.extend({ previewToken: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
						: contractBody,
					command.body,
				);
				if (body.terms?.collection && !input.invoicing?.enabled.includes(project.projectInstanceId))
					throw new BillingError("Invoicing unavailable", "INVOICING_DISABLED", 403);
				const contract = {
					...body,
					effectiveAt: new Date(body.effectiveAt),
					expiresAt: body.expiresAt == null ? null : new Date(body.expiresAt),
					controls: body.controls?.map((c) => ({
						...c,
						featureKey: c.featureKey ?? null,
						currency: c.currency ?? null,
					})),
					actor,
				};
				if (command.operation === "contracts.preview")
					return ok(
						await repo.controlsEnterprise.previewEnterpriseContract(
							project,
							contract,
							command.previewOptions,
						),
					);
				return ok(
					await repo.controlsEnterprise.publishEnterpriseContract(project, {
						...contract,
						previewToken: parse(
							z.object({ previewToken: z.string().regex(/^[a-f0-9]{64}$/) }),
							command.body,
						).previewToken,
					}),
				);
			}
			case "migrations.preview":
				return ok(
					await repo.controlsEnterprise.previewCatalogMigration(
						project,
						{ ...parse(migrationBody, command.body), actor },
						command.previewOptions,
					),
				);
			case "migrations.publish":
				return ok(
					await repo.controlsEnterprise.publishCatalogMigration(project, {
						...parse(
							migrationBody.extend({ previewToken: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
							command.body,
						),
						actor,
					}),
				);
			case "promotions": {
				const input = parse(listPromotionsQuerySchema, command.query);
				return list(
					await repo.promotions.listPromotions(project, {
						limit: input.limit,
						cursor: input.cursor ?? null,
						status: input.status ?? null,
					}),
				);
			}
			case "promotions.detail":
				return ok(await repo.promotions.getPromotion(project, id));
			case "promotions.code-batches":
				return list(
					await repo.promotions.listPromotionCodeBatches(
						project,
						id,
						parse(listPromotionCodeBatchesQuerySchema, command.query),
					),
				);
			case "promotions.codes": {
				const input = parse(listPromotionCodesQuerySchema, command.query);
				return list(
					await repo.promotions.listPromotionCodes(project, id, {
						limit: input.limit,
						cursor: input.cursor ?? null,
						active: input.active === undefined ? null : input.active === "true",
						batchId: input.batchId,
						source: input.source,
					}),
				);
			}
			case "promotions.redemptions": {
				const input = parse(listPromotionRedemptionsQuerySchema, command.query);
				return list(
					await repo.promotions.listPromotionRedemptions(project, id, {
						limit: input.limit,
						cursor: input.cursor ?? null,
						status: input.status ?? null,
						billingAccountId: input.billingAccountId ?? null,
					}),
				);
			}
			case "promotions.create": {
				const body = parse(createPromotionBodySchema, command.body);
				const result = await repo.promotions.createPromotion(
					project,
					createPromotionInput(body, actor),
					body.appleOffers?.length
						? requireApplePromotionSigner(await providers.appleStoreKitService(project)).bundleId
						: undefined,
				);
				return ok(result.promotion, result.created ? 201 : 200);
			}
			case "promotions.apple-offers.link":
				return ok(
					await repo.applePromotions.link(
						project,
						id,
						parse(appleOfferBodySchema, command.body),
						requireApplePromotionSigner(await providers.appleStoreKitService(project)),
						actor,
					),
				);
			case "promotions.apple-offers.retire":
				return ok(await repo.applePromotions.retire(project, id, parse(z.uuid(), event), actor));
			case "promotions.archive":
				return ok(await repo.promotions.archivePromotion(project, id, actor));
			case "promotions.terms.update":
				return ok(
					await repo.promotions.updatePromotionTerms(
						project,
						id,
						promotionTermsUpdateInput(parse(promotionTermsBodySchema, command.body)),
						actor,
					),
				);
			case "account.promotion-redemptions": {
				const input = parse(listAccountRedemptionsQuerySchema, command.query);
				return list(
					await repo.promotions.listAccountRedemptions(project, account(), {
						limit: input.limit,
						cursor: input.cursor ?? null,
					}),
				);
			}
			case "account.referrals": {
				const input = parse(listAccountReferralsQuerySchema, command.query);
				return list(
					await repo.referrals.listAccountReferrals(project, account(), {
						limit: input.limit,
						cursor: input.cursor ?? null,
						role: input.role ?? null,
					}),
				);
			}
			case "promotions.redemptions.revoke": {
				const body = parse(revokePromotionRedemptionBodySchema, command.body);
				return ok(
					await repo.promotions.revokePromotionRedemption(project, {
						redemptionId: parse(z.uuid(), id),
						reason: body.reason,
						actor,
						idempotencyKey: requireKey(command),
					}),
				);
			}
			case "promotions.sync":
				return ok(await repo.promotions.requestPromotionProviderSync(project, id, actor));
			case "promotions.codes.generate": {
				const input = generatePromotionCodesInput(
					parse(generatePromotionCodesBodySchema, command.body),
				);
				if (options.mode === "preview") {
					await repo.promotions.previewCodeGeneration(project, id, input, actor);
					return ok(input);
				}
				return ok(
					await repo.promotions.generatePromotionCodes(
						project,
						id,
						input,
						actor,
						requireKey(command),
					),
				);
			}
			case "promotions.codes.add":
				return ok(
					await repo.promotions.addPromotionCodes(
						project,
						id,
						promotionCodeInputs(parse(addPromotionCodesBodySchema, command.body).codes),
						actor,
					),
				);
			case "promotions.codes.deactivate":
				return ok(
					await repo.promotions.deactivatePromotionCode(project, id, parse(z.uuid(), event), actor),
				);
			case "account.payment-setup": {
				const getPaymentSetupSession = requireProviderMethod(
					await stripe(),
					"stripe",
					"paymentMethods.setupSession",
					"Payment method setup is unavailable",
				);
				return ok(await getPaymentSetupSession({ billingAccountId: account(), sessionId: event }));
			}
			case "commercial.preview": {
				const body = parse(commercialActionPreviewBodySchema, command.body);
				// The console and MCP changes store what they answer, so a client secret must not be
				// stored, and a person reviewing one sees a summary that has no words for a refund yet.
				refuseEmbeddedCheckout(body.intent);
				refuseRefund(body.intent);
				return ok(
					await previewCommercial({
						project,
						services: input.providers,
						billingAccountId: account(),
						provider: body.provider ?? "stripe",
						intent: body.intent,
						previewOptions: command.previewOptions,
					}),
				);
			}
			case "commercial.execute": {
				const body = parse(commercialActionExecuteBodySchema, command.body);
				const result = await executeCommercial({
					project,
					services: input.providers,
					reader: repo,
					billingAccountId: account(),
					previewToken: body.previewToken,
					idempotencyKey: requireKey(command),
					merchantCaller: true,
				});
				// Mirrors the /v1 route: only a queued subscription change is accepted for later work.
				return ok(result, result.kind === "subscription_change" ? 202 : 200);
			}
			default:
				return isWebhookOperation(command.operation)
					? dispatchWebhookOperation(webhooks, project, command)
					: dispatchExtendedBilling(repo, project, command);
		}
	};
	return {
		changes:
			input.includeChanges === false
				? undefined
				: createBillingChangesPort(
						repo,
						(repository, mode) =>
							createMerchantBillingPort(
								{ ...input, repository, includeChanges: false },
								{ transactionWebhooks: true, mode },
							),
						input.autoSql,
					),
		async dispatch(command) {
			try {
				return await run(command);
			} catch (error) {
				if (isBillingError(error)) {
					const { status, code, message, details } = classifyBillingError(error);
					return {
						status,
						body: {
							success: false,
							error: { code, message, ...(details === undefined ? {} : { details }) },
						},
					};
				}
				throw error;
			}
		},
	};
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
	const result = schema.safeParse(value);
	if (!result.success) {
		const { issues } = result.error;
		throw new InvalidRequestError(
			describeRequestIssues(
				"Invalid billing operation input",
				requestIssues(null, issues),
				issues.length,
			),
		);
	}
	return result.data;
}
function requireKey(command: MerchantBillingCommand): string {
	return requireIdempotencyKey(command.idempotencyKey);
}
