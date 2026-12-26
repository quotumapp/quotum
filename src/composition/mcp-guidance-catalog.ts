import { z } from "zod";
import { previewSchema } from "../app/catalog-routes";
import { BillingError, InvalidRequestError } from "../billing/errors";
import { checkNewCatalogIntent } from "../catalog/control-plane";
import type { AuthoredCatalogIntent } from "../catalog/types";
import { sanitizeMcpResultValue } from "../mcp/results";
import { mcpTargetSchema } from "../mcp/target";
import {
	effectiveGrantScopes,
	effectiveSandboxExecutionForToken,
	MCP_AUTO_SCOPE,
	MCP_SANDBOX_EXECUTE_SCOPE,
	MCP_WRITE_SCOPE,
	type McpPermission,
} from "../platform/mcp/permissions";
import { autoSettings, preferenceKeys } from "../platform/mcp/preferences";
import { capabilitiesFor } from "../platform/security";
import { comparePublishedCatalogs, nonBindingCatalogPreview } from "./mcp-catalog-tools";
import {
	guidanceError,
	type McpGuidanceEnvironmentAccess,
	type McpGuidanceRuntime,
} from "./mcp-guidance-access";

function catalogAuto(runtime: McpGuidanceRuntime, access: McpGuidanceEnvironmentAccess) {
	return (
		runtime.tokenScopes.includes(MCP_AUTO_SCOPE) &&
		effectiveGrantScopes(access.grant, runtime.store.config).includes(MCP_AUTO_SCOPE) &&
		autoSettings(access.grant.auto_settings).some(
			(setting) =>
				setting.instanceId === access.context.projectInstanceId &&
				preferenceKeys("catalog.publish").some((key) => setting.auto.includes(key)),
		)
	);
}

export const validateCatalogInputSchema = z.strictObject({
	...previewSchema.shape,
	projectKey: mcpTargetSchema.shape.projectKey,
	environment: mcpTargetSchema.shape.environment,
});
export const compareCatalogInputSchema = z.strictObject({
	projectKey: mcpTargetSchema.shape.projectKey,
});
export const promotionInputSchema = z.strictObject({
	projectKey: mcpTargetSchema.shape.projectKey,
	environment: z.literal("production"),
});

