import { AuthService } from './auth.service';
import { pool } from '../db/pool';

describe('AuthService.myReferrals email masking (#440)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('never returns a raw referred-merchant email', async () => {
    jest
      .spyOn(pool, 'query')
      .mockResolvedValueOnce({ rows: [{ referral_code: 'ABC', promo_fee_bps: null }] } as any)
      .mockResolvedValueOnce({
        rows: [{ name: 'Shop', email: 'alice@example.com', created_at: 'x', activated: false }],
      } as any);
    const svc = Object.create(AuthService.prototype) as AuthService;
    const out = await svc.myReferrals('m1');
    expect(out.referrals).toEqual([
      { name: 'Shop', email: 'a***@example.com', created_at: 'x', activated: false },
    ]);
    expect(JSON.stringify(out)).not.toContain('alice@example.com');
  });
});
