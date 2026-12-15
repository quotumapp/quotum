import { describe, expect, it } from "bun:test";
import {
	isProductionProjectionUrlSafe,
	loadEnv,
	loadPostgresPreparedStatements,
	loadStripeWritePermissionProbes,
} from "../src/env";

const postgresUri = "postgresql://postgres:postgres@127.0.0.1:5432/postgres";
const operatorApiKey = "billing-operator-key-secret";
const developmentSource = {
	POSTGRES_URI: postgresUri,
	BILLING_ENV: "development",
} as const;

describe("erasure keyring", () => {
	const key = Buffer.alloc(32, 7).toString("base64");
	const previous = Buffer.alloc(32, 9).toString("base64");

	it("is absent unless a key is configured", () => {
		expect(loadEnv(developmentSource).erasure).toBeUndefined();
	});

	it("parses a current key, a previous key and the tombstone window", () => {
		const erasure = loadEnv({
			...developmentSource,
			BILLING_ERASURE_KEY_ID: "k2",
			BILLING_ERASURE_KEY_BASE64: key,
			BILLING_ERASURE_PREVIOUS_KEY_ID: "k1",
			BILLING_ERASURE_PREVIOUS_KEY_BASE64: previous,
			BILLING_ERASURE_TOMBSTONE_DAYS: "45",
		}).erasure;

		expect(erasure?.tombstoneDays).toBe(45);
		expect(erasure?.keyring.current.id).toBe("k2");
		expect(erasure?.keyring.previous?.id).toBe("k1");
	});

	it("defaults the window to thirty days and has no previous key", () => {
		const erasure = loadEnv({
			...developmentSource,
			BILLING_ERASURE_KEY_ID: "k1",
			BILLING_ERASURE_KEY_BASE64: key,
		}).erasure;

		expect(erasure?.tombstoneDays).toBe(30);
		expect(erasure?.keyring.previous).toBeNull();
	});

	it("rejects half-configured and inconsistent settings", () => {
		const base = { ...developmentSource };
		expect(() => loadEnv({ ...base, BILLING_ERASURE_KEY_ID: "k1" })).toThrow(
			"must be set together",
		);
		expect(() => loadEnv({ ...base, BILLING_ERASURE_KEY_BASE64: key })).toThrow(
			"must be set together",
		);
		expect(() =>
			loadEnv({
				...base,
				BILLING_ERASURE_PREVIOUS_KEY_ID: "k0",
				BILLING_ERASURE_PREVIOUS_KEY_BASE64: previous,
			}),
		).toThrow("requires BILLING_ERASURE_KEY_ID");
		expect(() =>
			loadEnv({
				...base,
				BILLING_ERASURE_KEY_ID: "k1",
				BILLING_ERASURE_KEY_BASE64: key,
				BILLING_ERASURE_PREVIOUS_KEY_ID: "k1",
				BILLING_ERASURE_PREVIOUS_KEY_BASE64: previous,
			}),
		).toThrow("must differ");
	});

	it("rejects short keys, bad ids and a window outside seven to 365 days", () => {
		const configured = { ...developmentSource, BILLING_ERASURE_KEY_ID: "k1" };
		expect(() =>
			loadEnv({ ...configured, BILLING_ERASURE_KEY_BASE64: Buffer.alloc(8).toString("base64") }),
		).toThrow("at least 32 bytes");
		expect(() =>
			loadEnv({
				...configured,
				BILLING_ERASURE_KEY_ID: "bad id",
				BILLING_ERASURE_KEY_BASE64: key,
			}),
		).toThrow("erasure key id");
		for (const days of ["6", "366"])
			expect(() =>
				loadEnv({
					...configured,
					BILLING_ERASURE_KEY_BASE64: key,
					BILLING_ERASURE_TOMBSTONE_DAYS: days,
				}),
			).toThrow("BILLING_ERASURE_TOMBSTONE_DAYS must be between 7 and 365");
	});

	it("never echoes key material in an error", () => {
		try {
			loadEnv({
				...developmentSource,
				BILLING_ERASURE_KEY_ID: "k1",
				BILLING_ERASURE_KEY_BASE64: "c2hvcnQ=",
			});
			throw new Error("expected loadEnv to throw");
		} catch (error) {
			expect(String(error)).not.toContain("c2hvcnQ=");
		}
	});
});

