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
    // Stand-ins for reconciler rows: [asset, usd, fx, net_amount_raw, n].
    // Rows 1-2 are legacy (net_amount_raw NULL, recorded before migration 063).
    // Row 3/4 are the drift case: 1.25 XLM at 0.1234567 USD/XLM stores net_usdc
    // 0.1543209 (NUMERIC(18,7) rounds 0.154320875), and dividing that back out
    // gives 1.2500002 — what merchants saw before the exact column existed.
    const rows: Array<[string, string, string | null, string | null, string]> = [
      ['XLM', '1.88469375', '1.507755', null, '1'],
      ['USDC', '10', null, null, '2'],
      ['XLM', '0.1543209', '0.1234567', '1.2500000', '3'],
      ['XLM', '0.1543209', '0.1234567', null, '4'],
      ['USDC', '10', null, '10.0000000', '5'],
      ['EURC', '0.0000001', '1.08', '0.0000001', '6'],
    ];
    for (const [asset, usd, fx, raw, n] of rows) {
      await pool.query(
        `INSERT INTO payments (merchant_id, muxed_id, muxed_address, payer_address, asset_code,
            amount_usdc, fee_usdc, net_usdc, fx_rate_to_usd, net_amount_raw, channel, status, paging_token, tx_hash, ledger_sequence)
         SELECT id, $2::bigint, $3, $3, $4, $5::numeric, 0, $5::numeric, $6::numeric, $9::numeric, 'hosted_checkout', 'paid', $7, $8, 1
         FROM merchants WHERE email = $1`,
        [email, `8100000000000000${n}`, address, asset, usd, fx, `amt-paging-${stamp}-${n}`, `amt-tx-${stamp}-${n}`, raw],
      );
    }
  });

  afterAll(async () => {
    await pool.query('DELETE FROM payments WHERE merchant_id IN (SELECT id FROM merchants WHERE email = $1)', [email]);
    await pool.query('DELETE FROM merchants WHERE email = $1', [email]);
    await app.close();
  });

  type Row = { muxed_id: string; asset_code: string; net_amount: string; net_usdc: string; fx_rate_to_usd: string | null };
  const byMuxed = async (): Promise<Record<string, Row>> => {
    const res = await request(app.getHttpServer()).get('/payments/mine').set('Cookie', cookie).expect(200);
    return Object.fromEntries(res.body.map((p: Row) => [String(p.muxed_id).slice(-1), p]));
  };

  it('legacy rows (no net_amount_raw) fall back to the USD value divided back out', async () => {
    const rows = await byMuxed();
    expect(rows['1'].net_amount).toBe('1.2500000');
    expect(Number(rows['1'].net_usdc)).toBeCloseTo(1.88469375, 7);
    expect(rows['1'].fx_rate_to_usd).toBe('1.507755');
    expect(Number(rows['2'].net_amount)).toBe(10);
    expect(rows['2'].fx_rate_to_usd).toBeNull();
    // The drift the stored column exists to remove, kept visible for legacy rows.
    expect(rows['4'].net_amount).toBe('1.2500002');
  });

  it('returns the stored on-chain amount exactly when the reconciler recorded it', async () => {
    const rows = await byMuxed();
    expect(rows['3'].net_amount).toBe('1.2500000');
    expect(rows['3'].net_usdc).toBe('0.1543209'); // USD equivalent unchanged
    expect(rows['5'].net_amount).toBe('10.0000000');
    expect(rows['5'].fx_rate_to_usd).toBeNull();
    expect(rows['6'].net_amount).toBe('0.0000001'); // one stroop survives
  });

  it('rejects an oversized net_amount_raw at the column', async () => {
    const ins = (raw: string, n: string) =>
      pool.query(
        `INSERT INTO payments (merchant_id, muxed_id, muxed_address, payer_address, asset_code,
            amount_usdc, fee_usdc, net_usdc, net_amount_raw, channel, status, paging_token, tx_hash, ledger_sequence)
         SELECT id, $2::bigint, $3, $3, 'XLM', 1, 0, 1, $4::numeric, 'hosted_checkout', 'paid', $5, $5, 1
         FROM merchants WHERE email = $1 RETURNING net_amount_raw::text AS raw`,
        [email, `8100000000000000${n}`, address, raw, `amt-bad-${stamp}-${n}`],
      );
    // int64 stroops max fits; one integer digit more overflows NUMERIC(19,7).
    await expect(ins('922337203685.4775807', '7')).resolves.toMatchObject({ rows: [{ raw: '922337203685.4775807' }] });
    await expect(ins('9223372036854.0000000', '8')).rejects.toThrow(/numeric field overflow/);
  });

  it('still requires a session', async () => {
    await request(app.getHttpServer()).get('/payments/mine').expect(401);
  });
});
