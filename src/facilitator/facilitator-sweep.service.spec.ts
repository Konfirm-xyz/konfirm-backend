import { Client } from '@stellar/stellar-sdk/contract';
import { pool } from '../db/pool';
import { TREASURY_CONTRACT_ID } from '../common/stellar-network';
import { FacilitatorSweepService } from './facilitator-sweep.service';
import { FacilitatorHalted, FacilitatorSpendCapExceeded, type FacilitatorSpendGuardService } from './facilitator-spend-guard.service';

// The advisory lock runs against real Postgres (konfirm_test, see
// test/env.ts). The USDC balance read, the signer and the transfer itself
// are stubbed, so nothing here touches the network.
jest.mock('@stellar/stellar-sdk/contract', () => {
  const original = jest.requireActual('@stellar/stellar-sdk/contract');
  return { ...original, Client: { ...original.Client, from: jest.fn() } };
});

jest.mock('../common/facilitator-signer', () => ({
  getFacilitatorSigner: jest.fn().mockResolvedValue({ address: 'GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB' }),
  withFacilitatorSubmissionLock: jest.fn((fn: () => Promise<unknown>) => fn()),
}));

// Must match SWEEP_LOCK_KEY in facilitator-sweep.service.ts.
const SWEEP_LOCK_KEY = 402_002;

