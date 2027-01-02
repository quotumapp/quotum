# Catalog publication

- Document kind: Current behavior

See [dimensional pricing and price books](pricing.md) for conditional rates, alternate currency
amounts, verified provider bindings and reviewed activation.

Operators submit one complete intent to `POST /v1/admin/catalog/preview` and then
`POST /v1/admin/catalog/publish` with the preview token and expected revision; both require project
and operator authentication plus `X-Billing-Actor`. Provider bindings adopt pre-provisioned store
products and must all be ready before the active pointer advances. Previously active features,
plans, top-ups and gifts must be retained or listed explicitly for retirement; omission is not
deletion.
Retiring a plan removes it from new selection without rewriting pinned subscriptions, trials or
promotional plan grants, including redeemed gifts. A feature cannot be retired while any of those
live sources grants it through its pinned version or a plan grant's copied entitlement keys. It
also cannot be retired while a redeemed `feature_grant` promotion has unexpired, unreversed credits
remaining, including credits held by reservations. Archiving a promotion stops new redemptions but
leaves these existing holders protected. Fully consumed, revoked or expired promotion credits and
ended, superseded or expired plan grants do not block retirement; expiry uses the database clock
without waiting for maintenance. Default-plan grants follow the catalog's current marker and
version, so their stored references do not block removing features from the default plan.

Preview and publish both answer `409 FEATURE_RETIREMENT_BLOCKED` for a held feature. The message
names the holder types and sources; `error.details` contains `featureKey` and a `holders` array:

- `kind: "subscription"`: `planKey`, `planVersion` and `count` of distinct live subscriptions.
- `kind: "plan_grant"`: `origin` (`trial` or `promotion`), `planKey`, `planVersion` and `count` of
  distinct live grants. Gift redemptions have origin `promotion`.
- `kind: "promotion_feature_grant"`: `promotionKey` and `count` of distinct redemptions with
  remaining credits for the feature.
- `kind: "referral_reward"`: `promotionKey` and `count` of [referral programs](referrals.md) that
  still promise the feature: active ones, and archived ones with a reward not yet issued.

