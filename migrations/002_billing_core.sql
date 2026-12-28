-- Baseline schema. Before 1.0 these files evolve in place; recreate databases instead of migrating.
-- Billing core: customers, products, provider purchases, subscriptions, entitlements, provider events,
-- and projection delivery.

-- Remote writes are reserved before dispatch. An expired in-flight lease authorizes
-- reconciliation only: it never authorizes sending the same money-moving request again.
CREATE TABLE IF NOT EXISTS provider_operations (
 checkpoint JSONB NOT NULL DEFAULT '{}'::jsonb,
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	billing_account_id TEXT NOT NULL,
	provider TEXT NOT NULL CHECK (provider IN ('apple', 'google', 'stripe', 'paddle')),
	provider_account_id TEXT NOT NULL,
	connection_version_id UUID NOT NULL,
	idempotency_key TEXT NOT NULL,
	resource_key TEXT NOT NULL,
	operation TEXT NOT NULL,
	request_hash TEXT NOT NULL,
	request JSONB NOT NULL,
	review_requests JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(review_requests) = 'array'),
	status TEXT NOT NULL DEFAULT 'prepared',
	attempts INTEGER NOT NULL DEFAULT 0,
	recovery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (recovery_attempts >= 0),
	next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	lease_token UUID,
	lease_until TIMESTAMPTZ,
	result JSONB,
	provider_object_id TEXT,
	error_code TEXT,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT provider_operations_identity_check CHECK (
		char_length(billing_account_id) BETWEEN 1 AND 200
		AND char_length(provider_account_id) BETWEEN 1 AND 200
		AND char_length(idempotency_key) BETWEEN 1 AND 200
		AND char_length(resource_key) BETWEEN 1 AND 200
		AND char_length(operation) BETWEEN 1 AND 100
		AND request_hash ~ '^[a-f0-9]{64}$'
	),
	CONSTRAINT provider_operations_request_check CHECK (jsonb_typeof(request) = 'object'),
	CONSTRAINT provider_operations_status_check CHECK (
		status IN ('prepared', 'in_flight', 'reconciling', 'requires_review', 'succeeded', 'failed')
	),
	CONSTRAINT provider_operations_attempts_check CHECK (attempts BETWEEN 0 AND 1),
	CONSTRAINT provider_operations_lease_check CHECK (
		(lease_token IS NULL) = (lease_until IS NULL)
		AND (lease_token IS NULL OR status IN ('in_flight', 'reconciling'))
		AND (status <> 'in_flight' OR lease_token IS NOT NULL)
	),
	CONSTRAINT provider_operations_result_check CHECK (
		(status = 'succeeded' AND result IS NOT NULL AND jsonb_typeof(result) = 'object'
			AND provider_object_id IS NOT NULL AND error_code IS NULL)
		OR (status <> 'succeeded' AND result IS NULL AND provider_object_id IS NULL)
	)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_operations_idempotency
	ON provider_operations (project_id, billing_account_id, provider, idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_operations_active_resource
	ON provider_operations (project_id, provider, provider_account_id, resource_key)
	WHERE status IN ('prepared', 'in_flight', 'reconciling', 'requires_review');
CREATE INDEX IF NOT EXISTS idx_provider_operations_recovery
	ON provider_operations (project_id, status, lease_until);

-- A successful create receipt does not mean its checkout is no longer payable.
CREATE TABLE IF NOT EXISTS paddle_checkout_reservations (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	billing_account_id TEXT NOT NULL CHECK (char_length(billing_account_id) BETWEEN 1 AND 200),
	owner_kind TEXT NOT NULL CHECK (owner_kind IN ('commercial', 'direct')),
	idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
	preview_token UUID,
	provider_account_id TEXT NOT NULL,
	connection_version_id UUID NOT NULL,
	target JSONB NOT NULL CHECK (jsonb_typeof(target) = 'object'),
	operation_id UUID REFERENCES provider_operations(id) ON DELETE RESTRICT,
	closed_at TIMESTAMPTZ,
	closure_reason TEXT CHECK (closure_reason IN ('rejected', 'canceled', 'fulfilled')),
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT paddle_checkout_reservations_owner_check CHECK ((owner_kind = 'commercial') = (preview_token IS NOT NULL)),
	CONSTRAINT paddle_checkout_reservations_closure_check CHECK ((closed_at IS NULL) = (closure_reason IS NULL)),
	CONSTRAINT paddle_checkout_reservations_owner_unique UNIQUE (project_id, billing_account_id, owner_kind, idempotency_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_paddle_checkout_reservations_open
	ON paddle_checkout_reservations (project_id, billing_account_id) WHERE closed_at IS NULL;

CREATE TABLE IF NOT EXISTS customers (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	billing_account_id TEXT NOT NULL,
	email TEXT,
	name TEXT,
	email_managed BOOLEAN NOT NULL DEFAULT false,
	profile_version INTEGER NOT NULL DEFAULT 1,
	invoice_preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
	metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
	projection_sequence BIGINT NOT NULL DEFAULT 0 CHECK (projection_sequence >= 0),
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	-- Set when an operator erased the account. The row stays as an anonymized subject record so the
	-- ledger, usage and invoice facts that hang off it keep their referential integrity; its
	-- external id is rewritten and the contact fields are cleared.
	erased_at TIMESTAMPTZ,
	-- The affiliate that brought the account, set once from the first purchase call naming one. It
	-- stays after erasure: it names the partner rather than the person, and keeps the totals correct.
	affiliate_key TEXT,
	affiliate_key_set_at TIMESTAMPTZ,
	CONSTRAINT customers_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT customers_erased_check CHECK (
		erased_at IS NULL OR (email IS NULL AND name IS NULL AND metadata = '{}'::jsonb AND invoice_preferences = '{}'::jsonb)
	),
	CONSTRAINT customers_affiliate_key_check CHECK (
		(affiliate_key IS NULL) = (affiliate_key_set_at IS NULL)
	)
);

CREATE INDEX IF NOT EXISTS idx_customer_directory ON customers (project_id, created_at, id) WHERE erased_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_customer_name_search ON customers USING gin (name gin_trgm_ops);

CREATE TABLE IF NOT EXISTS customer_changes (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
	action TEXT NOT NULL,
	actor TEXT NOT NULL,
	version INTEGER NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	FOREIGN KEY (project_id, customer_id) REFERENCES customers(project_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_customer_changes ON customer_changes (project_id, customer_id, id);

CREATE TABLE IF NOT EXISTS pricing_reviews (
 id UUID PRIMARY KEY DEFAULT uuidv7(),
 project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
 customer_id UUID REFERENCES customers(id) ON DELETE RESTRICT,
 actor TEXT NOT NULL,
 request_hash TEXT NOT NULL,
 idempotency_hash TEXT NOT NULL,
 currency TEXT,
 receipt JSONB NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 CONSTRAINT pricing_reviews_request UNIQUE (project_id,idempotency_hash),
 CONSTRAINT pricing_reviews_project_customer_fk FOREIGN KEY(project_id,customer_id) REFERENCES customers(project_id,id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS products (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	key TEXT NOT NULL,
	entitlement_key TEXT NOT NULL,
	credit_amount INTEGER NOT NULL DEFAULT 0 CHECK (credit_amount >= 0),
	name TEXT,
	description TEXT,
	type TEXT NOT NULL CHECK (type IN ('subscription', 'consumable', 'non_consumable')),
	active BOOLEAN NOT NULL DEFAULT true,
	metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT products_project_id_id_unique UNIQUE (project_id, id)
);

CREATE TABLE IF NOT EXISTS store_products (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
	provider TEXT NOT NULL CHECK (provider IN ('apple', 'google', 'stripe', 'paddle')),
	channel TEXT NOT NULL CHECK (channel IN ('ios', 'android', 'web')),
	external_product_id TEXT NOT NULL,
	external_price_id TEXT,
	billing_period TEXT NOT NULL CHECK (
		billing_period IN ('one_time', 'day', 'week', 'month', 'quarter', 'semi_annual', 'year')
	),
	billing_period_count INTEGER NOT NULL DEFAULT 1,
	currency TEXT,
	price_amount BIGINT,
	active BOOLEAN NOT NULL DEFAULT true,
	metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT store_products_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT store_products_project_product_fk FOREIGN KEY (project_id, product_id) REFERENCES products(project_id, id),
	CONSTRAINT store_products_billing_period_count_check CHECK (
		billing_period_count BETWEEN 1 AND 1000
		AND (billing_period <> 'one_time' OR billing_period_count = 1)
	)
);

CREATE TABLE IF NOT EXISTS provider_customers (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
	provider TEXT NOT NULL CHECK (provider IN ('apple', 'google', 'stripe', 'paddle')),
	provider_account_id TEXT,
	external_customer_id TEXT NOT NULL,
	metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT provider_customers_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT provider_customers_project_customer_fk FOREIGN KEY (project_id, customer_id) REFERENCES customers(project_id, id) ON DELETE CASCADE
);

-- An operator removed a billing account's provider customer link. The link row is deleted, so this
-- receipt is its history: which provider customer the account held, since when, who removed it and
-- why. Rows are only ever inserted.
CREATE TABLE IF NOT EXISTS provider_customer_unlinks (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL,
	provider TEXT NOT NULL CHECK (provider IN ('apple', 'google', 'stripe', 'paddle')),
	provider_account_id TEXT,
	external_customer_id TEXT NOT NULL,
	linked_at TIMESTAMPTZ NOT NULL,
	actor TEXT NOT NULL CHECK (char_length(actor) BETWEEN 1 AND 200),
	reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
	idempotency_key TEXT COLLATE "C" NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 255),
	request_hash TEXT COLLATE "C" NOT NULL CHECK (char_length(request_hash) = 64),
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT provider_customer_unlinks_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT provider_customer_unlinks_idempotency_unique
		UNIQUE (project_id, customer_id, idempotency_key),
	CONSTRAINT provider_customer_unlinks_project_customer_fk FOREIGN KEY (project_id, customer_id)
		REFERENCES customers(project_id, id) ON DELETE CASCADE
);

-- An operator erased a billing account. The row is both the durable operation a worker resumes and
-- the receipt that outlives the account's identity. `subject_id` holds the original external id
-- only while the scrub runs, because rows without a customer foreign key can be found by nothing
-- else; it is cleared when the operation completes. `request_hash` is keyed, never a plain hash of
-- a body that contains the id.
CREATE TABLE IF NOT EXISTS customer_erasures (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL,
	state TEXT NOT NULL DEFAULT 'running',
	basis TEXT NOT NULL,
	reference TEXT,
	actor TEXT NOT NULL,
	idempotency_key TEXT COLLATE "C" NOT NULL,
	request_hash TEXT COLLATE "C",
	acknowledged TEXT[] NOT NULL DEFAULT '{}',
	subject_id TEXT,
	counts JSONB NOT NULL DEFAULT '{}'::jsonb,
	cursor JSONB NOT NULL DEFAULT '{}'::jsonb,
	attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
	next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	locked_by TEXT,
	locked_at TIMESTAMPTZ,
	last_error TEXT,
	tombstone_expires_at TIMESTAMPTZ NOT NULL,
	requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	completed_at TIMESTAMPTZ,
	CONSTRAINT customer_erasures_project_id_id_unique UNIQUE (project_id, id),
	-- An account is erased once: its external id is rewritten, so no second request can find it.
	CONSTRAINT customer_erasures_customer_unique UNIQUE (project_id, customer_id),
	CONSTRAINT customer_erasures_idempotency_unique UNIQUE (project_id, idempotency_key),
	-- RESTRICT: the stub row is never deleted, and the receipt must not cascade away with it.
	CONSTRAINT customer_erasures_project_customer_fk FOREIGN KEY (project_id, customer_id)
		REFERENCES customers(project_id, id) ON DELETE RESTRICT,
	CONSTRAINT customer_erasures_state_check CHECK (
		state IN ('requested', 'running', 'verifying', 'completed', 'failed')
	),
	CONSTRAINT customer_erasures_basis_check CHECK (
		basis IN ('data_subject_request', 'merchant_offboarding', 'legal_order', 'other')
	),
	CONSTRAINT customer_erasures_reference_check CHECK (
		reference IS NULL OR char_length(reference) BETWEEN 1 AND 200
	),
	CONSTRAINT customer_erasures_actor_check CHECK (char_length(actor) BETWEEN 1 AND 200),
	CONSTRAINT customer_erasures_idempotency_key_check CHECK (
		char_length(idempotency_key) BETWEEN 1 AND 255
	),
	CONSTRAINT customer_erasures_request_hash_check CHECK (
		request_hash IS NULL OR char_length(request_hash) BETWEEN 1 AND 128
	),
	CONSTRAINT customer_erasures_acknowledged_check CHECK (
		acknowledged <@ ARRAY['forfeit_paid_balances', 'forfeit_lifetime_purchases']::text[]
	),
	CONSTRAINT customer_erasures_subject_check CHECK (
		(state = 'completed') = (subject_id IS NULL)
	),
	CONSTRAINT customer_erasures_completed_check CHECK (
		(state = 'completed') = (completed_at IS NOT NULL)
	),
	CONSTRAINT customer_erasures_counts_check CHECK (jsonb_typeof(counts) = 'object'),
	CONSTRAINT customer_erasures_cursor_check CHECK (jsonb_typeof(cursor) = 'object')
);

-- Keeps an erased billing account id from being created again until `expires_at`. The id itself is
-- never stored: `id_digest` is a keyed digest under the key named by `key_id`, so a database
-- reader without the key cannot recover or test an id from it.
CREATE TABLE IF NOT EXISTS customer_erasure_tombstones (
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	key_id TEXT COLLATE "C" NOT NULL CHECK (char_length(key_id) BETWEEN 1 AND 64),
	id_digest TEXT COLLATE "C" NOT NULL CHECK (char_length(id_digest) BETWEEN 16 AND 128),
	erasure_id UUID NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	expires_at TIMESTAMPTZ NOT NULL,
	PRIMARY KEY (project_id, key_id, id_digest),
	CONSTRAINT customer_erasure_tombstones_expiry_check CHECK (expires_at > created_at),
	CONSTRAINT customer_erasure_tombstones_erasure_fk FOREIGN KEY (project_id, erasure_id)
		REFERENCES customer_erasures(project_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS subscriptions (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
	product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
	store_product_id UUID NOT NULL REFERENCES store_products(id) ON DELETE RESTRICT,
	provider TEXT NOT NULL CHECK (provider IN ('apple', 'google', 'stripe', 'paddle')),
	channel TEXT NOT NULL CHECK (channel IN ('ios', 'android', 'web')),
	provider_account_id TEXT,
	external_subscription_id TEXT NOT NULL,
	external_product_id TEXT NOT NULL,
	external_price_id TEXT,
	status TEXT NOT NULL CHECK (
		status IN ('active', 'grace_period', 'billing_retry', 'cancelled', 'expired', 'refunded', 'revoked')
	),
	starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	expires_at TIMESTAMPTZ,
	auto_renew BOOLEAN NOT NULL DEFAULT true,
	latest_transaction_id TEXT,
	raw_state JSONB NOT NULL DEFAULT '{}'::jsonb,
	provider_reconciliation_attempts INTEGER NOT NULL DEFAULT 0,
	provider_reconciliation_error TEXT,
	provider_reconciliation_next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	provider_reconciliation_locked_at TIMESTAMPTZ,
	provider_reconciliation_locked_by TEXT,
	provider_reconciled_at TIMESTAMPTZ,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	provider_status TEXT,
	current_period_start TIMESTAMPTZ,
	current_period_end TIMESTAMPTZ,
	cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
	latest_provider_object_id TEXT,
	last_provider_event_created BIGINT NOT NULL DEFAULT 0,
	plan_version_id BIGINT,
	catalog_revision_id BIGINT,
	trial_start_at TIMESTAMPTZ,
	trial_end_at TIMESTAMPTZ,
	-- Set when the current trial's `ending` fact is enqueued; cleared when the trial end moves.
	trial_ending_notified_at TIMESTAMPTZ,
	billing_anchor_at TIMESTAMPTZ,
	provider_schedule_id TEXT,
	entity_id BIGINT,
	scope_mode TEXT NOT NULL DEFAULT 'account',
	CONSTRAINT subscriptions_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT subscriptions_project_customer_fk FOREIGN KEY (project_id, customer_id) REFERENCES customers(project_id, id) ON DELETE CASCADE,
	CONSTRAINT subscriptions_project_product_fk FOREIGN KEY (project_id, product_id) REFERENCES products(project_id, id),
	CONSTRAINT subscriptions_project_store_product_fk FOREIGN KEY (project_id, store_product_id) REFERENCES store_products(project_id, id),
	CONSTRAINT subscriptions_trial_bounds_check CHECK (
		(trial_start_at IS NULL AND trial_end_at IS NULL)
		OR (trial_start_at IS NOT NULL AND trial_end_at IS NOT NULL AND trial_end_at > trial_start_at)
	),
	CONSTRAINT subscriptions_trial_notice_check CHECK (
		trial_ending_notified_at IS NULL OR trial_end_at IS NOT NULL
	),
	CONSTRAINT subscriptions_scope_mode_check CHECK (scope_mode IN ('account', 'entity')),
	CONSTRAINT subscriptions_scope_entity_check CHECK (
		(scope_mode = 'account' AND entity_id IS NULL)
		OR (scope_mode = 'entity' AND entity_id IS NOT NULL)
	)
);

CREATE TABLE IF NOT EXISTS purchases (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
	product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
	store_product_id UUID REFERENCES store_products(id) ON DELETE SET NULL,
	subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
	provider TEXT NOT NULL CHECK (provider IN ('apple', 'google', 'stripe', 'paddle')),
	channel TEXT NOT NULL CHECK (channel IN ('ios', 'android', 'web')),
	purchase_kind TEXT NOT NULL CHECK (purchase_kind IN ('subscription', 'consumable', 'non_consumable')),
	transaction_id TEXT NOT NULL,
	original_transaction_id TEXT,
	status TEXT NOT NULL CHECK (status IN ('completed', 'refunded', 'revoked', 'voided')),
	purchased_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	invalidated_at TIMESTAMPTZ,
	invalidation_reason TEXT,
	reversed_amount BIGINT NOT NULL DEFAULT 0,
	reversed_credit_amount INTEGER NOT NULL DEFAULT 0,
	amount_paid_minor BIGINT,
	currency TEXT COLLATE "C",
	raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT purchases_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT purchases_project_customer_fk FOREIGN KEY (project_id, customer_id) REFERENCES customers(project_id, id) ON DELETE CASCADE,
	CONSTRAINT purchases_project_product_fk FOREIGN KEY (project_id, product_id) REFERENCES products(project_id, id),
	CONSTRAINT purchases_project_store_product_fk FOREIGN KEY (project_id, store_product_id) REFERENCES store_products(project_id, id) ON DELETE SET NULL,
	CONSTRAINT purchases_project_subscription_fk FOREIGN KEY (project_id, subscription_id) REFERENCES subscriptions(project_id, id) ON DELETE SET NULL,
	CONSTRAINT purchases_reversed_amount_check CHECK (reversed_amount >= 0),
	CONSTRAINT purchases_reversed_credit_amount_check CHECK (reversed_credit_amount >= 0),
	CONSTRAINT purchases_amount_paid_minor_check CHECK (amount_paid_minor IS NULL OR amount_paid_minor >= 0),
	CONSTRAINT purchases_currency_check CHECK (currency IS NULL OR char_length(currency) = 3)
);

CREATE TABLE IF NOT EXISTS entitlements (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
	entitlement_key TEXT NOT NULL,
	active BOOLEAN NOT NULL DEFAULT false,
	expires_at TIMESTAMPTZ,
	source_subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
	source_purchase_id UUID REFERENCES purchases(id) ON DELETE SET NULL,
	-- Composite FK to plan_grants is added in 003_metering_and_pricing.sql.
	source_plan_grant_id UUID,
	metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
	computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT entitlements_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT entitlements_project_customer_fk FOREIGN KEY (project_id, customer_id) REFERENCES customers(project_id, id) ON DELETE CASCADE,
	CONSTRAINT entitlements_project_subscription_fk FOREIGN KEY (project_id, source_subscription_id) REFERENCES subscriptions(project_id, id) ON DELETE SET NULL,
	CONSTRAINT entitlements_project_purchase_fk FOREIGN KEY (project_id, source_purchase_id) REFERENCES purchases(project_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS store_events (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	provider TEXT NOT NULL CHECK (provider IN ('apple', 'google', 'stripe', 'paddle')),
	channel TEXT NOT NULL CHECK (channel IN ('ios', 'android', 'web')),
	external_event_id TEXT,
	event_fingerprint TEXT,
	event_type TEXT NOT NULL,
	customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
	store_product_id UUID REFERENCES store_products(id) ON DELETE SET NULL,
	transaction_id TEXT,
	purchase_kind TEXT CHECK (purchase_kind IS NULL OR purchase_kind IN ('subscription', 'consumable', 'non_consumable')),
	processing_status TEXT NOT NULL DEFAULT 'pending',
	processing_error TEXT,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	raw_payload JSONB NOT NULL,
	processed_at TIMESTAMPTZ,
	locked_at TIMESTAMPTZ,
	locked_by TEXT,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT store_events_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT store_events_project_customer_fk FOREIGN KEY (project_id, customer_id) REFERENCES customers(project_id, id) ON DELETE SET NULL,
	CONSTRAINT store_events_project_store_product_fk FOREIGN KEY (project_id, store_product_id) REFERENCES store_products(project_id, id) ON DELETE SET NULL,
	CONSTRAINT store_events_processing_status_check CHECK (
		processing_status IN ('pending', 'processing', 'processed', 'skipped', 'failed')
	)
);

CREATE TABLE IF NOT EXISTS projection_sync_jobs (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
	idempotency_key TEXT NOT NULL,
	reason TEXT NOT NULL,
	-- Usage-driven jobs carry no stored payload; the worker builds it when it delivers.
	payload JSONB,
	status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'succeeded', 'failed')) DEFAULT 'pending',
	attempts INTEGER NOT NULL DEFAULT 0,
	last_error TEXT,
	reprojection_requested BOOLEAN NOT NULL DEFAULT false,
	next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	locked_at TIMESTAMPTZ,
	locked_by TEXT,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT projection_sync_jobs_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT projection_sync_jobs_project_customer_fk FOREIGN KEY (project_id, customer_id) REFERENCES customers(project_id, id) ON DELETE CASCADE,
	CONSTRAINT projection_sync_jobs_reason_check CHECK (
		reason IN ('purchase_verified', 'provider_webhook', 'expiry_reconciliation', 'provider_reconciliation', 'usage_changed')
	),
	CONSTRAINT projection_sync_jobs_payload_check CHECK (
		(payload IS NULL AND reason = 'usage_changed')
		OR (
		COALESCE(jsonb_typeof(payload) = 'object', false)
		AND COALESCE(jsonb_typeof(payload->'billingAccountId') = 'string', false)
		AND COALESCE(jsonb_typeof(payload->'generatedAt') = 'string', false)
		AND COALESCE(jsonb_typeof(payload->'reason') = 'string', false)
		AND COALESCE(payload->>'reason' = reason, false)
		AND COALESCE(payload->>'generatedAt' = payload->'entitlements'->>'generatedAt', false)
		AND COALESCE(payload->>'billingAccountId' = payload->'entitlements'->>'billingAccountId', false)
		AND COALESCE(jsonb_typeof(payload->'entitlements') = 'object', false)
		AND COALESCE(jsonb_typeof(payload->'entitlements'->'entitlements') = 'array', false)
		AND COALESCE(jsonb_typeof(payload->'balances') = 'array', false)
		AND NOT (payload ? 'operation')
		AND NOT (payload ? 'purchase' AND payload ? 'reversal')
		AND NOT (payload ? 'trial' AND (payload ? 'purchase' OR payload ? 'reversal'))
		)
	)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_customers_billing_account_id
	ON customers (project_id, billing_account_id);

CREATE INDEX IF NOT EXISTS idx_billing_customers_affiliate_key
	ON customers (project_id, affiliate_key, id)
	WHERE affiliate_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_products_key
	ON products (project_id, key);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_store_products_price
	ON store_products (project_id, provider, external_product_id, external_price_id)
	WHERE external_price_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_store_products_no_price
	ON store_products (project_id, provider, external_product_id)
	WHERE external_price_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_provider_customers_external
	ON provider_customers (project_id, provider, external_customer_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_provider_customers_stripe_customer
	ON provider_customers (project_id, customer_id, provider)
	WHERE provider = 'stripe';

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_subscriptions_external
	ON subscriptions (project_id, provider, external_subscription_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_purchases_transaction
	ON purchases (project_id, provider, transaction_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_entitlements_customer_key
	ON entitlements (project_id, customer_id, entitlement_key);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_store_events_external_event
	ON store_events (project_id, provider, external_event_id)
	WHERE external_event_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_store_events_null_event_fingerprint
	ON store_events (project_id, provider, event_fingerprint)
	WHERE external_event_id IS NULL
		AND event_fingerprint IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_projection_sync_jobs_idempotency
	ON projection_sync_jobs (project_id, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_billing_projection_sync_jobs_due
	ON projection_sync_jobs (next_attempt_at, created_at)
	WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_billing_projection_sync_jobs_stale
	ON projection_sync_jobs (locked_at, created_at)
	WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_billing_store_events_due
	ON store_events (next_attempt_at, created_at)
	WHERE processing_status IN ('pending', 'skipped', 'failed');

CREATE INDEX IF NOT EXISTS idx_billing_store_events_stale_processing
	ON store_events (locked_at, created_at)
	WHERE processing_status = 'processing';

-- The claim also reads 'expired' subscriptions, which it re-checks daily. A partial predicate
-- the claim's own status list does not imply is never used, and every poll scans the table.
CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_provider_reconciliation_due
	ON subscriptions (provider_reconciliation_next_attempt_at, provider_reconciled_at, expires_at)
	WHERE status IN ('active', 'grace_period', 'billing_retry', 'cancelled', 'expired');

-- The expiry pass marks a live subscription expired once its recorded expiry is past, oldest
-- first. No other index orders subscriptions by expires_at across customers.
CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_expiry_due
	ON subscriptions (expires_at, created_at)
	WHERE status IN ('active', 'grace_period', 'billing_retry', 'cancelled')
		AND expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_trial_ending_due
	ON subscriptions (trial_end_at)
	WHERE trial_ending_notified_at IS NULL
		AND trial_end_at IS NOT NULL
		AND status IN ('active', 'grace_period', 'billing_retry', 'cancelled');

CREATE INDEX IF NOT EXISTS idx_billing_store_products_product_id
	ON store_products (product_id);

CREATE INDEX IF NOT EXISTS idx_billing_provider_customers_customer_id
	ON provider_customers (customer_id);

CREATE INDEX IF NOT EXISTS idx_billing_provider_customer_unlinks_customer_created
	ON provider_customer_unlinks (project_id, customer_id, created_at DESC, id DESC);

-- The worker claims the next unfinished erasure that is due.
CREATE INDEX IF NOT EXISTS idx_customer_erasures_claim
	ON customer_erasures (next_attempt_at)
	WHERE state IN ('requested', 'running', 'verifying');

CREATE INDEX IF NOT EXISTS idx_customer_erasure_tombstones_expiry
	ON customer_erasure_tombstones (expires_at);

CREATE INDEX IF NOT EXISTS idx_billing_store_events_customer_id
	ON store_events (customer_id);

CREATE INDEX IF NOT EXISTS idx_billing_store_events_store_product_id
	ON store_events (store_product_id);

CREATE INDEX IF NOT EXISTS idx_billing_projection_sync_jobs_customer_id
	ON projection_sync_jobs (customer_id);

CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_customer_status
	ON subscriptions (customer_id, status);

CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_customer_expires
	ON subscriptions (customer_id, expires_at);

CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_product_id
	ON subscriptions (product_id);

CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_store_product_id
	ON subscriptions (store_product_id);

CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_latest_transaction
	ON subscriptions (latest_transaction_id);

CREATE INDEX IF NOT EXISTS idx_billing_purchases_customer_created
	ON purchases (customer_id, created_at);

CREATE INDEX IF NOT EXISTS idx_billing_purchases_product_id
	ON purchases (product_id);

CREATE INDEX IF NOT EXISTS idx_billing_purchases_store_product_id
	ON purchases (store_product_id);

CREATE INDEX IF NOT EXISTS idx_billing_purchases_subscription_id
	ON purchases (subscription_id);

CREATE INDEX IF NOT EXISTS idx_billing_purchases_original_transaction
	ON purchases (original_transaction_id);

CREATE INDEX IF NOT EXISTS idx_billing_entitlements_source_subscription_id
	ON entitlements (source_subscription_id);

CREATE INDEX IF NOT EXISTS idx_billing_entitlements_source_purchase_id
	ON entitlements (source_purchase_id);

CREATE INDEX IF NOT EXISTS idx_billing_entitlements_source_plan_grant_id
	ON entitlements (source_plan_grant_id)
	WHERE source_plan_grant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_entitlements_key_customer
	ON entitlements (entitlement_key, customer_id);

CREATE INDEX IF NOT EXISTS idx_billing_provider_customers_external_customer_id
	ON provider_customers (external_customer_id);

-- A Google voided-purchase or RTDN event finds its purchase by order id, and the admin purchase
-- list filters by it. The predicate is `IS NOT NULL` on the indexed expression because
-- Postgres uses a partial index only when the query implies the predicate, and an equality on
-- the expression implies that but not `raw_payload ? 'orderId'`.
CREATE INDEX IF NOT EXISTS idx_billing_purchases_raw_payload_order_id
	ON purchases ((raw_payload->>'orderId'))
	WHERE (raw_payload->>'orderId') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_purchases_raw_payload_latest_order_id
	ON purchases ((raw_payload->>'latestOrderId'))
	WHERE (raw_payload->>'latestOrderId') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_customers_billing_account_id_trgm
	ON customers USING gin (billing_account_id gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_billing_provider_customers_external_customer_id_trgm
	ON provider_customers USING gin (external_customer_id gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_billing_purchases_transaction_id_trgm
	ON purchases USING gin (transaction_id gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_billing_purchases_original_transaction_id_trgm
	ON purchases USING gin (original_transaction_id gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_external_subscription_id_trgm
	ON subscriptions USING gin (external_subscription_id gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_latest_transaction_id_trgm
	ON subscriptions USING gin (latest_transaction_id gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_billing_entitlements_entitlement_key_trgm
	ON entitlements USING gin (entitlement_key gin_trgm_ops);

CREATE TABLE IF NOT EXISTS checkout_requests (
 selected_currency TEXT,
 paid_currency TEXT,
 currency_released_at TIMESTAMPTZ,
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
	store_product_id UUID REFERENCES store_products(id) ON DELETE RESTRICT,
	provider TEXT NOT NULL CHECK (provider = 'stripe'),
	provider_account_id TEXT,
	idempotency_key TEXT NOT NULL CHECK (
		char_length(idempotency_key) BETWEEN 1 AND 200
	),
	request_hash TEXT NOT NULL CHECK (char_length(request_hash) = 64),
	status TEXT NOT NULL DEFAULT 'creating' CHECK (status IN ('creating', 'created')),
	external_session_id TEXT,
	session_url TEXT,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	plan_version_id BIGINT,
	requested_quantities JSONB NOT NULL DEFAULT '{}'::jsonb,
	requested_addon_plan_version_ids BIGINT[] NOT NULL DEFAULT '{}',
	CONSTRAINT checkout_requests_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT checkout_requests_project_customer_fk
		FOREIGN KEY (project_id, customer_id)
		REFERENCES customers(project_id, id)
		ON DELETE CASCADE,
	CONSTRAINT checkout_requests_project_store_product_fk
		FOREIGN KEY (project_id, store_product_id)
		REFERENCES store_products(project_id, id),
	CONSTRAINT checkout_requests_target_check CHECK (
		(store_product_id IS NOT NULL AND plan_version_id IS NULL)
		OR (store_product_id IS NULL AND plan_version_id IS NOT NULL)
	),
	CONSTRAINT checkout_requests_quantities_check CHECK (
		jsonb_typeof(requested_quantities) = 'object'
	)
);

CREATE TABLE IF NOT EXISTS credit_grants (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
	subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
	grant_key TEXT NOT NULL,
	grant_kind TEXT NOT NULL CHECK (grant_kind IN ('monthly', 'upgrade', 'topup')),
	credits INTEGER NOT NULL CHECK (credits > 0),
	expires_at TIMESTAMPTZ,
	plan TEXT,
	source_event_id TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT credit_grants_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT credit_grants_project_customer_fk
		FOREIGN KEY (project_id, customer_id)
		REFERENCES customers(project_id, id)
		ON DELETE CASCADE,
	CONSTRAINT credit_grants_project_subscription_fk
		FOREIGN KEY (project_id, subscription_id)
		REFERENCES subscriptions(project_id, id)
		ON DELETE NO ACTION,
	CONSTRAINT credit_grants_expiry_check CHECK (
		(grant_kind = 'topup' AND expires_at IS NULL AND subscription_id IS NULL)
		OR (grant_kind IN ('monthly', 'upgrade') AND expires_at IS NOT NULL)
	)
);

CREATE TABLE IF NOT EXISTS credit_grant_provider_objects (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	grant_id UUID NOT NULL REFERENCES credit_grants(id) ON DELETE CASCADE,
	provider TEXT NOT NULL CHECK (provider IN ('apple', 'google', 'stripe', 'paddle')),
	provider_object_id TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT credit_grant_provider_objects_project_grant_fk
		FOREIGN KEY (project_id, grant_id)
		REFERENCES credit_grants(project_id, id)
		ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS credit_reversals (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
	grant_id UUID NOT NULL REFERENCES credit_grants(id) ON DELETE RESTRICT,
	reversal_key TEXT NOT NULL,
	reason TEXT NOT NULL CHECK (reason IN ('refund', 'dispute', 'void')),
	expected_credits INTEGER NOT NULL CHECK (expected_credits > 0),
	source_event_id TEXT NOT NULL,
	provider_object_id TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT credit_reversals_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT credit_reversals_project_customer_fk
		FOREIGN KEY (project_id, customer_id)
		REFERENCES customers(project_id, id)
		ON DELETE CASCADE,
	CONSTRAINT credit_reversals_project_grant_fk
		FOREIGN KEY (project_id, grant_id)
		REFERENCES credit_grants(project_id, id)
		ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS billing_invoices (
	ar JSONB NOT NULL DEFAULT '{}'::jsonb,
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
	subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
	external_invoice_id TEXT NOT NULL,
	external_subscription_id TEXT,
	status TEXT NOT NULL,
	amount_paid BIGINT NOT NULL DEFAULT 0 CHECK (amount_paid >= 0),
	-- Cumulative refunds recorded against the payment, in minor units; the writer caps it at amount_paid.
	reversed_amount BIGINT NOT NULL DEFAULT 0 CHECK (reversed_amount >= 0),
	currency TEXT NOT NULL,
	paid_at TIMESTAMPTZ,
	provider_created_at TIMESTAMPTZ NOT NULL,
	last_provider_event_created BIGINT NOT NULL DEFAULT 0,
	raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT billing_invoices_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT billing_invoices_project_customer_fk
		FOREIGN KEY (project_id, customer_id)
		REFERENCES customers(project_id, id)
		ON DELETE CASCADE,
	CONSTRAINT billing_invoices_project_subscription_fk
		FOREIGN KEY (project_id, subscription_id)
		REFERENCES subscriptions(project_id, id)
		ON DELETE NO ACTION
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_checkout_requests_idempotency
	ON checkout_requests (project_id, customer_id, idempotency_key);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_checkout_requests_session
	ON checkout_requests (project_id, provider, external_session_id)
	WHERE external_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_checkout_requests_customer_created
	ON checkout_requests (customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_billing_checkout_requests_store_product_id
	ON checkout_requests (store_product_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_credit_grants_key
	ON credit_grants (project_id, grant_key);

CREATE INDEX IF NOT EXISTS idx_billing_credit_grants_customer_created
	ON credit_grants (customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_billing_credit_grants_subscription_id
	ON credit_grants (subscription_id)
	WHERE subscription_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_credit_grant_provider_object
	ON credit_grant_provider_objects (project_id, provider, provider_object_id);

CREATE INDEX IF NOT EXISTS idx_billing_credit_grant_provider_objects_grant_id
	ON credit_grant_provider_objects (grant_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_credit_reversals_key
	ON credit_reversals (project_id, reversal_key);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_credit_reversals_first_grant
	ON credit_reversals (project_id, grant_id);

CREATE INDEX IF NOT EXISTS idx_billing_credit_reversals_customer_created
	ON credit_reversals (customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_billing_credit_reversals_grant_id
	ON credit_reversals (grant_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_invoices_external
	ON billing_invoices (project_id, external_invoice_id);

CREATE INDEX IF NOT EXISTS idx_billing_invoices_customer_created
	ON billing_invoices (customer_id, provider_created_at DESC);

CREATE INDEX IF NOT EXISTS idx_billing_invoices_subscription_id
	ON billing_invoices (subscription_id)
	WHERE subscription_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_last_provider_event
	ON subscriptions (project_id, provider, last_provider_event_created);

CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_plan_version
	ON subscriptions (plan_version_id)
	WHERE plan_version_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_entity
	ON subscriptions (project_id, entity_id, status)
	WHERE entity_id IS NOT NULL;

-- Outbound domain events. A merchant registers HTTPS endpoints per project instance and picks the
-- event types each receives. A billing fact writes its event in its own transaction, and only while
-- an enabled endpoint subscribes to the type; the delivery worker then fans the event out to one
-- delivery per subscribed endpoint, each with its own retry state.
CREATE TABLE IF NOT EXISTS webhook_endpoints (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	url TEXT NOT NULL CHECK (char_length(url) BETWEEN 9 AND 2048),
	description TEXT CHECK (description IS NULL OR char_length(description) BETWEEN 1 AND 500),
	-- Empty means every event type.
	event_types TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(event_types) <= 64),
	enabled BOOLEAN NOT NULL DEFAULT true,
	disabled_reason TEXT CHECK (disabled_reason IN ('operator', 'failing')),
	-- The signing secret, sealed with the deployment key. Its generation is part of the sealing
	-- context, so a rotation moves the current envelope to `previous_secret_envelope` unchanged.
	secret_generation INTEGER NOT NULL DEFAULT 1 CHECK (secret_generation >= 1),
	secret_envelope JSONB NOT NULL CHECK (jsonb_typeof(secret_envelope) = 'object'),
	previous_secret_envelope JSONB CHECK (
		previous_secret_envelope IS NULL OR jsonb_typeof(previous_secret_envelope) = 'object'
	),
	previous_secret_expires_at TIMESTAMPTZ,
	-- The idempotency key of the last rotation, so a retried rotation does not replace a secret
	-- nobody received.
	rotation_key TEXT COLLATE "C" CHECK (rotation_key IS NULL OR char_length(rotation_key) BETWEEN 1 AND 255),
	-- Since when every delivery to the endpoint has failed; a success clears it.
	failing_since TIMESTAMPTZ,
	created_by TEXT NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 200),
	idempotency_key TEXT COLLATE "C" NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 255),
	request_hash TEXT COLLATE "C" NOT NULL CHECK (char_length(request_hash) = 64),
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT webhook_endpoints_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT webhook_endpoints_idempotency_unique UNIQUE (project_id, idempotency_key),
	CONSTRAINT webhook_endpoints_disabled_check CHECK ((disabled_reason IS NULL) = enabled),
	CONSTRAINT webhook_endpoints_previous_secret_check CHECK (
		(previous_secret_envelope IS NULL) = (previous_secret_expires_at IS NULL)
	)
);

CREATE TABLE IF NOT EXISTS domain_events (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	-- The billing account the event is about, when it is about one; erasure deletes its events.
	customer_id UUID,
	type TEXT NOT NULL CHECK (
		char_length(type) <= 100 AND type ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$'
	),
	-- Names the fact, so recording the same fact again is a no-op.
	source_key TEXT COLLATE "C" NOT NULL CHECK (char_length(source_key) BETWEEN 1 AND 500),
	data JSONB NOT NULL CHECK (jsonb_typeof(data) = 'object'),
	occurred_at TIMESTAMPTZ NOT NULL,
	-- Set once the event has been fanned out to its endpoints' deliveries.
	dispatched_at TIMESTAMPTZ,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT domain_events_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT domain_events_source_unique UNIQUE (project_id, source_key),
	CONSTRAINT domain_events_project_customer_fk FOREIGN KEY (project_id, customer_id)
		REFERENCES customers(project_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
	id UUID PRIMARY KEY DEFAULT uuidv7(),
	project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
	event_id UUID NOT NULL,
	endpoint_id UUID NOT NULL,
	status TEXT NOT NULL DEFAULT 'pending' CHECK (
		status IN ('pending', 'processing', 'succeeded', 'failed')
	),
	attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
	next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	locked_at TIMESTAMPTZ,
	locked_by TEXT,
	last_error TEXT CHECK (last_error IS NULL OR char_length(last_error) <= 1000),
	last_status_code INTEGER CHECK (last_status_code IS NULL OR last_status_code BETWEEN 100 AND 599),
	last_attempt_at TIMESTAMPTZ,
	delivered_at TIMESTAMPTZ,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	CONSTRAINT webhook_deliveries_project_id_id_unique UNIQUE (project_id, id),
	CONSTRAINT webhook_deliveries_event_endpoint_unique UNIQUE (project_id, event_id, endpoint_id),
	CONSTRAINT webhook_deliveries_project_event_fk FOREIGN KEY (project_id, event_id)
		REFERENCES domain_events(project_id, id) ON DELETE CASCADE,
	CONSTRAINT webhook_deliveries_project_endpoint_fk FOREIGN KEY (project_id, endpoint_id)
		REFERENCES webhook_endpoints(project_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_billing_domain_events_undispatched
	ON domain_events (created_at)
	WHERE dispatched_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_billing_domain_events_project_created
	ON domain_events (project_id, created_at);

CREATE INDEX IF NOT EXISTS idx_billing_domain_events_created
	ON domain_events (created_at);

CREATE INDEX IF NOT EXISTS idx_billing_domain_events_customer_id
	ON domain_events (customer_id)
	WHERE customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_webhook_deliveries_due
	ON webhook_deliveries (next_attempt_at, created_at)
	WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_billing_webhook_deliveries_stale
	ON webhook_deliveries (locked_at, created_at)
	WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_billing_webhook_deliveries_project
	ON webhook_deliveries (project_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_billing_webhook_deliveries_endpoint
	ON webhook_deliveries (project_id, endpoint_id, created_at DESC, id DESC);
