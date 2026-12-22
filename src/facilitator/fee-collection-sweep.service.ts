/// <reference path="../common/stellar-sdk-contract.d.ts" />
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Address, BASE_FEE, Contract, Networks, TransactionBuilder, nativeToScVal, rpc } from '@stellar/stellar-sdk';
import { Client } from '@stellar/stellar-sdk/contract';
import type { AssembledTransaction, MethodOptions } from '@stellar/stellar-sdk/contract';
import { pool } from '../db/pool';
import { withRetry } from '../common/retry';
import { getFeeCollectionSigner } from '../common/platform-fee';
import { FacilitatorSpendGuardService, FacilitatorHalted, FacilitatorSpendCapExceeded } from './facilitator-spend-guard.service';
import { NETWORK_PASSPHRASE, RPC_URL } from '../common/stellar-network';
import { USDC_SAC_ID, TREASURY_CONTRACT_ID } from '../common/stellar-network';
import { toStroops, fromStroops } from '../common/money-rules';
import { FEE_COLLECTION_SWEEP_LOCK_KEY as SWEEP_LOCK_KEY } from '../common/advisory-lock-keys';
import { runCronJob } from '../observability/cron-job';

// USDC's SAC (SEP-41 token contract) on testnet -- same address
// facilitator-sweep.service.ts and admin-treasury.service.ts use.
// The fixed, fund-custodying treasury instance -- same address
// facilitator-sweep.service.ts sweeps into.
const STROOPS_PER_UNIT = 10_000_000;
// Arbitrary but stable pg_advisory_lock key -- namespaced away from
// ChannelKeeperService's KEEPER_LOCK_KEY (402_001) and
// FacilitatorSweepService's own SWEEP_LOCK_KEY (402_002).

interface SacTokenContract {
  balance(args: { id: string }, options?: MethodOptions): Promise<AssembledTransaction<bigint>>;
}

let clientPromise: Promise<Client & SacTokenContract> | null = null;
function getUsdcClient(publicKey: string): Promise<Client & SacTokenContract> {
  if (!clientPromise) {
    clientPromise = Client.from<SacTokenContract>({
      contractId: USDC_SAC_ID,
      networkPassphrase: NETWORK_PASSPHRASE,
      rpcUrl: RPC_URL,
      publicKey,
    });
  }
  return clientPromise;
}

/**
 * Sweeps PLATFORM_FEE_ADDRESS's accumulated USDC balance above a configured
 * operating minimum into the treasury contract -- the other half of the
 * checkout fee-split feature (see payments.service.ts's prepareTx): a
 * Soroban contract invocation must be the sole operation in its
 * transaction, so the fee-collection leg at checkout time can only ever be
 * a plain classic Payment, never a direct call into treasury. This sweep is
 * what actually gets that revenue into custody.
 *
 * USDC only, on purpose -- the deployed treasury instance was initialized
 * with a single `token: Address` (USDC), so it cannot custody XLM- or
 * EURC-denominated fee revenue at all. Those balances accumulate on
 * PLATFORM_FEE_ADDRESS unswept; redeploying a per-asset treasury (or adding
 * multi-asset support to the contract) is a real follow-up, not silently
 * covered here.
 *
 * Shares FacilitatorSpendGuardService with FacilitatorSweepService rather
 * than getting its own independent cap: the threat model is identical (a
 * compromised-but-still-legitimate signing process moving money it
 * shouldn't) and a combined daily cap bounds total sweep exfiltration risk
 * regardless of which of the two accounts a compromise happens to touch. A
 * breach here halts both sweeps until an admin resumes -- consistent with
 * that service's own "something is already wrong" posture, not a bug.
 *
 * No withFacilitatorSubmissionLock here -- that guards against a sequence-
 * number race across submissions sharing the *facilitator's* signer/account;
 * PLATFORM_FEE_ADDRESS is a separate account with its own sequence number,
 * so there's nothing to serialize against. The advisory lock below still
 * guards against this cron's own sweep overlapping itself across replicas.
 *
 * In-process @Cron(), same reasoning as every other keeper/sweeper in this
 * codebase (ChannelKeeperService, ReferralRewardsService,
 * FacilitatorSweepService): shares the api service's own Postgres pool, and
 * a standalone service would just reproduce the backup-cron shared-
 * railway.json class of bug this project already hit once.
 */
@Injectable()
export class FeeCollectionSweepService implements OnModuleInit {
  private readonly logger = new Logger(FeeCollectionSweepService.name);

