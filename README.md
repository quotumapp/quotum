<p align="center">
  <img src="docs/assets/quotum-icon.svg" alt="Quotum logo" width="96" height="96">
</p>

<h1 align="center">Quotum — Self-hosted billing API for SaaS</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="Apache 2.0 license"></a>
  <a href="https://github.com/quotumapp/quotum/releases/latest"><img src="https://img.shields.io/github/v/release/quotumapp/quotum" alt="Latest release"></a>
  <a href="https://github.com/quotumapp/quotum/actions/workflows/ci.yml"><img src="https://github.com/quotumapp/quotum/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"></a>
</p>

Quotum is an open-source platform for subscriptions and usage-based billing.
Use one API to meter usage, sell prepaid credits and control feature access in your SaaS
product or AI application. Run Quotum on your own infrastructure and keep your billing data
in PostgreSQL.

<p align="center">
  <strong><a href="docs/quickstart.md">Try it locally</a></strong> ·
  <a href="docs/self-hosting.md">Self-hosting</a> ·
  <a href="docs/api.md">API documentation</a> ·
  <a href="https://github.com/quotumapp/quotum-js">TypeScript SDK</a> ·
  <a href="https://github.com/quotumapp/quotum/releases">Releases</a>
</p>

## Why Quotum?

Your free plan might include 100 credits a month and 10 exports a day. Pro customers
get 1,000 monthly credits and 1,000 daily exports. Customers on either plan can buy more credits.

Define those rules in a [versioned catalog](docs/catalog.md). When a customer requests
an export, your backend asks Quotum to consume one unit and starts the job only if
`allowed` is true. Quotum tracks the customer's plan, counts exports and resets the quota
each day. You can change the limits without rewriting the export handler.

## Quickstart

**[Run the five-minute local demo](docs/quickstart.md)** with Bun 1.4.x, Docker, curl, jq
and OpenSSL. It runs Quotum against PostgreSQL 18 and simulates a Stripe purchase.
You don't need a payment provider account.

After steps 1–6, `user_1` has **10 credits**. Each API call costs one credit. In the
terminal where you set `TOKEN`, authorize three calls and see the remaining balance.

```sh
curl -sS http://localhost:3000/v1/billing-accounts/user_1/usage/consume \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: quickstart-consume-1" \
  -d '{"featureId":"api_calls","value":"3"}' |
  jq '.data | {allowed, balance: (.balance | {granted, consumed, available})}'
```

```json
{
  "allowed": true,
  "balance": {
    "granted": "10",
    "consumed": "3",
    "available": "7"
  }
}
```

Run the same request again. Quotum returns the original receipt and the balance stays at
**7 credits**. Use a new key for each new operation. Changing the quantity under the same
key returns `409 IDEMPOTENCY_CONFLICT`.

