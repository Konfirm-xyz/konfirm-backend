import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { pool } from '../db/pool';
import { isUuid } from '../common/numeric-validation';
import { assertLinkPayable } from '../common/payable-link';

@Injectable()
export class SessionsService {
  // Whether the payer's own session has landed. Deliberately narrow: this
  // says "received" and gives that payment's amount and tx hash. It does not
  // expose status or flags, and it never reveals any other payment.
  async statusFor(linkId: string, muxedId: string) {
    if (!isUuid(linkId)) throw new NotFoundException('session not found');
    const { rows } = await pool.query(
      `SELECT p.amount_usdc, p.net_amount_raw::text AS net_amount, p.asset_code, p.tx_hash, p.created_at
       FROM link_sessions ls
       LEFT JOIN payments p ON p.merchant_id = ls.merchant_id AND p.muxed_id = ls.muxed_id
         -- The session's own payment; extra sends to the same address are
         -- recorded separately as 'duplicate_session' (migration 026).
         AND p.flag_reason IS DISTINCT FROM 'duplicate_session'
       WHERE ls.link_id = $1 AND ls.muxed_id = $2`,
      [linkId, muxedId],
    );
    if (rows.length === 0) throw new NotFoundException('session not found');
    const row = rows[0];
    if (!row.tx_hash) return { confirmed: false, payment: null };
    return {
      confirmed: true,
      payment: {
        // amount_usdc is the USD equivalent (leg * fx rate), not asset units.
        // net_amount is the exact on-chain leg in asset_code units (migration
        // 063); null on payments recorded before that column existed.
        amount_usdc: row.amount_usdc,
        net_amount: row.net_amount ?? null,
        asset_code: row.asset_code,
        tx_hash: row.tx_hash,
        created_at: row.created_at,
      },
    };
  }

  // Reserves the client-derived muxed_id against this Link, so the reconciler
  // can resolve link_id later without a second endpoint ever existing. This
  // performs NO compliance screening. Payer screening currently happens in
  // PaymentsService.isPayerAllowed() during prepareTx, before any XDR is built.
  // TODO: the §1 design expects screening at this server round trip in the
  // real build; move or duplicate the check here once that design is settled.
  async reserve(linkId: string, muxedId: string) {
    if (!isUuid(linkId)) throw new NotFoundException('link not found');
    const link = await pool.query(
      `SELECT l.id, l.merchant_id, l.active, l.expires_at, m.status AS merchant_status,
              m.stellar_base_address
       FROM links l JOIN merchants m ON m.id = l.merchant_id
       WHERE l.id = $1`,
      [linkId],
    );
    if (link.rows.length === 0) throw new NotFoundException('link not found');
    // Same active / expiry / suspended-merchant rules as
    // PaymentsService.loadPayableLink(), so a session can't be reserved
    // against a link that could never be paid.
    assertLinkPayable(link.rows[0]);

    const merchantId = link.rows[0].merchant_id;
    const address: string | null = link.rows[0].stellar_base_address;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // The reconciler attributes a payment by (payout address, muxed id),
      // and more than one merchant row can carry the same address. An id
      // reserved by any merchant at this address is taken, so a payment maps
      // to exactly one session. The lock serializes reservations per address
      // so two concurrent requests can't both pass the check.
      if (address) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`link_sessions:${address}`]);
        const taken = await client.query(
          `SELECT 1 FROM merchants m
           JOIN link_sessions ls ON ls.merchant_id = m.id AND ls.muxed_id = $2
           WHERE m.stellar_base_address = $1
           LIMIT 1`,
          [address, muxedId],
        );
        if (taken.rows.length > 0) {
          throw new ConflictException('muxed_id already reserved — client should regenerate the nonce');
        }
      }
      const { rows } = await client.query(
        `INSERT INTO link_sessions (link_id, merchant_id, muxed_id)
         VALUES ($1, $2, $3)
         RETURNING id, link_id, merchant_id, muxed_id, created_at`,
        [linkId, merchantId, muxedId],
      );
      await client.query('COMMIT');
      return rows[0];
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => undefined);
      // UNIQUE(merchant_id, muxed_id) — the collision this catches is the
      // one pressure-tested in the redesign memo: astronomically unlikely
      // at 64-bit random-nonce scale, but if it ever fires the correct
      // response is "pick a new nonce," never a silent overwrite of
      // someone else's reservation.
      if (err.code === '23505') {
        throw new ConflictException('muxed_id already reserved for this merchant — client should regenerate the nonce');
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