describe('FacilitatorSweepService', () => {
  const usdc = { balance: jest.fn() };
  const spendGuard = { checkAndRecordSpend: jest.fn(), releaseSpend: jest.fn() };
  const service = new FacilitatorSweepService(spendGuard as unknown as FacilitatorSpendGuardService);
  const originalMin = process.env.FACILITATOR_SWEEP_MIN_USDC_BALANCE;
  let submitTransfer: jest.SpyInstance;

  beforeEach(() => {
    (Client.from as jest.Mock).mockResolvedValue(usdc);
    usdc.balance.mockReset();
    spendGuard.checkAndRecordSpend.mockReset().mockResolvedValue('reservation-1');
    spendGuard.releaseSpend.mockReset().mockResolvedValue(true);
    submitTransfer = jest.spyOn(service as any, 'submitTransfer').mockResolvedValue({ success: true, transaction: 'tx-hash' });
    process.env.FACILITATOR_SWEEP_MIN_USDC_BALANCE = '1';
  });

  afterEach(() => {
    submitTransfer.mockRestore();
    if (originalMin === undefined) delete process.env.FACILITATOR_SWEEP_MIN_USDC_BALANCE;
    else process.env.FACILITATOR_SWEEP_MIN_USDC_BALANCE = originalMin;
  });

  afterAll(async () => {
    await pool.end();
  });

  it('does nothing when no minimum balance is configured', async () => {
    delete process.env.FACILITATOR_SWEEP_MIN_USDC_BALANCE;
    await service.sweep();
    expect(usdc.balance).not.toHaveBeenCalled();
    expect(submitTransfer).not.toHaveBeenCalled();
  });

  it('skips the run while another sweep holds the lock', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [SWEEP_LOCK_KEY]);
      await service.sweep();
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1)', [SWEEP_LOCK_KEY]);
      holder.release();
    }
    expect(usdc.balance).not.toHaveBeenCalled();
    expect(submitTransfer).not.toHaveBeenCalled();
  });

  it('moves nothing when the balance is at or below the minimum', async () => {
    usdc.balance.mockResolvedValue({ result: 10_000_000n }); // exactly 1 USDC
    await service.sweep();
    expect(submitTransfer).not.toHaveBeenCalled();
    expect(spendGuard.checkAndRecordSpend).not.toHaveBeenCalled();
  });

  // The cap is checked and the amount reserved BEFORE anything is signed
  // or sent (#460); a definite failure releases the reservation.
  it('does not submit when the spend guard refuses the amount (over cap)', async () => {
    usdc.balance.mockResolvedValue({ result: 35_000_000n });
    spendGuard.checkAndRecordSpend.mockRejectedValue(new FacilitatorSpendCapExceeded('over cap'));
    await expect(service.sweep()).resolves.toBeUndefined();
    expect(spendGuard.checkAndRecordSpend).toHaveBeenCalledWith(2.5, 'sweep', TREASURY_CONTRACT_ID);
    expect(submitTransfer).not.toHaveBeenCalled();
    expect(spendGuard.releaseSpend).not.toHaveBeenCalled();
  });

  it('does not submit while signing is halted', async () => {
    usdc.balance.mockResolvedValue({ result: 35_000_000n });
    spendGuard.checkAndRecordSpend.mockRejectedValue(new FacilitatorHalted('halted'));
    await expect(service.sweep()).resolves.toBeUndefined();
    expect(submitTransfer).not.toHaveBeenCalled();
  });

  it('does not submit when the guard cannot read spend state (fails closed)', async () => {
    usdc.balance.mockResolvedValue({ result: 35_000_000n });
    spendGuard.checkAndRecordSpend.mockRejectedValue(new Error('db down'));
    await expect(service.sweep()).resolves.toBeUndefined();
    expect(submitTransfer).not.toHaveBeenCalled();
  });

  it('reserves under the cap first, then submits, and keeps the reservation on success', async () => {
    usdc.balance.mockResolvedValue({ result: 35_000_000n });
    await service.sweep();
    expect(spendGuard.checkAndRecordSpend).toHaveBeenCalledWith(2.5, 'sweep', TREASURY_CONTRACT_ID);
    expect(submitTransfer).toHaveBeenCalledWith(expect.any(String), 25_000_000n);
    expect(spendGuard.checkAndRecordSpend.mock.invocationCallOrder[0]).toBeLessThan(submitTransfer.mock.invocationCallOrder[0]);
    expect(spendGuard.releaseSpend).not.toHaveBeenCalled();
  });

  it.each(['sweep_simulation_failed', 'sweep_signing_failed', 'sweep_submission_failed', 'transaction_failed'])(
    'releases the reservation when the transfer definitely failed (%s)',
    async (errorReason) => {
      usdc.balance.mockResolvedValue({ result: 35_000_000n });
      submitTransfer.mockResolvedValue({ success: false, errorReason });
      await expect(service.sweep()).resolves.toBeUndefined();
      expect(spendGuard.releaseSpend).toHaveBeenCalledTimes(1);
      expect(spendGuard.releaseSpend).toHaveBeenCalledWith('reservation-1', expect.stringContaining(errorReason));
    },
  );

  it('releases the reservation when submitTransfer throws before sending', async () => {
    usdc.balance.mockResolvedValue({ result: 35_000_000n });
    submitTransfer.mockRejectedValue(new Error('signer unavailable'));
    await expect(service.sweep()).resolves.toBeUndefined();
    expect(spendGuard.releaseSpend).toHaveBeenCalledWith('reservation-1', expect.stringContaining('signer unavailable'));
  });

  it('keeps the reservation when the outcome is unknown (it may have landed)', async () => {
    usdc.balance.mockResolvedValue({ result: 35_000_000n });
    submitTransfer.mockResolvedValue({
      success: false,
      transaction: 'tx-hash',
      errorReason: 'transaction_timeout',
      outcomeUnknown: true,
    });
    await expect(service.sweep()).resolves.toBeUndefined();
    expect(spendGuard.releaseSpend).not.toHaveBeenCalled();
  });
  it.each([
    ['unknown', 0],
    ['landed', 0],
    ['not_applied', 1],
  ])('after the time bound passes, an unknown outcome resolved as %s releases %i times', async (outcome, releases) => {
    usdc.balance.mockResolvedValue({ result: 35_000_000n });
    submitTransfer.mockResolvedValue({
      success: false,
      transaction: 'tx-hash',
      errorReason: 'transaction_timeout',
      outcomeUnknown: true,
      maxTime: 1_800_000_000,
    });
    const confirm = jest.spyOn(service as any, 'confirmAfterExpiry').mockResolvedValue(outcome);
    try {
      await expect(service.sweep()).resolves.toBeUndefined();
      expect(confirm).toHaveBeenCalledWith('tx-hash', 1_800_000_000);
      expect(spendGuard.releaseSpend).toHaveBeenCalledTimes(releases);
    } finally {
      confirm.mockRestore();
    }
  });
});
