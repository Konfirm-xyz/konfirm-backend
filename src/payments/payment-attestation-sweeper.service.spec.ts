import { PaymentAttestationService } from './payment-attestation.service';
import { PaymentAttestationSweeperService, toBaseAccountAddress } from './payment-attestation-sweeper.service';
import { pool } from '../db/pool';
import { Mailer } from '../mail/mailer';
import { Account, MuxedAccount } from '@stellar/stellar-sdk';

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

// Unit tests for PaymentAttestationSweeperService's choice of attestation
// address (issue #540). The attested address must be the one the payment was
// actually sent to (payments.muxed_address), never the merchant's current
// payout address, which can change between payment and (retried) attestation.
// Postgres and the on-chain attest() are mocked; the Stellar SDK is real.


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
    const muxed = new MuxedAccount(new Account(PAID_TO_A, '0'), '42').accountId();
    expect(muxed.startsWith('M')).toBe(true);
    dueRows = [dueRow(muxed)];

    await sweeper.sweep();

    expect(attest).toHaveBeenCalledTimes(1);
    expect(attest.mock.calls[0][0].merchantAddress).toBe(PAID_TO_A);
  });

  it('leaves a plain G-address unchanged', () => {
    expect(toBaseAccountAddress(PAID_TO_A)).toBe(PAID_TO_A);
  });
});

// #459: a failed attempt must release its claim, otherwise the row sits out
// the full CLAIM_STALE_AFTER window instead of retrying at its backoff time.
describe('PaymentAttestationSweeperService.recordFailure', () => {
  it('clears attestation_claimed_at along with the backoff fields', async () => {
    const query = pool.query as unknown as jest.Mock;
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
    const sweeper = new PaymentAttestationSweeperService({} as PaymentAttestationService, {} as Mailer);

    await sweeper['recordFailure']({ id: 'p1', attestation_failure_count: 0 } as never, 'rpc timeout');

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('attestation_claimed_at = NULL');
    expect(params[0]).toBe('p1');
    expect(params[1]).toBe(1);
  });
});
