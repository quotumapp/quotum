# Metering

- Document kind: Current behavior

Trusted backends authorize work through these routes:

```http
PUT    /v1/billing-accounts/:billingAccountId
GET    /v1/billing-accounts/:billingAccountId
GET    /v1/billing-accounts/:billingAccountId/usage/receipts/:receiptId
GET    /v1/billing-accounts/:billingAccountId/usage/receipts/:receiptId/deductions
GET    /v1/billing-accounts/:billingAccountId/entities/:entityId
GET    /v1/billing-accounts/:billingAccountId/balances/:featureKey[?entityId=:entityId]
GET    /v1/billing-accounts/:billingAccountId/billing-summary
GET    /v1/billing-accounts/:billingAccountId/invoices
GET    /v1/billing-accounts/:billingAccountId/invoices/:invoiceId
GET    /v1/billing-accounts/:billingAccountId/usage/events
GET    /v1/billing-accounts/:billingAccountId/usage/series
POST   /v1/billing-accounts/:billingAccountId/usage/check
POST   /v1/billing-accounts/:billingAccountId/usage/consume
POST   /v1/billing-accounts/:billingAccountId/usage/track
POST   /v1/billing-accounts/:billingAccountId/usage/reservations
GET    /v1/billing-accounts/:billingAccountId/usage/reservations/:reservationId
POST   /v1/billing-accounts/:billingAccountId/usage/reservations/:reservationId/confirm
POST   /v1/billing-accounts/:billingAccountId/usage/reservations/:reservationId/release
POST   /v1/billing-accounts/:billingAccountId/usage/events/:usageEventId/corrections
POST   /v1/billing-accounts/:billingAccountId/entities
GET    /v1/billing-accounts/:billingAccountId/entities
PUT    /v1/billing-accounts/:billingAccountId/controls
GET    /v1/billing-accounts/:billingAccountId/controls
POST   /v1/billing-accounts/:billingAccountId/usage-alerts
GET    /v1/billing-accounts/:billingAccountId/usage-alerts
GET    /v1/billing-accounts/:billingAccountId/usage-alert-events
PUT    /v1/billing-accounts/:billingAccountId/auto-topup
GET    /v1/billing-accounts/:billingAccountId/auto-topup?featureKey=:featureKey[&entityId=:entityId]
GET    /v1/billing-accounts/:billingAccountId/license-pools
POST   /v1/billing-accounts/:billingAccountId/license-assignments
DELETE /v1/billing-accounts/:billingAccountId/license-assignments/:assignmentId
GET    /v1/billing-accounts/:billingAccountId/entities/:entityId/licenses/:featureKey
POST   /v1/billing-accounts/:billingAccountId/commercial-actions/preview
POST   /v1/billing-accounts/:billingAccountId/commercial-actions
GET    /v1/billing-accounts/:billingAccountId/payment-setup-sessions/:sessionId
GET    /v1/billing-accounts/:billingAccountId/entitlements
```

## Accounts, checks and consumption

