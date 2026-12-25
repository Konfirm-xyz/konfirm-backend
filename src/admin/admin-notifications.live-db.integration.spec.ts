import { pool } from '../db/pool';
import { AdminNotificationsService } from './admin-notifications.service';

// Live-DB check of every notification source's SQL against the migrated schema.
// Skips cleanly unless TEST_DATABASE_URL is set (no database available).
const describeLive = process.env.TEST_DATABASE_URL ? describe : describe.skip;

describeLive('AdminNotificationsService sources (live Postgres)', () => {
  const service = new AdminNotificationsService();
  const sources = [
    'settlementFailures',
    'disputedPayments',
    'stuckWithdrawals',
    'blockedAddresses',
    'staleAttestations',
    'facilitatorHalt',
  ] as const;

  afterAll(async () => {
    await pool.end();
  });

  it.each(sources)('%s() runs against the real schema and resolves to an array', async (name) => {
    const rows = await (service as unknown as Record<string, () => Promise<unknown[]>>)[name]();
    expect(Array.isArray(rows)).toBe(true);
  });

  it('list() resolves to an array end-to-end', async () => {
    const rows = await service.list();
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.some((n) => n.id.startsWith('source-unavailable-'))).toBe(false);
  });
});