describe("loadEnv", () => {
	it("parses required billing service configuration", () => {
		const env = loadEnv({
			...developmentSource,
			BILLING_WORKER_ID: "worker-a",
			BILLING_WORKER_POLL_INTERVAL_MS: "2500",
			BILLING_PROJECTION_SYNC_MAX_ATTEMPTS: "7",
			BILLING_STORE_EVENT_REPLAY_MAX_ATTEMPTS: "8",
			BILLING_STORE_EVENT_REPLAY_POLL_INTERVAL_MS: "3500",
			BILLING_SUBSCRIPTION_RECONCILIATION_POLL_INTERVAL_MS: "4500",
			BILLING_SUBSCRIPTION_RECONCILIATION_MAX_ATTEMPTS: "9",
			BILLING_PROVIDER_RECONCILIATION_STALE_AFTER_MS: "5500",
			BILLING_METERING_MAINTENANCE_POLL_INTERVAL_MS: "7500",
			BILLING_USAGE_PARTITION_UPKEEP: "false",
			BILLING_RATE_LIMIT_WINDOW_MS: "6500",
			BILLING_VERIFY_RATE_LIMIT_PER_WINDOW: "12",
			BILLING_WEBHOOK_RATE_LIMIT_PER_WINDOW: "34",
			BILLING_ADMIN_RATE_LIMIT_PER_WINDOW: "56",
			BILLING_METERING_RATE_LIMIT_PER_WINDOW: "78",
		});

		expect(env).toEqual({
			logLevel: "info",
			postgresUri,
			postgresPreparedStatements: true,
			authMode: "api_key",
			operatorApiKey: null,
			runtimeEnvironment: "development",
			trustGatewayProjectHeader: false,
			workerId: "worker-a",
			workerPollIntervalMs: 2500,
			projectionSyncMaxAttempts: 7,
			eventDeliveryMaxAttempts: 12,
			eventRetentionDays: 30,
			storeEventReplayMaxAttempts: 8,
			storeEventReplayPollIntervalMs: 3500,
			subscriptionReconciliationPollIntervalMs: 4500,
			subscriptionReconciliationMaxAttempts: 9,
			providerReconciliationStaleAfterMs: 5500,
			meteringMaintenancePollIntervalMs: 7500,
			usagePartitionUpkeep: false,
			stripeWritePermissionProbes: true,
			rateLimit: {
				windowMs: 6500,
				verifyLimit: 12,
				webhookLimit: 34,
				adminLimit: 56,
				meteringLimit: 78,
				trustProxyHeaders: false,
			},
			sentry: {
				dsn: null,
				environment: "development",
				release: null,
				enableLogs: true,
				tracesSampleRate: 0.01,
				logLevel: "warn",
				captureExpectedErrors: false,
			},
		});
	});

	it("uses safe worker defaults", () => {
		const env = loadEnv(developmentSource);

		expect(env.runtimeEnvironment).toBe("development");
		expect(env.workerId).toMatch(/^billing-worker-/);
		expect(env.workerPollIntervalMs).toBe(5000);
		expect(env.projectionSyncMaxAttempts).toBe(10);
		expect(env.eventDeliveryMaxAttempts).toBe(12);
		expect(env.eventRetentionDays).toBe(30);
		expect(env.storeEventReplayMaxAttempts).toBe(10);
		expect(env.storeEventReplayPollIntervalMs).toBe(5000);
		expect(env.subscriptionReconciliationPollIntervalMs).toBe(60000);
		expect(env.subscriptionReconciliationMaxAttempts).toBe(10);
		expect(env.providerReconciliationStaleAfterMs).toBe(21600000);
		expect(env.usagePartitionUpkeep).toBe(true);
		expect(env.rateLimit).toEqual({
			windowMs: 60000,
			verifyLimit: 120,
			webhookLimit: 600,
			adminLimit: 60,
			meteringLimit: 6000,
			trustProxyHeaders: false,
		});
		expect(env.sentry).toEqual({
			dsn: null,
			environment: "development",
			release: null,
			enableLogs: true,
			tracesSampleRate: 0.01,
			logLevel: "warn",
			captureExpectedErrors: false,
		});
	});

	it("parses local log levels independently of Sentry and rejects invalid settings", () => {
		expect(loadEnv(developmentSource).logLevel).toBe("info");
		const env = loadEnv({
			...developmentSource,
			BILLING_LOG_LEVEL: "silent",
			SENTRY_LOG_LEVEL: "warn",
		});
		expect(env.logLevel).toBe("silent");
		expect(env.sentry.logLevel).toBe("warn");
		expect(() => loadEnv({ ...developmentSource, BILLING_LOG_LEVEL: "invalid" })).toThrow(
			"BILLING_LOG_LEVEL",
		);
	});

	it("parses Sentry observability overrides", () => {
		const env = loadEnv({
			...developmentSource,
			SENTRY_DSN: " https://sentry.example/123 ",
			SENTRY_ENABLE_LOGS: "false",
			SENTRY_TRACES_SAMPLE_RATE: "0.25",
			SENTRY_LOG_LEVEL: "info",
			SENTRY_CAPTURE_EXPECTED_ERRORS: "true",
		});

		expect(env.sentry).toEqual({
			dsn: "https://sentry.example/123",
			environment: "development",
			release: null,
			enableLogs: false,
			tracesSampleRate: 0.25,
			logLevel: "info",
			captureExpectedErrors: true,
		});
	});

	it("allows Sentry to be disabled with a blank DSN", () => {
		const env = loadEnv({ ...developmentSource, SENTRY_DSN: "" });

		expect(env.sentry.dsn).toBeNull();
	});

	it("parses Sentry environment and release", () => {
		expect(loadEnv(developmentSource).sentry.environment).toBe("development");
		expect(
			loadEnv({ ...developmentSource, SENTRY_ENVIRONMENT: "staging" }).sentry.environment,
		).toBe("staging");
		expect(loadEnv({ ...developmentSource, SENTRY_ENVIRONMENT: "  " }).sentry.environment).toBe(
			"development",
		);
		expect(() => loadEnv({ ...developmentSource, SENTRY_ENVIRONMENT: "bad/env" })).toThrow(
			"SENTRY_ENVIRONMENT",
		);
		expect(loadEnv(developmentSource).sentry.release).toBeNull();
		expect(
			loadEnv({ ...developmentSource, SENTRY_RELEASE: "quotum-api@9.9.9" }).sentry.release,
		).toBe("quotum-api@9.9.9");
		expect(loadEnv({ ...developmentSource, BUILD_VERSION: "1.2.3" }).sentry.release).toBe(
			"quotum-api@1.2.3",
		);
		expect(loadEnv({ ...developmentSource, BUILD_VERSION: "  " }).sentry.release).toBeNull();
	});

	it("parses explicit trusted proxy header configuration", () => {
		const env = loadEnv({ ...developmentSource, BILLING_TRUST_PROXY_HEADERS: "true" });

		expect(env.rateLimit.trustProxyHeaders).toBe(true);
	});

	it("defaults to API-key auth mode", () => {
		expect(loadEnv(developmentSource).authMode).toBe("api_key");
	});

	it("parses a separate operator API key", () => {
		const env = loadEnv({
			...developmentSource,
			BILLING_OPERATOR_API_KEY: operatorApiKey,
		});

		expect(env.operatorApiKey).toBe(operatorApiKey);
	});

	it("allows gateway auth mode with project configuration", () => {
		const env = loadEnv({
			...developmentSource,
			BILLING_AUTH_MODE: "gateway",
			BILLING_TRUST_GATEWAY_PROJECT_HEADER: "true",
		});

		expect(env.authMode).toBe("gateway");
		expect(env.trustGatewayProjectHeader).toBe(true);
	});

	it("requires explicit gateway project-header trust in gateway auth mode", () => {
		expect(() =>
			loadEnv({
				...developmentSource,
				BILLING_AUTH_MODE: "gateway",
			}),
		).toThrow(
			"BILLING_TRUST_GATEWAY_PROJECT_HEADER must be true when BILLING_AUTH_MODE is gateway",
		);
	});

	it("boots without a customer list and rejects every supplied legacy list", () => {
		for (const environment of ["test", "development", "production"] as const) {
			const source = {
				...developmentSource,
				BILLING_ENV: environment,
				BILLING_OPERATOR_API_KEY: operatorApiKey,
			};
			expect(loadEnv(source).runtimeEnvironment).toBe(environment);
			for (const legacy of ["", "[]", '[{"projectInstanceKey":"demo"}]'])
				expect(() => loadEnv({ ...source, BILLING_PROJECT_RUNTIME_JSON: legacy })).toThrow(
					"has been removed",
				);
		}
		expect(() => loadEnv({ ...developmentSource, BILLING_PROJECTS_JSON: "[]" })).toThrow(
			"BILLING_PROJECTS_JSON",
		);
	});

	it("requires an operator API key in production", () => {
		expect(() =>
			loadEnv({
				POSTGRES_URI: postgresUri,
				BILLING_ENV: "production",
			}),
		).toThrow("BILLING_OPERATOR_API_KEY is required in production");
	});

	it("defaults BILLING_ENV to production and still requires the operator key", () => {
		expect(() => loadEnv({ POSTGRES_URI: postgresUri })).toThrow(
			"BILLING_OPERATOR_API_KEY is required in production",
		);
	});

	it("rejects BILLING_PROJECTION_ADAPTER", () => {
		expect(() => loadEnv({ ...developmentSource, BILLING_PROJECTION_ADAPTER: "http" })).toThrow(
			"BILLING_PROJECTION_ADAPTER has been removed; configure project projectionUrl and projectionSecret",
		);
	});

	it("parses sample rates and rejects out-of-range values", () => {
		expect(
			loadEnv({ ...developmentSource, SENTRY_TRACES_SAMPLE_RATE: " 0.5 " }).sentry.tracesSampleRate,
		).toBe(0.5);
		expect(
			loadEnv({ ...developmentSource, SENTRY_TRACES_SAMPLE_RATE: "1" }).sentry.tracesSampleRate,
		).toBe(1);
		expect(
			loadEnv({ ...developmentSource, SENTRY_TRACES_SAMPLE_RATE: "0" }).sentry.tracesSampleRate,
		).toBe(0);
		for (const value of ["1.5", "-0.1", "abc", ""]) {
			expect(() => loadEnv({ ...developmentSource, SENTRY_TRACES_SAMPLE_RATE: value })).toThrow(
				"SENTRY_TRACES_SAMPLE_RATE must be a number between 0 and 1",
			);
		}
	});

	it("parses worker intervals after trim and rejects non-integers", () => {
		expect(
			loadEnv({ ...developmentSource, BILLING_WORKER_POLL_INTERVAL_MS: " 12 " })
				.workerPollIntervalMs,
		).toBe(12);
		for (const value of ["1.5", "1e3", "-5", "0", "12abc", "0x10"]) {
			expect(() =>
				loadEnv({ ...developmentSource, BILLING_WORKER_POLL_INTERVAL_MS: value }),
			).toThrow("BILLING_WORKER_POLL_INTERVAL_MS must be a positive integer");
		}
	});

	it("rejects unknown auth modes and short operator keys", () => {
		expect(() => loadEnv({ ...developmentSource, BILLING_AUTH_MODE: "none" })).toThrow(
			"BILLING_AUTH_MODE",
		);
		expect(() => loadEnv({ ...developmentSource, BILLING_OPERATOR_API_KEY: "short" })).toThrow(
			"BILLING_OPERATOR_API_KEY must be at least 16 characters",
		);
	});

	it("parses postgres prepared-statement opt-out", () => {
		expect(
			loadEnv({ ...developmentSource, BILLING_POSTGRES_PREPARED_STATEMENTS: "false" })
				.postgresPreparedStatements,
		).toBe(false);
	});

	it("fails closed when required configuration is missing", () => {
		expect(() => loadEnv({})).toThrow("POSTGRES_URI is required");
	});

	it("rejects invalid numeric settings", () => {
		expect(() =>
			loadEnv({
				...developmentSource,
				BILLING_WORKER_POLL_INTERVAL_MS: "0",
			}),
		).toThrow("BILLING_WORKER_POLL_INTERVAL_MS must be a positive integer");
	});
});

