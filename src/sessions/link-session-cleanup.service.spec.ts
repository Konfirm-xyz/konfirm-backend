import { randomUUID } from 'node:crypto';
import { pool } from '../db/pool';
import { LinkSessionCleanupService, LINK_SESSION_TTL_DAYS } from './link-session-cleanup.service';

// Real Postgres (konfirm_test, see test/env.ts). Covers the keep/delete rules
// of the unpaid-session pruner against actual link_sessions and payments rows.
describe('LinkSessionCleanupService (integration, real Postgres)', () => {
  const cleanup = new LinkSessionCleanupService();
  const merchantIds: string[] = [];
  const oldAge = `${LINK_SESSION_TTL_DAYS + 1} days`;

  async function seedMerchantAndLink(): Promise<{ merchantId: string; linkId: string }> {
    const merchantId = randomUUID();
    await pool.query(
      `INSERT INTO merchants (id, email, password_hash, name, stellar_base_address)
       VALUES ($1, $2, 'test', 'test', 'GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB')`,
      [merchantId, `${merchantId}@example.test`],
    );
    merchantIds.push(merchantId);
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO links (merchant_id, amount_usdc) VALUES ($1, 5) RETURNING id`,
      [merchantId],
    );
    return { merchantId, linkId: rows[0].id };
  }

  // Inserts a session and backdates it by `age` (a Postgres interval string).
  async function seedSession(
    merchantId: string,
    linkId: string,
    muxedId: number,
    age: string | null,
  ): Promise<void> {
    await pool.query(
      `INSERT INTO link_sessions (link_id, merchant_id, muxed_id, created_at)
       VALUES ($1, $2, $3, NOW() - COALESCE($4::interval, INTERVAL '0 seconds'))`,
      [linkId, merchantId, muxedId, age],
    );
  }

  async function sessionExists(merchantId: string, muxedId: number): Promise<boolean> {
    const { rows } = await pool.query(
      `SELECT 1 FROM link_sessions WHERE merchant_id = $1 AND muxed_id = $2`,
      [merchantId, muxedId],
    );
    return rows.length > 0;
  }

  async function seedPayment(merchantId: string, muxedId: number): Promise<void> {
    await pool.query(
      `INSERT INTO payments (merchant_id, muxed_id, muxed_address, payer_address,
          asset_code, amount_usdc, fee_usdc, net_usdc, channel, status,
          paging_token, tx_hash, ledger_sequence, created_at)
       VALUES ($1, $2, 'G...', 'G...', 'USDC', 1, 0, 1, 'hosted_checkout', 'paid',
          $3, $4, 1, NOW() - INTERVAL '40 days')`,
      [merchantId, muxedId, `link-session-${randomUUID()}`, `tx-${randomUUID()}`],
    );
  }

  afterAll(async () => {
    if (merchantIds.length > 0) {
      await pool.query('DELETE FROM payments WHERE merchant_id = ANY($1)', [merchantIds]);
      await pool.query('DELETE FROM link_sessions WHERE merchant_id = ANY($1)', [merchantIds]);
      await pool.query('DELETE FROM links WHERE merchant_id = ANY($1)', [merchantIds]);
      await pool.query('DELETE FROM merchants WHERE id = ANY($1)', [merchantIds]);
    }
    await pool.end();
  });

  it('deletes old unpaid sessions and keeps fresh and paid ones', async () => {
    const { merchantId, linkId } = await seedMerchantAndLink();
    const base = Math.floor(Math.random() * 1e12);
    const oldUnpaid = base + 1;
    const oldPaid = base + 2;
    const freshUnpaid = base + 3;

    await seedSession(merchantId, linkId, oldUnpaid, oldAge);
    await seedSession(merchantId, linkId, oldPaid, oldAge);
    await seedPayment(merchantId, oldPaid);
    await seedSession(merchantId, linkId, freshUnpaid, null);

    await cleanup.sweep();

    expect(await sessionExists(merchantId, oldUnpaid)).toBe(false);
    expect(await sessionExists(merchantId, oldPaid)).toBe(true);
    expect(await sessionExists(merchantId, freshUnpaid)).toBe(true);
  });

  it('prunes more than one batch of old unpaid sessions', async () => {
    const { merchantId, linkId } = await seedMerchantAndLink();
    await pool.query(
      `INSERT INTO link_sessions (link_id, merchant_id, muxed_id, created_at)
       SELECT $1, $2, g, NOW() - ($3 || ' days')::interval
       FROM generate_series(1, 1001) AS g`,
      [linkId, merchantId, String(LINK_SESSION_TTL_DAYS + 1)],
    );

    const pruned = await cleanup.sweep();

    // Global count: other old unpaid rows in konfirm_test may also be pruned.
    expect(pruned).toBeGreaterThanOrEqual(1001);
    const { rows } = await pool.query(
      `SELECT 1 FROM link_sessions WHERE merchant_id = $1`,
      [merchantId],
    );
    expect(rows).toHaveLength(0);
  });
});
