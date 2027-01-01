DROP INDEX IF EXISTS merchants_stellar_base_address_idx;
DROP INDEX IF EXISTS merchants_verified_address_uniq;
ALTER TABLE merchants DROP COLUMN IF EXISTS address_verified_at;