Next, [try the free, Pro and per-seat plans](docs/quickstart.md#8-publish-the-plan-examples)
or [take a test payment in a real Stripe sandbox](docs/stripe-quickstart.md).

## Features

| Billing model or task | What you can do |
| --- | --- |
| [Subscriptions](docs/subscriptions.md) | Publish plans and add-ons, preview plan changes and schedule upgrades or cancellations. |
| [Usage-based billing](docs/metering.md) | Meter API calls, tokens or compute time. Set usage limits and [price usage](docs/pricing.md) by dimensions such as model or GPU type. |
| [Prepaid credits](docs/metering.md#spending-order) | Combine recurring allowances and purchased top-ups in a credit balance, with rules for expiry and spending order. |
| [Reservations](docs/metering.md#reservations-and-related-operations) | Hold credits before an AI job starts, then confirm actual usage or release the hold if the job fails. |
| [Feature entitlements](docs/catalog.md) | Grant access to paid features, set daily quotas or offer an unlimited add-on. |
| [Trials](docs/grants.md) and [promotions](docs/promotions.md) | Offer a free plan, grant trial access and issue discount codes. |
| [Usage analytics](docs/metering.md#usage-reads) | Show customers their usage over time and inspect the events behind a total. |
| [Webhooks](docs/webhooks.md) | Receive signed events for invoice payments, subscription changes and usage alerts, with retries and replay. |

## How it works

```mermaid
flowchart TD
    App[Your backend] -->|Billing requests| API[Quotum API]
    Provider[Payment providers] -->|Purchase events| API
    API -->|Signed updates| App
    API <--> DB[(PostgreSQL)]
```

Your backend calls `/v1` with a project credential. Keep the key on the server.
Quotum verifies provider events and maintains the ledger, catalog, subscriptions and balances.
Use [signed projections](docs/providers.md#projections) to keep a local copy of an account's
billing state, or subscribe to [individual events](docs/webhooks.md). Your application
never needs direct access to Quotum's tables.

For work that depends on a balance or quota, consume or reserve units before starting.
For completed work on an uncapped postpaid or unlimited meter,
[record usage](docs/metering.md#recording-completed-work) without requesting authorization.

## Payment providers

| Provider | Supported workflows |
| --- | --- |
| [Stripe](docs/providers.md#stripe) | Hosted Checkout, subscriptions, plan changes, refunds and opt-in [invoicing](docs/invoicing.md). |
| [Apple StoreKit](docs/providers.md#apple-storekit) | Verify App Store purchases and process App Store Server Notifications. |
| [Google Play Billing](docs/providers.md#google-play-billing) | Verify Android purchases and reconcile subscription changes from Real-time Developer Notifications. |
| [Paddle](docs/providers.md#paddle-qualification-work) | **Sandbox only.** Fixed subscription checkout for one recurring item, quantity one, without a trial. |

[Check provider capabilities](docs/provider-capabilities.md) before offering an action to a
customer. Availability depends on the provider, environment and subscription state.

## Developer integrations

- **[REST API](docs/api.md)** — See authentication, requests and error handling. The
  [OpenAPI contract](contracts/v1/openapi.json) and [error codes](contracts/v1/errors.json)
  describe the HTTP interface.
- **[JavaScript and TypeScript SDK](https://github.com/quotumapp/quotum-js)** — Use
  `@quotumapp/sdk` on your backend for metering, reservations and
  [operation recovery](docs/metering.md#usage-operation-recovery). See
  [SDK scope](docs/api.md#backend-sdk) for the client bundled with this repository.
- **[Operator CLI](docs/deployment.md#operator-cli)** — Manage projects, credentials,
  provider connections and catalogs with `quotum`.
- **[Model Context Protocol (MCP)](docs/mcp.md)** — Inspect usage decisions and billing
  state with the read-only stdio server. Remote MCP requires the merchant platform,
  browser consent and scoped permissions.

## Self-hosting

Follow the **[Docker Compose guide](docs/self-hosting.md)** to deploy the API, background
workers and PostgreSQL. You'll need Docker Compose 2.24 or later and a hostname with HTTPS.
Pin the [container image](docs/deployment.md#container-image) to a release digest.

Quotum runs [headless](docs/deployment.md#headless-mode) by default. The self-hosted
distribution includes the CLI and API. It does **not** bundle a merchant web UI.
To build your own, enable the merchant API with `QUOTUM_CONSOLE_ENABLED=true` and configure
the [merchant proxy](docs/deployment.md#merchant-proxy-service-principal), authentication
and [email delivery](docs/deployment.md#quotum-owned-email-delivery).

**Upgrading an existing database?** Before 1.0, migration files can change in place and
Quotum verifies their checksums. Review the [upgrade transitions](docs/upgrade-transitions.md)
and [backup and restore procedures](docs/operations.md) before upgrading a populated database.

## Documentation

- **Configure billing** — [Catalog publication](docs/catalog.md), [customer management](docs/customer-management.md),
  [referrals](docs/referrals.md) and [affiliate tracking](docs/affiliates.md).
- **Connect a provider** — [Automated Stripe setup](docs/stripe-setup.md),
  [provider integrations](docs/providers.md) and [connection setup for self-hosting](docs/providers.md#headless-connection-setup).
- **Operate Quotum** — [Deployment and configuration](docs/deployment.md),
  [worker recovery and monitoring](docs/operations.md), [load testing](docs/load-testing.md)
  and [release verification](docs/releasing.md).

## Development

Quotum uses Bun, TypeScript, Elysia and PostgreSQL. For a fresh checkout, start with the
[local quickstart](docs/quickstart.md). For an existing development environment, use
[Bun 1.4.x](package.json), PostgreSQL 18 or newer and the [required settings](docs/deployment.md#required-variables)
from [`.env.example`](.env.example).

```sh
bun install --frozen-lockfile
bun run migrate
bun run dev
```

`/ready` checks the database and schema. Check provider connections separately.
Use the fake provider entrypoints only for tests.

## Commands

| Purpose | Command |
| --- | --- |
| Static quality and boundaries | `bun run quality` |
| Unit suite | `bun run test` |
| Disposable PostgreSQL integration | `bun run test:integration` |
| Service-process E2E | `bun run test:e2e` |
| Merchant database integration | `bun run test:merchant:integration` |
| Generate / check / lint HTTP artifacts | `bun run openapi:generate`, `bun run openapi:check`, `bun run openapi:lint` |
| Operator CLI (also on the image's `PATH` as `quotum`) | `bun run quotum help` |
| Apply / inspect migrations | `bun run migrate`, `bun run migrate:status` |
| Optional declarative topology bootstrap | `bun run platform:bootstrap -- --check` or `--apply --credentials-out <new-file>` |
| Development catalog import | `bun run catalog:provision` |
| Catalog automation | `bun run catalog status`, `bun run catalog diff <file>`, `bun run catalog push <file>` |
| Read-only MCP server (stdio, read-only or sandbox key) | `bun run mcp` |
| Connection encryption-key rotation | `bun run connections:rotate-secrets` |

The database integration and end-to-end suites require Docker. Run them separately from the unit suite.

## Source map

See the [architecture guide](docs/architecture.md) for module boundaries and dependencies.

- `src/app/` and `src/platform/app.ts` serve the backend and merchant APIs.
- `src/composition/` connects the runtime, authentication, persistence and providers.
- `src/billing/`, `src/catalog/` and `src/db/` implement billing, catalog rules and storage.
- `src/platform/` handles organizations, identity, onboarding, connections and audit.
- `src/providers/`, `src/workers/` and `src/projections/` handle provider events and delivery.
- `src/mcp/` contains the MCP tools and stdio server. `src/composition/remote-mcp.ts` serves remote MCP.
- `migrations/` contains ordered SQL migrations. `tests/` covers unit, integration and end-to-end behavior.

## Contributing and license

Read the [contribution guide](CONTRIBUTING.md) before opening a pull request.
Report vulnerabilities through the [security policy](SECURITY.md).

Quotum is licensed under the [Apache License 2.0](LICENSE).
