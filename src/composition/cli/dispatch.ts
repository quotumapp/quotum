import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { join } from "node:path";
import { writeStderr, writeStdout } from "../../shared/cli-output";
import { renderInitEnv } from "./init";

/** An operator command that runs as its own process, so its module state and exit code are its own. */
export interface QuotumCommand {
	/** Words after `quotum` that select the command. */
	readonly path: readonly string[];
	/** Entry file, relative to `src/`. */
	readonly file: string;
	readonly usage: string;
	readonly summary: string;
	/** Settings the command reads, shown by `quotum <command> --help`. */
	readonly environment: string;
	/** Further usage lines for `quotum <command> --help`. */
	readonly details?: readonly string[];
	/**
	 * Whether the entry file understands these arguments. Checked before the process starts:
	 * some entries ignore unexpected arguments, and `migrate.ts` applies pending migrations for
	 * anything other than `status`, so `quotum migrate --help` must never reach it.
	 */
	readonly accepts: (args: readonly string[]) => boolean;
}

const none = (args: readonly string[]) => args.length === 0;

const catalogDirectOptions = ["--instance", "--actor", "--member-override-reason"];

/** `args` without the well-formed `--instance|--actor|--member-override-reason <value>` pairs. */
function withoutCatalogDirectOptions(args: readonly string[]): string[] {
	const rest: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		const value = args[index + 1];
		if (catalogDirectOptions.includes(arg) && value !== undefined && !value.startsWith("--")) {
			index += 1;
			continue;
		}
		rest.push(arg);
	}
	return rest;
}

/** Whether `quotum catalog` understands these arguments; `provision` has its own entry. */
function acceptsCatalog(args: readonly string[]): boolean {
	if (args[0] === "schedules")
		return (
			(args[1] === "list" && args.length === 3) ||
			(["get", "operation", "preview"].includes(args[1] ?? "") && args.length === 4) ||
			(["execute", "retry"].includes(args[1] ?? "") && args.length === 5)
		);
	if (args[0] === "pricing")
		return (
			(args.length === 3 && (args[1] === "preview" || args[1] === "simulate")) ||
			(args.length === 4 && args[1] === "execute")
		);
	if (args[0] === "format")
		return (
			(args.length === 2 && args[1] !== "--write") ||
			(args.length === 3 && args.slice(1).filter((arg) => arg === "--write").length === 1)
		);
	const rest = withoutCatalogDirectOptions(args);
	const [command, file, flag] = rest;
	return (
		(command === "bindings" &&
			((rest.length === 2 && file === "list") || (rest.length === 3 && file === "adopt"))) ||
		(rest.length === 1 && command === "status") ||
		(rest.length === 2 && (command === "diff" || command === "push")) ||
		// `push` takes the flag after the file: a catalog that is already published is left alone
		// unless it is given.
		(rest.length === 3 && command === "push" && flag === "--force" && !file?.startsWith("--"))
	);
}

