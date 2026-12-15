import { resolve } from "node:path";
import {
	isCallExpression,
	isFunctionDeclaration,
	isNewExpression,
	isPropertyAssignment,
	isReturnStatement,
	isStringLiteralLikeNode,
	isTemplateExpression,
	isVariableDeclaration,
	type Node,
} from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";
import { paddleExistingCustomerReasons } from "../src/providers/paddle/operation-errors";
import { billingProviders } from "../src/shared/provider-capabilities";

const CODE_PATTERN = /^[A-Z][A-Z0-9_]+$/;
const WIRE_CODE_PROPERTIES = new Set(["code", "errorCode", "lastError", "failureCode", "reason"]);
const WIRE_CODE_HELPERS = new Set(["block", "stop", "postponeDiscount", "recheckDiscount"]);

/** Readiness blockers are composed from the connection kind, which is fixed by the provider list. */
const readinessKinds = ["projection", ...billingProviders] as const;
const readinessSuffixKinds: Readonly<Record<string, readonly string[]>> = {
	_VALIDATION_REQUIRED: readinessKinds,
	_EVENT_REQUIRED: billingProviders,
	_SECRET_UNAVAILABLE: readinessKinds,
	_CATALOG_REQUIRED: billingProviders,
};

/** Receipt codes whose suffix comes from a closed union declared near the template. */
const receiptPrefixValues: Readonly<Record<string, readonly string[]>> = {
	PADDLE_CUSTOMER_EXISTS_: paddleExistingCustomerReasons.map((reason) => reason.toUpperCase()),
	PADDLE_CHECKOUT_: ["NOT_FOUND", "AMBIGUOUS", "MISMATCH", "SCAN_LIMIT"],
};

/** Expands the bounded code templates; open-ended families such as `SQLSTATE_*` stay unknown. */
function expandTemplate(template: string): string[] {
	const text = template.replace(/^`|`$/g, "");
	const readiness = /^\$\{[A-Za-z_][A-Za-z0-9_]*\.toUpperCase\(\)\}(_[A-Z][A-Z0-9_]*)$/.exec(text);
	if (readiness?.[1] !== undefined) {
		const kinds = readinessSuffixKinds[readiness[1]];
		return kinds?.map((kind) => `${kind.toUpperCase()}${readiness[1]}`) ?? [];
	}
	const receipt = /^([A-Z][A-Z0-9_]*_)\$\{[^}]+\}$/.exec(text);
	if (receipt?.[1] !== undefined) {
		const values = receiptPrefixValues[receipt[1]];
		return values?.map((value) => `${receipt[1]}${value}`) ?? [];
	}
	return [];
}

function calleeName(expression: string): string {
	const parts = expression.split(/[^A-Za-z0-9_$]/).filter(Boolean);
	return parts.at(-1) ?? expression;
}

/** Inventory literal and bounded-template wire codes at their runtime declarations. */
export async function generateErrorRegistry(root: string) {
	const api = new API({ cwd: root });
	const known = new Map<string, Set<string>>();
	/** Helper arguments can repeat codes declared elsewhere; keep them only as fallbacks. */
	const fallback = new Map<string, Set<string>>();
	try {
		const config = resolve(root, "tsconfig.json");
		const snapshot = await api.updateSnapshot({ openProjects: [config] });
		try {
			const project = snapshot.getProject(config);
			if (!project) throw new Error("Cannot load API source for the error registry");
			for await (const path of new Bun.Glob("src/**/*.ts").scan(root)) {
				if (
					path.includes("/testing/") ||
					path.includes("/contracts/") ||
					path.endsWith("-responses.ts") ||
					// The MCP server is a client of the API; its tool-result codes never go on the wire.
					path.startsWith("src/mcp/") ||
					// Operator commands report to a terminal, not over HTTP.
					path.startsWith("src/composition/cli/")
				)
					continue;
				const source = await project.program.getSourceFile(resolve(root, path));
				if (!source) continue;
				function addCodeTo(target: Map<string, Set<string>>, text: string) {
					if (!CODE_PATTERN.test(text)) return;
					const locations = target.get(text) ?? new Set<string>();
					locations.add(path);
					target.set(text, locations);
				}
				function addCode(text: string) {
					addCodeTo(known, text);
				}
				function addFallbackCode(text: string) {
					addCodeTo(fallback, text);
				}
				function add(node: Node | undefined, target: "known" | "fallback" = "known") {
					if (node && isStringLiteralLikeNode(node))
						(target === "known" ? addCode : addFallbackCode)(node.text);
				}
				function addTemplate(node: Node, target: "known" | "fallback" = "known") {
					if (!isTemplateExpression(node)) return;
					for (const code of expandTemplate(node.getText(source)))
						(target === "known" ? addCode : addFallbackCode)(code);
				}
				function addTree(node: Node | undefined) {
					if (!node) return;
					add(node);
					addTemplate(node);
					node.forEachChild(addTree);
				}
				function visit(node: Node, functionName: string | null) {
					if (isNewExpression(node)) {
						const name = node.expression.getText(source);
						if (name === "MerchantError") add(node.arguments?.[0]);
						else if (name.endsWith("Error")) add(node.arguments?.[1]);
					}
					if (isPropertyAssignment(node)) {
						const name = node.name.getText(source);
						if (WIRE_CODE_PROPERTIES.has(name)) add(node.initializer);
					}
					if (isCallExpression(node)) {
						const name = calleeName(node.expression.getText(source));
						if (WIRE_CODE_HELPERS.has(name) || name.endsWith("Error"))
							for (const argument of node.arguments ?? []) {
								add(argument, "fallback");
								addTemplate(argument, "fallback");
							}
					}
					if (isVariableDeclaration(node)) {
						const name = node.name.getText(source);
						if (
							CODE_PATTERN.test(name) &&
							(name.endsWith("_REASON") ||
								name.endsWith("_CODE") ||
								name === node.initializer?.getText(source)?.replaceAll('"', "")) &&
							node.initializer !== undefined &&
							isStringLiteralLikeNode(node.initializer)
						)
							add(node.initializer);
					}
					if (isTemplateExpression(node)) addTemplate(node);
					if (isReturnStatement(node) && functionName === "failureCode") addTree(node.expression);
					const nextFunctionName = isFunctionDeclaration(node)
						? (node.name?.getText(source) ?? functionName)
						: functionName;
					node.forEachChild((child) => visit(child, nextFunctionName));
				}
				visit(source, null);
				// Constructor defaults and SQL error-code assignments have tightly bounded lexical forms.
				for (const match of source.text.matchAll(/\bcode\s*=\s*"([A-Z][A-Z0-9_]+)"/g)) {
					if (match[1] !== undefined) addCode(match[1]);
				}
				for (const match of source.text.matchAll(
					/\b(?:error_code|last_error|failure_code)\s*=\s*'([A-Z][A-Z0-9_]+)'/g,
				)) {
					if (match[1] !== undefined) addCode(match[1]);
				}
			}
			for (const [code, sources] of fallback) if (!known.has(code)) known.set(code, sources);
		} finally {
			await snapshot.dispose();
		}
	} finally {
		await api.close();
	}
	return {
		schemaVersion: 1,
		extensible: true,
		description:
			"Quotum wire error codes from error, receipt and readiness literals and their bounded templates. Runtime-generated families such as SQLSTATE_* and native Better Auth/provider codes may also appear; consumers must handle unknown codes. HTTP status and retry headers on the response remain authoritative.",
		codes: [...known]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([code, sources]) => ({ code, sources: [...sources].sort() })),
	};
}
