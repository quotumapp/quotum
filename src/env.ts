import { isIP } from "node:net";
import { z } from "zod";
import { loadPostgresSettings, type PostgresSettings } from "./db/settings";
import { type BillingLogLevel, billingLogLevelSchema } from "./observability/log-level";
import { type ErasureKeyring, erasureKeyFromBase64 } from "./shared/erasure-digest";
import { MAX_POLL_INTERVAL_MS } from "./shared/poll-interval";
import { type DestinationPolicy, parseAllowedNetworks } from "./shared/safe-http";
import { loadWorkerSettings, type WorkerSettings } from "./workers/settings";

export { loadPostgresSettings } from "./db/settings";

export type AppleEnvironmentName = "sandbox" | "production";
export type BillingRuntimeEnvironment = "development" | "test" | "production";
export type BillingAuthMode = "api_key" | "gateway";

export interface BillingRateLimitEnv {
	windowMs: number;
	verifyLimit: number;
	webhookLimit: number;
	adminLimit: number;
	meteringLimit: number;
	trustProxyHeaders: boolean;
}

/** Customer erasure settings, present only when an erasure key is configured. */
export interface ErasureEnv {
	keyring: ErasureKeyring;
	/** How long a tombstone keeps the erased billing account id from being created again. */
	tombstoneDays: number;
}

export const erasureTombstoneDaysDefault = 30;
export const erasureTombstoneDaysMin = 7;
export const erasureTombstoneDaysMax = 365;

export interface SentryEnv {
	dsn: string | null;
	environment: string;
	release: string | null;
	enableLogs: boolean;
	tracesSampleRate: number;
	logLevel: "info" | "warn" | "error";
	captureExpectedErrors: boolean;
}

export interface AppleBillingEnv {
	/** Non-secret connection external_identity; never used for event matching. */
	accountIdentity?: string | null;
	bundleId: string;
	appAppleId: number | null;
	issuerId: string;
	keyId: string;
	privateKey: string;
	environment: AppleEnvironmentName;
	enableOnlineChecks: boolean;
	rootCertificatesDir: string | null;
}

export interface GooglePlayBillingEnv {
	/** Non-secret connection external_identity; never used for event matching. */
	accountIdentity?: string | null;
	packageName: string;
	serviceAccountJson: string | null;
	serviceAccountKeyFile: string | null;
	obfuscatedAccountIdSecret: string;
	previousObfuscatedAccountIdSecrets: string[];
	rtdnAudience: string | null;
	rtdnServiceAccountEmail: string | null;
	rtdnAuthorizedParty: string | null;
	enablePublisherMutations: boolean;
}

export interface StripeBillingEnv {
	versionId?: string;
	/** Non-secret connection external_identity; never used for event matching. */
	accountIdentity?: string | null;
	connectedAccountId?: string;
	connectedAccountLivemode?: boolean;
	secretKey: string;
	webhookSecret: string;
	checkoutSuccessUrl: string;
	checkoutCancelUrl: string;
	portalReturnUrl: string;
	allowedReturnOrigins?: string[];
	taxMode?: "disabled" | "test" | "registered";
	integrationIdentifier?: string;
}

export interface BillingEnv extends PostgresSettings, WorkerSettings {
	logLevel?: BillingLogLevel;
	postgresUri: string;
	postgresPreparedStatements: boolean;
	authMode: BillingAuthMode;
	operatorApiKey: string | null;
	trustGatewayProjectHeader: boolean;
	runtimeEnvironment: BillingRuntimeEnvironment;
	workerId: string;
	workerPollIntervalMs: number;
	projectionSyncMaxAttempts: number;
	/** Attempts per outbound webhook delivery before it fails for good; defaults to 12 (about 34 hours). */
	eventDeliveryMaxAttempts?: number;
	/** Days recorded outbound events are kept for replay; defaults to 30. */
	eventRetentionDays?: number;
	storeEventReplayMaxAttempts: number;
	storeEventReplayPollIntervalMs: number;
	subscriptionReconciliationMaxAttempts: number;
	subscriptionReconciliationPollIntervalMs: number;
	providerReconciliationStaleAfterMs: number;
	meteringMaintenancePollIntervalMs: number;
	/** Runs the usage partition upkeep job; defaults to true. */
	usagePartitionUpkeep?: boolean;
	/** Verifies Stripe write permissions during connection validation; defaults to true. */
	invoiceProjects?: string[];
	stripeWritePermissionProbes?: boolean;
	rateLimit: BillingRateLimitEnv;
	sentry: SentryEnv;
	/**
	 * Operator-approved private networks for projection receivers, present only when configured.
	 * Composition accepts it only for a headless deployment.
	 */
	projectionReceivers?: DestinationPolicy;
	/** Present only when `BILLING_ERASURE_KEY_ID` and its key are configured. */
	erasure?: ErasureEnv;
}

