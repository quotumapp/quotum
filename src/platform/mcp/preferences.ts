import { z } from "zod";
import type { BillingChangePreview } from "../application/billing-changes";
import { MerchantError } from "../security";
import { consumeStepUpGrant, type MerchantStepUp, mutationTarget } from "../step-up";
import type { MerchantIdentity, MerchantStore } from "../store";
import type { McpChangeAccess } from "./change-access";
import { lockProposal } from "./change-records";
import { MCP_AUTO_SCOPE } from "./permissions";

const selection = z.array(z.string().min(1).max(160)).max(256);
const settingsSchema = z.array(
	z.strictObject({
		instanceId: z.string().nullable(),
		revision: z.uuid(),
		auto: selection,
	}),
);
export const preferencesTarget = z.strictObject({
	id: z.uuid(),
	scope: z.union([
		z.strictObject({
			kind: z.literal("organization"),
			organizationSlug: z.string().min(1).max(100),
		}),
		z.strictObject({
			kind: z.literal("merchant"),
			organizationSlug: z.string().min(1).max(100),
			projectKey: z.string().min(1).max(100),
			environment: z.enum(["sandbox", "production"]),
		}),
	]),
});
export const preferencesInput = preferencesTarget.extend({
	revision: z.uuid().nullable(),
	auto: selection,
});
export const preferencesView = z.object({
	revision: z.uuid().nullable(),
	auto: selection,
	actions: z.array(
		z.object({
			key: z.string(),
			action: z.string(),
			recommended: z.boolean(),
			stepUp: z.boolean(),
		}),
	),
});
export type PreferencesInput = z.infer<typeof preferencesInput>;

export function autoSettings(value: unknown) {
	const settings = settingsSchema.safeParse(value);
	if (!settings.success) return [];
	const keys = new Set(settings.data.map((s) => s.instanceId));
	return keys.size === settings.data.length ? settings.data : [];
}

const preset = new Set([
	"entities.write.new",
	"catalog.publish.additive",
	"alerts.create",
	"promotions.create",
	"promotions.codes.add",
	"promotions.codes.generate",
]);
export function preferenceKeys(action: string) {
	if (["pricing.execute", "customers.create", "customers.update", "entities.edit"].includes(action))
		return [];
	if (action === "entities.write") return ["entities.write.new", "entities.write.update"];
	if (action === "catalog.publish") return ["catalog.publish.additive", "catalog.publish.other"];
	return [action];
}

/** Classify the validated, immutable preview. Embedded actions must be delegated independently. */
export function coversPreview(
	auto: readonly string[],
	preview: BillingChangePreview,
	additive: boolean,
) {
	const { action, body } = preview.input;
	const keys = preferenceKeys(action);
	const primary = keys[additive ? 0 : keys.length - 1];
	if (!primary || !auto.includes(primary)) return false;
	if (body && typeof body === "object") {
		if (
			action === "promotions.codes.generate" &&
			"createPromotion" in body &&
			body.createPromotion &&
			!auto.includes("promotions.create")
		)
			return false;
		if (action === "promotions.create") {
			if (
				"codes" in body &&
				Array.isArray(body.codes) &&
				body.codes.length &&
				!auto.includes("promotions.codes.add")
			)
				return false;
			if (
				"appleOffers" in body &&
				Array.isArray(body.appleOffers) &&
				body.appleOffers.length &&
				!auto.includes("promotions.apple-offers.link")
			)
				return false;
		}
	}
	return true;
}

export function alwaysNeedsPickup(action: string) {
	return (
		action === "pricing.execute" ||
		action === "credentials.rotate" ||
		action === "webhooks.endpoints.create" ||
		action === "webhooks.endpoints.rotate-secret"
	);
}

export function needsPickup({ input: { action, body } }: BillingChangePreview) {
	if (alwaysNeedsPickup(action)) return true;
	if (action !== "commercial.execute") return false;
	if (
		!body ||
		typeof body !== "object" ||
		!("intent" in body) ||
		!body.intent ||
		typeof body.intent !== "object" ||
		!("kind" in body.intent)
	)
		return true;
	return !["subscription_change", "cancel", "uncancel"].includes(String(body.intent.kind));
}

const settingsTarget = (input: PreferencesInput) =>
	mutationTarget("POST", "/api/platform/mcp/connections/preferences/update", input);

