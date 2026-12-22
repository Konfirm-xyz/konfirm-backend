-- Revert 040_payments_muxed_id_nullable. Fails if any memo-less payments
-- (muxed_id IS NULL) exist; those must be reviewed and handled by hand
-- first, not deleted by this migration.
ALTER TABLE payments ALTER COLUMN muxed_id SET NOT NULL;