describe("isProductionProjectionUrlSafe", () => {
	it("rejects loopback, private, link-local, mapped IPv6, localhost, credentials, and http", () => {
		for (const value of [
			"http://example.com",
			"https://user:pw@example.com",
			"https://localhost",
			"https://foo.localhost",
			"https://LOCALHOST",
			"https://localhost.",
			"https://127.0.0.1",
			"https://10.0.0.1",
			"https://[::1]",
			"https://[::]",
			"https://[::ffff:127.0.0.1]",
			"https://172.16.0.1",
			"https://192.168.1.1",
			"https://169.254.169.254",
			"https://0.0.0.0",
			"https://[fc00::1]",
			"https://[fe80::1]",
			"not a url",
		]) {
			expect(isProductionProjectionUrlSafe(value)).toBe(false);
		}
	});

	it("accepts public HTTPS destinations including CGNAT and NAT64 ranges denied at delivery time", () => {
		for (const value of [
			"https://[::ffff:8.8.8.8]",
			"https://example.com.",
			"https://EXAMPLE.COM/path",
			"https://172.32.0.1",
			"https://[2606:4700::1111]",
			"https://8.8.8.8",
			"https://example.com:8443",
			"https://example.com#frag",
			"https://100.64.0.1",
			"https://[64:ff9b::808:808]",
		]) {
			expect(isProductionProjectionUrlSafe(value)).toBe(true);
		}
	});
});

