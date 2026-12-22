import { AdminNotificationsService } from './admin-notifications.service';
import { TERMINAL_WITHDRAWAL_STATUSES } from '../common/withdrawal-statuses';
import { pool } from '../db/pool';

describe('AdminNotificationsService SQL matches schema (#442)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('blockedAddresses selects stellar_address', async () => {
    const spy = jest.spyOn(pool, 'query').mockResolvedValue({
      rows: [{ address: 'GABC', created_at: 'x' }],
    } as any);
    const out = await (new AdminNotificationsService() as any).blockedAddresses();
    const sql = spy.mock.calls[0][0] as string;
    expect(sql).toContain('stellar_address');
    expect(out[0].id).toBe('blocked-address-GABC');
  });

  it('stuckWithdrawals queries withdrawal_attempts with terminal statuses', async () => {
    const spy = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] } as any);
    await (new AdminNotificationsService() as any).stuckWithdrawals();
    const [sql, params] = spy.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('withdrawal_attempts');
    expect(sql).not.toMatch(/FROM\s+withdrawals\b/);
    expect(params).toEqual([TERMINAL_WITHDRAWAL_STATUSES]);
  });
});
