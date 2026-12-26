import type { CredentialAccess } from "../../shared/credential-access";
import type { PlatformProjectInstanceRecord } from "../application/ports";
import type { MerchantCapability, MerchantScope } from "../contracts";
import type { MerchantSql } from "../database";
import { MerchantError, requireCapability } from "../security";
import {
	type ConnectionConfirmation,
	consumeStepUpGrant,
	isMcpChangeApprovalBinding,
	mcpChangeApprovalTarget,
} from "../step-up";
import type { MerchantActor, MerchantIdentity, MerchantStore } from "../store";
import {
	type ConnectionGate,
	ConnectionLifecycle,
	type ConnectionReadGate,
	type CredentialStateExpectation,
} from "./lifecycle";
import type { StripeOAuthPort } from "./oauth-port";
import type { ConnectionInput, ConnectionValidationPort, EnvironmentBillingPort } from "./ports";
import type { ConnectionKind, ConnectionRepository } from "./repository";

/** Merchant access to connections and credentials: membership, capabilities and step-up. */
export class MerchantConnections {
	readonly repository: ConnectionRepository;
	readonly lifecycle: ConnectionLifecycle;
	constructor(
		readonly store: MerchantStore,
		repository: ConnectionRepository,
		readonly validator: ConnectionValidationPort,
		readonly billing: EnvironmentBillingPort,
		readonly oauth?: StripeOAuthPort | null,
	) {
		this.repository = repository;
		this.lifecycle = new ConnectionLifecycle({
			sql: store.sql,
			repository,
			validator,
			oauth,
			hash: (value) => store.hash(value),
			now: () => store.now(),
		});
	}
	/** The merchant's hooks into the lifecycle, bound to one member, scope and step-up grant. */
	private gate(
		identity: MerchantActor,
		scope: MerchantScope,
		grant: ConnectionConfirmation = null,
	): ConnectionGate {
		return {
			actor: { kind: "principal", principalId: identity.principalId },
			environment: scope.environment,
			instance: (sql, write) => this.scope(identity, scope, write, sql),
			lock: (tx, capability) => this.lock(tx, identity, scope, capability),
			confirm: (tx, action, target) => this.confirm(tx, identity, scope, action, target, grant),
			organizationId: async (tx) =>
				(await this.store.membership(tx, identity.principalId, scope.organizationSlug))
					.organization_id,
			admitDraft: (tx) =>
				this.store.rateLimit(
					`connection-draft:principal:${identity.principalId}`,
					30,
					60 * 60_000,
					tx,
				),
		};
	}
	/** Gate for reads: resolves only the target instance, so writes are impossible through it. */
	private readGate(
		identity: Pick<MerchantIdentity, "principalId">,
		scope: MerchantScope,
	): ConnectionReadGate {
		return {
			instance: (sql) => this.scope(identity, scope, false, sql),
		};
	}
	async scope(
		identity: Pick<MerchantIdentity, "principalId">,
		scope: MerchantScope,
		write = false,
		sql = this.store.sql,
	): Promise<PlatformProjectInstanceRecord> {
		const member = await this.store.membership(
			sql,
			identity.principalId,
			scope.organizationSlug,
			write,
		);
		requireCapability(
			member.role,
			write
				? scope.environment === "production"
					? "production.connections.manage"
					: "sandbox.configure"
				: "billing.read",
		);
		const [project] = await sql<
			{ id: string }[]
		>`SELECT id FROM platform_projects WHERE organization_id=${member.organization_id} AND key=${scope.projectKey}`;
		const instance = project
			? (await sql.instances.forProject(project.id)).find(
					(i) =>
						i.environment === scope.environment &&
						!i.internalProject &&
						i.lifecycleStatus === "active",
				)
			: null;
		if (!instance)
			throw new MerchantError("CONTEXT_UNAVAILABLE", "This environment is unavailable.", 404);
		return instance;
	}
	async preparePromotion(identity: Pick<MerchantIdentity, "principalId">, scope: MerchantScope) {
		if (scope.environment !== "production")
			throw new MerchantError("INVALID_PROMOTION", "Select the production environment.");
		const member = await this.store.membership(
			this.store.sql,
			identity.principalId,
			scope.organizationSlug,
		);
		requireCapability(member.role, "catalog.author");
		const target = await this.scope(identity, scope),
			source = await this.scope(identity, { ...scope, environment: "sandbox" });
		return this.billing.promote({
			sourceInstanceId: source.id,
			targetInstanceId: target.id,
			actor: identity.principalId,
		});
	}
	async list(identity: Pick<MerchantIdentity, "principalId">, scope: MerchantScope) {
		return this.lifecycle.list(this.readGate(identity, scope));
	}
	async draft(
		identity: MerchantActor,
		scope: MerchantScope,
		kind: ConnectionKind,
		key: string,
		input: ConnectionInput & { expectedRevision: number },
	) {
		return this.lifecycle.draft(this.gate(identity, scope), kind, key, input);
	}
	async validate(identity: MerchantActor, scope: MerchantScope, kind: ConnectionKind, id: string) {
		return this.lifecycle.validate(this.gate(identity, scope), kind, id);
	}
	async commit(
		identity: MerchantActor,
		scope: MerchantScope,
		kind: ConnectionKind,
		id: string,
		key: string,
		grant: ConnectionConfirmation,
	) {
		return this.lifecycle.commit(this.gate(identity, scope, grant), kind, id, key);
	}
	async disable(
		identity: MerchantActor,
		scope: MerchantScope,
		kind: ConnectionKind,
		key: string,
		revision: number,
		grant: ConnectionConfirmation,
	) {
		return this.lifecycle.disable(this.gate(identity, scope, grant), kind, key, revision);
	}
	async readiness(identity: Pick<MerchantIdentity, "principalId">, scope: MerchantScope) {
		return this.lifecycle.readiness(this.readGate(identity, scope), this.billing);
	}
	/**
	 * Replaces the instance's live credential of one kind, or issues the first read-only one. The
	 * production step-up grant is bound to the kind; see `ConnectionLifecycle.rotateCredential`.
	 */
	async rotateCredential(
		identity: MerchantActor,
		scope: MerchantScope,
		key: string,
		grant: ConnectionConfirmation,
		access: CredentialAccess = "full",
		expectation?: CredentialStateExpectation,
	) {
		return this.lifecycle.rotateCredential(
			this.gate(identity, scope, grant),
			key,
			access,
			undefined,
			expectation,
		);
	}
	/** Whether the environment holds a live key of each kind, and since when. Never any key material. */
	async credentialStatus(identity: Pick<MerchantIdentity, "principalId">, scope: MerchantScope) {
		return this.lifecycle.credentialStatus(this.readGate(identity, scope));
	}
	/** Withdraws the read-only key without minting a replacement. */
	async revokeCredential(
		identity: MerchantActor,
		scope: MerchantScope,
		key: string,
		grant: ConnectionConfirmation,
		expectation?: CredentialStateExpectation,
	) {
		return this.lifecycle.revokeCredential(this.gate(identity, scope, grant), key, expectation);
	}
	private async lock(
		tx: MerchantSql,
		identity: MerchantActor,
		scope: MerchantScope,
		capability?: MerchantCapability,
	) {
		if ("authorizeAuto" in identity) await identity.authorizeAuto(tx);
		const member = await this.store.membership(
			tx,
			identity.principalId,
			scope.organizationSlug,
			true,
		);
		if (capability) requireCapability(member.role, capability);
		await tx`SELECT id FROM platform_organizations WHERE id=${member.organization_id} FOR UPDATE`;
	}
	async confirm(
		tx: MerchantSql,
		identity: MerchantActor,
		scope: MerchantScope,
		action: string,
		target: string,
		grant: ConnectionConfirmation,
	) {
		if ("authorizeAuto" in identity) return identity.authorizeAuto(tx);
		if (typeof grant === "object" && grant !== null) {
			if (!isMcpChangeApprovalBinding(grant))
				throw new MerchantError("ACTION_REJECTED", "Invalid confirmation binding.");
			if (scope.environment === "production")
				await consumeStepUpGrant(
					this.store,
					tx,
					identity,
					scope,
					action,
					mcpChangeApprovalTarget(grant),
					grant.token,
				);
			return;
		}
		if (scope.environment === "production")
			await consumeStepUpGrant(this.store, tx, identity, scope, action, target, grant);
	}
	receipt(
		tx: MerchantSql,
		instanceId: string,
		key: string,
		action: string,
	): Promise<Record<string, unknown> | null> {
		return this.lifecycle.receipt(tx, instanceId, key, action);
	}
	saveReceipt(
		tx: MerchantSql,
		instanceId: string,
		key: string,
		action: string,
		result: Record<string, unknown>,
	) {
		return this.lifecycle.saveReceipt(tx, instanceId, key, action, result);
	}
}