export class McpPreferences {
	constructor(
		private readonly store: MerchantStore,
		private readonly access: McpChangeAccess,
	) {}
	private async resolve(
		identity: MerchantIdentity,
		{ id, scope }: z.infer<typeof preferencesTarget>,
		tx = this.store.sql,
	) {
		const binding = {
			principalId: identity.principalId,
			authorizationId: id,
			organizationSlug: scope.organizationSlug,
		};
		const target =
			scope.kind === "organization"
				? await this.access.lockedOrganizationTarget(tx, binding)
				: await this.access.lockedTarget(tx, { ...binding, target: scope });
		const { grant, projectInstanceId } = target;
		if (!grant.scopes.includes(MCP_AUTO_SCOPE))
			throw new MerchantError(
				"FORBIDDEN",
				"Reconnect with Auto consent to configure approvals.",
				403,
			);
		const settings = autoSettings(grant.auto_settings);
		const saved = settings.find((s) => s.instanceId === projectInstanceId);
		const env = scope.kind === "merchant" ? scope.environment : undefined;
		const actions = this.access.entries().flatMap((entry) => {
			if (
				this.access.entryTarget(entry) !==
				(scope.kind === "organization" ? "organization" : "environment")
			)
				return [];
			const policy = this.access.policyFor(entry, env, undefined);
			if (!this.access.allowsPolicy(grant, target.member.role, policy)) return [];
			return preferenceKeys(policy.action).map((key) => ({
				key,
				action: policy.action,
				recommended: env === "sandbox" && preset.has(key),
				stepUp: scope.kind === "organization" || policy.sensitive,
			}));
		});
		const view = {
			actions,
			revision: saved?.revision ?? null,
			auto: actions.filter((a) => saved?.auto.includes(a.key)).map((a) => a.key),
		};
		return { view, settings, grant, projectInstanceId };
	}
	async read(identity: MerchantIdentity, input: z.infer<typeof preferencesTarget>) {
		return (await this.resolve(identity, input)).view;
	}
	private check(input: PreferencesInput, view: z.infer<typeof preferencesView>) {
		if (input.revision !== view.revision)
			throw new MerchantError("ACTION_MISMATCH", "Approval settings changed. Reload them.", 409);
		if (
			new Set(input.auto).size !== input.auto.length ||
			input.auto.some((key) => !view.actions.some((a) => a.key === key))
		)
			throw new MerchantError("FORBIDDEN", "Choose only actions this connection can perform.", 403);
		return view.actions.some(
			(a) => a.stepUp && input.auto.includes(a.key) && !view.auto.includes(a.key),
		);
	}
	async challenge(
		identity: MerchantIdentity,
		input: PreferencesInput,
		key: string,
		stepUp: MerchantStepUp,
	) {
		if (!this.check(input, await this.read(identity, input)))
			throw new MerchantError("INVALID_REQUEST", "This change does not require confirmation.");
		return stepUp.preferences(identity, key, input.scope, settingsTarget(input));
	}
	async update(
		identity: MerchantIdentity,
		input: PreferencesInput,
		key: string,
		token: string | null,
	) {
		return this.store.idempotent(
			identity,
			key,
			["mcp.preferences", identity.sessionId, input],
			async (tx) => {
				await lockProposal(tx, {
					sessionId: identity.sessionId,
					principalId: identity.principalId,
					organizationSlug: input.scope.organizationSlug,
					authorizationId: input.id,
				});
				const { view, grant, settings, projectInstanceId } = await this.resolve(
					identity,
					input,
					tx,
				);
				if (this.check(input, view))
					await consumeStepUpGrant(
						this.store,
						tx,
						identity,
						input.scope,
						"mcp.preferences",
						settingsTarget(input),
						token,
					);
				const revision = crypto.randomUUID();
				const next = [
					...settings.filter((s) => s.instanceId !== projectInstanceId),
					{ instanceId: projectInstanceId, revision, auto: input.auto },
				];
				await tx`UPDATE platform_mcp_authorizations SET auto_settings=${JSON.stringify(next)}::text::jsonb WHERE id=${grant.id}`;
				await this.store.audit(
					tx,
					identity.principalId,
					grant.organization_id,
					"mcp.preferences_updated",
					grant.id,
					{ scope: input.scope, auto: input.auto, previous: view.auto, revision },
				);
				return { revision };
			},
		);
	}
}