export const quotumCommands: readonly QuotumCommand[] = [
	{
		path: ["setup", "stripe"],
		file: "composition/cli/stripe-setup.ts",
		usage:
			"setup stripe prepare|apply|status|verify <manifest.json|setup-id> [--credentials-file <file>] --actor <name>",
		summary: "Prepare and resume verified Stripe onboarding without taking a payment",
		environment:
			"POSTGRES_URI, QUOTUM_AUTH_SECRET and QUOTUM_SECRETS_KEY_*; see docs/stripe-setup.md",
		details: [
			"prepare saves an immutable plan without Stripe writes; apply resumes its ID.",
			"status is read-only; verify sends a fresh nonfinancial delivery probe.",
			"Credentials stay in private JSON files. Existing live connection replacement is refused.",
		],
		accepts: (args) => ["prepare", "apply", "status", "verify"].includes(args[0] ?? ""),
	},
	{
		path: ["licenses"],
		file: "composition/cli/licenses.ts",
		usage: "licenses sync --instance <key> --actor <name> [--after <customer-id>] [--limit <n>]",
		summary: "Materialize a bounded page of license pools without changing their IDs",
		environment:
			"POSTGRES_URI, QUOTUM_AUTH_SECRET, QUOTUM_SECRETS_KEY_ID, QUOTUM_SECRETS_KEY_BASE64, optional BILLING_POSTGRES_PREPARED_STATEMENTS",
		details: [
			"Defaults to 100 customers, at most 500. Resume with nextAfter until null.",
			"Member-managed organizations require --member-override-reason <why>.",
		],
		accepts: (args) => args[0] === "sync",
	},
	{
		path: ["projections"],
		file: "composition/cli/projections.ts",
		usage: "projections check-receiver <url> --project-key <key> --secret-file <path|->",
		summary: "Check receiver handshake and authentication without committing a connection",
		environment:
			"optional headless BILLING_PROJECTION_ALLOWED_NETWORKS, BILLING_PROJECTION_ALLOW_INSECURE_HTTP, QUOTUM_CONSOLE_ENABLED",
		accepts: (args) => args[0] === "check-receiver",
	},
	{
		path: ["migrate"],
		file: "migrate.ts",
		usage: "migrate [status]",
		summary: "Apply pending migrations, or verify applied checksums with `status`",
		environment: "POSTGRES_URI",
		accepts: (args) => none(args) || (args.length === 1 && args[0] === "status"),
	},
	{
		path: ["partitions"],
		file: "composition/cli/partitions.ts",
		usage: "partitions status|ensure [--months <n>]",
		summary: "Report or extend the monthly usage_events partitions",
		environment: "POSTGRES_URI, optional BILLING_POSTGRES_PREPARED_STATEMENTS",
		details: [
			"  partitions status [--months <n>]",
			"  partitions ensure [--months <n>]",
			"Partitions should reach at least <n> months ahead (default 12, at most 120). status exits 2",
			"when they do not or when usage_events_default holds rows. ensure adds the missing months",
			"as the upkeep worker does and exits 1 when it cannot finish.",
		],
		accepts: (args) => args[0] === "status" || args[0] === "ensure",
	},
	{
		path: ["repair", "auto-topups"],
		file: "composition/cli/auto-topups.ts",
		usage: "repair auto-topups report|resume <instance> ...",
		summary: "Inspect automatic top-ups requiring review and resume their saved operation",
		environment:
			"POSTGRES_URI, QUOTUM_SECRETS_KEY_ID, QUOTUM_SECRETS_KEY_BASE64, QUOTUM_AUTH_SECRET, optional QUOTUM_ACTOR",
		details: [
			"  repair auto-topups report <instance> [--after <job-id>] [--limit <n>]",
			"  repair auto-topups resume <instance> <job-id> --actor <name>",
			"      [--member-override-reason <why>]",
			"report is read-only and exits 2 when jobs need review. Resume is audited, resets the recovery",
			"counter, and preserves the same job, provider receipt and budget hold. Check the provider",
			"outcome and repair local completion errors first; resume never creates a replacement job.",
		],
		accepts: (args) => args[0] === "report" || args[0] === "resume",
	},
	{
		path: ["repair", "apple-refund-reversals"],
		file: "composition/cli/apple-refund-reversals.ts",
		usage: "repair apple-refund-reversals report|apply <instance> ...",
		summary: "Inspect and restore credits stranded by processed Apple refund reversals",
		environment:
			"POSTGRES_URI, QUOTUM_SECRETS_KEY_ID, QUOTUM_SECRETS_KEY_BASE64, QUOTUM_AUTH_SECRET, optional QUOTUM_ACTOR",
		details: [
			"  repair apple-refund-reversals report <instance> [--after <event-id>] [--limit <n>]",
			"  repair apple-refund-reversals apply <instance> <store-event-id> --actor <name>",
			"      [--member-override-reason <why>]",
			"report is read-only, defaults to 100 events (at most 500), and returns nextAfter for paging.",
			"apply restores only attributed allocations and queues a fresh balance projection. It is",
			"repeatable, names the operator (--actor or QUOTUM_ACTOR), and is audited. An organization",
			"whose members manage it needs --member-override-reason <why>. Exit 2 means blocked rows",
			"need manual review; processed store events are never replayed or reset.",
		],
		accepts: (args) => args[0] === "report" || args[0] === "apply",
	},
	{
		path: ["usage", "scopes"],
		file: "composition/cli/usage-scopes.ts",
		usage: "usage scopes report|snapshot|verify",
		summary: "Prepare and verify the declared meter-limit scope transition",
		environment: "POSTGRES_URI, optional BILLING_POSTGRES_PREPARED_STATEMENTS",
		details: [
			"  usage scopes report [--project <instance>] [--limit <n>] [--json]",
			"  usage scopes snapshot --out <file>",
			"  usage scopes verify --baseline <file> [--json]",
			"report lists, per meter-limited feature, the scope each published or pinned plan version",
			"declares, the accounts whose open windows the declared scope will sum, and what blocks the",
			"upgrade; at most <n> account groups per project (default 50). Exits 2 when blocking items",
			"exist. snapshot records usage windows, active holds and unbilled usage before `quotum",
			"migrate`, into a new file. verify checks the migrated database against it and exits 2 when",
			"a check fails: start the service only once it passes.",
		],
		accepts: (args) => args[0] === "report" || args[0] === "snapshot" || args[0] === "verify",
	},
	{
		path: ["bootstrap"],
		file: "platform-bootstrap.ts",
		usage: "bootstrap --check | --apply [--credentials-out <path>]",
		summary: "Apply the BILLING_PLATFORM_BOOTSTRAP_JSON topology and issue its credentials",
		environment: "POSTGRES_URI, BILLING_PLATFORM_BOOTSTRAP_JSON",
		accepts: (args) =>
			(args.length === 1 && (args[0] === "--check" || args[0] === "--apply")) ||
			(args.length === 3 &&
				args[0] === "--apply" &&
				args[1] === "--credentials-out" &&
				args[2]?.trim() !== ""),
	},
	{
		path: ["catalog", "provision"],
		file: "composition/cli/catalog-provision.ts",
		usage: "catalog provision",
		summary: "Import the store products declared in BILLING_CATALOG_IMPORT_JSON",
		environment: "POSTGRES_URI, BILLING_CATALOG_IMPORT_JSON",
		accepts: none,
	},
	{
		path: ["catalog"],
		file: "composition/cli/catalog.ts",
		usage:
			"catalog schedules list|get|operation|preview|execute|retry <account> [file-or-id] [key] | catalog pricing simulate|preview|execute <request.json> [key] | status | diff <file> | push <file> [--force] | format <file> [--write] | provision | bindings list|adopt <file> [--instance <key> ...]",
		summary: "Read, preview or publish the catalog through the API, or print a file canonically",
		environment:
			"BILLING_BASE_URL, BILLING_PROJECT_API_KEY (or BILLING_PROJECT_KEY); diff, push and bindings also BILLING_OPERATOR_API_KEY and optional BILLING_ACTOR; with --instance instead POSTGRES_URI, QUOTUM_SECRETS_KEY_ID, QUOTUM_SECRETS_KEY_BASE64, QUOTUM_AUTH_SECRET and optional QUOTUM_ACTOR; format needs none",
		details: [
			"  catalog status|diff <file>|push <file> [--force]|bindings list|bindings adopt <file>",
			"      [--instance <key> [--actor <name>] [--member-override-reason <why>]]",
			"--instance runs the command against the database as the operator, with no project key and no",
			"/v1: an inactive environment has no key and /v1 refuses it. diff, push and bindings adopt take",
			"--actor (or QUOTUM_ACTOR), recorded as operator:<name>, and an organization whose members",
			"manage it also needs --member-override-reason <why>. Without --instance the command calls",
			"the API at BILLING_BASE_URL.",
		],
		accepts: acceptsCatalog,
	},
	{
		path: ["connections", "rotate-secrets"],
		file: "composition/cli/connections-rotate-secrets.ts",
		usage: "connections rotate-secrets",
		summary: "Re-encrypt stored connection secrets with the active key",
		environment:
			"POSTGRES_URI, QUOTUM_SECRETS_KEY_ID, QUOTUM_SECRETS_KEY_BASE64, QUOTUM_SECRETS_PREVIOUS_KEY_ID, QUOTUM_SECRETS_PREVIOUS_KEY_BASE64",
		accepts: none,
	},
	{
		path: ["connections"],
		file: "composition/cli/connections.ts",
		usage: "connections list|draft|validate|commit|disable <instance> ...",
		summary: "Configure an instance's Stripe, Apple, Google and projection connections",
		environment:
			"POSTGRES_URI, QUOTUM_SECRETS_KEY_ID, QUOTUM_SECRETS_KEY_BASE64, QUOTUM_AUTH_SECRET, optional QUOTUM_ACTOR and BILLING_PROJECTION_* receiver settings",
		details: [
			"  connections list <instance>",
			"  connections draft <instance> <stripe|apple|google|projection> --settings <file>",
			"      [--secrets-file <file>|-] [--secret-out <new-file>] [--expected-revision <n>]",
			"  connections validate <instance> <kind> <draft-id>",
			"  connections commit <instance> <kind> <draft-id> [--wait-for-event <90s|10m>]",
			"  connections disable <instance> <kind> --expected-revision <n>",
			"Changes take --actor <name> (or QUOTUM_ACTOR) and an optional --request-key <key> for safe",
			"retries. Secrets come only from --secrets-file or stdin (-). A projection draft writes the",
			"generated receiver secret to --secret-out. Reads work on every organization; changing one",
			"whose members manage it in the merchant application needs --member-override-reason <why>.",
		],
		accepts: (args) => ["list", "draft", "validate", "commit", "disable"].includes(args[0] ?? ""),
	},
	{
		path: ["credentials"],
		file: "composition/cli/credentials.ts",
		usage: "credentials status|rotate|revoke <instance> ...",
		summary: "Inspect, rotate or revoke an instance's project API credentials",
		environment:
			"POSTGRES_URI, QUOTUM_SECRETS_KEY_ID, QUOTUM_SECRETS_KEY_BASE64, QUOTUM_AUTH_SECRET, optional QUOTUM_ACTOR",
		details: [
			"  credentials status <instance>",
			"  credentials rotate <instance> --access full|read_only --credentials-out <new-file>",
			"  credentials revoke <instance> --access read_only",
			"Changes take --actor <name> (or QUOTUM_ACTOR) and an optional --request-key <key> for safe",
			"retries. Rotation revokes the replaced key at once and writes the new one only to",
			"--credentials-out, in the platform bootstrap's format. Status works on every organization;",
			"changing one whose members manage it needs --member-override-reason <why>.",
		],
		accepts: (args) => ["status", "rotate", "revoke"].includes(args[0] ?? ""),
	},
	{
		path: ["webhooks"],
		file: "composition/cli/webhooks.ts",
		usage: "webhooks endpoints|deliveries <command> <instance> ...",
		summary: "Manage an instance's outbound webhook endpoints and redeliver their events",
		environment:
			"POSTGRES_URI, QUOTUM_SECRETS_KEY_ID, QUOTUM_SECRETS_KEY_BASE64, QUOTUM_AUTH_SECRET, optional QUOTUM_ACTOR and BILLING_PROJECTION_* receiver settings",
		details: [
			"  webhooks endpoints list <instance>",
			"  webhooks endpoints create <instance> --url <https-url> --secret-out <new-file>",
			"      [--event-types <type,...|all>] [--description <text>] [--enabled true|false]",
			"      [--request-key <key>]",
			"  webhooks endpoints update <instance> <endpoint-id> [--url <https-url>]",
			"      [--event-types <type,...|all>] [--description <text>] [--enabled true|false]",
			"  webhooks endpoints delete|test <instance> <endpoint-id>",
			"  webhooks endpoints rotate-secret <instance> <endpoint-id> --secret-out <new-file>",
			"      [--overlap-hours <n>] [--request-key <key>]",
			"  webhooks deliveries list <instance> [--endpoint <id>] [--status <status>]",
			"      [--event-type <type>] [--billing-account <id>] [--limit <n>] [--cursor <cursor>]",
			"  webhooks deliveries retry <instance> <delivery-id>",
			"  webhooks deliveries replay <instance> <endpoint-id> --from <time> --to <time>",
			"      [--event-types <type,...>]",
			"Changes take --actor <name> (or QUOTUM_ACTOR) and are audited; changing an organization",
			"whose members manage it in the merchant application needs --member-override-reason <why>.",
			"create and rotate-secret write the signing secret only to --secret-out, never to stdout;",
			"rerunning one with the same --request-key changes nothing and writes no file. An endpoint",
			"receives every event type unless --event-types names some; see docs/webhooks.md.",
		],
		accepts: (args) =>
			(args[0] === "endpoints" &&
				["list", "create", "update", "delete", "rotate-secret", "test"].includes(args[1] ?? "")) ||
			(args[0] === "deliveries" && ["list", "retry", "replay"].includes(args[1] ?? "")),
	},
	{
		path: ["environments"],
		file: "composition/cli/environments.ts",
		usage: "environments readiness|suspend|resume <instance> ...",
		summary: "Inspect environment setup, or suspend and resume an environment",
		environment:
			"POSTGRES_URI, QUOTUM_SECRETS_KEY_ID, QUOTUM_SECRETS_KEY_BASE64, QUOTUM_AUTH_SECRET, optional QUOTUM_ACTOR; suspend and resume need only POSTGRES_URI",
		details: [
			"  environments readiness <instance>",
			"  environments suspend <instance> --reason <why> [--actor <name>]",
			"  environments resume <instance> [--reason <why>] [--actor <name>]",
			"readiness reports informational setup findings and exits 2 while any remain.",
			"Neither readiness nor the deprecated production quota gates environment access.",
			"Both environments start active; issue a key with credentials rotate --access full.",
			"Suspend requires --reason. Changes to organizations with members require",
			"--member-override-reason <why>. Actor attribution is required for changes.",
		],
		accepts: (args) => ["readiness", "suspend", "resume"].includes(args[0] ?? ""),
	},
	{
		path: ["organizations"],
		file: "composition/cli/organizations.ts",
		usage:
			"organizations add-owner <organization> --email <address> | rename <organization> --name <name>",
		summary: "Make a signed-in person an organization's owner, or change the organization's name",
		environment: "POSTGRES_URI, optional QUOTUM_ACTOR and BILLING_POSTGRES_PREPARED_STATEMENTS",
		details: [
			"  organizations add-owner <organization-slug> --email <address>",
			"      [--actor <name>] [--member-override-reason <why>]",
			"  organizations rename <organization-slug> --name <name>",
			"      [--actor <name>] [--member-override-reason <why>]",
			"rename changes the display name only; the slug never changes. It works headless.",
			"The person must already have signed in to the merchant application with that address; this",
			"never creates a sign-in or sends mail. An existing owner is left as is, and any other",
			"membership is refused. An organization that already has members needs",
			"--member-override-reason <why>. The audit event names --actor (or QUOTUM_ACTOR) and the reason.",
		],
		accepts: (args) => args[0] === "add-owner" || args[0] === "rename",
	},
	{
		path: ["projects"],
		file: "composition/cli/projects.ts",
		usage: "projects rename <organization> <project> --name <name>",
		summary: "Change a project's display name on the project and both of its environments",
		environment: "POSTGRES_URI, optional QUOTUM_ACTOR and BILLING_POSTGRES_PREPARED_STATEMENTS",
		details: [
			"  projects rename <organization-slug> <project-key> --name <name>",
			"      [--actor <name>] [--member-override-reason <why>]",
			"Changes the display name only; the project key and the environment keys never change.",
			"An organization whose members manage it needs --member-override-reason <why>.",
		],
		accepts: (args) => args[0] === "rename",
	},
	{
		path: ["audit"],
		file: "composition/cli/audit.ts",
		usage:
			"audit list [--organization <slug>] [--action <name>] [--since <time>] [--until <time>] [--before <event-id>] [--limit <n>]",
		summary: "List the platform audit trail, newest first",
		environment: "POSTGRES_URI, optional BILLING_POSTGRES_PREPARED_STATEMENTS",
		details: [
			"  audit list [--organization <slug>] [--action <name>] [--since <time>] [--until <time>]",
			"      [--before <event-id>] [--limit <n>]",
			"Prints one page of events as JSON, newest first: id, createdAt (UTC), organization,",
			"principalId (null for operator commands, which name the operator in metadata), action,",
			"target and metadata. --since is inclusive and --until exclusive; both are ISO 8601 with a",
			"zone. --limit defaults to 50 and is at most 500. When more events remain, nextBefore is the",
			"last event's id: pass it as --before for the next page. Read-only; works headless.",
		],
		accepts: (args) => args[0] === "list",
	},
	{
		path: ["second-factor"],
		file: "composition/cli/second-factor.ts",
		usage: "second-factor reset --email <address> --reason <why>",
		summary: "Clear a merchant's authenticator after they lost it and their recovery codes",
		environment: "POSTGRES_URI, optional QUOTUM_ACTOR and BILLING_POSTGRES_PREPARED_STATEMENTS",
		details: [
			"  second-factor reset --email <address> --reason <why> [--actor <name>]",
			"Removes the person's authenticator and recovery codes, ends their console sessions and",
			"coding-client grants, and ends any sign-in in progress. They then sign in with their",
			"password and the emailed code that proves the mailbox, and set a new authenticator up.",
			"Confirm who is asking by a channel of your own first: this is the only way back for",
			"someone who has neither. It sends no mail. The audit event names --actor (or",
			"QUOTUM_ACTOR) and the reason.",
		],
		accepts: (args) => args[0] === "reset",
	},
	{
		path: ["merchant", "service-principal"],
		file: "composition/cli/merchant-service-principal.ts",
		usage: "merchant service-principal <name>",
		summary: "Create the merchant proxy's service token, printed once",
		environment: "POSTGRES_URI and the merchant platform settings",
		accepts: (args) => args.length === 1,
	},
	{
		path: ["mcp", "operator"],
		file: "composition/operator-mcp/index.ts",
		usage: "mcp operator --allow-writes --actor <name> --directory <private-directory>",
		summary: "Run the local operator MCP for self-hosted setup over stdio",
		environment:
			"POSTGRES_URI, QUOTUM_SECRETS_KEY_ID, QUOTUM_SECRETS_KEY_BASE64, QUOTUM_AUTH_SECRET; same optional settings as the operator commands",
		details: [
			"Requires explicit --allow-writes and --actor. The setup directory must exist with mode 700.",
			"Tools apply migrations, bootstrap topology, configure connections, issue credentials and",
			"publish catalogs directly through the operator CLI. Secrets remain in local files.",
			"This is operator authority over the configured database, separate from the read-only MCP",
			"and remote browser-approved proposals. Disconnect after setup. See docs/mcp.md.",
		],
		accepts: (args) => args.length > 0,
	},
	{
		path: ["mcp"],
		file: "mcp/index.ts",
		usage: "mcp",
		summary: "Run the read-only MCP server over stdio",
		environment: "QUOTUM_MCP_BASE_URL, QUOTUM_MCP_API_KEY",
		accepts: none,
	},
];

