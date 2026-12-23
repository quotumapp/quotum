import { isKnownRemoteErrorCode, sanitizeMcpResultValue } from "../mcp/results";
import { billingOperation, type MerchantBillingPort } from "../platform/application/billing-port";
import type { BillingFetch } from "../sdk/client";
import { hasUnstorableText, urlHasEncodedNul } from "../shared/input-bounds";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizePagination(value: unknown): Record<string, unknown> | undefined {
	if (!isRecord(value)) return undefined;
	const nextCursor = value.nextCursor;
	if (nextCursor === null || typeof nextCursor === "string") return { nextCursor };
	return undefined;
}

function sanitizeErrorEnvelope(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) {
		return {
			code: "BILLING_API_UNAVAILABLE",
			message: "The billing API could not be reached or returned an unreadable response.",
		};
	}
	const code = typeof value.code === "string" ? value.code : "";
	if (!isKnownRemoteErrorCode(code)) {
		return {
			code: "BILLING_API_UNAVAILABLE",
			message: "The billing API could not be reached or returned an unreadable response.",
		};
	}
	const message =
		typeof value.message === "string"
			? (sanitizeMcpResultValue(value.message) as string).slice(0, 500)
			: "Billing request failed";
	return { code, message };
}

function sanitizeResponseBody(
	body: unknown,
	options: { includeEmail: boolean; includeMetadata: boolean },
): unknown {
	if (isRecord(body) && body.success === true && "data" in body) {
		const sanitized: Record<string, unknown> = {
			success: true,
			data: sanitizeMcpResultValue(body.data, options),
		};
		if ("pagination" in body) {
			const pagination = sanitizePagination(body.pagination);
			if (pagination !== undefined) sanitized.pagination = pagination;
		}
		if ("meta" in body) sanitized.meta = sanitizeMcpResultValue(body.meta, options);
		return sanitized;
	}
	if (isRecord(body) && body.success === false && "error" in body) {
		return { success: false, error: sanitizeErrorEnvelope(body.error) };
	}
	return sanitizeMcpResultValue(body, options);
}

/** Called only through the MCP request allowlist; authority comes from the verified grant. */
export function createMcpPortFetch(input: {
	port: MerchantBillingPort;
	projectInstanceId: string;
	principalId: string;
	includeEmail?: boolean;
	includeMetadata?: boolean;
}): BillingFetch {
	const redaction = {
		includeEmail: input.includeEmail === true,
		includeMetadata: input.includeMetadata === true,
	};
	return async (resource, init) => {
		const request = new Request(resource, init);
		const url = new URL(request.url);
		// Tool arguments become path segments and query values; refuse what Postgres cannot store.
		if (urlHasEncodedNul(request.url) || hasUnstorableText([...url.searchParams]))
			return Response.json(
				{
					success: false,
					error: { code: "INVALID_REQUEST", message: "Request text must be storable." },
				},
				{ status: 400 },
			);
		const operation = billingOperation(request.method, url.pathname);
		if (!operation) throw new Error("MCP operation has no merchant port mapping");
		let result: { status: number; body: unknown };
		try {
			result = await input.port.dispatch({
				...operation,
				projectInstanceId: input.projectInstanceId,
				actor: `merchant:${input.principalId}`,
				query: Object.fromEntries(url.searchParams),
				body: request.method === "GET" ? undefined : await request.json(),
				idempotencyKey: null,
			});
		} catch {
			throw new Error("Billing port request failed");
		}
		return Response.json(sanitizeResponseBody(result.body, redaction), { status: result.status });
	};
}
