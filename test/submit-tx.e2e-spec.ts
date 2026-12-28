import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { Account, Horizon, Keypair, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { AppModule } from '../src/app.module';
import { pool } from '../src/db/pool';
import { MAILER } from '../src/mail/mailer';
import { NETWORK_PASSPHRASE } from '../src/common/stellar-network';
import { WithdrawalsService } from '../src/withdrawals/withdrawals.service';

// The routes the frontend posts a wallet-signed XDR to. Horizon is stubbed
// (no network); Postgres is the throwaway test DB.
describe('POST /withdrawals/submit-tx and /deposits/submit-tx (e2e)', () => {
  let app: INestApplication;
  const stamp = Date.now();
  const merchantKey = Keypair.random();
  const otherKey = Keypair.random();
  const anchor = Keypair.random().publicKey();
  const emails = [`submit-a-${stamp}@example.com`, `submit-b-${stamp}@example.com`];
  let cookieA: string;
  let cookieB: string;
  let seq = 1000;
  const originalFaucet = process.env.ENABLE_TESTNET_FAUCET;
  let submitSpy: jest.SpyInstance;

  const cookieOf = (res: request.Response) => (res.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
  const http = () => request(app.getHttpServer());
  const sign = (xdr: string, kp: Keypair) => {
    const tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE) as Transaction;
    tx.sign(kp);
    return tx.toXDR();
  };

  beforeAll(async () => {
    jest.spyOn(Horizon.Server.prototype, 'loadAccount').mockImplementation(async (id: string) => {
      const acct = new Account(id, String(seq++));
      return Object.assign(acct, { balances: [] }) as never;
    });
    submitSpy = jest
      .spyOn(Horizon.Server.prototype, 'submitTransaction')
      .mockImplementation(async (tx) => ({ hash: Buffer.from((tx as Transaction).hash()).toString('hex'), ledger: 7 }) as never);
    jest.spyOn(WithdrawalsService.prototype, 'getStatus').mockImplementation(async () => ({
      status: 'pending_user_transfer_start',
      amount_in: '12.5',
      withdraw_anchor_account: anchor,
      withdraw_memo: '123456',
      withdraw_memo_type: 'id',
    }));

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MAILER)
      .useValue({ send: async () => undefined })
      .compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    await app.init();
    const signup = async (email: string, kp: Keypair) =>
      cookieOf(
        await http()
          .post('/auth/signup')
          .send({ email, password: 'submit-tx-pass-1', name: 'Submit', stellar_base_address: kp.publicKey() })
          .expect(201),
      );
    cookieA = await signup(emails[0], merchantKey);
    cookieB = await signup(emails[1], otherKey);
  });

  afterAll(async () => {
    if (originalFaucet === undefined) delete process.env.ENABLE_TESTNET_FAUCET;
    else process.env.ENABLE_TESTNET_FAUCET = originalFaucet;
    jest.restoreAllMocks();
    await pool.query('DELETE FROM merchants WHERE email = ANY($1::text[])', [emails]);
    await app.close();
  });

  beforeEach(() => submitSpy.mockClear());

  const prepareWithdrawal = async (cookie: string) =>
    (
      await http()
        .post('/withdrawals/prepare-payment')
        .set('Cookie', cookie)
        .send({ currency: 'XLM', token: 'anchor-jwt', id: 'anchor-tx-1' })
        .expect((r) => expect(r.status).toBeLessThan(300))
    ).body.xdr as string;

  it('requires a session for /withdrawals/submit-tx', async () => {
    await http().post('/withdrawals/submit-tx').send({ transaction: 'AAAA' }).expect(401);
  });

  it('relays the prepared cash-out once and returns its hash', async () => {
    const xdr = await prepareWithdrawal(cookieA);
    const signedXdr = sign(xdr, merchantKey);
    const res = await http().post('/withdrawals/submit-tx').set('Cookie', cookieA).send({ transaction: signedXdr }).expect(200);
    const expected = Buffer.from((TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE) as Transaction).hash()).toString('hex');
    expect(res.body).toEqual({ hash: expected, ledger: 7 });
    expect(submitSpy).toHaveBeenCalledTimes(1);
    await http().post('/withdrawals/submit-tx').set('Cookie', cookieA).send({ transaction: signedXdr }).expect(409);
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it("refuses another merchant's prepared cash-out", async () => {
    const xdr = await prepareWithdrawal(cookieA);
    await http().post('/withdrawals/submit-tx').set('Cookie', cookieB).send({ transaction: sign(xdr, merchantKey) }).expect(400);
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it('refuses a transaction the server never prepared, and malformed bodies', async () => {
    const forged = new TransactionBuilder(new Account(merchantKey.publicKey(), '1'), { fee: '100', networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation((await import('@stellar/stellar-sdk')).Operation.payment({ destination: otherKey.publicKey(), asset: (await import('@stellar/stellar-sdk')).Asset.native(), amount: '999' }))
      .setTimeout(60)
      .build();
    await http().post('/withdrawals/submit-tx').set('Cookie', cookieA).send({ transaction: sign(forged.toXDR(), merchantKey) }).expect(400);
    await http().post('/withdrawals/submit-tx').set('Cookie', cookieA).send({ transaction: 'not base64 !!' }).expect(400);
    await http().post('/withdrawals/submit-tx').set('Cookie', cookieA).send({}).expect(400);
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it('hides /deposits/submit-tx when the testnet faucet is off', async () => {
    delete process.env.ENABLE_TESTNET_FAUCET;
    await http().post('/deposits/submit-tx').send({ transaction: 'AAAA' }).expect(404);
  });

  it('relays a prepared testnet transfer once', async () => {
    process.env.ENABLE_TESTNET_FAUCET = 'true';
    const from = Keypair.random();
    const prep = await http()
      .post('/deposits/transfer-payment')
      .send({ from: from.publicKey(), to: otherKey.publicKey(), currency: 'XLM', amount: '2' })
      .expect((r) => expect(r.status).toBeLessThan(300));
    const signedXdr = sign(prep.body.xdr, from);
    const res = await http().post('/deposits/submit-tx').send({ transaction: signedXdr }).expect(200);
    expect(res.body.hash).toMatch(/^[0-9a-f]{64}$/);
    await http().post('/deposits/submit-tx').send({ transaction: signedXdr }).expect(409);
    // A cash-out prepared for a merchant can't be pushed through the open faucet route.
    const wxdr = await prepareWithdrawal(cookieA);
    await http().post('/deposits/submit-tx').send({ transaction: sign(wxdr, merchantKey) }).expect(400);
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });
});
