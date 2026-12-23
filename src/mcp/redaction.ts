export interface McpResultRedactionOptions {
	includeEmail?: boolean;
	includeMetadata?: boolean;
}

const pollutionKeys = new Set([
	"proto",
	"constructor",
	"prototype",
	"definegetter",
	"definesetter",
	"lookupgetter",
	"lookupsetter",
	"tostring",
	"tolocalestring",
	"valueof",
	"hasownproperty",
	"isprototypeof",
	"propertyisenumerable",
]);

const sensitiveTokens = new Set([
	"secret",
	"secrets",
	"password",
	"passwords",
	"passwd",
	"pwd",
	"passphrase",
	"passphrases",
	"credential",
	"credentials",
	"authorization",
	"auth",
	"authenticate",
	"oauth",
	"cookie",
	"cookies",
	"token",
	"tokens",
	"bearer",
	"jwt",
	"header",
	"headers",
	"signature",
	"signatures",
	"payload",
	"payloads",
	"request",
	"requests",
	"result",
	"results",
	"body",
	"bodies",
]);

const sensitiveJoinedKeys = new Set([
	"apikey",
	"privatekey",
	"signingkey",
	"accesskey",
	"secretkey",
	"sessionkey",
	"idempotencykey",
	"provideridempotencykey",
	"requesthash",
	"connectionversionid",
	"provideraccountid",
	"previewtoken",
]);

const keyPrefixes = new Set([
	"api",
	"private",
	"signing",
	"access",
	"secret",
	"session",
	"operator",
	"credential",
	"auth",
	"encryption",
	"service",
	"webhook",
	"client",
	"master",
]);

const actionableUrlTokens = new Set([
	"checkout",
	"payment",
	"payments",
	"pay",
	"portal",
	"invoice",
	"invoices",
	"setup",
	"session",
	"approve",
	"approval",
	"review",
	"hosted",
	"subscribe",
	"subscription",
]);

const suspiciousPathTokens = new Set([
	"token",
	"tokens",
	"secret",
	"secrets",
	"key",
	"apikey",
	"signature",
	"sig",
	"auth",
	"authorization",
	"access",
	"credential",
	"credentials",
	"password",
]);

function keyTokens(key: string): string[] {
	return key
		.replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
		.replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/u)
		.filter(Boolean);
}

function isPollutionKey(key: string): boolean {
	const lower = key.toLowerCase();
	if (lower === "__proto__") return true;
	return pollutionKeys.has(lower.replace(/^_+|_+$/gu, ""));
}

function isSensitiveKey(key: string): boolean {
	const tokens = keyTokens(key);
	if (sensitiveJoinedKeys.has(tokens.join(""))) return true;
	if (tokens.some((token) => sensitiveTokens.has(token))) return true;
	if (tokens.includes("idempotency") && tokens.includes("key")) return true;
	if (tokens.includes("request") && tokens.includes("hash")) return true;
	if (tokens.includes("connection") && tokens.includes("version") && tokens.includes("id"))
		return true;
	if (tokens.includes("provider") && tokens.includes("account") && tokens.includes("id")) {
		return true;
	}
	if (tokens.includes("key")) {
		const keyIndexes = tokens.flatMap((token, index) => (token === "key" ? [index] : []));
		if (
			keyIndexes.some((index) => tokens.slice(0, index).some((token) => keyPrefixes.has(token)))
		) {
			return true;
		}
	}
	return false;
}

function isEmailKey(key: string): boolean {
	const tokens = keyTokens(key);
	return tokens.includes("email") || tokens.includes("emails");
}

function isActionableKey(key: string): boolean {
	const tokens = keyTokens(key);
	const hasLinkWord = tokens.some(
		(token) => token === "url" || token === "uri" || token === "link" || token === "href",
	);
	return (
		hasLinkWord && tokens.some((token) => actionableUrlTokens.has(token) || token === "action")
	);
}

function isDestinationKey(key: string): boolean {
	const tokens = keyTokens(key);
	if (tokens.length === 1 && tokens[0] === "url") return true;
	if (!tokens.includes("url") && !tokens.includes("uri")) return false;
	return tokens.some(
		(token) =>
			token === "webhook" ||
			token === "endpoint" ||
			token === "destination" ||
			token === "callback",
	);
}

