/**
 * The only transient values an MCP change approval may return once, to the approving browser.
 * Projection setup stays a browser handoff and is never an approval disclosure.
 */
export const changeDisclosureKinds = ["credential", "webhookSecret", "hostedUrl"] as const;
export type ChangeDisclosureKind = (typeof changeDisclosureKinds)[number];
export interface ChangeDisclosure {
	readonly kind: ChangeDisclosureKind;
	readonly value: string;
}

export interface ApprovalDisclosureInput {
	readonly registry: "billing" | "management";
	readonly action: string;
	readonly previewBody: unknown;
	readonly result: { readonly status: number; readonly body: unknown };
	readonly disclosure: ChangeDisclosure;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isChangeDisclosureKind(value: unknown): value is ChangeDisclosureKind {
	return value === "credential" || value === "webhookSecret" || value === "hostedUrl";
}

function isSafeHostedUrl(value: string): boolean {
	if (value.length === 0 || value.length > 16_384 || !value.startsWith("https://")) return false;
	for (const character of value) {
		const code = character.codePointAt(0) ?? 0;
		if (
			code <= 0x1f ||
			(code >= 0x7f && code <= 0x9f) ||
			character === "\\" ||
			/\s/u.test(character)
		)
			return false;
	}
	try {
		const url = new URL(value);
		return (
			url.protocol === "https:" &&
			url.hostname.length > 0 &&
			url.username === "" &&
			url.password === ""
		);
	} catch {
		return false;
	}
}

/** Parse an adapter-supplied transient value before any persisted-row binding work. */
export function parseApprovalDisclosure(value: unknown): ChangeDisclosure | undefined {
	if (!isRecord(value) || !isChangeDisclosureKind(value.kind)) return undefined;
	const disclosure = value.value;
	if (typeof disclosure !== "string" || disclosure.length === 0 || disclosure.length > 16_384)
		return undefined;
	if (value.kind === "hostedUrl" && !isSafeHostedUrl(disclosure)) return undefined;
	return { kind: value.kind, value: disclosure };
}

function successData(body: unknown): Record<string, unknown> | undefined {
	if (!isRecord(body) || body.success !== true || !isRecord(body.data)) return undefined;
	return body.data;
}

function credentialDisclosureAllowed(previewBody: unknown, data: Record<string, unknown>): boolean {
	if (!isRecord(previewBody) || Object.keys(previewBody).length !== 1) return false;
	const access = previewBody.access;
	if (access !== "full" && access !== "read_only") return false;
	return Object.keys(data).length === 1 && data.access === access;
}

function webhookDisclosureAllowed(
	action: string,
	previewBody: unknown,
	data: Record<string, unknown>,
) {
	if (
		!isRecord(previewBody) ||
		(action !== "webhooks.endpoints.create" && action !== "webhooks.endpoints.rotate-secret")
	)
		return false;
	return (
		data.duplicate === false &&
		data.secret === null &&
		data.secretDisclosed === false &&
		isRecord(data.endpoint)
	);
}

type CommercialHostedResultKind = "checkout" | "payment_setup";

function commercialHostedKind(previewBody: unknown): CommercialHostedResultKind | undefined {
	if (!isRecord(previewBody) || !isRecord(previewBody.intent)) return undefined;
	const intent = previewBody.intent;
	if (Object.hasOwn(intent, "successUrl") || Object.hasOwn(intent, "cancelUrl")) return undefined;
	switch (intent.kind) {
		case "checkout_plan":
		case "checkout_product":
			return intent.uiMode === undefined || intent.uiMode === "hosted" ? "checkout" : undefined;
		case "setup_payment":
			return "payment_setup";
		default:
			return undefined;
	}
}

function commercialDisclosureAllowed(previewBody: unknown, data: Record<string, unknown>): boolean {
	const expected = commercialHostedKind(previewBody);
	if (expected === undefined || data.kind !== expected) return false;
	if (expected === "checkout")
		return (
			data.duplicate === false &&
			!Object.hasOwn(data, "url") &&
			!Object.hasOwn(data, "clientSecret")
		);
	return (
		data.reused === false &&
		!Object.hasOwn(data, "url") &&
		!Object.hasOwn(data, "sessionId") &&
		!Object.hasOwn(data, "clientSecret")
	);
}

/** Whether this exact action, stored preview and successful result may carry the disclosure. */
export function disclosureMatchesApproval(input: ApprovalDisclosureInput): boolean {
	if (
		!Number.isInteger(input.result.status) ||
		input.result.status < 200 ||
		input.result.status > 299
	)
		return false;
	const data = successData(input.result.body);
	if (data === undefined) return false;
	switch (input.disclosure.kind) {
		case "credential":
			return (
				input.registry === "management" &&
				input.action === "credentials.rotate" &&
				credentialDisclosureAllowed(input.previewBody, data)
			);
		case "webhookSecret":
			return (
				input.registry === "billing" &&
				webhookDisclosureAllowed(input.action, input.previewBody, data)
			);
		case "hostedUrl":
			return (
				input.registry === "billing" &&
				input.action === "commercial.execute" &&
				commercialDisclosureAllowed(input.previewBody, data)
			);
	}
}
