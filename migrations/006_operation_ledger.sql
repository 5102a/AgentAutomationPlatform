-- Durable operation ledger for authorised side effects.
-- Amounts are integer minor units only. Every amount column is bigint and the
-- JavaScript boundary rejects values outside Number.MAX_SAFE_INTEGER.
CREATE TABLE ledger_budgets (
    account text PRIMARY KEY CHECK (length(account) BETWEEN 1 AND 200),
    cap_minor bigint NOT NULL
        CHECK (cap_minor >= 0 AND cap_minor <= 9007199254740991),
    reserved_minor bigint NOT NULL DEFAULT 0
        CHECK (reserved_minor >= 0 AND reserved_minor <= 9007199254740991),
    spent_minor bigint NOT NULL DEFAULT 0
        CHECK (spent_minor >= 0 AND spent_minor <= 9007199254740991),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (reserved_minor + spent_minor <= cap_minor)
);

-- Authorisation ids are versioned by the caller. A grant is immutable apart
-- from revocation; changing subject, action, scope or account requires a new
-- versioned id.
CREATE TABLE ledger_authorizations (
    authorization_id text PRIMARY KEY CHECK (length(authorization_id) BETWEEN 1 AND 200),
    subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
    action text NOT NULL CHECK (length(action) BETWEEN 1 AND 200),
    scope text NOT NULL CHECK (length(scope) BETWEEN 1 AND 1000),
    budget_account text NOT NULL REFERENCES ledger_budgets(account) ON DELETE RESTRICT,
    revoked boolean NOT NULL DEFAULT false,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (revoked = (revoked_at IS NOT NULL))
);

CREATE INDEX ledger_authorizations_subject
    ON ledger_authorizations(subject, action, budget_account);

-- One stable request key maps to one operation. The fingerprint covers the
-- authorization, subject, action/scope, budget account and amount so a replay
-- with different parameters is rejected instead of silently rewritten.
CREATE TABLE ledger_operations (
    idempotency_key text PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 1 AND 200),
    fingerprint text NOT NULL CHECK (length(fingerprint) = 64),
    authorization_id text NOT NULL REFERENCES ledger_authorizations(authorization_id) ON DELETE RESTRICT,
    subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
    action text NOT NULL CHECK (length(action) BETWEEN 1 AND 200),
    scope text NOT NULL CHECK (length(scope) BETWEEN 1 AND 1000),
    budget_account text NOT NULL REFERENCES ledger_budgets(account) ON DELETE RESTRICT,
    amount_minor bigint NOT NULL
        CHECK (amount_minor > 0 AND amount_minor <= 9007199254740991),
    cap_minor bigint NOT NULL
        CHECK (cap_minor >= 0 AND cap_minor <= 9007199254740991),
    status text NOT NULL DEFAULT 'reserved'
        CHECK (status IN ('reserved','dispatching','unknown','succeeded','released')),
    external_request_id text UNIQUE CHECK (external_request_id IS NULL OR length(external_request_id) BETWEEN 1 AND 500),
    receipt_id text CHECK (receipt_id IS NULL OR length(receipt_id) BETWEEN 1 AND 500),
    settled_minor bigint
        CHECK (settled_minor IS NULL OR (settled_minor >= 0 AND settled_minor <= 9007199254740991)),
    reason text,
    event_seq int NOT NULL DEFAULT 0 CHECK (event_seq >= 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (status IN ('reserved','released') OR external_request_id IS NOT NULL)
);

CREATE INDEX ledger_operations_budget
    ON ledger_operations(budget_account, status);
CREATE INDEX ledger_operations_status
    ON ledger_operations(status, created_at);

-- Authoritative external receipts. A receipt id can settle at most one
-- operation; duplicate identical receipts are idempotent at the service layer,
-- conflicting receipts are rejected.
CREATE TABLE ledger_receipts (
    external_receipt_id text PRIMARY KEY CHECK (length(external_receipt_id) BETWEEN 1 AND 500),
    idempotency_key text NOT NULL REFERENCES ledger_operations(idempotency_key) ON DELETE RESTRICT,
    outcome text NOT NULL CHECK (outcome IN ('succeeded','failed')),
    amount_minor bigint NOT NULL
        CHECK (amount_minor >= 0 AND amount_minor <= 9007199254740991),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX ledger_receipts_operation
    ON ledger_receipts(idempotency_key, created_at);

-- Append-only evidence for reservations, dispatches, unknown states and
-- settlements. The operation row owns the cursor so commit order is stable.
CREATE TABLE ledger_events (
    idempotency_key text NOT NULL REFERENCES ledger_operations(idempotency_key) ON DELETE CASCADE,
    seq int NOT NULL CHECK (seq > 0),
    kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 100),
    data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (idempotency_key, seq)
);
