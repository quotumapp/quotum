# Stripe invoicing and accounts receivable

- Document kind: Current behavior

An operator can create invoices, review tax and payment terms, collect or record payment,
and correct open and paid invoices. In the merchant console open **Operations → Invoices**,
or select **View invoices** on the customer's billing tab. Select **New invoice** to start
an account action, including saving billing details. Open an existing invoice by number
to see its lines, payments, credits and operation history.

## Enable one environment

1. Follow the [baseline transition](upgrade-transitions.md#stripe-invoicing-and-receivables)
   before starting a changed build on existing data.
2. Use a sandbox project with a verified Stripe connection. Ensure the key can read and write
   customers, tax IDs, invoices, subscriptions and credit notes, and read payments, payment
   methods, tax rates and invoice rendering templates. Grant refund access if needed.
   Keep the signed Stripe webhook endpoint current with
   [the setup event list](../src/composition/stripe-setup/schema.ts), including invoice
   creation, updates, finalization, payment, failure, voids, uncollectible status and credit notes.
   Include `invoice.sent` and `invoice.payment_action_required` on existing endpoints for
   [manager payments](subscriptions.md#pay-an-outstanding-invoice). A verified event and a fresh
   Stripe read establish delivery or the affected automatic collection attempt. An older open
   record without this evidence stays view-only. A periodic mirror refresh never infers it.
3. Set `BILLING_INVOICE_PROJECTS` on the API and worker processes to the comma-separated
   project **instance UUIDs** for the rollout. Leave it unset to keep new invoice actions off.
   A production instance has a different UUID from its sandbox. Verify the flag through
   `GET /v1/admin/invoices` and test preview and delivery before enabling production.
   Disabling the flag pauses invoice observation and conversion work. It does not cancel
   Stripe subscriptions, recall issued invoices or cancel existing usage jobs.

A merchant needs `billing.read` for history and `operations.write` for preview and execution.
Production execution consumes a step-up grant. Direct admin requests use the project credential
and `X-Billing-Operator-Key`. Supply `X-Billing-Actor` and `Idempotency-Key` for execution.
These actions are outside the public SDK and MCP tool inventory.

## Preview and execute

POST the following body to
`/v1/admin/billing-accounts/{billingAccountId}/invoice-actions/preview`.

```json
{
  "action": {
    "kind": "create",
    "reason": "Implementation services",
    "currency": "usd",
    "issueMethod": "send",
    "netTermsDays": 30,
    "addLines": [{ "description": "Onboarding", "amountMinor": 15000 }]
  }
}
```

Review `data.lines`, `totalMinor`, terms, tax and template. POST the same `action` and
a sibling `previewToken` copied from `data.previewToken` to the path without `/preview`.
The server reads current Stripe state again. Re-preview any changed quote. On a lost response,
retry with the **same** execution key, actor and body. Read the receipt status even on HTTP 200.
The [HTTP contract](../contracts/v1/openapi.json) defines all accepted action bodies.

| Action | Effect |
| --- | --- |
| `billing_details` | Create or update the mapped Stripe customer's invoice email, name, address and optional tax identity. Tax IDs supplied here are additions. |
| `create` | Create an isolated invoice from custom lines or versioned catalog prices. Exclude pending Stripe items. Standalone charges grant no entitlement. |
| `subscribe`, `change` | Start or change a Stripe subscription in invoice collection mode. Specify the external subscription ID for an immediate change. First issuance enables access. An immediate change requires matching cadence and currency. It uses a separate proration invoice and disables a second proration on the subscription update. |
| `start_trial` | With `onEnd: "bill"`, start a local no-card trial and pin the version, Stripe account and terms. Expiry triggers an invoiced subscription. Ending or superseding the trial skips conversion. Ordinary trials retain their existing policy. |
| `update` | Edit draft lines, memo, tax, template or terms. Open invoices allow limited edits, including memo and due date. Method exclusions require an existing explicit payment method list. |
| `finalize`, `send` | Finalize a draft, optionally send it, or send an existing open invoice. Sending needs a billing email. |
| `pay` | Choose `payment.mode` of `charge` for an off-session payment or `external` with a settlement reference to acknowledge funds received elsewhere. |
| `void` | Void an open invoice. |
| `issue_credit_note` | Choose either an amount or line credits. For the paid portion choose `balance`, `refund` or `external` with an external reference. |
| `reissue` | Stage a replacement before voiding an open original or crediting a fully paid original. A paid correction checks the available credit and remaining amount and never initiates another card charge. Part-paid or already credited originals require separate review. |

`issueMethod` can be `draft`, `finalize` or `send`. Standalone creation defaults to draft.
Paid replacements and immediate changes require issuance. Net terms default to 30 days
and accept 1 through 365 days. Published enterprise contracts accept `terms.collection`
with `collectionMethod` of `charge_automatically` or `send_invoice`. Invoice actions read
the effective matching plan version. Publish collection settings with invoicing enabled.
Historical contract metadata alone cannot change collection. Existing Stripe subscriptions keep their own settings
until changed. Use `GET /v1/admin/invoice-templates` for active templates. Manage the design
in Stripe. Preview pins the chosen template ID and version.

Use `customLineItems` to replace all lines or `addLines` and `removeLines` for a delta.
A subscription change preview fixes its proration time for 15 minutes. Request a new
preview after that. Changes inherit the subscription's tax settings and net terms unless
overridden. Standalone, replacement and immediate change invoices exclude inherited customer
discounts so that a separate subscription cannot change the quoted amount.

Use the line IDs in the preview for subscription adjustments. Currency amounts are integers
in minor units. An invoice can inherit tax settings, use `tax.mode` of `automatic` with
configured Stripe Tax and customer location, or specify `{"mode":"rate","rateId":"txr_…"}`.
These options are confined to invoice actions.

## Receivables and recovery

`GET /v1/admin/invoices` filters by `billingAccountId`, Stripe `subscriptionId`, `status`,
`overdue`, inclusive `from` and exclusive `to`. Pass `nextCursor` back as `cursor`.
The summary covers all matching open and uncollectible balances, separately by currency,
with overdue buckets of 1–30, 31–60, 61–90 and 91+ days. A positive overdue subscription
balance blocks new overage. Included usage remains available. Clearing the debt restores
overage under the existing plan rules.

A Stripe postpaid overage price can specify `thresholdBilling.amountMinor`. The recurring
worker rates cumulative usage under the window lock, subtracts prior segments, and invoices
the delta when it reaches the threshold. Period close settles the remainder. Credits and
later adjustments preserve the original period. Stripe usage jobs honor saved collection terms.

Check `GET /v1/billing-accounts/{billingAccountId}/provider-operations/{operationId}`
for a pending receipt. Recovery observes provider state. If the outcome is uncertain,
`requires_review` holds the account's invoice writes. Inspect the operation checkpoints,
the Stripe request log, invoice payment and credit note before further action. A draft may
exist after a partial failure. A paid replacement can leave credit on the customer's balance
if finalization fails. Check the original and replacement together. Never retry an uncertain
charge, refund or credit under a fresh key. If a paid correction was completed in Stripe, request
`POST /v1/admin/billing-accounts/{billingAccountId}/provider-operations/{operationId}/reconcile`.
Quotum verifies the original credit, replacement, and applied balance before releasing
the hold. Missing or conflicting evidence keeps the operation under review.
Review trial conversion exceptions against the
saved plan version and Stripe connection before proceeding.