const builtinCommands = [
	{ usage: "healthcheck", summary: "Exit 0 when this instance's /ready answers 200" },
	{ usage: "init", summary: "Print newly generated secrets for a new deployment" },
	{ usage: "version", summary: "Print the build version" },
	{ usage: "help", summary: "Show this help" },
] as const;

const isHelpFlag = (arg: string) => arg === "--help" || arg === "-h";

export type QuotumCliResolution =
	| { kind: "help"; exitCode: 0 | 64; message?: string; command?: QuotumCommand }
	| { kind: "builtin"; name: "healthcheck" | "init" | "version" }
	| { kind: "command"; command: QuotumCommand; args: readonly string[] };

export function resolveQuotumCommand(argv: readonly string[]): QuotumCliResolution {
	const [first, ...rest] = argv;
	if (first === undefined) return { kind: "help", exitCode: 64, message: "Missing command." };
	if (first === "help" || isHelpFlag(first)) return { kind: "help", exitCode: 0 };
	if (first === "--version") return { kind: "builtin", name: "version" };
	if (first === "healthcheck" || first === "init" || first === "version") {
		if (rest.some(isHelpFlag)) return { kind: "help", exitCode: 0 };
		if (rest.length > 0)
			return { kind: "help", exitCode: 64, message: `${first} takes no arguments.` };
		return { kind: "builtin", name: first };
	}
	let match: QuotumCommand | undefined;
	for (const command of quotumCommands) {
		const selected = command.path.every((word, index) => argv[index] === word);
		if (selected && command.path.length > (match?.path.length ?? 0)) match = command;
	}
	if (match === undefined)
		return { kind: "help", exitCode: 64, message: `Unknown command: ${argv.join(" ")}` };
	const args = argv.slice(match.path.length);
	if (args.some(isHelpFlag)) return { kind: "help", exitCode: 0, command: match };
	if (!match.accepts(args))
		return {
			kind: "help",
			exitCode: 64,
			message: `Unexpected arguments for quotum ${match.path.join(" ")}.`,
			command: match,
		};
	return { kind: "command", command: match, args };
}

