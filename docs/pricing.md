# Dimensional pricing and web price books

- Document kind: Current behavior
- Sources: [rating](../src/billing/dimensions.ts), [catalog checks](../src/catalog/control-plane.ts), [web currencies](../src/db/repository/web-currency.ts) and [the API contract](../contracts/v1/openapi.json).

## Charge for a GPU hour

Declare `dimensions` on a metered feature. This example adds two fields to `gpu_hours`.
Each of up to eight keys has a type and one to 100 allowed values. An integer and a string
containing the same digits are different. An omitted key requires a declared `fallback`.
A fallback never replaces an invalid supplied value.

```json
{
  "dimensions": [
    {"key":"gpu","type":"string","values":["A100","H100"]},
    {"key":"spot","type":"boolean","values":[false,true],"fallback":false}
  ]
}
```

Include both the meter and its consumable credit wallet in the same catalog. A rate card for
this meter can charge the following rates.

```json
{
  "meterFeatureKey": "gpu_hours",
  "walletFeatureKey": "credits",
  "ratePerUnit": "10",
  "rates": [{"key":"h100","when":{"gpu":"H100"},"ratePerUnit":"20"}],
  "multipliers": [{"key":"spot","when":{"spot":true},"factor":"0.3"}]
}
```

Send `{"featureId":"gpu_hours","value":"10","dimensions":{"gpu":"H100","spot":true}}` to
`POST /v1/billing-accounts/acme/usage/check`. The rated quantity is 60 credits. Omitting `spot`
would cost 200 credits. Send the same fields to `usage/consume` or `usage/reservations`
with an `Idempotency-Key`. A replay with changed dimensions conflicts. The `pricing` trace
records the resolved values, matching rule, multipliers and revision. Confirmations use the
reservation's saved selection. Credit corrections reverse the recorded deductions proportionally.

Each rule tests every field in `when`. The rule with the most fields wins, and a tie on
overlapping predicates prevents publication. All matching multipliers compose. Each list has
a limit of 100. Use rate overrides for flat cards and multipliers on flat, graduated or volume
prices. Arithmetic keeps decimal factors exact until the final wallet rounding up to
`creditScale`. A volume hold covers the largest cost at a possible partial confirmation.

## Price a metered overage

Place `multipliers` on the allowed overage's price. Each purchased item shares one allowance
across its dimensions for the period. Consumption and confirmations use it in commit order.
Graduated boundaries and the volume band use combined billable usage. Amounts round half up
once in integer minor units. Grouped lines allocate the rounded total across dimension sets.
For example, with 25 included hours, 25 standard hours followed by 100 spot hours at five
minor units per ten hours cost 15. Correcting the first event down by ten hours covers
another ten spot hours. The new total is 14, so a closed period receives a linked credit of one.
An adjustment may also increase the amount owed. Threshold installments are subtracted before
settling the remainder. A Stripe batch above 100 nonzero groups requires reconciliation.

## Offer an alternate currency

Keep the existing default price and add a `priceBook` to the base price, each priced item and
any eligible top-up. This example offers EUR at 888 minor units.

```json
{
  "priceBook": [{
    "currency":"EUR",
    "unitAmountMinor":888,
    "providerBindings":[{"productKey":"premium_eur","provider":"stripe","channel":"web"}]
  }]
}
```

Use a different adopted product for each currency. Bind published provider prices before
publication. The service does no FX conversion or automatic price creation. Provide tier
amounts in the existing tier order and a matching `thresholdBilling.amountMinor` when the
default price has a threshold. Cover every priced plan component and every existing spend limit
in each offered currency. Stripe uses the matching web price. Sandbox Paddle remains limited to
its supported fixed quantity-one plan. Apple and Google keep their storefront prices.

## Review and activate

1. Call `GET /v1/pricing` to inspect the current project environment. Add `?billingAccountId=acme`
   for one account. The result reports paid history, open obligations, pending selections,
   the lock and whether review is required.
2. With project authentication, operator key and `X-Billing-Actor`, send `{}` to
   `POST /v1/admin/catalog/pricing/preview`. Review affected counts and missing bindings or caps.
3. Send `{"reviewHash":"<reviewHash from preview>"}` to `POST /v1/admin/catalog/pricing/execute`
   with the same actor and an `Idempotency-Key`. Re-preview after a stale review.
4. For a mixed account include `billingAccountId` and `currency` in both bodies. The currency
   must be in paid history and compatible with open obligations. Existing invoices retain
   their original currency. A mixed account cannot start another purchase until reviewed.

Web checkout and commercial intents can now specify `currency`. The first purchase uses the
requested price or the default. A pending payment constrains concurrent requests. A positive
paid web transaction fixes the currency, including after refund. A definitive rejection or
expiration releases the pending selection. Keep ambiguous requests for reconciliation and retry
the original idempotency key. Inspect `billing_pricing_rejections_total` for currency errors.
`CURRENCY_UNAVAILABLE` means no matching published price. `CURRENCY_MISMATCH` and
`CURRENCY_REVIEW_REQUIRED` require resolving the account's obligations or history.

## Try a quote

`POST /v1/pricing/simulate` takes a full authored `catalog`, `featureKey`, decimal `quantity`
and optional `dimensions`. Include `planKey` for an overage against a fresh allowance and
`currency` to select its price. Simulation checks catalog rules without querying the provider
or writing usage. Run `quotum catalog pricing simulate quote.json`, `quotum catalog pricing
preview review.json` or `quotum catalog pricing execute reviewed.json my-operation-key`
using the same request bodies. The CLI reads billing credentials from the catalog command's
usual environment variables.
