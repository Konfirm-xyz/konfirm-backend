import { AdminReferralsService } from './admin-referrals.service';
import { MIN_REFERRAL_QUALIFYING_AMOUNT_USDC } from '../referrals/referral-rewards.service';
import { pool } from '../db/pool';

describe('AdminReferralsService.list activated flag (#449)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('only treats paid payments at or above the qualifying amount as activation', async () => {
    const spy = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] } as any);

    await new AdminReferralsService().list(10, 5);

    const [sql, params] = spy.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('p.amount_usdc >= $3');
    expect(params).toEqual([10, 5, MIN_REFERRAL_QUALIFYING_AMOUNT_USDC]);
  });
});
