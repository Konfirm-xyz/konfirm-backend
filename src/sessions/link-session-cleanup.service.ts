import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { pool } from '../db/pool';
import { runCronJob } from '../observability/cron-job';

// A link_sessions row is written on every public reserve call, including ones
// that are never paid (page reloads, bots, abandoned checkouts). 30 days is
// far longer than any real checkout takes (the hasPendingSession window is 3
// minutes), so an unpaid reservation this old is abandoned. Trade-off: a
// payment that arrives after this TTL finds no session and is held as
// 'no_session' by the reconciler. Rows that have a matching payment are never
// deleted, so paid sessions keep resolving their link_id indefinitely. Fixes #544.
export const LINK_SESSION_TTL_DAYS = 30;

// Rows deleted per statement, so a large backlog never holds a long write lock.
const BATCH_SIZE = 1000;

@Injectable()
export class LinkSessionCleanupService {
  private readonly logger = new Logger(LinkSessionCleanupService.name);

  // Daily, off-peak. Each batch is idempotent, so overlapping runs across
  // replicas are harmless.
  @Cron('30 3 * * *')
  async sweep(): Promise<number> {
    const pruned = await runCronJob('link-session-cleanup', this.logger, async () => {
      let total = 0;
      for (;;) {
        const { rowCount } = await pool.query(
          `DELETE FROM link_sessions
           WHERE id IN (
             SELECT ls.id FROM link_sessions ls
             WHERE ls.created_at < NOW() - ($1 * INTERVAL '1 day')
               AND NOT EXISTS (
                 SELECT 1 FROM payments p
                 WHERE p.merchant_id = ls.merchant_id AND p.muxed_id = ls.muxed_id
               )
             LIMIT $2
           )`,
          [LINK_SESSION_TTL_DAYS, BATCH_SIZE],
        );
        const deleted = rowCount ?? 0;
        total += deleted;
        if (deleted < BATCH_SIZE) break;
      }
      if (total > 0) {
        this.logger.log(`pruned ${total} expired unpaid link_sessions`);
      }
      return total;
    });
    return pruned ?? 0;
  }
}