const envSchema = z.object({
	BILLING_LOG_LEVEL: billingLogLevelSchema,
	POSTGRES_URI: requiredString("POSTGRES_URI"),
	BILLING_POSTGRES_PREPARED_STATEMENTS: z.enum(["true", "false"]).default("true"),
	BILLING_OPERATOR_API_KEY: optionalString(),
	BILLING_AUTH_MODE: z.enum(["api_key", "gateway"]).default("api_key"),
	BILLING_TRUST_GATEWAY_PROJECT_HEADER: z.enum(["true", "false"]).default("false"),
	BILLING_ENV: z.enum(["development", "test", "production"]).default("production"),
	BILLING_WORKER_ID: z.string().trim().min(1).optional(),
	BILLING_WORKER_POLL_INTERVAL_MS: pollIntervalString("BILLING_WORKER_POLL_INTERVAL_MS").default(
		"5000",
	),
	BILLING_PROJECTION_SYNC_MAX_ATTEMPTS: positiveIntegerString(
		"BILLING_PROJECTION_SYNC_MAX_ATTEMPTS",
	).default("10"),
	BILLING_EVENT_DELIVERY_MAX_ATTEMPTS: positiveIntegerString(
		"BILLING_EVENT_DELIVERY_MAX_ATTEMPTS",
	).default("12"),
	BILLING_EVENT_RETENTION_DAYS: positiveIntegerString("BILLING_EVENT_RETENTION_DAYS").default("30"),
	BILLING_STORE_EVENT_REPLAY_MAX_ATTEMPTS: positiveIntegerString(
		"BILLING_STORE_EVENT_REPLAY_MAX_ATTEMPTS",
	).default("10"),
	BILLING_STORE_EVENT_REPLAY_POLL_INTERVAL_MS: pollIntervalString(
		"BILLING_STORE_EVENT_REPLAY_POLL_INTERVAL_MS",
	).default("5000"),
	BILLING_SUBSCRIPTION_RECONCILIATION_POLL_INTERVAL_MS: pollIntervalString(
		"BILLING_SUBSCRIPTION_RECONCILIATION_POLL_INTERVAL_MS",
	).default("60000"),
	BILLING_SUBSCRIPTION_RECONCILIATION_MAX_ATTEMPTS: positiveIntegerString(
		"BILLING_SUBSCRIPTION_RECONCILIATION_MAX_ATTEMPTS",
	).default("10"),
	BILLING_PROVIDER_RECONCILIATION_STALE_AFTER_MS: positiveIntegerString(
		"BILLING_PROVIDER_RECONCILIATION_STALE_AFTER_MS",
	).default("21600000"),
	BILLING_METERING_MAINTENANCE_POLL_INTERVAL_MS: pollIntervalString(
		"BILLING_METERING_MAINTENANCE_POLL_INTERVAL_MS",
	).default("60000"),
	BILLING_PROJECTION_ALLOWED_NETWORKS: optionalString(),
	BILLING_PROJECTION_ALLOW_INSECURE_HTTP: z.enum(["true", "false"]).default("false"),
	BILLING_ERASURE_KEY_ID: optionalString(),
	BILLING_ERASURE_KEY_BASE64: optionalString(),
	BILLING_ERASURE_PREVIOUS_KEY_ID: optionalString(),
	BILLING_ERASURE_PREVIOUS_KEY_BASE64: optionalString(),
	BILLING_ERASURE_TOMBSTONE_DAYS: positiveIntegerString("BILLING_ERASURE_TOMBSTONE_DAYS").default(
		String(erasureTombstoneDaysDefault),
	),
	BILLING_USAGE_PARTITION_UPKEEP: z.enum(["true", "false"]).default("true"),
	BILLING_INVOICE_PROJECTS: z.string().optional(),
	BILLING_STRIPE_WRITE_PERMISSION_PROBES: z.enum(["true", "false"]).default("true"),
	BILLING_RATE_LIMIT_WINDOW_MS: positiveIntegerString("BILLING_RATE_LIMIT_WINDOW_MS").default(
		"60000",
	),
	BILLING_VERIFY_RATE_LIMIT_PER_WINDOW: positiveIntegerString(
		"BILLING_VERIFY_RATE_LIMIT_PER_WINDOW",
	).default("120"),
	BILLING_WEBHOOK_RATE_LIMIT_PER_WINDOW: positiveIntegerString(
		"BILLING_WEBHOOK_RATE_LIMIT_PER_WINDOW",
	).default("600"),
	BILLING_ADMIN_RATE_LIMIT_PER_WINDOW: positiveIntegerString(
		"BILLING_ADMIN_RATE_LIMIT_PER_WINDOW",
	).default("60"),
	BILLING_METERING_RATE_LIMIT_PER_WINDOW: positiveIntegerString(
		"BILLING_METERING_RATE_LIMIT_PER_WINDOW",
	).default("6000"),
	BILLING_TRUST_PROXY_HEADERS: z.enum(["true", "false"]).default("false"),
	SENTRY_DSN: z.string().optional(),
	SENTRY_ENVIRONMENT: optionalString().refine(
		(value) => value === undefined || /^[^\s/]{1,64}$/.test(value),
		{ message: "SENTRY_ENVIRONMENT must be at most 64 characters without whitespace or /" },
	),
	SENTRY_RELEASE: optionalString(),
	BUILD_VERSION: optionalString(),
	SENTRY_ENABLE_LOGS: z.enum(["true", "false"]).default("true"),
	SENTRY_TRACES_SAMPLE_RATE: sampleRateString("SENTRY_TRACES_SAMPLE_RATE").default("0.01"),
	SENTRY_LOG_LEVEL: z.enum(["info", "warn", "error"]).default("warn"),
	SENTRY_CAPTURE_EXPECTED_ERRORS: z.enum(["true", "false"]).default("false"),
});

