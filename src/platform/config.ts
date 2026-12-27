import { z } from "zod";
import {
	DEFAULT_MCP_PROPOSAL_TTL_SECONDS,
	MCP_PROPOSAL_LIMITS,
	type McpProposalLimits,
	proposalLimits,
	proposalTtlSeconds,
} from "./mcp/proposal-limits";

const enabled = (value: string | undefined) => value === "true";
export type QuotumEmailConfig =
	| { provider: "cloudflare"; accountId: string; apiToken: string; from: string }
	| { provider: "resend"; apiKey: string; from: string };

const retiredSettings = {
	MERCHANT_AUTH_SECRET: "QUOTUM_AUTH_SECRET",
	MERCHANT_EMAIL_ACCOUNT_ID: "QUOTUM_EMAIL_CLOUDFLARE_ACCOUNT_ID",
	MERCHANT_EMAIL_API_TOKEN: "QUOTUM_EMAIL_CLOUDFLARE_API_TOKEN",
	MERCHANT_EMAIL_FROM: "QUOTUM_EMAIL_FROM",
	QUOTUM_MERCHANT_ENABLED: "QUOTUM_CONSOLE_ENABLED",
};

function required(env: Record<string, string | undefined>, name: string): string {
	const value = env[name];
	if (!value?.trim()) throw new Error(`${name} is required`);
	return value;
}

function loadEmailConfig(
	env: Record<string, string | undefined>,
	testMode: boolean,
): QuotumEmailConfig | null {
	const configured = Object.entries(env).some(
		([key, value]) => key.startsWith("QUOTUM_EMAIL_") && value !== undefined,
	);
	if (testMode && !configured) return null;
	const provider = required(env, "QUOTUM_EMAIL_PROVIDER");
	if (provider !== "cloudflare" && provider !== "resend")
		throw new Error("QUOTUM_EMAIL_PROVIDER must be cloudflare or resend");
	const from = required(env, "QUOTUM_EMAIL_FROM");
	if (!z.email().safeParse(from).success)
		throw new Error("QUOTUM_EMAIL_FROM must be a valid email address");
	return provider === "cloudflare"
		? {
				provider,
				from,
				accountId: required(env, "QUOTUM_EMAIL_CLOUDFLARE_ACCOUNT_ID"),
				apiToken: required(env, "QUOTUM_EMAIL_CLOUDFLARE_API_TOKEN"),
			}
		: { provider, from, apiKey: required(env, "QUOTUM_EMAIL_RESEND_API_KEY") };
}

export interface MerchantConfig {
	mcp?: {
		origin: string;
		writesEnabled?: boolean;
		sandboxExecutionEnabled?: boolean;
		autoExecutionEnabled?: boolean;
		/** Review lifetime for new proposals and their domain previews, in seconds. */
		proposalTtlSeconds?: number;
		proposalLimits?: Partial<McpProposalLimits>;
	} | null;
	/** Maximum logical projects per organization; environments share one project slot. */
	projectLimit: number;
	/** Maximum organizations one person may own; every organization has its own seats and projects. */
	organizationLimit: number;
	signupEnabled: boolean;
	origin: string;
	publicUrl: string;
	secret: string;
	termsVersion: string;
	privacyVersion: string;
	google: { clientId: string; clientSecret: string } | null;
	email: QuotumEmailConfig | null;
	testMode: boolean;
}

function rejectRetiredSetting(
	env: Record<string, string | undefined>,
	oldName: keyof typeof retiredSettings,
): void {
	if (env[oldName] !== undefined)
		throw new Error(`${oldName} has been removed; use ${retiredSettings[oldName]} instead`);
}

function rejectRetiredSettings(env: Record<string, string | undefined>): void {
	for (const oldName of Object.keys(retiredSettings) as (keyof typeof retiredSettings)[])
		rejectRetiredSetting(env, oldName);
}

