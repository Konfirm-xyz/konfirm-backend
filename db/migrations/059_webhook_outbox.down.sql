DROP INDEX IF EXISTS idx_payments_webhook_pending;
DROP INDEX IF EXISTS idx_webhook_deliveries_payment_event;
ALTER TABLE payments DROP COLUMN IF EXISTS webhook_enqueued_status;