When several retired features have holders, the error describes the first feature in key order.
Move subscriptions with a [catalog migration](#catalog-migrations), end or let plan grants expire,
archive referral programs, and consume, revoke or let promotion credits expire before retiring the
feature. Publish checks
again so a grant created after preview blocks retirement too. This guard prevents new unsafe
retirements; it does not reactivate features retired by an earlier revision.

Preview refuses what publish would refuse against the database, so a revision it accepts is one
publish can write: a plan version number that already exists, or one below a version the plan
already has (`409 PLAN_VERSION_CONFLICT`), a
feature whose unit, kind, scale or filter dimensions changed (`409 FEATURE_IDENTITY_CONFLICT`), a
custom plan for an unknown billing account, and a provider binding that is not ready. A changed
plan takes a version above every version it has had; numbers may skip, and an unchanged plan keeps
its version. A plan
`version` and `tierRank` and a price's `minimumQuantity` and `maximumQuantity` are Postgres
integers (at most 2,147,483,647), and a plan uses each price `key` once. A purchased quantity is
held to the same bound when `maximumQuantity` is null (see
[licensed quantities](subscriptions.md#licensed-quantities)). Publishes are serialized
per project: of concurrent publishes over the same `expectedRevision` one wins, and the others
answer `409 CATALOG_REVISION_CONFLICT` naming the revision that now exists.
`GET /v1/admin/catalog` returns the active intent and needs project authentication only. It
returns the [canonical intent](#canonical-intent), with every default spelled out and `tiers: []`
on a flat price or rate card, and the hash of that canonical intent. Preview accepts that output
unchanged, and previewing it reports the same `intentHash` with no features, plans or versions
created. Revisions store the normalized canonical intent and its hash. See [`examples/quickstart/catalog.json`](../examples/quickstart/catalog.json)
for a minimal intent, and
[`examples/quickstart/catalog-plans.json`](../examples/quickstart/catalog-plans.json) for one plan of
each kind in the canonical spelling: an unpriced default plan, a base plan with a `basePrice`, a plan
priced only through its seats, an `unlimited_usage` add-on and a calendar-expiry top-up.

## Customer billing permissions

In **Plans → Customer billing**, a publisher can allow each account-wide
action for the selected project environment. Production changes require
step-up. These settings survive catalog revisions and start disabled.
Your application must authorize a billing manager before every request.

Use the operator-protected `GET /v1/admin/catalog/customer-billing` to
list the settings. `POST` to the same path with `X-Billing-Actor` and
`{"action":"payment_methods","enabled":true}` to allow
[account card updates](subscriptions.md#update-the-account-card).
Set `{"action":"invoice_history","enabled":true}` separately to allow
[issued invoice details and downloads](subscriptions.md#inspect-issued-invoices).
`{"action":"invoice_payments","enabled":true}` additionally allows
[hosted invoice payment](subscriptions.md#pay-an-outstanding-invoice). Enable
the [Stripe invoice mirror](invoicing.md) and Invoice history first. The
payment row reports `available` for the mirror. Disabling history also turns
off payments. Turning history back on leaves payments off.
The response lists the current settings. Disabling an action blocks new
requests. Links already issued can still finish. Keep reconciliation running.

## Self-service checkout

Checkout is off by default for each published base plan version. A merchant with
catalog publishing rights can switch it on in the catalog. Production requires
step-up authentication. Headless operators can inspect the current permissions
with `GET /v1/admin/catalog/self-service` and set one with `POST` on the same
path using `{"planKey":"team","version":2,"enabled":true}`. Both routes require
the operator key. Supply the actor header on writes. A stale version is rejected.

Enabling the version leaves account eligibility, visibility and price checks in
place. A new version requires its own decision. Switching off prevents new
reservations and preserves outstanding attempts. See
[self-service plan checkout](subscriptions.md#self-service-plan-checkout).

## Purchase permissions

A publisher with the usual production step-up can enable **Plans → Add-on
purchases** for a fixed, public Stripe add-on and **Top-ups → Credit pack
purchases** for a consumable one-time offer. The add-on must have one
flat recurring price, no trial and account-level benefits. Both kinds
need a published Stripe web price and product mapping. A credit pack
requires a consumable product with a positive credit amount so refunds
can reverse its allocation. Zero-credit gift products are ineligible.

Use `GET /v1/admin/catalog/purchases` with project and operator credentials
to find exact targets. Add `X-Billing-Actor` and POST a decision such as
`{"kind":"addon","key":"reports","version":2,"enabled":true}` or
`{"kind":"credit_pack","key":"credits_10","version":7,"enabled":true}`.
For a pack, `version` is its catalog revision. Each new target starts
disabled. A decision invalidates outstanding quotes. Disabling stops new
purchases, preserves existing subscriptions and credits and allows already
confirmed payments to finish. [Buyer flow](subscriptions.md#buy-add-ons-and-credit-packs).

## Renewal controls

In **Plans → Subscription controls**, a publisher can allow billing managers
to cancel or resume a specific Stripe base or add-on version, including older
versions with active subscribers. Each version starts disabled. Publishing a
plan, enabling checkout or enabling plan changes does not grant this permission.
Production changes use the catalog publishing step-up and audit trail.

Operators can read `GET /v1/admin/catalog/renewal-changes` and POST
`{"planKey":"team","version":2,"enabled":true}` to the same path.
Supply both project and operator keys and include `X-Billing-Actor` on writes.
A permission change invalidates pending quotes. Previously accepted requests
remain recoverable. [Check dependencies and review the effect on access](subscriptions.md#cancel-or-resume-renewal).

## Seat controls

In **Plans → Subscription controls** a publisher can enable **Seat changes**
on a Stripe base version with a licensed pool, including an older version with
active subscribers. It starts disabled independently of renewal, checkout and
plan switching. The existing production step-up and audit controls apply.

Operators can read `GET /v1/admin/catalog/seat-changes` and POST
`{"planKey":"team","version":2,"enabled":true}` with project and operator
credentials and `X-Billing-Actor`. Changing the permission invalidates
outstanding quotes. Confirmed payments and schedules remain recoverable.
[Review pricing and assignment limits](subscriptions.md#change-licensed-seats)
before enabling a version.

## Self-service plan changes

In **Plans**, a publisher can enable **Plan changes** for individual versions.
Enable both the version the customer holds and the version they can move to.
Use **Older versions with active subscriptions** to let existing customers leave
a superseded version. Such versions appear as `sourceOnly` and cannot be selected
as destinations. Production writes use the catalog publishing step-up and audit trail.

Operators can list versions with `GET /v1/admin/catalog/plan-changes` and send
`{"planKey":"team","version":2,"enabled":true}` by `POST` to the same path.
Use the operator key and include `X-Billing-Actor` on writes. Each new version
starts disabled, independently of checkout. Changing either permission invalidates
unconfirmed quotes. Accepted changes remain recoverable. See
[buyer consent and recovery](subscriptions.md#self-service-plan-changes).

## Canonical intent

Preview stores and hashes the canonical intent, and publish compares the canonical intent of what
it is sent with the preview's. A plan has two price blocks, and a plan with neither, whose items
carry no price either, is unpriced:

- `basePrice` is a price Quotum models through a provider price component. Stripe supports the
  general commercial surface; Paddle supports the sandbox
  [fixed quantity-one base-plan scope](subscriptions.md#paddle-fixed-plan-checkout).
- `providerPriced` holds the products whose price their provider owns: App Store and Google Play
  products, and Stripe products priced in the Stripe dashboard. It has a `billingInterval`
  (required), a `billingIntervalCount` and its `providerBindings`, and no amount. When a plan has
  both blocks they bill on the same cadence, and a binding appears in only one of them. The plan's
  products are both blocks' bindings together, so a subscription to any of them finds the plan.
  Each binding must name an active subscription product that sells the plan's cadence, such as
  every month or every 3 months; preview and publish answer `409 PROVIDER_BINDING_NOT_READY`
  naming the plan, the product and both cadences, or the missing product, before anything is
  stored. Only plans the intent changes are checked.
- A plan's currency is its `basePrice`'s. A plan priced only by its items, such as a seat-only plan
  or a meter limit with priced overage, records no plan currency or amount; each item price keeps
  its own currency, which is what Checkout and invoicing charge. Its billing cadence is the one its
  item prices share.
- A plan without a `basePrice` that sells seats is also found through the products of its
  `licensed_quantity` prices: a seat-only plan has no other product, so its seat price's product is
  the one a subscription to it reports. A seat price beside a `basePrice` does not identify the
  plan; the base price's product does.

A plan item takes only the fields of its `itemKind`:

| Kind | Fields |
| --- | --- |
| `access` | `featureKey` |
| `allocation` | `featureKey`, `quantity`, `reset` (`{ interval, intervalCount }` or null), `expiry`, `allocationScope` (`account` or `entity`), `rollover` |
| `meter_limit` | `featureKey`, `quantity`, `reset` (required), `overage` (`{ "policy": "blocked" }` or `{ "policy": "allowed", "price": … }`), `allocationScope` (`account` or `entity`) |
| `licensed_quantity` | `featureKey`, `quantity`, `price` (required), `allocationScope` (`account` or `license_pool`) |
| `unlimited_usage` | `featureKey` (a metered feature); lifts its quota cap, see [meter limits](metering.md#meter-limits) |

Every kind except `access` takes a metered feature, and `licensed_quantity` a non-consumable one;
a boolean feature is granted with `access`. A rate card's meter is a metered feature and its wallet
a consumable one, and a plan `controls` spend limit names its currency as three letters. A new
intent that breaks one of these answers `400 INVALID_REQUEST` naming the plan and the feature; a
catalog published before a rule existed stays readable.

A feature cannot be both a rate-card meter and a usage window in the same catalog. A window
takes precedence over wallet charging for an existing combination. Choose one pricing model
before publishing again. A usage limit can cap the rated meter while retaining its wallet.

An allocation or top-up `expiry` is `{ "mode": "forever" }`, a calendar cadence such as
`{ "mode": "after", "interval": "year", "intervalCount": 1 }`, or an exact duration such as
`{ "mode": "after_seconds", "seconds": 86400 }`. An allocation's expiry counts from its window
start and never outlives the window; a top-up's counts from the purchase. A calendar expiry adds
its cadence in UTC: month units (`month`, `quarter`, `semi_annual`, `year`) add whole months, so a
purchase on February 29 expires on February 28 a year later and one on January 31 expires a month
later on the last day of February, the way reset windows clamp; `hour`, `day` and `week` add exact
hours. An exact duration stays exact: 31,536,000 seconds (365 days) fall a day short of a calendar
year across a leap day. In what preview accepts, `reset` on an
allocation, `expiry`, `allocationScope`, `rollover` and `overage` may be left out and default to
null, `forever`, `account`, null and `blocked`; plan defaults such as `kind`, `visibility` and
`controls` are optional too.

Canonical syntax is required for requests, catalog files and stored revisions. Unknown fields
are rejected with `400 INVALID_REQUEST`, even when their value is null or an empty array. Prices
belong in `basePrice`, `providerPriced`, licensed item `price`, or allowed `overage.price`; resets
use `reset`, and expiries use `expiry`. An access item carries only its kind and feature key.

A preview reports `advisories` for valid choices worth reconsidering. The advisory for a Stripe
binding in `providerPriced` is "Use `basePrice` when Quotum should model the price."
Provider-owned Stripe pricing remains supported.

Preview and publish report an `impact`. Its counts describe what the revision changes, not what
it contains: `planVersionsCreated` the plans that get a new version, `topupOptionsCreated` the
top-ups that are new or changed, and `existingSubscriptionsGrandfathered` the live subscriptions on
a plan that gets a new version or is retired, which keep the version they hold. Previewing the
published catalog again reports none of them.

A preview also reports `scopeImpact`: for each feature a meter limit caps, the `allocationScope`
each plan in the intent declares (`scopes`), and the plan versions live subscriptions stay pinned to
with a different scope (`pinnedVersions`, with their subscription counts). Publishing does not move
those subscriptions; a [catalog migration](#catalog-migrations) does. Preview and publication refuse
a meter limit that an account could hold together with a limit of another scope, whether in the
intent or on a pinned version, and an entity-scoped limit that allows postpaid overage; see
[declared meter-limit scope](metering.md#meter-limits).

The SDK's `defineCatalog`, the CLI's catalog files and `client.catalog.preview` and `publish` take
canonical authoring with optional defaults; `client.catalog.status` and the MCP `get_catalog` tool return the canonical intent.

## Validation

Preview and publish validate the intent's structure first and reject the first structural problem,
including a binding on the wrong channel, with `400 INVALID_REQUEST`. That includes a meter limit or
allocation whose reset window cannot fit every billing period, such as a yearly `reset` on a
monthly priced plan or 29 days on a monthly plan (February is 28): windows and grants
reset with every provider period, so the yearly quantity would silently become a monthly one. It
also includes a plan item quantity or rollover `maxQuantity` with more decimal places than its
feature's `creditScale`, which a top-up's quantity may not have either. A reset spans at most three
years; `reset.intervalCount` is a whole number from 1 to 1,000. An allowed `overage` needs a reset of a month or longer, because postpaid
overage is invoiced once per closed window; a daily or weekly meter limit is a hard cap. A rollover
expiry is `{ "mode": "after", "interval": "week", "intervalCount": 2 }` or `{ "mode": "forever" }`
and spans at most ten years. A three-month rollover expiry is
`{ "mode": "after", "interval": "month", "intervalCount": 3 }`. An allocation's or top-up's calendar `expiry` takes a
count from 1 to 1,000 of any cadence unit, `hour` included, and spans at most ten years too. An
exact duration (`after_seconds`) is a whole number of seconds from 1 to 315,619,200, the 3,653 days
of the longest ten calendar years; a catalog published before that bound with a longer duration
still credits what was bought, expiring it after ten years. A plan bills every `billingInterval` (`day`, `week`, `month`, `quarter`, `semi_annual` or `year`) times
`billingIntervalCount` (default 1, at most three years), and every price on it recurs at the same
interval however it is spelled: `quarter` and
`month` × 3 agree. Only then do they check each provider binding against
its provider's capability declaration: a plan with a trial, an add-on plan, every explicit price
component (`basePrice` or an item `price`), and every top-up need the matching `catalog.*`
operations (a top-up needs `catalog.topup`). Every plan-level or price binding of a plan with a
billing interval also needs its provider to sell that interval (the billing intervals listed under
[Provider capabilities](providers.md#provider-capabilities)): an App Store product cannot renew every
four months, so a verdict on `catalog.product.subscription` blocked at the `provider` layer with
reason `BILLING_INTERVAL` names the interval. All incompatible bindings are reported together as one
`400 PROVIDER_CAPABILITY_UNSUPPORTED` whose `details.providerCompatibility` lists them in catalog
order; see [Provider capability errors](provider-capabilities.md#provider-capability-errors).
The whole submitted intent is checked, including unchanged plans. Stored revisions must use
canonical syntax and consistent price cadences. Reading a published catalog does not reapply
current provider capabilities or reset-fit rules. A successful publish retry returns its stored
result with `duplicate: true`, even if provider declarations have since narrowed. A successful preview also reports `providerCompatibility`;
see [Catalog preview compatibility](provider-capabilities.md#catalog-preview-compatibility).

A direct API or ordinary console preview lasts 30 minutes. Fresh previews prepared for an MCP
proposal use `QUOTUM_MCP_PROPOSAL_TTL_SECONDS` (one hour by default; see [MCP proposals](mcp.md)).
Metering maintenance marks a preview expired at its stored deadline and deletes it a week
later; the previews that were published are kept, since they hold each revision's intent.

Publish answers `409 CATALOG_PREVIEW_EXPIRED` for a preview past its stored deadline,
`409 CATALOG_PREVIEW_NOT_FOUND` for a token the project never issued or one already deleted, and
`409 CATALOG_PREVIEW_STALE` when another revision was published since the preview; preview again
in each case.

A retry repeats the request that was published. The same token with another `expectedRevision`
answers `409 CATALOG_REVISION_CONFLICT`, and with another catalog `409 CATALOG_PREVIEW_MISMATCH`:
neither is answered with the earlier publish. Contract and catalog-migration publishes replay the
same way, and another intent under a published token answers `409 CONTRACT_PREVIEW_MISMATCH` or
`409 MIGRATION_PREVIEW_MISMATCH`.

Every priced plan has one billing cadence, including plans priced only by seats or postpaid
overage. All base, provider-owned and item prices must agree, including interval counts;
`quarter` and `month` × 3 agree. A conflict answers `400 INVALID_REQUEST` with
`Plan <key> price intervals must match`. Only an unpriced plan has no billing cadence. Reset
validation and publication use that same derived cadence, so a monthly seat price cannot fund a
yearly allocation. A plan may have no items.

A plan records an amount and currency only for its `basePrice`. Each item price keeps its own
currency on its price component, which is what Checkout and invoicing charge. A plan priced only
by items records neither a base amount nor a plan currency.

## Allowance windows

An allocation that resets more often than its plan bills, such as a monthly `reset` on an
annual plan or a weekly `reset` on a monthly one, grants its quantity once per reset window, anchored at the
provider period start in UTC. A plan version with no billing cadence, such as an unpriced plan,
bills by the period the subscription recorded: a reset shorter than that period splits it the same
way, for allowances and meter limits alike. Month-end anchors clamp to the shorter month and recover their
original day afterwards; the last window stops at the provider period end and grants the whole
quantity. Its expiry is the earlier of that boundary and its item's `expiry` after the window
start. Provider synchronization grants the current window and metering maintenance grants later
windows on its normal polling cadence. Reads do not create grants. After downtime only the current
window is granted; elapsed windows are not reconstructed. Existing rollover rules still apply to
allocations that were actually issued. Grants use the subscription's pinned plan version and
account/entity scope, and stop when its recorded period or access ends. Period-end cancellation
continues grants while access remains valid.

An allocation with neither a `reset` nor an `expiry` is a lifetime allowance: a
subscription is granted it once, in its first period, and keeps it across renewals instead of
receiving the quantity again every period. It ends with the version, at a switch to another one,
and a return to the version resumes it with its use kept, as the
[plan-change rules](subscriptions.md#allowances-across-a-plan-change) describe.
A subscription that already held such an allowance granted per period, before lifetime allowances
existed, keeps what it has and is not granted another.

## Gifts

A gift is a one-time product that sells codes. A buyer pays once through `checkout_product`, and
Quotum mints the codes that purchase yields; whoever holds a code redeems it like any other
[promotion code](promotions.md#plan-grant-codes). A gift names an existing `plan_grant` promotion,
so the plan, its term and the redemption rules stay with the promotion:

```json
{
  "gifts": [
    {
      "key": "gift-12m",
      "name": "One year, as a gift",
      "promotionKey": "voucher-12m",
      "codeCount": 2,
      "codeValidDays": 365,
      "providerBindings": [{ "productKey": "gift_12m", "provider": "stripe", "channel": "web" }]
    }
  ]
}
```

- `promotionKey` must name an active promotion that gives a plan. Promotions live outside the
  catalog and are not versioned, so preview and publish check it against the database, the way
  they check a binding.
- `codeCount` (1 to 100, default 1) is how many codes one purchase yields. A "2-pack" is its own
  gift with its own price; checkout `quantity` is not used.
- `codeValidDays` (1 to 730) is how long the minted codes can be redeemed after the purchase.
- `providerBindings` name a product adopted with `kind: "gift"` and bind to Stripe web only. A
  product cannot be both a top-up and a gift.

A gift is written for every revision like a top-up, and a republished gift applies to purchases
from then on: the terms a purchase was sold under are kept with it. A gift that is no longer sold
is listed in `retiredGiftKeys`; its binding stays published so that a checkout already in flight
still completes with its codes. A catalog that sells no gifts omits `gifts` and `retiredGiftKeys`
from its canonical intent, so a catalog published before gifts existed keeps its intent hash.
`impact.giftOptionsCreated` and `impact.giftsRetired` count the gifts a publish writes and retires.

## Default plan

A catalog may mark one plan as its default with
`"defaultPlan": { "planKey": "free", "entitlementKeys": ["free_tier"] }`. An account that has no
paid base plan holds the default plan's published version with no provider involved, the way it
holds a trial. The marked plan must be an active, public base plan that is unpriced (no
`basePrice`, no `providerPriced` products and no item price) and has no trial days. It cannot hold licensed quantities,
entity-scoped allocations or rollover, and each of its allocations must reset. A violation returns
`400 INVALID_REQUEST`. An unpriced plan has no provider product, so its entitlement keys are
declared on the marker (at most 100). A marker key may also be one a paid plan grants, such as a
`basic` key held on both the free and the paid plan; publication does not refuse it. Changing or
removing the marker creates no plan version.
Preview and publish report `impact.defaultPlanAccounts`: the accounts the default plan covers,
meaning those without a funding subscription to a base plan (or to no plan version, as recorded
before plans existed) and without an active base plan grant such as a trial. A publish that removes
the marker reports the accounts that lose the default plan, counted the same way, and one without a
marker before or after it reports `0`, as does a revision published before this field existed. How
accounts hold it is described under [Default plan](grants.md#default-plan).

## Catalog as code

The same contract is available as code:

```sh
export BILLING_BASE_URL=https://billing.example.com
export BILLING_PROJECT_API_KEY=...
export BILLING_OPERATOR_API_KEY=...
export BILLING_ACTOR=deploy@example.com

bun run catalog status
bun run catalog diff ./billing.catalog.ts
bun run catalog push ./billing.catalog.ts
```

The image runs the same commands as `quotum catalog status|diff|push`; mount the catalog file into
the container to diff or push it. `status` needs only the base URL and a project key; `diff` and
`push` also need the operator key. The file exports its intent as `catalog` (or the default export)
and may export `expectedRevision`: a revision number to publish only over that revision, or `null`
to publish only while no catalog is published. Without the export, `diff` and `push` expect the
current revision. `diff` compares normalized canonical intents, so optional defaults do not make
an unchanged file a new revision. `push` publishes nothing for an unchanged file: it prints
`{ "changed": false, "published": false }` with the current revision and exits 0, so a deploy that
pushes on every run adds a revision only when the catalog changed. `push --force` publishes it
anyway, as a new revision that writes every top-up option again.

`bun run catalog format <file>` (`quotum catalog format` in the image) prints a `.ts`, `.js` or
`.json` catalog file in the canonical spelling, with every default spelled out, and `--write`
rewrites the file instead. It calls no API and needs no settings: it checks the file the way preview
does before reading the database (the request schema, the authoring rules and provider
compatibility), so a file it accepts can still be refused for what is published, such as a missing
store product. Keys are written in a fixed order, so formatting a formatted file changes nothing. A
TypeScript or JavaScript file is written as a module that exports `catalog` and keeps the file's
`expectedRevision`, `null` included; comments and code in the original module are not kept. A JSON
file stays the bare intent. Advice, such as a Stripe price left to Stripe in `providerPriced`, is
printed on stderr. Files must already use canonical syntax; the formatter rejects older spellings.

### Without a project key: `--instance`

An active environment can be configured before its first API key is issued. Add `--instance <key>`
to run these commands directly against the database, without a project key, as the other operator
commands do:

```sh
quotum catalog status --instance app
quotum catalog bindings adopt binding.json --instance app --actor you@example.com
quotum catalog diff ./billing.catalog.ts --instance app --actor you@example.com
quotum catalog push ./billing.catalog.ts --instance app --actor you@example.com
```

It reads the settings `quotum connections` does (`POSTGRES_URI`, the `QUOTUM_SECRETS_KEY_*` key and
`QUOTUM_AUTH_SECRET`) and ignores `BILLING_BASE_URL` and the keys. The commands are the same and so
are their files, output and exit codes: `diff` and `push` preview and publish through the repository
calls the merchant application makes, with the same validation, `expectedRevision` check and
unchanged-catalog rule, and `bindings list` and `adopt` take the same JSON. Errors keep their codes.
`--instance` works on active and inactive environments of an active organization, sandbox included.

- `diff` stores a preview, so `diff`, `push` and `bindings adopt` are changes: they take `--actor`
  (or `QUOTUM_ACTOR`), which the catalog revision and the adoption receipt record as
  `operator:<name>`. `status` and `bindings list` are reads and name no one.
- An organization whose members manage it needs `--member-override-reason <why>` for those changes
  while the merchant platform runs; reads need none.
- A Stripe-bound plan publishes only once its product is adopted, so adopt first. Adoption reads the
  instance's Stripe connection, so [commit it](providers.md#headless-connection-setup) first; a
  connection made through the console's Stripe OAuth cannot be read here and answers
  `CONNECTION_UNAVAILABLE`. Apple and Google store products are
  [registered](#register-an-app-store-or-google-play-product) the same way and need no connection.
  `quotum catalog provision` imports Stripe web mappings only, for non-production instances without
  a published catalog.
- There is no operator key, rate limit or step-up: the operator holds the database already.

Then `quotum environments readiness` and `activate` finish the job.

## Catalog migrations

An applied catalog migration settles once when the subscription is synchronized. Later updates,
including an explicit downgrade or a provider-side return to an earlier plan, cannot replay that
historical migration. Stripe subscription-item IDs can remain unchanged across plan versions;
Quotum transfers their live association to the target price component and retains the inactive
source component rows and existing license-pool references. Returning to an earlier version reuses
its component rows.

## Adopt existing Stripe products from a headless deployment

Use `quotum catalog bindings list` to inspect Stripe mappings, and
`quotum catalog bindings adopt binding.json` to validate and adopt an existing product and price.
Both need `BILLING_BASE_URL`, project authentication and `BILLING_OPERATOR_API_KEY`; adoption
uses `BILLING_ACTOR` (default `catalog-cli`). The instance must have an active Stripe connection.
An environment that has no project key yet takes `--instance <key>` instead, which needs neither
(see [Catalog as code](#without-a-project-key---instance)).

```json
{
  "productKey": "premium-monthly",
  "name": "Premium monthly",
  "kind": "subscription",
  "entitlementKey": "premium",
  "credits": 100,
  "externalProductId": "prod_example",
  "externalPriceId": "price_example"
}
```

`kind` is `subscription`, `topup` or `gift`; credits are nonnegative integers for subscriptions and
positive integers for top-ups. A gift takes neither `credits` (it carries none; `0` is accepted) nor
an `entitlementKey`, because its product grants the buyer nothing: it is stored as a consumable
with no credits, and its entitlement key is its product key. The price must be active,
fixed per-unit, in the instance's environment, and belong to the named active product. Subscriptions
use licensed recurring prices; top-ups and gifts use one-time prices, and a top-up or gift price is
not zero. Metered, tiered, transformed and custom
amount prices are refused. Amount, currency and cadence are read from Stripe.

Adoption works before or after the first catalog publish. It is additive: an exact repeat returns
the same IDs; an existing mapping or product identity cannot be rewritten, retired or reactivated.
Use a new product key for a different mapping, then preview/publish the catalog intent that selects
it. Existing subscribers retain their pinned versions. No Stripe objects are created.

The API equivalents are `GET /v1/admin/catalog/bindings` and
`POST /v1/admin/catalog/bindings/adopt`; POST takes the JSON above, `X-Billing-Actor` and an
`Idempotency-Key`. Its response is `{ "success": true, "data": { "productId": "<uuid>",
"storeProductId": "<uuid>", "productKey": "premium-monthly", "provider": "stripe", "channel": "web",
"externalProductId": "prod_example", "externalPriceId": "price_example", "active": true } }`. Receipts retain actor and request identity.
The CLI derives its request key from the canonical input; retrying the same file is safe.

A refused adoption answers `STRIPE_BINDING_INVALID` or `CONNECTION_UNAVAILABLE`.
`STRIPE_BINDING_INVALID` with `409` carries `details.check: "binding"` and a `details.reason`: `idempotency_key_reused` (the key was recorded
for different input), `deleted_product`, `product_price_or_environment_mismatch` (an inactive
price or product, a live-mode mismatch with the instance, or a price of another product),
`unsupported_price_shape`, `product_identity_conflict` (the product key exists with other
properties) or `binding_identity_conflict` (the price or the product key already has a different mapping). The
same code with `422` and `details.reason: "provider_lookup_failed"` means Stripe could not return
the product or price; `details.httpStatus` carries Stripe's status when it sent one.
`CONNECTION_UNAVAILABLE` with `503` means the instance has no Stripe connection to read with.

### Register an App Store or Google Play product

`bindings adopt` also registers a product sold through the App Store or Google Play. Neither
store offers Quotum a product lookup, so nothing is read from the store and no connection is
needed: you declare the product, and the first publish and the first real purchase confirm it.
That also makes it work before connections exist, and with `--instance` on an environment that has
no project key. Add `provider` to the file:

```json
{
  "provider": "apple",
  "productKey": "premium-monthly-ios",
  "name": "Premium monthly on iOS",
  "kind": "subscription",
  "entitlementKey": "premium",
  "credits": 100,
  "externalProductId": "com.acme.premium.monthly",
  "billingPeriod": "month"
}
```

- `provider` is `apple` or `google`; the channel follows it (`ios`, `android`). A file without
  `provider` is a Stripe adoption, as before.
- `externalProductId` is the App Store product identifier, or the Google Play subscription or
  in-app product id.
- `kind` is `subscription` or `topup`; a gift is sold on the web through Stripe only. A
  subscription needs `billingPeriod` (`day`, `week`, `month`, `quarter`, `semi_annual` or `year`)
  and takes `billingPeriodCount` (default `1`); a top-up is one-time and takes neither. A plan
  bound to the product must bill on the same cadence, or publish answers
  `PROVIDER_BINDING_NOT_READY`.
- A Google subscription can name `externalPriceId`, its base plan id. Omitted, the product matches
  any base plan. Apple products have none.
- `currency` and `priceAmountMinor` go together, and are needed only when a catalog binds a price
  (`providerBindings` on a price). A plan whose provider owns the price needs neither.
- One product key can hold a Stripe, an App Store and a Google Play mapping, which are the
  `providerBindings` a plan lists. Registering a key that already exists needs the same name,
  entitlement key and credits.

The rules are Stripe's: adoption is additive, an exact repeat returns the same IDs, and a mapping is
never rewritten, so a different declared period or product id needs a new product key. The one
exception is a mapping with no price: adopting it again with `currency` and `priceAmountMinor`, and
everything else unchanged, adds the price under a new request key. A price is not changed once set.
[Affiliate summaries](affiliates.md#how-amounts-are-worked-out) use it to estimate store revenue. A
refusal answers `STORE_BINDING_INVALID` with `409` and `details.reason`: `idempotency_key_reused`,
`product_identity_conflict` or `binding_identity_conflict`. The response and `bindings list` carry
`provider` and `channel` for every mapping.

`catalog provision` remains a development bootstrap import. It now refuses production instances
and already-published catalogs explicitly. It is listed in `quotum catalog --help`.

### Entitlement keys versus catalog features

A subscription entitlement key comes from the product's `entitlementKey` (for example `premium`),
not a catalog feature key. Catalog features define boolean/metered capabilities, such as
`exports` or `model_tokens`; a catalog still requires at least one feature. A product can grant
`premium` while its associated plan contains the `exports` feature. Plan-grant entitlement keys
are configured separately. Use the metering API for access decisions, not the projection cache.