export function loadEnv(source: Record<string, string | undefined> = process.env): BillingEnv {
	if (source.BILLING_PROJECT_RUNTIME_JSON !== undefined) {
		throw new Error(
			"BILLING_PROJECT_RUNTIME_JSON has been removed; configure integrations through the web",
		);
	}
	if (source.BILLING_PROJECTS_JSON !== undefined) {
		throw new Error(
			"BILLING_PROJECTS_JSON has been removed; use web onboarding and database-owned connections",
		);
	}
	if (source.BILLING_PROJECTION_ADAPTER !== undefined) {
		throw new Error(
			"BILLING_PROJECTION_ADAPTER has been removed; configure project projectionUrl and projectionSecret",
		);
	}

	const parsed = envSchema.parse(source);

	const sentry = parseSentryEnv(parsed, source);
	const authMode = parsed.BILLING_AUTH_MODE;
	const trustGatewayProjectHeader = parsed.BILLING_TRUST_GATEWAY_PROJECT_HEADER === "true";
	if (authMode === "gateway" && !trustGatewayProjectHeader) {
		throw new Error(
			"BILLING_TRUST_GATEWAY_PROJECT_HEADER must be true when BILLING_AUTH_MODE is gateway",
		);
	}
	const operatorApiKey = parseOperatorApiKey(parsed.BILLING_OPERATOR_API_KEY);
	if (parsed.BILLING_ENV === "production") {
		assertProductionOperatorApiKey(operatorApiKey);
	}
	const projectionReceivers = parseProjectionReceivers(
		parsed.BILLING_PROJECTION_ALLOWED_NETWORKS,
		parsed.BILLING_PROJECTION_ALLOW_INSECURE_HTTP === "true",
	);
	const erasure = parseErasureEnv(parsed);

	return {
		...loadPostgresSettings(source),
		...loadWorkerSettings(source),
		logLevel: parsed.BILLING_LOG_LEVEL,
		postgresUri: parsed.POSTGRES_URI,
		postgresPreparedStatements: parsed.BILLING_POSTGRES_PREPARED_STATEMENTS !== "false",
		authMode,
		operatorApiKey,
		trustGatewayProjectHeader,
		runtimeEnvironment: parsed.BILLING_ENV,
		workerId: parsed.BILLING_WORKER_ID ?? `billing-worker-${crypto.randomUUID()}`,
		workerPollIntervalMs: Number.parseInt(parsed.BILLING_WORKER_POLL_INTERVAL_MS, 10),
		projectionSyncMaxAttempts: Number.parseInt(parsed.BILLING_PROJECTION_SYNC_MAX_ATTEMPTS, 10),
		eventDeliveryMaxAttempts: Number.parseInt(parsed.BILLING_EVENT_DELIVERY_MAX_ATTEMPTS, 10),
		eventRetentionDays: Number.parseInt(parsed.BILLING_EVENT_RETENTION_DAYS, 10),
		storeEventReplayMaxAttempts: Number.parseInt(
			parsed.BILLING_STORE_EVENT_REPLAY_MAX_ATTEMPTS,
			10,
		),
		storeEventReplayPollIntervalMs: Number.parseInt(
			parsed.BILLING_STORE_EVENT_REPLAY_POLL_INTERVAL_MS,
			10,
		),
		subscriptionReconciliationPollIntervalMs: Number.parseInt(
			parsed.BILLING_SUBSCRIPTION_RECONCILIATION_POLL_INTERVAL_MS,
			10,
		),
		subscriptionReconciliationMaxAttempts: Number.parseInt(
			parsed.BILLING_SUBSCRIPTION_RECONCILIATION_MAX_ATTEMPTS,
			10,
		),
		providerReconciliationStaleAfterMs: Number.parseInt(
			parsed.BILLING_PROVIDER_RECONCILIATION_STALE_AFTER_MS,
			10,
		),
		meteringMaintenancePollIntervalMs: Number.parseInt(
			parsed.BILLING_METERING_MAINTENANCE_POLL_INTERVAL_MS,
			10,
		),
		usagePartitionUpkeep: parsed.BILLING_USAGE_PARTITION_UPKEEP === "true",
		...(parsed.BILLING_INVOICE_PROJECTS
			? {
					invoiceProjects: parsed.BILLING_INVOICE_PROJECTS.split(",")
						.map((id) => id.trim())
						.filter(Boolean),
				}
			: {}),
		stripeWritePermissionProbes: parsed.BILLING_STRIPE_WRITE_PERMISSION_PROBES === "true",
		rateLimit: {
			windowMs: Number.parseInt(parsed.BILLING_RATE_LIMIT_WINDOW_MS, 10),
			verifyLimit: Number.parseInt(parsed.BILLING_VERIFY_RATE_LIMIT_PER_WINDOW, 10),
			webhookLimit: Number.parseInt(parsed.BILLING_WEBHOOK_RATE_LIMIT_PER_WINDOW, 10),
			adminLimit: Number.parseInt(parsed.BILLING_ADMIN_RATE_LIMIT_PER_WINDOW, 10),
			meteringLimit: Number.parseInt(parsed.BILLING_METERING_RATE_LIMIT_PER_WINDOW, 10),
			trustProxyHeaders: parsed.BILLING_TRUST_PROXY_HEADERS === "true",
		},
		sentry,
		...(projectionReceivers === undefined ? {} : { projectionReceivers }),
		...(erasure === undefined ? {} : { erasure }),
	};
}

