import type {
	MerchantMembershipView,
	OnboardingDraftView,
	ProvisioningOperationView,
} from "./contracts";
import { generateProjectApiCredential } from "./credentials/project-api-token";
import type { MerchantSql } from "./database";
import type { PlatformQueryExecutor } from "./persistence/query-executor";
import {
	PlatformOnboardingDraftRepository,
	PlatformOrganizationRepository,
} from "./persistence/repositories";
import { capabilitiesFor, MerchantError, requireCapability } from "./security";
import type { MerchantActor, MerchantIdentity, MerchantStore } from "./store";

interface OperationRow {
	id: string;
	/** Null for a project added to an existing organization, which has no onboarding draft. */
	draft_id: string | null;
	logical_project_id: string;
	status: ProvisioningOperationView["status"];
	error_code: string | null;
	credential_delivery: ProvisioningOperationView["credentialDelivery"];
	project_key: string;
	project_name: string;
	slug: string;
	organization_id: string;
}
/** Organization creations one person may make per hour; the owned-organization cap is the quota. */
const ORGANIZATIONS_PER_HOUR = 10;

export class MerchantOnboarding {
	constructor(
		private readonly store: MerchantStore,
		private readonly beforeProvision?: (environment: "sandbox" | "production") => Promise<void>,
	) {}
	async organization(
		identity: MerchantIdentity,
		key: string,
		input: { name: string; slug: string; revision?: number },
	): Promise<OnboardingDraftView> {
		return this.store.idempotent(identity, key, ["onboarding.organization", input], async (tx) => {
			const draft = await this.lockedDraft(tx, identity.principalId);
			if (draft?.organization) return this.renameOrganization(tx, identity, draft, input);
			await this.requireOrganizationCapacity(tx, identity.principalId);
			await new PlatformOrganizationRepository(tx).lockSlug(input.slug);
			// The lock orders this with renames; the conflict clause also covers a writer without it.
			const [org] = await tx<
				{ id: string }[]
			>`INSERT INTO platform_organizations(name,slug) VALUES(${input.name},${input.slug}) ON CONFLICT(slug) DO NOTHING RETURNING id`;
			if (!org)
				throw new MerchantError(
					"SLUG_UNAVAILABLE",
					"Choose a different organization address.",
					409,
				);
			await tx`INSERT INTO platform_memberships(organization_id,principal_id,role) VALUES(${org.id},${identity.principalId},'Owner')`;
			// One draft per person: another session that created its organization first keeps it,
			// and this transaction, with the organization it inserted, rolls back.
			const created = await tx<
				{ id: string }[]
			>`INSERT INTO platform_onboarding_drafts(principal_id,organization_id,status) VALUES(${identity.principalId},${org.id},'project') ON CONFLICT(principal_id) DO NOTHING RETURNING id`;
			if (!created.length)
				throw new MerchantError(
					"DRAFT_CHANGED",
					"An organization already exists. Continue your saved onboarding.",
					409,
				);
			await this.store.audit(tx, identity.principalId, org.id, "organization.created", org.id);
			const result = await this.store.draft(identity.principalId, tx);
			if (!result) throw new Error("Draft insert failed");
			return result;
		});
	}
	/**
	 * Creates an organization for a person who may already belong to others, outside the onboarding
	 * draft: the draft is one per person and walks them through their first organization and
	 * project, so it cannot describe another. The caller becomes its Owner, and adds projects
	 * through `createProject`.
	 */
	async createOrganization(
		identity: MerchantIdentity,
		key: string,
		input: { name: string; slug: string },
	): Promise<MerchantMembershipView> {
		return this.store.idempotent(identity, key, ["organization.create", input], async (tx) => {
			await this.requireOrganizationCapacity(tx, identity.principalId);
			await new PlatformOrganizationRepository(tx).lockSlug(input.slug);
			// Charged after the refusal above and inside the transaction, so a replay or a refused
			// request spends nothing; a slug that is taken rolls the charge back with it.
			await this.store.rateLimit(
				`organization:principal:${identity.principalId}`,
				ORGANIZATIONS_PER_HOUR,
				60 * 60_000,
				tx,
			);
			const [org] = await tx<
				{ id: string }[]
			>`INSERT INTO platform_organizations(name,slug) VALUES(${input.name},${input.slug}) ON CONFLICT(slug) DO NOTHING RETURNING id`;
			if (!org)
				throw new MerchantError(
					"SLUG_UNAVAILABLE",
					"Choose a different organization address.",
					409,
				);
			const [membership] = await tx<
				{ id: string }[]
			>`INSERT INTO platform_memberships(organization_id,principal_id,role) VALUES(${org.id},${identity.principalId},'Owner') RETURNING id`;
			if (!membership) throw new Error("Membership insert failed");
			await this.store.audit(tx, identity.principalId, org.id, "organization.created", org.id);
			return {
				id: membership.id,
				organizationId: org.id,
				organizationName: input.name,
				organizationSlug: input.slug,
				role: "Owner",
				capabilities: capabilitiesFor("Owner"),
			};
		});
	}
	/**
	 * Refuses a person who already owns `QUOTUM_ORGANIZATION_LIMIT` organizations. The per-person
	 * lock makes the count exact across their sessions; both ways of creating an organization come
	 * through here, so neither can step around the cap. Lowering the setting preserves what exists.
	 */
	private async requireOrganizationCapacity(
		executor: PlatformQueryExecutor,
		principalId: string,
	): Promise<void> {
		const organizations = new PlatformOrganizationRepository(executor);
		await organizations.lockOwner(principalId);
		if ((await organizations.countOwned(principalId)) >= this.store.config.organizationLimit)
			throw new MerchantError(
				"ORGANIZATION_LIMIT_REACHED",
				"You own the maximum number of organizations.",
				409,
			);
	}
	/**
	 * Reads the draft with its organization locked by the immutable id. A step that waited on a
	 * concurrent rename then compares revisions against the draft as it is now, instead of looking
	 * a membership up by a slug the rename has already moved.
	 */
	private async lockedDraft(
		executor: PlatformQueryExecutor,
		principalId: string,
	): Promise<OnboardingDraftView | null> {
		const draft = await this.store.draft(principalId, executor);
		if (!draft?.organization) return draft;
		await new PlatformOrganizationRepository(executor).lockById(draft.organization.id);
		return this.store.draft(principalId, executor);
	}
	/**
	 * Step 1 revisited: until provisioning starts, the draft's organization takes a new name and
	 * slug. A caller that did not read the draft (no revision) is told to continue it instead.
	 */
	private async renameOrganization(
		executor: PlatformQueryExecutor,
		identity: MerchantIdentity,
		draft: OnboardingDraftView,
		input: { name: string; slug: string; revision?: number },
	): Promise<OnboardingDraftView> {
		const organization = draft.organization;
		if (!organization || input.revision === undefined || draft.operationId)
			throw new MerchantError(
				"DRAFT_CHANGED",
				"An organization already exists. Continue your saved onboarding.",
				409,
			);
		const drafts = new PlatformOnboardingDraftRepository(executor);
		const organizations = new PlatformOrganizationRepository(executor);
		// Renaming is organization administration; the lock also serializes it with provisioning.
		const member = await this.store.membershipByOrganizationId(
			executor,
			identity.principalId,
			organization.id,
		);
		requireCapability(member.role, "team.manage");
		if (draft.revision !== input.revision)
			throw new MerchantError(
				"DRAFT_CHANGED",
				"Your draft changed. Refresh it before continuing.",
				409,
			);
		if (organization.name === input.name && organization.slug === input.slug) return draft;
		await organizations.lockSlug(input.slug);
		if (await organizations.slugBelongsToAnotherOrganization(input.slug, organization.id))
			throw new MerchantError("SLUG_UNAVAILABLE", "Choose a different organization address.", 409);
		// The compare above is the primary guard now that the draft is read under the lock; this
		// predicate still covers writers that do not take it, such as the provisioning completion.
		const bumped = await drafts.bumpRevision({
			id: draft.id,
			expectedRevision: input.revision,
			updatedAt: this.store.now(),
		});
		if (!bumped)
			throw new MerchantError(
				"DRAFT_CHANGED",
				"Your draft changed. Refresh it before continuing.",
				409,
			);
		await organizations.update({
			id: organization.id,
			name: input.name,
			slug: input.slug,
			updatedAt: this.store.now(),
		});
		await this.store.audit(
			executor,
			identity.principalId,
			organization.id,
			"organization.updated",
			organization.id,
			{ previous: { name: organization.name, slug: organization.slug } },
		);
		const result = await this.store.draft(identity.principalId, executor);
		if (!result) throw new Error("Draft disappeared");
		return result;
	}
	async project(
		identity: MerchantIdentity,
		key: string,
		input: { name: string; key: string; revision: number },
	): Promise<OnboardingDraftView> {
		return this.store.idempotent(identity, key, ["onboarding.project", input], async (tx) => {
			const draft = await this.lockedDraft(tx, identity.principalId);
			if (!draft?.organization)
				throw new MerchantError("ORGANIZATION_REQUIRED", "Create an organization first.");
			const member = await this.store.membershipByOrganizationId(
				tx,
				identity.principalId,
				draft.organization.id,
			);
			requireCapability(member.role, "project.create");
			if (draft.revision !== input.revision || draft.operationId)
				throw new MerchantError(
					"DRAFT_CHANGED",
					"Your draft changed. Refresh it before continuing.",
					409,
				);
			await tx`UPDATE platform_onboarding_drafts SET project_name=${input.name},project_key=${input.key},revision=revision+1,updated_at=${this.store.now()} WHERE id=${draft.id}`;
			const result = await this.store.draft(identity.principalId, tx);
			if (!result) throw new Error("Draft disappeared");
			return result;
		});
	}
	async start(
		identity: MerchantIdentity,
		key: string,
		revision: number,
	): Promise<ProvisioningOperationView> {
		const { id } = await this.store.idempotent(
			identity,
			key,
			["onboarding.provision", revision],
			async (tx) => {
				const draft = await this.lockedDraft(tx, identity.principalId);
				if (!draft?.organization || !draft.project)
					throw new MerchantError("PROJECT_REQUIRED", "Complete the project details first.");
				const member = await this.store.membershipByOrganizationId(
					tx,
					identity.principalId,
					draft.organization.id,
				);
				requireCapability(member.role, "project.create");
				if (draft.operationId) return { id: draft.operationId };
				if (draft.revision !== revision)
					throw new MerchantError(
						"DRAFT_CHANGED",
						"Review the latest draft before provisioning.",
						409,
					);
				const operation = await this.provisionProject(tx, identity, member.organization_id, {
					name: draft.project.name,
					key: draft.project.key,
					draftId: draft.id,
				});
				await tx`UPDATE platform_onboarding_drafts SET status='provisioning',revision=revision+1 WHERE id=${draft.id}`;
				return operation;
			},
		);
		return this.resume(identity, id);
	}
	/**
	 * Adds a project to an organization that already exists, outside the onboarding draft: the
	 * draft is one per person and names one project, so it cannot describe a second.
	 */
	async createProject(
		identity: MerchantActor,
		key: string,
		input: { organizationSlug: string; name: string; key: string },
	): Promise<ProvisioningOperationView> {
		const { id } = await this.store.idempotent(
			identity,
			key,
			["project.create", input],
			async (tx) => {
				// The organization lock serializes this with other creations, so the cap count is exact.
				const member = await this.store.membership(
					tx,
					identity.principalId,
					input.organizationSlug,
					true,
				);
				requireCapability(member.role, "project.create");
				return this.provisionProject(tx, identity, member.organization_id, {
					name: input.name,
					key: input.key,
					draftId: null,
				});
			},
		);
		return this.resume(identity, id);
	}
	/**
	 * Inserts the logical project and its provisioning operation. The caller holds the organization
	 * lock, so the cap count and the key check cannot interleave with another creation. Onboarding
	 * and `createProject` both come through here.
	 */
	private async provisionProject(
		tx: MerchantSql,
		identity: MerchantActor,
		organizationId: string,
		input: { name: string; key: string; draftId: string | null },
	): Promise<{ id: string }> {
		const [projects] = await tx<
			{ used: number }[]
		>`SELECT count(*)::int AS used FROM platform_projects WHERE organization_id=${organizationId}`;
		if (!projects) throw new Error("Organization disappeared");
		if (projects.used >= this.store.config.projectLimit)
			throw new MerchantError(
				"PROJECT_LIMIT_REACHED",
				"The organization has reached its project limit.",
				409,
			);
		const [project] = await tx<
			{ id: string }[]
		>`INSERT INTO platform_projects(organization_id,name,key) VALUES(${organizationId},${input.name},${input.key}) ON CONFLICT(organization_id,key) DO NOTHING RETURNING id`;
		if (!project)
			throw new MerchantError("PROJECT_KEY_UNAVAILABLE", "Choose a different project key.", 409);
		const [operation] = await tx<
			{ id: string }[]
		>`INSERT INTO platform_provisioning_operations(draft_id,logical_project_id) VALUES(${input.draftId},${project.id}) RETURNING id`;
		if (!operation) throw new Error("Operation insert failed");
		await tx`INSERT INTO platform_provisioning_steps(operation_id,environment) VALUES(${operation.id},'sandbox'),(${operation.id},'production')`;
		await this.store.audit(
			tx,
			identity.principalId,
			organizationId,
			"project.provisioning_started",
			project.id,
		);
		return { id: operation.id };
	}
	private async record(
		identity: Pick<MerchantIdentity, "principalId">,
		id: string,
		tx: MerchantSql = this.store.sql,
	): Promise<OperationRow> {
		const [row] = await tx<
			OperationRow[]
		>`SELECT op.*,p.key AS project_key,p.name AS project_name,o.slug,o.id AS organization_id FROM platform_provisioning_operations op JOIN platform_projects p ON p.id=op.logical_project_id JOIN platform_organizations o ON o.id=p.organization_id WHERE op.id=${id}`;
		const notFound = new MerchantError("NOT_FOUND", "Provisioning operation not found.", 404);
		if (!row) throw notFound;
		// Another organization's operation answers like an unknown one, so ids reveal nothing.
		await this.store.membership(tx, identity.principalId, row.slug).catch((error: unknown) => {
			throw error instanceof MerchantError && error.status === 403 ? notFound : error;
		});
		return row;
	}
	async view(
		identity: Pick<MerchantIdentity, "principalId">,
		id: string,
	): Promise<ProvisioningOperationView> {
		const op = await this.record(identity, id);
		const steps = await this.store.sql<
			ProvisioningOperationView["steps"]
		>`SELECT environment,status FROM platform_provisioning_steps WHERE operation_id=${id} ORDER BY environment DESC`;
		return {
			id,
			status: op.status,
			projectKey: op.project_key,
			organizationSlug: op.slug,
			steps: [...steps],
			retryable: op.status === "failed" || op.status === "partially_provisioned",
			credentialDelivery: op.credential_delivery,
			error: op.error_code
				? "We could not finish provisioning. Your completed steps are saved."
				: null,
		};
	}
	async resume(identity: MerchantActor, id: string): Promise<ProvisioningOperationView> {
		const op = await this.record(identity, id);
		const member = await this.store.membership(this.store.sql, identity.principalId, op.slug);
		requireCapability(member.role, "project.create");
		if (op.status === "succeeded") return this.view(identity, id);
		for (const environment of ["sandbox", "production"] as const) {
			const [current] = await this.store.sql<
				{ status: string }[]
			>`SELECT status FROM platform_provisioning_steps WHERE operation_id=${id} AND environment=${environment}`;
			if (current?.status === "succeeded") continue;
			try {
				// External adapter work is outside the transaction; its durable idempotency identity is op/environment.
				await this.beforeProvision?.(environment);
				await this.store.sql.begin(async (tx) => {
					if ("authorizeAuto" in identity) await identity.authorizeAuto(tx);
					const membership = await this.store.membership(tx, identity.principalId, op.slug, true);
					requireCapability(membership.role, "project.create");
					await tx`SELECT id FROM platform_provisioning_operations WHERE id=${id} FOR UPDATE`;
					const [step] = await tx<
						{ status: string }[]
					>`SELECT status FROM platform_provisioning_steps WHERE operation_id=${id} AND environment=${environment}`;
					if (step?.status === "succeeded") return;
					const runtimeKey = `merchant_${op.logical_project_id.replaceAll("-", "")}_${environment}`;
					await tx.instances.create({
						platformProjectId: op.logical_project_id,
						key: runtimeKey,
						name: op.project_name,
						environment,
						lifecycleStatus: "active",
						internalProject: false,
					});
					await tx`UPDATE platform_provisioning_steps SET status='succeeded' WHERE operation_id=${id} AND environment=${environment}`;
					await tx`UPDATE platform_provisioning_operations SET status='provisioning',error_code=NULL,updated_at=${this.store.now()} WHERE id=${id}`;
					await this.store.audit(
						tx,
						identity.principalId,
						op.organization_id,
						"project.instance_created",
						op.logical_project_id,
						{ environment },
					);
				});
			} catch (error) {
				if (error instanceof MerchantError && error.status === 403) throw error;
				await this.store.sql.begin(async (tx) => {
					await tx`SELECT id FROM platform_provisioning_operations WHERE id=${id} FOR UPDATE`;
					await tx`UPDATE platform_provisioning_steps SET status='failed' WHERE operation_id=${id} AND environment=${environment} AND status<>'succeeded'`;
					await tx`UPDATE platform_provisioning_operations SET status=CASE WHEN EXISTS(SELECT 1 FROM platform_provisioning_steps WHERE operation_id=${id} AND environment='production' AND status='succeeded') THEN 'succeeded' WHEN EXISTS(SELECT 1 FROM platform_provisioning_steps WHERE operation_id=${id} AND environment='sandbox' AND status='succeeded') THEN 'partially_provisioned' ELSE 'failed' END,error_code='PROVISIONING_FAILED',updated_at=${this.store.now()} WHERE id=${id}`;
				});
				return this.view(identity, id);
			}
		}
		await this.store.sql.begin(async (tx) => {
			await tx`UPDATE platform_provisioning_operations SET status='succeeded',error_code=NULL,updated_at=${this.store.now()} WHERE id=${id}`;
			// A project added to an existing organization has no onboarding draft to complete.
			if (op.draft_id)
				await tx`UPDATE platform_onboarding_drafts SET status='ready',revision=revision+1 WHERE id=${op.draft_id} AND status<>'ready'`;
		});
		return this.view(identity, id);
	}
	async credential(
		identity: MerchantIdentity,
		id: string,
		rotate = false,
		key: string = crypto.randomUUID(),
	): Promise<{ credential: string | null; state: "delivered" | "unavailable" }> {
		// Never store a credential in an idempotency response. A lost response requires explicit rotation.
		let delivered: string | null = null;
		await this.store.idempotent(identity, key, ["credential.issue", id, rotate], async (tx) => {
			const op = await this.record(identity, id, tx);
			const member = await this.store.membership(tx, identity.principalId, op.slug, true);
			requireCapability(member.role, "sandbox.credentials.rotate");
			const [locked] = await tx<
				{ credential_delivery: string }[]
			>`SELECT credential_delivery FROM platform_provisioning_operations WHERE id=${id} FOR UPDATE`;
			if (!rotate && locked?.credential_delivery !== "available") return { state: "unavailable" };
			const instance = (await tx.instances.forProject(op.logical_project_id)).find(
				(row) => row.environment === "sandbox" && row.lifecycleStatus === "active",
			);
			if (!instance)
				throw new MerchantError("SANDBOX_NOT_READY", "Finish sandbox provisioning first.", 409);
			const credential = generateProjectApiCredential("sandbox", "full");
			// The database clock, like `created_at`: a host clock running behind it would break the
			// `revoked_at >= created_at` check and fail the rotation.
			await tx`UPDATE platform_project_api_credentials SET revoked_at=clock_timestamp() WHERE project_instance_id=${instance.id} AND access=${credential.access} AND revoked_at IS NULL`;
			await tx`INSERT INTO platform_project_api_credentials(id,project_instance_id,audience,access,secret_verifier) VALUES(${credential.credentialId},${instance.id},'billing_api',${credential.access},${credential.secretVerifier})`;
			await tx`UPDATE platform_provisioning_operations SET credential_delivery='delivered' WHERE id=${id}`;
			await this.store.audit(
				tx,
				identity.principalId,
				op.organization_id,
				rotate ? "credential.rotated" : "credential.issued",
				instance.id,
				{ environment: "sandbox", access: credential.access },
			);
			delivered = credential.token;
			return { state: "delivered" };
		});
		return { credential: delivered, state: delivered ? "delivered" : "unavailable" };
	}
}
