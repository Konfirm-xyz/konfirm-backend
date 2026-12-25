import type { Logger } from '@nestjs/common';
import { captureException } from './sentry';

// Wraps the body of an @Cron entrypoint. A thrown error is logged and reported
// to Sentry (tagged with the job name) instead of being swallowed by the
// cron library, so failures of money-moving jobs page someone. Resolves to
// undefined on failure; never rethrows.
export async function runCronJob<T>(
  name: string,
  logger: Logger,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    logger.error(`${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    captureException(err, { tags: { cron: name } });
    return undefined;
  }
}
