# API guide

- Document kind: Current behavior

The complete HTTP surface is published as [`contracts/v1/openapi.json`](../contracts/v1/openapi.json)
with the runtime error inventory in [`contracts/v1/errors.json`](../contracts/v1/errors.json). Billing JSON operations use the envelope `{"success":true,"data":...}` or
`{"success":false,"error":{"code":...,"message":...}}`. An error may also carry an optional
`details` object with structured context for its code (see
[Provider capability errors](provider-capabilities.md#provider-capability-errors)); the key is absent when there is none.
Error codes are extensible, so handle unknown codes and ignore `details` keys you do not recognize.
Health/metrics and authentication/provider callback surfaces have their own response shapes;
consult the generated contract rather than applying the billing envelope to every route.

## Topic guides

- [Dimensional pricing and price books](pricing.md) covers simulation, activation and account currency review.
- [Customer management](customer-management.md) covers directory filters, profiles, entity archival and billing preferences.
- [Stripe invoicing and receivables](invoicing.md) covers invoice actions, collection terms and aging.

This guide covers what every `/v1` call shares, read-only credentials, the backend SDK and the
admin routes. Each billing topic has its own guide:

- [Metering](metering.md): checks, consumes, tracking, reservations, pricing, meter limits, spend and usage
  limits, alerts, usage and invoice reads and operation recovery.
- [Subscriptions and commercial actions](subscriptions.md): previews and execution, allowances
  across a plan change, Stripe plan-version updates, cancellation and saving a payment method.
- [Catalog publication](catalog.md): preview and publish, validation, allowance windows, the
  default plan marker, catalog automation and migrations.
- [Promotions](promotions.md) covers discounts, [single-use code generation](promotions.md#generate-single-use-codes), validation, redemption and revocation.
- [Trials, default plan and operator grants](grants.md): plan grants without a provider, support
  credit and administrative debits.
- [Referral programs](referrals.md): rewarding a customer who brings another, with a shareable code
  and a record of who referred whom.
- [Affiliate tracking](affiliates.md): recording an affiliate key on a purchase, and each
  affiliate's customers and revenue.
- [Provider capability errors and reads](provider-capabilities.md): capability errors, the
  capability and available-actions reads, and environment readiness details.
- [Outbound webhooks](webhooks.md): endpoints, event types, signed deliveries, retries, replay and
  secret rotation.

## Requests and responses

`/v1` and `/api` responses carry `X-Request-Id`. On `/v1`, a caller's own `X-Request-Id` is kept
when it is 1 to 128 characters of letters, digits, `.`, `_`, `:` and `-`; any other value is
replaced with a generated ID and never echoed or logged. `/v1` error bodies repeat it as
`error.requestId`, as the merchant API already does, so quote it when reporting a failure. A `401`
carries `WWW-Authenticate: Bearer realm="quotum"`, and a `429` carries `Retry-After` in whole
seconds, also repeated as `error.retryAfter`. `/v1` rate-limited responses also carry
`ratelimit-remaining` and `ratelimit-reset`; the contract documents these response headers on the
generated operations and shared error responses. Responses are sent with `Cache-Control: no-store`
and `X-Content-Type-Options: nosniff`: billing state is private to the caller and changes with every
write.

Stripe operations can answer `502` with the standard error envelope when a provider response
omits required checkout or payment-setup fields. The OpenAPI contract includes this gateway status.

A `/v1` request that fails its schema answers `400 INVALID_REQUEST` and names what was refused:
the message carries the first issue, such as
`Request validation failed: body.plans.1.tierRank: Invalid input: expected number, received string (2 more)`,
and `error.details.issues` lists up to ten as `{ path, message }`. A path starts with the part of
the request (`body`, `query`, `params`) and an issue on the whole part, such as an unrecognized key,
is named by the part alone. The input itself is never repeated, and each text is cut at 200
characters. Malformed JSON keeps the plain `Request validation failed`. Merchant billing operations
name the first issue the same way after `Invalid billing operation input`.

`/v1` refuses, with `400 INVALID_REQUEST`, input the database could not store: a body nested more
than 64 levels deep; a NUL character or an unpaired surrogate in any body key or string, path
segment or query value; a numeric id beyond the signed 64-bit range; a date-time outside years 1 to
9999; and a decimal with more than 19 digits before the decimal point.

The merchant API (`/api`) and the remote MCP endpoints refuse the same text with
`400 INVALID_REQUEST` (the OAuth endpoints answer `400 invalid_request`): an encoded NUL in the
URL, and a NUL or unpaired surrogate in any JSON body key or string at any depth or in an OAuth
form. An MCP tool argument that makes a path or query value unstorable returns that `400` as the
tool's error.

Where a `/v1` operation requires an `Idempotency-Key`, the key holds 1 to 200 characters and is
taken exactly as sent. A key with surrounding whitespace is refused on every operation, never
trimmed: the trimmed key would be another caller identity. Invalid keys answer
`400 INVALID_REQUEST`, except on the two checkout routes. The Paddle checkout route requires the key
and answers a missing one with `400 PADDLE_CHECKOUT_INVALID`; the Stripe checkout route takes it
optionally. A key supplied to either checkout route must use only letters, digits and `._:-`, or it
answers `400 INVALID_IDEMPOTENCY_KEY`
(see [subscriptions](subscriptions.md#paddle-fixed-plan-checkout)). The merchant `/api` surface
requires an 8 to 128 character key from the same character set on every mutation. The OpenAPI
contract encodes each surface's `Idempotency-Key` length and pattern, including the optional Stripe
checkout header. The contract lists every query parameter an operation reads, including the admin
list filters.

A `/v1` path that exists answers another method with `405 METHOD_NOT_ALLOWED` and an `Allow`
header listing the methods it accepts (`HEAD` wherever `GET` is); a path that does not exist answers
`404 NOT_FOUND`. A `/v1` request body sent with a `Content-Encoding` other than `identity` answers
`415 UNSUPPORTED_CONTENT_ENCODING`: bodies are read as sent and must not be compressed. A body over
256 KB answers `413 REQUEST_BODY_TOO_LARGE`. Bun itself answers a request line or headers beyond its
limits, and a body beyond its 128 MB limit, before the service runs, so those answers carry no JSON
envelope.

## Regenerating the contract

Regenerate and validate after changing a route:

```sh
bun run openapi:generate
bun run openapi:check
bun run openapi:lint
```

Generation uses module-owned Zod schemas and needs no database or credentials. CI diffs the contract
against the base revision; compatible patch releases must not introduce breaking changes.

The contract lists the credentials and headers a client must send, and the runtime enforces the same
list:

- **Operator key.** `src/shared/operator-key-paths.ts` is the one list of `/v1` paths behind
  `X-Billing-Operator-Key`. The route modules' operator guards match with it and the documented
  `operatorKey` security is its union, so add a new operator-only path there, not in a guard.
  `tests/app/operator-auth.test.ts` sends a request without the key to every `/v1` route and fails
  when the routes that answer `403 BILLING_OPERATOR_KEY_INVALID` differ from the routes the
  contract marks.
- **`Idempotency-Key` and `X-Billing-Actor`.** The generator derives both from the route path and
  tags (`headerParameters` in `src/composition/openapi.ts`). A handler that calls
  `requireIdempotencyKey` needs its path added to that rule;
  `tests/app/idempotency-key-rule.test.ts` fails when the contract does not list the header as
  required on such a route.

## Read-only credentials

A project credential is either full (`sqpk_`, `pqpk_`) or read-only (`sqrk_`, `pqrk_`). A read-only
credential is for tools that inspect billing state without authority to change it, such as the
[MCP server](mcp.md) or a support console. It reaches only the operations that carry
`x-quotum-credential-access: read_only` in the [contract](../contracts/v1/openapi.json): the reads
that write nothing and call no provider, plus `POST .../usage/check`. Everything else answers
`403 READ_ONLY_CREDENTIAL` before validation, rate limiting or any handler runs:

- every mutation, including previews that persist a draft or a token,
- `POST .../plans/preview`, which can request a Stripe invoice estimate even though it
  writes no billing state,
- `GET .../providers/apple/account-token` and `GET .../providers/google/account-link`, which create
  state on first read, and `GET .../providers/stripe/checkout-sessions/:sessionId`, which calls
  Stripe;
- promotion code validation, the promotion redemption reads and `GET .../gifts`, because codes are
  bearer-like;
- [self-service checkout](subscriptions.md#self-service-plan-checkout),
  [add-on and pack purchases](subscriptions.md#buy-add-ons-and-credit-packs),
  [seat changes](subscriptions.md#change-licensed-seats),
  [plan changes](subscriptions.md#self-service-plan-changes) and
  [renewal controls](subscriptions.md#cancel-or-resume-renewal), including quotes and receipt reads,
- every operator route, and `includeRawPayload=true` on a store event.

The stored credential decides the access level; the prefix only lets a client refuse a full key
without a lookup. In [gateway mode](deployment.md#authentication) the trusted gateway states the
level with the required `x-billing-credential-access` header (`full` or `read_only`). Both kinds share the project's rate-limit buckets. Each refusal logs a warning,
`Read-only project credential refused`, with the project instance, method and route. It is worth an
alert: a read-only key used for writes is either a misconfigured tool or a leaked key being probed.

## Customer sessions

Use a customer session to show billing data in your own web app. Authenticate the user on
your backend and authorize the account and optional entity there. Use a full project
credential for all three operations under
`/v1/billing-accounts/{billingAccountId}/customer-sessions`.

| Method and suffix | Request and result |
| --- | --- |
| `POST` on the collection | Send `{"origin":"https://app.example.com"}` and optionally `entityId`. Requires an existing account and an active entity belonging to it when specified. |
| `POST /{sessionId}/refresh` | Send `{"refreshToken":"<current refresh token>"}` to replace both tokens. |
| `DELETE /{sessionId}` | Revoke on logout or loss of application access. Repeating the request returns `{"success":true,"data":{"revoked":true}}`. |

By default an account session sees public plans. Set `includePrivatePlans: true` at
creation only after authorizing access to that account's private offers. Rotation
preserves that choice. Revoke and create a new session to change it. An entity session
cannot opt in. Never take this setting from the browser.

Create and refresh return `sessionId`, `accessToken`, `accessExpiresAt`, `refreshToken` and
`expiresAt` in `data`. Keep the refresh token on your backend. Return only the ID, access
token and access expiry to the signed-in browser. Keep these in memory and out of URLs and
logs. Use a canonical HTTPS origin including any nondefault port, without a path, trailing
slash or wildcard. Choose it from trusted application configuration.

Access lasts up to five minutes. Rotation invalidates the old access token immediately
and never extends the 24-hour session lifetime. Serialize refreshes across tabs and backend
instances. Reuse of a spent refresh token revokes the entire session, including its latest
tokens. Never automatically retry creation or rotation. If a refresh response is lost,
revoke by ID and obtain a fresh session after checking application authorization again.

The browser sends `Authorization: Bearer <access token>` with its matching `Origin` on
`/v1/customer-sessions/{sessionId}`. Use `credentials: "omit"`. CORS preflight allows
`Authorization` and `Content-Type` for the specific method. The session binds the project,
environment, account and optional entity. Callers cannot select a different scope.

| Suffix | Account session | Entity session |
| --- | --- | --- |
| `GET /summary` | Subscriptions, balances and entitlements | Forbidden |
| `GET /plans` | [Compare plans](subscriptions.md#customer-plan-comparisons) and see eligible actions | Forbidden |
| `POST /plans/preview` | Estimate one eligible plan and its licensed quantities | Forbidden |
| `GET /invoices` | Invoice numbers, dates, statuses and amounts in minor units | Forbidden |
| `GET /usage/events` and `GET /usage/series` | Account usage | Only this entity's usage, filtered before aggregation |
| `POST /usage/check` | Advisory feature check | Check for this entity only |

For a check, send `{"featureId":"requests","value":"1"}`. The response contains
`allowed`, `featureId` and `checkedAt`. Enforcement and all writes stay on the backend.
Customer responses omit provider identifiers, raw metadata, raw pricing configuration and
operation receipts. Never forward trusted backend responses to the browser as a substitute.

Invalid or expired grants return `401 CUSTOMER_SESSION_INVALID`. An account-only read with
an entity token returns `403 CUSTOMER_SESSION_SCOPE`. A disallowed preflight returns 403
and the browser may report a network error. Archiving an entity revokes its sessions.
Erasure blocks access and refresh. Suspended projects cannot serve customer reads.

## Backend SDK

The separate public [`@quotumapp/sdk`](https://github.com/quotumapp/quotum-js) supports
account and entity handles, metering, reservations and recovery. The analytics methods are
`account.usage.series` and `account.usage.listEvents`. SDK `0.1.0-rc.5` adds
`account.track` and `account.entity(id).track` for [completed work](metering.md#recording-completed-work). Public SDK releases pin a merged
API revision and pass packed conformance.

The bundled `usage.seriesPage` returns series data and metadata together. Use `usage.events`
to inspect the events behind a bucket. See [usage reads](metering.md#usage-reads) for UTC
boundaries, typed filters, paging and retention.

The backend SDK (`quotum-api/sdk`) wraps catalog, commercial, usage, provider capability, and
selected admin calls and keeps credentials server-side. Its admin reads (`admin.customer`,
`admin.searchCustomers`, `admin.storeEvents`, `admin.storeEvent`, `admin.projectionJobs`,
`admin.statsSummary`) and `accounts.controls` use project authentication only and never send the
operator key; `admin.storeEvent` never requests the raw provider payload. Operator reads, such as
`adjustments.grants`, `adjustments.getGrant`, `adjustments.debits` and the promotion lists, need the
client's `operatorKey` only; operator changes also need its `actor`, and the client refuses them
before any request when either is missing. An `actor` set on the client is sent with reads too.
On a 429, `BillingApiError.rateLimitResetAt` carries the `ratelimit-reset` timestamp and
`BillingApiError.retryAfterSeconds` the `Retry-After` delay. A response whose body is empty or not
JSON, such as a proxy's text or HTML 502, raises `BillingApiError` with code `HTTP_ERROR` and the
HTTP status, so callers can retry on 5xx. The read-only
[MCP server](mcp.md) for coding agents is built on these reads.

`commercial.getOperation(billingAccountId, operationId)` reads a durable provider-write receipt from
`GET /v1/billing-accounts/:billingAccountId/provider-operations/:operationId`. It accepts a read-only
project credential and never calls a provider. The receipt contains `id`, `provider`, `operation`,
`status`, `providerObjectId`, `errorCode`, `createdAt` and `updatedAt`; it excludes request data,
connection versions, idempotency keys, results and authenticated URLs. Unknown operations, including
those belonging to another account/project, return `404 NOT_FOUND`. The merchant equivalent is
`GET /api/billing/admin/billing-accounts/:billingAccountId/provider-operations/:operationId`, requiring
`billing.read`.

Paddle sandbox customer and checkout creation produce these receipts; existing
Stripe commercial calls do not create these receipts. `prepared`, `in_flight`, `reconciling` and
`requires_review` are unresolved states. `succeeded` records an observed remote effect; it does not
assert payment collection or grant entitlements. `failed` records a definitive provider rejection.
Never turn an unresolved receipt into a new charge with a different key; see
[provider write recovery](operations.md#provider-write-recovery-foundation).

`commercial.preview(billingAccountId, intent, "paddle")` selects sandbox Paddle for `checkout_plan`
or `checkout_product`; omitting the third argument retains Stripe. Execute the returned token with
`commercial.execute(billingAccountId, previewToken, idempotencyKey)`. The server reads the provider
from the account-scoped preview. See [fixed-plan scope and examples](subscriptions.md#paddle-fixed-plan-checkout).

`commercial.createPaddleCheckout(billingAccountId, { productKey, email }, idempotencyKey)` calls
`POST /v1/billing-accounts/:billingAccountId/providers/paddle/checkout-sessions`. It requires a full
project credential and `Idempotency-Key`. `email` is required until a Paddle customer is linked.
Example body: `{"productKey":"pro-monthly","email":"buyer@example.com"}`. A successful response
is `{"success":true,"data":{"sessionId":"txn_<id>","url":"https://merchant.example/pay?_ptxn=txn_<id>","duplicate":false}}`.
An unresolved write returns `409 PROVIDER_OPERATION_PENDING` with its operation ID; a definitive
rejection returns `409 PROVIDER_OPERATION_FAILED`. Read the receipt and retain the same key.
Checkout creation is not payment confirmation. Access follows verified server events; see the
[sandbox scope and setup](providers.md#paddle-qualification-work).

`commercial.reconcileOperation(billingAccountId, operationId)` requests an operator observation via
`POST /v1/admin/billing-accounts/:billingAccountId/provider-operations/:operationId/reconcile`.
Configure the SDK's `operatorKey` and `actor`. It returns the same safe receipt shape and records
the operator request. It never sends the uncertain mutation again.

Its `usage.check`, `usage.consume`, `usage.track(input, key)` and `usage.reserve` methods accept `featureId` and `value`,
returning compact public results. `usage.confirm` takes `value`; `usage.release` returns terminal
state without an authorization verdict. `usage.getReservation(accountId, reservationId)` reads
current state. Corrections and balance reads retain their existing fields. The bundled client remains distinct from the standalone SDK's automatic retry and recovery
transport.

## Admin operations

Every admin route requires project authentication. The routes listed under Operator routes also
require `X-Billing-Operator-Key`, including their reads.

Reads with project authentication only:

- `GET /v1/admin/customers/search?q=...`: case-insensitive **prefix match** (`q%`, not substring
  or contains matching) across account, customer, provider, transaction, order, and entitlement
  identifiers, backed by tenant-scoped `lower(col) text_pattern_ops` B-tree indexes (no `pg_trgm`
  extension required). The customer directory search parameter `q` uses the same prefix-only
  semantics across billing account id, name, email, customer id, and external provider customer id.
  Queries are capped at 128 characters.
- `GET /v1/admin/customers/by-billing-account/:billingAccountId`,
  `GET /v1/admin/customers/:customerId`, and per-customer `purchases`, `subscriptions`,
  `store-events`, and `projection-jobs`.
- `GET /v1/admin/purchases`, `/subscriptions`, `/store-events`, `/projection-jobs`.
- `GET /v1/admin/usage-events`: project-wide usage events with optional `billingAccountId`.
  Same 30-day default, 90-day cap, and cursor paging (default 50, maximum 200) as the other
  usage reads. Each row carries `customerId`, `billingAccountId`, and nullable `customerEmail`.
- `GET /v1/admin/store-events/:eventId` with optional `includeRawPayload=true` (audit-logged, secrets
  redacted; refused for a read-only credential).
- `GET /v1/admin/catalog`: the published catalog with its revision. Every other catalog route,
  reads included, is an operator route.
- `GET /v1/admin/stats/summary`.
- `GET /v1/admin/providers/capabilities`; see
  [Provider capabilities and available actions](provider-capabilities.md#provider-capabilities-and-available-actions).

Operator routes:

- `GET /v1/admin/invoices`, `GET /v1/admin/invoice-templates` and `POST /v1/admin/billing-accounts/:billingAccountId/invoice-actions` with its `/preview` route.

- `GET /v1/admin/catalog/products`, `GET /v1/admin/catalog/store-products`,
  `POST /v1/admin/catalog/preview`, `POST /v1/admin/catalog/publish`.
- `GET /v1/admin/catalog/bindings` and `POST /v1/admin/catalog/bindings/adopt` list and adopt
  product mappings: an existing Stripe product and price, or an App Store or Google Play product
  you declare; see
  [catalog adoption](catalog.md#adopt-existing-stripe-products-from-a-headless-deployment) and
  [store products](catalog.md#register-an-app-store-or-google-play-product).
- `POST /v1/admin/contracts/preview`, `POST /v1/admin/contracts/publish`,
  `GET /v1/admin/contracts/:billingAccountId`,
  `DELETE /v1/admin/contracts/:billingAccountId/:contractId`.
- `POST /v1/admin/catalog-migrations/preview`, `POST /v1/admin/catalog-migrations/publish`.
- `POST /v1/admin/auto-topups/:billingAccountId/:policyId/reset`.
- Promotion management under `/v1/admin/promotions` and
  `POST /v1/admin/promotion-redemptions/:redemptionId/revoke`; see [Promotions](promotions.md).
- Referral programs under `/v1/admin/referral-programs`, including program reads, creation, archive
  and referral listings. See [Referral programs](referrals.md).
- Operator grants under `/v1/admin/operator-grants` and administrative debits under
  `/v1/admin/administrative-debits`; see
  [Operator grants and administrative debits](grants.md#operator-grants-and-administrative-debits).
- `POST /v1/admin/provider-customer-unlinks/:billingAccountId` removes an account's Stripe
  customer link and `GET` on the same path lists the receipts; see
  [Unlinking a Stripe customer](providers.md#unlinking-a-stripe-customer).
- `POST /v1/admin/customer-erasures` erases a billing account, `POST
  /v1/admin/customer-erasures/preview` shows what it would do and `GET
  /v1/admin/customer-erasures/:erasureId` reads the receipt. The billing account id travels in the
  body, because the id is what an erasure forgets; see
  [Customer erasure](operations.md#customer-erasure).
- Webhook endpoints under `/v1/admin/webhook-endpoints`, their deliveries under
  `/v1/admin/webhook-deliveries` and `GET /v1/admin/webhook-event-types`; see
  [Outbound webhooks](webhooks.md).

All of these require `X-Billing-Operator-Key`, and their mutations require `X-Billing-Actor`.

- `POST /v1/admin/store-events/:eventId/replay`: an event of another project, or none, answers
  `404 NOT_FOUND`; one already processed, or leased by a worker that is still live, answers
  `409 STORE_EVENT_NOT_REPLAYABLE`.
- `POST /v1/admin/reconciliation/subscriptions/run`.
- `POST /v1/admin/projection-jobs/:jobId/retry`.
- `POST /v1/admin/subscription-changes/:changeId/retry`,
  `POST /v1/admin/usage-invoice-periods/:periodId/retry` and
  `POST /v1/admin/usage-invoice-adjustments/:adjustmentId/retry` requeue a parked recurring billing
  job; see [Recurring billing retries](operations.md#recurring-billing-retries).
- `GET /v1/admin/metrics`.
