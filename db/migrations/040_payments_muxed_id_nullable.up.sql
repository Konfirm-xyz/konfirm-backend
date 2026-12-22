-- 040_payments_muxed_id_nullable.up.sql
--
-- A payment with no session memo (or a memo id above BIGINT range) is real
-- money that arrived, so the reconciler now records it instead of dropping
-- it (issue #494). It has no session, so muxed_id is NULL and the verdict
-- holds it as flag_reason 'no_session'.
--
-- The payments_muxed_id_idx unique index still holds for every row with a
-- session: Postgres treats NULLs as distinct in unique indexes, so
-- memo-less rows never conflict with each other.

ALTER TABLE payments ALTER COLUMN muxed_id DROP NOT NULL;
