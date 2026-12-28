import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { pool } from '../src/db/pool';
import { MAILER } from '../src/mail/mailer';

describe('DEFAULT_MERCHANT_FEE_BPS at signup (e2e)', () => {
  let app: INestApplication;
  const stamp = Date.now();
  const emails: string[] = [];
  const original = process.env.DEFAULT_MERCHANT_FEE_BPS;
  const stellar = 'GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MAILER)
      .useValue({ send: async () => undefined })
      .compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    await app.init();
  });

  afterAll(async () => {
    if (original === undefined) delete process.env.DEFAULT_MERCHANT_FEE_BPS;
    else process.env.DEFAULT_MERCHANT_FEE_BPS = original;
    await pool.query('DELETE FROM merchants WHERE email = ANY($1::text[])', [emails]);
    await app.close();
  });

  async function signupFee(setting: string | undefined): Promise<number> {
    if (setting === undefined) delete process.env.DEFAULT_MERCHANT_FEE_BPS;
    else process.env.DEFAULT_MERCHANT_FEE_BPS = setting;
    const email = `fee-default-${stamp}-${emails.length}@example.com`;
    emails.push(email);
    await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ email, password: 'fee-default-pass-1', name: 'Fee Default', stellar_base_address: stellar })
      .expect(201);
    const { rows } = await pool.query<{ fee_bps: number }>('SELECT fee_bps FROM merchants WHERE email = $1', [email]);
    return rows[0].fee_bps;
  }

  it('applies the configured default to a new merchant', async () => {
    expect(await signupFee('0')).toBe(0);
    expect(await signupFee('25')).toBe(25);
  });

  it('keeps the historical 10 bps when unset', async () => {
    expect(await signupFee(undefined)).toBe(10);
  });

  it('does not touch existing merchants', async () => {
    const before = await pool.query<{ n: string }>('SELECT COUNT(*) AS n FROM merchants WHERE email = $1 AND fee_bps = 10', [emails[2]]);
    process.env.DEFAULT_MERCHANT_FEE_BPS = '0';
    await signupFee('0');
    const after = await pool.query<{ n: string }>('SELECT COUNT(*) AS n FROM merchants WHERE email = $1 AND fee_bps = 10', [emails[2]]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
    expect(before.rows[0].n).toBe('1');
  });
});