/** The projection receiver settings alone, for operator commands that need nothing else. */
export function loadProjectionReceivers(
	source: Record<string, string | undefined> = process.env,
): DestinationPolicy | undefined {
	const parsed = envSchema
		.pick({
			BILLING_PROJECTION_ALLOWED_NETWORKS: true,
			BILLING_PROJECTION_ALLOW_INSECURE_HTTP: true,
		})
		.parse(source);
	return parseProjectionReceivers(
		parsed.BILLING_PROJECTION_ALLOWED_NETWORKS,
		parsed.BILLING_PROJECTION_ALLOW_INSECURE_HTTP === "true",
	);
}

/** Whether an operator command's Postgres client may use prepared statements, as the server's may. */
export function loadPostgresPreparedStatements(
	source: Record<string, string | undefined> = process.env,
): boolean {
	const parsed = envSchema.pick({ BILLING_POSTGRES_PREPARED_STATEMENTS: true }).parse(source);
	return parsed.BILLING_POSTGRES_PREPARED_STATEMENTS !== "false";
}

/** Whether an operator command verifies Stripe write permissions, as the server does. */
export function loadStripeWritePermissionProbes(
	source: Record<string, string | undefined> = process.env,
): boolean {
	const parsed = envSchema.pick({ BILLING_STRIPE_WRITE_PERMISSION_PROBES: true }).parse(source);
	return parsed.BILLING_STRIPE_WRITE_PERMISSION_PROBES === "true";
}