function boundedText(value: string, limit = 400): string {
	const clean = Array.from(value, (character) => {
		const code = character.codePointAt(0) ?? 0;
		return code < 32 || code === 127 ? " " : character;
	})
		.join("")
		.replace(/\s+/gu, " ")
		.trim();
	return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`;
}

/** Sanitizes untrusted validation diagnostics before bounding them for model feedback. */
export function sanitizeCatalogDiagnostic(value: string, limit = 500): string {
	const sanitized = sanitizeMcpResultValue(value);
	const text = typeof sanitized === "string" ? sanitized : "[redacted]";
	return boundedText(text, limit);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createCatalogGuidanceHandlers(runtime: McpGuidanceRuntime) {
	const { management, store } = runtime;

	const validateCatalog = async (
		input: z.output<typeof validateCatalogInputSchema>,
	): Promise<unknown> => {
		const access = await runtime.freshEnvironmentAccess(input);
		runtime.requireCatalogAuthor(access.member.role);
		const published = await runtime.readPublishedCatalog(access);
		const revisionMatches = input.expectedRevision === published.revision;
		let valid = true;
		let validationError: { issue: string; message: string } | null = null;
		let advisories: Array<{ path: string; message: string }> = [];
		let advisoriesTruncated = false;
		try {
			const parsed = checkNewCatalogIntent(input.catalog as AuthoredCatalogIntent);
			const bounded = parsed.advisories.slice(0, 20).map((advisory) => ({
				path: sanitizeCatalogDiagnostic(advisory.path, 120),
				message: sanitizeCatalogDiagnostic(advisory.message, 300),
			}));
			advisories = bounded;
			advisoriesTruncated = parsed.advisories.length > bounded.length;
		} catch (error) {
			if (!(error instanceof BillingError)) throw error;
			valid = false;
			const message = error.exposeMessage ? sanitizeCatalogDiagnostic(error.message, 500) : "";
			validationError = {
				issue: error instanceof InvalidRequestError ? "catalog_intent" : "provider_compatibility",
				message: message || "Catalog validation failed.",
			};
		}
		const environment = access.scope.environment;
		const publishPermission: McpPermission =
			environment === "production" ? "catalog.publish.production" : "catalog.publish.sandbox";
		const livePermissions = runtime.effectivePermissions(access.grant, access.member.role);
		const canPublish = livePermissions.includes(publishPermission);
		const auto = canPublish && catalogAuto(runtime, access);
		const conditionalDirect =
			auto ||
			(environment === "sandbox" &&
				input.environment === "sandbox" &&
				livePermissions.includes("catalog.publish.sandbox") &&
				effectiveSandboxExecutionForToken(
					access.grant,
					runtime.tokenScopes,
					access.member.role,
					store.config,
				));
		const browserApprovalRequired: boolean | null = conditionalDirect ? null : true;
		const approvalMode = conditionalDirect
			? "browser_approval_unless_prepared_direct_eligible"
			: environment === "production"
				? "browser_approval_and_step_up"
				: "browser_approval";
		const approvalPolicy = {
			action: "catalog.publish",
			environment,
			mode: approvalMode,
			requiredPermission: publishPermission,
			browserApprovalRequired,
			stepUpRequired: auto ? null : environment === "production",
			directExecution: conditionalDirect
				? {
						conditional: true,
						tool: "execute_quotum_change",
						requiresPreparedDirectEligible: true,
						requiresPreparedIdAndRequestHash: true,
						requiredPermission: publishPermission,
						requiredScopes: [MCP_WRITE_SCOPE, auto ? MCP_AUTO_SCOPE : MCP_SANDBOX_EXECUTE_SCOPE],
						note: auto
							? "Follow the approval policy of the prepared catalog change."
							: "Only a strictly additive sandbox catalog.publish proposal returned by prepare_quotum_change that explicitly reports directEligible: true may be applied with execute_quotum_change using its immutable id and requestHash. Validation does not create a proposal or promise execution.",
					}
				: { conditional: false },
			note: auto
				? "Only use execute_quotum_change when the prepared change reports directEligible true."
				: conditionalDirect
					? "Sandbox catalog publication requires browser approval unless the separately prepared proposal reports directEligible: true. Production catalog publication always requires browser confirmation and step-up."
					: environment === "production"
						? "Production catalog publication always requires the connected user to confirm the prepared proposal in the browser and complete step-up."
						: "This sandbox catalog publication requires connected-user browser approval for this connection.",
		};
		const readyToPropose = valid && revisionMatches;
		const nextSteps: string[] = [];
		if (!valid) nextSteps.push("Fix the catalog validation issue and call validate_catalog again.");
		if (!revisionMatches)
			nextSteps.push(
				"Refresh the target's published catalog and rebuild the catalog with the current expectedRevision before preparing a catalog.publish change.",
			);
		if (readyToPropose && canPublish) {
			nextSteps.push(
				"Prepare a catalog.publish change with prepare_quotum_change using action catalog.publish and this expectedRevision on the explicit projectKey and environment.",
			);
			if (environment === "production" && !auto)
				nextSteps.push(
					"The prepared response returns an immutable proposal id, requestHash and approvalUrl. The connected user must confirm the proposal in the browser and complete production step-up before publication. MCP never approves or applies it.",
				);
			else if (conditionalDirect)
				nextSteps.push(
					"Only when that prepared proposal explicitly reports directEligible: true may execute_quotum_change apply it using the immutable proposal id and requestHash. Otherwise the connected user must approve the proposal in the browser.",
				);
			else
				nextSteps.push(
					"The connected user must review approvalUrl in the browser and approve the sandbox publication before it is applied.",
				);
		} else if (readyToPropose) {
			if (environment === "production")
				nextSteps.push(
					"Publishing this environment requires MCP writes and catalog.publish.production on this connection plus browser confirmation and step-up.",
				);
			else
				nextSteps.push(
					"Publishing this environment requires MCP writes and catalog.publish.sandbox on this connection. Sandbox publication requires browser approval unless a prepared catalog.publish change reports directEligible: true.",
				);
		}
		return {
			tool: "validate_catalog",
			target: {
				projectKey: access.scope.projectKey,
				environment,
			},
			schemaValid: true,
			valid,
			readyToPropose,
			approvalPolicy,
			validation: {
				errors: validationError === null ? [] : [validationError],
				advisories,
				advisoriesTruncated,
				checked: [
					"request shape against previewSchema",
					"checkNewCatalogIntent canonical normalization and local new-catalog rules",
					"expectedRevision against the authorized target's published catalog",
				],
				notChecked: [
					"live catalog lifecycle validation (retirement holders, promotions, provider bindings, scope impact, grandfathered subscriptions and default-plan accounts) runs when a catalog.publish change is prepared",
					"no catalog draft, proposal or publication is created by validate_catalog",
				],
			},
			revision: {
				expectedRevision: input.expectedRevision,
				currentRevision: published.revision,
				revisionId: published.revisionId,
				matches: revisionMatches,
			},
			previewGuidance: {
				createsDraft: false,
				publishes: false,
				action: "catalog.publish",
				requiredPermission: publishPermission,
				browserApprovalRequired,
				approvalPolicy: approvalMode,
				note: conditionalDirect
					? "Validation creates no draft, proposal or publication. Direct execution remains conditional on the separately prepared proposal explicitly reporting directEligible: true."
					: environment === "production"
						? "Validation creates no draft, proposal or publication. Production publication always requires browser confirmation and step-up after a separate prepared change."
						: "Validation creates no draft, proposal or publication. Sandbox publication requires browser approval after a separate prepared change.",
			},
			nextSteps,
			organizationSlug: access.scope.organizationSlug,
		};
	};

	const compareCatalogs = async (
		input: z.output<typeof compareCatalogInputSchema>,
	): Promise<unknown> => {
		const sandboxAccess = await runtime.freshEnvironmentAccess({
			projectKey: input.projectKey,
			environment: "sandbox",
		});
		const productionAccess = await runtime.freshEnvironmentAccess({
			projectKey: input.projectKey,
			environment: "production",
		});
		const [sandbox, production] = await Promise.all([
			runtime.readPublishedCatalog(sandboxAccess),
			runtime.readPublishedCatalog(productionAccess),
		]);
		const comparison = comparePublishedCatalogs({
			projectKey: input.projectKey,
			sandbox,
			production,
		});
		const canAuthor =
			capabilitiesFor(sandboxAccess.member.role).includes("catalog.author") &&
			capabilitiesFor(productionAccess.member.role).includes("catalog.author");
		const canPublishProduction = runtime
			.effectivePermissions(productionAccess.grant, productionAccess.member.role)
			.includes("catalog.publish.production");
		const nextSteps = comparison.identical
			? [
					"The paired sandbox/production read found identical published catalogs. No promotion is needed.",
				]
			: [
					"Review added, removed, changed, retirement, default-plan and provider-binding differences between the paired sandbox and production catalogs.",
					canAuthor
						? canPublishProduction
							? "For production promotion, use prepare_catalog_promotion and remap provider bindings in the browser, then prepare a catalog.publish change with prepare_quotum_change using the current production revision. Production publication always requires browser confirmation and step-up."
							: "For production promotion, use prepare_catalog_promotion and remap provider bindings in the browser. Production publishing always requires catalog.publish.production plus browser confirmation and step-up."
						: "An organization Owner, Admin or Developer with catalog.author can prepare a production promotion. Publication remains browser-approved with production step-up.",
				];
		return {
			tool: "compare_catalogs",
			pairedRead: true,
			environmentPair: { sandbox: "sandbox", production: "production" },
			...comparison,
			nextSteps,
		};
	};

	const prepareCatalogPromotion = async (
		input: z.output<typeof promotionInputSchema>,
	): Promise<unknown> => {
		const access = await runtime.freshEnvironmentAccess(input);
		if (access.scope.environment !== "production") throw guidanceError("INVALID_PROMOTION");
		runtime.requireCatalogAuthor(access.member.role);
		const preview = await management.preparePromotion(runtime.environmentContext(access));
		if (
			!isRecord(preview) ||
			!isRecord(preview.catalog) ||
			typeof preview.sourceRevisionId !== "string" ||
			!(preview.targetRevisionId === null || typeof preview.targetRevisionId === "string")
		)
			throw guidanceError("BILLING_CONFIGURATION_UNAVAILABLE");
		const published = await runtime.readPublishedCatalog(access);
		const canPublish = runtime
			.effectivePermissions(access.grant, access.member.role)
			.includes("catalog.publish.production");
		const auto = canPublish && catalogAuto(runtime, access);
		return {
			tool: "prepare_catalog_promotion",
			target: {
				projectKey: access.scope.projectKey,
				environment: access.scope.environment,
			},
			catalog: nonBindingCatalogPreview(preview.catalog),
			sourceRevisionId: preview.sourceRevisionId,
			targetRevisionId: preview.targetRevisionId,
			targetRevision: published.revision,
			expectedRevision: published.revision,
			currentTargetRevisionId: published.revisionId,
			providerBindingsStripped: true,
			approval: {
				action: "catalog.publish",
				requiredPermission: "catalog.publish.production",
				requiredCapability: "catalog.publish.production",
				browserApprovalRequired: auto ? null : true,
				remappingRequired: true,
				note: auto
					? "Remap provider bindings before preparing a proposal. Check its directEligible value before execution."
					: "This preview is non-binding and has removed sandbox provider ids. Remap provider bindings in the browser, then prepare a catalog.publish change for production. Production publication always requires catalog.publish.production plus browser confirmation and step-up. Nothing was published or prepared by this preview.",
			},
			nextSteps: [
				"Remap provider products and prices in the production catalog in the browser. Sandbox provider ids were removed from this preview.",
				auto
					? "Prepare a production catalog.publish change and follow its approval policy."
					: canPublish
						? "Prepare a catalog.publish change with prepare_quotum_change using action catalog.publish on the explicit projectKey and environment production with expectedRevision equal to targetRevision. The prepared response returns approvalUrl for the connected user to confirm in the browser and complete step-up. This preview does not prepare or apply a change."
						: "Production publishing always requires catalog.publish.production. Ask an Owner or Admin with that permission to remap provider bindings, prepare the catalog.publish change and complete browser confirmation and step-up. This preview does not prepare or apply a change.",
				"Nothing was published or changed by this preview.",
			],
		};
	};

	return {
		validateCatalog,
		compareCatalogs,
		prepareCatalogPromotion,
	};
}
