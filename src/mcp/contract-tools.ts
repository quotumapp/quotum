import { type McpServer, ResourceNotFoundError } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ContractStore, contractDocuments } from "./contracts";
import type { RecordMcpRead } from "./read-inventory";
import { type DiagnosticLog, runTool } from "./results";

const readOnly = { readOnlyHint: true, openWorldHint: false } as const;

const documentDescriptions = {
	"errors.json":
		"Every literal error code the API can return, with the source files that raise it.",
	"provider-capabilities.json":
		"Current Quotum support and dated future-feasibility assessments for Apple, Google Play, Stripe and Paddle, with conditions, test evidence and public provider sources.",
	"projection-delivery.schema.json":
		"JSON Schema of the signed billing_state_v1 delivery a projection receiver gets.",
	"projection-delivery.examples.json":
		"Example projection deliveries: Stripe subscription purchase, renewal, refund, cancellation and trial, one-time purchase and refund, App Store and Google Play purchases, and a usage snapshot.",
} as const;

/** Lookups over the generated contract shipped next to the server; they never call the API. */
export function registerContractTools(
	server: McpServer,
	{ contracts, log }: { contracts: ContractStore; log: DiagnosticLog },
	recordRead?: RecordMcpRead,
): void {
	const findSchema = z.object({
		query: z.string().max(200).optional(),
		tag: z.string().min(1).max(64).optional(),
		limit: z.number().int().min(1).max(100).default(25),
	});
	const findMetadata = {
		title: "Find /v1 API operations",
		description:
			"Searches the generated OpenAPI contract for trusted-backend (/v1) operations by path or operationId substring, optionally by tag. Returns operationId, method, path and tags; pass an operationId to get_api_operation for the schemas.",
	};
	recordRead?.({
		name: "find_api_operations",
		...findMetadata,
		inputSchema: findSchema,
	});
	server.registerTool(
		"find_api_operations",
		{
			...findMetadata,
			inputSchema: findSchema,
			annotations: readOnly,
		},
		(filter) => runTool(() => contracts.findOperations(filter), log),
	);

	const getSchema = z.object({ operationId: z.string().min(1).max(200) });
	const getMetadata = {
		title: "One /v1 API operation",
		description:
			"The full OpenAPI operation for an operationId: parameters, required headers, request body and every response, plus each component they reference (schemas, shared error responses and parameters), keyed by `$ref`. Use this instead of reading the whole contract.",
	};
	recordRead?.({
		name: "get_api_operation",
		...getMetadata,
		inputSchema: getSchema,
	});
	server.registerTool(
		"get_api_operation",
		{
			...getMetadata,
			inputSchema: getSchema,
			annotations: readOnly,
		},
		({ operationId }) =>
			runTool(
				async () =>
					(await contracts.getOperation(operationId)) ?? {
						found: false,
						hint: "Unknown operationId. Use find_api_operations to list the available ones.",
					},
				log,
			),
	);

	for (const name of contractDocuments) {
		const uri = `quotum://contracts/v1/${name}`;
		server.registerResource(
			name,
			uri,
			{ title: name, description: documentDescriptions[name], mimeType: "application/json" },
			async (requested) => {
				try {
					return {
						contents: [
							{
								uri: requested.href,
								mimeType: "application/json",
								text: await contracts.readDocument(name),
							},
						],
					};
				} catch (error) {
					log(`contract read failed: ${error instanceof Error ? error.message : "unknown"}`);
					throw new ResourceNotFoundError(requested.href, "The contract document is unavailable");
				}
			},
		);
	}
}
