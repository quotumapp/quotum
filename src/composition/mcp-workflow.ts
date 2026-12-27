import type { McpReadToolDescriptor } from "../mcp/read-inventory";
import type { McpTarget } from "../mcp/target";
import type { McpWorkflowToolDescriptor, McpWorkflowTools } from "../mcp/workflow-tools";
import type { MerchantEnvironment, MerchantRole } from "../platform/contracts";
import { alwaysNeedsPickup } from "../platform/mcp/preferences";
import type { MerchantStore } from "../platform/store";
import {
	browserEntryCompact,
	browserHandoffDefinitions,
	compactDiscoveryEntry,
	discoveryCounts,
	discoveryEntryMatchesQuery,
	readToolCompact,
	readToolEntries,
	readToolList,
	readToolName,
	resolveActionForRead,
} from "./mcp-workflow-discovery";
import {
	assertDirectExecutionStatus,
	ensureResultWithinBudget,
	grantWithRole,
	isRecord,
	isRole,
	validateViewAgainstGrant,
	validGrantShape,
} from "./mcp-workflow-guards";
import {
	configuredWorkflowActions,
	type McpWorkflowActionDefinition,
} from "./mcp-workflow-metadata";
import {
	autoForAction,
	evaluateWorkflowAction,
	type McpWorkflowAuthorizationSource,
	type McpWorkflowEnvironmentAccess,
	type McpWorkflowGrant,
	type McpWorkflowPermissionSnapshot,
	workflowActionAllowedEnvironments,
	workflowMutationAvailability,
	workflowOrganizationActionAllowed,
	workflowPermissionSnapshot,
} from "./mcp-workflow-policy";
import { decorateChangeView, mutationCompact } from "./mcp-workflow-presentation";
import {
	buildPrepareChangeSchema,
	type McpWorkflowActionBranch,
	type McpWorkflowActionDetailInput,
	type McpWorkflowActionListInput,
	type McpWorkflowChangeIdInput,
	type McpWorkflowExecuteChangeInput,
	type McpWorkflowPrepareChangeInput,
	workflowActionDetailInput,
	workflowActionListInput,
	workflowChangeIdInputSchema,
	workflowChangeListInputSchema,
	workflowExecuteChangeInputSchema,
} from "./mcp-workflow-schemas";
import { runWorkflow, sanitizeWorkflowChangeView, workflowError } from "./mcp-workflow-views";

export type { McpWorkflowTools } from "../mcp/workflow-tools";
export type {
	McpWorkflowAuthorizationSource,
	McpWorkflowEnvironmentAccess,
	McpWorkflowGrant,
} from "./mcp-workflow-policy";

export type McpWorkflowReadTool = McpReadToolDescriptor;

export type McpWorkflowReadSource =
	| readonly McpWorkflowReadTool[]
	| (() => readonly McpWorkflowReadTool[]);

/** Narrow change service structurally compatible with McpChanges and easy to fake in tests. */
export interface McpWorkflowChanges {
	prepare(
		authorizationId: string,
		target: McpWorkflowTarget | undefined,
		input: {
			readonly action: string;
			readonly parameters: string[];
			readonly body: unknown;
			readonly requestKey: string;
			readonly reason: string;
			readonly replacesChangeId?: string;
		},
	): Promise<unknown>;
	get(authorizationId: string, id: string): Promise<unknown>;
	list(authorizationId: string): Promise<unknown>;
	cancel(authorizationId: string, id: string): Promise<unknown>;
	execute?(authorizationId: string, id: string, requestHash: string): Promise<unknown>;
}

export interface McpWorkflowOptions {
	readonly store: Pick<MerchantStore, "config">;
	/** Fresh grant loaded from McpAuthorizations.byId for this authenticated request. */
	readonly grant: McpWorkflowGrant;
	readonly authorizations: McpWorkflowAuthorizationSource;
	readonly tokenScopes: readonly string[];
	/** Optional typed backing service; when absent only read/browser discovery is exposed. */
	readonly changes?: McpWorkflowChanges;
	readonly managementEnabled?: boolean;
	/** Actual configured action ids or descriptors; further narrows the static registry. */
	readonly actions?: readonly (string | { readonly action: string })[];
	/** Live list or getter of read tool descriptors registered on the same server. */
	readonly readTools?: McpWorkflowReadSource;
}

