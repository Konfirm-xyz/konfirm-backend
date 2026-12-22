import { Logger } from '@nestjs/common';
import type { AdminNotification } from './admin-notifications.service';

/**
 * Runs one notification source so a failure cannot take down the whole feed.
 * On error it logs the source name and returns a single synthetic critical
 * notification making the gap visible to the operator.
 */
export async function safeSource(
  logger: Logger,
  name: string,
  fn: () => Promise<AdminNotification[]>,
): Promise<AdminNotification[]> {
  try {
    return await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(`notification source ${name} failed: ${message}`);
    return [
      {
        id: `source-unavailable-${name}`,
        type: 'facilitator',
        severity: 'critical',
        title: `Notification source ${name} unavailable`,
        detail: `The ${name} query failed (${message}); the feed is incomplete.`,
        link: '/admin/notifications',
        created_at: new Date().toISOString(),
      },
    ];
  }
}
