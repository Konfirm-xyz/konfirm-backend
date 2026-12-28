import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PoolClient } from 'pg';
import { pool } from '../db/pool';
import { assertPublicUrl, safePost, UnsafeUrlError } from '../common/ssrf-guard';

// Merchant-configurable webhooks (issue #248).
//
// Two responsibilities, deliberately in one service because they share the
// signing format:
//   1. CRUD for a merchant's single webhook endpoint (URL + HMAC secret).
//   2. Enqueueing and delivering signed events on payment status transitions.
//
// Delivery is outbox-shaped: `enqueue` only writes a `webhook_deliveries` row
// (cheap, inside the caller's request), and `deliverDue` — called by the
// sweeper — does the HTTP work. A merchant's slow or dead endpoint therefore
// never blocks an admin status change or a reconciler write.

export type WebhookEvent = 'payment.paid' | 'payment.held' | 'payment.disputed';

const EVENT_FOR_STATUS: Record<string, WebhookEvent> = {
  paid: 'payment.paid',
  held: 'payment.held',
  disputed: 'payment.disputed',
};

// Retry schedule: 5 attempts over roughly an hour, then give up and leave the
// row 'failed' for a human to inspect. Webhooks are notifications, not the
// source of truth — the payment row is — so a permanently dead endpoint must
// not retry forever.
const MAX_ATTEMPTS = 5;
const BACKOFF_SECONDS = [30, 120, 600, 1800, 3600];
const DELIVERY_TIMEOUT_MS = 10_000;
const BATCH_SIZE = 20;

export interface WebhookConfig {
  id: string;
  merchant_id: string;
  url: string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

interface DueDelivery {
  id: string;
  merchant_id: string;
  event: WebhookEvent;
  payload: unknown;
  attempts: number;
  url: string;
  secret: string;
}

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  // --- Configuration ---

  async get(merchantId: string): Promise<WebhookConfig | null> {
    const { rows } = await pool.query<WebhookConfig>(
      `SELECT id, merchant_id, url, enabled, created_at, updated_at
       FROM merchant_webhooks WHERE merchant_id = $1`,
      [merchantId],
    );
    return rows[0] ?? null;
  }