describe("projection receiver networks", () => {
	it("is absent unless networks are approved", () => {
		expect(loadEnv(developmentSource).projectionReceivers).toBeUndefined();
		expect(
			loadEnv({ ...developmentSource, BILLING_PROJECTION_ALLOWED_NETWORKS: " " })
				.projectionReceivers,
		).toBeUndefined();
		expect(
			loadEnv({ ...developmentSource, BILLING_PROJECTION_ALLOW_INSECURE_HTTP: "false" })
				.projectionReceivers,
		).toBeUndefined();
	});

	it("parses approved networks and plain http", () => {
		expect(
			loadEnv({
				...developmentSource,
				BILLING_PROJECTION_ALLOWED_NETWORKS: "10.20.0.0/16, fd00::/8",
				BILLING_PROJECTION_ALLOW_INSECURE_HTTP: "true",
			}).projectionReceivers,
		).toEqual({ allowedNetworks: ["10.20.0.0/16", "fd00::/8"], allowInsecureHttp: true });
		expect(
			loadEnv({ ...developmentSource, BILLING_PROJECTION_ALLOWED_NETWORKS: "192.168.1.10" })
				.projectionReceivers,
		).toEqual({ allowedNetworks: ["192.168.1.10/32"], allowInsecureHttp: false });
	});

	it("rejects public, loopback and metadata networks, and http without networks", () => {
		for (const network of ["8.8.8.8", "127.0.0.1", "169.254.169.254", "0.0.0.0/0"])
			expect(() =>
				loadEnv({ ...developmentSource, BILLING_PROJECTION_ALLOWED_NETWORKS: network }),
			).toThrow(
				`BILLING_PROJECTION_ALLOWED_NETWORKS: ${network} is not a private network receivers may use`,
			);
		expect(() =>
			loadEnv({ ...developmentSource, BILLING_PROJECTION_ALLOW_INSECURE_HTTP: "true" }),
		).toThrow(
			"BILLING_PROJECTION_ALLOW_INSECURE_HTTP=true requires BILLING_PROJECTION_ALLOWED_NETWORKS",
		);
		expect(() =>
			loadEnv({ ...developmentSource, BILLING_PROJECTION_ALLOW_INSECURE_HTTP: "yes" }),
		).toThrow("BILLING_PROJECTION_ALLOW_INSECURE_HTTP");
	});
});