export function parseProjectionReceivers(
	networks: string | undefined,
	allowInsecureHttp: boolean,
): DestinationPolicy | undefined {
	let allowedNetworks: string[];
	try {
		allowedNetworks = networks === undefined ? [] : parseAllowedNetworks(networks);
	} catch (error) {
		throw new Error(`BILLING_PROJECTION_ALLOWED_NETWORKS: ${(error as Error).message}`);
	}
	if (allowedNetworks.length > 0) return { allowedNetworks, allowInsecureHttp };
	if (allowInsecureHttp)
		throw new Error(
			"BILLING_PROJECTION_ALLOW_INSECURE_HTTP=true requires BILLING_PROJECTION_ALLOWED_NETWORKS",
		);
	return undefined;
}

function assertProductionOperatorApiKey(operatorApiKey: string | null): void {
	if (operatorApiKey === null) {
		throw new Error("BILLING_OPERATOR_API_KEY is required in production");
	}
}

export function isProductionProjectionUrlSafe(value: string): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}

	if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
		return false;
	}

	const hostname = normalizeUrlHostname(url.hostname);
	if (hostname === "localhost" || hostname.endsWith(".localhost")) {
		return false;
	}

	const ipVersion = isIP(hostname);
	if (ipVersion === 4) {
		return !isUnsafeIpv4(hostname);
	}
	if (ipVersion === 6) {
		return !isUnsafeIpv6(hostname);
	}

	return true;
}

function normalizeUrlHostname(hostname: string): string {
	return hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
}

function isUnsafeIpv4(hostname: string): boolean {
	const [first, second] = hostname.split(".").map((part) => Number.parseInt(part, 10));

	return (
		first === 0 ||
		first === 10 ||
		first === 127 ||
		(first === 169 && second === 254) ||
		(first === 172 && second >= 16 && second <= 31) ||
		(first === 192 && second === 168)
	);
}

function isUnsafeIpv6(hostname: string): boolean {
	if (hostname === "::" || hostname === "::1") {
		return true;
	}

	const ipv4MappedPrefix = "::ffff:";
	if (hostname.startsWith(ipv4MappedPrefix)) {
		const mappedIpv4 = ipv4FromMappedIpv6(hostname.slice(ipv4MappedPrefix.length));
		return mappedIpv4 !== null && isUnsafeIpv4(mappedIpv4);
	}

	const firstHextet = Number.parseInt(hostname.split(":")[0] ?? "", 16);
	if (!Number.isFinite(firstHextet)) {
		return false;
	}

	return (firstHextet & 0xfe00) === 0xfc00 || (firstHextet & 0xffc0) === 0xfe80;
}

