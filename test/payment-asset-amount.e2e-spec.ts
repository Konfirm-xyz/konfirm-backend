import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { pool } from '../src/db/pool';

// GET /payments/mine must let the dashboard show what the merchant actually
// received in the asset they asked for. For XLM/EURC the *_usdc columns hold a
// USD equivalent (reconciler multiplies by fx_rate_to_usd), so labelling
// net_usdc with asset_code showed "1.88 XLM" for a 1.25 XLM payment.
describe('payments/mine asset amounts (e2e)', () => {
  let app: INestApplication;
  const stamp = Date.now();
  const email = `asset-amt-${stamp}@example.com`;
  const address = 'GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB';
  let cookie: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    await app.init();
    const res = await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ email, password: 'correct horse', name: 'Asset Merchant', stellar_base_address: address })
      .expect(201);
    cookie = res.headers['set-cookie'][0].split(';')[0];
    // Stand-ins for reconciler rows: 1.25 XLM at 1.507755 USD/XLM, and 10 USDC (no fx).
    const rows: Array<[string, string, string | null, string]> = [
      ['XLM', '1.88469375', '1.507755', '1'],
      ['USDC', '10', null, '2'],
    ];
    for (const [asset, usd, fx, n] of rows) {
      await pool.query(
        `INSERT INTO payments (merchant_id, muxed_id, muxed_address, payer_address, asset_code,
            amount_usdc, fee_usdc, net_usdc, fx_rate_to_usd, channel, status, paging_token, tx_hash, ledger_sequence)
         SELECT id, $2::bigint, $3, $3, $4, $5::numeric, 0, $5::numeric, $6::numeric, 'hosted_checkout', 'paid', $7, $8, 1
         FROM merchants WHERE email = $1`,
        [email, `8100000000000000${n}`, address, asset, usd, fx, `amt-paging-${stamp}-${n}`, `amt-tx-${stamp}-${n}`],
      );
    }
  });

  afterAll(async () => {
    await pool.query('DELETE FROM payments WHERE merchant_id IN (SELECT id FROM merchants WHERE email = $1)', [email]);
    await pool.query('DELETE FROM merchants WHERE email = $1', [email]);
    await app.close();
  });

  it('returns net_amount in asset units next to the USD-equivalent columns', async () => {
    const res = await request(app.getHttpServer()).get('/payments/mine').set('Cookie', cookie).expect(200);
    const byAsset = Object.fromEntries(res.body.map((p: { asset_code: string }) => [p.asset_code, p]));
    expect(byAsset.XLM.net_amount).toBe('1.2500000');
    expect(Number(byAsset.XLM.net_usdc)).toBeCloseTo(1.88469375, 7);
    expect(byAsset.XLM.fx_rate_to_usd).toBe('1.507755');
    expect(Number(byAsset.USDC.net_amount)).toBe(10);
    expect(byAsset.USDC.fx_rate_to_usd).toBeNull();
  });

  it('still requires a session', async () => {
    await request(app.getHttpServer()).get('/payments/mine').expect(401);
  });
});
