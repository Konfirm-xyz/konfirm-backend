import { AdminStatsService } from './admin-stats.service';
import { pool } from '../db/pool';

describe('AdminStatsService volume figures (#450)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('restricts today and daily payment aggregates to paid payments', async () => {
    const sqls: string[] = [];
    jest.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
      sqls.push(sql);
      if (sql.includes('FROM payments WHERE')) return { rows: [{ count: 1, net_usdc: '10' }] };
      return { rows: [{ count: 0 }] };
    }) as any);

    await new AdminStatsService().get();

    const paymentQueries = sqls.filter((s) => /FROM payments/.test(s));
    expect(paymentQueries).toHaveLength(2);
    for (const sql of paymentQueries) expect(sql).toContain("status = 'paid'");
  });
});
