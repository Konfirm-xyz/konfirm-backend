import { ReferralRewardsService } from './referral-rewards.service';

jest.mock('../db/pool', () => ({ pool: { connect: jest.fn(), query: jest.fn() } }));
import { pool } from '../db/pool';

// Unit-level check with a fake transactional client (not a live Postgres run).
describe('ReferralRewardsService.sweep per-referral transactions (#454)', () => {
  it('rolls back a failing referral and still processes the next one', async () => {
    const mailer = { send: jest.fn().mockResolvedValue(undefined) };
    const service = new ReferralRewardsService(mailer as never);
    const statements: string[] = [];
    let claims = 0;
    const makeClient = () => ({
      release: jest.fn(),
      query: jest.fn(async (sql: string) => {
        statements.push(sql.trim().split(/\s+/)[0]);
        if (sql.includes('UPDATE referrals')) {
          claims += 1;
          if (claims === 1) return { rows: [{ id: 'r1', referrer_id: 'm1' }] };
          if (claims === 2) return { rows: [{ id: 'r2', referrer_id: 'm2' }] };
          return { rows: [] };
        }
        if (sql.includes('referrer_reward_count = referrer_reward_count + 1')) {
          if (claims === 1) throw new Error('transient db error');
          return { rows: [{ fee_bps: 100, new_count: 1, current_expires_at: null }] };
        }
        if (sql.includes('promo_fee_bps')) return { rows: [{ promo_fee_bps: 50, promo_expires_at: new Date() }] };
        return { rows: [] };
      }),
    });
    (pool.connect as jest.Mock).mockImplementation(async () => makeClient());
    (pool.query as jest.Mock).mockResolvedValue({ rows: [] });

    await service.sweep();

    expect(statements).toContain('ROLLBACK'); // referral r1 rolled back, not left granted
    expect(statements.filter((s) => s === 'COMMIT').length).toBe(2); // r2 granted + final empty claim
    expect(claims).toBe(3); // sweep continued past the failure
  });
});
