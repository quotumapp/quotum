import { AsyncLocalStorage } from "node:async_hooks";
import type { McpConsentSelection } from "./permissions";

/**
 * The wrapper parses consent fields Better Auth strips from the body and carries them only
 * through this request. No mutable module state or database handoff can widen a replay or race.
 */
const consentSelections = new AsyncLocalStorage<McpConsentSelection>();

export const EMPTY_MCP_CONSENT_SELECTION: McpConsentSelection = Object.freeze({
	permissions: Object.freeze([]),
	sandboxExecution: false,
});

export function runWithMcpConsentSelection<T>(
	selection: McpConsentSelection,
	work: () => Promise<T>,
): Promise<T> {
	return consentSelections.run(selection, work);
}

export function currentMcpConsentSelection(): McpConsentSelection | undefined {
	return consentSelections.getStore();
}
