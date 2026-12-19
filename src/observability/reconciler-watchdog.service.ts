import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { pool } from '../db/pool';
import { captureException, captureMessage } from './sentry';

// How long a merchant's poll loop can go without a heartbeat before we call it
// stalled. Real payments aren't visible on the dashboard while it's stalled
// (docs/RUNBOOK.md §4), so this is the one failure that makes money look like
// it never arrived.
export const RECONCILER_STALL_MINUTES = 10;

// Liveness is judged per active merchant from its `heartbeat:<id>` row, which
// the reconciler stamps after every successful poll. The cursor can't be used
// for this: it only moves when a payment is processed, so an idle merchant
// looks identical to a wedged one. A merchant with no heartbeat yet is aged
// from its own updated_at (set when it became active), so a just-activated
// merchant gets the grace window while the reconciler picks it up.
@Injectable()
export class ReconcilerWatchdogService {
  private readonly logger = new Logger(ReconcilerWatchdogService.name);

  @Cron('*/2 * * * *')
  async check(): Promise<{
    stalled: boolean;
    ageMinutes: number | null;
    spendGuardHalted: boolean;
    failedFeeSettlements: number;
  }> {
    // Caught here like every other @Cron service: an uncaught rejection would
    // fall through to the cron library's bare console.error, skipping pino
    // and Sentry, on the one check meant to raise the alarm.
    try {
      const { rows } = await pool.query(
        `SELECT m.id,
                EXTRACT(EPOCH FROM (NOW() - COALESCE(rs.updated_at, m.updated_at))) / 60 AS age_minutes
           FROM merchants m
           LEFT JOIN reconciler_state rs ON rs.key = 'heartbeat:' || m.id::text
          WHERE m.status = 'active' AND m.stellar_base_address IS NOT NULL`,
      );
      const activeMerchants = rows.length;
      // Oldest heartbeat across all active merchants, for the return value.
      const ageMinutes: number | null =
        activeMerchants === 0 ? null : Math.max(...rows.map((r) => Number(r.age_minutes)));
      const stuck = rows
        .filter((r) => Number(r.age_minutes) > RECONCILER_STALL_MINUTES)
        .map((r) => ({ id: r.id as string, age: Number(r.age_minutes) }));

      const stalled = stuck.length > 0;
      if (stalled) {
        // Name the merchants so one wedged task is visible even when the
        // others are healthy. Capped so a large outage stays a readable alert.
        const named = stuck
          .slice(0, 5)
          .map((s) => `${s.id} (${s.age.toFixed(1)} min)`)
          .join(', ');
        const more = stuck.length > 5 ? ` and ${stuck.length - 5} more` : '';
        const message = `reconciler looks stalled: no poll heartbeat from merchant(s) ${named}${more} of ${activeMerchants} active — payments may not be showing up (see docs/RUNBOOK.md §4)`;
        this.logger.error(message);
        captureMessage(message);
      }

      // Two more operationally-critical signals, surfaced on the same
      // watchdog tick rather than only discoverable by an admin manually
      // checking /admin/facilitator/status or the fee_settlements table.
      const [halt, failures] = await Promise.all([
        pool.query(`SELECT 1 FROM facilitator_state WHERE key = 'halted_at' LIMIT 1`),
        pool.query(`SELECT COUNT(*)::int AS count FROM fee_settlements WHERE status = 'pending' AND submission_error IS NOT NULL`),
      ]);
      const spendGuardHalted = halt.rows.length > 0;
      const failedFeeSettlements: number = failures.rows[0].count;
      if (spendGuardHalted) {
        const message = 'facilitator spend guard is halted; facilitator signing requires manual review (see docs/KEYS.md)';
        this.logger.error(message);
        captureMessage(message);
      }
      if (failedFeeSettlements > 0) {
        const message = `fee settlement submission failures: ${failedFeeSettlements} pending settlement(s) were rejected by Horizon`;
        this.logger.error(message);
        captureMessage(message);
      }
      return { stalled, ageMinutes, spendGuardHalted, failedFeeSettlements };
    } catch (err) {
      this.logger.error(`reconciler watchdog check failed: ${err instanceof Error ? err.message : String(err)}`);
      captureException(err);
      return { stalled: false, ageMinutes: null, spendGuardHalted: false, failedFeeSettlements: 0 };
    }
  }
}