/** Parses a positive integer setting: unset or blank selects the default, anything else must be exact. */
function positiveIntegerSetting(
	env: Record<string, string | undefined>,
	name: string,
	fallback: number,
): number {
	const raw = env[name]?.trim() || String(fallback);
	const value = Number(raw);
	if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1)
		throw new Error(`${name} must be a positive integer`);
	return value;
}

/** Parses a strict opt-in flag: unset or blank selects the default, anything else must be exact. */
function booleanSetting(
	env: Record<string, string | undefined>,
	name: string,
	fallback: boolean,
): boolean {
	const value = env[name]?.trim() || undefined;
	if (value === undefined) return fallback;
	if (value !== "true" && value !== "false") throw new Error(`${name} must be true or false`);
	return value === "true";
}

/**
 * The HMAC key for sessions, request fingerprints and receipts. Operator commands that write the
 * same receipts use it too, so their fingerprints match the merchant platform's.
 */
export function loadAuthSecret(env: Record<string, string | undefined> = process.env): string {
	const secret = required(env, "QUOTUM_AUTH_SECRET");
	if (secret.length < 32) throw new Error("QUOTUM_AUTH_SECRET must be at least 32 characters");
	return secret;
}

/**
 * The merchant console (`/api`, sign-in, onboarding and remote MCP) is off unless
 * `QUOTUM_CONSOLE_ENABLED=true` selects a process that also serves it. Unset or blank runs
 * headless, serving `/v1` and workers only; organizations and projects exist either way.
 */
export function merchantPlatformEnabled(
	env: Record<string, string | undefined> = process.env,
): boolean {
	rejectRetiredSetting(env, "QUOTUM_MERCHANT_ENABLED");
	return booleanSetting(env, "QUOTUM_CONSOLE_ENABLED", false);
}

/** The merchant settings, or `null` for a headless process (the default), which needs none of them. */
export function loadOptionalMerchantConfig(
	env: Record<string, string | undefined> = process.env,
): MerchantConfig | null {
	if (merchantPlatformEnabled(env)) return loadMerchantConfig(env);
	rejectRetiredSettings(env);
	// Remote MCP authorizes through merchant sign-in, so a headless process cannot serve it.
	if (
		booleanSetting(env, "QUOTUM_MCP_ENABLED", false) ||
		booleanSetting(env, "QUOTUM_MCP_WRITES_ENABLED", false) ||
		booleanSetting(env, "QUOTUM_MCP_SANDBOX_EXECUTION_ENABLED", false) ||
		booleanSetting(env, "QUOTUM_MCP_AUTO_EXECUTION_ENABLED", false)
	)
		throw new Error("QUOTUM_MCP_ENABLED=true requires the merchant platform");
	return null;
}