export type McpWorkflowTarget = McpTarget;

function mutationBranches(
	availability: ReturnType<typeof workflowMutationAvailability>,
): McpWorkflowActionBranch[] {
	return availability.map((item) => ({
		definition: item.definition,
		environments: item.environments,
	}));
}

/**
 * Builds the per-request workflow tool family. Discovery and mutations always reload the fresh
 * grant and explicit target; mutation tools register only when the initial typed service and role
 * permit at least one action, and direct execution only with active Auto or legacy sandbox consent.
 */
export function createMcpWorkflowTools(options: McpWorkflowOptions): McpWorkflowTools {
	const { store, authorizations, tokenScopes } = options;
	const initialGrant = options.grant;
	const config = store.config;
	const readSource = options.readTools;
	const changes = options.changes;
	const configuredDefinitions = configuredWorkflowActions({
		...(options.managementEnabled === undefined
			? {}
			: { managementEnabled: options.managementEnabled }),
		...(options.actions === undefined ? {} : { actions: options.actions }),
	});
	const effectiveManagementEnabled = configuredDefinitions.some(
		(definition) => definition.management,
	);
	const configuredByName = new Map(
		configuredDefinitions.map((definition) => [definition.action, definition] as const),
	);
	const configuredMutationIds = new Set(
		configuredDefinitions.map((definition) => definition.action),
	);

	if (!validGrantShape(initialGrant)) return { descriptors: [] };
	const initialSnapshot = workflowPermissionSnapshot({
		grant: initialGrant,
		tokenScopes,
		config,
		managementEnabled: effectiveManagementEnabled,
	});
	if (!initialSnapshot.readAllowed) return { descriptors: [] };
	const initialAvailability =
		changes === undefined
			? []
			: workflowMutationAvailability(configuredDefinitions, initialSnapshot);
	const canUseMutations = changes !== undefined && initialAvailability.length > 0;
	const initialPrepare = canUseMutations
		? buildPrepareChangeSchema(mutationBranches(initialAvailability))
		: undefined;
	const autoExecutionAvailable = initialAvailability.some(
		(item) =>
			!alwaysNeedsPickup(item.definition.action) && autoForAction(initialSnapshot, item.definition),
	);
	const executeInitiallyAvailable =
		canUseMutations &&
		typeof changes?.execute === "function" &&
		(autoExecutionAvailable ||
			(initialSnapshot.sandboxExecution &&
				initialAvailability.some(
					(item) => item.definition.directExecutable && item.environments.includes("sandbox"),
				)));

	async function freshGrant(): Promise<McpWorkflowGrant> {
		const grant = await authorizations.byId(initialGrant.id);
		if (!validGrantShape(grant) || grant.id !== initialGrant.id)
			throw workflowError("MCP_AUTHORIZATION_REVOKED");
		if (grant.organizationSlug !== initialGrant.organizationSlug) throw workflowError("FORBIDDEN");
		return grant;
	}

	async function freshEnvironmentAccess(target: McpWorkflowTarget): Promise<{
		readonly grant: McpWorkflowGrant;
		readonly role: MerchantRole;
		readonly access: McpWorkflowEnvironmentAccess;
	}> {
		const fresh = await freshGrant();
		const access = await authorizations.target(initialGrant.id, {
			projectKey: target.projectKey,
			environment: target.environment,
		});
		if (!isRecord(access) || !validGrantShape(access.grant))
			throw workflowError("CONTEXT_UNAVAILABLE");
		const grant = access.grant;
		if (grant.id !== initialGrant.id || grant.organizationSlug !== initialGrant.organizationSlug)
			throw workflowError("CONTEXT_UNAVAILABLE");
		const scope = access.scope;
		if (
			!isRecord(scope) ||
			(scope.kind !== undefined && scope.kind !== "merchant") ||
			scope.organizationSlug !== fresh.organizationSlug ||
			scope.projectKey !== target.projectKey ||
			scope.environment !== target.environment
		)
			throw workflowError("CONTEXT_UNAVAILABLE");
		const accessRole = isRecord(access.member) ? access.member.role : undefined;
		const role = accessRole === undefined ? grant.member.role : accessRole;
		if (!isRole(role)) throw workflowError("CONTEXT_UNAVAILABLE");
		if (role !== fresh.member.role) throw workflowError("FORBIDDEN");
		return { grant: fresh, role, access };
	}

	function snapshotFor(
		grant: McpWorkflowGrant,
		role?: MerchantRole,
		instanceId?: string,
		targetEnvironment?: MerchantEnvironment,
	): McpWorkflowPermissionSnapshot {
		const normalized = role === undefined ? grant : grantWithRole(grant, role);
		return {
			...workflowPermissionSnapshot({
				grant: normalized,
				tokenScopes,
				config,
				managementEnabled: effectiveManagementEnabled,
			}),
			...(instanceId ? { instanceId } : {}),
			...(targetEnvironment ? { targetEnvironment } : {}),
		};
	}

	function requireRead(snapshot: McpWorkflowPermissionSnapshot): void {
		if (!snapshot.readAllowed) throw workflowError("FORBIDDEN");
	}

	function requireMutationFamily(snapshot: McpWorkflowPermissionSnapshot): void {
		requireRead(snapshot);
		if (!snapshot.writesEnabled) throw workflowError("MCP_WRITES_DISABLED");
		if (changes === undefined) throw workflowError("FORBIDDEN");
		if (workflowMutationAvailability(configuredDefinitions, snapshot).length === 0)
			throw workflowError("FORBIDDEN");
	}

	function requireFreshPolicy(input: {
		readonly definition: McpWorkflowActionDefinition;
		readonly snapshot: McpWorkflowPermissionSnapshot;
		readonly environment?: MerchantEnvironment;
		readonly body?: unknown;
	}): void {
		requireRead(input.snapshot);
		if (!input.snapshot.writesEnabled) throw workflowError("MCP_WRITES_DISABLED");
		if (changes === undefined) throw workflowError("FORBIDDEN");
		const decision = evaluateWorkflowAction({
			definition: input.definition,
			snapshot: input.snapshot,
			...(input.environment === undefined ? {} : { environment: input.environment }),
			...(input.body === undefined ? {} : { body: input.body }),
		});
		if (!decision.allowed) throw workflowError("FORBIDDEN");
	}

	const listActionsTool = {
		name: "list_quotum_actions",
		title: "List available Quotum actions",
		description:
			"Lists the typed actions available to this connection for the current role, grant, token scopes, deployment flags and optional explicit target filter. Includes permissioned mutations, captured read tools and browser handoff tasks. Prefer compact: true for initial discovery to receive a concise action index; query narrows it by a literal case-insensitive substring of action id, title or short summary. Next, call get_quotum_action for one action's exact policy, parameters and input schema before any change.",
		inputSchema: workflowActionListInput.schema,
		inputJsonSchema: workflowActionListInput.jsonSchema,
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		call: (raw: unknown) =>
			runWorkflow(async () => {
				const parsed = workflowActionListInput.schema.safeParse(raw === undefined ? {} : raw);
				if (!parsed.success) throw workflowError("INVALID_REQUEST");
				const input: McpWorkflowActionListInput = parsed.data;
				const target: McpWorkflowTarget | undefined =
					input.projectKey !== undefined && input.environment !== undefined
						? { projectKey: input.projectKey, environment: input.environment }
						: undefined;
				let fresh: McpWorkflowGrant;
				let snapshot: McpWorkflowPermissionSnapshot;
				if (target !== undefined) {
					const access = await freshEnvironmentAccess(target);
					fresh = access.grant;
					snapshot = snapshotFor(
						fresh,
						access.role,
						access.access.context?.projectInstanceId,
						target.environment,
					);
				} else {
					fresh = await freshGrant();
					snapshot = snapshotFor(fresh);
				}
				requireRead(snapshot);
				const tools = readToolList(readSource);
				const readEntries = readToolEntries({ tools, snapshot });
				const entries: Record<string, unknown>[] = [];
				const kind = input.kind;
				if ((kind === undefined || kind === "mutation") && changes !== undefined) {
					for (const definition of configuredDefinitions) {
						const environments =
							definition.scope === "organization"
								? []
								: workflowActionAllowedEnvironments(definition, snapshot);
						const allowed =
							definition.scope === "organization"
								? workflowOrganizationActionAllowed(definition, snapshot)
								: target === undefined
									? environments.length > 0
									: environments.includes(target.environment);
						if (!allowed) continue;
						entries.push(mutationCompact({ definition, environments, snapshot }));
					}
				}
				if (kind === undefined || kind === "read") {
					for (const tool of readEntries) {
						const name = readToolName(tool);
						if (name === null) continue;
						entries.push(readToolCompact(tool, name));
					}
				}
				if (kind === undefined || kind === "browser") {
					const reserved = new Set([
						...configuredMutationIds,
						...readEntries
							.map((tool) => readToolName(tool))
							.filter((name): name is string => name !== null),
					]);
					for (const definition of browserHandoffDefinitions({
						tools,
						grant: fresh,
						role: snapshot.role,
						tokenScopes,
						config,
						...(target === undefined ? {} : { environment: target.environment }),
					})) {
						if (reserved.has(definition.id)) continue;
						entries.push(
							browserEntryCompact({
								definition,
								snapshot,
								...(target === undefined ? {} : { environment: target.environment }),
							}),
						);
					}
				}
				const query = input.query;
				const matched =
					query === undefined
						? entries
						: entries.filter((entry) => discoveryEntryMatchesQuery(entry, query));
				const compact = input.compact === true;
				const actions = compact ? matched.map(compactDiscoveryEntry) : matched;
				return ensureResultWithinBudget({
					organizationSlug: fresh.organizationSlug,
					...(target === undefined ? {} : { target }),
					policy: {
						role: snapshot.role,
						writesEnabled: snapshot.writesEnabled,
						managementEnabled: snapshot.managementEnabled,
						sandboxExecution: snapshot.sandboxExecution,
						readAllowed: snapshot.readAllowed,
					},
					counts: discoveryCounts(actions),
					total: actions.length,
					actions,
					...(compact
						? {
								nextStep:
									"Call get_quotum_action with one action id for its exact policy, parameters and input schema before any change.",
							}
						: {}),
					note: "Follow each prepared proposal’s approval policy. Execute only when directEligible is true. Browser pickup is for the connected user. Browser entries are handoff tasks and include no live links or secrets.",
				});
			}),
	};

	const getActionTool = {
		name: "get_quotum_action",
		title: "Describe one Quotum action",
		description:
			"Returns one currently available action's exact input schema, ordered parameter names, permitted environments and permissions, live policy, impact, step-up and readiness or recovery guidance. Unavailable actions and schemas are omitted.",
		inputSchema: workflowActionDetailInput.schema,
		inputJsonSchema: workflowActionDetailInput.jsonSchema,
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		call: (raw: unknown) =>
			runWorkflow(async () => {
				const parsed = workflowActionDetailInput.schema.safeParse(raw);
				if (!parsed.success) throw workflowError("INVALID_REQUEST");
				const input: McpWorkflowActionDetailInput = parsed.data;
				const target: McpWorkflowTarget | undefined =
					input.projectKey !== undefined && input.environment !== undefined
						? { projectKey: input.projectKey, environment: input.environment }
						: undefined;
				let fresh: McpWorkflowGrant;
				let snapshot: McpWorkflowPermissionSnapshot;
				if (target !== undefined) {
					const access = await freshEnvironmentAccess(target);
					fresh = access.grant;
					snapshot = snapshotFor(
						fresh,
						access.role,
						access.access.context?.projectInstanceId,
						target.environment,
					);
				} else {
					fresh = await freshGrant();
					snapshot = snapshotFor(fresh);
				}
				requireRead(snapshot);
				const detail = await resolveActionForRead({
					configuredByName,
					changesAvailable: changes !== undefined,
					tokenScopes,
					config,
					grant: fresh,
					action: input.action,
					...(target === undefined ? {} : { target }),
					snapshot,
					tools: readToolList(readSource),
				});
				return ensureResultWithinBudget({
					organizationSlug: fresh.organizationSlug,
					...(target === undefined ? {} : { target }),
					...detail,
				});
			}),
	};

	function prepareTool() {
		if (!initialPrepare || !canUseMutations || changes === undefined) return undefined;
		const schema = initialPrepare.schema;
		return {
			name: "prepare_quotum_change",
			title: "Prepare a Quotum change",
			description:
				"Prepares one immutable typed proposal for an available billing, webhook or management action. Environment actions require projectKey and environment. Organization actions reject target fields. The response preserves requestHash, status, target and the trusted approval link for the connected user to review in the Quotum browser console.",
			inputSchema: schema,
			inputJsonSchema: initialPrepare.jsonSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: true,
			},
			call: (raw: unknown) =>
				runWorkflow(async () => {
					const parsed = schema.safeParse(raw);
					if (!parsed.success) throw workflowError("INVALID_REQUEST");
					const input: McpWorkflowPrepareChangeInput = parsed.data;
					const definition = configuredByName.get(input.change.action);
					if (definition === undefined) throw workflowError("INVALID_REQUEST");
					const body = input.change.body;
					let fresh: McpWorkflowGrant;
					let snapshot: McpWorkflowPermissionSnapshot;
					let target: McpWorkflowTarget | undefined;
					if (definition.scope === "organization") {
						if (input.projectKey !== undefined || input.environment !== undefined)
							throw workflowError("INVALID_REQUEST");
						fresh = await freshGrant();
						snapshot = snapshotFor(fresh);
					} else {
						if (input.projectKey === undefined || input.environment === undefined)
							throw workflowError("INVALID_REQUEST");
						target = { projectKey: input.projectKey, environment: input.environment };
						const access = await freshEnvironmentAccess(target);
						fresh = access.grant;
						snapshot = snapshotFor(fresh, access.role, access.access.context?.projectInstanceId);
					}
					requireFreshPolicy({
						definition,
						snapshot,
						...(target === undefined ? {} : { environment: target.environment }),
						body,
					});
					const result = await changes.prepare(fresh.id, target, {
						action: definition.action,
						parameters: input.change.parameters,
						body,
						requestKey: input.requestKey,
						reason: input.reason,
						...(input.replacesChangeId === undefined
							? {}
							: { replacesChangeId: input.replacesChangeId }),
					});
					const view = sanitizeWorkflowChangeView(result, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (view === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (view.action !== definition.action)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const scopeCheck = validateViewAgainstGrant(view, definition);
					if (scopeCheck.kind === "merchant") {
						if (
							target === undefined ||
							scopeCheck.target.projectKey !== target.projectKey ||
							scopeCheck.target.environment !== target.environment
						)
							throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					}
					return ensureResultWithinBudget(
						decorateChangeView({
							view,
							definition,
							snapshot,
						}),
					);
				}),
		};
	}

	function getChangeTool() {
		if (!canUseMutations || changes === undefined) return undefined;
		return {
			name: "get_quotum_change",
			title: "Read one Quotum change",
			description:
				"Reads one proposal or execution result created by this connection and reloads the fresh grant, live role and stored target. Rejects foreign, unavailable or unauthorized changes. Returns redacted snapshots with requestHash, status, target, directEligible, trusted approval link and practical next steps.",
			inputSchema: workflowChangeIdInputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			call: (raw: unknown) =>
				runWorkflow(async () => {
					const parsed = workflowChangeIdInputSchema.safeParse(raw);
					if (!parsed.success) throw workflowError("INVALID_REQUEST");
					const input: McpWorkflowChangeIdInput = parsed.data;
					const fresh = await freshGrant();
					const snapshot = snapshotFor(fresh);
					requireMutationFamily(snapshot);
					const result = await changes.get(fresh.id, input.id);
					const view = sanitizeWorkflowChangeView(result, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (view === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const definition = configuredByName.get(view.action);
					if (definition === undefined) throw workflowError("NOT_FOUND");
					const scopeCheck = validateViewAgainstGrant(view, definition);
					if (scopeCheck.kind === "organization") {
						requireFreshPolicy({ definition, snapshot });
						return ensureResultWithinBudget(decorateChangeView({ view, definition, snapshot }));
					}
					const access = await freshEnvironmentAccess(scopeCheck.target);
					const targetSnapshot = snapshotFor(
						access.grant,
						access.role,
						access.access.context?.projectInstanceId,
					);
					requireFreshPolicy({
						definition,
						snapshot: targetSnapshot,
						environment: scopeCheck.target.environment,
					});
					return ensureResultWithinBudget(
						decorateChangeView({
							view,
							definition,
							snapshot: targetSnapshot,
						}),
					);
				}),
		};
	}

	function listChangesTool() {
		if (!canUseMutations || changes === undefined) return undefined;
		return {
			name: "list_quotum_changes",
			title: "List Quotum changes",
			description:
				"Lists the latest proposals and execution results created by this connection with fresh grant, live role, token scope and usable target checks. Returns compact summaries with id, status, requestHash, directEligible, exact target, trusted approval link and next steps.",
			inputSchema: workflowChangeListInputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			call: (raw: unknown) =>
				runWorkflow(async () => {
					const parsed = workflowChangeListInputSchema.safeParse(raw === undefined ? {} : raw);
					if (!parsed.success) throw workflowError("INVALID_REQUEST");
					const fresh = await freshGrant();
					const snapshot = snapshotFor(fresh);
					requireMutationFamily(snapshot);
					const result = await changes.list(fresh.id);
					if (!Array.isArray(result)) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const entries: Record<string, unknown>[] = [];
					for (const rawItem of result.slice(0, 50)) {
						const view = sanitizeWorkflowChangeView(rawItem, {
							origin: config.origin,
							organizationSlug: fresh.organizationSlug,
							includeSnapshots: false,
						});
						if (view === null) continue;
						const definition = configuredByName.get(view.action);
						if (definition === undefined) continue;
						let scopeCheck: ReturnType<typeof validateViewAgainstGrant>;
						try {
							scopeCheck = validateViewAgainstGrant(view, definition);
						} catch {
							continue;
						}
						let snapshotForEntry = snapshot;
						if (scopeCheck.kind === "organization") {
							if (!workflowOrganizationActionAllowed(definition, snapshot)) continue;
						} else {
							try {
								const access = await freshEnvironmentAccess(scopeCheck.target);
								snapshotForEntry = snapshotFor(
									access.grant,
									access.role,
									access.access.context?.projectInstanceId,
								);
							} catch {
								continue;
							}
							const decision = evaluateWorkflowAction({
								definition,
								snapshot: snapshotForEntry,
								environment: scopeCheck.target.environment,
							});
							if (!decision.allowed) continue;
						}
						const decorated = decorateChangeView({
							view,
							definition,
							snapshot: snapshotForEntry,
						});
						entries.push({ ...decorated });
					}
					return ensureResultWithinBudget({
						changes: entries,
						count: entries.length,
						nextSteps: [
							"Use get_quotum_change with a change id to read the redacted review snapshot or result.",
							"The connected user approves or rejects pending proposals in the Quotum browser console.",
						],
					});
				}),
		};
	}

	function cancelChangeTool() {
		if (!canUseMutations || changes === undefined) return undefined;
		return {
			name: "cancel_quotum_change",
			title: "Cancel a Quotum change",
			description:
				"Withdraws one pending proposal created by this connection after reloading the fresh grant, role, token and target policy. Applied changes cannot be undone here. Unavailable or unauthorized changes are rejected before any withdrawal attempt.",
			inputSchema: workflowChangeIdInputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			call: (raw: unknown) =>
				runWorkflow(async () => {
					const parsed = workflowChangeIdInputSchema.safeParse(raw);
					if (!parsed.success) throw workflowError("INVALID_REQUEST");
					const input: McpWorkflowChangeIdInput = parsed.data;
					const fresh = await freshGrant();
					const snapshot = snapshotFor(fresh);
					requireMutationFamily(snapshot);
					const preflight = await changes.get(fresh.id, input.id);
					const preflightView = sanitizeWorkflowChangeView(preflight, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (preflightView === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const definition = configuredByName.get(preflightView.action);
					if (definition === undefined) throw workflowError("NOT_FOUND");
					const preflightScope = validateViewAgainstGrant(preflightView, definition);
					if (preflightScope.kind === "organization") {
						requireFreshPolicy({ definition, snapshot });
					} else {
						const access = await freshEnvironmentAccess(preflightScope.target);
						const targetSnapshot = snapshotFor(
							access.grant,
							access.role,
							access.access.context?.projectInstanceId,
						);
						requireFreshPolicy({
							definition,
							snapshot: targetSnapshot,
							environment: preflightScope.target.environment,
						});
					}
					const result = await changes.cancel(fresh.id, input.id);
					const view = sanitizeWorkflowChangeView(result, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (view === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (view.action !== definition.action)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const scopeCheck = validateViewAgainstGrant(view, definition);
					if (scopeCheck.kind === "organization") {
						return ensureResultWithinBudget(decorateChangeView({ view, definition, snapshot }));
					}
					const access = await freshEnvironmentAccess(scopeCheck.target);
					const targetSnapshot = snapshotFor(
						access.grant,
						access.role,
						access.access.context?.projectInstanceId,
					);
					return ensureResultWithinBudget(
						decorateChangeView({ view, definition, snapshot: targetSnapshot }),
					);
				}),
		};
	}

	function executeChangeTool() {
		if (!executeInitiallyAvailable || changes === undefined) return undefined;
		const service = changes;
		const executeMethod = service.execute;
		if (typeof executeMethod !== "function") return undefined;
		const execute = executeMethod.bind(service);
		return {
			name: "execute_quotum_change",
			title: "Execute a prepared change with Auto permission",
			description:
				"Executes an eligible prepared proposal with its id and full 64-character lowercase requestHash. Requires directEligible true, live permission and explicit Auto or sandbox execution consent. Never open approval or pickup links yourself.",
			inputSchema: workflowExecuteChangeInputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: autoExecutionAvailable,
				idempotentHint: true,
				openWorldHint: autoExecutionAvailable,
			},
			call: (raw: unknown) =>
				runWorkflow(async () => {
					const parsed = workflowExecuteChangeInputSchema.safeParse(raw);
					if (!parsed.success) throw workflowError("INVALID_REQUEST");
					const input: McpWorkflowExecuteChangeInput = parsed.data;
					const fresh = await freshGrant();
					const snapshot = snapshotFor(fresh);
					requireRead(snapshot);
					if (!snapshot.writesEnabled) throw workflowError("MCP_WRITES_DISABLED");
					if (!snapshot.sandboxExecution && !snapshot.auto) throw workflowError("FORBIDDEN");
					const preflight = await changes.get(fresh.id, input.id);
					const preflightView = sanitizeWorkflowChangeView(preflight, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (preflightView === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (preflightView.id !== input.id)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (preflightView.requestHash !== input.requestHash)
						throw workflowError("INVALID_REQUEST");
					const definition = configuredByName.get(preflightView.action);
					if (!definition) throw workflowError("FORBIDDEN");
					const scope = validateViewAgainstGrant(preflightView, definition);
					let targetSnapshot = snapshot;
					if (scope.kind === "merchant") {
						const access = await freshEnvironmentAccess(scope.target);
						targetSnapshot = snapshotFor(
							access.grant,
							access.role,
							access.access.context?.projectInstanceId,
						);
					}
					const decision = evaluateWorkflowAction({
						definition,
						snapshot: targetSnapshot,
						...(scope.kind === "merchant" ? { environment: scope.target.environment } : {}),
					});
					if (
						!decision.allowed ||
						(!decision.directExecutionAllowed && !autoForAction(targetSnapshot, definition))
					)
						throw workflowError("FORBIDDEN");
					assertDirectExecutionStatus("preflight", preflightView);
					const result = await execute(fresh.id, input.id, input.requestHash);
					const view = sanitizeWorkflowChangeView(result, {
						origin: config.origin,
						organizationSlug: fresh.organizationSlug,
					});
					if (view === null) throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (view.id !== input.id || view.requestHash !== input.requestHash)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					if (view.action !== definition.action)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					const resultScope = validateViewAgainstGrant(view, definition);
					if (
						resultScope.kind !== scope.kind ||
						(scope.kind === "merchant" &&
							(resultScope.kind !== "merchant" ||
								resultScope.target.projectKey !== scope.target.projectKey ||
								resultScope.target.environment !== scope.target.environment))
					)
						throw workflowError("BILLING_CONFIGURATION_UNAVAILABLE");
					assertDirectExecutionStatus("result", view);
					return ensureResultWithinBudget(
						decorateChangeView({ view, definition, snapshot: targetSnapshot }),
					);
				}),
		};
	}

	const tools: McpWorkflowToolDescriptor[] = [];
	for (const candidate of [
		listActionsTool,
		getActionTool,
		prepareTool(),
		getChangeTool(),
		listChangesTool(),
		cancelChangeTool(),
		executeChangeTool(),
	]) {
		if (candidate !== undefined) tools.push(candidate);
	}
	return { descriptors: tools };
}
