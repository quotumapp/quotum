# Customer management

- Document kind: Current behavior

Use a project credential on a trusted backend. The project and environment come from that
credential. A read-only credential can list customers and read profiles and entities. Console
edits require `operations.write` and production step-up. Billing account IDs and entity external
IDs are permanent within their respective scopes.

## Directory

`GET /v1/admin/customers?q=acme&sort=newest&limit=25` returns `data.items` and a nullable
`data.nextCursor`. Send the cursor with the same filters and sort to continue. The server
orders by creation time and customer UUID, including when several accounts were imported
together. Pages contain 1–100 items at most, default 25. Use `oldest` for ascending order.

- `q` matches a literal prefix of name, email, billing account ID, customer UUID or linked
  provider customer ID. Keep using `GET /v1/admin/customers/search` for transaction or order lookups.
- Filter by `planKey`, subscription `status` and `provider`. Combined subscription filters match
  the same subscription. A plan alone also matches an active plan grant. A provider alone can
  match a linked customer. `plans` lists current access and `providers` includes previous subscriptions.
- `from` is inclusive and `to` exclusive. Supply an ISO 8601 timestamp with an offset.

## Profile

`PUT /v1/billing-accounts/acme-42` accepts an optional JSON object. Empty requests keep the
original create-or-get behavior. A repeated create with different supplied values conflicts.

```json
{"name":"Acme","email":"accounts@example.com","metadata":{"tier":"growth"}}
```

Read `GET /v1/billing-accounts/acme-42/profile` for the current `version`, then send
`PATCH /v1/billing-accounts/acme-42` with the fields to change.

```json
{"version":1,"name":"Acme Europe","metadata":{"region":"EU"},"removeMetadata":["tier"]}
```

Omitted fields stay unchanged. Clear name or email with `null`. Explicitly setting or clearing
the email prevents subsequent provider events from overwriting it. Metadata merges at the top
level. Set `replaceMetadata: true` to start from an empty object. Removals apply last and the
result may occupy up to 16 KiB. Reload after `409 CUSTOMER_VERSION_CONFLICT` and review the
current values before resubmitting. Erasure clears the profile and preferences, removes the
change log and excludes the customer from the directory.

## Stripe billing contact and defaults

An account edit leaves Stripe untouched. For projects with [Stripe invoicing](invoicing.md)
enabled, use the operator key with `GET /v1/admin/billing-accounts/acme-42/invoice-preferences`
to read the separate billing address, tax exemption, tax ID types and last four characters.
A missing Stripe link returns a null contact. To copy contact details, check the address and
use the existing `billing_details` invoice action. Preview the change and execute it with
the reviewed token and an idempotency key. Recover uncertain results via provider operations.

Send `PUT` on the same preferences URL with an operator key and `X-Billing-Actor` to replace the
defaults. This uses the profile version. Send an empty `preferences` object to clear both defaults.

```json
{"version":2,"preferences":{"netTermsDays":30,"invoiceTemplateId":"inrtem_123"}}
```

For newly composed invoices, an explicit term wins over an approved contract term, then
the customer default, then the existing service fallback. Only active templates are accepted.
Saving defaults leaves issued invoices, existing drafts, subscription settings and terms
pinned at no-card trial start alone.

## Entity lifecycle

List `GET /v1/billing-accounts/acme-42/entities` or add `?includeArchived=true` to include
archived entities. Create with `POST` and `{"externalId":"team-1","kind":"team"}`. Use
`PATCH /v1/billing-accounts/acme-42/entities/team-1` with its current entity version.

```json
{"action":"update","version":1,"kind":"workspace","metadata":{"region":"EU"}}
```

The same metadata rules apply. Archive with `{"action":"archive","version":2}`. Resolve
active subscriptions, licenses, reservations, available funds, auto top-ups and unfinished
billing work before retrying an `ENTITY_IN_USE` conflict. Archived entities reject new usage,
reservations and funding. Receipts, history and corrections remain available. Restore with
`{"action":"restore","version":3}` before reusing the external ID.

## Remote MCP

Use `list_customers` and `get_customer_profile` with an explicit project and environment.
Email and profile metadata require opt-in. For entities use `get_billing_configuration` with
resource `entities` and the billing account ID. Set `query.includeArchived` to `"true"` for
restoration. Prepare `customers.create`, `customers.update` and `entities.edit` with
`prepare_billing_change`. Each requires a browser decision even when Auto is enabled.
Stripe contact and preference edits are unavailable through MCP. Stdio remains read-only.
