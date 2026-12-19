import { BadRequestException, Injectable } from '@nestjs/common';
import { pool } from '../db/pool';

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

  async rewind(merchantId: string, target: string) {
    const key = `${MERCHANT_CURSOR_KEY_PREFIX}${merchantId}`;
    const { rows } = await pool.query(`SELECT value FROM reconciler_state WHERE key = $1`, [key]);
    const current = rows[0]?.value ?? 'now';
    assertNotForward(current, target);

    // Upsert, not UPDATE: a plain UPDATE on a missing row matches nothing and
    // would report success while changing nothing — the exact silent failure
    // this endpoint was meant to prevent.
    const { rows: updated } = await pool.query(
      `INSERT INTO reconciler_state (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = NOW()
       RETURNING value, updated_at`,
      [key, target],
    );
    return { merchant_id: merchantId, key, previous: current, ...updated[0] };
  }
}
