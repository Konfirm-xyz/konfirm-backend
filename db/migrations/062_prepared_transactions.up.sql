-- Transactions the server built for a user to sign (cash-out payment to the
-- anchor, testnet transfer). The submit-tx routes relay a signed envelope to
-- Horizon only if its hash matches a row here: the hash covers source,
-- sequence, fee, time bounds, memo and every operation, so the server never
-- relays anything it did not build itself. submitted_at makes submission
-- single-use (double-submit is refused).
CREATE TABLE IF NOT EXISTS prepared_transactions (
    tx_hash       TEXT PRIMARY KEY CHECK (tx_hash ~ '^[0-9a-f]{64}$'),
    kind          TEXT NOT NULL CHECK (kind IN ('withdrawal', 'deposit_transfer')),
    merchant_id   UUID REFERENCES merchants(id) ON DELETE CASCADE,
    source        TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at    TIMESTAMPTZ NOT NULL,
    submitted_at  TIMESTAMPTZ,
    result_hash   TEXT,
    last_error    TEXT
);
CREATE INDEX IF NOT EXISTS prepared_transactions_expires_idx ON prepared_transactions (expires_at);
