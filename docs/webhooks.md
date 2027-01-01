# Outbound webhooks

- Document kind: Current behavior

Outbound webhooks send billing events to HTTPS endpoints a project registers, each subscribed to
the event types it wants. They sit beside the [`billing_state_v1` projection](providers.md#projections):
a projection delivers the account's whole state to one product receiver, while a webhook delivers
one fact to every endpoint that subscribes to it. Each endpoint has its own signing secret, retry
state and replay.

Every route below is an operator route: it needs a project credential with full access, the
`X-Billing-Operator-Key` header and, on a write, `X-Billing-Actor`. Creating an endpoint and
rotating its secret also need an `Idempotency-Key`. Merchant members manage the same endpoints
[in the console](#in-the-console), and a host operator can manage them without a project key using
[`quotum webhooks`](#operator-cli).

## Event types

`GET /v1/admin/webhook-event-types` lists the types an endpoint can subscribe to (`subscribable`)
and every type it can receive (`deliverable`, which adds `webhook.test`). An endpoint subscribes to
a list of types, or to every type when the list is empty, including types added later.

| Type | Recorded when | `data` |
| --- | --- | --- |
| `renewal_change.requires_review` | A renewal change needs [operator review](operations.md#review-a-renewal-change) | `changeId`, `planKey` and `reason` |
| `purchase.requires_review` | An add-on or pack needs [operator review](operations.md#review-a-purchase) | `checkoutId` (the purchase ID), `planKey` (the offer key) and `reason` |
| `seat_change.requires_review` | A seat change needs [operator review](operations.md#review-a-seat-change) | `changeId`, `planKey` and `reason` |
| `plan_change.requires_review` | A subscription change needs [operator review](operations.md#review-a-plan-change) | `changeId`, `planKey` and `reason` |
| `plan_checkout.requires_review` | A self-service Stripe checkout needs [operator review](operations.md#review-a-plan-checkout) | `checkoutId`, `planKey` and `reason` |
| `subscription.activated` | A subscription starts granting access: it is new, or comes back from `expired`, `refunded` or `revoked` | `subscription` and `previousAttributes` |
| `subscription.updated` | A subscription that grants access changes its status, product, expiry, period end, `cancelAtPeriodEnd` or `autoRenew` | `subscription` and `previousAttributes`, the changed attributes with their values before |
| `subscription.ended` | A subscription that granted access becomes `expired`, `refunded` or `revoked` | `subscription` and `previousAttributes` |
| `invoice.created`, `invoice.finalized`, `invoice.voided`, `invoice.overdue`, `invoice.replaced`, `invoice.credit_note_issued` | The [Stripe invoice mirror](invoicing.md) observes the corresponding state or a linked correction | `invoice` identifies the document. Refresh its details for lines and credits |
| `invoice.paid`, `invoice.payment_failed` | Stripe reports payment or a failed attempt | `invoice`: Quotum's invoice id, Stripe's id, status, amount paid in minor units, currency, subscription |
| `refund.recorded`, `dispute.recorded` | A refund or a dispute of a payment is recorded; credits it funded are taken back | `reversal`, and `subscription` for a subscription payment, as the projection carries them |
| `trial.ending`, `trial.ended` | A trial ends within three days, or a trial without a paid successor ended | `trial`, as the projection carries it |
| `plan_grant.ending`, `plan_grant.ended` | The plan a redeemed promotion code gave ends within three days, or ended | `planGrant`, as the projection carries it |
| `usage_alert.triggered` | Usage crosses an alert's threshold in a window | `alert`, `window`, the `threshold` in units, `currentValue` and the window's `crossing` count |
| `referral.reward_issued` | A [referral](referrals.md) reward reached its recipient (`issued`), or waits as a code (`held`) | `reward`: its id, referral, program, recipient, status, promotion and effect kind. It names no other account and carries no code |
| `auto_topup.succeeded` | An automatic top-up charged and added its credits | `autoTopup`: job, policy, feature, top-up, amounts, currency, provider ids |
| `auto_topup.failed` | An automatic top-up failed for good, or its charge exceeded the policy's safety budget and was voided; the policy may be suspended | `autoTopup` with `error` |
| `auto_topup.action_required` | An automatic top-up needs the customer, such as a purchase in a store app or authentication | `autoTopup` with `error` |

A subscription event's `subscription` is the subscription after the change. The trial,
plan-grant, refund and dispute events carry the same fact as the `billing_state_v1` projection, from
the same recorded change, so a receiver of both sees each fact once in each. A retried top-up
failure records nothing until it succeeds or fails for good.

A billing fact is recorded as an event in the same database transaction as the fact, and only
while an enabled endpoint of the project subscribes to its type. A project without webhooks
records nothing, and an event a fact produced before any endpoint subscribed cannot be replayed
later. The worker then gives each recorded event one delivery per endpoint that is enabled,
subscribes to the type and existed when the event was recorded.

## Endpoints

```http
POST   /v1/admin/webhook-endpoints
GET    /v1/admin/webhook-endpoints
GET    /v1/admin/webhook-endpoints/:endpointId
PATCH  /v1/admin/webhook-endpoints/:endpointId
DELETE /v1/admin/webhook-endpoints/:endpointId
```

`POST` takes `url`, an optional `description` (at most 500 characters), `eventTypes` (default
`[]`, every type) and `enabled` (default `true`), and answers `201` with the endpoint and its
signing `secret`. The secret is shown once: Quotum seals it at rest with the deployment's secrets
key, and a replay of the same request answers `200` with `"secret": null` and
`"secretDisclosed": false`. Reusing the idempotency key with other terms answers
`409 IDEMPOTENCY_CONFLICT`. A project instance has at most 20 endpoints
(`409 WEBHOOK_ENDPOINT_LIMIT_REACHED`), and a type that does not exist is
`400 WEBHOOK_EVENT_TYPE_UNKNOWN`.

The URL must be `https` without credentials or a fragment, at most 2,048 characters. Each delivery
resolves it again and sends only to public addresses, so a URL that later resolves somewhere
private fails its deliveries. A headless deployment that approves private receivers for
projections (`BILLING_PROJECTION_ALLOWED_NETWORKS`, `BILLING_PROJECTION_ALLOW_INSECURE_HTTP`;
see [deployment](deployment.md)) approves them for webhook endpoints too, and then also accepts
`http` URLs, which reach only the approved networks.

`PATCH` changes any of `url`, `description`, `eventTypes` and `enabled`. A disabled endpoint keeps
its pending deliveries and sends nothing until it is enabled again; its `disabledReason` is
`operator`. `DELETE` removes the endpoint and its deliveries; the events stay until retention.

## Deliveries

Each delivery is a `POST` of a JSON body with `content-type: application/json` and three
[Standard Webhooks](https://www.standardwebhooks.com) headers:

| Header | Value |
| --- | --- |
| `webhook-id` | The event id. It stays the same across retries and replays: deduplicate on it. |
| `webhook-timestamp` | Unix seconds when this attempt was signed. |
| `webhook-signature` | `v1,<base64 HMAC-SHA256>` of `<webhook-id>.<webhook-timestamp>.<body>`, one per signing secret, space-separated. |

The body is an envelope around the event's data:

```json
{
  "id": "0192f3a1-7c4e-7b1a-9d3e-5a6b7c8d9e10",
  "type": "webhook.test",
  "version": 1,
  "createdAt": "2026-10-19T08:00:00.000Z",
  "occurredAt": "2026-10-19T08:00:00.000Z",
  "environment": "sandbox",
  "projectKey": "acme",
  "data": { "endpointId": "0192f3a1-7c4e-7b1a-9d3e-5a6b7c8d9e20", "message": "A test delivery from Quotum" }
}
```

`billingAccountId` is present when the event is about an account. The schema of every type is
published in [`contracts/v1/domain-events.schema.json`](../contracts/v1/domain-events.schema.json)
with an example of each in
[`contracts/v1/domain-events.examples.json`](../contracts/v1/domain-events.examples.json). Ignore
fields and types you do not know: both grow without a new `version`.

Delivery is at least once and unordered. A retry, a replay or a lost acknowledgement can send the
same event again, and two events about one account can arrive in either order; `occurredAt` says
when each fact happened. For an account's current state, read it or use the projection.

### Verifying a delivery

Verify the raw body before parsing it, reject a `webhook-timestamp` more than five minutes away
from your clock, and accept the delivery when any signature in `webhook-signature` matches. Any
Standard Webhooks library does this with the secret (some take it without the `whsec_` prefix). The
backend SDK exports the same check:

```ts
import { verifyWebhookSignature } from "quotum-api/sdk";

const body = await request.text();
const ok = verifyWebhookSignature({
	secret: process.env.QUOTUM_WEBHOOK_SECRET!,
	body,
	webhookId: request.headers.get("webhook-id") ?? "",
	timestamp: request.headers.get("webhook-timestamp") ?? "",
	signature: request.headers.get("webhook-signature") ?? "",
});
```

### Retries

Any `2xx` answer delivers the event; its body is ignored. Anything else, or no answer within ten
seconds, is a failed attempt. Attempts are spaced one minute apart, then doubling up to a day, with
up to a second of jitter, and a `Retry-After` on a `429` or `503` delays the next attempt further,
up to a day. After `BILLING_EVENT_DELIVERY_MAX_ATTEMPTS` attempts (default 12, about 34 hours) the
delivery is `failed`.

An endpoint whose every delivery has failed for 72 hours is disabled with `disabledReason`
`failing`. Enabling it again clears that state and resumes its pending deliveries.

Each attempt counts in `billing_event_delivery_total{result,code}` on `/metrics`. `result` is
`succeeded` or `failed`; `code` is `HTTP_<status>` for the receiver's answer and `NETWORK` when it
gave none (a refused connection, a timeout, a destination Quotum would not send to, or a local
failure). Like every billing series it carries no project, endpoint or event label, so it counts
the replica's attempts across all projects; the delivery list names the failing endpoint.

```http
GET  /v1/admin/webhook-deliveries?endpointId=&status=&eventType=&billingAccountId=&limit=&cursor=
POST /v1/admin/webhook-deliveries/:deliveryId/retry
POST /v1/admin/webhook-endpoints/:endpointId/test
POST /v1/admin/webhook-endpoints/:endpointId/replay
```

The list returns deliveries newest first with their status, attempts, last status code and last
error. `retry` queues a `failed` delivery again from its first attempt
(`409 WEBHOOK_DELIVERY_NOT_FAILED` otherwise). `test` queues a `webhook.test` event for that
endpoint alone and answers `202` with its `eventId` and `deliveryId`; a disabled endpoint answers
`409 WEBHOOK_ENDPOINT_DISABLED`. `replay` takes `from`, `to` and optional `eventTypes`, and queues
every event recorded in `[from, to)` that the endpoint subscribes to, each from its first attempt
with its original `webhook-id`; it answers `202` with `queued`, and refuses a window of more than
10,000 events (`409 WEBHOOK_REPLAY_TOO_LARGE`). A delivery in flight is left alone.

## Rotating the secret

```http
POST /v1/admin/webhook-endpoints/:endpointId/rotate-secret
{ "overlapHours": 24 }
```

Rotation discloses a new secret once, the same way creation does. For `overlapHours` (default 24,
0 to 168) deliveries carry a signature with the new secret and one with the replaced secret, so a
receiver can switch without missing a delivery; afterwards only the new secret signs. A retried
rotation with the same idempotency key changes nothing and returns no secret.

Endpoint secrets are sealed with the same deployment keys as connection secrets, and
`quotum connections rotate-secrets` re-seals both after a key change; see
[deployment](deployment.md#encryption-key-rotation).

## In the console

The merchant console reaches these routes under `/api/billing/admin/webhook-endpoints`,
`/api/billing/admin/webhook-deliveries` and `/api/billing/admin/webhook-event-types`, for the
environment the member selected. That environment must be active. Endpoints are managed like
provider and projection connections:

- Every member can read endpoints, deliveries and event types (`billing.read`).
- In sandbox, Owners, Admins and Developers can change them (`sandbox.configure`).
- In production, only Owners and Admins can (`production.connections.manage`). Each change needs a
  step-up grant for the action `webhooks.manage`, bound to that request: create, update, delete,
  rotate, test, replay and retry alike.

Each change is audited as `billing.action_accepted` with the action `webhooks.manage`. The console
keeps the answer to every write for 30 days, so that a repeated request
[answers the same](deployment.md#merchant-proxy-service-principal). For creating an endpoint and
rotating its secret, it keeps the answer `/v1` gives a repeat instead: `200`, `"duplicate": true`,
`"secret": null` and `"secretDisclosed": false`. The secret therefore never sits outside its
sealed envelope. Show it to the member from the first answer.

## Operator CLI

`quotum webhooks` manages an instance's endpoints in the database directly, with no project key or
operator key. It works headless and on a production environment that is not active yet:

```sh
quotum webhooks endpoints create alpha --url https://hooks.example.com/quotum \
  --event-types invoice.paid,subscription.updated --secret-out webhook.json
quotum webhooks endpoints list alpha
quotum webhooks endpoints update alpha <endpoint-id> --enabled false
quotum webhooks endpoints rotate-secret alpha <endpoint-id> --secret-out rotated.json
quotum webhooks endpoints test alpha <endpoint-id>
quotum webhooks endpoints delete alpha <endpoint-id>
quotum webhooks deliveries list alpha --status failed
quotum webhooks deliveries retry alpha <delivery-id>
quotum webhooks deliveries replay alpha <endpoint-id> --from <time> --to <time>
```

- **Secrets go only to a file.** The secret is written to the new owner-only file `--secret-out`
  names, never to stdout, as `{ "version": 1, "endpointId", "secretGeneration", "webhookSecret" }`.
  An existing file is refused before anything changes. Rerunning a create or rotation with the same
  `--request-key` changes nothing, writes no file, and says to rotate instead.
- **Changes name an operator.** Each change takes `--actor <name>` (or `QUOTUM_ACTOR`); a new
  endpoint records it as `operator:<name>`. The change is audited as `billing.action_accepted` with
  the action `webhooks.manage` once it is accepted, before its input is checked.
- **Member organizations need a reason.** While the merchant platform runs, changing an organization
  whose members manage it needs `--member-override-reason <why>`.
- **Event types.** `--event-types all` subscribes an endpoint to every type again, and
  `--description ""` clears the description.
- **Settings.** The commands read the same settings as `quotum connections`: `POSTGRES_URI`, the
  `QUOTUM_SECRETS_KEY_*` key, `QUOTUM_AUTH_SECRET` and, headless, the `BILLING_PROJECTION_*`
  receiver settings that allow private and `http` URLs.

## Retention and erasure

Events are kept for `BILLING_EVENT_RETENTION_DAYS` days (default 30), which bounds replay; a
delivery still pending then is dropped with its event. Once an erasure of a billing account is
requested, no delivery about the account is sent; the erasure waits while one is already being
delivered (blocker `webhook_delivery`), then deletes the account's events and their deliveries.