function isActionableUrl(url: URL): boolean {
	const tokens = keyTokens(`${url.hostname} ${url.pathname} ${url.hash}`);
	if (tokens.some((token) => actionableUrlTokens.has(token))) return true;
	const text = `${url.hostname}${url.pathname}${url.hash}`.toLowerCase();
	return /(?:checkout|payment|portal|invoice)/u.test(text);
}

function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function isTokenLikeSegment(segment: string): boolean {
	const decoded = safeDecode(segment);
	if (decoded === "") return false;
	const tokens = keyTokens(decoded);
	if (tokens.some((token) => suspiciousPathTokens.has(token))) return true;
	const lower = decoded.toLowerCase();
	if (lower.includes("token=") || lower.includes("secret=") || lower.includes("signature=")) {
		return true;
	}
	if (!/^[A-Za-z0-9._~-]+$/u.test(decoded)) return false;
	if (decoded.length >= 12 && /[A-Za-z]/u.test(decoded) && /\d/u.test(decoded)) return true;
	return decoded.length >= 20;
}

function sanitizeParsedUrl(url: URL, original: string, destination: boolean): string | null {
	if (isActionableUrl(url)) return null;
	const segments = url.pathname.split("/");
	const unsafePath = segments.some(isTokenLikeSegment);
	const unsafeQuery = url.search !== "";
	const unsafeFragment = url.hash !== "";
	const unsafeAuth = url.username !== "" || url.password !== "";
	if (destination) {
		if (unsafePath || unsafeQuery || unsafeFragment || unsafeAuth) return url.origin;
		return original;
	}
	if (!unsafePath && !unsafeQuery && !unsafeFragment && !unsafeAuth) return original;
	const safePath = segments
		.map((segment) => (isTokenLikeSegment(segment) ? "[redacted]" : segment))
		.join("/");
	return `${url.origin}${safePath}`;
}

function sanitizeUrlString(value: string, destination: boolean): string | null {
	const trimmed = value.trim();
	if (/^(?:javascript|data|vbscript):/iu.test(trimmed)) return null;
	if (/^https?:/iu.test(trimmed) && !/^https?:\/\//iu.test(trimmed)) return "[redacted-url]";
	if (/^\/\//u.test(trimmed)) {
		try {
			return sanitizeParsedUrl(new URL(`https:${trimmed}`), value, destination);
		} catch {
			return "[redacted-url]";
		}
	}
	if (!/^https?:\/\//iu.test(trimmed)) {
		if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) return "[redacted-url]";
		if (destination) return trimmed === "" ? value : "[redacted-url]";
		if (
			trimmed.startsWith("/") &&
			keyTokens(trimmed).some((token) => actionableUrlTokens.has(token))
		) {
			return null;
		}
		return value;
	}
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return "[redacted-url]";
	}
	return sanitizeParsedUrl(url, value, destination);
}

