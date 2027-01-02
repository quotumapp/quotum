# Upgrade transitions

- Document kind: Current behavior
- Sources: [migrations](../migrations), [migration runner](../src/migrate.ts).

Before 1.0 the baseline migrations evolve in place under the
[schema and upgrade policy](operations.md#schema-and-upgrade-policy), so a populated deployment
moves to a changed baseline by restoring its data into a freshly migrated database. The
[stored job provider identity](#stored-job-provider-identity) section gives that procedure in full;
the later sections name the steps they reuse and add what their own change needs. A release's pull requests name the baselines it changes under
`Upgrade notes`, and the release's notes open with an `Upgrade requires backup and restore` notice
whenever one changed. Releases up to v0.23.0 predate the notice; the sections below cover them. A
later release without it leaves the baselines alone, so its migration job runs against the
existing database; its pull requests can still ask for other steps. From 1.0, schema changes
arrive as incremental migrations and this procedure is no longer part of an upgrade.

## Customer billing access

**Upgrade requires backup and restore.** From v0.54.0, the
`003_metering_and_pricing.sql` baseline adds `buyer_billing_permissions` and
three nullable fields on `payment_setup_sessions` for the initiating buyer,
operation key and reviewed terms. Keep all existing setups, their provider
identities, expiry times and pending reconciliation tasks. Historical setups
have null buyer fields. The new permission history starts empty.
Verify `payment_methods` and `invoice_history` are off. Keep issued invoice
rows, provider payloads, timestamps, credits and refunds intact. Compare
invoice counts by account, status and currency before resuming writes.
The same baseline adds `invoice_payments` and
`buyer_invoice_payment_signals`. Start with payments off and no inferred
signals for historical invoices. Update existing Stripe webhook destinations
for `invoice.sent` and `invoice.payment_action_required` in addition to
`invoice.payment_failed` and `invoice.paid`. Confirm the Stripe invoice
mirror, invoice reads and PaymentIntent reads in sandbox before opting in.
Changing a card and paying an invoice are separate provider actions.

Stop writes and workers. Save and test a backup. Follow steps 1, 2 and 4 of
the [fresh database procedure](#stored-job-provider-identity). Restore by
column name and retain the new migration history. Preserve original OAuth
clients, customers, provider links, receipts, grants and pending operations.
Do not modify applied checksums. Verify account and setup counts, pending
jobs, provider identity and disabled permissions before starting the matching
API and workers. For older sources, also follow each intervening transition.

Rehearse the switch and a restore of the original backup on a separate
database. If validation fails before writes resume, point the previous
builds at the untouched source or that verified restore. After writes or
provider actions resume, reconcile those actions before any rollback. A
database restore cannot undo a card change on Stripe.

## Self-service subscription management

**Upgrade requires backup and restore.** The `003_metering_and_pricing.sql`
baseline adds `self_service_plan_permissions` and `renewal_changes`.
The operation constraint includes renewal and seat controls. Seat receipts
share `plan_changes` and preserve the subscribed version.

The same baseline adds `purchase_permissions`. It extends `plan_checkouts`
with the quoted state, credit pack reference and payment intent. Existing
rows keep their plan version, idempotency keys and receipt IDs. Restore by
column name and leave the new optional fields null on historical checkouts.
From v0.53.0, stop writers and workers and use steps 1, 2 and 4 of the
[fresh database procedure](#stored-job-provider-identity). Retain the new
migration history and replace seeded OAuth clients with the originals.
Preserve provider identities, jobs, price bindings, subscriptions, grants,
seat assignments, existing permission history and outstanding checkout and
plan change receipts. New tables start empty. No subscription backfill is needed.

Rehearse on a separate database. Verify account isolation, subscription dates,
seats, usage and receipts, then start matching API and worker builds. Keep new
permissions disabled until sandbox checks cover cancellation and resumption,
add-on ordering, seat payment authentication and expiry, renewal reductions,
assignment limits, undo, paid and expired pack checkouts, webhook replay
and lost responses. For credit packs, verify that the [Stripe key](providers.md#manual-stripe-restricted-key-recipe)
can read the latest charge on the PaymentIntent. Test full and partial refunds
before fulfillment, a dispute and a refund after fulfillment.

Roll back with the original backup and binaries. Reconcile Stripe activity
since the backup before reopening writes. Restoring a database cannot undo
provider changes.

## Self-service Stripe plan changes

**Upgrade requires backup and restore.** The `003_metering_and_pricing.sql`
baseline adds `plan_change_permissions` and `plan_changes`. For data from v0.52.0,
stop writers and workers and use steps 1, 2 and 4 of the
[fresh database procedure](#stored-job-provider-identity). Keep the new migration
history and replace newly seeded OAuth clients with the originals. Preserve checkout
receipts, provider identities, price bindings, customer sessions, outstanding jobs
and subscriptions. Both new tables start empty. No subscription backfill is needed.

Rehearse on a separate database and verify the original account, seats, invoice
history and default-off permissions. Run matching API and worker builds. Before
enabling changes, qualify payment authentication, failures, expiry, webhook replay,
renewal and undo with Stripe in sandbox. For rollback restore the original backup
and binaries. Reconcile every Stripe action since the backup before reopening writes.
A database restore cannot undo charges or schedule changes.

## Self-service Stripe plan checkout

**Upgrade requires backup and restore.** The `003_metering_and_pricing.sql`
baseline adds `plan_checkout_permissions` and `plan_checkouts`. Quiesce all
writers and workers. Use steps 1, 2 and 4 of the [fresh database procedure](#stored-job-provider-identity)
for v0.51.1 data. Replace the newly seeded OAuth clients before loading the original
ones. Keep the target database's migration history. Skip the historical provider
column changes. Preserve existing provider identities and session data.
Both new tables start empty. Existing subscriptions need no checkout backfill and
every plan version starts disabled.

On an isolated restore verify existing account access, catalog versions, price
bindings, encrypted provider connections and worker queues. Check that a new
checkout is denied before opt-in. Include `customer.subscription.paused` and
`customer.subscription.resumed` in Stripe event delivery before enabling trials.
Test a successful purchase, expiration, interrupted response and review path with
sandbox credentials before enabling a production version.

For rollback disable new purchases and drain all outstanding checkouts, review
holds and reconciliation tasks first. Archive the receipts and permission history.
Reconcile Stripe writes and any other changes made since backup before restoring
the previous release. An older worker cannot process the new tasks. Do not replay
an old snapshot over successful provider payments.

## Customer plan visibility

Upgrading a populated v0.50.1 deployment for customer plan previews requires a backup and
fresh restore. The `003_metering_and_pricing.sql` baseline adds
`customer_sessions.include_private_plans` with a default of false and a constraint
restricting private plan access to account sessions.

Follow steps 1–4 of [Customer sessions](#customer-sessions) below. Exclude the table data
for **both** session tables on upgrade and rollback. Discard old application grants and
require fresh sign-in. On the isolated copy, also verify that a default session sees
public plans only, that an explicitly authorized account session retains private plan
access across rotation and that revocation ends access. No usage replay or new service
setting is required.

## Customer sessions

The customer session change updates `003_metering_and_pricing.sql`. A populated v0.49.0
deployment requires a backup and fresh restore. The new tables start empty. There is no
account conversion, usage replay or new environment setting.

1. Stop writers and workers. Keep the original database and backup intact. Follow steps
   1–3 of [tracking completed usage](#tracking-completed-usage) for the new baseline,
   including historical partitions, receipt checks and idempotency checks.
2. If the source already has sessions, exclude the `TABLE DATA` entries for
   `customer_sessions` and `customer_session_rotations` from the restore list before
   loading data. Restoring an older set of token digests could reactivate revoked access.
   Discard application-side grants and have customers sign in again.
3. Verify both tables are empty. On an isolated copy, create a session on a restored
   account, rotate it, revoke it and confirm the new token is refused. Verify existing
   usage and invoices before admitting traffic.
4. To roll back before writes resume, restore the untouched backup into the previous
   baseline and restart the matching binaries. If writes have resumed, stop traffic and
   reconcile those writes before switching back. Never load session data into v0.49.0.

## Tracking completed usage

From v0.49.0 the operation and quantity checks on `usage_events` change in
`003_metering_and_pricing.sql`. A populated v0.48.0 database needs a backup and fresh restore.
No row conversion, new settings or historical usage replay is required.

1. Stop all writers and workers. Follow steps 1 and 2 of the
   [fresh baseline restore](#stored-job-provider-identity) to take a backup and migrate an
   empty database. Keep the original database and backup intact.
2. Generate the restore list in step 4. Before loading data, compare the dump's
   `usage_events_YYYY_MM` entries with the new database's partitions. Follow the
   [calendar-month guidance](#upgrading-a-populated-deployment-to-v0220) to create missing
   partitions for historical data. Omit only entries verified empty. Run the restore command
   in step 4 using the checked list.
3. Keep the service stopped. Compare table counts as in step 6, including accounts,
   subscriptions, plan versions, price components, usage events, windows and idempotency
   claims. Compare receipt snapshots and run `quotum migrate status`. On an isolated copy,
   recover a known consumption result with its original key and verify one new tracking
   operation and its replay.
4. Upgrade readers before enabling tracking. Account and project history, including merchant
   reads, can return `operation: "track"`. Receipt and recovery responses also gain this
   operation. A strict v0.48.0 client can reject a whole page containing one tracked event.
   Update generated clients and exhaustive operation switches and check a mixed history page
   on the isolated copy.
5. Only after these checks pass, start the matching API and workers and confirm `/ready`
   before admitting traffic.

To roll back, stop writes and restore the old backup with the old binaries. Reconcile
every write and provider effect since backup before reopening. The old baseline cannot
accept events with `operation = 'track'`.

## Subscription schedules

From v0.46.0, `migrations/003_metering_and_pricing.sql` changes the commercial intent check
and adds `subscription_schedule_steps`. Stop writers and workers, take a backup and use
steps 1, 2, 4 and 6 of the [fresh baseline restore](#stored-job-provider-identity).
Compare subscriptions, customer links, plan versions, price bindings and invoice data.
The new table starts empty. Re-run the migration status check and start matching workers
before exposing the console. No new environment variables are required. Give the Stripe
connection permission to read prices and manage subscription schedules, and enable schedule
events for faster status refreshes. To roll back, restore the old backup and binaries
and reconcile all Stripe writes since the backup. Schedules already on Stripe continue
even while Quotum is stopped. See [schedule recovery](subscriptions.md#subscription-schedules-and-composite-changes).

## Dimensional pricing and web price books

From v0.45.0 both `002_billing_core.sql` and `003_metering_and_pricing.sql` change. Pause writers
and workers, back up the database and follow the [fresh baseline restore](#stored-job-provider-identity).
Preserve product and price IDs, subscriptions, usage windows and historical invoices. Compare
the restored rows and verify that `pricing_reviews` and `usage_price_entries` start empty.
Old prices have no alternate price book or rating policy. Web selection starts disabled.
Reconcile outstanding checkouts and review [pricing activation](pricing.md#review-and-activate)
separately in each environment before offering new currencies. No new environment variables
are required. To roll back restore the old image and backup, then reconcile later writes.

## Customer management

Upgrading from v0.44.0 changes `002_billing_core.sql` and `003_metering_and_pricing.sql`.
Pause writers and workers, back up the old database and use the [fresh baseline restore](#stored-job-provider-identity)
before starting the new version. Disposable databases can be recreated. Preserve customer
and entity IDs, email, metadata and existing invoice snapshots. Compare the restored rows
and check that profile and entity versions start at 1, existing emails remain provider-managed,
invoice preferences are empty, entities have no archive time and `customer_changes` is empty.
Verify [profile reads and directory paging](customer-management.md) before resuming traffic.
There are no new environment variables. To roll back, restore the old backup and old image.
Writes made after the backup must be reconciled separately.

## Stripe invoicing and receivables

Back up and restore populated deployments using the [baseline procedure](#stored-job-provider-identity).
Recreate disposable databases. Baselines `002_billing_core.sql` and `003_metering_and_pricing.sql`
add provider operation checkpoints, invoice receivable details, optional price thresholds,
usage segments and invoice terms, and trial conversion state. Preserve the original usage
period identifiers. Restored periods must be segment zero with no additional threshold claims.
Previous trials have no conversion instruction. Historical closed invoices retain their prior
snapshots. Open documents refresh through the recurring worker after opt-in.

Before enabling [Stripe invoicing](invoicing.md), drain existing writers and compare customer,
invoice, operation, grant, period and adjustment counts with the backup. Verify the updated
Stripe webhook subscription in sandbox and confirm that existing receipt replays do not write
to the provider. Keep the rollout list empty until these checks pass.

## Generated promotion codes

`migrations/003_metering_and_pricing.sql` adds `promotion_code_batches` and a nullable
`promotion_codes.batch_id`. Populated deployments require a backup and restore into a
freshly migrated database. Follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity). Recreate disposable databases.

When restoring from the preceding baseline, leave the batch table empty and preserve
existing codes, limits, usage and redemption records. Existing rows take a null batch ID.
Verify the original code counts and that there are no generated batches before reopening
traffic. Apply any earlier transitions that also affect your starting version.

## Organization session timeouts

`migrations/001_platform.sql` adds `platform_organizations.session_idle_timeout_minutes`.
`migrations/004_merchant.sql` adds the principal's idle cutoff and pending timeout, the policy
view and triggers. The pending timeout holds the previous limit until the transaction commits.
Populated databases require a backup and restore. Disposable databases can be recreated.

Follow steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity)
when upgrading from the 30-minute policy. Keep public traffic blocked through the readiness
check. Restored organizations default to 1440 minutes. Keep the stored absolute deadlines.
A live session still ends within its original 12 hours. New sign-ins get the seven-day maximum.

Immediately before reopening traffic, run and commit the following statement on the restored
database. It preserves the 30-minute cutoff through the returned activation deadline. A session
that would expire in the next minute may need to sign in again.

```sql
WITH cutover AS (
  SELECT statement_timestamp() + interval '1 minute' AS activate_by
), preserved AS (
  UPDATE platform_principals
  SET session_idle_expired_through = greatest(
    session_idle_expired_through, cutover.activate_by - interval '30 minutes'
  )
  FROM cutover
  RETURNING id
)
SELECT activate_by, (SELECT count(*) FROM preserved) AS principals FROM cutover;
```

Reopen traffic by `activate_by`. If the deadline passes, keep traffic blocked and rerun the
statement with enough time for the update and the traffic switch. A longer allowance signs out
more idle sessions. Deploy the matching console after the API. Check the [session limits](operations.md#merchant-session-timeout)
on an existing organization and a fresh sign-in. Rollback requires the old backup and matching
binary and keys. Reconcile any writes since the backup before restoring traffic.

## Role-based remote MCP access

For per-action settings, the same fresh-baseline restore below adds
`platform_mcp_authorizations.auto_settings` (empty array), `platform_mcp_changes.auto_revision`
(null) and `pickup_required` (false). Retain saved permissions and direct sandbox consent if
present. Existing grants and pending proposals gain no Auto rights. The scoped client update
below accepts either original built-in scope set. Custom clients need explicit configuration.
Keep `QUOTUM_MCP_AUTO_EXECUTION_ENABLED=false` until the matching console is available.
Then reconnect with explicit `quotum.auto` consent to use [approval settings](mcp.md#approval-settings).

`migrations/004_merchant.sql` adds nullable `platform_mcp_authorizations.permissions` and
non-null `sandbox_execution` (default `false`), adds `direct_eligible` (default `false`) to
`platform_mcp_changes` and makes its `project_instance_id` and `step_up_action` nullable for
organization-only targets. It also gives the vendor-seeded `quotum-claude-code` and
`quotum-cursor` clients the optional scopes `quotum.billing.write`, `quotum.management`,
`quotum.sandbox.execute` and `quotum.auto`. Restored grants that predate permission selection take `permissions = NULL` and
`sandbox_execution = false`. Grants without saved permissions stay read-only on every access
path, including broad access tokens and refreshed tokens. Write and management actions require a
new explicit consent and the live role. `QUOTUM_MCP_WRITES_ENABLED` and
`QUOTUM_MCP_SANDBOX_EXECUTION_ENABLED` default off, and the sandbox flag requires writes.

Finish or reconcile every `applying` and `needs_review` MCP change before stopping the old
service. Follow steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity)
with `QUOTUM_MCP_ENABLED=false` until the matching API and console are deployed. Before a
data-only restore, delete the freshly seeded OAuth clients when the dump contains the built-in
rows, as step 2 describes. The restore then brings back the old client rows with their old scopes.
A dump without built-in clients keeps the freshly seeded rows. Custom OAuth clients keep their
restored scopes. Restored changes keep their project-instance target and scope. New columns take
their defaults.

When the source pre-dates organization-scoped grants, first run
[Organization-scoped remote MCP](#organization-scoped-remote-mcp): add its temporary
`project_instance_id` column before the restore and run its revocation transaction after the
restore. Then run the transaction below on the same restored database before starting the new
service. Its revoked grants stay revoked. A source that already has organization-scoped grants
does not apply that earlier transition.

After restoring and before starting the API or workers, run this transaction. The client update
matches only rows with the exact prior vendor seed identity. That includes the known client id,
name and redirect URI, no client secret, `token_endpoint_auth_method = 'none'`, the
authorization-code and refresh grants, the code response type, required PKCE, consent enabled,
active status, no owning user, no reference id, no metadata and the previous three-scope or five-scope seed.
It restores the initial optional scopes on those two vendor-seeded public clients only. A
narrowed, disabled, restricted, custom-scoped or reconfigured built-in stays unchanged. The
transaction leaves custom clients, stored grant selections, existing tokens, rotation replay
state, proposal admissions and daily counters alone. It recalculates
retained proposal storage through the existing trigger for every change row, including completed
receipts, without changing request hashes, previews or results. It refuses when a legacy grant
still has an `applying` or `needs_review` change. Otherwise it cancels legacy pending changes and
keeps their request hashes, results, storage charges, review history and audit rows. Fresh grants
with saved permissions and their changes stay in place apart from recomputing the same storage
bytes. The transaction can be rerun.

```sql
BEGIN;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM platform_mcp_changes c
    JOIN platform_mcp_authorizations a ON a.id = c.authorization_id
    WHERE a.permissions IS NULL
      AND c.status IN ('applying', 'needs_review')
  ) THEN
    RAISE EXCEPTION 'Reconcile applying or needs_review MCP changes on legacy grants before upgrading';
  END IF;
END
$$;
UPDATE platform_auth_oauth_clients
SET scopes = ARRAY[
  'quotum.read', 'quotum.billing.write', 'offline_access',
  'quotum.management', 'quotum.sandbox.execute', 'quotum.auto'
], updated_at = now()
WHERE (
  (client_id = 'quotum-claude-code' AND name = 'Claude Code'
    AND redirect_uris = ARRAY['http://localhost:8788/callback'])
  OR
  (client_id = 'quotum-cursor' AND name = 'Cursor'
    AND redirect_uris = ARRAY['http://localhost:8787/callback'])
)
  AND client_secret IS NULL
  AND token_endpoint_auth_method = 'none'
  AND require_p_k_c_e = true
  AND grant_types = ARRAY['authorization_code', 'refresh_token']
  AND response_types = ARRAY['code']
  AND skip_consent IS NOT TRUE
  AND disabled IS NOT TRUE
  AND user_id IS NULL
  AND reference_id IS NULL
  AND metadata IS NULL
  AND scopes @> ARRAY['quotum.read', 'quotum.billing.write', 'offline_access']
  AND ((scopes <@ ARRAY['quotum.read', 'quotum.billing.write', 'offline_access']
        AND cardinality(scopes) = 3)
       OR scopes = ARRAY['quotum.read', 'quotum.billing.write', 'offline_access',
                         'quotum.management', 'quotum.sandbox.execute']);
UPDATE platform_mcp_changes c
SET status = 'cancelled'
FROM platform_mcp_authorizations a
WHERE a.id = c.authorization_id
  AND a.permissions IS NULL
  AND c.status = 'pending';
UPDATE platform_mcp_changes
SET direct_eligible = direct_eligible;
COMMIT;
```

After the transaction, confirm that no `applying` or `needs_review` legacy change remains and
that seeded clients have the initial scopes. Nondefault built-in rows stay as restored. Inspect
any built-in row that did not receive the initial optional scopes and decide separately whether
to grant them with a reviewed change. The transaction does not widen those rows or alter their
consent, approval or replay state. Deploy the upgraded API and matching console with
`QUOTUM_MCP_ENABLED=false` and writes disabled first. Enable `QUOTUM_MCP_ENABLED` and
`QUOTUM_MCP_WRITES_ENABLED` only after the explicit permission consent and review screens are
deployed. Leave `QUOTUM_MCP_SANDBOX_EXECUTION_ENABLED` unset or `false` until that direct sandbox
path is reviewed and enabled. Reconnect clients that need writes. Grants without saved permission selections and their
refresh tokens stay read-only. Rollback restores the pre-upgrade backup with the
old binaries and loses writes made since. The old image cannot read the new baseline. Never edit
migration checksums or history. Disposable development and test databases are recreated from the
target baseline.

## Usage invoice recovery and authenticator enrolment

Upgrading from v0.41.0 changes two baseline checksums. Existing databases require a backup
and restore. A disposable development database can be recreated.

1. Before the cutover, update trusted gateways to strip both billing headers supplied by clients
   and set their own `X-Billing-Project-Key` and `X-Billing-Credential-Access` (`full` or
   `read_only`). Block direct access to the API in gateway mode. Send `X-Billing-Actor` on
   store replay, subscription reconciliation, projection retries and all three recurring retries.
   Use exact correction quantities without surrounding whitespace and the documented Stripe
   portal fields. Check catalogs for a rate-card meter that also has a usage window before
   publishing again.
2. Stop API writers, polling workers and operator commands. Record any processing or failed
   invoice periods and adjustments, including their provider, customer, job and invoice IDs.
   Take a restorable backup and retain the matching image and encryption keys. Follow steps
   1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity). Restore data
   into a separate database freshly migrated with the target image, using explicit column
   names. Preserve job statuses, attempt counts, errors, original timestamps, provider
   identities, invoice IDs, top-up budgets and cooldowns. Leave the new nullable fields empty.
   Never overwrite the migration ledger to bypass the checksum check.
3. `migrations/003_metering_and_pricing.sql` adds `invoice_attempted_at` on
   `usage_invoice_periods` and `usage_invoice_adjustments`, and `cooldown_job_id` on
   `auto_topup_states`. A previously attempted job with no timestamp uses the earlier of
   creation and last update as a conservative bound. Review unresolved jobs against Stripe
   before resuming collection. An expired operator retry without an invoice ID returns
   `409 PERSISTENCE_CONFLICT`. Follow [recurring billing retries](operations.md#recurring-billing-retries).
   A restored cooldown with no owner delays new charges until its deadline.
4. `migrations/004_merchant.sql` adds `pending_secret_expires_at` and `pending_session_id`
   on `platform_auth_two_factors`. Existing authenticators and recovery codes keep working.
   Anyone with a setup in progress must start it again in the same session used to confirm it.
5. Verify restored counts and totals, migration status and `/ready` before routing traffic.
   Watch the first billing polls for parked jobs. To roll back, stop the new processes and
   restore the old backup with its matching binary and keys. Reconcile all writes and provider
   activity since that backup before allowing the old workers to collect payments.

## Referral programs

The metering baseline adds `referral_programs`, `referral_codes`, `referrals` and
`referral_rewards` with their indexes. They start empty and no existing table changes, so a dump
from the previous release restores as it is: follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity). An older image cannot read the new
baseline, so a rollback restores the pre-upgrade backup, which loses the programs and referrals
recorded since. Endpoints that subscribe to every event type start receiving
`referral.reward_issued` once a program exists.

## Affiliate keys

The billing baseline adds the nullable `customers.affiliate_key` and
`customers.affiliate_key_set_at`, `customers_affiliate_key_check`, which requires both or neither,
and `idx_billing_customers_affiliate_key`. Nothing is backfilled, so a dump from the previous
release restores as it is: follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity). An older image cannot read the new
baseline, so a rollback restores the pre-upgrade backup, which loses the keys recorded since.

## Invitation inbox

The merchant baseline widens the `platform_invitations.status` check with `declined`, which an
invitee's [decline from the console](operations.md#answer-an-invitation-from-the-console) writes,
and adds `platform_invitations_email_idx` on `(email, created_at DESC) WHERE status = 'valid'`,
which serves the inbox lookup by address; the existing live index leads with the organization. No
table changes and nothing is backfilled, so a dump from the previous release restores as it is:
follow steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity). An
older image cannot read the new baseline, so a rollback restores the pre-upgrade backup, which
loses the invitations declined since. Deploy the matching console, which answers from the inbox and
knows the `declined` status.

## Resumable Stripe setup

`migrations/001_platform.sql` adds `platform_stripe_setups` and `platform_stripe_setup_steps` for
immutable setup manifests, leases, step receipts and the encrypted one-time webhook secret.
There are no changes to existing connection, billing or catalog rows, and no new required
environment variables. This is a baseline change: existing checksums will differ.

For a populated deployment, stop API processes, workers and operator commands, take a restorable
backup with its matching binary and encryption keys, and follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity) into a database freshly migrated
with the target release; its provider-column steps 3 and 5 do not apply. Preserve all existing
tables and rows; the two new tables start empty. Do not edit the migration ledger or reset
populated production data. Verify restored counts, `quotum migrate status` and `/ready` before
routing traffic. Disposable development/test databases can be recreated.

Deploy the matching runtime before using `quotum setup stripe` or the Stripe setup tools of
`quotum mcp operator`: the normal webhook handler records the second signed delivery probe. Existing connections continue
unchanged; the new workflow refuses to replace them. Pending setup secrets use the connection
encryption key ring and are included in `quotum connections rotate-secrets`. Stop old processes
before retiring old encryption keys, as with connection secrets. Preserve setup rows and step
receipts during subsequent backups/restores so uncertain Stripe writes remain resumable.

## Canonical-only catalogs

Catalog requests, files and stored revisions now require the canonical syntax in
[catalog publication](catalog.md#canonical-intent). Plan-level price fields, flat item reset/expiry
and overage fields, top-up `expiresAfterSeconds` and rollover `mode: "months"` are rejected.
Preview no longer returns `deprecations`, and `providerPriced.billingInterval` is non-null.
Deploy the matching merchant console and update SDK callers and catalog files together.

This pre-release transition targets fresh disposable databases. There is no stored-data converter,
runtime compatibility reader or automatic reset. Older noncanonical catalogs are unsupported;
create a fresh development database and republish canonical catalog files before testing the new
runtime. No migration baseline or database schema changes accompany this transition.

## Production active from creation

Sandbox and production now start active. The activation endpoint, CLI subcommand, capability and
step-up action are removed. Deploy the matching console. No migration baseline changes, schema
restore or migration-ledger edits are required for this transition.

Set `QUOTUM_PROJECT_LIMIT` to the positive per-organization project cap (default `5`) before
starting the new API. It counts every logical project once, including suspended projects. Existing
projects above the cap remain available; only additional creation is refused. The retained
`platform_organizations.project_limit` and `production_limit` columns no longer control quotas.
Review any previous per-organization overrides when choosing the deployment setting.

Back up the database and stop all old API processes and workers. Run this single atomic statement
against the existing database, replacing `you@example.com` with the operator's identity. It updates
only pending production instances and records each change in the same transaction. It preserves
organization statuses, suspended/deactivating/deactivated instances, catalogs, connections and
credentials. Repeating it changes nothing and records no additional events.

```sql
WITH activated AS (
  UPDATE projects SET lifecycle_status = 'active', updated_at = now()
  WHERE environment = 'production' AND lifecycle_status = 'inactive'
  RETURNING id, platform_project_id
)
INSERT INTO platform_audit_events (principal_id, organization_id, action, target, metadata)
SELECT NULL, p.organization_id, 'environment.activated', a.id::text,
  jsonb_build_object('operator', 'you@example.com', 'reason', 'production_active_by_default')
FROM activated a JOIN platform_projects p ON p.id = a.platform_project_id;
```

Update bootstrap manifests to match the resulting `active` production status; new manifests
cannot declare production `inactive`. Start the new API and console, then verify both environment
states and issue production credentials on request. No key is automatically issued or replaced by
the transition. Live providers still require verified event delivery for new work; webhook
processing and recovery remain available. Readiness findings are informational. Suspension and
resumption remain the controls for intentional unavailability.

## Organization-scoped remote MCP

`migrations/004_merchant.sql` removes `platform_mcp_authorizations.project_instance_id` and changes
its owner index to `(principal_id, organization_id)`. Proposal rows keep their instance, scope and
receipts. Organization-wide access requires fresh consent: every old connection must reconnect.
Stdio credentials and `/v1` are unchanged. No new environment variables are required.

Finish or reconcile any `applying`/`needs_review` MCP execution before stopping the old service.
Follow steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity), with
`QUOTUM_MCP_ENABLED=false` until the matching API and console are deployed. Before the data-only
restore, temporarily accept the old dump's grant column:

```sql
ALTER TABLE platform_mcp_authorizations ADD COLUMN project_instance_id uuid;
```

After restoring, while traffic and workers are still stopped, run the following transaction. It
retains grant/proposal history, records why live grants ended, cancels unapproved proposals and
invalidates both issued credentials and pending authorization proofs. Previously revoked legacy
grants are cleaned too. Do not run this against a service accepting new authorizations.

```sql
BEGIN;
WITH ended AS (
  UPDATE platform_mcp_authorizations SET revoked_at = now()
  WHERE project_instance_id IS NOT NULL AND revoked_at IS NULL
  RETURNING id, principal_id, organization_id, client_id
)
INSERT INTO platform_audit_events(principal_id, organization_id, action, target, metadata)
SELECT principal_id, organization_id, 'mcp.revoked', id::text,
  jsonb_build_object('clientId', client_id, 'organizationId', organization_id, 'reason', 'scope_changed')
FROM ended;
UPDATE platform_auth_oauth_refresh_tokens
SET revoked = COALESCE(revoked, now()), rotation_replay_response = NULL,
  rotation_replay_expires_at = NULL
WHERE authorization_code_id IN (
  SELECT code_hash FROM platform_mcp_authorizations WHERE project_instance_id IS NOT NULL
);
DELETE FROM platform_auth_oauth_access_tokens WHERE authorization_code_id IN (
  SELECT code_hash FROM platform_mcp_authorizations WHERE project_instance_id IS NOT NULL
);
DELETE FROM platform_auth_verifications WHERE identifier IN (
  SELECT code_hash FROM platform_mcp_authorizations WHERE project_instance_id IS NOT NULL
);
DELETE FROM platform_auth_sessions WHERE id IN (
  SELECT proof_session_id FROM platform_mcp_authorizations WHERE project_instance_id IS NOT NULL
);
UPDATE platform_mcp_changes SET status = 'cancelled'
WHERE status = 'pending' AND authorization_id IN (
  SELECT id FROM platform_mcp_authorizations WHERE project_instance_id IS NOT NULL
);
ALTER TABLE platform_mcp_authorizations DROP COLUMN project_instance_id;
COMMIT;
```

Confirm no legacy grant remains live and all old refresh replay responses are empty. Deploy the
console with the new organization consent and `/mcp?organization=<slug>` settings page before
re-enabling remote MCP. Reconnect and verify `list_projects`, sandbox and production catalog reads,
and any enabled browser approval flow. Old tokens must fail even after reconnecting. Rollback
requires the pre-upgrade backup and old binaries; the old image refuses the new migration ledger.

## Outbound webhooks

The billing core baseline adds `webhook_endpoints`, `domain_events` and `webhook_deliveries` with
their indexes for [outbound webhooks](webhooks.md). The tables start empty and nothing else
changes, so a dump from the previous release restores as it is: follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity). Nothing is recorded until an
operator creates an endpoint. The two optional variables `BILLING_EVENT_DELIVERY_MAX_ATTEMPTS` and
`BILLING_EVENT_RETENTION_DAYS` default to 12 and 30. Endpoint secrets are sealed with the
`QUOTUM_SECRETS_KEY_*` keys the deployment already holds. An older image cannot read the new
baseline, so a rollback restores the pre-upgrade backup, which loses the endpoints created since;
recreate them, and give receivers the new secrets.

## Raw usage retention index

The metering baseline adds `idx_billing_usage_invoice_adjustments_event` on
`usage_invoice_adjustments (usage_event_recorded_at, usage_event_id)`. The foreign key from an
adjustment to its usage event is checked on every [raw usage](operations.md#usage-partitions)
retention delete, and the only index on those columns led with `project_id`, so each check
skip-scanned it once per project. No table changes and nothing is backfilled, so a dump from the
previous release restores as it is: follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity). An older image cannot read the new

## Customer erasure records

The billing core baseline adds what a customer erasure records, and nothing writes it until an
erasure operation exists:

- `customers.erased_at` and the check `customers_erased_check`, which allows it only on a row whose
  `email` is null and `metadata` is `{}`;
- `customer_erasures`, one row per erased account: the durable operation a worker resumes and the
  receipt that outlives the account's identity, with the restrict foreign key
  `customer_erasures_project_customer_fk`;
- `customer_erasure_tombstones`, the keyed digests that keep an erased id from being created again
  until `expires_at`, with the indexes `idx_customer_erasures_claim` and
  `idx_customer_erasure_tombstones_expiry`.

Existing customers keep a null `erased_at` and both tables start empty, so the move needs no manual
SQL: follow steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity).
Configure the [erasure keys](deployment.md#customer-erasure-keys) before the first erasure; a
process without them runs the creation paths unchanged. An older image cannot read the new
baseline, so a rollback restores the pre-upgrade backup.

## Promotional plan grants

The metering baseline widens `plan_grants` so that a redeemed `plan_grant` promotion code can give
its plan:

- `origin` accepts `promotion`;
- a new nullable `promotion_redemption_id` references the redemption that gave the grant, with
  the foreign key `plan_grants_project_promotion_redemption_fk`, the check
  `plan_grants_promotion_check` requiring it exactly on a promotional grant, and the unique index
  `idx_billing_plan_grants_promotion_redemption`.

Existing trial and default-plan rows satisfy the new check, so the move needs no manual SQL: follow
steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity). Afterwards

```sql
SELECT count(*) FROM plan_grants WHERE origin = 'promotion';
```

returns 0. Stored `plan_grant` promotions and their codes keep their terms and become redeemable
with the new image: [validation](promotions.md#plan-grant-codes) answers `valid: true` for a code
the previous version refused, when the plan and the account allow the grant. Archive a promotion
or deactivate its codes before the upgrade if it must stay unused. An older image cannot read the
new baselines, so a rollback restores the pre-upgrade backup and loses the plan grants redeemed
since.

## Open reservation index

The metering baseline adds `idx_billing_reservations_customer_active` on
`reservations (project_id, customer_id, expires_at) WHERE status = 'active'`. Settled reservations
are never deleted, and every usage write first reclaims the account's expired holds and reads the
holds that are still open; without an index that leads with the account and holds only open rows,
both read the account's whole reservation history. No table changes and nothing is backfilled, so
a dump from the previous release restores as it is: follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity). An older image cannot read the new
baseline, so a rollback restores the pre-upgrade backup.

## Subscription reconciliation indexes

The billing core baseline widens `idx_billing_subscriptions_provider_reconciliation_due` to cover
`expired` subscriptions and adds `idx_billing_subscriptions_expiry_due`. The reconciliation claim
reads `expired` subscriptions too, so the old four-status index could never serve it, and the
expiry pass had no index that orders subscriptions by `expires_at`; each poll of either scanned the
whole `subscriptions` table. No table changes and nothing is backfilled, so a dump from the
previous release restores as it is: follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity). An older image cannot read the new
baseline, so a rollback restores the pre-upgrade backup.

## Order id and promotion object indexes

Two baseline indexes could never serve the statement they were built for, because Postgres uses a
partial index only when the query implies its predicate:

- `idx_billing_promotion_provider_objects_due` (metering baseline) now also covers
  `retire_requested`, which the Stripe promotion object claim reads;
- `idx_billing_purchases_raw_payload_order_id` (billing core baseline) is partial on
  `(raw_payload->>'orderId') IS NOT NULL` instead of `raw_payload ? 'orderId'`, and
  `idx_billing_purchases_raw_payload_latest_order_id` is new. Google voided-purchase and RTDN
  events, and the admin purchase list, look purchases up by either order id. The unused
  `idx_billing_subscriptions_raw_state_order_id` is gone.

No table changes and nothing is backfilled, so a dump from the previous release restores as it is:
follow steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity). An
older image cannot read the new baselines, so a rollback restores the pre-upgrade backup.

## Gift codes

The metering baseline adds the tables a one-time gift purchase mints codes into, and links a code
to the purchase that minted it:

- `gift_options` and `provider_gift_bindings` hold a gift's terms and its store-product binding
  for each catalog revision, as `topup_options` and `provider_topup_bindings` do for a top-up;
- `gift_purchases` holds one row per completed gift purchase, with the terms as sold and, once the
  purchase is refunded or disputed, when and why;
- `promotion_codes` gains the nullable `gift_purchase_id` and `gift_ordinal`, the foreign key
  `promotion_codes_project_gift_purchase_fk`, the unique constraint
  `promotion_codes_gift_ordinal_unique` that makes minting idempotent by purchase and ordinal, and
  the checks `promotion_codes_gift_ordinal_check` and `promotion_codes_gift_terms_check`, which
  require a minted code to be single use, unrestricted and never a hosted Stripe code.

Every existing row satisfies the new constraints and the new tables start empty, so the move needs
no manual SQL: follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity). Afterwards

```sql
SELECT count(*) FROM promotion_codes WHERE gift_purchase_id IS NOT NULL;
```

returns 0. An older image cannot read the new baselines, so a rollback restores the pre-upgrade
backup and loses the gift codes minted since.

## Console off by default

`QUOTUM_MERCHANT_ENABLED` is replaced by `QUOTUM_CONSOLE_ENABLED`, and the default flips from on to
off. The flag only controls the merchant console (`/api/*` sign-in, onboarding and teams, merchant
email and remote MCP); organizations, projects and `/v1` exist either way, so a process that leaves
it unset runs [headless](deployment.md#headless-mode). No migration or data move is involved.

- A deployment that serves the console must set `QUOTUM_CONSOLE_ENABLED=true`, next to its existing
  `MERCHANT_*`, `QUOTUM_AUTH_SECRET` and `QUOTUM_EMAIL_*` settings. Without it the upgraded process
  answers `/v1` and runs its workers but serves no `/api/*`, and it logs `Quotum running headless`.
  A deployment that also sets `QUOTUM_MCP_ENABLED=true` refuses to start until the flag is `true`,
  because remote MCP needs merchant sign-in.
- A deployment that sets `QUOTUM_MERCHANT_ENABLED` to any value, including `false`, refuses to
  start with `QUOTUM_MERCHANT_ENABLED has been removed; use QUOTUM_CONSOLE_ENABLED instead`. Rename
  the variable in the environment, the Compose file and any operator shell that runs
  `quotum` commands. A headless deployment can also drop it.
- The guarded test entrypoint `quotum-api/testing/merchant` requires the flag to be `true`.

## Projects beyond onboarding

The platform baseline adds `platform_organizations.project_limit` (positive, default `5`), and the
merchant baseline makes `platform_provisioning_operations.draft_id` nullable so a project added to an
existing organization with [`POST /api/platform/projects`](operations.md#add-a-project) can have an
operation without an onboarding draft. Both additions admit existing rows, so the move needs no
manual SQL: follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity). The data-only restore lists its
columns, so every organization takes the default limit. Afterwards confirm

```sql
SELECT count(*) FROM platform_organizations o
WHERE (SELECT count(*) FROM platform_projects p WHERE p.organization_id = o.id) > o.project_limit;
```

returns 0; an organization above the cap keeps its projects and only refuses another until an
operator raises its limit. An older image cannot read the new baseline, so a rollback restores the
pre-upgrade backup.

## Authenticator-app second factor

The merchant baseline adds `pending_secret`, `last_used_step`, `enrolled_at` and
`backup_codes_remaining` to `platform_auth_two_factors`, `bootstrap_at` to `platform_auth_sessions`
and `failed_attempts` to `platform_step_up_grants`. Nothing is backfilled and no other table
changes, so a dump from the
previous release restores as it is: follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity). Afterwards

```sql
SELECT count(*) FROM platform_auth_two_factors WHERE verified;
```

returns 0: every merchant account already has its placeholder row and none has an authenticator.

- A person's next password sign-in proves their mailbox with one emailed code, then sets up an
  authenticator and is shown their recovery codes before the session starts. From then on the
  authenticator or a recovery code is the only way in; emailed codes are refused. Sessions that are
  already open stay open. [Merchant second factor](deployment.md#merchant-second-factor) describes
  the rules.
- Google sign-in is unchanged, but a Google account sets an authenticator up before its first
  step-up: a step-up challenge is now confirmed with a code from it, inline, instead of by signing
  in again. Step-up grants already issued stay valid until they expire.
- Roll the merchant console out with this release. A console from before it has no setup screen, so
  a person with no authenticator could not finish signing in.
- `@better-auth/utils` is now a direct dependency, at the version the authentication library
  already required; no setting changes.

An older image cannot read the new baseline, so a rollback restores the pre-upgrade backup and loses
the authenticators set up since; those people sign in with an emailed code again.

## Provider customer unlink receipts

The billing core baseline adds the `provider_customer_unlinks` table and its index for the
operator's [Stripe customer unlink](providers.md#unlinking-a-stripe-customer). No existing table
changes and nothing is backfilled, so a dump from the previous release restores as it is: follow
steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity). An older
image cannot read the new baseline, so a rollback restores the pre-upgrade backup, which loses the
unlinks made since along with their receipts.

## Merchant retention indexes

The merchant baseline indexes the columns the
[platform retention sweep](operations.md#merchant-platform-retention) compares with its windows:
`consumed_at` on `platform_auth_links` and `platform_step_up_grants`, `expires_at` on
`platform_step_up_grants` and `platform_mcp_authorizations`, `revoked_at` on
`platform_mcp_authorizations`, and `created_at` on `platform_idempotency` and
`platform_mcp_changes`. A statement that tests two instants joined by `OR` is served only when both
have an index, so the sweep read the whole of five tables on every run. No table changes and
nothing is backfilled, so a dump from the previous release restores as it is: follow steps 1, 2, 4
and 6 of [stored job provider identity](#stored-job-provider-identity). An older image cannot read
the new baseline, so a rollback restores the pre-upgrade backup.

## Promotion terms audit action

The metering baseline widens the `promotion_audit_events.action` check with
`promotion_terms_updated`, which an operator's
[change to a promotion's terms](promotions.md#changing-a-promotions-terms) writes. No table changes
and nothing is backfilled, so a dump from the previous release restores as it is: follow steps 1,
2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity). An older image cannot
read the new baseline, so a rollback restores the pre-upgrade backup, which loses the term changes
made since along with their audit events.

## Subscription payment refund reversal

The billing core baseline adds `billing_invoices.reversed_amount`, the refunds
[refund sync](providers.md#refunds-of-subscription-payments) has recorded against an invoice, in
minor units. Every existing invoice starts at 0 and nothing is backfilled, so a dump from the
previous release restores as it is: follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity). A refund recorded before the upgrade
reversed no credits and keeps them; only refund events that arrive after it take credits back. An
older image cannot read the new baseline, so a rollback restores the pre-upgrade backup.

## Refund requests

The metering baseline adds `refund_requests`, one row per refund a caller asked Quotum to issue
(see [refunding a payment](subscriptions.md#refunding-a-payment)), with its indexes, and widens the
`commercial_action_previews.intent_kind` check with `refund`. The table starts empty and the widened
check admits every stored value, so a dump from the previous release restores as it is: follow
steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity). Nothing writes
a request until a caller executes a `refund`. An older image cannot read the new baseline, so a
rollback restores the pre-upgrade backup, which loses the refund requests made since, although the
refunds themselves stay in Stripe; check them against the Stripe Dashboard.

A restricted key created before this release may lack Write on Charges and Refunds. Validation
still passes and lists `refund_write` among the unverified permissions, and a refund then fails with
`REFUND_REJECTED_BY_PROVIDER`; add the permission to the key before the first refund, as the
[restricted-key recipe](providers.md#manual-stripe-restricted-key-recipe) lists.

## Upgrading a populated deployment to v0.22.0

v0.22.0 adds the common Paddle checkout and changes two baselines relative to v0.21.0:

- `migrations/002_billing_core.sql` adds `paddle_checkout_reservations`, with one open reservation per
  project/billing account and retained closed-owner history.
- `migrations/003_metering_and_pricing.sql` adds
  `commercial_action_previews.provider_context`, a non-null JSON object with default `{}`. It stores
  the private Paddle connection, price and plan snapshot; the public response never includes it.

Keep the matching Drizzle mirror and generated contracts with the runtime. No environment
variables change. Recreate disposable databases. For a populated v0.21.0 database:

1. Stop API traffic and workers; take and verify a backup. Migrate an empty database and restore
   data using the [stored job provider identity](#stored-job-provider-identity) procedure. Skip its
   provider-column relaxation/backfill because v0.21.0 already has those columns. Never edit
   recorded checksums. Restore older previews with the new column's default `{}`; Stripe previews
   remain usable, while invalid unfinished Paddle previews fail stale. Preserve any already-present
   valid Paddle context and completed result when upgrading an earlier follow-up build.
2. Before starting the runtime, inventory **every** retained Paddle `checkout.hosted` operation
   whose status is not `failed`, grouped by project/billing account. Reconstruct reservation history
   for every such operation, including already fulfilled/canceled checkouts. Copy project, account,
   provider-account identity, connection version, provider idempotency key and operation ID from the
   receipt; derive `target` as `{binding: request.bindings[0], plan: request.plan ?? null}`. Use
   `owner_kind = commercial` and its preview token only for an account/project-matching Paddle
   preview whose provider key equals `commercial:<previewToken>`; otherwise use `direct` and a null
   preview token. Preserve original timestamps and validate the retained binding/plan shape against
   the runtime schemas; do not substitute current catalog or connection values.
3. Mark a reconstructed row `fulfilled` only with committed correlated purchase/subscription
   evidence, or `canceled` only after an authenticated read through its recorded connection proves
   cancellation and matches the receipt's customer, transaction and correlation. Store a non-null
   `closed_at` with that reason and retain the evidence with the upgrade record. Otherwise leave
   both closure columns null. **A succeeded create receipt is not payment or cancellation proof.**
   Prepared, uncertain and review-required operations need open holds until resolved. Multiple
   potentially payable operations for one account require explicit provider reconciliation before
   constructing the unique open hold; do not choose one and discard the others. If any snapshot or
   proof cannot be reconstructed, keep checkout traffic disabled and reconcile it before proceeding.
4. Verify that every nonfailed historical checkout operation has a matching reservation and that
   every account has at most one open row. The runtime fails closed with
   `PADDLE_CHECKOUT_PENDING` on new keys when retained nonfailed operations lack reservation history;
   existing completed receipts still replay. This guard is not a substitute for the stopped restore.
5. Retain referenced encrypted connection versions. Add `transaction.canceled` to the existing
   notification setting without changing its identity, verify signed delivery, and verify counts,
   foreign keys and migration status before enabling traffic and workers. Replay pending provider
   notifications after startup; do not release unknown reservations by age or preview expiry.

**Skipping releases and calendar months.** An upgrade that skips releases follows this procedure
once: run each skipped release's pre-checks (for example the Apple provider-row check in the v0.20.0
section), migrate an empty database with the target image and restore the data; the intermediate
releases' stopped-service steps are not repeated. The baseline creates the monthly `usage_events`
partitions from the month before it runs, so a database migrated in a different calendar month than
the dump can lack a partition the dump lists, and `pg_restore` then stops with a missing relation.
Before restoring, compare the dump's `usage_events_YYYY_MM` data entries with the migrated
database's partitions. If an entry has no partition and the old partition held no rows, drop its
`TABLE DATA` line from the restore list; if it held rows, stop and create the partition first.

Step 2 above assumes a v0.21.0 source. From an older source the `provider_operations` table does
not exist, so there is nothing to inventory: confirm that the source has no Paddle connection, then
skip steps 2 and 3 and continue at step 4. Restored OAuth clients keep their old scopes, because
the restore replaces the newly seeded clients with the old rows. Add the billing-write scope only
through the opt-in [enabling MCP proposals](#enabling-mcp-proposals-after-the-upgrade) step.

Rollback restores the pre-upgrade backup with the old binary and loses subsequent writes. Sandbox
checks qualify the new behavior, not a populated production upgrade; rehearse the transformation
and reconciliation against a restored copy before scheduling downtime.

## Upgrading a populated deployment to v0.21.0

v0.21.0 combines sandbox Paddle and browser-approved MCP proposals. All four baselines change:

- `migrations/001_platform.sql`: admits the encrypted `paddle` connection kind.
- `migrations/002_billing_core.sql`: admits Paddle billing facts and adds `provider_operations`,
  immutable intent, lease/state checks, retry scheduling and append-only operator review requests.
- `migrations/003_metering_and_pricing.sql`: admits Paddle in general provider-bound billing tables.
  Legacy checkout receipts and unsupported promotion shapes keep their narrower provider sets.
  It also adds `billing_administration_receipts` for idempotent browser-approved mutations.
- `migrations/004_merchant.sql`: adds `platform_mcp_changes`, persisted authorization scopes and
  the optional billing-write scope on seeded OAuth clients.

Recreate disposable databases and apply all migrations. Move a populated **v0.20.0** deployment in
one stopped-service transition:

1. **Stop the whole old service**, including API, webhooks, merchant application and workers.
   Preserve the connection encryption keys and every referenced encrypted connection version;
   Paddle recovery uses the recorded validated active or retired version, not its replacement.
2. **Back up, migrate and restore** using steps 1, 2 and 4 of
   [stored job provider identity](#stored-job-provider-identity): take a custom-format backup,
   migrate an empty database with the v0.21.0 image, delete its seeded OAuth clients, then restore
   data with triggers disabled and without the old migration history. Skip that procedure's
   provider-column relaxation/backfill: v0.20.0 already stores those columns. Never edit recorded
   migration checksums or run the revised baselines against the populated old database.
3. **Verify before starting.** Compare every existing table's row count with the source and run
   `quotum migrate status`. The new `provider_operations`, `billing_administration_receipts` and
   `platform_mcp_changes` tables start empty. Restored MCP authorizations receive the default
   `["quotum.read","offline_access"]` scopes; existing OAuth clients and grants retain their
   access. Check these separately from the preserved billing and Apple promotion records.
4. **Start v0.21.0 with MCP writes disabled.** Leave `QUOTUM_MCP_WRITES_ENABLED` unset or `false`,
   then verify `/ready` and the application's normal billing and projection flows. Paddle is
   sandbox-only; configure its sandbox connection and mappings separately using
   [the provider guide](providers.md). `BILLING_TEST_PADDLE_*` settings belong only to guarded test
   entrypoints, not the production service.

For seat-only plans published before the fix, publish a new plan version to create the missing
binding; publishing an unchanged plan does not repair it. The affected subscription adopts its
bound version on the next Stripe event. See [catalog](catalog.md) and [subscriptions](subscriptions.md)
for the binding rule. The carry-over fix preserves existing records and corrects subsequent
calculations; it does not rewrite historically miscounted allowances.

A rollback restores the pre-upgrade backup with the v0.20.0 image and loses subsequent writes.

### Enabling MCP proposals after the upgrade

This is a separate opt-in after matching merchant UI/BFF review and decision routes are deployed.
The data restore replaces newly seeded OAuth clients with the old rows. Before requesting write
consent for the built-in clients, add the allowed scope without changing existing grants:

```sql
UPDATE platform_auth_oauth_clients
SET scopes = array_append(scopes, 'quotum.billing.write'), updated_at = now()
WHERE client_id IN ('quotum-claude-code', 'quotum-cursor')
  AND NOT ('quotum.billing.write' = ANY(scopes));
```

Then enable `QUOTUM_MCP_WRITES_ENABLED=true` with remote MCP enabled and reconnect clients with
fresh `quotum.billing.write` consent. Do not modify `platform_mcp_authorizations`, existing token
scopes or consent rows to grant access. Disabling the flag blocks new proposals and approvals while
retaining read access and result inspection. Stdio remains read-only. See [MCP](mcp.md).

## Upgrading a populated deployment to v0.20.0

v0.20.0 changes `migrations/003_metering_and_pricing.sql` for
[Apple promotion signatures](#apple-promotion-signatures) only. Move a populated v0.19.x deployment
with the data-only restore of [stored job provider identity](#stored-job-provider-identity):

1. **Check on v0.19.x.** v0.19.x never writes Apple promotion provider objects, so this query must
   return `0`; if it does not, rows were added by hand and need a bundle identity before the
   upgrade (see [Apple promotion signatures](#apple-promotion-signatures)):

   ```sql
   SELECT count(*) FROM promotion_provider_objects WHERE provider = 'apple';
   ```

2. **Stop the whole old service**: API, provider webhooks, merchant application and workers, as in
   step 1 of [stored job provider identity](#stored-job-provider-identity). Usage callers need no
   drain beyond pausing: v0.20.0 keeps v0.19.0's usage contract.
3. **Back up, migrate and restore**: take the `pg_dump --format=custom` backup, create an empty
   database, run `quotum migrate` from the new image, delete the seeded OAuth clients and restore
   the data without the migrations table, as in steps 1, 2 and 4 of
   [stored job provider identity](#stored-job-provider-identity). Skip its step 3: the v0.19.x data
   already carries every provider column.
4. **Start v0.20.0**, API and workers, and confirm `/ready`. Then deploy the console pinned to the
   release and pass `bun run check:deployment` from the UI repository. A v0.19.0 console keeps
   working against v0.20.0, but only the new one manages Apple offers.

A rollback restores the pre-upgrade backup with the v0.19.x image and loses what was written since.

## Upgrading a populated deployment to v0.19.0

v0.19.0 changes the metering baseline for five changes at once: the
[public SDK account and receipt cutover](#public-sdk-account-and-receipt-cutover), the
[canonical catalog intent](#canonical-catalog-intent), [calendar expiry](#calendar-expiry),
[unlimited usage items](#unlimited-usage-items) and the
[declared meter-limit scope](#declared-meter-limit-scope). They move together in one
stopped-service transition, in this order:

1. **Prepare on v0.18.x while it serves traffic.**
   - Run `quotum usage scopes report` until it exits `0`, resolving what it blocks as
     [prepare on the old release](#prepare-on-the-old-release) describes: catalog-migration targets
     priced through `basePrice`, and cancellations that take effect immediately.
   - Preview your catalog and fix what the price-spelling refusals report, so the first publish
     after the upgrade passes.
   - Ready the callers without deploying them: backends create each new account with
     `PUT /v1/billing-accounts/:billingAccountId` before its first usage, and call check and consume
     with `featureId` and `value`, without `filters` or `metadata`. Accounts that already exist,
     including those created implicitly by earlier usage, need no `PUT`.
2. **Pause callers and drain legacy usage operations** while the old API still serves. With usage
   callers stopped, look up every consume whose response was lost through
   `GET /v1/billing-accounts/:billingAccountId/usage/operations/consume/:operationId` (add
   `?entityId=` for an entity-scoped operation), and settle or release open reservations as callers
   require. A claim is written in the same transaction as its charge, so a request cut off by the
   stop leaves nothing to drain. After the upgrade a legacy consume's lookup, and a retry with its
   key, answer `409 OPERATION_RESULT_EXPIRED` and never charge again; holds survive the transition
   either way.
3. **Stop the whole old service**: API, provider webhooks, merchant application and workers, as in
   step 1 of [stored job provider identity](#stored-job-provider-identity).
4. **Record the scope snapshot** from the old database with the new image's `quotum`:
   `quotum usage scopes snapshot --out pre-scope.json`.
5. **Back up, migrate and restore**: take the `pg_dump --format=custom` backup, create an empty
   database, run `quotum migrate` from the new image, delete the seeded OAuth clients and restore
   the data without the migrations table, as in steps 1, 2 and 4 of
   [stored job provider identity](#stored-job-provider-identity). The calendar-expiry columns must
   then be empty (the queries are in [calendar expiry](#calendar-expiry)).
6. **Verify**: `quotum usage scopes verify --baseline pre-scope.json` must exit `0`. If it does not,
   start the old release on its untouched database and investigate.
7. **Start v0.19.0**, API and workers, and confirm `/ready`. Deploy the console re-pinned to the
   release and pass `bun run check:deployment` from the UI repository; an older console cannot read
   the canonical catalog or the compact usage results.
8. **Resume callers** on the new contract, and preview again any catalog previewed before the
   upgrade: such a preview answers `409 CATALOG_PREVIEW_MISMATCH`.

What operators and callers see afterwards:

- `GET /v1/admin/catalog` reads back the canonical intent and its `intentHash` changes once. A
  legacy plan priced through Stripe plan-level fields reads back as `providerPriced`: the plan-level
  amount is dropped and preview advises "Use `basePrice` when Quotum should model the price."
  Publish such plans with `basePrice` to keep an amount Quotum models.
- Check and consume answer `404 BILLING_ACCOUNT_NOT_FOUND` for an account that was never created.
  Balance, billing-summary and controls reads still answer it from the default plan.
- Meter limits count usage in their declared scope. Accounts already over an account cap are
  refused until a correction, a released hold or a higher limit leaves room.
- A rollback restores the pre-upgrade backup and loses what was written since.

## Public SDK account and receipt cutover

`migrations/003_metering_and_pricing.sql` now permits recovery version 2 and adds the nullable,
bounded `usage_events.receipt` snapshot. Update the Drizzle mirror and committed OpenAPI together.
Fresh disposable databases use the revised baseline. For a populated installation, follow the
backup/restore transition below, preserving existing claims and events; do not reset it or bypass
migration checksums. Historical events have no public receipt snapshot and are not synthesized from
current catalog or balance state.

Coordinate the API, bundled SDK, MCP, merchant adapter, UI contract and consuming backends:
checks and consumes now use `featureId`/`value`, reject filters and metadata, and return compact
results. Create accounts explicitly before usage and entity creation. New consumes store recovery
version 2 with the exact public outcome and receipt snapshot. Prior consumes retain their original
identity and billing effects; the new HTTP surface returns `OPERATION_RESULT_EXPIRED` for their
legacy outcome rather than returning another response type or charging again. Drain or reconcile
in-flight legacy operations before cutover; never mint replacement keys for uncertain charges.
Corrections retain their existing contract. The reservation cutover is described below.
No environment variable or API package version change is required.
## Public SDK reservation cutover

This increment changes reserve and confirm to `featureId`/`value` and removes their metadata,
filters and caller timestamps. Reserve/confirm/release return compact public results, and
confirmation stores an immutable receipt. New reservation mutations use recovery version 2;
retained version-1 outcomes return `OPERATION_RESULT_EXPIRED` on the public surface and must never
be resubmitted under replacement identities. Corrections retain version 1.

Stop admitting legacy reservations and drain or reconcile active ones before deploying the API
and updated callers together. The maximum hold TTL is 24 hours. Use the new reservation read to
observe logical expiry; it does not perform maintenance. The bundled client and load scripts
change with the API; the standalone SDK pins the resulting immutable public commit. Its release
workflow requires that commit to have merged into API main.

Existing reservation, operation-claim and usage-event receipt storage is reused: this increment
changes no migration baseline, environment variable or API package version. Keep legacy claims
and events for their existing retention periods. Rollback requires coordinated caller rollback;
never replay a completed version-2 operation through the old detailed contract.

## Apple promotion signatures

`migrations/003_metering_and_pricing.sql` now adds `promotion_apple_signature_attempts`, binding
each idempotent signing response to its project, customer and redemption. Apple provider objects
also require a bundle identity, have uniqueness by bundle/product/kind/offer identifier, and the
ledger enforces one redemption per Apple offer/subscription. The audit vocabulary adds mapping
retirement. No environment variable changes are required; the existing encrypted Apple connection
holds the signing key. Signature responses contain no private key.

Upgrade schema and API together before deploying the merchant UI pinned to the new API contract,
following [upgrading a populated deployment to v0.20.0](#upgrading-a-populated-deployment-to-v0200).
Recreate disposable development and test databases from the target baseline. The restore can only
fail on Apple rows that v0.19.x never writes: an Apple provider object without
`provider_account_id`, or two Apple redemptions of one provider object for one subscription. If the
check in that procedure finds Apple provider objects, relax the shape constraint in the freshly
migrated database before the restore, then give each object its app's bundle identifier and
restore the constraint:

```sql
-- Before the restore: keep the definition, then relax the constraint.
SELECT pg_get_constraintdef(oid) FROM pg_constraint
  WHERE conname = 'promotion_provider_objects_shape_check';
ALTER TABLE promotion_provider_objects DROP CONSTRAINT promotion_provider_objects_shape_check;
-- After the restore: backfill, then restore the constraint with the definition kept above.
UPDATE promotion_provider_objects SET provider_account_id = '<bundle identifier>'
  WHERE provider = 'apple' AND provider_account_id IS NULL;
ALTER TABLE promotion_provider_objects
  ADD CONSTRAINT promotion_provider_objects_shape_check <definition> NOT VALID;
ALTER TABLE promotion_provider_objects VALIDATE CONSTRAINT promotion_provider_objects_shape_check;
```

Do not bypass checksum verification or reset a populated database. Rollback restores the
pre-upgrade backup with its matching image. The reservation maintenance worker releases abandoned
signatures after their 24-hour deadline; provider-confirmed late purchases remain recorded even if
a local limit is then exceeded.

## Stored job provider identity

The baselines add a required `provider` column to `subscription_changes` and
`usage_invoice_periods`, and a nullable `provider_account_id` to those tables and to
`auto_topup_jobs`, `checkout_requests`, `provider_customers` and `subscriptions`. A dump from an
earlier revision has no `provider` values, so a plain data restore loses every subscription change
and usage invoice period. The next recurring billing poll would then materialize the lost periods
again and invoice customers a second time. Move a populated deployment as follows:

1. Stop the whole old service, including its API, provider webhooks, merchant application and
   workers, and keep it stopped until the new version serves traffic. Anything the old version
   accepts after the dump is lost; while the service is down, providers retry undelivered webhooks.
   Then take a [backup](operations.md#backup) with `pg_dump --format=custom`.
2. Create an empty database and run `quotum migrate` from the target image. The merchant baseline
   seeds the built-in remote MCP OAuth clients `quotum-claude-code` and `quotum-cursor`. A
   dump taken from v0.13.1 or later already contains them, and the restore would stop on their
   duplicate `client_id`, so delete the seeded copies first; the restore brings them back with
   any clients registered since. Skip this for a dump from an earlier version, which has none.

   ```sql
   DELETE FROM platform_auth_oauth_clients;
   ```

3. Let the restore load rows that have no provider:

   ```sql
   ALTER TABLE subscription_changes ALTER COLUMN provider DROP NOT NULL;
   ALTER TABLE usage_invoice_periods ALTER COLUMN provider DROP NOT NULL;
   ```

4. Restore the data without the old migration history, which `migrate` already wrote. The schema
   has circular foreign keys, so the restore disables triggers and needs a superuser:

   ```sh
   pg_restore --list quotum-before-upgrade.dump \
     | grep -Ev ' TABLE DATA public migrations( |$)' > restore.list
   pg_restore --data-only --disable-triggers --exit-on-error --no-owner \
     --use-list restore.list --dbname "$POSTGRES_URI" quotum-before-upgrade.dump
   ```

5. Copy each job's provider from its subscription and restore the constraint. `SET NOT NULL` fails
   while any row still has no provider:

   ```sql
   UPDATE subscription_changes AS job SET provider = subscription.provider
   FROM subscriptions AS subscription
   WHERE subscription.project_id = job.project_id AND subscription.id = job.subscription_id
     AND job.provider IS NULL;
   UPDATE usage_invoice_periods AS job SET provider = subscription.provider
   FROM subscriptions AS subscription
   WHERE subscription.project_id = job.project_id AND subscription.id = job.subscription_id
     AND job.provider IS NULL;
   ALTER TABLE subscription_changes ALTER COLUMN provider SET NOT NULL;
   ALTER TABLE usage_invoice_periods ALTER COLUMN provider SET NOT NULL;
   ```

6. Compare the row counts of every table, at least `subscription_changes`,
   `usage_invoice_periods` and `usage_invoice_adjustments`, with the source database. Run
   `quotum migrate status`, then start the new version and confirm `/ready`.

Restored rows keep a null `provider_account_id`. Stripe events fill it on subscriptions and provider
customers once their connection reports an account identity; jobs copy it when they are created.

## Credential access level

The platform baseline adds `platform_project_api_credentials.access` (`full` or `read_only`,
default `full`), its check constraint, and a unique index that allows one live credential of each
kind per instance. The column is additive and has a default, so the move needs no manual SQL: follow
steps 1, 2, 4 and 6 above. The data-only restore lists its columns, so every existing credential
takes `access = 'full'` and keeps authenticating. Afterwards confirm

```sql
SELECT access, count(*) FROM platform_project_api_credentials GROUP BY 1;
```

returns only `full`. The restore fails on the new unique index if an instance holds more than one
unrevoked credential; no release creates that state, so revoke the stale rows in the source database
and dump again. An older image does not recognize `sqrk_` or `pqrk_` tokens and rejects them, so a
rollback fails closed.

## Trial ending notices

The billing core baseline adds `subscriptions.trial_ending_notified_at` with a check that it is set
only on a subscription with a trial, the partial index `idx_billing_subscriptions_trial_ending_due`,
and a projection payload check that keeps a `trial` fact apart from `purchase` and `reversal`. Every
addition admits existing rows, so the move needs no manual SQL: follow steps 1, 2, 4 and 6 above.
Restored subscriptions carry no marker, so the first reconciliation pass sends one ending notice for
each App Store or Play trial then within three days of its end. Stripe trials are announced only by
`customer.subscription.trial_will_end` events received after the upgrade. Right after the restore,

```sql
SELECT count(*) FROM subscriptions WHERE trial_ending_notified_at IS NOT NULL;
```

returns 0.

## Plan grants

The metering baseline adds the `plan_grants` table, a nullable `balance_allocations.plan_grant_id`
with its foreign key, and a reward provenance check that also accepts a plan grant. The billing core
baseline adds a nullable `entitlements.source_plan_grant_id`, whose foreign key the metering baseline
adds. Every existing reward already carries its promotion redemption, so the move needs no manual
SQL: follow steps 1, 2, 4 and 6 above. Afterwards

```sql
SELECT count(*) FROM plan_grants;
SELECT count(*) FROM balance_allocations WHERE source_kind = 'reward' AND promotion_redemption_id IS NULL;
```

both return 0. An older image cannot read the new baselines, so a rollback restores the
pre-upgrade backup and loses grants created since.

## Operator grants

The metering baseline adds the `operator_grants`, `administrative_debits` and
`administrative_debit_allocations` tables, and a nullable `balance_allocations.operator_grant_id`
with its foreign key. The check `balance_allocations_operator_provenance_check` requires every
`operator` allocation to link its grant. Before this version only the test entrypoints, the merchant
test seed and the load lane wrote `operator` allocations, so count them in the old database before
dumping:

```sql
SELECT count(*) FROM balance_allocations WHERE source_kind = 'operator';
```

With none, follow steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity).
Otherwise give each such allocation a grant, which the restore cannot do on its own because it
still enforces checks:

1. Follow steps 1 and 2 there.
2. Let the restore load unlinked `operator` allocations:

   ```sql
   ALTER TABLE balance_allocations DROP CONSTRAINT balance_allocations_operator_provenance_check;
   ```

3. Restore the data as in step 4 there.
4. Record one grant per allocation, link it and restore the check. Adding the check fails while any
   `operator` allocation is left unlinked:

   ```sql
   INSERT INTO operator_grants (
     project_id, customer_id, actor, reason, idempotency_key, request_hash, created_at, updated_at
   )
   SELECT project_id, customer_id, 'upgrade-backfill',
     'Operator allocation recorded before operator grants', 'backfill:allocation:' || id,
     encode(sha256(convert_to('backfill:allocation:' || id, 'UTF8')), 'hex'), created_at, created_at
   FROM balance_allocations WHERE source_kind = 'operator';
   UPDATE balance_allocations AS allocation SET operator_grant_id = backfill.id
   FROM operator_grants AS backfill
   WHERE allocation.source_kind = 'operator'
     AND backfill.project_id = allocation.project_id
     AND backfill.customer_id = allocation.customer_id
     AND backfill.idempotency_key = 'backfill:allocation:' || allocation.id;
   ALTER TABLE balance_allocations ADD CONSTRAINT balance_allocations_operator_provenance_check
     CHECK ((source_kind = 'operator') = (operator_grant_id IS NOT NULL));
   ```

5. Finish with step 6 there.

The backfilled grants keep their allocations' original source keys and can be revoked like any
other. An older image cannot read the new baselines, so a rollback restores the pre-upgrade backup
and loses grants and debits made since.

## Default plan

The metering baseline adds the `catalog_default_plans` table, one row per published revision that
marks a default plan, and the `default_plan_reconciliations` job table. It widens `plan_grants`:
- `origin` accepts `default`;
- `ends_at`, `duration_unit`, `duration_count`, `idempotency_key` and `request_hash` become nullable,
  with the new check `plan_grants_term_check` requiring them to be null exactly on a default-plan
  grant;
- a new `superseded_by_plan_grant_id` column references the trial that replaced a default-plan
  grant, with a deferred foreign key and its index;
- `plan_grants_bounds_check` and `plan_grants_state_check` allow a grant without an end;
- `idx_billing_plan_grants_due` covers only grants with an end;
- `next_period_at` and its index `idx_billing_plan_grants_next_period` are dropped, because a
  write now records a window's allowance and no worker tracks the next one.

`default_plan_reconciliations` records the accounts a pass left behind in `customers_skipped`,
`last_skipped_customer_id` and `last_skip_error`, and `idx_billing_balance_allocations_plan_grant`
adds `feature_id` and `period_start_at` for the lookup a write makes before it spends.

Existing trial rows satisfy every new check and no earlier revision has a marker. Follow steps 1, 2,
4 and 6 of [stored job provider identity](#stored-job-provider-identity), but give the restore the
column that a dump from v0.15.0 or later still carries. Before step 4 run:

```sql
ALTER TABLE plan_grants ADD COLUMN next_period_at TIMESTAMPTZ;
```

After the restore, drop it again:

```sql
ALTER TABLE plan_grants DROP COLUMN next_period_at;
```

Allowances the old worker created for current windows stay in use. Afterwards
`SELECT count(*) FROM catalog_default_plans;` and
`SELECT count(*) FROM plan_grants WHERE origin = 'default';` both return 0 until a catalog marks a
default plan. Stored catalog intents without the marker keep their intent hash, so a preview taken
before the upgrade still publishes.

## Plan-change carry-over

The metering baseline adds `carry_over` to the `balance_allocations.source_kind` check, and adds the
following:
- a nullable `carry_over_origin_allocation_id`, with its foreign key, the unique index
  `idx_billing_balance_allocations_carry_over_origin` and the check
  `balance_allocations_carry_over_shape_check`;
- `subscription_changes.carry_over`, a JSONB column defaulting to `{}`;
- the `carried_usages` table.

Existing rows satisfy every check, so follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity).

The same release ends a subscription's outgoing plan allowances when it moves to another plan
version. Earlier versions kept them spendable alongside the new version's grant, so after the
upgrade a plan change leaves only the new allowance.

The upgrade does not end allowances that a plan change before it left live: they stay spendable
until their own expiry, and one from an item with no reset and no expiry never ends. After the
restore, list them:

```sql
SELECT allocation.project_id, allocation.customer_id, allocation.id, allocation.quantity,
  allocation.consumed_quantity, allocation.expires_at
FROM balance_allocations allocation
JOIN plan_items item
  ON item.project_id = allocation.project_id AND item.id = allocation.plan_item_id
JOIN subscriptions subscription
  ON subscription.project_id = allocation.project_id
  AND subscription.id = allocation.subscription_id
WHERE allocation.source_kind = 'subscription'
  AND allocation.reversed_at IS NULL
  AND (allocation.expires_at IS NULL OR allocation.expires_at > now())
  AND item.plan_version_id <> subscription.plan_version_id;
```

Keeping them honours what customers were already given. To end them the way a plan change now
does, without rollover, run the following before starting the new version. A reservation held on
one still confirms, and projection receivers see the lower balance with the account's next
projection.

```sql
UPDATE balance_allocations AS allocation
SET expires_at = now(),
  rollover_processed_at = COALESCE(allocation.rollover_processed_at, now()),
  updated_at = now()
FROM plan_items AS item, subscriptions AS subscription
WHERE item.project_id = allocation.project_id AND item.id = allocation.plan_item_id
  AND subscription.project_id = allocation.project_id
  AND subscription.id = allocation.subscription_id
  AND allocation.source_kind = 'subscription'
  AND allocation.reversed_at IS NULL
  AND (allocation.expires_at IS NULL OR allocation.expires_at > now())
  AND item.plan_version_id <> subscription.plan_version_id;
```

## Reset cadence

The metering baseline widens `plan_items.reset_interval` to the cadence units (`hour`, `day`,
`week`, `month`, `quarter`, `semi_annual`, `year`) and adds `reset_interval_count` (default 1) with
the check `plan_items_reset_interval_count_check`. It replaces `rollover_expiry_months` with
`rollover_expiry_interval` and `rollover_expiry_interval_count`, and the rollover expiry mode
`months` with `after`. It widens `control_policies.interval` and `usage_alerts.interval` the same
way, keeping `lifetime`, and adds `interval_count` (default 1) to both with the checks
`control_policies_interval_count_check` and `usage_alerts_interval_count_check`; month and year
control windows keep their calendar bounds, so existing `control_windows` rows stay current.
Billing intervals widen the same way without `hour`: `plan_versions` and `price_components` gain
`billing_interval_count` (default 1, checks `plan_versions_billing_interval_count_check` and
`price_components_billing_interval_count_check`), and the billing core baseline adds
`store_products.billing_period_count` (default 1) and constrains `billing_period` to `one_time` or a
billing unit (`store_products_billing_period_check`, `store_products_billing_period_count_check`).
Before dumping, confirm that no store product uses another period:

```sql
SELECT DISTINCT billing_period FROM store_products;
```

Rewrite any other spelling, such as `monthly`, to `month` in the old database first, or the restore
fails on the new check. Existing reset, control and billing intervals need no other change; only
rollover rows are rewritten:

1. Follow steps 1 and 2 of [stored job provider identity](#stored-job-provider-identity).
2. Let the restore load the old rollover column:

   ```sql
   ALTER TABLE plan_items ADD COLUMN rollover_expiry_months INTEGER,
     DROP CONSTRAINT plan_items_rollover_expiry_check;
   ```

3. Restore the data as in step 4 there.
4. Rewrite month-based expiries and restore the constraint. Adding the constraint fails while any
   row is left in the old form:

   ```sql
   UPDATE plan_items SET rollover_expiry_mode = 'after', rollover_expiry_interval = 'month',
     rollover_expiry_interval_count = rollover_expiry_months
   WHERE rollover_expiry_mode = 'months';
   ALTER TABLE plan_items DROP COLUMN rollover_expiry_months,
     ADD CONSTRAINT plan_items_rollover_expiry_check CHECK (
       (
         rollover_enabled = false AND rollover_max_quantity IS NULL
         AND rollover_expiry_mode = 'none' AND rollover_expiry_interval IS NULL
         AND rollover_expiry_interval_count = 1
       )
       OR (
         rollover_enabled = true AND rollover_expiry_mode IN ('forever', 'after')
         AND (
           (rollover_expiry_mode = 'forever' AND rollover_expiry_interval IS NULL
             AND rollover_expiry_interval_count = 1)
           OR (rollover_expiry_mode = 'after'
             AND rollover_expiry_interval IN
               ('hour', 'day', 'week', 'month', 'quarter', 'semi_annual', 'year')
             AND rollover_expiry_interval_count BETWEEN 1 AND 1000)
         )
       )
     );
   ```

5. Finish with step 6 there.

Meter limits, spend and usage limits and usage alerts can now reset hourly. Every window an account
uses is a `usage_windows` or `control_windows` row of about 450 bytes with its indexes, and closed
windows are kept, so an hourly limit adds up to 24 rows a day for each account that uses it; plan
storage for that before offering hourly limits widely.

Published catalogs keep their meaning: a stored `{ "mode": "months" }` expiry reads back as `after`
with a month interval, and every reset gains `resetIntervalCount: 1`. That changes the normalized
intent, so a catalog preview taken before the upgrade fails to publish with
`CATALOG_PREVIEW_MISMATCH` and must be previewed again, and the first `quotum catalog diff` of an
unchanged catalog reports `changed: true` with an empty impact.

## Declared meter-limit scope

The baselines add `usage_windows.scope`, part of the window's unique index, and
`reservations.filter_key`. A meter limit's declared `allocationScope` becomes authoritative
([declared meter-limit scope](metering.md#meter-limits)): an `account` cap counts every entity's and
filter value's usage in one window, and an `entity` cap gives each entity the whole limit, where
before each entity and filter value had its own window with the whole limit. No usage is moved and
no reservation is cancelled: windows written before keep their usage, subscription and plan item,
and count where the declared scope places them from the first request after the upgrade. Accounts
whose usage across entities and filters already exceeds an account cap are refused further usage
until a correction, a released hold or a higher limit leaves room.

The release also refuses account and entity caps an account could hold together on one feature,
and entity caps that allow postpaid overage. Prepare on the old release, then move with a
verified, stopped-service transition.

### Prepare on the old release

Run the read-only report, which ships before this release:

```sh
quotum usage scopes report              # every project instance, as text
quotum usage scopes report --project acme --json
```

It reads one consistent snapshot, writes nothing and takes no locks beyond plain reads. For each
meter-limited feature it lists the scope, overage policy and cap that every published plan version,
and every version subscriptions or plan grants are still pinned to, declares. For each account with
an open window it sums usage and active holds the way the declared scope will, and lists the groups
that change and the hard caps already exceeded.

It exits `2` while any of these **blocking** items remain:

- an account whose live subscriptions cap one feature with different scopes; migrate one of them,
  or cancel it immediately: a cancellation at the period end keeps the subscription live, and the
  item blocking, until that period ends;
- an entity-scoped limit with postpaid overage on a version a subscription or grant still holds;
  migrate those subscriptions to a blocked or account-scoped version;
- an open window that no meter limit applies to any more, for example after a subscription lapsed.

**Warnings** do not block: a base and add-on pair, or two add-ons, that cap one feature with
different scopes although no account holds both, and postpaid entity limits nobody holds yet. The
next publication refuses them.

For a feature that should stay per entity, publish a version declaring
`allocationScope: "entity"` (hard caps only), then move the subscriptions pinned to the old version
with a [catalog migration](catalog.md#catalog-migrations): publishing alone moves nobody. Price the
migration's target version through `basePrice`: on the old release a target priced only through the
legacy plan-level fields fails the migration job with "Target plan does not have a complete
published Stripe recurring-price mapping". Run the
report again until the effective scope of every affected account is the one you intend and nothing
blocks.

### Move with a verified transition

1. Run the report on the old release: it must exit `0`.
2. Stop the whole old service, as in step 1 of
   [stored job provider identity](#stored-job-provider-identity).
3. Record the baseline the verification compares against, from the old database before it is
   dumped. Run it with the new image's `quotum` and the old database's `POSTGRES_URI`; it reads only
   columns both schemas have, and never overwrites a file:

   ```sh
   quotum usage scopes snapshot --out pre-scope.json
   ```

4. Take the [backup](operations.md#backup), then create the new database, run `quotum migrate` from
   the new image and restore the data, as in steps 1 to 4 of
   [stored job provider identity](#stored-job-provider-identity), with any steps the other
   transitions in this release add.
5. Verify the new database. **Start the service only when this exits `0`**:

   ```sh
   quotum usage scopes verify --baseline pre-scope.json
   ```

   It checks, against the snapshot:
   - **usage totals**: every window row and its usage are unchanged, and so is the usage summed per
     subscription, plan item and window, open and closed alike, which is what invoices bill;
   - **active holds**: the same active reservations, on the same windows and quantities, each on a
     window inside the scope set its account now counts;
   - **correction routing**: every consume or confirm in an open window names an open window of its
     account, feature and bounds inside the scope set it counts in, so a later correction frees
     capacity where the limit counts (the query reads only the open windows' partitions);
   - **invoice attribution**: pending and processing invoice periods are unchanged, and closed usage
     not invoiced yet would invoice the same quantities;
   - **no capacity gain**: every scope set counts at least each of its windows' usage;
   - **blockers**: no account holds mixed scopes, and no open window with usage or holds is left
     without a meter limit.

   It also lists the scope sets already over their cap, by project instance, billing account,
   feature key and external entity, which are refused until room is left and do not fail the
   verification. `--json` prints the whole result. A failure exits `2`: do not
   start the service; start the old release on its untouched database instead and investigate.
   Because nothing was moved, restoring the dump from step 4 into the old schema also reads as
   before.
6. Start the new version and confirm `/ready`.

## Canonical catalog intent

No migration. The control plane now stores and hashes the [canonical intent](catalog.md#canonical-intent)
and reads a catalog stored in the legacy spelling as its canonical form, so published catalogs keep
their meaning:

- `GET /v1/admin/catalog`, `client.catalog.status` and the MCP `get_catalog` tool return the
  canonical spelling: `basePrice` and `providerPriced` instead of the plan-level price fields, and
  item `reset`, `expiry` and `overage` instead of `resetInterval`, `expiresAfterSeconds` and
  `overagePolicy`. Deploy a console that reads the canonical spelling with this release; an older
  console cannot read the published catalog.
- The reported `intentHash` changes once, to the hash of the canonical intent. Each revision keeps
  the hash recorded when it was published. `quotum catalog diff` of an unchanged catalog file
  reports `changed: false`, in either spelling, and republishing an unchanged catalog creates no
  plan version.
- A catalog preview taken before the upgrade stored the legacy spelling, so it fails to publish with
  `CATALOG_PREVIEW_MISMATCH` and must be previewed again. Previews last 30 minutes.
- A plan's products are now both its `basePrice` bindings and its plan-level (provider-priced)
  bindings. A plan that sent both spellings used to lose its Stripe base price product's plan
  binding; its next published version binds it, so a Stripe subscription to that product finds the
  plan. Versions published before keep their bindings until a new version replaces them.
- New intents are checked a little differently. A legacy plan whose plan-level bindings name
  products without a `basePrice` needs a `billingInterval`, and a legacy access item may not carry an
  expiry or a reset; both used to be accepted. A default plan with only a plan-level `currency` or
  `baseAmountMinor`, and no price or binding, is now unpriced and accepted, with those fields
  dropped.

## Calendar expiry

The metering baseline adds `expiry_interval` (a cadence unit) and `expiry_interval_count`
(default 1) to `plan_items` and `topup_options`, with the checks `plan_items_expiry_interval_check`,
`plan_items_expiry_check`, `topup_options_expiry_interval_check` and `topup_options_expiry_check`:
the count runs from 1 to 1,000, needs an interval, and an item or option expires after seconds or
on a cadence, never both. Every addition admits existing rows, so the move needs no manual SQL:
follow steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity). The
data-only restore lists its columns, so every restored item and option takes no calendar expiry and
keeps its `expires_after_seconds`. Afterwards confirm

```sql
SELECT count(*) FROM plan_items WHERE expiry_interval IS NOT NULL;
SELECT count(*) FROM topup_options WHERE expiry_interval IS NOT NULL;
```

both return 0. Published catalogs keep their meaning and their canonical hashes: an exact
`expiresAfterSeconds` still reads back as `{ "mode": "after_seconds" }`, and nothing moves to a
calendar cadence until a catalog asks for one. An older image cannot read the new baseline, so a
rollback restores the pre-upgrade backup and loses catalogs published since.

## Unlimited usage items

The metering baseline widens `plan_items_item_kind_check` to admit `unlimited_usage`, and
`plan_items_quantity_check` to let it, like `access`, carry no quantity and no reset. Both checks
only widen, so every existing row passes them and the move needs no manual SQL: follow steps 1, 2,
4 and 6 of [stored job provider identity](#stored-job-provider-identity). No stored catalog holds an
unlimited item, so balances and decisions are unchanged until a catalog publishes one. An older
image cannot read the new baseline, so a rollback restores the pre-upgrade backup and loses catalogs
published since.

## Integration diagnostics and immutable projection deliveries

This change adds `catalog_binding_adoptions` in baseline `003_metering_and_pricing.sql` for
operator adoption receipts. Disposable databases can be recreated. For a populated deployment,
follow the [stopped-service backup/restore procedure](#stored-job-provider-identity): migrate a new
empty database with the target image, restore existing data while retaining the new migration
ledger, and leave the new receipt table empty. Do not edit old migration checksums or apply the
changed baseline to the populated old database. No receipt backfill is required.

Stop/drain old projection workers before starting the new version: usage deliveries now persist
an immutable payload before sending, and use `usage:<customerId>:<sequence>` externally. Old
workers must not run concurrently with this behavior. New optional subscription fields retain
`schemaVersion: 1`; update strict receivers to accept them before upgrading the producer. Existing
stored event payloads are delivered unchanged; historical subscription facts are not regenerated.

Production and already-published instances must use `catalog bindings adopt` instead of the
legacy development `catalog provision` import. No new environment settings are required.

The Stripe App example manifest now requests Setup Intents Read and Payment Methods Read for
saved-card expansion. Existing OAuth installations need the updated permissions before these
checks can pass; publish the matching Stripe App permission update and complete any required
reauthorization before validating those connections.

## PostgreSQL 18 and UUID key defaults

Quotum now requires PostgreSQL 18. Three baselines change, and only in their defaults:

- `migrations/001_platform.sql` no longer creates the `uuid-ossp` extension. Its four keys that
  used `uuid_generate_v4()` now default to `gen_random_uuid()`, like the other platform tables.
- `migrations/002_billing_core.sql` and `migrations/003_metering_and_pricing.sql` default every
  UUID key to `uuidv7()`.

Every existing row keeps its id, so the move needs no manual SQL: follow steps 1, 2, 4 and 6 of
[stored job provider identity](#stored-job-provider-identity), and create the empty database on a
PostgreSQL 18 server. The same dump and restore moves a deployment from an older major version;
restore it with the PostgreSQL 18 `pg_restore`. Afterwards confirm that

```sql
SELECT count(*) FROM pg_extension WHERE extname = 'uuid-ossp';
```

returns 0. Restored rows keep their version 4 ids, and billing rows created afterwards get
version 7 ids, so one table holds both. A version 7 id is ordered by creation time and discloses
that time to the millisecond; clients must keep treating ids as opaque UUIDs. Platform ids,
including project instance and credential ids, stay random.

Every pooled connection now sends `transaction_timeout` as a startup parameter. Behind PgBouncer,
add `transaction_timeout` to `ignore_startup_parameters` before starting the new version;
otherwise PgBouncer refuses every connection with `unsupported startup parameter` and the service
never becomes ready. [Postgres](deployment.md#postgres) lists the session limits.

The older image's migration check rejects the new ledger, so a rollback restores the pre-upgrade
backup with the old binary and loses writes made since.

## MCP proposal admission quotas

`004_merchant.sql` adds organization/storage-byte fields and their sizing trigger/index, plus
`platform_mcp_proposal_admissions` and `platform_mcp_proposal_days`. Drain old MCP writers and
follow steps 1, 2, 4 and 6 of [stored job provider identity](#stored-job-provider-identity), with
these additions. Disposable databases are recreated; migration checksums remain enforced.

Before step 4, let the data-only restore load proposals that lack the new organization column:

```sql
ALTER TABLE platform_mcp_changes ALTER COLUMN organization_id DROP NOT NULL;
```

After the restore has re-enabled triggers, derive each proposal's organization from its
authorization and recalculate its complete storage charge through the sizing trigger:

```sql
UPDATE platform_mcp_changes SET preview = preview;
SELECT count(*) AS invalid_proposals
FROM platform_mcp_changes c
LEFT JOIN platform_mcp_authorizations a ON a.id = c.authorization_id
WHERE c.organization_id IS DISTINCT FROM a.organization_id
   OR c.organization_id IS NULL OR c.storage_bytes <= 0;
```

The verification query must return `0`. Then restore the constraint before starting writers:

```sql
ALTER TABLE platform_mcp_changes ALTER COLUMN organization_id SET NOT NULL;
```

Never drop old proposals simply because they exceed new limits. Unrecoverable `needs_review` and
expired `applying` rows retain their byte charge and recovery receipt but release their pending
slot. Deploy the quota-aware runtime and the four optional `QUOTUM_MCP_MAX_*` settings together;
old writers do not enforce admission quotas. Rollback restores the pre-upgrade backup with the
old binary and loses writes made since.

## Connection artifact retention

The pre-1.0 baselines `001_platform.sql` and `004_merchant.sql` add retention indexes.
Drain old workers and back up a populated database before applying the documented baseline
backup/restore transition; never bypass checksum verification. Disposable databases are recreated.
Set the required `STRIPE_APP_ID` (`app_…`, not `STRIPE_APP_CLIENT_ID` or the manifest package id)
where Stripe Apps OAuth is configured before starting the new binary. Its existing app-owner
mode-specific keys must belong to that app. Deploy the installation-reconciling Stripe App event
handler before enabling the new sweep across replicas.
The job now runs for connection artifacts in headless mode too. Drafts/OAuth states retain seven
days after expiry, and non-credential receipts/processed events thirty days. Credential operation
receipts, active/retired versions and secrets remain. Unprocessed events without an OAuth
account/mode mapping are deleted thirty days after receipt; inspect/reconnect quarantined events
before their deadline. Mapped unresolved events remain. `001_platform.sql` also adds the partial
unprocessed-event retention index.

## Pure license reads

License GETs no longer materialize missing pools or update stale quantities. Provider entitlement
recomputation and assignment perform that work in mutating transactions. Before switching existing
traffic to pure reads, run `quotum licenses sync --instance <key> --actor <name>` for every instance.
Each invocation handles 100 customers by default (maximum 500 with `--limit`) and returns
`nextAfter`; pass it as `--after` until null. Use `--member-override-reason <why>` for a
member-managed organization. The command is audited and safe to repeat; pool IDs and assignments
are preserved. Run the new binary for the backfill while old traffic is drained, then start the
new runtime. No SQL baseline or environment variable changes are required.

Before starting traffic, run this verification query against the upgraded database. It must return
no rows. `missing_or_stale` means a desired pool is absent or has the wrong capacity;
`extra_or_stale` means an active stored pool no longer matches an eligible subscription. Repeat the
paged sync for affected instances and verify again. Skipping the backfill can silently deny license
access because reads do not create pools.

```sql
WITH desired AS (
  SELECT subscription.project_id, subscription.customer_id, subscription.id AS subscription_id,
    item.id AS plan_item_id,
    COALESCE(subscription_item.quantity, item.quantity::integer) AS quantity
  FROM subscriptions subscription
  JOIN plan_items item ON item.project_id = subscription.project_id
    AND item.plan_version_id = subscription.plan_version_id
  JOIN price_components price ON price.project_id = item.project_id
    AND price.plan_item_id = item.id AND price.component_kind = 'licensed'
  LEFT JOIN subscription_items subscription_item
    ON subscription_item.project_id = subscription.project_id
    AND subscription_item.subscription_id = subscription.id
    AND subscription_item.price_component_id = price.id AND subscription_item.active = true
  WHERE subscription.status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
    AND (subscription.expires_at IS NULL OR subscription.expires_at > now())
    AND item.item_kind = 'licensed_quantity' AND item.allocation_scope = 'license_pool'
), stored AS (
  SELECT project_id, customer_id, subscription_id, plan_item_id, quantity
  FROM license_pools WHERE active = true
)
SELECT 'missing_or_stale' AS mismatch, difference.*
FROM (SELECT * FROM desired EXCEPT SELECT * FROM stored) difference
UNION ALL
SELECT 'extra_or_stale' AS mismatch, difference.*
FROM (SELECT * FROM stored EXCEPT SELECT * FROM desired) difference;
```

## Database-time worker retries

Workers now persist retry durations against the database clock. Drain old workers before replacing
processes so claim, lease and retry decisions use the same clock. There are no SQL baseline or
environment-variable changes.

Existing hosted payment-method setups resume polling after startup; their provider deadlines and
failure-attempt budgets are preserved. Store events already parked with `next_attempt_at =
'infinity'` are not made due automatically. Inspect them, then replay each applicable event with
`POST /v1/admin/store-events/:eventId/replay` using the project credential, operator key and
`X-Billing-Actor`. Do not bulk-reset rows or replay events whose external effect needs reconciliation.

## Automatic top-up payment checkpoints

`003_metering_and_pricing.sql` adds nullable `provider_result`, nonnegative `completion_attempts`,
and the non-null `phase` (`charge`, `reconcile`, `complete`, default `charge`) to `auto_topup_jobs`,
and permits the `requires_review` status. The Drizzle mirror changes with it. Drain old workers
before the [baseline backup/restore transition](#stored-job-provider-identity), then deploy the
checkpoint-aware worker/provider together. Preserve the job ledger and migration checksums;
disposable databases are recreated.

After restoring data and before starting workers, set the safe recovery phase for existing jobs:

```sql
UPDATE auto_topup_jobs SET phase = CASE
  WHEN provider_result IS NOT NULL THEN 'complete'
  WHEN external_invoice_id IS NOT NULL THEN 'reconcile'
  ELSE 'charge'
END;
SELECT count(*) AS invalid_jobs FROM auto_topup_jobs
WHERE (phase = 'complete' AND provider_result IS NULL)
   OR (phase = 'reconcile' AND external_invoice_id IS NULL)
   OR (provider_result IS NOT NULL AND phase <> 'complete');
```

The query must return `0`. Preserved invoice-only jobs are inspected before any further collection.
The tenth failed reconciliation or local completion moves the same job to `requires_review`;
its hold/receipt/stamp remain and it blocks new jobs, erasure and unlink. Use the new audited
[report/resume commands](operations.md#automatic-top-up-completion-recovery) after investigation;
do not reset rows or insert replacement jobs. Existing paid-but-terminal jobs require manual
comparison with Stripe before an operator grants credits. No automatic historical payment
remediation runs. A rollback restores the pre-upgrade backup with the old binary and loses later
writes.
