import { BeforeApplicationShutdown, Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { pool } from './pool';

// Default drain budget. Kept under the ~10 s a platform typically allows
// between SIGTERM and SIGKILL, so the pool is ended cleanly instead of being
// cut off mid-query.
const DEFAULT_DRAIN_TIMEOUT_MS = 8_000;
const POLL_INTERVAL_MS = 100;

// On SIGTERM (enableShutdownHooks in main.ts) Nest calls these hooks in order:
//   1. beforeApplicationShutdown — stop every @Cron job so no new sweep starts.
//   2. (HTTP server closes)
//   3. onApplicationShutdown — wait, bounded, for checked-out pool clients
//      (i.e. sweeps and requests mid-flight) to be released, then end the pool.
// Sweeps hold a pool client for their whole run, so "no checked-out clients"
// is the in-flight signal; no per-service counter is needed.
@Injectable()
export class PoolShutdownService implements BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly logger = new Logger(PoolShutdownService.name);

  constructor(private readonly schedulerRegistry: SchedulerRegistry) {}

  beforeApplicationShutdown(signal?: string): void {
    const jobs = this.schedulerRegistry.getCronJobs();
    for (const [name, job] of jobs) {
      job.stop();
      this.logger.log(`stopped cron job ${name}${signal ? ` on ${signal}` : ''}`);
    }
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    // The pool is a process-wide singleton that outlives any one Nest app.
    // Only a real process signal (enableShutdownHooks) means the process is
    // going away; a programmatic app.close() — e.g. one test app among
    // several in a jest worker — must not end it for everyone else.
    if (!signal) return;
    const timeoutMs = drainTimeoutMs();
    const deadline = Date.now() + timeoutMs;

    while (checkedOut() > 0 && Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS);
    }
    if (checkedOut() > 0) {
      this.logger.warn(
        `${checkedOut()} pool client(s) still checked out after ${timeoutMs} ms (${signal ?? 'shutdown'}); ending pool anyway`,
      );
    }

    // pool.end() resolves only once every client is released, so it is raced
    // against the remaining budget to keep a stuck client from hanging exit.
    const remaining = Math.max(0, deadline - Date.now());
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, remaining);
    });
    try {
      await Promise.race([pool.end(), timedOut]);
    } finally {
      clearTimeout(timer);
    }
    this.logger.log('database pool ended');
  }
}

function checkedOut(): number {
  return pool.totalCount - pool.idleCount;
}

function drainTimeoutMs(): number {
  const raw = process.env.SHUTDOWN_DRAIN_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_DRAIN_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DRAIN_TIMEOUT_MS;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
