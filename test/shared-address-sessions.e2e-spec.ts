import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { pool } from '../src/db/pool';

// More than one merchant can register the same payout address. The reconciler
// attributes a payment by (address, muxed id) to the session that reserved it
// (reconciler/src/store.rs payment_owner), so a muxed id must be reserved at
// most once per address, across merchants, or a payment would map to two
// sessions.
describe('session reservation at a shared payout address (e2e)', () => {
  let app: INestApplication;
  const stamp = Date.now();
  const emails = [`shared-a-${stamp}@example.com`, `shared-b-${stamp}@example.com`, `shared-c-${stamp}@example.com`];
  const shared = 'GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB';
  const other = 'GDIET4T37N35XU4FY52RMR4Z653WYFITEHGIJXN4VEQTDYR5JSURJDPL';
  // Unique per run so a leftover row from an aborted run can't collide.
  const muxed = (n: number) => String(7_100_000_000_000_000_000n + BigInt(stamp % 1_000_000) * 100n + BigInt(n));
  const links: Record<'a' | 'b' | 'c', string> = { a: '', b: '', c: '' };

  async function merchantWithLink(email: string, address: string): Promise<string> {
    const http = app.getHttpServer();
    const signup = await request(http)
      .post('/auth/signup')
      .send({ email, password: 'correct horse', name: 'Shared Address', stellar_base_address: address })
      .expect(201);
    const cookie = signup.headers['set-cookie'][0].split(';')[0];
    const link = await request(http)
      .post('/links')
      .set('Cookie', cookie)
      .send({ amount_usdc: '5', currency: 'USDC', description: 'shared address' })
      .expect(201);
    return link.body.id;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    await app.init();
    links.a = await merchantWithLink(emails[0], shared);
    links.b = await merchantWithLink(emails[1], shared);
    links.c = await merchantWithLink(emails[2], other);
  });

  afterAll(async () => {
    for (const table of ['payments', 'link_sessions', 'links']) {
      await pool.query(`DELETE FROM ${table} WHERE merchant_id IN (SELECT id FROM merchants WHERE email = ANY($1))`, [emails]);
    }
    await pool.query('DELETE FROM merchants WHERE email = ANY($1)', [emails]);
    await app.close();
    await pool.end();
  });

  it('refuses an id another merchant at the same address already reserved', async () => {
    const http = app.getHttpServer();
    await request(http).post(`/links/${links.b}/sessions`).send({ muxed_id: muxed(1) }).expect(201);
    await request(http).post(`/links/${links.a}/sessions`).send({ muxed_id: muxed(1) }).expect(409);

    const { rows } = await pool.query(
      `SELECT m.email FROM link_sessions ls JOIN merchants m ON m.id = ls.merchant_id WHERE ls.muxed_id = $1`,
      [muxed(1)],
    );
    expect(rows.map((r) => r.email)).toEqual([emails[1]]);
  });

  it('still refuses the same id twice for one merchant', async () => {
    await request(app.getHttpServer()).post(`/links/${links.b}/sessions`).send({ muxed_id: muxed(1) }).expect(409);
  });

  it('lets a merchant at a different address use the same id', async () => {
    await request(app.getHttpServer()).post(`/links/${links.c}/sessions`).send({ muxed_id: muxed(1) }).expect(201);
  });

  it('lets exactly one of two concurrent reservations of one id at a shared address win', async () => {
    const http = app.getHttpServer();
    const results = await Promise.all([
      request(http).post(`/links/${links.a}/sessions`).send({ muxed_id: muxed(2) }),
      request(http).post(`/links/${links.b}/sessions`).send({ muxed_id: muxed(2) }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM link_sessions WHERE muxed_id = $1', [muxed(2)]);
    expect(rows[0].n).toBe(1);
  });

  it('confirms the newer merchant\'s session from a payment recorded under that merchant', async () => {
    const http = app.getHttpServer();
    await request(http).post(`/links/${links.b}/sessions`).send({ muxed_id: muxed(3) }).expect(201);
    await request(http).get(`/links/${links.b}/sessions/${muxed(3)}`).expect(200, { confirmed: false, payment: null });

    // Stands in for the reconciler, which attributes by session (see the
    // reconciler's store::db_tests for the attribution itself).
    await pool.query(
      `INSERT INTO payments (merchant_id, link_id, muxed_id, muxed_address, payer_address,
          asset_code, amount_usdc, fee_usdc, net_usdc, channel, status, paging_token, tx_hash, ledger_sequence, net_amount_raw)
       SELECT ls.merchant_id, ls.link_id, ls.muxed_id, $2, $3, 'USDC', 5, 0, 5, 'hosted_checkout', 'paid', $4, $5, 1, 5
       FROM link_sessions ls WHERE ls.link_id = $1 AND ls.muxed_id = $6`,
      [links.b, shared, other, `shared-paging-${stamp}`, `shared-tx-${stamp}`, muxed(3)],
    );
    const res = await request(http).get(`/links/${links.b}/sessions/${muxed(3)}`).expect(200);
    expect(res.body.confirmed).toBe(true);
    expect(res.body.payment.tx_hash).toBe(`shared-tx-${stamp}`);
  });
});