export function quotumCommandHelp(command: QuotumCommand): string {
	return [
		`Usage: quotum ${command.usage}`,
		...(command.details === undefined ? [] : ["", ...command.details]),
		"",
		command.summary,
		`Environment: ${command.environment}`,
	].join("\n");
}

export function quotumHelp(): string {
	const rows = [
		...quotumCommands.map((command) => [command.usage, command.summary] as const),
		...builtinCommands.map((command) => [command.usage, command.summary] as const),
	];
	const width = Math.max(...rows.map(([usage]) => usage.length));
	return [
		"Usage: quotum <command> [arguments]",
		"       quotum --env-file <path> <command> [arguments]",
		"",
		"Commands:",
		...rows.map(([usage, summary]) => `  ${usage.padEnd(width)}  ${summary}`),
		"",
		"Commands read the environment or an explicitly named --env-file; automatic .env discovery is disabled.",
		"See docs/deployment.md.",
	].join("\n");
}

export interface QuotumChildProcess {
	/** Resolves to the exit code, or 128 plus the signal number when a signal ended the process. */
	readonly exited: Promise<number>;
	kill(signal: NodeJS.Signals): void;
}

export interface QuotumSignalSource {
	on(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
	off(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
}

export interface QuotumCliDependencies {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly envFileReadable: (path: string) => Promise<boolean>;
	readonly spawn: (cmd: string[]) => QuotumChildProcess;
	readonly signals: QuotumSignalSource;
	readonly fetch: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
	readonly stdout: (line: string) => void;
	readonly stderr: (line: string) => void;
	readonly now: () => Date;
}

/** Signals a supervisor such as Docker or tini sends to the CLI itself rather than to its child. */
const forwardedSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const sourceRoot = join(import.meta.dir, "..", "..");

export async function runQuotumCli(
	argv: readonly string[],
	overrides: Partial<QuotumCliDependencies> = {},
): Promise<number> {
	const dependencies: QuotumCliDependencies = {
		env: process.env,
		envFileReadable: async (path) => {
			try {
				await access(path, constants.R_OK);
				return (await stat(path)).isFile();
			} catch {
				return false;
			}
		},
		spawn: (cmd) => Bun.spawn({ cmd, stdio: ["inherit", "inherit", "inherit"] }),
		signals: process,
		fetch: (url, init) => fetch(url, init),
		stdout: writeStdout,
		stderr: writeStderr,
		now: () => new Date(),
		...overrides,
	};
	// The operator must name the file explicitly. Keep ambient .env discovery disabled in both
	// this process and its children; Bun loads only this file before dispatching the command.
	if (argv[0] === "--env-file") {
		const file = argv[1];
		if (!file?.trim() || file.startsWith("--") || argv.length < 3) {
			dependencies.stderr("Usage: quotum --env-file <path> <command> [arguments]");
			return 64;
		}
		// Bun silently ignores a missing explicit file. Refuse that here so an operator cannot
		// accidentally fall back to another database's inherited settings after a typo.
		if (!(await dependencies.envFileReadable(file))) {
			dependencies.stderr("The selected --env-file must be a readable regular file.");
			return 64;
		}
		return runChild(
			[
				process.execPath,
				"--no-env-file",
				"--env-file",
				file,
				join(sourceRoot, "cli.ts"),
				...argv.slice(2),
			],
			dependencies,
		);
	}
	const resolution = resolveQuotumCommand(argv);
	switch (resolution.kind) {
		case "help": {
			const write = resolution.exitCode === 0 ? dependencies.stdout : dependencies.stderr;
			if (resolution.message !== undefined) write(resolution.message);
			write(resolution.command ? quotumCommandHelp(resolution.command) : quotumHelp());
			return resolution.exitCode;
		}
		case "builtin":
			if (resolution.name === "healthcheck") return healthcheck(dependencies);
			if (resolution.name === "init") dependencies.stdout(renderInitEnv(dependencies.now()));
			else dependencies.stdout(buildVersion(dependencies.env));
			return 0;
		case "command":
			return runChild(
				[
					process.execPath,
					"--no-env-file",
					join(sourceRoot, resolution.command.file),
					...resolution.args,
				],
				dependencies,
			);
	}
}

async function runChild(cmd: string[], dependencies: QuotumCliDependencies): Promise<number> {
	const child = dependencies.spawn(cmd);
	const forward = (signal: NodeJS.Signals) => child.kill(signal);
	for (const signal of forwardedSignals) dependencies.signals.on(signal, forward);
	try {
		return await child.exited;
	} finally {
		for (const signal of forwardedSignals) dependencies.signals.off(signal, forward);
	}
}

async function healthcheck(dependencies: QuotumCliDependencies): Promise<number> {
	const port = dependencies.env.PORT?.trim() || "3000";
	if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65_535) {
		dependencies.stderr(`healthcheck: PORT must be a TCP port, got ${JSON.stringify(port)}`);
		return 1;
	}
	try {
		const response = await dependencies.fetch(`http://127.0.0.1:${port}/ready`, {
			signal: AbortSignal.timeout(3000),
		});
		await response.body?.cancel();
		if (response.status === 200) return 0;
		dependencies.stderr(`healthcheck: /ready answered ${response.status}`);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		dependencies.stderr(`healthcheck: /ready is unreachable (${reason})`);
	}
	return 1;
}

function buildVersion(env: Readonly<Record<string, string | undefined>>): string {
	const version = env.BUILD_VERSION?.trim() || "0.0.0-dev";
	const commit = env.BUILD_COMMIT?.trim();
	return commit ? `${version} (${commit})` : version;
}
