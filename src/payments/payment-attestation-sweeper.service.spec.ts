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
