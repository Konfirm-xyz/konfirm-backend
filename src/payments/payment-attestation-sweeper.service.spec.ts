import { PaymentAttestationSweeperService, attestationBackoffMs } from './payment-attestation-sweeper.service';

describe('PaymentAttestationSweeperService', () => {
  let dataSource: { query: jest.Mock };
  let attestation: { attest: jest.Mock };
  let config: { get: jest.Mock };
  let sweeper: PaymentAttestationSweeperService;

  beforeEach(() => {
    dataSource = { query: jest.fn() };
    attestation = { attest: jest.fn() };
    config = { get: jest.fn().mockReturnValue('false') };
    sweeper = new PaymentAttestationSweeperService(
      dataSource as any,
      attestation as any,
      config as any,
    );
  });

  it('clears attestation_claimed_at when recording a failure', async () => {
    dataSource.query
      .mockResolvedValueOnce([{ id: 'p1', payment_id: 'pay-1', attestation_failure_count: 0 }])
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockResolvedValueOnce({ rowCount: 1 });
    attestation.attest.mockRejectedValueOnce(new Error('rpc timeout'));

    await sweeper.doSweep();

    const failureUpdate = dataSource.query.mock.calls[2];
    expect(failureUpdate[0]).toContain('attestation_claimed_at = NULL');
    expect(failureUpdate[1][0]).toBe('p1');
    expect(failureUpdate[1][1]).toBe(1);
    expect(failureUpdate[1][3]).toBe(attestationBackoffMs(1));
  });

  it('excludes rows with a fresh claim in the sweep SELECT', async () => {
    dataSource.query.mockResolvedValueOnce([]);

    await sweeper.doSweep();

    const selectQuery = dataSource.query.mock.calls[0][0];
    expect(selectQuery).toContain(
      'attestation_claimed_at IS NULL OR attestation_claimed_at < NOW() - $1::interval',
    );
  });

  it('retries a failed row on the first sweep after next_attempt_at', async () => {
    dataSource.query
      .mockResolvedValueOnce([{ id: 'p1', payment_id: 'pay-1', attestation_failure_count: 1 }])
      .mockResolvedValueOnce({ rowCount: 1 });
    attestation.attest.mockResolvedValueOnce(undefined);

    await sweeper.doSweep();

    expect(attestation.attest).toHaveBeenCalledWith('pay-1');
    expect(dataSource.query).toHaveBeenCalledTimes(2);
import { Account, MuxedAccount } from '@stellar/stellar-sdk';
import { PaymentAttestationSweeperService, toBaseAccountAddress } from './payment-attestation-sweeper.service';
import { PaymentAttestationService } from './payment-attestation.service';
import { pool } from '../db/pool';

// Unit tests for PaymentAttestationSweeperService's choice of attestation
// address (issue #540). The attested address must be the one the payment was
// actually sent to (payments.muxed_address), never the merchant's current
// payout address, which can change between payment and (retried) attestation.
// Postgres and the on-chain attest() are mocked; the Stellar SDK is real.

jest.mock('../db/pool', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

const PAID_TO_A = 'GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB';
const MERCHANT_NOW_B = 'GDIET4T37N35XU4FY52RMR4Z653WYFITEHGIJXN4VEQTDYR5JSURJDPL';

describe('PaymentAttestationSweeperService', () => {
  let attest: jest.Mock;
  let sweeper: PaymentAttestationSweeperService;
  let dueRows: Array<Record<string, unknown>>;

  beforeEach(() => {
    jest.clearAllMocks();
    dueRows = [];
    const client = {
      query: jest.fn().mockResolvedValue({ rows: [{ locked: true }] }),
      release: jest.fn(),
    };
    (pool.connect as jest.Mock).mockResolvedValue(client);
    (pool.query as jest.Mock).mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT p.id')) return { rows: dueRows };
      if (sql.includes('SET attestation_claimed_at')) return { rowCount: 1, rows: [] };
      return { rowCount: 1, rows: [] };
    });
    attest = jest.fn().mockResolvedValue({ success: true, onchainPaymentId: '1' });
    const attestation = { attest } as unknown as PaymentAttestationService;
    sweeper = new PaymentAttestationSweeperService(attestation, { send: jest.fn() } as never);
  });

  function dueRow(destinationAddress: string) {
    return {
      id: 'payment-1',
      payer_address: 'GDIET4T37N35XU4FY52RMR4Z653WYFITEHGIJXN4VEQTDYR5JSURJDPL',
      muxed_id: '7',
      net_usdc: '5.0000000',
      tx_hash: 'a'.repeat(64),
      destination_address: destinationAddress,
      attestation_failure_count: 0,
    };
  }

  it('attests the address the payment was sent to, not the merchant current payout address', async () => {
    // Payment landed to A. The merchant has since switched payout to B; the
    // sweep must still attest A, and must not read the merchant address at all.
    dueRows = [dueRow(PAID_TO_A)];

    await sweeper.sweep();

    expect(attest).toHaveBeenCalledTimes(1);
    expect(attest.mock.calls[0][0].merchantAddress).toBe(PAID_TO_A);
    expect(attest.mock.calls[0][0].merchantAddress).not.toBe(MERCHANT_NOW_B);
    const selectSql = (pool.query as jest.Mock).mock.calls.find(([sql]) => sql.includes('SELECT p.id'))[0];
    expect(selectSql).not.toContain('stellar_base_address');
  });

  it('reduces a muxed destination to its base G-address before attesting', async () => {
    const muxed = new MuxedAccount(new Account(PAID_TO_A, '0'), '42').toString();
    expect(muxed.startsWith('M')).toBe(true);
    dueRows = [dueRow(muxed)];

    await sweeper.sweep();

    expect(attest).toHaveBeenCalledTimes(1);
    expect(attest.mock.calls[0][0].merchantAddress).toBe(PAID_TO_A);
  });

  it('leaves a plain G-address unchanged', () => {
    expect(toBaseAccountAddress(PAID_TO_A)).toBe(PAID_TO_A);
import { PaymentAttestationService } from './payment-attestation.service';
import { PaymentAttestationSweeperService } from './payment-attestation-sweeper.service';
import { pool } from '../db/pool';
import { Mailer } from '../mail/mailer';

jest.mock('../db/pool', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

describe('PaymentAttestationSweeperService.notifyConfirmed', () => {
  const query = pool.query as unknown as jest.Mock;

  function makeSweeper() {
    const mailer = { send: jest.fn().mockResolvedValue(undefined) };
    const sweeper = new PaymentAttestationSweeperService(
      {} as PaymentAttestationService,
      mailer as unknown as Mailer,
    );
    return { sweeper, mailer };
  }

  beforeEach(() => {
    query.mockReset();
  });

  it('labels a converted (XLM) payment amount as USD, never the paid asset', async () => {
    query.mockResolvedValueOnce({
      rows: [{ email: 'merchant@example.com', amount_usdc: '2.8000000', asset_code: 'XLM', fx_rate_to_usd: '0.28' }],
    });
    const { sweeper, mailer } = makeSweeper();

    await sweeper['notifyConfirmed']('pay-1');

    expect(mailer.send).toHaveBeenCalledTimes(1);
    const mail = mailer.send.mock.calls[0][0];
    expect(mail.subject).toBe('Payment received — 2.8000000 USD');
    expect(mail.subject).not.toContain('XLM');
  });

  it('keeps the asset code for a native USDC payment (no FX rate)', async () => {
    query.mockResolvedValueOnce({
      rows: [{ email: 'merchant@example.com', amount_usdc: '5.0000000', asset_code: 'USDC', fx_rate_to_usd: null }],
    });
    const { sweeper, mailer } = makeSweeper();

    await sweeper['notifyConfirmed']('pay-2');

    expect(mailer.send.mock.calls[0][0].subject).toBe('Payment received — 5.0000000 USDC');
  });
});
