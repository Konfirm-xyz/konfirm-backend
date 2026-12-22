-- Track when the void-reconciliation sweep last checked a payment on-chain, so
-- the sweep rotates through every attested payment instead of re-checking the
-- same oldest rows forever (#458).
ALTER TABLE payments ADD COLUMN IF NOT EXISTS void_checked_at TIMESTAMPTZ;
