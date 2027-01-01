-- When the merchant proved control of stellar_base_address by signing a
-- server-issued challenge with that account's key (SEP-53 signed message).
-- NULL means not verified. Cleared whenever the payout address changes.
--
-- Numbered 065 rather than 064: another in-flight branch already uses 064.
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS address_verified_at TIMESTAMPTZ NULL;

-- At most one merchant can hold a verified claim on an address. Unverified
-- rows sharing an address are still allowed (existing accounts keep working).
CREATE UNIQUE INDEX IF NOT EXISTS merchants_verified_address_uniq
  ON merchants (stellar_base_address)
  WHERE address_verified_at IS NOT NULL;

-- Payment attribution and the signup/address-change checks look merchants up
-- by address.
CREATE INDEX IF NOT EXISTS merchants_stellar_base_address_idx
  ON merchants (stellar_base_address);
