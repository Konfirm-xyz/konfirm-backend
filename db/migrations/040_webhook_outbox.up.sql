-- Idempotency and outbox tracking for payment webhook events (issue #475).
ALTER TABLE payments
    ADD COLUMN IF NOT EXISTS webhook_enqueued_status TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_deliveries_payment_event
    ON webhook_deliveries (payment_id, event)
    WHERE payment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payments_webhook_pending
    ON payments (created_at)
    WHERE status IN ('paid', 'held', 'disputed')
      AND webhook_enqueued_status IS DISTINCT FROM status;
