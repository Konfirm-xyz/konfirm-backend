import { BadRequestException, Injectable } from '@nestjs/common';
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

@Injectable()
export class AdminReconcilerService {
  async status() {
    const { rows } = await pool.query(`SELECT value, updated_at FROM reconciler_state WHERE key = 'cursor'`);
    return rows[0] ?? { value: null, updated_at: null };
  }

  // The audit hook runs in the same transaction as the cursor update so the
  // audit row and the rewind commit or roll back together (#529).
  async rewind(target: string, audit?: AuditHook<{ previous: string; value: string; updated_at: Date }>) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`SELECT value FROM reconciler_state WHERE key = 'cursor'`);
      const current = rows[0]?.value ?? 'now';
      assertNotForward(current, target);

      const { rows: updated } = await client.query(
        `UPDATE reconciler_state SET value = $1, updated_at = NOW() WHERE key = 'cursor' RETURNING value, updated_at`,
        [target],
      );
      const result = { previous: current, ...updated[0] };
      if (audit) await audit(client, result);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
