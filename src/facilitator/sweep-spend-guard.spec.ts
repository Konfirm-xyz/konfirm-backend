import { Client } from '@stellar/stellar-sdk/contract';
import { pool } from '../db/pool';
import { FacilitatorSpendGuardService } from './facilitator-spend-guard.service';
import { FacilitatorSweepService } from './facilitator-sweep.service';
import { FeeCollectionSweepService } from './fee-collection-sweep.service';

// Both sweeps against the REAL spend guard and real Postgres (konfirm_test,
// see test/env.ts). Only the balance read, the signers and the transfer
// itself are stubbed, so nothing here touches the network.
jest.mock('@stellar/stellar-sdk/contract', () => {
  const original = jest.requireActual('@stellar/stellar-sdk/contract');
  return { ...original, Client: { ...original.Client, from: jest.fn() } };
});
jest.mock('../common/facilitator-signer', () => ({
  getFacilitatorSigner: jest.fn().mockResolvedValue({ address: 'GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB' }),
  withFacilitatorSubmissionLock: jest.fn((fn: () => Promise<unknown>) => fn()),
}));
jest.mock('../common/platform-fee', () => ({
  getFeeCollectionSigner: jest.fn(() => ({ address: 'GBJG2IGPXJ673TMTQMMJCSMITNSLVTIJ62MRSHCTQTTGNLV75TFR5PHY' })),
}));

describe('sweeps reserve against the real spend guard before submitting', () => {
  const usdc = { balance: jest.fn() };
  const env = {
    cap: process.env.FACILITATOR_DAILY_SPEND_CAP_USDC,
    facMin: process.env.FACILITATOR_SWEEP_MIN_USDC_BALANCE,
    feeMin: process.env.PLATFORM_FEE_SWEEP_MIN_USDC_BALANCE,
  };
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  let guard: FacilitatorSpendGuardService;
  let facilitatorSweep: FacilitatorSweepService;
  let feeSweep: FeeCollectionSweepService;
  let facSubmit: jest.SpyInstance;
  let feeSubmit: jest.SpyInstance;

  // Holds each transfer open until released, so both sweeps are in flight at once.
  function slowSuccess() {
    return jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { success: true, transaction: 'tx-hash' };
    });
  }

  beforeEach(async () => {
    await pool.query('DELETE FROM facilitator_spend_log');
    await pool.query('DELETE FROM facilitator_state');
    (Client.from as jest.Mock).mockResolvedValue(usdc);
    usdc.balance.mockReset().mockResolvedValue({ result: 35_000_000n }); // 3.5 USDC
    process.env.FACILITATOR_SWEEP_MIN_USDC_BALANCE = '1';
    process.env.PLATFORM_FEE_SWEEP_MIN_USDC_BALANCE = '1';
    guard = new FacilitatorSpendGuardService();
    facilitatorSweep = new FacilitatorSweepService(guard);
    feeSweep = new FeeCollectionSweepService(guard);
    facSubmit = jest.spyOn(facilitatorSweep as any, 'submitTransfer').mockImplementation(slowSuccess());
    feeSubmit = jest.spyOn(feeSweep as any, 'submitTransfer').mockImplementation(slowSuccess());
  });

  afterEach(async () => {
    facSubmit.mockRestore();
    feeSubmit.mockRestore();
    restore('FACILITATOR_DAILY_SPEND_CAP_USDC', env.cap);
    restore('FACILITATOR_SWEEP_MIN_USDC_BALANCE', env.facMin);
    restore('PLATFORM_FEE_SWEEP_MIN_USDC_BALANCE', env.feeMin);
    await pool.query('DELETE FROM facilitator_spend_log');
    await pool.query('DELETE FROM facilitator_state');
  });

  afterAll(async () => {
    await pool.end();
  });

  it('two concurrent sweeps cannot both pass the shared cap: only one submits', async () => {
    process.env.FACILITATOR_DAILY_SPEND_CAP_USDC = '4'; // each wants 2.5
    await Promise.all([facilitatorSweep.sweep(), feeSweep.sweep()]);

    expect(facSubmit.mock.calls.length + feeSubmit.mock.calls.length).toBe(1);
    const status = await guard.status();
    expect(status.spentTodayUsdc).toBe(2.5);
    expect(status.halted).toBe(true);
    expect(status.haltReason).toContain('daily cap exceeded');
  });

  it('two overlapping runs of the same sweep submit and count once', async () => {
    process.env.FACILITATOR_DAILY_SPEND_CAP_USDC = '100';
    const otherReplica = new FacilitatorSweepService(guard);
    const otherSubmit = jest.spyOn(otherReplica as any, 'submitTransfer').mockImplementation(slowSuccess());
    try {
      await Promise.all([facilitatorSweep.sweep(), otherReplica.sweep()]);
      expect(facSubmit.mock.calls.length + otherSubmit.mock.calls.length).toBe(1);
    } finally {
      otherSubmit.mockRestore();
    }
    const { rows } = await pool.query<{ count: string }>('SELECT COUNT(*) AS count FROM facilitator_spend_log');
    expect(Number(rows[0].count)).toBe(1);
    expect((await guard.status()).spentTodayUsdc).toBe(2.5);
  });

  it('over the cap: nothing is submitted, the halt records why, and the sweep retries after resume', async () => {
    process.env.FACILITATOR_DAILY_SPEND_CAP_USDC = '2';
    await facilitatorSweep.sweep();
    expect(facSubmit).not.toHaveBeenCalled();
    const halted = await guard.status();
    expect(halted.halted).toBe(true);
    expect(halted.haltReason).toContain('attempted $2.5 (sweep');
    expect(halted.spentTodayUsdc).toBe(0);

    process.env.FACILITATOR_DAILY_SPEND_CAP_USDC = '10';
    await guard.resume();
    await facilitatorSweep.sweep();
    expect(facSubmit).toHaveBeenCalledTimes(1);
    expect((await guard.status()).spentTodayUsdc).toBe(2.5);
  });

  it('a failed submit releases its reservation; a later sweep can use the budget', async () => {
    process.env.FACILITATOR_DAILY_SPEND_CAP_USDC = '3';
    facSubmit.mockResolvedValueOnce({ success: false, errorReason: 'sweep_submission_failed' });
    await facilitatorSweep.sweep();
    expect((await guard.status()).spentTodayUsdc).toBe(0);

    await facilitatorSweep.sweep();
    const status = await guard.status();
    expect(status.spentTodayUsdc).toBe(2.5);
    expect(status.halted).toBe(false);
  });

  it('an unknown outcome keeps its reservation counted', async () => {
    process.env.FACILITATOR_DAILY_SPEND_CAP_USDC = '3';
    facSubmit.mockResolvedValueOnce({
      success: false,
      transaction: 'tx-hash',
      errorReason: 'transaction_timeout',
      outcomeUnknown: true,
    });
    await facilitatorSweep.sweep();
    expect((await guard.status()).spentTodayUsdc).toBe(2.5);
  });
});