function ipv4FromMappedIpv6(value: string): string | null {
	if (isIP(value) === 4) {
		return value;
	}

	const hextets = value.split(":");
	if (hextets.length !== 2 || hextets.some((hextet) => !/^[0-9a-f]{1,4}$/i.test(hextet))) {
		return null;
	}
	const high = Number.parseInt(hextets[0] ?? "", 16);
	const low = Number.parseInt(hextets[1] ?? "", 16);
	return [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join(".");
}

/**
 * The erasure keyring. A key id and its key come as a pair; the previous pair is optional and
 * must differ from the current id, because a tombstone records only the id of the key that wrote it.
 */
function parseErasureEnv(parsed: z.infer<typeof envSchema>): ErasureEnv | undefined {
	const keyId = parsed.BILLING_ERASURE_KEY_ID;
	const keyBase64 = parsed.BILLING_ERASURE_KEY_BASE64;
	const previousId = parsed.BILLING_ERASURE_PREVIOUS_KEY_ID;
	const previousBase64 = parsed.BILLING_ERASURE_PREVIOUS_KEY_BASE64;
	if ((keyId === undefined) !== (keyBase64 === undefined)) {
		throw new Error("BILLING_ERASURE_KEY_ID and BILLING_ERASURE_KEY_BASE64 must be set together");
	}
	if ((previousId === undefined) !== (previousBase64 === undefined)) {
		throw new Error(
			"BILLING_ERASURE_PREVIOUS_KEY_ID and BILLING_ERASURE_PREVIOUS_KEY_BASE64 must be set together",
		);
	}
	if (keyId === undefined || keyBase64 === undefined) {
		if (previousId !== undefined) {
			throw new Error("BILLING_ERASURE_PREVIOUS_KEY_ID requires BILLING_ERASURE_KEY_ID");
		}
		return undefined;
	}
	if (previousId === keyId) {
		throw new Error("BILLING_ERASURE_PREVIOUS_KEY_ID must differ from BILLING_ERASURE_KEY_ID");
	}
	const tombstoneDays = Number.parseInt(parsed.BILLING_ERASURE_TOMBSTONE_DAYS, 10);
	if (tombstoneDays < erasureTombstoneDaysMin || tombstoneDays > erasureTombstoneDaysMax) {
		throw new Error(
			`BILLING_ERASURE_TOMBSTONE_DAYS must be between ${erasureTombstoneDaysMin} and ${erasureTombstoneDaysMax}`,
		);
	}
	try {
		return {
			keyring: {
				current: erasureKeyFromBase64(keyId, keyBase64),
				previous:
					previousId === undefined || previousBase64 === undefined
						? null
						: erasureKeyFromBase64(previousId, previousBase64),
			},
			tombstoneDays,
		};
	} catch (error) {
		// The parser's messages name the key id and the limit, never the key material.
		throw new Error(`BILLING_ERASURE_KEY: ${error instanceof Error ? error.message : "invalid"}`);
	}
}

function parseOperatorApiKey(value: string | undefined): string | null {
	if (value === undefined) {
		return null;
	}

	if (value.length < 16) {
		throw new Error("BILLING_OPERATOR_API_KEY must be at least 16 characters");
	}

	return value;
}

function parseSentryEnv(
	parsed: z.infer<typeof envSchema>,
	source: Record<string, string | undefined>,
): SentryEnv {
	const rawDsn = source.SENTRY_DSN;
	const dsn = rawDsn === undefined ? null : normalizeSentryDsn(rawDsn);

	return {
		dsn,
		environment: parsed.SENTRY_ENVIRONMENT ?? parsed.BILLING_ENV,
		release:
			parsed.SENTRY_RELEASE ?? (parsed.BUILD_VERSION ? `quotum-api@${parsed.BUILD_VERSION}` : null),
		enableLogs: parsed.SENTRY_ENABLE_LOGS !== "false",
		tracesSampleRate: Number.parseFloat(parsed.SENTRY_TRACES_SAMPLE_RATE),
		logLevel: parsed.SENTRY_LOG_LEVEL,
		captureExpectedErrors: parsed.SENTRY_CAPTURE_EXPECTED_ERRORS === "true",
	};
}

function normalizeSentryDsn(value: string): string | null {
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed;
}

function requiredString(name: string, minLength = 1): z.ZodType<string> {
	return z.preprocess(
		(value) => (value === undefined ? "" : value),
		z
			.string()
			.trim()
			.min(1, `${name} is required`)
			.min(minLength, `${name} must be at least ${minLength} characters`),
	);
}

function optionalString(): z.ZodType<string | undefined> {
	return z.preprocess((value) => {
		if (typeof value !== "string") {
			return undefined;
		}

		const trimmed = value.trim();
		return trimmed === "" ? undefined : trimmed;
	}, z.string().min(1).optional());
}

function pollIntervalString(name: string): z.ZodType<string> {
	return positiveIntegerString(name).refine((value) => Number(value) <= MAX_POLL_INTERVAL_MS, {
		message: `${name} must be an integer between 1 and ${MAX_POLL_INTERVAL_MS}`,
	});
}

function positiveIntegerString(name: string): z.ZodType<string> {
	return z
		.string()
		.trim()
		.refine(
			(value) => {
				const parsed = Number.parseInt(value, 10);
				return String(parsed) === value && parsed > 0;
			},
			{ message: `${name} must be a positive integer` },
		);
}

function sampleRateString(name: string): z.ZodType<string> {
	return z
		.string()
		.trim()
		.refine(
			(value) => {
				if (value === "") {
					return false;
				}

				const parsed = Number(value);
				return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1;
			},
			{ message: `${name} must be a number between 0 and 1` },
		);
}