  // Upsert: a merchant has exactly one endpoint, so "configure" is idempotent
  // rather than a create-then-conflict dance. A secret is generated only on
  // first configure (insert) or when explicitly rotated, and is returned only
  // when created, explicitly provided, or rotated; reads and partial updates
  // never echo or overwrite it.
  async upsert(
    merchantId: string,
    input: { url: string; secret?: string; enabled?: boolean; rotate_secret?: boolean },
  ): Promise<WebhookConfig & { secret?: string }> {
    const explicitOrRotatedSecret =
      input.secret ?? (input.rotate_secret ? randomBytes(32).toString('hex') : null);
    const insertSecret = explicitOrRotatedSecret ?? randomBytes(32).toString('hex');
    // Resolve now so a merchant pointing at a private or unresolvable host
    // gets a clear error at configure time. Delivery re-checks at connect
    // time (DNS can change after this).
    try {
      await assertPublicUrl(input.url);
    } catch (err) {
      if (err instanceof UnsafeUrlError) throw new BadRequestException(err.message);
      throw err;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existingRes = await client.query<{ url: string; enabled: boolean }>(
        'SELECT url, enabled FROM merchant_webhooks WHERE merchant_id = $1 FOR UPDATE',
        [merchantId],
      );
      const existing = existingRes.rows[0];

      const { rows } = await client.query<WebhookConfig & { secret: string; inserted: boolean }>(
        `INSERT INTO merchant_webhooks (merchant_id, url, secret, enabled)
         VALUES ($1, $2, $4, COALESCE($5, TRUE))
         ON CONFLICT (merchant_id) DO UPDATE
           SET url = EXCLUDED.url,
               secret = COALESCE($3, merchant_webhooks.secret),
               enabled = COALESCE($5, merchant_webhooks.enabled),
               updated_at = NOW()
         RETURNING id, merchant_id, url, secret, enabled, created_at, updated_at, (xmax = 0) AS inserted`,
        [merchantId, input.url, explicitOrRotatedSecret, insertSecret, input.enabled ?? null],
      );
      const { inserted, secret, ...config } = rows[0];

      // Deliveries queued for an endpoint that is now off, or that now points
      // somewhere else, must not be sent to the new destination.
      if (!config.enabled || (existing && existing.url !== config.url)) {
        await this.failPendingDeliveries(client, merchantId);
      }

      await client.query('COMMIT');
      if (inserted || explicitOrRotatedSecret !== null) {
        return { ...config, secret };
      }
      return config;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async rotateSecret(merchantId: string): Promise<WebhookConfig & { secret: string }> {
    const secret = randomBytes(32).toString('hex');
    const { rows } = await pool.query<WebhookConfig & { secret: string }>(
      `UPDATE merchant_webhooks
       SET secret = $2, updated_at = NOW()
       WHERE merchant_id = $1
       RETURNING id, merchant_id, url, secret, enabled, created_at, updated_at`,
      [merchantId, secret],
    );
    if (!rows[0]) throw new NotFoundException('no webhook configured');
    return rows[0];
  }

  async remove(merchantId: string): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rowCount } = await client.query('DELETE FROM merchant_webhooks WHERE merchant_id = $1', [merchantId]);
      if (!rowCount) {
        throw new NotFoundException('no webhook configured');
      }
      await this.failPendingDeliveries(client, merchantId);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async failPendingDeliveries(client: PoolClient, merchantId: string): Promise<void> {
    await client.query(
      `UPDATE webhook_deliveries
       SET status = 'failed', last_error = 'endpoint disabled'
       WHERE merchant_id = $1 AND status = 'pending'`,
      [merchantId],
    );
  }

  // --- Events ---

  // Called after a payment's status has actually changed. No-ops when the
  // merchant has no enabled endpoint, so the common case costs one indexed
  // lookup and nothing else.
  async enqueuePaymentEvent(paymentId: string, status: string): Promise<void> {
    const event = EVENT_FOR_STATUS[status];
    if (!event) return;

    const { rows } = await pool.query<{
      merchant_id: string;
      amount_usdc: string;
      asset_code: string;
      payer_address: string | null;
      tx_hash: string | null;
      created_at: Date;
    }>(
      `SELECT p.merchant_id, p.amount_usdc, p.asset_code, p.payer_address, p.tx_hash, p.created_at
       FROM payments p
       JOIN merchant_webhooks w ON w.merchant_id = p.merchant_id AND w.enabled
       WHERE p.id = $1`,
      [paymentId],
    );
    const payment = rows[0];
    if (!payment) return;

    const payload = {
      event,
      payment_id: paymentId,
      merchant_id: payment.merchant_id,
      status,
      amount_usdc: payment.amount_usdc,
      asset_code: payment.asset_code,
      payer_address: payment.payer_address,
      tx_hash: payment.tx_hash,
      created_at: payment.created_at,
    };

    await pool.query(
      `INSERT INTO webhook_deliveries (merchant_id, payment_id, event, payload)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (payment_id, event) WHERE payment_id IS NOT NULL DO NOTHING`,
      [payment.merchant_id, paymentId, event, JSON.stringify(payload)],
    );
  }

  // Outbox producer for payments written or updated outside the API request
  // path (e.g. by the Rust reconciler). Idempotent via both the
  // webhook_enqueued_status watermark on payments and the unique index on
  // webhook_deliveries(payment_id, event).
  async enqueuePendingPaymentEvents(limit = 100): Promise<number> {
    const { rows } = await pool.query<{ id: string; status: string }>(
      `SELECT id, status
       FROM payments
       WHERE status IN ('paid', 'held', 'disputed')
         AND webhook_enqueued_status IS DISTINCT FROM status
       ORDER BY created_at ASC
       LIMIT $1`,
      [limit],
    );
    for (const row of rows) {
      await this.enqueuePaymentEvent(row.id, row.status);
      await pool.query(
        `UPDATE payments SET webhook_enqueued_status = $2 WHERE id = $1 AND status = $2`,
        [row.id, row.status],
      );
    }
    return rows.length;
  }

  // --- Delivery ---

  // Drains due deliveries. Each row is claimed with a conditional UPDATE so
  // two api replicas sweeping at once can't both POST the same event.
  async deliverDue(): Promise<void> {
    const { rows } = await pool.query<DueDelivery>(
      `SELECT d.id, d.merchant_id, d.event, d.payload, d.attempts, w.url, w.secret
       FROM webhook_deliveries d
       JOIN merchant_webhooks w ON w.merchant_id = d.merchant_id AND w.enabled
       WHERE d.status = 'pending' AND d.next_attempt_at <= NOW()
       ORDER BY d.next_attempt_at ASC
       LIMIT $1`,
      [BATCH_SIZE],
    );

    for (const row of rows) {
      const claimed = await pool.query(
        `UPDATE webhook_deliveries SET attempts = attempts + 1
         WHERE id = $1 AND status = 'pending'
         RETURNING attempts`,
        [row.id],
      );
      if (!claimed.rowCount) continue;
      const attempts = claimed.rows[0].attempts as number;

      try {
        await this.post(row.url, row.secret, row.event, row.payload, row.id);
        await pool.query(
          `UPDATE webhook_deliveries SET status = 'delivered', delivered_at = NOW(), last_error = NULL
           WHERE id = $1`,
          [row.id],
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const exhausted = attempts >= MAX_ATTEMPTS;
        const delay = BACKOFF_SECONDS[Math.min(attempts - 1, BACKOFF_SECONDS.length - 1)];
        await pool.query(
          `UPDATE webhook_deliveries
           SET status = $2, last_error = $3, next_attempt_at = NOW() + ($4 * INTERVAL '1 second')
           WHERE id = $1`,
          [row.id, exhausted ? 'failed' : 'pending', message.slice(0, 500), delay],
        );
        this.logger.warn(`webhook ${row.id} (${row.event}) attempt ${attempts} failed: ${message}`);
      }
    }
  }

  // Signature format: `t=<unix seconds>,v1=<hex hmac-sha256 of "t.body">`.
  // The timestamp is inside the signed string so a captured request can't be
  // replayed later with a fresh header — verifiers reject old `t` values.
  private async post(url: string, secret: string, event: WebhookEvent, payload: unknown, deliveryId: string): Promise<void> {
    const body = JSON.stringify(payload);
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

    // safePost pins the connection to an address that passed the public-IP
    // check and never follows redirects: any non-2xx (including 3xx) fails.
    const res = await safePost(
      url,
      {
        'content-type': 'application/json',
        'user-agent': 'konfirm-webhooks/1',
        'x-konfirm-event': event,
        'x-konfirm-delivery': deliveryId,
        'x-konfirm-signature': `t=${timestamp},v1=${signature}`,
      },
      body,
      DELIVERY_TIMEOUT_MS,
    );
    if (res.status < 200 || res.status >= 300) throw new Error(`endpoint returned ${res.status}`);
  }
}

// Exported for the merchant-facing docs and for tests: the exact string a
// receiver must HMAC to verify a delivery.
export function signWebhookPayload(secret: string, timestamp: number, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export function verifyWebhookSignature(secret: string, header: string, body: string, toleranceSeconds = 300): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const timestamp = Number(parts.t);
  if (!Number.isFinite(timestamp)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(signWebhookPayload(secret, timestamp, body), 'hex');
  const given = Buffer.from(parts.v1 ?? '', 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given);
}