Create an account explicitly with `PUT /v1/billing-accounts/:billingAccountId` and an empty body.
It returns `{ id, createdAt }`; repeated creation preserves the record and applies a default plan
only when inserting the account. `GET` retrieves it or returns `BILLING_ACCOUNT_NOT_FOUND`.
Identifiers are exact, case-sensitive strings of 1–200 characters without surrounding whitespace.
Usage checks, usage mutations and entity creation require an existing account: for an account
that was never created they answer `404 BILLING_ACCOUNT_NOT_FOUND`; for an id that a
[customer erasure](operations.md#customer-erasure) removed, `consume`, `track` and `reserve` answer
`409 BILLING_ACCOUNT_ERASED` for the length of its tombstone, including on the public HTTP routes.
Ordinary account reads continue to answer `404 BILLING_ACCOUNT_NOT_FOUND`. Balance, billing-summary and
controls reads still answer such an account from the catalog's
[default plan](grants.md#default-plan), without recording it; creating the account records it with
its default-plan grant. The `/billing-account` child resource remains the provider-specific Stripe
summary, separate from this account record.

`POST /usage/check` and `POST /usage/consume` use `featureId` and decimal-string `value`:

```json
{"featureId":"model_tokens","value":"150","entityId":"workspace-1"}
```

`entityId` and ISO `occurredAt` are optional. Filters, arbitrary metadata, and the former
`featureKey`/`quantity` names are rejected on these two routes. Boolean checks omit `value` and
`occurredAt`; metered checks and consumption require a positive value. Checks write nothing and
include `checkedAt`. Expected denials are HTTP 200 with `allowed: false` and `reason`; allowed
results omit `reason`. Configuration failures are typed errors, including `USAGE_NOT_CONFIGURED`.
Plain decimal strings normalize redundant leading and trailing zeroes before fingerprinting.
Signs, exponent notation, whitespace and zero usage are rejected; feature scale and storage bounds
still apply. Public responses contain canonical decimal strings.

Metered results contain `featureId`, exact `entityId` (null for account scope), `usage` and `rated`
quantities (`featureId`, `unit`, `value`), and a bounded `balance` with `featureId`, `unit`,
`granted`, `consumed`, `held` and `available`. An unlimited quota reports `unlimited: true` with
`granted` and `available` null; a meter limit also reports `scope`, `windowStartAt` and
`windowEndAt`, the window counting the usage and when it resets. Boolean checks omit those
quantities and balance. Only a check takes a boolean feature: consume, a reservation, a balance
read, a limit, an alert, an automatic top-up or a license check that names an active feature which
is not metered answers `400 FEATURE_OPERATION_UNSUPPORTED`, and a key that names no active feature
answers `404 FEATURE_NOT_FOUND`. Consume also returns `operation: "consume"` and the caller's
`operationId` from `Idempotency-Key`. Successful consumption includes `receiptId`, `usageEventId`
and `recordedAt`; denial includes none of them. `usageEventId` and `recordedAt` are what a
correction needs:
`POST /v1/billing-accounts/:billingAccountId/usage/events/:usageEventId/corrections` with
`originalRecordedAt` set to the consume's `recordedAt`. Allocation rows, rate-card tiers, purchase
actions and deduction arrays are absent.

## Recording completed work

Use `POST /v1/billing-accounts/:billingAccountId/usage/track` from a trusted backend with a
full project key. Choose it for work that can run without advance authorization. For work
that depends on remaining capacity, call `consume` before starting or reserve an upper bound.

```http
POST /v1/billing-accounts/acme/usage/track
Authorization: Bearer <full-project-key>
Idempotency-Key: render-742
Content-Type: application/json

{"featureId":"gpu_seconds","value":"12.5","entityId":"team-a"}
```

For example, the first report for a team on an unlimited account meter can return the following result.
The two opaque IDs are abbreviated.

```json
{
  "success": true,
  "data": {
    "operation": "track",
    "operationId": "render-742",
    "featureId": "gpu_seconds",
    "entityId": "team-a",
    "usage": { "featureId": "gpu_seconds", "unit": "second", "value": "12.5" },
    "rated": { "featureId": "gpu_seconds", "unit": "second", "value": "12.5" },
    "balance": {
      "featureId": "gpu_seconds", "unit": "second", "scope": "account", "unlimited": true,
      "granted": null, "consumed": "12.5", "held": "0", "available": null
    },
    "receiptId": "receipt-example",
    "usageEventId": "event-example",
    "recordedAt": "2026-12-30T00:01:00.000Z"
  }
}
```

The account and optional entity must exist. Use a positive decimal string at the feature's
scale. Optional `dimensions` follow the published pricing rules. Optional `occurredAt`
records when the work happened, within the same clock skew as consumption (default 300
seconds in either direction). The server clock selects the active plan, price, accounting
window and analytics bucket. This route cannot backfill closed windows. Filters and
arbitrary metadata are rejected.

Only consumable meters with effective unlimited usage or explicitly allowed postpaid overage
qualify. Finite hard quotas, credit wallets, non-consumable features, debt-blocked overage,
or an applicable hard usage or spend limit return `400 FEATURE_OPERATION_UNSUPPORTED`,
even if the report would fit. Configuration, scope and pricing errors keep their own codes.
Never retry a rejected report through a different kind of operation.

HTTP 200 returns `operation: "track"`, `operationId`, the compact metered result above,
pricing when applicable, `receiptId`, `usageEventId` and `recordedAt`. There is no `allowed`
or `reason`. Usage, pricing, alerts, projections, the receipt and the recoverable result
commit together. Save the same input and key for [recovery](#usage-operation-recovery),
including after a plan change. Correct a mistake with the event ID and recording time
as for consumption. Never submit negative usage.

## Receipts

Receipt detail is immutable, with operation and caller identity, account/entity scope, exact
quantities, occurred/recorded times, balance after usage, catalog-rating reference and deduction
count. Its deductions are a separate cursor-paginated child collection, default 50 and maximum 100.
An entity receipt requires `?entityId=<external entity ID>` on both reads. A balance read takes the
same optional `?entityId=`: omitted, it reads the account's own balance, and an empty value answers
`400 INVALID_REQUEST`, never the account's balance. Cursors are bound to their receipt; receipt IDs
and cursors are opaque, and a receipt ID that does not decode to a real instant answers
`400 INVALID_REQUEST`. The deductions `limit` takes decimal digits only. These reads require project
authentication and admit read-only credentials. The snapshot, event, deductions, billing effect and
recovery result commit in one transaction.

The independently versioned [`@quotumapp/sdk`](https://github.com/quotumapp/quotum-js) preview uses these
account/entity handles. Its release must pin the exact public API revision containing this contract.
It is distinct from the internal `quotum-api/sdk` client. Both expose reserve/confirm/release and
reservation reads with the compact contract below. Corrections and balance endpoints retain their
existing field names and detailed responses.

## Reservations and related operations

Reserve takes `{ featureId, value, entityId?, expiresInSeconds? }`, confirm takes `{ value }`,
and release takes an empty body. Values are positive exact decimal strings. Filters, metadata,
`occurredAt`, and legacy `featureKey`/`quantity` fields are refused on reservation mutations.

All three mutations echo `operation` and caller `operationId`. An allowed reserve includes
`reservationId`, `status: "active"` and authoritative `expiresAt`; a denied reserve omits them.
Confirmation records actual usage up to the reserved ceiling, releases the unused hold, and returns
`status: "confirmed"`, `receiptId`, `usageEventId` and `recordedAt`. Repeated confirmation returns
the original receipt; a new operation ID echoes that ID without creating another usage fact.
Zero actual usage uses release. Release has no `allowed` field and returns terminal `status` and
`finalizedAt`; releasing a confirmed hold leaves its usage intact.

`GET /usage/reservations/:reservationId` is read-only, including with a read-only credential. It
returns the stored account/entity/feature scope, reserved `usage`, nullable `confirmedValue`,
`createdAt`, `expiresAt`, nullable `finalizedAt`, and nullable confirmed `receiptId`. An active row
at or after expiry reads as `expired`, finalized at `expiresAt`, without waiting for maintenance.
Finalization derives its entity scope from the reservation; it takes no entity override. The public
SDK checks the reservation against its handle before finalizing, within the same request deadline.
Use current state before starting work after recovering an old reserve result: replay is the
immutable acceptance snapshot and may already be expired.

Reservation finalization is atomic. Usage mutations require `Idempotency-Key`; corrections, controls, alerts, automatic top-ups,
and license assignments also require `X-Billing-Actor`. Confirming more than the reserved quantity
returns `RESERVATION_QUANTITY_EXCEEDED`, a changed confirmation returns
`RESERVATION_ALREADY_CONFIRMED`, and using a newly published meter absent from the account's
purchased catalog returns `METER_RATE_NOT_ACTIVATED`. Omitted `expiresInSeconds` on a reservation
defaults to 300, accepts integer overrides from 1 to 86,400 seconds, and cannot be renewed. A
reservation's effective timestamp and expiry share one database instant sampled after admission,
hold and projection writes finish, so waiting for their locks does not spend its lifetime. Its
expiry, and whether a correction or confirmation may still use an
allocation, are decided on the database clock, so an application host whose clock drifts never
expires a live hold or refuses a valid refund. An open reservation keeps its hold on an allocation
that ends while it waits (revoked, expired, or a plan allowance that ended): balance reads, the
billing summary and projections keep counting that hold as `held`, and list the allocation in the
breakdown with nothing `available`, until the reservation settles. A confirmation still consumes
from the hold. What a release or a smaller confirmation frees never becomes spendable again: on an
expired allocation it stays expired (and follows the allowance's rollover rules), and on a revoked
operator grant it is revoked too (see
[Operator grants](grants.md#operator-grants-and-administrative-debits)). License pools follow the
purchased subscription-item quantity. Both license GETs derive current capacity and expiry without
locking or writing, including when stored pool quantities are stale. Provider entitlement writes
and license assignment materialize stable pool IDs; existing deployments backfill them with
`quotum licenses sync --instance <key> --actor <name>` before serving pure reads. An entity license check honors active assignments in
assignment order up to that capacity, so a seat downgrade stops authorizing the assignments beyond
it until they are revoked. The entity license check's optional `quantity` query parameter accepts
decimal digits only, defaults to 1, and must be between 1 and 1,000,000 inclusive. Hexadecimal,
exponent and decimal-point notation, signs, whitespace, empty values, and out-of-range quantities
return `400 INVALID_REQUEST`.

Plan switches lock participating allocations in spend order, excluding reversed allocations and
expired allowances awaiting rollover. Rollover maintenance locks each customer and subscription
before its allocations and skips busy owners until the next poll, so it does not hold allocations
while waiting behind a concurrent switch.

## Automatic top-ups

An automatic top-up policy belongs to the account or to one entity. The account's policy keeps the
shared pool topped up: it is evaluated after account usage, and after entity usage that spent some
of the pool, against what is left in the pool, and what it buys goes to the pool. An entity's policy
is evaluated after that entity's usage against everything the entity can spend, its own allocations
and the pool, and what it buys is credited to the entity. One write can trigger both.
`GET /auto-topup` answers `null` when the feature has no policy for that account or entity, and
`404 FEATURE_NOT_FOUND` for a feature key the project does not have, as the write does.

## Spending order

Usage spends an account's allocations of a feature in expiry order, the earliest first and
allocations without an expiry last. Entity usage can spend both the entity's own allocations and the
account's shared pool; at equal expiry it spends the entity's own first, so one entity's usage does
not drain credit the others share while its own is still available. Older allocations go first
after that. Account usage without an entity spends the shared pool only.

## Pricing usage

[Dimensional pricing](pricing.md) covers typed usage dimensions, conditional rates, volume
holds, ordered overage settlement and correction lines.

Every subscription pins the catalog revision it was bought from, and the rate card of that
revision prices the account's usage, whatever the catalog publishes later. When an account's
subscriptions pin several revisions that price a meter, such as a base plan bought before a later
revision and an add-on bought from it, the base plan's revision prices the usage: an add-on never
re-prices it. Without a base plan whose revision prices the meter, the newest add-on revision that
does applies, and of several base plans the newest.

A meter priced by a rate card charges its wallet feature once per request, rounded up to the
wallet's `creditScale`. Any positive quantity therefore costs at least one wallet unit: at 0.001
credits per token and a wallet scale of 0, one to 1,000 tokens cost 1 credit. Splitting usage into
smaller requests never lowers a flat rate-card charge. Graduated rate-card tiers apply to each
request's quantity alone and restart on the next request: they do not accumulate over a period, and
splitting usage changes which tiers it reaches. A reservation holds the charge for the reserved
quantity, and confirming that quantity or less never charges more than the hold. A correction
reverses the wallet charge recorded on the original event rather than rating the corrected quantity
again: a partial correction returns its proportional share, rounded to the wallet scale and capped
by what remains, and correcting the rest of the usage returns the remainder, so corrections together
return exactly what was charged. Usage that an immediate plan change carried into a new plan is
returned there: the correction gives the quantity back on the allowance that now holds the copy,
never more than that carry charged, so usage corrected after a switch, or after a round trip through
other plans, stops counting where it was carried. That includes units a capped carry left behind
and a later switch carried: the correction takes those back too. A correction's `quantity` follows
the same rule as consume: it may carry no more decimal places than the meter's `creditScale`, or it
answers `400 INVALID_REQUEST`.

A correction reaches an allowance that ended while it could still come back, so the balance shows
what the receipt says:

- A default-plan allowance that a paid base plan, a trial or the catalog's removal of the default
  plan ended inside its window is resumed, with its use kept, when the default plan returns in that
  window (see [Default plan](grants.md#default-plan)). A correction lowers its use at once, and the
  resumed allowance reads the corrected figure. An allowance whose window is over, and a trial's
  allowance, which nothing resumes, keep what they were spent.
- When an immediate plan change ended a plan allowance after carrying its unused balance
  (`carryOver.balances`), a correction of usage spent from it before the switch grows the live
  `carry_over` allocation by the quantity returned and lowers the ended allowance's use by the same,
  as if the correction had come before the switch. A return to that version hands the quantity to
  the resumed allowance. When the switch carried that usage too (`carryOver.usages`), the
  correction goes to the new allowance, as above, and the carried balance is not credited again.
- Where no allowance can take the quantity back, the correction is still recorded, and the usage
  and its charge are still reversed, but the balance does not change, as for any expired
  allowance: the carry expired or was ended by a return, the switch carried nothing because the
  allowance had nothing unused, or the allowance expired at the end of its window.

## Meter limits

A meter limit counts usage in the scope its plan item declares with `allocationScope`:

- `account` (the default): one window for the account. Usage of every entity, and usage sent
  without an entity, counts against the one limit.
- `entity`: one window per entity, each with the whole limit, so entity A and entity B each get 50
  of a 50 limit. Usage sent without an entity counts in a separate no-entity window of its own,
  which is not the account's total. Only hard caps (`overagePolicy: "blocked"`) can declare it;
  see below.

Filters never create capacity. Public checks, consumes, tracks and reservation mutations reject
`filters` with `400 INVALID_REQUEST`. Any filter on an older hold does not split its window.

Balance reads, checks and the account projection report the window the request counts in: the
account's for an account scope, the entity's (or the no-entity window) for an entity scope. A
meter-limit balance, in a balance read and in every check, consume, track, reserve, confirm and
correction result, also carries `scope` (the scope that window counts in), `windowStartAt` and
`windowEndAt`; capacity returns at `windowEndAt`. An unlimited balance (`unlimited: true`, null
`granted` and `available`) carries `scope`, the scope its unlimited source covers, but no
`windowStartAt` or `windowEndAt`: an unlimited quota never resets, so there is no point at which
capacity returns, and the account projection reports its `periodEndsAt` as null. Wallet balances
carry none of the three. The billing summary lists, after the account's wallet balances, each
meter-limited feature's current window the same way: `available` is the limit less the window's
usage and holds (null with `unlimited: true` for an unlimited quota), `expiresAt` is null, `scope`
is set, and `windowStartAt` and `windowEndAt` are set except for an unlimited quota; an account
Quotum has not recorded reads its default plan's limits with no usage.

Windows written before declared scopes kept one row per entity and filter. They count where their
entity places them: in the account's window for an account scope, in that entity's window (or the
no-entity window) for an entity scope. Their usage is never moved, so each row keeps the
subscription and plan item it was recorded against and invoices, corrections and holds read it as
before; a correction of such usage frees capacity in the window that now counts it. An account
whose usage plus active holds already exceeds the cap is refused further usage until a correction,
a released hold or a higher limit leaves room. A hold admitted earlier still confirms up to its held
quantity, and no reservation is cancelled.

When a plan change moves a limit from the entity scope to the account scope inside a window, the
account's window counts every entity's usage at once. A change from the account scope to the entity
scope cannot split usage recorded for the whole account, so while the current window holds account
usage or an active hold the account's total keeps governing, and the entity scope starts with the
next window.

Monetary spend for postpaid overage is rated across every window belonging to the same
subscription, purchased plan item, and billing period, exactly as the usage invoice is rated.
The included allowance and price tiers apply once to that combined quantity, which is why a limit
that allows postpaid overage must cap the account: catalog preview and publication refuse
`allocationScope: "entity"` with `overagePolicy: "allowed"` with `400 INVALID_REQUEST`. Checks,
consumes, tracks, reservations, confirmations, and corrections use this shared monetary scope.

A meter limit counts usage in a window of its item's reset cadence: `resetInterval`, one of `hour`,
`day`, `week`, `month`, `quarter`, `semi_annual` or `year`, times `resetIntervalCount` (default 1),
so `{ "resetInterval": "hour", "resetIntervalCount": 5 }` is a five-hour window. An allocation
cannot reset hourly and a rollover cannot expire in hours: metering maintenance grants allocations
on its polling cadence and never grants a missed window afterwards. While the provider period is
current, the window is the period, or a reset sub-window of it when the item resets more often than
the plan bills (a monthly limit on an annual plan, a daily or weekly one on a monthly plan).
Sub-windows are anchored at the period start and keep its time of day; the last one is clamped to
the period end, so a weekly limit on a 30-day month ends with a two-day window that still carries
the whole limit. Once a period has ended without a recorded renewal, windows roll on from the period
end one reset interval at a time: a period exactly one interval long keeps its start's day of the
month, so Jan 31 to Feb 28 rolls on to Mar 31, and any other period rolls on its end's day. Day,
week and hour windows are exact multiples of 24 hours, 7 days and 1 hour. Usage recorded at the
exact end of a window counts in the next.

An add-on that caps a feature raises the account's cap: the limits of the account's base plan and
its add-ons on one feature add up within one window.
Meter-limit bounds, persisted event timestamps and projected windows use the database clock.
A decision that crosses invoice materialization before it commits records a late adjustment;
process clock skew cannot select another billing period. The base plan's limit anchors it: the window,
the overage policy and any overage price are the base plan's (the newest base plan's, should an
account hold several), or the newest add-on's when no base plan caps the feature. An add-on's
limit adds its quantity when both are hard caps (`overagePolicy: "blocked"`) with the same reset
cadence, including equivalent spellings such as `quarter` × 1 and `month` × 3,
and counts from the moment the add-on is active. Postpaid overage is invoiced against one item's own
quantity, so a limit that allows it never adds up. Catalog preview and publication therefore refuse
a catalog with `400 INVALID_REQUEST` once an add-on caps a feature that another plan caps with
overage allowed or with another reset, and an add-on purchase whose limits cannot add up with the
ones the account already holds, such as a base plan bought from an earlier revision, is
`ADDON_METER_LIMIT_CONFLICT` (409) with the features in `details.featureKeys`. An account that
still reaches such a combination another way, such as a later base-plan change, keeps its anchor's
limit and the add-on limits that can join it; usage never fails over it. A plan grant, such as a
trial or the default plan, caps alone, and a paying subscription's limit replaces it.

An `unlimited_usage` item lifts a feature's quota cap while a source holding it is active: a
subscription in an access-granting status whose version holds the item, or, while no subscription
pays, a plan grant. An unlimited add-on therefore lifts the base plan's finite `meter_limit`, and an
unlimited plan without any finite limit lets usage through where an account holding no plan item on
the feature is capped at nothing. Usage is still recorded, in the finite limit's window (a
calendar-month window when no finite limit applies), and explicit spend and usage limits still deny
and still fire their alerts: a 10,000 a day usage limit on an unlimited plan blocks at 10,000 and its
80% alert fires at 8,000. When the unlimited source ends, the finite cap applies to the usage the
window already holds. Balance reads and usage decisions report `unlimited: true` with `granted` and
`available` null; `consumed` and `held` keep counting. Unlimited usage lifts hard caps only: a limit
that allows postpaid overage has no cap to lift, so catalog preview and publication refuse an
unlimited item and a postpaid limit on one feature that an account could hold together (either on an
add-on) with `400 INVALID_REQUEST`, and an add-on purchase that would bring them together is
`ADDON_METER_LIMIT_CONFLICT` (409). An account that reaches the combination another way keeps its
postpaid limit, and its overage is billed as before. An unlimited item lifts only a cap of its own
declared scope: an unlimited item and a meter limit on one feature that an account could hold
together with different declared scopes are a mixed scope, refused and denied like two meter limits
below.

Limits only add up within one declared scope, and an account cap and an entity cap on one feature
have no agreed combination, so an account never holds both:

- Catalog preview and publication refuse, with `400 INVALID_REQUEST`, an add-on that caps a feature
  (with a meter limit, or lifts its cap with an `unlimited_usage` item) with another scope than any
  other plan that caps it, and a limit an account could hold together
  with a plan version that live subscriptions are still pinned to with another scope (an add-on with
  any plan, or add-ons of two plans). Base plans exclude each other, so two base plans may differ.
- A purchase (Checkout, the commercial action and the saved-card plan), a plan change (direct or
  commercial, including its preview) and a catalog migration to a version whose limits declare
  another scope than the account's other subscriptions answer `409 ADDON_METER_LIMIT_CONFLICT` with
  `details.reason: "scope"` and `details.featureKeys`; a migration job fails that subscription with
  the reason and continues with the others.
- If a mix still reaches metering, for example through a catalog published before declared scopes
  were checked, `check`, `consume`, `track`, `reserve` and `confirm` on the feature answer
  `409 METERING_CONFIGURATION_ERROR` with `details.reason: "mixed_scope"` and the conflicting plan
  versions in `details.sources`, log an error and count `billing_metering_mixed_scope_total`.
  Neither cap is silently enforced. Releasing a reservation and correcting usage keep working, and
  a refused confirmation keeps its reservation active. Migrate or cancel one of the subscriptions.

## Spend and usage limits

A usage limit caps the quantity recorded for the feature it names and nothing else: when a rate
card charges a meter's usage to a wallet feature, a usage limit on the meter counts it and one on
the wallet does not. To cap how fast a wallet drains, use a spend limit or a usage
limit on the priced meter. A meter limit on the same feature conflicts with rate-card pricing.

Spend and usage limits (`PUT /controls`, plan `controls`, contract `controls`) and usage alerts
count in UTC calendar windows: `interval` is one of `day`, `week`, `month`, `quarter`,
`semi_annual`, `year`, `hour` or `lifetime`, times an optional `intervalCount` (default 1; none for
`lifetime`). An hour starts on the hour, a day at 00:00 UTC, a week on Monday, a quarter in January,
April, July or October and a half in January or July; a window of several units is counted from the
Unix epoch, so `{ "interval": "week", "intervalCount": 2 }` covers fixed Monday-to-Monday fortnights
for every account and five-hour windows do not restart at midnight. Every window an account uses is
kept as a row of about 450 bytes with its indexes, so an hourly limit adds up to 24 rows a day for
each account that uses it. Windows follow the calendar, not the subscription, and span at most three
years. Controls counted in the same window compete however their cadence is spelled: a contract
`month` × 3 replaces a plan `quarter`. An entity's own limit does not compete with the account's
(account, contract and plan default): they are two scopes, and the entity's usage counts in both
windows. A stricter entity limit therefore narrows that entity without letting its usage past the
account-wide limit, and a looser one never raises it; a request is refused when either window is
full, and the refusal's `control.source` names the one that stopped it (`entity`, or `account`,
`contract` or `plan_default` for the account's). Holds count in both
windows, and a correction lowers both. Windows already open when this rule shipped (v0.22.2) hold
only the usage counted under the old rule: an account window can miss the earlier usage of an entity
whose own limit was tighter until it rolls (a lifetime window never recovers), and new usage counts
in both. `GET /controls?entityId=` lists the entity's limit and the account's that also counts its
usage, the entity's first; a percentage alert follows the lower of them. An account or entity holds
one limit per kind, feature and currency, so a new one replaces the previous one whatever its
window; stacked windows, such as a daily and a monthly limit, belong on the plan.

A usage limit starts from the usage already recorded in its current window, never from zero: the
quantity recorded for the feature in that window, less its corrections, for the account's limit by
every entity and for an entity's limit by that entity only. A plan's default limit counts the
entities it is in force for: every entity when an account-wide subscription, an account-wide plan
grant or the default plan carries it, and otherwise only the entities of its plan version's
entity-bound subscriptions. Usage of any other entity, and a write without an entity, is neither
limited by it nor counted toward it. An account's or entity's first limit, a limit with another
cadence than the one it replaced, a republished plan's limit and a contract limit that takes over
from a plan default all start there, and a replacing limit that counts the same window keeps the
higher of that and the count of the one it replaced. The count is read once, when a write opens the
window, from the same events a usage alert starts from, and `check` and `GET /controls` read it the
same way before then. Lifetime controls and alerts read net durable monthly rollups, including
closed months and later corrections, so pruning raw events cannot restore lifetime allowance.
Closing a monthly rollup preserves late increments from usage recorded before the boundary.
Existing lifetime windows catch up from that history before authorizing new usage. A spend limit has no recorded charge to read back from usage: it counts the spend charged
after it took effect, and a replacing spend limit with the same window keeps the count of the one it
replaced. Usage that a confirmation charged to an earlier window of the same cadence, the one its
hold was taken in, does not count again in the window it was recorded in; a window of another
cadence did not hold it, so a monthly limit that replaced a daily one counts a confirmation the
daily window was charged. Open holds count against a replacing limit too: a reservation taken under
the replaced limit keeps its capacity, settles once against the replacing limit when confirmed and
frees it when released or expired. A reservation placed before a first limit existed holds nothing
under it, and its confirmation counts against the limit when it is confirmed. A correction lowers
every limit that counts the corrected usage, including one that started from it. A window that
opened before a usage limit counted recorded usage (before v0.27.0) keeps what it counted until it
rolls; saving the account's or entity's limit again opens a window that counts it. A plan default's
open window is not counted again either when the entities it is in force for change, as when an
account-wide plan grant starts or ends beside an entity-bound subscription: until it rolls it lacks
the earlier usage of an entity the limit newly covers and keeps that of an entity it no longer
covers. A correction of usage that was not written under the limit, because it predates the window
or the limit did not cover its entity then, goes by the entities the limit covers when the
correction is made, whether or not the window counted that usage: it lowers a window that never
counted it and leaves a window that did when the limit no longer covers the entity. Neither moves
the window further from the recorded usage. `GET /controls` reports each
limit's `windowStartAt` and `windowEndAt` (both `null` for `lifetime`). A percentage alert follows
the usage limit counted in its own window, and a hold stays in the window it was taken in:
confirming after the window rolls charges the earlier window.

A usage alert counts its window from the window's start: a new alert starts from the usage already
recorded in the current window, and if that usage has already reached the threshold, the alert records
its `threshold_crossed` event when it is created. A correction counts in the window of the usage it
corrects. After that window has ended, the correction does not change the alert's current count.
Once a window has ended, `GET /usage-alerts` reports `currentValue` 0 and `crossed` false until
usage opens the next window. `GET /usage-alert-events` returns the newest events first, 100 unless
`limit` asks for another count from 1 to 500, in decimal digits.

Spend-control activation and window boundaries use the database clock by default, so API clock
skew cannot bypass a newly active policy. Spend controls rate committed usage independently of pending reservations: held quantities never
unlock volume discounts on consumed usage. A monetary reservation hold is a fixed budget quote,
released on confirmation, release, or expiry. For volume pricing it covers the highest charge over
all partial quantities up to the reservation at the current committed usage, including intermediate
tier boundaries. Separate quotes can conservatively reserve more than the combined eventual charge.
Confirmation rerates actual committed usage and checks the cap again; intervening usage or a
correction can therefore make confirmation return `control_limit_exceeded`. A denied confirmation
keeps its reservation active and can still be released. A new confirmation after conditions change
uses a new idempotency key; replaying the denied operation returns its recorded denial.

A correction re-rates the charge, and the account's spend window follows it up or down. An entity's
own spend window follows it too, with one bound: the corrected event and its corrections never
leave more there than the uncorrected share of what the event added, and nothing once the event is
fully corrected. A unit that lowered a volume charge while the entity's window was empty therefore
does not come back as that entity's spend when it is corrected, and usage that other entities
re-priced later does not leave a remainder behind.

## Usage reads

Both account reads use the event's recording time. Pass ISO timestamps for the inclusive
`from` and exclusive `to`. The default is the last 30 days and the maximum is 90 days.
A read-only project credential can call both routes. Use a check, consume or reservation
to authorize work.

- `usage/events` lists accepted consumes, tracks, confirmations and corrections, newest first. Filter
  by `operation` to inspect a single kind. Follow `pagination.nextCursor` until null. The
  default is 50 events per page and the maximum is 200. The cursor preserves the exact
  timestamp and ID even when events share a millisecond.
- `usage/series` groups by UTC `hour`, `day` (default), `week` beginning Monday or calendar
  `month`. Each nonempty bucket reports `periodStart`, meter, unit, signed `quantity`,
  signed `walletQuantity` and `eventCount`. Corrections count as events in the period when
  recorded. A partially confirmed hold contributes only its confirmed amount at the saved
  price. Counts exclude denied requests, open holds and releases.

Select `featureKey`, then set `groupBy=dimension.gpu` to split a series by a declared pricing
dimension. Use `groupBy=entity` for an entity breakdown. One grouping is allowed. The same
filters apply to both reads. Pass `entityId` or `accountOnly=true`, an optional
`walletFeatureKey` and a URL-encoded `dimensions` JSON object with up to eight keys for the
selected meter. All filters must match. The API checks names against current and historical
pricing declarations. It reads values saved at rating time, including defaults. A JSON
boolean, integer and string stay distinct. A null value selects missing dimensions. Arbitrary
event metadata is outside this query.

```ts
const filters = new URLSearchParams({
  featureKey: "tokens",
  dimensions: JSON.stringify({ spot: false }),
  groupBy: "dimension.gpu",
  interval: "week",
  limit: "100",
});
const path = `/v1/billing-accounts/acme/usage/series?${filters}`;
```

Pass `limit` to opt into paging even without a grouping. New filters, groupings and week or
month intervals enable paging automatically. The default is 100 points, with a maximum of 200.
Use `meta.nextCursor` with the same query until null. The cursor keeps the original time
bounds. Read `meta.retainedFrom` as a warning that the requested history may be incomplete.
There is no snapshot across requests. Paged series separate wallets and include
`walletFeatureKey` and `walletUnit`. A direct meter uses its own feature as the wallet.
Keep units separate and use decimal arithmetic. Existing unfiltered hourly and daily
requests without paging keep their original meter-level aggregation.

For drill-down, copy `meta.from` and `meta.to`, feature, wallet and filters to the events
request. Intersect the range with the selected UTC bucket. Pass the typed `groupValue` as
the dimension filter, or use `entityId` for an entity group and `accountOnly=true` for its
null group. The bundled client exposes `usage.seriesPage` and `usage.events`. The original
`usage.series` still returns the array for hourly and daily reads.

## Invoice reads

`GET /v1/billing-accounts/:billingAccountId/invoices` lists a billing account's provider invoices,
newest first, and `GET .../invoices/:invoiceId` returns one with its lines. Both read Quotum's own
copy of the invoice, so they never call the provider and never authorize work, and a read-only
project credential may call them.

- **What is listed.** Stripe subscription and automatic top-up invoices use the
  `subscription` and `auto_topup` kinds. Projects using [Stripe invoicing](invoicing.md)
  also record standalone, period usage and threshold documents as `standalone`, `usage`
  and `threshold`. The mirror includes drafts, open, paid, uncollectible and void invoices.
  Older records can lack details that the mirror has not observed. Purchases from Apple,
  Google and Paddle have no Stripe invoice.
- **Paging.** `limit` is 1 to 100 in decimal digits (default 25), `status` filters on one value,
  and `cursor` is the opaque `pagination.nextCursor` of the previous page. The cursor names the
  last invoice's exact creation time and ID, so invoices created in the same second are neither
  skipped nor repeated. `createdAt` is the invoice's creation time at the provider.
- **Amounts.** `amountPaidMinor`, `totalMinor` and `amountDueMinor` are integers in the currency's
  minor unit. The period is the service period from the invoice lines, not Stripe's usage window.
- **Lines.** The detail carries the lines of the stored provider event. Stripe truncates long
  invoices. The opt-in mirror retrieves additional pages when it refreshes the invoice.
  `linesTruncated` identifies a stored partial snapshot.
- **Links.** `hostedInvoiceUrl` and `invoicePdfUrl` are bearer links that let anyone holding them
  view the invoice and, while it is open, pay it. They are returned only to a full project
  credential and are `null` for a read-only credential, in the merchant console and over MCP.
- **Erased customers.** Customer erasure removes the stored provider payload. The invoice still
  lists with its status, currency and amount paid; `number`, `totalMinor`, `amountDueMinor`, the
  period and the lines are then `null` or empty.

An unknown billing account answers `404 BILLING_ACCOUNT_NOT_FOUND`, an invoice that does not belong
to the account `404 INVOICE_NOT_FOUND`, and an invoice ID that is not a UUID or a cursor that did
not come from this list `400 INVALID_REQUEST`. `recentInvoices` in `billing-summary` stays a fixed
slice of the 12 most recent for dashboards; use this list for history.

## Usage operation recovery

Consume, track, reserve, confirm, release, and correction are recoverable under the caller-owned
`Idempotency-Key`, scoped to `(projectInstanceId, billingAccountId, operation kind, key)`. After a
timeout, lost response, `5xx`, or restart, retry with the same key and input: same-input replay
returns the original result, including a denial; different input returns `409 IDEMPOTENCY_CONFLICT`.
Keep `occurredAt` stable across retries and put per-attempt tracing in headers. Correction inputs still accept metadata, which also participates in their fingerprint. The
fingerprint does not depend on JSON property order, including for keys that are canonically
equivalent Unicode (for example U+00E9 and U+0065 U+0301), which stay distinct keys.

```http
GET /v1/billing-accounts/:billingAccountId/usage/operations/:operation/:operationId
```

returns `operation`, `operationId`, `status`, `completedAt`, and a compact `outcome`. The SDK exposes
it as `account.getOperation` or `entity.getOperation`; the bundled client uses `client.usage.getOperation`.
For public consume, track, reserve, confirm and release operations, `outcome` is exactly the original
compact command result. Entity-scoped lookup requires `?entityId=...`. Retained operations from
their older response contracts return
`OPERATION_RESULT_EXPIRED` through the new HTTP contract; do not replace their operation key.

- `409 OPERATION_IN_PROGRESS`: another transaction owns the operation; retry the same input.
- `409 OPERATION_RESULT_EXPIRED`: the identity is retained but its result is gone; do not mint a new
  key to repeat the charge.
- `404 OPERATION_NOT_FOUND`: no retained identity; after an uncertain request retry only the original
  key.

Outcomes are retained for at least 24 hours and identities for at least seven days. Stored outcomes
are limited to 64 KiB. Public usage results are constant-size and omit allocation provenance.
For deferred operations and internal callers still returning detailed results, when a result with
the full balance breakdown would exceed that, which takes
about 150 live allocations of the feature, the result's `balance.breakdown` lists only the
allocations the operation changed. The first response and every replay answer that same result, its
totals stay exact, and `GET .../balances/:featureKey` still lists every allocation. Only a result
whose changed allocations alone exceed the bound, such as one consume spread over hundreds of
allocations, fails with `500 OPERATION_OUTCOME_TOO_LARGE` and rolls back the whole mutation.

Automatic top-up workers persist the charge/reconciliation/completion phase, invoice before
collection, and paid receipt before local crediting. Definitive declines use the failure circuit;
unknown payments and local completion failures preserve the budget and stop for operator review
after ten recovery failures without a false charge-failure event; see [recovery operations](operations.md#automatic-top-up-completion-recovery).
