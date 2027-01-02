# Deployment and configuration

- Document kind: Current behavior
- Sources: [runtime settings](../src/env.ts), [merchant settings](../src/platform/config.ts), [encryption keys](../src/platform/connections/cipher.ts).
## Container image

The [Dockerfile](../Dockerfile) builds a multi-stage image on `oven/bun:1.4.2` containing `src/`,
`migrations/`, `contracts/`, the `quotum` operator CLI, and production dependencies. It listens on
`PORT` (default `3000`) and runs `bun run src/index.ts`.

Released images are published to `ghcr.io/quotumapp/quotum` for `linux/amd64` and `linux/arm64`.
Each [GitHub Release](https://github.com/quotumapp/quotum/releases) records the image digest in its
`image.json` asset; pin
deployments to it rather than to the moving `X.Y` or `latest` tags. To build locally instead:

```sh
build_commit=$(git rev-parse HEAD)
build_version="0.0.0-dev.$build_commit"
docker build -t quotum-api:local \
  --build-arg BUILD_VERSION="$build_version" --build-arg BUILD_COMMIT="$build_commit" .

docker run --rm --env-file .env -p 3000:3000 quotum-api:local
```

Run migrations from the same image before starting a new version:

```sh
docker run --rm --env-file .env quotum-api:local quotum migrate
```

### Operator CLI

Operator commands ship in the image as `quotum` on its `PATH`. Run them in a one-off container
(`docker run --rm --env-file .env <image> quotum <command>`) or in a running one (`docker exec`). In
a source checkout, `bun run quotum <command>` is equivalent, and the existing package scripts keep
working. Each command runs as its own process, reads its settings from the environment, and exits
with that command's status. Automatic `.env` discovery is disabled. To load a particular file,
use `quotum --env-file /absolute/path/operator.env <command>` (or
`bun run quotum --env-file /absolute/path/operator.env <command>`). The file must exist and be
readable; an invalid path exits `64` before the command starts. Bun's environment-file syntax and
precedence apply: already exported variables take precedence over file values. Children inherit
the selected settings and keep automatic discovery disabled.
`quotum <command> --help` prints a command's
usage and the settings it reads without running it; an unknown command or unexpected arguments exit
`64` before anything runs.

This is the host operator's tool, not a merchant's: the commands that manage connections and
credentials open the database directly and need its connection string and the service's secrets, so
they belong wherever the service runs. While the merchant platform runs, an organization with
members is managed by them in the merchant application. Operators may still read it with
`quotum connections list`, `quotum credentials status`, `quotum environments readiness` and
`quotum webhooks endpoints list`, and
change it only by naming the reason with `--member-override-reason <why>`, which the audit event
records beside `--actor`. A headless deployment has no members to defer to and needs no reason.

| Command | Purpose |
| --- | --- |
| `quotum repair auto-topups report` / `resume` | Inspect jobs requiring review or resume the saved operation after investigation; see [recovery operations](operations.md#automatic-top-up-completion-recovery). |
| `quotum migrate` / `quotum migrate status` | Apply pending migrations, or verify the applied checksums. |
| `quotum partitions status` / `ensure [--months <n>]` | Report or extend the monthly [usage partitions](operations.md#usage-partitions). |
| `quotum licenses sync --instance <key> --actor <name>` | Materialize up to 100 customers’ license pools (maximum 500 with `--limit`); resume using `--after <nextAfter>` until `nextAfter` is null. Idempotent, preserves pool IDs, and requires `--member-override-reason` for member-managed organizations. |
| `quotum repair apple-refund-reversals report <instance>` / `apply <instance> <store-event-id> --actor <name>` | Inspect and [repair credits stranded by processed Apple refund reversals](operations.md#apple-refund-reversal-repairs). Reports are read-only; apply is audited and requires a member override when applicable. |
| `quotum usage scopes report [--project <instance>] [--limit <n>] [--json]` | Read-only report of what [declared meter-limit scope](upgrade-transitions.md#declared-meter-limit-scope) will change; exits `2` while blocking items remain. |
| `quotum usage scopes snapshot --out <file>` | Records usage windows, active holds and unbilled usage before `quotum migrate` in the [declared-scope transition](upgrade-transitions.md#move-with-a-verified-transition); never overwrites a file. |
| `quotum usage scopes verify --baseline <file> [--json]` | Checks the migrated database against the snapshot; exits `2` when a check fails, and the service must not start until it passes. |
| `quotum bootstrap --check` / `--apply [--credentials-out <path>]` | The [platform bootstrap](#first-start). |
| `quotum catalog provision` | Import the store products in `BILLING_CATALOG_IMPORT_JSON`. |
| `quotum catalog status` / `diff <file>` / `push <file> [--force]` / `bindings list` / `adopt <file>` | [Catalog automation](catalog.md) over HTTP. With `--instance <key>` it runs [against the database](catalog.md#without-a-project-key---instance) instead, for an environment that has no project key. `bindings adopt` also [registers App Store and Google Play products](catalog.md#register-an-app-store-or-google-play-product). |
| `quotum catalog format <file> [--write]` | Print a catalog file in the [canonical spelling](catalog.md#canonical-intent), or rewrite it; needs no API or database. |
| `quotum connections list` / `draft` / `validate` / `commit` / `disable` | [Headless connection setup](providers.md#headless-connection-setup) for Stripe, Apple, Google Play, sandbox Paddle and projections. Changes to an organization with members need `--member-override-reason`. |
| `quotum setup stripe prepare` / `apply` / `status` / `verify` | [Resumable real Stripe onboarding](stripe-setup.md) against an already running public HTTPS deployment. Separate private provisioning/runtime keys; no payment is taken. |
| `quotum mcp operator --allow-writes --actor <name> --directory <path>` | [Local operator setup tools](mcp.md#local-operator-mcp-for-self-hosted-setup), with explicit host database authority and private input files. |
| `quotum credentials status` / `rotate` / `revoke` | Inspect, [rotate](operations.md#project-credentials) or revoke an instance's project API keys. Changes to an organization with members need `--member-override-reason`. |
| `quotum webhooks endpoints list` / `create` / `update` / `delete` / `rotate-secret` / `test`, `quotum webhooks deliveries list` / `retry` / `replay` | Manage an instance's [outbound webhook endpoints](webhooks.md#operator-cli) without a project key; a signing secret goes only to the new file `--secret-out` names. Changes to an organization with members need `--member-override-reason`. |
| `quotum environments readiness` | Inspect [informational setup checks](#production-availability-and-setup); these do not gate environment access or credential issuance. |
| `quotum environments suspend <instance> --reason <why>` / `resume <instance>` | [Stop an active environment at once and bring it back](#suspend-and-resume-an-environment). Needs only `POSTGRES_URI`. Changes to an organization with members need `--member-override-reason`. |
| `quotum audit list [--organization <slug>] [--action <name>] [--since <time>] [--until <time>] [--limit <n>]` | Read the platform audit trail, newest first, as one JSON page: connection, credential, environment and webhook endpoint changes and owner hand-offs, with the `--actor` an operator command recorded in `metadata`. `nextBefore` continues the listing with `--before`. Read-only, needs only `POSTGRES_URI`, and works headless. Catalog and promotion history are not in it. |
| `quotum organizations add-owner <organization> --email <address>` | Hand an organization to a person: [make a merchant user who has signed in an owner](#hand-an-organization-to-an-owner). Refused in headless mode. |
| `quotum organizations rename <organization> --name <name>` / `quotum projects rename <organization> <project> --name <name>` | [Change a display name](#rename-an-organization-or-project). The slug and keys never change. Works headless. |
| `quotum second-factor reset --email <address> --reason <why>` | [Reset a merchant's authenticator](#merchant-second-factor) after they lost it and their recovery codes. Refused in headless mode. |
| `quotum connections rotate-secrets` | [Encryption-key rotation](#encryption-key-rotation). |
| `quotum merchant service-principal <name>` | The [merchant proxy service principal](#merchant-proxy-service-principal). Refused in headless mode. |
| `quotum mcp` | The read-only [stdio MCP server](mcp.md#run-over-stdio). |
| `quotum mcp operator --allow-writes --actor <name> --directory <private-directory>` | The separate [local operator MCP](mcp.md#local-operator-mcp-for-self-hosted-setup) for agent-driven setup. Uses database/operator authority and writes secrets only to local files. |
| `quotum healthcheck` | Exit `0` only when this instance's `/ready` answers `200`, for container health checks. |
| `quotum init` | Print a newly generated `QUOTUM_SECRETS_KEY_*`, `QUOTUM_AUTH_SECRET` and `BILLING_OPERATOR_API_KEY`. |
| `quotum version`, `quotum help` | Build version and command list. |

`bootstrap`, `catalog`, `partitions`, `repair apple-refund-reversals`, `usage scopes`, `connections`, `credentials`, `environments`
and `webhooks` report a failure as one line on stderr and exit `64` for wrong arguments or `1` otherwise. A missing table reads as "the
database schema is not migrated", and an invalid `BILLING_PLATFORM_BOOTSTRAP_JSON` names the field
at fault.

`quotum init` prints secrets on purpose: redirect it to a file only you can read
(`umask 077; quotum init > quotum.env`) and move the values to your secret manager. The image's
working directory is not writable by its `bun` user, so point `--credentials-out` at a mounted
directory that user can write, or at `/tmp` in the running container, and copy the file out.

### Headless Docker Compose

`deploy/compose` runs a [headless](#headless-mode) deployment with its own Postgres:

```sh
cd deploy/compose
cp .env.example .env && chmod 600 .env
docker run --rm ghcr.io/quotumapp/quotum:<version> quotum init >> .env
# Set QUOTUM_VERSION, ideally pinned by digest, and POSTGRES_PASSWORD in .env.
docker compose up -d
```

- **Services.**
  - `postgres` keeps its data in the `postgres-data` volume. Back it up, and back up
    `QUOTUM_SECRETS_KEY_BASE64` separately: without it, the stored connections are unreadable.
  - `migrate` applies pending migrations on every `up`.
  - `api` starts only after the migrations succeed. It publishes the API on
    `127.0.0.1:${QUOTUM_PORT:-3000}` and reports its health with `quotum healthcheck`.
- **Operator commands.** Run them in the API container, such as
  `docker compose exec api quotum bootstrap --check`.
- **TLS.** `compose.tls.yaml` adds Caddy with automatic HTTPS for `QUOTUM_DOMAIN`:
  `docker compose -f compose.yaml -f compose.tls.yaml up -d`.
  - The API is then reachable only through Caddy, so `BILLING_TRUST_PROXY_HEADERS=true` is safe.
  - Caddy strips `Cf-Connecting-Ip`, which Quotum would otherwise trust.
  - Caddy answers `/metrics` with `404`. Scrape metrics from the private network instead.
- **Smoke test.** `smoke.sh` starts a fresh stack and checks it end to end: migrations, readiness,
  usage partitions, bootstrap and an authenticated `/v1` call. CI runs it against every image it
  builds.

## Required variables

Copy [`.env.example`](../.env.example) and fill in real values. The service refuses to start when a
required value is missing or unsafe for the selected environment.

| Variable | Purpose |
| --- | --- |
| `POSTGRES_URI` | Direct connection string for [PostgreSQL 18 or newer](#postgres). Neon-compatible Postgres works. |
| `BILLING_ENV` | `development`, `test`, or `production` (default). Production requires the operator key. Projection receivers and Stripe return URLs need HTTPS in every environment; only a headless deployment can approve [private receivers](providers.md#private-receivers-headless-only). The merchant settings below are required only when `QUOTUM_CONSOLE_ENABLED=true`. |
| `BILLING_OPERATOR_API_KEY` | Operator credential for catalog publication, replay, reconciliation, and admin metrics. At least 16 characters, separate from project credentials. Required in production. |
| `QUOTUM_SECRETS_KEY_ID`, `QUOTUM_SECRETS_KEY_BASE64` | Identifier and base64 32-byte AES key that encrypts stored provider and projection connections. Keep the key outside Postgres and its backups. Rotate with `quotum connections rotate-secrets`. |
| `QUOTUM_PROJECT_LIMIT` | Positive integer, default `5`: maximum logical projects per organization for self-service creation. Each project includes both active environments and counts once, including suspended projects. Lowering it preserves existing projects and only blocks additional creation. Operator bootstrap is not subject to this cap. |
| `QUOTUM_ORGANIZATION_LIMIT` | Positive integer, default `5`: maximum organizations one person may own. Only active organizations where they hold the Owner role count, so one they merely belong to, or that is suspended, does not. It bounds self-service creation, both the first organization during onboarding and `POST /api/platform/organizations`. Lowering it preserves existing organizations and only blocks additional creation. Operator bootstrap and `quotum organizations add-owner` are not subject to this cap. |
| `QUOTUM_CONSOLE_ENABLED` | `false` (default) runs [headless](#headless-mode): `/v1` and workers only. `true` also serves the merchant console (`/api` sign-in, onboarding, teams and remote MCP) and makes every setting below required. Organizations and projects exist in both modes; the flag only removes the management surface. |
| `MERCHANT_ORIGIN`, `MERCHANT_PUBLIC_URL` | Merchant origin and public/legal-page URL. Both must be explicitly set to nonblank values in production, including when `BILLING_ENV` is unset. Development and test defaults are `https://app.quotum.dev` and `https://quotum.dev`. The merchant origin must be exact HTTPS outside tests. |
| `QUOTUM_AUTH_SECRET` | Operator-owned secret for Quotum sessions and token HMACs, at least 32 characters. Never reuse another secret. |
| `MERCHANT_TERMS_VERSION`, `MERCHANT_PRIVACY_VERSION` | Approved legal document versions. Signup outside test mode refuses draft versions. |
| `QUOTUM_EMAIL_PROVIDER` | Required explicit choice: `cloudflare` or `resend`. No default or automatic failover. |
| `QUOTUM_EMAIL_FROM` | Quotum's sender email address, from a domain verified with the selected provider. |
| `QUOTUM_EMAIL_CLOUDFLARE_ACCOUNT_ID`, `QUOTUM_EMAIL_CLOUDFLARE_API_TOKEN` | Required only for Cloudflare Email Service. |
| `QUOTUM_EMAIL_RESEND_API_KEY` | Required only for Resend. Use a key permitted to send from the configured domain. |
| `MERCHANT_SIGNUP_ENABLED` | Defaults to `true`; set `false` to close registration. |
| `MERCHANT_GOOGLE_CLIENT_ID`, `MERCHANT_GOOGLE_CLIENT_SECRET` | Optional Google sign-in. Register `https://<merchant-origin>/api/auth/callback/google`. |

While the merchant platform runs, merchant authentication is always on: there is no switch to
serve `/api` without it, and the process refuses to start until the settings above validate, even
with signup disabled. Only `BILLING_ENV=test` permits absent email configuration, and runtime wiring
still requires an injected capture mailer. Explicit partial configuration is rejected in tests too.
SMTP is not an available configuration selector. Close signup explicitly until the deployment is
ready.

### Headless mode

Headless is the default. Unset, blank, or `QUOTUM_CONSOLE_ENABLED=false` runs Quotum without the
merchant platform. It is for operators who run Quotum for their own products and have no merchant web application: the process serves the `/v1`
API, the provider webhooks and every worker, and nothing else.

- `/api/*`, merchant sign-in, onboarding, teams, step-up confirmation and merchant email do not
  exist. Those paths answer like any other unknown path. Remote MCP needs merchant sign-in, so
  `QUOTUM_MCP_ENABLED=true`, `QUOTUM_MCP_WRITES_ENABLED=true`,
  `QUOTUM_MCP_SANDBOX_EXECUTION_ENABLED=true` and `QUOTUM_MCP_AUTO_EXECUTION_ENABLED=true` are refused at startup. The stdio
  [MCP server](mcp.md) still works.
- `QUOTUM_AUTH_SECRET`, `MERCHANT_*` and `QUOTUM_EMAIL_*` become optional for the server, which
  ignores them when set, except that the retired names in the next section are still refused. The
  `quotum connections`, `quotum credentials` and `quotum environments` commands still need
  `QUOTUM_AUTH_SECRET`, which keys their request fingerprints, and `quotum webhooks` reads it too.
- Everything else is unchanged: `POSTGRES_URI`, `BILLING_OPERATOR_API_KEY` in production, and the
  `QUOTUM_SECRETS_KEY_*` key, which still decrypts stored connections. Provider webhooks, the
  connection-version verification route and, when `STRIPE_APP_*` is configured, the Stripe App
  event ingress keep working.
- There are no **Integrations** screens: configure connections with the
  [`quotum connections`](providers.md#headless-connection-setup) commands and manage project API
  keys with `quotum credentials`. Declare production `active` in the bootstrap manifest; both
  environments are available without an activation approval
  with `quotum environments`.

The flag is read at startup and accepts only `true` or `false`; unset or blank means `false`. Set
`QUOTUM_CONSOLE_ENABLED=true` to enable the merchant console. A headless process logs
`Quotum running headless (/v1 and workers only). Set QUOTUM_CONSOLE_ENABLED=true for the merchant console.`
at startup. Switching modes needs a restart and no migration. A deployment that served the merchant
console before this default changed must set the flag; see
[Console off by default](upgrade-transitions.md#console-off-by-default).

### Quotum-owned email delivery

These are service-operator settings, not merchant registration fields or customer integrations.
Merchants register their recipient email address; Quotum sends verification, password reset, the
one-time code that sets up an authenticator, security notices, invitation and invite-request
messages through the selected adapter. Templates and authentication rules are independent of the provider.

Cloudflare example:

```dotenv
QUOTUM_EMAIL_PROVIDER=cloudflare
QUOTUM_EMAIL_FROM=no-reply@example.com
QUOTUM_EMAIL_CLOUDFLARE_ACCOUNT_ID=CHANGE_ME
QUOTUM_EMAIL_CLOUDFLARE_API_TOKEN=CHANGE_ME
```

Resend example (no Cloudflare credentials needed):

```dotenv
QUOTUM_EMAIL_PROVIDER=resend
QUOTUM_EMAIL_FROM=no-reply@example.com
QUOTUM_EMAIL_RESEND_API_KEY=CHANGE_ME
```

Onboard the sender domain with the selected provider before using production authentication.
Follow [Cloudflare's email sending setup](https://developers.cloudflare.com/email-service/get-started/)
or [Resend's domain verification](https://resend.com/docs/dashboard/domains/introduction), including
provider-required DNS records and the domain's SPF, DKIM and DMARC policy. Store API credentials
and `QUOTUM_AUTH_SECRET` in the deployment secret manager; never collect them in signup forms.

Both adapters use HTTPS, a ten-second timeout per request and at most three attempts. HTTP 429/5xx
responses retry with bounded backoff (250/500 ms, or numeric Retry-After capped at five seconds).
Other failures return the sanitized `EMAIL_DELIVERY_FAILED` error. Resend reuses one idempotency key
within a send's retries; each new send gets a fresh key. Provider acceptance does not establish inbox
delivery. CI uses synthetic transports and capture mailers, not external inboxes.

### Merchant second factor

Every password sign-in to the merchant application ends with a code from an authenticator app
(RFC 6238: SHA-1, six digits, 30-second steps) or with one of ten single-use recovery codes. Google
sign-in relies on Google's own verification at sign-in. Email is not a recurring factor:

- A person with no authenticator yet proves the mailbox with one emailed code, then sets one up and
  is shown their recovery codes before the session starts. That emailed code is not a sign-in: the
  session exchange, step-up and MCP authorization all refuse it. Once an authenticator is confirmed,
  emailed codes are refused with `OTP_NOT_ALLOWED`.
- A code works once. After it is accepted, only a code from a later 30-second step is, so a code
  cannot be replayed inside its validity window.
- Five wrong codes lock the person's second factor for 15 minutes, across authenticator and recovery
  codes (`ACCOUNT_TEMPORARILY_LOCKED`).
- Replacing the authenticator and regenerating recovery codes each need a current code. Setting one
  up on a live session needs a fresh sign-in, never the session cookie alone. Confirm in the
  same session within ten minutes. For first setup through Google, the sign-in proof must
  still be under five minutes old at confirmation. Restart setup if either deadline passes.
  An expired or replaced setup leaves the active authenticator intact.
- A step-up challenge is confirmed inline with a current code (or a recovery code): the console asks
  for it where the change is reviewed, with no second sign-in. Five wrong codes close that
  challenge, and they count towards the lockout above. A member with no authenticator cannot open a
  challenge (`SECOND_FACTOR_REQUIRED`) and sets one up first, which for a Google account needs a
  fresh Google sign-in. A code that signed someone in cannot confirm a challenge in the same
  30-second step, so the console asks for the next code.
- Someone who has lost both their authenticator and their recovery codes needs an operator:
  `quotum second-factor reset --email <address> --reason <why> --actor <you>`. Confirm who is asking
  by a channel of your own first. It clears the authenticator and recovery codes, ends the person's
  console sessions, coding-client grants and sign-ins in progress, and records the reason and the
  operator in an audit event. It sends no mail. The person then signs in with their password and the
  emailed code, and sets a new authenticator up. There is no self-service reset by email on purpose:
  a mailbox is not an authenticator.
- A security notice goes to the person's address when an authenticator is set up or replaced, when
  recovery codes are replaced, and when a recovery code signs someone in. It carries no link or
  code, and a delivery failure never undoes the change it reports.
- Authenticator secrets and recovery codes are stored encrypted with a key derived from
  `QUOTUM_AUTH_SECRET`, in the authentication library's versioned envelope. Do not change that secret
  while merchants have authenticators: a changed value makes every stored authenticator unreadable.

### Upgrade from the merchant-prefixed settings

This is a breaking configuration rename; old names are rejected even if new names are also set:

| Retired setting | Replacement |
| --- | --- |
| `MERCHANT_AUTH_SECRET` | `QUOTUM_AUTH_SECRET` |
| `MERCHANT_EMAIL_FROM` | `QUOTUM_EMAIL_FROM` |
| `MERCHANT_EMAIL_ACCOUNT_ID` | `QUOTUM_EMAIL_CLOUDFLARE_ACCOUNT_ID` |
| `MERCHANT_EMAIL_API_TOKEN` | `QUOTUM_EMAIL_CLOUDFLARE_API_TOKEN` |

Prepare the new configuration and roll it out together with the new application version. Add
`QUOTUM_EMAIL_PROVIDER` explicitly. Preserve the auth secret's exact value when renaming it;
renaming must not rotate sessions or token HMACs. Remove retired keys from the new process's
injected environment, and retain the previous configuration securely for rollback with the old
image. If the deployment uses a shared mutable Secret, coordinate the switch so old instances
cannot restart against new-only settings. This change needs no database migration.

## Postgres

Quotum requires PostgreSQL 18 or newer: the billing baselines default their UUID keys to
`uuidv7()`. On an older server `quotum migrate` fails at the first billing baseline. No PostgreSQL
extensions are required; customer and admin search uses built-in `text_pattern_ops` B-tree prefix
indexes rather than `pg_trgm`.

Requests and workers share one runtime pool, capped at 20 connections per process by default.
Replicas each own a pool, so size their combined connection budget against the database's capacity
and leave room for operators and other clients. These optional overrides keep the current defaults:

| Variable | Default | Range |
| --- | --- | --- |
| `BILLING_POSTGRES_MAX_CONNECTIONS` | `20` | 1–2147483647 |
| `BILLING_POSTGRES_IDLE_TIMEOUT_SECONDS` | `60` | 0–2147483; zero disables idle connection expiry |
| `BILLING_POSTGRES_MAX_LIFETIME_SECONDS` | `0` | 0–2147483; zero disables lifetime expiry |
| `BILLING_POSTGRES_CONNECTION_TIMEOUT_SECONDS` | Driver default, 30 seconds | 1–2147483 |
| `BILLING_POSTGRES_STATEMENT_TIMEOUT_MS` | `30000` | 0–2147483647 |
| `BILLING_POSTGRES_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS` | `30000` | 0–2147483647 |
| `BILLING_POSTGRES_TRANSACTION_TIMEOUT_MS` | `120000` | 0–2147483647 |

Values are base-ten integers; surrounding whitespace is accepted, but blank, fractional, exponent,
negative and out-of-range values fail startup. Zero disables a PostgreSQL session timeout.
Unset connection-establishment timeout settings leave the Bun option unspecified, preserving the
driver's existing connection-string behavior. The pool settings also apply to shared-factory
clients such as bootstrap, catalog provision, usage scopes and partition commands. Separate
operator clients, secret rotation, migrations and test-only pools retain their existing pool limits.
The prepared-statement switch remains `BILLING_POSTGRES_PREPARED_STATEMENTS`.
Bootstrap, catalog provision and connection-secret rotation honor the same setting as the server;
secret rotation keeps its single-connection pool.

These values are read at startup; restart every service process to change its pool. No database
migration is needed. The service bounds pooled sessions with these default limits:

| Setting | Default limit | When it is exceeded |
| --- | --- | --- |
| `statement_timeout` | 30 seconds | The statement is cancelled; the session continues. |
| `idle_in_transaction_session_timeout` | 30 seconds | The server ends the session. |
| `transaction_timeout` | 2 minutes | The server ends the session. |

A session that the server ends reaches the service as a closed connection, and the transaction
rolls back; the Postgres log names the limit. `quotum usage scopes` reads whole tables in one
snapshot and lifts the transaction limit for it. `quotum migrate` runs without a statement limit
and sets no transaction limit.

The three timeouts can be set independently. A nonzero `transaction_timeout` shorter than or equal
to either other timeout takes precedence over that longer limit and ends the session; the default
two-minute transaction limit leaves a slow statement's 30-second cancellation in control first.
Partition maintenance retains its existing transaction-local DDL timeout overrides.

For an Auto commercial action or store event replay, MCP holds an authorization lock
while the provider operation runs on separate connections. Only the lock transaction
lifts the idle and total transaction limits. The statement limit stays in force.
Changing the connection's approval settings may wait for that operation to finish.
If the lock transaction fails after dispatch, Quotum checks the saved commercial result
or the completed response without repeating the action or returning a hosted URL.

The driver sends the three settings as startup parameters. PgBouncer refuses a connection that
carries a startup parameter it does not track, with `unsupported startup parameter`, so list all
three in its `ignore_startup_parameters`. PgBouncer then drops them, and sessions behind it run
without these limits unless the database or its role sets them.

## First start

A fresh deployment needs no customer bootstrap. Start the service, then let merchants onboard
through the merchant application and configure providers and projections under **Integrations**.
A [headless](#headless-mode) deployment has no merchant application; it creates its topology and
credentials with the bootstrap below, and its connections with
[`quotum connections`](providers.md#headless-connection-setup).
Each environment is configured independently: save a draft, verify provider access or the signed
projection challenge, then commit. In the merchant application, production commits require a fresh
step-up grant. Changes take effect without restarts, and one customer's setup never affects global
readiness.

The `platform:bootstrap` manifest used in the [quickstart](quickstart.md) remains available as an
operator fixture for development and internal environments; it is not a sign-up prerequisite. The
bootstrap is declarative, additive and idempotent:

- It creates the declared organizations, logical projects and project instances that do not exist
  yet, so a later run can add an environment, a project or an organization.
- Every row already in the database must be declared with the same name, project, environment and
  lifecycle status. Any other difference, including a row the manifest omits, is refused before
  anything is written.
- It never updates or deletes a row, and never adds rows or credentials to an organization that has members (one onboarded through the merchant
  application) or is not active, and it does not apply the self-service project limit. To give an
  organization it created a person who can see it in the merchant application, [add an
  owner](#hand-an-organization-to-an-owner).
- It issues each declared credential once, into the `--credentials-out` file, so every run that
  issues one needs a new path.

`--check` prints the plan (`organizationsToCreate`, `logicalProjectsToCreate`,
`projectInstancesToCreate`, `credentialsToIssue`, `readOnlyCredentialsToIssue`) and exits `2` while
`--apply` has work to do, `0` once everything declared exists, and `1` when it refuses.

## Production availability and setup

Onboarding creates active sandbox and production environments together. Production does not need
an activation approval, a published catalog, a provider or a projection receiver before it can issue
a key or serve unrelated API operations. A bootstrap manifest must declare production `active`, or
explicitly `suspended` when it should be unavailable; `inactive` production is rejected.

Issue the first production key, or replace an existing one, through the console's API credentials
screen or the operator command:

```sh
quotum credentials rotate <instance> --access full --credentials-out <new-file> --actor <you>
quotum environments readiness <instance>
```

The credentials command writes the key once to an owner-only file and never prints it. Merchant
production issuance and rotation retain action-bound step-up authentication. Operators changing an
organization with members still need `--member-override-reason`.

`readiness` is informational: it reports connection validation, verified provider events, secret
availability and catalog setup, returning `2` for outstanding findings and `0` when checks pass.
Every finding has `gating: false`; `ready` describes setup checks, not environment availability.
A missing projection affects projection delivery. A missing or unverified live provider prevents
new provider operations, while webhook processing and recovery continue. Production connection
commits still require fresh validation and verified event delivery.

Use `quotum environments suspend` and `resume` to control availability. There is no separate
production quota or activation command. Existing pending production environments use the
[documented data transition](upgrade-transitions.md#production-active-from-creation).

## Hand an organization to an owner

An organization that `platform:bootstrap` created has no members, and an invitation cannot reach it:
invitations come from an existing member and never carry the Owner role. When the merchant
application runs, give the organization a person with:

```sh
quotum organizations add-owner <organization-slug> --email <address> --actor <you>
```

The person must already have signed in to the merchant application with that address, which is
active and verified. The command never creates a sign-in or sends mail; with an unknown address it
says so, and they sign in once and you run it again. It prints the membership and `added`, which is
`false` when the person already owned the organization. Nothing else changes: an existing
membership with another role or status is refused, because the merchant application owns those
changes, and the organization's member limit applies as it does to invitations.

An organization that already has members needs `--member-override-reason <why>`, as the connection
and credential commands do. The audit event `membership.operator_owner_added` names `--actor` and
the reason, and never the address. The command is refused in [headless mode](#headless-mode), where
no one can sign in. Once the organization has an owner, `quotum connections list` and `quotum
credentials status` still read it, and changes to it take a reason (see [Operator CLI](#operator-cli)).

## Rename an organization or project

Bootstrap never updates a row, so a name it created can only be changed with:

```sh
quotum organizations rename <organization-slug> --name <name> --actor <you>
quotum projects rename <organization-slug> <project-key> --name <name> --actor <you>
```

Both change the display name only. The organization slug, the project key and the environment keys
are what URLs, manifests, credentials and webhooks use, so they never change. A project's name is
set on the project and on each of its environments. Running either with the name already in place
changes nothing. Both need only `POSTGRES_URI` and work headless. An organization that has members
needs `--member-override-reason <why>`; the audit events `organization.renamed` and
`project.renamed` record the previous name, `--actor` and the reason. Nothing is ever deleted.

## Suspend and resume an environment

```sh
quotum environments suspend <instance> --reason <why> --actor <you>
quotum environments resume <instance> --actor <you>
```

Suspending an `active` environment is immediate and reversible: `/v1` answers its project keys
with `401 UNAUTHORIZED`, while provider webhooks, reconciliation and the workers carry on, so
financial state stays correct. It changes no key, connection or data. While an environment is suspended, `quotum credentials`,
`quotum connections` and `quotum environments readiness` and `activate` answer
`CONTEXT_UNAVAILABLE`, as they do for a deactivated one: rotate a leaked key first, or resume.
`resume` returns a `suspended` environment to `active`; a
production environment counts against the organization's production limit again while the merchant
platform runs, and a headless deployment has none to enforce. The commands move only between those
two states: an `inactive`, `deactivating` or `deactivated` environment is refused, and running a
command on an environment that is already there changes nothing. Both need only `POSTGRES_URI`, and
the audit events `environment.suspended` and `environment.resumed` record `--actor`, the reason and,
for an organization with members, `--member-override-reason`.

Suspension is not deactivation. Deactivation is the slower workflow that drains subscriptions,
invoices and jobs and then revokes every key; it is not available from the CLI.

## Merchant proxy service principal

Browsers never receive billing credentials. A separate merchant proxy forwards allowlisted
`/api/auth`, `/api/platform`, and scoped `/api/billing` operations with a database-backed service
principal. Create it once after migrations:

```sh
quotum merchant service-principal <worker-name>
```

Configure merchant authentication before running the command. The token is printed exactly once;
store it as the proxy's `MERCHANT_SERVICE_TOKEN`, alongside its `MERCHANT_API_URL`. It is never a
browser credential. The command refuses an existing name. This principal is required for app
requests, not for global `/ready` to report database/schema health.

Billing writes through `/api/billing` require an `Idempotency-Key`. The first request for a key
checks the member's capability, consumes the step-up grant a sensitive action needs, runs the
operation once and stores its status and body. Repeating the key with the same request, from the
same principal and, for step-up actions, the same session, returns the stored response without
running the operation again or needing another grant. A response is kept for 30 days; the same key
repeated later runs the operation again. A different request under the key is
`409 IDEMPOTENCY_CONFLICT`, and a repeat while the first is still running is
`409 OPERATION_IN_PROGRESS`. An operation that fails or answers 5xx releases the key, so a retry is
authorized again, with a new step-up grant where one is required; if the process stops mid-operation
the key stays in progress and the action needs a new key. A malformed percent-escape in the path is
`400 INVALID_REQUEST`, as on `/v1`. A response that disclosed a webhook signing secret is stored as
the answer a repeat gets from `/v1`, without the secret; see
[Outbound webhooks](webhooks.md#in-the-console).

## Optional variables

### Remote MCP

Remote MCP is disabled by default. Set `QUOTUM_MCP_ENABLED=true` and
`QUOTUM_MCP_PUBLIC_ORIGIN=https://api.example.com` to enable browser authorization and `/mcp`.
Use an exact HTTPS API origin and keep `MERCHANT_ORIGIN` on the merchant UI origin. The origins may
differ. The API validates Host and any Origin header against configured origins.

The public API ingress must expose `/mcp`, `/oauth/token`, `/oauth/revoke`, `/oauth/jwks`,
`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` and
`/.well-known/oauth-protected-resource/mcp` without adding the merchant service token or cookies.
The UI Worker owns `/oauth/authorize`, sign-in, organization selection and consent. It forwards
only the exact browser `/api/auth/oauth2/authorize`, `/continue`, `/consent` and platform MCP routes
in its allowlist. Keep arbitrary `/api/auth/*` routes inaccessible through the Worker.

| Variable | Purpose |
| --- | --- |
| `QUOTUM_MCP_ENABLED` | Enables browser authorization and `/mcp`. Default `false`. Requires `QUOTUM_CONSOLE_ENABLED=true` and `QUOTUM_MCP_PUBLIC_ORIGIN`. |
| `QUOTUM_MCP_PUBLIC_ORIGIN` | Exact HTTPS API origin for OAuth metadata and `/mcp`, without a path or trailing slash. Tests may use loopback HTTP. |
| `QUOTUM_MCP_WRITES_ENABLED` | Enables explicit billing change and management permission consent. Default `false`. Requires `QUOTUM_MCP_ENABLED=true`. |
| `QUOTUM_MCP_AUTO_EXECUTION_ENABLED` | Enables separate `quotum.auto` consent for [per-action settings](mcp.md#approval-settings). Default `false`. Requires writes. |
| `QUOTUM_MCP_SANDBOX_EXECUTION_ENABLED` | Enables opt-in `quotum.sandbox.execute` consent for additive sandbox catalog publication and create-only sandbox entities. Default `false`. Requires `QUOTUM_MCP_WRITES_ENABLED=true`. |

Remote permissions are role- and scope-capped per organization and granted only by explicit
consent. Clients need `quotum.read`, and requests for writes and direct sandbox execution need the
matching optional scopes. See [MCP server](mcp.md#propose-billing-changes) for the complete
permission, consent and browser contract guide.

Auto applies only to selected actions on the exact connection and target. The separate legacy
sandbox consent covers additive catalog publication and create-only entities. Ask requires
same-user browser approval and applicable step-up. Read grants cannot execute billing operations or expose provider secrets, authorization
material or credential values. Only `operations.write` unlocks `get_billing_configuration`.
Browser secret workflows stay browser-only. Grants without saved permission selections stay
read-only, including after refresh, and their pending approvals are refused. Reconnect before
preparing new proposals.

For a first deployment, prepare the matching schema (see the
[schema policy](operations.md#schema-and-upgrade-policy)), deploy the API with MCP disabled, deploy
the matching UI/BFF contract and routes, then enable MCP. `004_merchant.sql` adds OAuth provider
tables, signing keys, immutable grants, public coding-client registrations, proof binding, saved
permission selections, per-target approval settings and sandbox execution consent. Browser-approved changes also rely on atomic
billing receipts in `003_metering_and_pricing.sql`. Existing populated deployments require the
reviewed data-preserving transition in
[role-based remote MCP access](upgrade-transitions.md#role-based-remote-mcp-access) using a fresh
database backup and restore. Do not bypass migration checksums or reset production data.

Use remote MCP only on a matching schema, upgraded merchant API and matching console build. Run
smoke tests covering browser authorization, explicit consent, reads and change review before
enabling `QUOTUM_MCP_WRITES_ENABLED`. Enable `QUOTUM_MCP_SANDBOX_EXECUTION_ENABLED` separately only
after smoke tests cover direct sandbox execution. Enable Auto only after testing new consent,
settings confirmation, execution, revocation and secure pickup with the matching console. Disable the flags to stop remote ingress or
proposals while rolling the console back. Pending authorization flows from the older
environment-scoped transition must restart from the client.

The older [organization-scoped remote MCP](upgrade-transitions.md#organization-scoped-remote-mcp)
cutover remains a separate transition, and grants are never expanded from environment access
without new consent. See [MCP server](mcp.md#connect-in-a-browser) for identity, scope, lifetimes
and revocation.

### Stripe Apps OAuth

Optional and part of the merchant platform: merchants can install a Stripe App that the operator
publishes, based on [`stripe-app/stripe-app.example.json`](../stripe-app/stripe-app.example.json),
instead of entering a restricted key. `STRIPE_APP_CLIENT_ID` enables it and requires the rest.

| Variable | Purpose |
| --- | --- |
| `STRIPE_APP_ID` | The Stripe App resource id (`app_…`), required when OAuth is enabled; distinct from the OAuth client id and manifest package id. Used to reconcile current installations before disabling a connection. |
| `STRIPE_APP_CLIENT_ID` | The app's OAuth client id. Unset or empty disables Stripe Apps OAuth. |
| `STRIPE_APP_REDIRECT_URI` | The HTTPS OAuth callback registered with the app, served by the merchant application. |
| `STRIPE_APP_TEST_AUTHORIZE_URL`, `STRIPE_APP_LIVE_AUTHORIZE_URL` | The app's install links from the Stripe Dashboard, under `https://marketplace.stripe.com/oauth/v2/authorize`. |
| `STRIPE_APP_TEST_API_KEY`, `STRIPE_APP_LIVE_API_KEY` | The app owner's `sk_test_` and `sk_live_` secret keys, which exchange/refresh OAuth tokens and read this app’s installations. |
| `STRIPE_APP_TEST_WEBHOOK_SECRET`, `STRIPE_APP_LIVE_WEBHOOK_SECRET` | Signing secrets for app events delivered to `/v1/stripe-app/webhooks/test` and `/v1/stripe-app/webhooks/live`. |

The app resource id, client id and redirect URI are checked at startup; each mode's key, secret and install link are
checked when that mode is first used. Installing the app happens in the merchant application. With
the settings present, a [headless](#headless-mode) process still refreshes existing OAuth
connections and processes app events, including deauthorization.

### Customer erasure keys

Optional. Erasing a billing account rewrites its row to an anonymized stub and leaves a tombstone
that keeps the original id from being created again for a while, so a late provider event or a
stale write cannot bring the account back. The tombstone stores a keyed digest, HMAC-SHA256 over
the project instance and the id, never the id; the key lives in the environment, not in the
database. The key is separate from `QUOTUM_SECRETS_KEY_BASE64` on purpose: a digest cannot be
re-keyed without the original id, so it must not change when connection secrets rotate.

| Variable | Purpose |
| --- | --- |
| `BILLING_ERASURE_KEY_ID` | Label stored beside each digest: 1 to 64 letters, digits, `.`, `_` or `-`. Set together with the key. |
| `BILLING_ERASURE_KEY_BASE64` | At least 32 random bytes, base64: `openssl rand -base64 32`. |
| `BILLING_ERASURE_PREVIOUS_KEY_ID`, `BILLING_ERASURE_PREVIOUS_KEY_BASE64` | The key being retired, as a pair. Must have a different id. |
| `BILLING_ERASURE_TOMBSTONE_DAYS` | How long a tombstone blocks the id, 7 to 365 (`30`). It applies to tombstones written afterwards. |

Rotate by deploying a new key id with the old pair as the previous key, and keep the previous key
for at least the tombstone window; digests written under it keep matching until they expire.
Startup fails when a live tombstone names a key id that is configured as neither the current nor
the previous key, because the guard could not match it and would let the erased id return without
an error. With no key configured, nothing is matched and the creation paths run unchanged.

### Other optional variables

Defaults in parentheses.

- `BILLING_AUTH_MODE=api_key|gateway` (`api_key`). Use `gateway` only when a trusted gateway
  enforces access to non-webhook `/v1/*` routes and sends `x-billing-project-key` and
  `x-billing-credential-access` (`full` or `read_only`); it also requires
  `BILLING_TRUST_GATEWAY_PROJECT_HEADER=true`.
- `BILLING_PROJECTION_ALLOWED_NETWORKS` (unset). Headless only: comma-separated private networks or
  addresses, such as `10.20.0.0/16,fd00::/8`, that projection receivers may resolve to besides
  public addresses. See [private receivers](providers.md#private-receivers-headless-only) for the
  allowed ranges and the risks. Starting with it while the merchant platform is on is an error.
- `BILLING_PROJECTION_ALLOW_INSECURE_HTTP=true|false` (`false`). Headless only: also accept
  `http://` receiver URLs when every resolved address is in an approved network. Requires
  `BILLING_PROJECTION_ALLOWED_NETWORKS`. The projection secret then crosses that network in
  cleartext.
- `BILLING_TRUST_PROXY_HEADERS=true|false` (`false`). When `false`, rate-limit keys ignore
  `cf-connecting-ip` and `x-forwarded-for`. Enable only behind trusted ingress that strips client-supplied
  forwarding headers; the flag itself does not authenticate a proxy.
- `BILLING_POSTGRES_PREPARED_STATEMENTS=true|false` (`true`). Named prepared statements let the
  driver pipeline the independent statements the metering path issues together. Set `false` only
  behind a transaction-mode pooler that cannot hold prepared statements, such as PgBouncer before
  1.21 or one configured without `max_prepared_statements`; the hot path then runs its statements
  one round trip at a time. A pooler must also accept the [session limits](#postgres).
- `BILLING_WORKER_ID` (generated).
- Database pool and session overrides are listed under [Postgres](#postgres); per-worker throughput
  overrides are listed under [Worker tuning](#worker-tuning).
- `BILLING_WORKER_POLL_INTERVAL_MS` (`5000`).
- `BILLING_PROJECTION_SYNC_MAX_ATTEMPTS` (`10`).
- `BILLING_EVENT_DELIVERY_MAX_ATTEMPTS` (`12`, about 34 hours of retries) and
  `BILLING_EVENT_RETENTION_DAYS` (`30`, also the replay window) for
  [outbound webhooks](webhooks.md).
- `BILLING_STORE_EVENT_REPLAY_MAX_ATTEMPTS` (`10`),
  `BILLING_STORE_EVENT_REPLAY_POLL_INTERVAL_MS` (`5000`), which also paces Stripe App event
  processing when Apps OAuth is configured.
- `BILLING_SUBSCRIPTION_RECONCILIATION_MAX_ATTEMPTS` (`10`; the failure count after which a
  subscription is retried daily, see
  [reconciliation retries](operations.md#subscription-reconciliation-retries)),
  `BILLING_SUBSCRIPTION_RECONCILIATION_POLL_INTERVAL_MS` (`60000`),
  `BILLING_PROVIDER_RECONCILIATION_STALE_AFTER_MS` (`21600000`).
- `BILLING_METERING_MAINTENANCE_POLL_INTERVAL_MS` (`60000`), shared by metering maintenance,
  recurring billing, automatic top-ups and promotion maintenance.
- `BILLING_USAGE_PARTITION_UPKEEP=true|false` (`true`). Keeps monthly usage partitions a year
  ahead; see [usage partitions](operations.md#usage-partitions). Set `false` only when a role that
  owns `usage_events` creates them instead.
- `BILLING_STRIPE_WRITE_PERMISSION_PROBES=true|false` (`true`). Stripe connection validation
  verifies each write permission with a request that cannot succeed; see the
  [restricted-key recipe](providers.md#manual-stripe-restricted-key-recipe). Set `false` to send
  read probes only and report the write permissions as unverified. The `quotum connections`
  commands read it too.
- `BILLING_RATE_LIMIT_WINDOW_MS` (`60000`), `BILLING_VERIFY_RATE_LIMIT_PER_WINDOW` (`120`),
  `BILLING_WEBHOOK_RATE_LIMIT_PER_WINDOW` (`600`), `BILLING_METERING_RATE_LIMIT_PER_WINDOW`
  (`6000`), `BILLING_ADMIN_RATE_LIMIT_PER_WINDOW` (`60`); see [Rate limits](#rate-limits).
- `BILLING_LOG_LEVEL` (`info`): `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent`.
  Controls local Pino diagnostics independently of Sentry; invalid or blank values are rejected.
- Sentry error reporting is optional; see [Sentry (optional)](#sentry-optional).

Removed and rejected when supplied: `BILLING_PROJECT_RUNTIME_JSON`, `BILLING_PROJECTS_JSON`, and
`BILLING_PROJECTION_ADAPTER`. Provider and projection settings live in encrypted, versioned
connections owned by the merchant platform.

### Worker tuning

All polling intervals, including legacy settings and inherited fallbacks, must be whole milliseconds
from 1 through 2,147,483,647 (about 24.85 days). Invalid values fail startup; they are never clamped
to a timer delay. Programmatic runtime configuration enforces the same range.

Every override is optional and takes effect on restart. Defaults and shared polling fallbacks
remain unchanged when a variable is absent. Workers parse no environment variables themselves;
the runtime passes the validated settings through their existing ports.

For each `BILLING_` worker prefix below, append `_POLL_INTERVAL_MS` or `_BATCH_SIZE`. Use
`QUOTUM_PLATFORM_RETENTION` for the merchant retention sweep. Existing variables keep their names.

| Prefix | Default interval (ms) | Default batch | Batch maximum |
| --- | --- | --- | --- |
| `BILLING_PROJECTION_SYNC` | 5000 | 25 | 100 |
| `BILLING_EVENT_DELIVERY` | 5000 | 25 | 100 |
| `BILLING_STORE_EVENT_REPLAY` | 5000 | 25 | 100 |
| `BILLING_SUBSCRIPTION_RECONCILIATION` | 60000 | 25 | 100 |
| `BILLING_METERING_MAINTENANCE` | 60000 | 250 | 1000 |
| `BILLING_RECURRING_BILLING` | 60000 | 25 | 2147483647 |
| `BILLING_AUTO_TOPUP` | 60000 | 25 | 100 |
| `BILLING_PROMOTION_MAINTENANCE` | 60000 | 25 | 214748364 |
| `BILLING_CUSTOMER_ERASURE` | 5000 | 500 | 5000 |
| `BILLING_PROVIDER_OPERATION_RECOVERY` | 10000 | 10 | 100 |
| `BILLING_USAGE_PARTITION_UPKEEP` | 900000 | — | — |
| `BILLING_STRIPE_APP_EVENTS` | 5000 | 100 | 100 |
| `QUOTUM_PLATFORM_RETENTION` | 900000 | 1000 | 2147483647 |

Without a per-worker interval, projection delivery, outbound webhook delivery and customer erasure
inherit `BILLING_WORKER_POLL_INTERVAL_MS`; recurring billing, automatic top-ups and promotion
maintenance inherit `BILLING_METERING_MAINTENANCE_POLL_INTERVAL_MS`; Stripe App processing inherits
`BILLING_STORE_EVENT_REPLAY_POLL_INTERVAL_MS`. An explicit per-worker interval takes precedence.
The usage partition and merchant platform switches still decide whether their jobs are scheduled;
Stripe App processing still requires Apps OAuth configuration.

Additional independent throughput controls:

| Variable | Default | Maximum |
| --- | --- | --- |
| `BILLING_PROJECTION_SYNC_CONCURRENCY` | 5 | 2147483647 |
| `BILLING_EVENT_DELIVERY_CONCURRENCY` | 5 | 2147483647 |
| `BILLING_EVENT_DELIVERY_DISPATCH_BATCH_SIZE` | 100 | 100 |
| `BILLING_EVENT_DELIVERY_RETENTION_BATCH_SIZE` | 1000 | 1000 |
| `BILLING_EVENT_DELIVERY_RETENTION_SWEEP_INTERVAL_MS` | 600000 | 2147483647 |
| `BILLING_METERING_MAINTENANCE_RETENTION_BUDGET_MS` | 20000 | 2147483647 |
| `BILLING_SUBSCRIPTION_RECONCILIATION_DEFAULT_PLAN_SCAN_SIZE` | 1000 | 2147483647 |
| `BILLING_SUBSCRIPTION_RECONCILIATION_DEFAULT_PLAN_MAX_BATCHES` | 10 | 2147483647 |
| `BILLING_CUSTOMER_ERASURE_BUDGET_MS` | 15000 | 299999; must stay below the unchanged 300-second lease |
| `BILLING_CUSTOMER_ERASURE_MAX_CLAIMS` | 5 | 2147483647 |
| `BILLING_CUSTOMER_ERASURE_SWEEP_INTERVAL_MS` | 60000 | 2147483647 |
| `QUOTUM_PLATFORM_RETENTION_MAX_BATCHES_PER_TABLE` | 25 | 2147483647 |

All worker settings require positive base-ten integers; zero, blanks and out-of-range settings fail
startup instead of being silently clamped. The large integer ceilings are representation limits,
not recommended production sizes. Promotion maintenance still releases up to ten times its batch
size of expired reservations. Concurrency applies only to projection and outbound webhook delivery,
and is bounded by the claimed batch; other workers keep their existing sequential execution.

Lease durations, heartbeat timing, retry delays and retention windows remain unchanged. Start with
the defaults, then tune against database capacity, request latency and worker backlog using the
[load lane](load-testing.md). Increasing the pool or a batch alone does not establish more capacity.

### Rate limits

Limits count requests in fixed windows of `BILLING_RATE_LIMIT_WINDOW_MS`, aligned to the Unix epoch,
and answer `429 RATE_LIMITED` with `ratelimit-remaining`, `ratelimit-reset` and `Retry-After`
headers. `Retry-After` is the whole number of seconds, at least one, until the window ends, and the
error body repeats it as `retryAfter`. `ratelimit-reset` is the window's end as an absolute ISO
timestamp, not the delta seconds of the IETF RateLimit header draft; the SDK and existing clients
read it that way. Buckets never include a path value the caller chooses:

- Purchase verification, promotion and referral code entry
  (`BILLING_VERIFY_RATE_LIMIT_PER_WINDOW`, each counted separately), usage and balance routes (`BILLING_METERING_RATE_LIMIT_PER_WINDOW`) and
  `/v1/admin/*` (`BILLING_ADMIN_RATE_LIMIT_PER_WINDOW`) are limited per project, client IP and
  route, after authentication. Identifiers in the path, such as a billing account, share their
  route's budget. On `/v1/admin/*` the limit counts before the operator key is checked, so
  requests with a wrong `X-Billing-Operator-Key` spend the same budget.
- Customer session reads and session management each have a separate per-project bucket
  using `BILLING_METERING_RATE_LIMIT_PER_WINDOW`. All sessions for a project share its
  read budget. The preflight uses only the aggregate IP limit.
- Every `/v1` request except provider webhooks also counts, before authentication, against a
  per-client-IP ceiling of the verify, metering and admin limits combined.
- Provider webhooks are limited per project key in the URL, client IP and provider
  (`BILLING_WEBHOOK_RATE_LIMIT_PER_WINDOW`). Because the project key is unauthenticated, one client
  IP may first send at most ten times that limit across all webhook paths; beyond it the request is
  refused before any project lookup. Allow for this when many projects share one provider address.
- The setup-only connection event route and the Stripe App event routes allow 120 requests per
  minute per client IP and route; Stripe App test and live events are counted separately.

Each limiter keeps its counts in process memory and tracks up to 10,000 keys per window. Beyond
that it forgets the least recently used key, so a flood of distinct clients can reset an idle
client's count but never rejects another client. `BILLING_TRUST_PROXY_HEADERS` decides which
address counts as the client IP for all of these limits, and for the per-client limits of the
[remote MCP and OAuth endpoints](mcp.md#connect-in-a-browser), which are kept in the database.

#### Merchant platform limits

The merchant platform (`/api`) keeps its own limits in the database, so replicas share them. They
are fixed windows that start at the first counted attempt, not `BILLING_RATE_LIMIT_WINDOW_MS`, and
refuse with `429 RATE_LIMITED`, `Retry-After` and `retryAfter` in the error body. A per-client
limit counts the address in the `x-quotum-client-ip` header that the console's BFF sends.

- Registration: five sign-ups per client IP per hour, and three per email address per 24 hours,
  including a Google sign-up for the address. Terms and privacy acceptance (`signup-intent`) is
  limited to 20 per client IP per hour. The address budget exists to bound verification mail to
  that address, so a refused sign-up spends none of it. Quotum refuses a missing policy
  acceptance or an invalid name before the address is charged, and gives the attempt back when
  the sign-in library refuses (an invalid address, a password outside 12 to 128 characters). A
  refused request therefore cannot lock someone else's address out of registration; one that
  sends mail does spend it.
- Sign-in and recovery: password sign-in is limited to 20 attempts per client IP and five per
  account in 15 minutes, and a successful sign-in gives its attempt back. Password reset and
  verification emails are limited to 20 per client IP and three per address per hour each. Emailed
  setup codes are limited to one per 30 seconds, three per 15 minutes and ten per day for each
  person. Authenticator and recovery codes are limited by the five-failure lockout described under
  [merchant second factor](#merchant-second-factor).
- Invitations: 30 per member per hour and 100 per organization per 24 hours. A resend counts as
  an invitation because it sends mail; an invitation preview that carries a token is limited to 20
  per client IP per hour, and requests for a replacement link to three per invitation per 24
  hours.
- Organization creation: ten per person per hour, on top of the owned-organization cap.
- Connection drafts: 30 per member per hour.
- Step-up challenges: 30 per member per 15 minutes.

The member limits count only work that is stored. They are charged inside the same transaction
as the work, after authorization and every other refusal, so a replayed idempotency key, a request
refused as forbidden, stale or duplicate, and a request that fails and rolls back spend nothing.
The operator CLI holds database access already and has none of these limits.

### Sentry (optional)

Leave `SENTRY_DSN` unset or blank to disable Sentry; without a DSN the SDK is never initialized.
With a DSN, the service reports staff and merchant 5xx responses and worker failures.

- `SENTRY_DSN` (unset).
- `SENTRY_ENVIRONMENT` (`BILLING_ENV`): at most 64 characters, without whitespace or `/`.
- `SENTRY_RELEASE` (`quotum-api@$BUILD_VERSION` when the image sets `BUILD_VERSION`, else unset).
- `SENTRY_ENABLE_LOGS` (`true`), `SENTRY_LOG_LEVEL` (`warn`),
  `SENTRY_TRACES_SAMPLE_RATE` (`0.01`; `0` disables tracing),
  `SENTRY_CAPTURE_EXPECTED_ERRORS` (`false`).

Sent: scrubbed error messages and stack frames with five source lines around each non-database frame, route
patterns, method, status, error codes, project key, provider, worker names, hostname, runtime, OS
and module versions, breadcrumbs of outbound HTTP requests (method, masked URL and status), and
sampled transactions. Sentry 11 uses the static transaction lifecycle so the transaction and span
scrubbers both run. Outbound requests never carry `sentry-trace` or `baggage` headers.
Self-hosted Sentry must be version 26.4.2 or newer.

Never collected: request and response headers, cookies, query strings and fragments, bodies,
client IP addresses, user data, local variables, SQL query parameters, and console
breadcrumbs.

Masked on a best-effort basis: free text such as messages and log attributes is scrubbed with
patterns. Bearer and Basic credentials, JWTs, project API keys, Stripe-style ids and keys, emails,
IPv4 addresses, runs of 14 or more digits and opaque tokens of 32 or more characters are
replaced. Keys named like secrets, tokens, sessions, emails or customer ids are dropped. Path
identifiers become `:id`. An identifier that looks like an ordinary word inside a message is not
recognized, so avoid putting customer data into error messages. Local Pino logs use the same
privacy rules; see [diagnostic logs](operations.md#diagnostic-logs-and-command-output) for field
changes and collector guidance.

Database exception messages and linked causes use `Database operation failed`, removing SQL and
parameter values entirely rather than trying to mask them with patterns. Safe SQLSTATE and
constraint diagnostics appear as `error.sql_state` / `error.constraint` log attributes and in the
error event's `database` context (`sqlState`, `constraint`). File/function/line information remains;
source snippets and local variables are omitted for database failures. An unreadable original
exception causes the event to be dropped. No raw exception object is changed by the scrubber.

## Encryption-key rotation

Deploy a new active key while retaining the old key in the paired
`QUOTUM_SECRETS_PREVIOUS_KEY_ID`/`QUOTUM_SECRETS_PREVIOUS_KEY_BASE64` settings. Run
`quotum connections rotate-secrets` against the target database and verify every envelope now uses
the active key before retiring the previous runtime key. The command re-seals the signing secrets of
[webhook endpoints](webhooks.md) with the same keys, and reports both counts. Keep keys needed by retained backups in
recovery secret storage. Rotation is restartable; missing or wrong keys fail closed.

## Authentication

In `api_key` mode, trusted backends send a database-issued project credential as
`Authorization: Bearer <credential>`. Credentials are 48 characters: a prefix followed by 43
base64url characters of random secret. `sqpk_` (sandbox) and `pqpk_` (production) are full keys;
`sqrk_` and `pqrk_` are [read-only keys](api.md#read-only-credentials). The database stores only the
SHA-256 hash of the whole token under a unique index together with the credential's access level.
Authentication looks the hash up and requires the prefix to match both the instance's environment
and the stored access level; the stored level, not the prefix, decides what the key may do. Internal
instances never receive credentials. Every rejected credential returns the same `401 UNAUTHORIZED`
error. See
[replacing project credentials](operations.md#project-credentials) for rotation and the retired
`qpk_v1` format. Operator routes additionally require `X-Billing-Operator-Key`, and audited
mutations require `X-Billing-Actor`. This includes replay, subscription reconciliation,
projection retry and all recurring job retries. For these requests the log records a SHA-256
digest of the trimmed actor alongside the target. Use an opaque operator identifier. A
missing or wrong operator key answers
`403 BILLING_OPERATOR_KEY_INVALID` without a `WWW-Authenticate` challenge, because the project
credential has already been accepted. Provider webhooks are outside project
authentication and rely on provider signature or token verification.

Route [customer session reads](api.md#customer-sessions) under `/v1/customer-sessions/`
directly to the service in both auth modes. Preserve `Origin`, `Authorization` and CORS
preflights. Strip project and access headers and let Quotum validate the session.
Do not cache responses, log bearer tokens or record bodies on session management routes.
Keep `/v1/billing-accounts/{billingAccountId}/customer-sessions` and its children behind
full backend authentication. Disable automatic retries on create and refresh.

In `gateway` mode, project key checks on other non-webhook `/v1/*` routes are disabled only when
`BILLING_TRUST_GATEWAY_PROJECT_HEADER=true`; the gateway must enforce access and send
`x-billing-project-key`. No credential is read in this mode, so the gateway must also state the
access it granted with `x-billing-credential-access: full` or `read_only`. The header is required:
`read_only` restricts the request to the [read-only operations](api.md#read-only-credentials)
exactly like a read-only key, `full` grants full access, and a missing or any other value is
`400 INVALID_REQUEST`, never read as full. Like the project header, it is trusted only from the
gateway, which must strip both headers a client sends and replace them. Isolate the API at
the network boundary so only the trusted gateway can send these requests. Neither header
authenticates the gateway. In `api_key` mode the header is ignored and the
stored credential decides.

## Test entrypoints

`bun run test:stripe-entrypoint` starts the service with an in-memory connection fixture and a
network-free fake Stripe client. It requires `BILLING_ENV=test`, `BILLING_TEST_FAKE_STRIPE=true`,
and, only when `QUOTUM_CONSOLE_ENABLED=true`, the merchant settings (`QUOTUM_AUTH_SECRET` with the
two legal versions); by default it runs headless. It refuses external provider traffic and keeps merchant mail in memory instead of sending it. It accepts
`BILLING_TEST_FAKE_STRIPE_PAYMENT_BEHAVIOR=succeeded|action_required|retryable_failure`,
`BILLING_TEST_FAKE_STRIPE_DEFAULT_PAYMENT_METHOD=missing`, and
`BILLING_TEST_FAKE_STRIPE_PRICE_AMOUNTS_JSON` for deterministic worker scenarios. Never set
`BILLING_TEST_*` or `MERCHANT_TEST_MODE` in a deployed service.

### Integration operator diagnostics

`quotum catalog bindings list` and `quotum catalog bindings adopt <file>` provide supported binding
adoption before or after publication, for a Stripe product and price and for a declared App Store or
Google Play product; see [catalog adoption](catalog.md#adopt-existing-stripe-products-from-a-headless-deployment).
`quotum projections check-receiver <url> --project-key <key> --secret-file <path|->` tests receiver
verification and authentication without committing a connection; see [projections](providers.md#projections).
Connection validation errors retain structured check details in CLI output.

Remote MCP proposal review defaults to one hour. `QUOTUM_MCP_PROPOSAL_TTL_SECONDS` accepts a
positive integer duration in seconds; unset or blank selects `3600`. Invalid values, unsafe
millisecond arithmetic and deadlines outside JavaScript's supported date range fail startup.
Programmatic runtimes can set `MerchantConfig.mcp.proposalTtlSeconds` with the same default and
validation. The duration applies to new proposals and fresh MCP domain previews, including catalog,
enterprise contracts, catalog migrations and Stripe/Paddle commercial actions. Direct API and
ordinary console previews retain their existing lifetimes. Saved proposals and reused previews
keep their original expiry, even after a configuration change and restart; an earlier domain
preview deadline still caps its proposal. Authentication and approval-time state checks remain
independent of this review window.

Remote MCP proposal admission has per-organization limits. Configure
`QUOTUM_MCP_MAX_PENDING_PROPOSALS` (100 unexpired pending/applying proposals and in-flight preparations),
`QUOTUM_MCP_MAX_DAILY_PROPOSALS` (1000 admitted preparation attempts per UTC day),
`QUOTUM_MCP_MAX_PROPOSAL_BYTES` (2097152 bytes for the complete stored envelope), and
`QUOTUM_MCP_MAX_RETAINED_PROPOSAL_BYTES` (67108864 retained JSON bytes). Values are positive
integers; byte limits must cover a complete proposal including a reserved 64 KiB result receipt.
Retained bytes must cover at least one maximum-size proposal. Limits apply before expensive
preview generation through five-minute admission reservations. Lowering a limit preserves existing
proposals but refuses new preparations while usage is over quota.