export function loadMerchantConfig(
	env: Record<string, string | undefined> = process.env,
): MerchantConfig {
	rejectRetiredSettings(env);
	const projectLimit = positiveIntegerSetting(env, "QUOTUM_PROJECT_LIMIT", 5);
	const organizationLimit = positiveIntegerSetting(env, "QUOTUM_ORGANIZATION_LIMIT", 5);
	const production = (env.BILLING_ENV ?? "production") === "production";
	if (production) {
		for (const name of ["MERCHANT_ORIGIN", "MERCHANT_PUBLIC_URL"] as const) {
			if (!env[name]?.trim()) throw new Error(`${name} is required in production`);
		}
	}
	const testMode = env.BILLING_ENV === "test";
	const writesEnabled = booleanSetting(env, "QUOTUM_MCP_WRITES_ENABLED", false);
	if (writesEnabled && !booleanSetting(env, "QUOTUM_MCP_ENABLED", false))
		throw new Error("QUOTUM_MCP_WRITES_ENABLED requires QUOTUM_MCP_ENABLED");
	const sandboxExecutionEnabled = booleanSetting(
		env,
		"QUOTUM_MCP_SANDBOX_EXECUTION_ENABLED",
		false,
	);
	if (sandboxExecutionEnabled && !writesEnabled)
		throw new Error("QUOTUM_MCP_SANDBOX_EXECUTION_ENABLED requires QUOTUM_MCP_WRITES_ENABLED");
	const autoExecutionEnabled = booleanSetting(env, "QUOTUM_MCP_AUTO_EXECUTION_ENABLED", false);
	if (autoExecutionEnabled && !writesEnabled)
		throw new Error("QUOTUM_MCP_AUTO_EXECUTION_ENABLED requires QUOTUM_MCP_WRITES_ENABLED");
	let mcp: MerchantConfig["mcp"] = null;
	if (booleanSetting(env, "QUOTUM_MCP_ENABLED", false)) {
		const value = required(env, "QUOTUM_MCP_PUBLIC_ORIGIN");
		const url = new URL(value);
		if (
			url.origin !== value ||
			(url.protocol !== "https:" &&
				!(
					testMode &&
					url.protocol === "http:" &&
					["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
				))
		)
			throw new Error("QUOTUM_MCP_PUBLIC_ORIGIN must be an HTTPS origin");
		mcp = {
			origin: value,
			writesEnabled,
			sandboxExecutionEnabled,
			...(autoExecutionEnabled ? { autoExecutionEnabled } : {}),
			proposalTtlSeconds: proposalTtlSeconds(
				positiveIntegerSetting(
					env,
					"QUOTUM_MCP_PROPOSAL_TTL_SECONDS",
					DEFAULT_MCP_PROPOSAL_TTL_SECONDS,
				),
			),
			proposalLimits: proposalLimits(
				Object.fromEntries(
					Object.entries({
						maxPending: "QUOTUM_MCP_MAX_PENDING_PROPOSALS",
						maxDaily: "QUOTUM_MCP_MAX_DAILY_PROPOSALS",
						maxProposalBytes: "QUOTUM_MCP_MAX_PROPOSAL_BYTES",
						maxRetainedBytes: "QUOTUM_MCP_MAX_RETAINED_PROPOSAL_BYTES",
					}).map(([key, name]) => {
						const raw = env[name]?.trim();
						if (raw !== undefined && !/^\d+$/.test(raw))
							throw new Error(`${name} must be a positive integer`);
						return [
							key,
							raw === undefined ? MCP_PROPOSAL_LIMITS[key as keyof McpProposalLimits] : Number(raw),
						];
					}),
				),
			),
		};
	}
	const origin = z.url().parse(env.MERCHANT_ORIGIN ?? "https://app.quotum.dev");
	const originUrl = new URL(origin);
	if (originUrl.origin !== origin || (!testMode && originUrl.protocol !== "https:"))
		throw new Error("MERCHANT_ORIGIN must be an HTTPS origin");
	const secret = loadAuthSecret(env);
	const termsVersion = z.string().min(1).parse(env.MERCHANT_TERMS_VERSION);
	const privacyVersion = z.string().min(1).parse(env.MERCHANT_PRIVACY_VERSION);
	const signupEnabled =
		env.MERCHANT_SIGNUP_ENABLED === undefined ? true : enabled(env.MERCHANT_SIGNUP_ENABLED);
	if (
		signupEnabled &&
		!testMode &&
		(termsVersion.startsWith("draft") || privacyVersion.startsWith("draft"))
	)
		throw new Error("Approve legal versions before enabling merchant signup");
	const google =
		env.MERCHANT_GOOGLE_CLIENT_ID && env.MERCHANT_GOOGLE_CLIENT_SECRET
			? { clientId: env.MERCHANT_GOOGLE_CLIENT_ID, clientSecret: env.MERCHANT_GOOGLE_CLIENT_SECRET }
			: null;
	const email = loadEmailConfig(env, testMode);
	return {
		projectLimit,
		organizationLimit,
		mcp,
		signupEnabled,
		origin,
		publicUrl: env.MERCHANT_PUBLIC_URL ?? "https://quotum.dev",
		secret,
		termsVersion,
		privacyVersion,
		google,
		email,
		testMode,
	};
}
