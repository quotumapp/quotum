# Promotions

- Document kind: Current behavior

A promotion is an offer with one effect: a `discount` (percent in basis points, or a
fixed amount per currency, lasting `once`, `repeating` for 1-36 months, or `forever`), a
`feature_grant` of consumable feature quantities, or a `plan_grant` of a plan for a number of days
or months (at most 730 days or 24 months). It can target plan or product keys and restrict the channels (`web`, `ios`, `android`)
where a code may be entered. An operator can [change its name, metadata and discount](#changing-a-promotions-terms)
for later redemptions; its effect kind, targets, channels and grant terms are fixed, so changing
those means creating a new promotion.

A `plan_grant` gives the account the plan itself, with no provider, payment method or invoice; see
[plan grant codes](#plan-grant-codes).

A [referral program](referrals.md) gives a promotion as its reward.

Operators manage promotions with project authentication, `X-Billing-Operator-Key`, and
`X-Billing-Actor` on mutations:

- `POST /v1/admin/promotions` creates a promotion and optional codes. It returns `201`, or `200`
  when the same key is replayed with identical terms; different terms return
  `PROMOTION_KEY_CONFLICT`.
- `GET /v1/admin/promotions` and `GET /v1/admin/promotions/:promotionKey` list and read promotions
  with code and redemption counts.
- `POST /v1/admin/promotions/:promotionKey/codes` adds codes all-or-nothing;
  `GET .../codes` lists them; `POST .../codes/:codeId/deactivate` deactivates one.
- `POST /v1/admin/promotions/:promotionKey/codes/generate` [generates a batch of single-use codes](#generate-single-use-codes).
  `GET .../code-batches` lists batch receipts.
- `POST /v1/admin/promotions/:promotionKey/archive` stops new redemptions. A promotion that rewards
  an active referral program answers `PROMOTION_HAS_ACTIVE_REFERRAL_PROGRAM`.
- `POST /v1/admin/promotions/:promotionKey/terms` changes the name, metadata or discount of an active
  promotion for later redemptions; see [changing a promotion's terms](#changing-a-promotions-terms).
- `POST /v1/admin/promotions/:promotionKey/provider-sync` queues every failed provider-side object
  of the promotion (such as a Stripe coupon or promotion code) for another attempt with its attempt
  count reset, and records an audit event; it needs `X-Billing-Actor`.
- `GET /v1/admin/promotions/:promotionKey/redemptions` lists the redemption ledger.

Codes use 3-64 letters, digits, or hyphens and are unique per project instance regardless of
case. Each code can set a start and expiry, a global cap, a per-customer cap (one by default,
`null` for unlimited), a first-purchase-only rule, and a billing-account restriction. A code marked
`hostedCheckoutEnabled` must belong to a web `discount` promotion and cannot carry a per-customer
cap or an account restriction (`PROMOTION_HOSTED_CHECKOUT_UNSUPPORTED`), so a `plan_grant` never
reaches Stripe.

`POST /v1/billing-accounts/:billingAccountId/promotion-codes/validate` lets the trusted backend
check a code before offering it. It needs only project authentication, never creates a customer
or takes a use, treats an omitted `channel` as `web`, and returns `200` with `valid` and a `reason` such as `PROMOTION_CODE_EXPIRED`,
`PROMOTION_CODE_EXHAUSTED`, `PROMOTION_CODE_ALREADY_REDEEMED`, or
`PROMOTION_CODE_NOT_APPLICABLE` for a `target` the promotion does not cover. A `plan_grant` code
that passes those checks also answers for its plan and the account, with the
[refusals redemption gives](#plan-grant-codes). Unknown codes and codes restricted to another
account both report `PROMOTION_CODE_NOT_FOUND` without promotion details.
It is rate limited per project and client IP with the purchase-verification limit
(`BILLING_VERIFY_RATE_LIMIT_PER_WINDOW`), counted separately from verification and shared by every
billing account the backend validates codes for; see [rate limits](deployment.md#rate-limits).

Checkout intents (`checkout_plan`, `checkout_product`) accept one discount entry mode:

- `promotionCode`: the backend applies a code it collected. Preview runs the same checks as
  validation and returns `subtotalMinor`, `discountTotalMinor`, the discounted
  `estimatedTotalMinor`, per-line `subtotalMinor`/`discountMinor`/`totalMinor`, the `promotion`
  terms, and for recurring plans a `nextCycle` whose `discountStatus` is `applies` or `ended`.
  Tiered lines stay `provider_calculated`. Execution reserves one use of the code, passes the
  promotion's Stripe coupon to Checkout, and returns `promotionRedemption`; the completed Checkout
  webhook applies the use, and an expired or failed session releases it. A fully refunded purchase
  marks its redemption `reversed` but keeps the use counted.
- `allowPromotionCodes: true`: Stripe shows its own code field. Only codes marked
  `hostedCheckoutEnabled` exist in Stripe; Quotum records their use from the completed Checkout
  webhook, including uses past a cap that Stripe accepted.

Sending both returns `PROMOTION_CODE_ENTRY_CONFLICT`. A promotion without a Stripe coupon yet is
created during execution; if Stripe rejected it, execution returns `PROMOTION_PROVIDER_NOT_READY`.

`subscription_change` intents accept `promotionCode` for the target plan. Proration stays
`provider_calculated`; `nextCycle` shows the discounted renewal, or `provider_calculated` for a
`once` discount. A subscription with a Quotum discount that can still apply rejects another code
with `PROMOTION_STACKING_NOT_ALLOWED`. Execution reserves the use with the queued change. The worker
adds the coupon to the subscription while keeping its existing discounts, applies the use when the
change applies, and releases it when the change fails for good. Metered overage invoices and
automatic top-ups are billed at list price.

`POST /v1/billing-accounts/:billingAccountId/promotion-redemptions` redeems a code outside a
purchase. It needs project authentication, an `Idempotency-Key`, and a body with `code` and the
`channel` where the customer entered it; `X-Billing-Actor` is optional and defaults to the billing
account. A `feature_grant` code takes one use and returns `kind: "granted"` with one reward
allocation per feature. Rewards expire `expiresAfterSeconds` after redemption (at most 315,619,200
seconds, ten years), are spent like any other allocation, and trigger a coalesced `usage_changed` projection. On web and Android a `discount` code takes no use
and returns `kind: "requires_commercial_action"`; pass it as `promotionCode` to a commercial action.
On iOS, discount codes require a linked Apple promotional offer and the existing subscription;
they return a signed StoreKit action, described below. Direct iOS feature or plan grants remain
unsupported (`PROMOTION_CODE_CHANNEL_NOT_SUPPORTED`). Replaying the key returns the stored
result with `duplicate: true`, and reusing it for a different code or channel returns
`IDEMPOTENCY_CONFLICT`. Redemption shares the validation rate limit.
`GET .../promotion-redemptions` and `GET .../promotion-redemptions/:redemptionId` read one
account's ledger.

### Generate single-use codes

Use one request to create up to 10,000 distinct codes for a promotion. Each code has a global
limit of one redemption. An eligible customer can use different codes. The discount's duration
controls how long it affects a purchase. For example, `duration: "once"` applies the discount
only to the first payment.

For an existing, active promotion, send the project and operator credentials, the actor and a
fresh `Idempotency-Key` for the batch.

```http
POST /v1/admin/promotions/half_price/codes/generate
Content-Type: application/json
Idempotency-Key: launch-batch-001
X-Billing-Actor: launch-operator

{"quantity":1000,"prefix":"VIP-"}
```

To create the promotion in the same transaction, add `createPromotion` to the body. It takes
the fields of `POST /v1/admin/promotions` except `key`, `codes` and `appleOffers`. The path
supplies a new key. See the [50% product discount example](mcp.md#generate-1000-single-use-promotion-codes)
for a complete body. To link Apple offers at creation, create the promotion first and then
generate its codes.

- `quantity` must be an integer from 1 through 10,000. Manually entered codes still have a
  limit of 100 per request.
- An optional `prefix` takes up to 40 ASCII letters, digits or hyphens and must start with
  a letter or digit when nonempty. Quotum uppercases it and appends five groups of four
  random characters separated by hyphens. Include the trailing hyphen in `VIP-` for a separator.
- `startsAt` and `expiresAt` accept timestamps. Omit them to start immediately without expiry.
  An expiry must be in the future and after the start.
- `firstPurchaseOnly` and `hostedCheckoutEnabled` default to false. Hosted entry requires
  a web discount. Allow time for each code to sync to Stripe.

For a single place to enforce the one-use limit, leave hosted entry off and submit
`promotionCode` through your backend. Quotum counts reservations toward the limit. If
you also allow entry in Stripe Checkout, Stripe can accept a discount before Quotum
learns about it. A late payment can also arrive after its reservation was released.
Quotum records completed payments even if they take a code past its limit and reports
`limitViolation: "global"` on the redemption.

A successful request returns HTTP 200. Its `data` contains `batchId`, `promotionKey`, the
quantity and settings, `createdAt` and `createdBy`. The response contains no redeemable values.
Retry with the same actor, key and body to recover the original receipt. Changing the input
under that idempotency key returns `IDEMPOTENCY_CONFLICT`. A new key requests another batch.
If generation fails, the transaction rolls back the entire batch and any inline promotion.

List receipts with `GET /v1/admin/promotions/half_price/code-batches`. Read the codes with
`GET /v1/admin/promotions/half_price/codes?batchId=<batchId>&limit=100`. Both reads accept
`batchId`, `limit` and `cursor`. Follow `pagination.nextCursor` until it is null. A generated
code includes its batch ID. Use the ID to distinguish batches that share a prefix. Protect the
export like any redeemable code list. The console's **Batches** tab downloads the original
codes, including codes that have since been deactivated or redeemed.

### Changing a promotion's terms

`POST /v1/admin/promotions/:promotionKey/terms` takes `name`, `metadata` and `discount`, at least
one of them, and needs the operator key and `X-Billing-Actor`. `discount` replaces the whole
discount, as a percentage or fixed amounts with its duration:

```http
POST /v1/admin/promotions/web-intro/terms
Content-Type: application/json

{"discount":{"type":"percent","percentOffBps":2500,"duration":"repeating","durationMonths":3}}
```

It answers with the promotion. An archived promotion answers `PROMOTION_ARCHIVED`, and a
`discount` on a feature or plan grant promotion answers `PROMOTION_TERMS_INVALID`. Sending the
stored terms again changes nothing and writes no audit event; a change writes a
`promotion_terms_updated` event with each changed field before and after. The change reaches later
redemptions only:

- A redemption keeps the terms it snapshotted, and a subscription keeps the discount Stripe copied
  onto it from the coupon. The promotion's `redemptionCounts` show how many redemptions that is.
  An edit does not move those customers to the new terms.
- Stripe coupon terms cannot change, so a new discount gets a new coupon. Hosted Checkout codes are
  deactivated and re-created on it, and are unavailable in Stripe for the moments between. A code
  entered through `promotionCode` uses the new coupon from the next checkout.
- A preview made before the change carries the old terms hash and fails as stale at execution; ask
  for a new one.
- Stripe shows customers the name a coupon was created with, and a coupon keeps it. A renamed
  promotion shows its new name in Quotum at once and in Stripe from its next coupon, which a
  discount change creates.
- A promotion with a linked Apple offer refuses a discount change
  (`PROMOTION_APPLE_OFFER_LINKED`) because the price is set at Apple. Retire the offer, or create
  a new promotion.
- `POST /v1/admin/promotions` compares its body with the stored terms. After a change, replaying the
  original create body answers `PROMOTION_KEY_CONFLICT`, and a body with the changed terms answers
  `200`.

### Plan grant codes

On web and Android a `plan_grant` code takes one use and returns `kind: "plan_granted"`. From that
moment the account holds the promotion's plan for the promotion's term, as a
[promotional plan grant](grants.md#promotional-plan-grants): the entitlements, allowances and
meter limits of the plan's active published version, which the grant pins. A term in days counts
24-hour days; a term in months ends on the same day of the month, or on that month's last day.
The redemption's `planGrant` names the grant (`id`, `planKey`, `planVersion`, `status`, `startsAt`,
`endsAt`, `endedAt`), and every later read of the redemption reports the grant as it then stands:
`active`, `expired`, `ended` or `superseded`. Other redemptions carry `planGrant: null`.

```http
POST /v1/billing-accounts/customer_123/promotion-redemptions
Idempotency-Key: growth-pass-1
Content-Type: application/json

{"code":"GROWTH3M","channel":"web"}
```

```json
{
  "success": true,
  "data": {
    "kind": "plan_granted",
    "duplicate": false,
    "redemption": {
      "id": "0192f3a2-0001-7a10-8b20-c30d40e50f60",
      "promotionKey": "growth-pass",
      "code": "GROWTH3M",
      "status": "applied",
      "provider": "quotum",
      "source": "api_redeem",
      "planGrant": {
        "id": "5f0c1d86-7f0e-4e0b-9a55-7d2f0c1e9a10",
        "planKey": "growth",
        "planVersion": 4,
        "status": "active",
        "startsAt": "2026-10-12T09:30:00.000Z",
        "endsAt": "2027-01-12T09:30:00.000Z",
        "endedAt": null
      }
    }
  }
}
```

The example leaves out the redemption's other fields. The code's own limits answer first, as for
any code. The plan and the account can then refuse, with `409` in redemption and as the `reason`
of validation:

- `PROMOTION_PLAN_NOT_ELIGIBLE`: the plan has no active, published, public version, or it is an
  add-on, has licensed quantities or entity-scoped allocations, or is the catalog's default plan.
  Creating the promotion checks only that the plan exists.
- `PROMOTION_BASE_PLAN_ACTIVE`: a paid base subscription funds the account's plan.
- `PROMOTION_PLAN_GRANT_ACTIVE`: the account holds a base plan through a running trial or another
  promotional grant. Grants neither stack nor extend each other.

A refusal takes no use and records nothing. An account on the default plan is not refused: the
grant supersedes the default plan, which returns when the grant ends. Redeeming a plan does not use
up the plan's [trial](grants.md#trials), and nothing limits an account to one promotional grant
per plan: the code's per-customer cap, one by default, and the refusal of a second running grant
decide. With an Apple offer (`appleOfferId`), a plan grant code answers
`PROMOTION_CODE_NOT_APPLICABLE`.

### Gift codes

A [gift](catalog.md#gifts) sells plan grant codes: a customer pays once through `checkout_product`
and Quotum mints the codes that purchase yields, each a single-use `plan_grant` code of the gift's
promotion. They redeem exactly as [plan grant codes](#plan-grant-codes) do, with the same
refusals, and the buyer receives no access from the purchase itself.

- **Codes.** A code is 20 symbols in five groups, such as `K7Q2-M9XD-4TRW-P8HB-3NCF`, drawn from
  an alphabet without `0 1 I L O`: about 99 bits, so a code is the secret that protects the grant
  and the redemption rate limit is not what makes it safe. Send a code as it was issued; matching
  ignores case but not the hyphens. A code never collides with an operator's code: it is drawn
  again.
- **Minting.** Codes are minted in the transaction that records the completed purchase, keyed by
  purchase and ordinal, so the second event Stripe sends for one payment, a replayed event and a
  catalog published since add none. Each code expires `codeValidDays` after the purchase and is
  never account-restricted or hosted in Stripe Checkout. A fully discounted purchase mints like any
  other.
- **Refund and dispute.** A full refund or a dispute deactivates the codes of the purchase that
  nobody has redeemed; redemption of one answers `PROMOTION_CODE_INACTIVE`. A redeemed code keeps
  its running grant, and ending it is a deliberate
  `POST /v1/admin/promotion-redemptions/:redemptionId/revoke`. A partial refund changes no code. A
  purchase paid in full by a discount can never be reversed, and a dispute that Stripe later closes
  in the merchant's favor does not restore its codes.
- **Archiving.** Archiving a promotion refuses every redemption, so
  `POST /v1/admin/promotions/:key/archive` answers `409 PROMOTION_HAS_ACTIVE_GIFTS` while a gift of
  the published catalog sells its codes or sold codes are neither redeemed nor expired. Retire the
  gift and let the checkouts already open finish (a Checkout session expires after at most 24
  hours) before archiving.
- **Reading.** `GET /v1/billing-accounts/:billingAccountId/gifts` lists the gifts an account
  bought, newest first, in pages of purchases with `limit` and `cursor`. A full project key
  reads it; a read-only key answers `403 READ_ONLY_CREDENTIAL`, because the codes are bearer
  secrets. Each gift carries its codes:

  ```json
  {
    "success": true,
    "data": [
      {
        "purchaseId": "4b0a2d0c-3c3e-4a39-8d0c-6f6b9c0c7a11",
        "productKey": "gift_12m",
        "purchasedAt": "2026-10-12T12:00:00.000Z",
        "reversedAt": null,
        "reversalReason": null,
        "codes": [
          {
            "code": "K7Q2-M9XD-4TRW-P8HB-3NCF",
            "status": "available",
            "expiresAt": "2027-10-12T12:00:00.000Z",
            "redeemedAt": null
          }
        ]
      }
    ],
    "pagination": { "nextCursor": null }
  }
  ```

  A code is `redeemed` once a redemption applied it, and stays so when the purchase is later
  refunded or the promotion archived; otherwise `deactivated` (withdrawn, or its promotion
  archived), `expired` once `expiresAt` passes, or `available`. The route never names who
  redeemed a code: `redeemedAt` is all the buyer learns. `reversedAt` and `reversalReason` appear
  when a full refund or dispute withdrew the unredeemed codes, which is how an operator finds
  the redeemed ones to review. The SDK reads it as `promotions.accountGifts`.
- **Operators.** A minted code's `createdBy` is the string `"system:gift-purchase"`.
  `GET /v1/admin/promotions/:promotionKey/codes` lists it with the operator's own, names the
  purchase and ordinal in `gift`, and takes `source=gift`, `source=referral` or `source=operator`
  to keep one kind.
  Find codes about to expire unredeemed with `source=gift&active=true` and each `expiresAt`.

### Apple subscription offers

Configure the offer in App Store Connect first. Quotum links it; it does not create or verify its
price, duration, availability or eligibility at Apple. The promotion must be an active discount
allowing `ios`, and the Apple Product ID must identify an active subscription bound to a plan in
the published catalog and covered by the promotion's targets. The active Apple connection binds
the mapping to its bundle ID.

Create a promotion with optional `appleOffers`, or link one afterward:

```http
POST /v1/admin/promotions/spring/apple-offers
Content-Type: application/json

{"objectKind":"apple_promotional_offer","productExternalId":"premium_monthly","offerIdentifier":"spring20"}
```

Use `objectKind: "apple_offer_code"` for native Apple offer codes. `offerIdentifier` is the offer's
identifier from App Store Connect, never a customer's literal redemption code. These routes use
the usual operator identity. `POST .../apple-offers/:offerId/retire` preserves the mapping for
attribution and stops new signatures. It does not disable the offer at Apple. Retired identifiers
cannot be relinked to another promotion.

For a signed promotional offer, validate a Quotum code with `channel: "ios"` to discover the
ready `appleOffers`, then redeem against an already linked subscription:

```http
POST /v1/billing-accounts/customer_123/promotion-redemptions
Idempotency-Key: apple-spring-1
Content-Type: application/json

{"code":"SPRING20","channel":"ios","appleOfferId":"<mapping UUID>","subscriptionId":"<Quotum subscription UUID>"}
```

The response's `data.kind` is `provider_action_required`, `provider` is `apple`, and `appleOffer`
contains `productId`, `offerIdentifier`, `appAccountToken`, `keyId`, `nonce`, `timestamp`, `signature`
and `expiresAt`. `timestamp` is milliseconds since the Unix epoch; the ECDSA signature expires
24 hours later. Pass those values to StoreKit's promotional-offer purchase option and pass the
same `appAccountToken` to the purchase. The app must submit the completed transaction through
`POST /v1/purchases/verify`; a signed response only reserves a code use and never grants access.
The purchased catalog plan supplies entitlements.

A reservation has one redemption per linked offer and original Apple subscription, including
all discounted renewals. To retry an unused reservation, call
`POST /v1/billing-accounts/:billingAccountId/promotion-redemptions/:redemptionId/apple-signatures`
with a new `Idempotency-Key`. It checks the live mapping, code, account and subscription again,
then issues a fresh nonce and 24-hour signature using the same redemption. The same attempt key
replays its exact signature, even after expiry; it never silently refreshes. A different key is
required for a fresh attempt. Released reservations must pass the limits again. Applied or reversed
redemptions cannot be refreshed. Validation and signature issuance share code-entry rate limiting.

Native Apple offer codes are redeemed through Apple's UI. Quotum does not allocate a local code
or sign them. Verified transactions with `offerType` 2 or 3 and a mapped `offerIdentifier` confirm
a reservation or create a provider-observed redemption. Missing `appAccountToken` is accepted on
explicit native-code verification only when `originalTransactionId` is already owned by the same
billing account; a conflicting token remains an error. There is no purchase-claim endpoint.

Purchase verification, notifications and reconciliation use the same observation path. Late
purchases remain recorded after reservation release, code expiry or mapping retirement, with any
applicable limit violation. Repeated notifications and renewals do not consume another use.
Refund/revocation changes the attributed use to `reversed`; refund reversal restores it. Refunds
do not free code capacity. Ledger entries expose the mapping, initial and latest transaction IDs;
a native use has `promotionCodeId: null` and `code: null`.

The bundled SDK exposes `promotions.linkAppleOffer`, `retireAppleOffer`, `redeem` and
`refreshAppleSignature`. Install the API/schema revision first, then deploy a UI whose generated
contract is pinned to that revision. Existing web and Android clients retain their response shapes.

`POST /v1/admin/promotion-redemptions/:redemptionId/revoke` takes back a Quotum grant. It needs the
operator key, `X-Billing-Actor`, an `Idempotency-Key`, and a `reason`. Every unexpired reward
allocation stops counting; what was already consumed stays consumed, and the response reports the
reversed, consumed, and held quantity per allocation. The use stays counted against the code's
limits. Only applied `quotum` redemptions can be revoked (`PROMOTION_REDEMPTION_NOT_REVOCABLE`);
refund Stripe purchases instead. A second revocation with another key returns
`PROMOTION_REDEMPTION_ALREADY_REVERSED`.

Revoking a `plan_grant` redemption ends its grant at once, as ending a trial does: access and the
grant's allowances stop, the account falls back to the default plan when the catalog marks one,
and a stored `usage_changed` projection keyed `plan_grant:<id>:ended` is delivered with the
grant's `ended` [fact](providers.md#projections). The response's
`reversedAllocations` is empty and `redemption.planGrant.status` is `ended`. A grant that already
expired or gave way to a paid subscription stays as it is; the redemption still becomes `reversed`.