const embeddedUrlPattern =
	/(?:https?:[\\/]{0,2}|[a-z][a-z0-9+.-]{1,15}:\/\/|www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+|\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)[^\s<>"'`]+/giu;
const projectKeyPattern = /(?:sqpk_|sqrk_|pqpk_|pqrk_)[A-Za-z0-9_-]{43,512}/giu;
const webhookSecretPattern = /whsec_[A-Za-z0-9+/=_-]{8,512}/giu;
const providerKeyPatterns = [
	/(?<![A-Za-z0-9_-])(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{8,512}/giu,
	/(?<![A-Za-z0-9_-])pdl_(?:sdbx|live|ntfset)_[A-Za-z0-9_-]{8,512}/giu,
	/(?<![A-Za-z0-9_-])ya29\.[A-Za-z0-9_-]{16,512}/giu,
	/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}/giu,
];
const bearerPattern = /\bBearer[ \t]+([A-Za-z0-9._~+/=-]+)/giu;
const assignmentPattern =
	/(?<![A-Za-z0-9_-])(?:"|')?(?:[A-Za-z0-9_-]{0,128}(?:pass(?:word|wd|phrase)|pwd|secret|token|credential|authorization|cookie|api[ \t_-]?key|private[ \t_-]?key|signing[ \t_-]?key|client[ \t_-]?key|secret[ \t_-]?key|access[ \t_-]?key|operator[ \t_-]?key|idempotency[ \t_-]?key|request[ \t_-]?hash))(?:"|')?[ \t]{0,8}[:=][ \t]{0,8}(?:"[^"\r\n]*"|'[^'\r\n]*'|[^,;\r\n]+)/giu;

function redactPemPrivateKeys(value: string): string {
	const begin = /-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY-----/gu;
	const end = /-----END [A-Z0-9 ]{0,64}PRIVATE KEY-----/gu;
	let result = "";
	let cursor = 0;
	for (;;) {
		begin.lastIndex = cursor;
		const start = begin.exec(value);
		if (start === null) return result + value.slice(cursor);
		result += `${value.slice(cursor, start.index)}[redacted]`;
		const searchStart = start.index + start[0].length;
		const searchLimit = Math.min(value.length, searchStart + 65536);
		end.lastIndex = searchStart;
		const finish = end.exec(value);
		if (finish === null || finish.index >= searchLimit) return result;
		cursor = finish.index + finish[0].length;
	}
}

function redactBearerCredentials(value: string): string {
	return value.replace(bearerPattern, (match, credential: string) => {
		if (credential.length < 6) return match;
		const looksLikeCredential =
			/[0-9._~+/=-]/u.test(credential) ||
			credential.length >= 16 ||
			/^(?:secret|token|credential|password)$/iu.test(credential);
		return looksLikeCredential ? "[redacted]" : match;
	});
}

function sanitizeEmbeddedUrls(value: string): string {
	return value.replace(embeddedUrlPattern, (match) => {
		let core = match;
		let trailing = "";
		const trailingMatch = /[.,;:!?)\]}]+$/u.exec(core);
		if (trailingMatch !== null && trailingMatch[0].length < core.length) {
			trailing = trailingMatch[0];
			core = core.slice(0, -trailing.length);
		}
		let sanitized: string | null;
		if (core.startsWith("//")) {
			const parsed = sanitizeUrlString(`https:${core}`, false);
			sanitized = parsed === null ? null : parsed.startsWith("https:") ? parsed.slice(6) : parsed;
		} else if (/^www\./iu.test(core)) {
			const parsed = sanitizeUrlString(`https://${core}`, false);
			sanitized = parsed === null ? null : parsed.startsWith("https://") ? parsed.slice(8) : parsed;
		} else {
			sanitized = sanitizeUrlString(core, false);
		}
		if (sanitized === null || sanitized === "") return `[redacted-url]${trailing}`;
		return `${sanitized}${trailing}`;
	});
}

function sanitizeText(value: string, destination: boolean): string | null {
	const whole = sanitizeUrlString(value, destination);
	if (whole === null) return null;
	let text = redactPemPrivateKeys(whole);
	text = text.replace(projectKeyPattern, "[redacted]");
	text = text.replace(webhookSecretPattern, "[redacted]");
	for (const pattern of providerKeyPatterns) text = text.replace(pattern, "[redacted]");
	text = redactBearerCredentials(text);
	text = sanitizeEmbeddedUrls(text);
	text = text.replace(assignmentPattern, "[redacted]");
	return text;
}

function visit(
	current: unknown,
	depth: number,
	includeEmail: boolean,
	includeMetadata: boolean,
): unknown {
	if (depth > 64) return null;
	if (typeof current === "string") {
		const sanitized = sanitizeText(current, false);
		return sanitized === null ? "[redacted-url]" : sanitized;
	}
	if (Array.isArray(current)) {
		return current.map((item) => visit(item, depth + 1, includeEmail, includeMetadata));
	}
	if (typeof current !== "object" || current === null) return current;
	const result: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(current)) {
		if (isPollutionKey(key)) continue;
		const tokens = keyTokens(key);
		if (tokens.includes("metadata") && !includeMetadata) continue;
		if (!includeEmail && isEmailKey(key)) continue;
		if (isSensitiveKey(key)) continue;
		if (isActionableKey(key)) continue;
		const safeKey = sanitizeText(key, false);
		if (safeKey === null || isPollutionKey(safeKey)) continue;
		if (typeof item === "string") {
			const sanitized = sanitizeText(item, isDestinationKey(key));
			if (sanitized === null) continue;
			result[safeKey] = sanitized;
		} else {
			result[safeKey] = visit(item, depth + 1, includeEmail, includeMetadata);
		}
	}
	return result;
}

/** Sanitizes a tool result for model/host exposure without mutating the input value. */
export function redactMcpResult(value: unknown, options: McpResultRedactionOptions = {}): unknown {
	return visit(value, 0, options.includeEmail === true, options.includeMetadata === true);
}
