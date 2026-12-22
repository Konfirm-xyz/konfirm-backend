import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { pool } from '../db/pool';
import type { AuditHook } from './admin-actions.service';

// docs/RUNBOOK.md §4's most important rule, now enforced in code instead of
// left as tribal knowledge: "never manually set-cursor forward past
// unprocessed payments — that permanently skips real transactions."
function assertNotForward(current: string, target: string): void {
  if (target !== 'now' && !/^\d+$/.test(target)) {
    throw new BadRequestException("cursor must be a Horizon paging token (digits only) or the literal string 'now'");
  }
  if (current === 'now') return; // moving off 'now' to any real position is always backward
  if (target === 'now') {
    throw new BadRequestException("cannot set the cursor to 'now' from a real position — that skips every unprocessed payment since then");
  }
  if (BigInt(target) > BigInt(current)) {
    throw new BadRequestException('cursor can only move backward — this value is ahead of the current position');
  }
}

// `watch-all` (the production entrypoint) stores one row per merchant under
// `cursor:<merchant_id>` (reconciler/src/store.rs). The legacy single `'cursor'`
// row is only read by the old single-merchant `watch` command, so this service
// works exclusively on per-merchant rows.
const MERCHANT_CURSOR_KEY_PREFIX = 'cursor:';

@Injectable()
export class AdminReconcilerService {
  async status() {
    const { rows } = await pool.query(
      `SELECT key, value, updated_at FROM reconciler_state WHERE key LIKE 'cursor:%' ORDER BY key`,
    );
    return rows.map((row) => ({
      merchant_id: String(row.key).slice(MERCHANT_CURSOR_KEY_PREFIX.length),
      key: row.key,
      value: row.value,
      updated_at: row.updated_at,
    }));
  }

  // The audit hook runs in the same transaction as the cursor update so the
  // audit row and the rewind commit or roll back together (#529). Works on the
  // per-merchant `cursor:<id>` row that watch-all actually reads (#520).
  async rewind(
    merchantId: string,
    target: string,
    audit?: AuditHook<{ merchant_id: string; key: string; previous: string; value: string; updated_at: Date }>,
  ) {
    const key = `${MERCHANT_CURSOR_KEY_PREFIX}${merchantId}`;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // FOR UPDATE so two concurrent rewinds can't both pass the backward-only
      // check against the same stale value.
      const { rows } = await client.query(`SELECT value FROM reconciler_state WHERE key = $1 FOR UPDATE`, [key]);
      if (rows.length === 0) {
        // No cursor yet is fine for a real merchant (watch-all starts at 'now'),
        // but never create one for an id that isn't a merchant (#451).
        const merchant = await client.query(`SELECT 1 FROM merchants WHERE id = $1`, [merchantId]);
        if (merchant.rows.length === 0) throw new NotFoundException('merchant not found');
      }
      const current = rows[0]?.value ?? 'now';
      assertNotForward(current, target);

      // Upsert, not UPDATE: a plain UPDATE on a missing row matches nothing and
      // would report success while changing nothing — the exact silent failure
      // this endpoint was meant to prevent.
      const { rows: updated } = await client.query(
        `INSERT INTO reconciler_state (key, value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = NOW()
         RETURNING value, updated_at`,
        [key, target],
      );
      const result = { merchant_id: merchantId, key, previous: current, ...updated[0] };
      if (audit) await audit(client, result);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