describe("loadPostgresPreparedStatements", () => {
	it("follows BILLING_STRIPE_WRITE_PERMISSION_PROBES as the server does", () => {
		const off = { BILLING_STRIPE_WRITE_PERMISSION_PROBES: "false" };
		expect(loadStripeWritePermissionProbes({})).toBe(true);
		expect(loadStripeWritePermissionProbes(off)).toBe(false);
		expect(loadEnv({ ...developmentSource, ...off }).stripeWritePermissionProbes).toBe(false);
		expect(() =>
			loadStripeWritePermissionProbes({ BILLING_STRIPE_WRITE_PERMISSION_PROBES: "no" }),
		).toThrow("BILLING_STRIPE_WRITE_PERMISSION_PROBES");
	});

	it("follows BILLING_POSTGRES_PREPARED_STATEMENTS as the server does", () => {
		expect(loadPostgresPreparedStatements({})).toBe(true);
		expect(loadPostgresPreparedStatements({ BILLING_POSTGRES_PREPARED_STATEMENTS: "true" })).toBe(
			true,
		);
		expect(loadPostgresPreparedStatements({ BILLING_POSTGRES_PREPARED_STATEMENTS: "false" })).toBe(
			false,
		);
		expect(() =>
			loadPostgresPreparedStatements({ BILLING_POSTGRES_PREPARED_STATEMENTS: "no" }),
		).toThrow("BILLING_POSTGRES_PREPARED_STATEMENTS");
	});
});