  constructor(private readonly spendGuard: FacilitatorSpendGuardService) {}

  onModuleInit(): void {
    try {
      parseMinBalanceEnv('PLATFORM_FEE_SWEEP_MIN_USDC_BALANCE');
    } catch (err) {
      this.logger.error(`invalid PLATFORM_FEE_SWEEP_MIN_USDC_BALANCE: ${err}`);
    }
  }

  @Cron('*/30 * * * *')
  async sweep(): Promise<void> {
    // Unset means "not configured", not "sweep everything" -- same
    // conservative default as FacilitatorSweepService.
    let minUsdcRaw: string | null;
    try {
      minUsdcRaw = parseMinBalanceEnv('PLATFORM_FEE_SWEEP_MIN_USDC_BALANCE');
    } catch (err) {
      this.logger.error(`invalid PLATFORM_FEE_SWEEP_MIN_USDC_BALANCE -- skipping sweep: ${err}`);
      return;
    }
    if (minUsdcRaw === null) {
      this.logger.debug('PLATFORM_FEE_SWEEP_MIN_USDC_BALANCE not set -- skipping sweep');
      return;
    }

    await runCronJob('fee-collection-sweep', this.logger, async () => {
      const client = await pool.connect();
      try {
        await this.doSweep(minUsdcRaw);
        const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [
          SWEEP_LOCK_KEY,
        ]);
        if (!rows[0].locked) {
          return;
        }
        try {
          await this.doSweep(Number(minUsdcRaw));
        } finally {
          await client.query('SELECT pg_advisory_unlock($1)', [SWEEP_LOCK_KEY]);
        }
      } finally {
        client.release();
      }
    });
  }

  private async doSweep(minUsdc: string): Promise<void> {
    const signer = getFeeCollectionSigner();

    let balanceStroops: bigint;
    try {
      const usdc = await getUsdcClient(signer.address);
      const tx = await withRetry(() => usdc.balance({ id: signer.address }), { retries: 1, timeoutMs: 8_000 });
      if (tx.result === undefined) throw new Error('balance simulation returned no result');
      balanceStroops = tx.result;
    } catch (err) {
      clientPromise = null;
      this.logger.error(`could not read fee-collection USDC balance: ${err}`);
      return;
    }

    const minStroops = toStroops(minUsdc);
    const sweepStroops = balanceStroops - minStroops;
    if (sweepStroops <= 0n) {
      return;
    }
    const sweepUsdc = fromStroops(sweepStroops);

    // Submit first, then record spend only once the transfer is known to
    // have succeeded. Recording before submission meant a failed/timed-out
    // transfer still consumed real cap budget for money that never moved,
    // eventually halting all sweeps under sustained RPC flakiness (issue #82).
    // The cap check still runs (and can still halt) -- it just runs against
    // the amount we're about to move, and only counts it if it actually moved.
    const result = await this.submitTransfer(signer.address, sweepStroops);
    if (!result.success) {
      this.logger.error(`sweep transfer failed: ${result.errorReason}`);
      return;
    }

    try {
      await this.spendGuard.checkAndRecordSpend(parseFloat(sweepUsdc), 'fee-sweep', TREASURY_CONTRACT_ID);
    } catch (err) {
      if (err instanceof FacilitatorHalted || err instanceof FacilitatorSpendCapExceeded) {
        // The transfer already landed, so the money moved regardless -- log
        // loudly so an operator can reconcile, but don't pretend it didn't.
        this.logger.error(
          `fee-sweep transfer ${result.transaction} succeeded but spend guard rejected recording: ${err.message}`,
        );
        return;
      }
      throw err;
    }

    this.logger.log(
      `swept ${sweepUsdc} USDC from ${signer.address} to treasury ${TREASURY_CONTRACT_ID}: ${result.transaction}`,
    );
  }

  // Mirrors FacilitatorSweepService's own submitTransfer exactly (same
  // simulate-then-prepare-with-real-sorobanData-then-sign-then-submit
  // shape) -- duplicated rather than shared, consistent with that file's
  // own reasoning for why it duplicates channel.service.ts's
  // submitFacilitatorCall rather than sharing a generic abstraction across
  // two call sites.
  private async submitTransfer(
    fromAddress: string,
    amountStroops: bigint,
  ): Promise<{ success: boolean; transaction?: string; errorReason?: string }> {
    const server = new rpc.Server(RPC_URL);
    const signer = getFeeCollectionSigner();
  

/* … truncated 3476 chars — edit only what you need near the top … */
