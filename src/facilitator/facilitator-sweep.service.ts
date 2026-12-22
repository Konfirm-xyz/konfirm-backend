/// <reference path="../common/stellar-sdk-contract.d.ts" />
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from '@stellar/stellar-sdk';
import { Client } from '@stellar/stellar-sdk/contract';
import type { AssembledTransaction, MethodOptions } from '@stellar/stellar-sdk/contract';
import { pool } from '../db/pool';
import { withRetry } from '../common/retry';
import { getFacilitatorSigner, withFacilitatorSubmissionLock } from '../common/facilitator-signer';
import { FacilitatorSpendGuardService, FacilitatorHalted, FacilitatorSpendCapExceeded } from './facilitator-spend-guard.service';
import { NETWORK_PASSPHRASE, RPC_URL } from '../common/stellar-network';
import { USDC_SAC_ID, TREASURY_CONTRACT_ID } from '../common/stellar-network';
import { toStroops, fromStroops } from '../common/money-rules';
import { FACILITATOR_SWEEP_LOCK_KEY as SWEEP_LOCK_KEY } from '../common/advisory-lock-keys';
import { parseMinBalanceEnv } from '../common/env-amount';
import { runCronJob } from '../observability/cron-job';

// USDC's SAC (SEP-41 token contract) on testnet -- same address
// admin-treasury.service.ts and @x402/stellar's own ExactStellarScheme use.
// The fixed, fund-custodying treasury instance -- same address
// admin-treasury.service.ts reads, from konfirm-contracts/README.md's
// "Deployed addresses (Testnet)" table.
const STROOPS_PER_UNIT = 10_000_000;
// Arbitrary but stable pg_advisory_lock key -- namespaced away from
// ChannelKeeperService's own KEEPER_LOCK_KEY (402_001).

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
 * Sweeps the facilitator's own accumulated USDC balance above a configured
 * operating minimum into the (multisig-gated) treasury contract. This is
 * the one operation in the facilitator's whole call surface that actually
 * moves the facilitator's *own* money -- x402 settle and channel
 * open/checkpoint/close all relay value between a payer and payee whose
 * destinations are fixed by their own independently-signed inputs, so a
 * compromised-but-still-legitimate facilitator process can't redirect
 * those. It CAN redirect this sweep, which is exactly why
 * FacilitatorSpendGuardService is wired in here and nowhere else.
 *
 * In-process @Cron(), same reasoning as ChannelKeeperService/
 * ReferralRewardsService: shares the same Postgres pool and Soroban signer
 * the api service already owns, and a standalone service would just
 * reproduce the backup-cron shared-railway.json class of bug this project
 * already hit once, for no benefit here.
 */
@Injectable()
export class FacilitatorSweepService implements OnModuleInit {
  private readonly logger = new Logger(FacilitatorSweepService.name);

  constructor(private readonly spendGuard: FacilitatorSpendGuardService) {}

  onModuleInit(): void {
    const raw = process.env.FACILITATOR_SWEEP_MIN_USDC_BALANCE;
    if (raw !== undefined && parseMinBalanceEnv('FACILITATOR_SWEEP_MIN_USDC_BALANCE') === null) {
      this.logger.error(
        `FACILITATOR_SWEEP_MIN_USDC_BALANCE is set but invalid (${JSON.stringify(raw)}) -- sweeps will be skipped`,
      );
    }
  }

  @Cron('*/30 * * * *')
  async sweep(): Promise<void> {
    // Unset means "not configured", not "sweep everything" -- leaving an
    // in-flight facilitator's hot-wallet balance undefined is the wrong
    // failure mode (it still needs USDC/XLM for the next settlement);
    // skipping the sweep is the safe default until an operator explicitly
    // sets a minimum to preserve.
    const minUsdcRaw = process.env.FACILITATOR_SWEEP_MIN_USDC_BALANCE;
    if (minUsdcRaw === undefined) {
      this.logger.debug('FACILITATOR_SWEEP_MIN_USDC_BALANCE not set -- skipping sweep');
      return;
    }
    const minStroops = parseMinBalanceEnv('FACILITATOR_SWEEP_MIN_USDC_BALANCE');
    if (minStroops === null) {
      this.logger.error(
        `FACILITATOR_SWEEP_MIN_USDC_BALANCE is invalid (${JSON.stringify(minUsdcRaw)}) -- skipping sweep`,
      );
      return;
    }

    await runCronJob('facilitator-sweep', this.logger, async () => {
      const client = await pool.connect();
      try {
        const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [
          SWEEP_LOCK_KEY,
        ]);
        if (!rows[0].locked) {
          // Another sweep -- or another api replica -- is already running.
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

  private async doSweep(minStroops: bigint): Promise<void> {
    const signer = await getFacilitatorSigner();

    let balanceStroops: bigint;
    try {
      const usdc = await getUsdcClient(signer.address);
      const tx = await withRetry(() => usdc.balance({ id: signer.address }), { retries: 1, timeoutMs: 8_000 });
      if (tx.result === undefined) throw new Error('balance simulation returned no result');
      balanceStroops = tx.result;
    } catch (err) {
      clientPromise = null;
      this.logger.error(`could not read facilitator USDC balance: ${err}`);
      return;
    }

    const sweepStroops = balanceStroops - minStroops;
    if (sweepStroops <= 0n) {
      return;
    }
    const sweepUsdc = fromStroops(sweepStroops);

    // Gate the transfer on the spend guard *before* moving any money: a
    // halted facilitator or a sweep that would exceed the daily cap must
    // never submit a transfer. assertCanSpend only checks (halt + cap) and
    // records nothing, so a failed transfer still consumes no cap budget
    // (#82); recordSpend runs only after a confirmed transfer.
    try {
      await this.spendGuard.assertCanSpend(parseFloat(sweepUsdc));
    } catch (err) {
      if (err instanceof FacilitatorHalted || err instanceof FacilitatorSpendCapExceeded) {
        this.logger.warn(`sweep refused by spend guard before submission: ${err.message}`);
        return;
      }
      throw err;
    }

    const result = await this.submitTransfer(signer.address, sweepStroops);
    if (!result.success) {
      this.logger.error(`sweep transfer failed: ${result.errorReason}`);
      return;
    }

    try {
      await this.spendGuard.recordSpend(parseFloat(sweepUsdc), 'sweep', TREASURY_CONTRACT_ID);
    } catch (err) {
      if (err instanceof FacilitatorHalted || err instanceof FacilitatorSpendCapExceeded) {
        // The transfer already landed, so the money moved regardless -- log
        // loudly so an operator can reconcile, but don't pretend it didn't.
        this.logger.error(
          `sweep transfer ${result.transaction} succeeded but spend guard rejected recording: ${err.message}`,
        );
        return;
      }
      throw err;
    }

    this.logger.log(
      `swept ${sweepUsdc} USDC from ${signer.address} to treasury ${TREASURY_CONTRACT_ID}: ${result.transaction}`,
    );
  }

  // Mirrors ChannelService's private submitFacilitatorCall (same
  // simulate-then-prepare-with-real-sorobanData-then-sign-then-submit
  // shape, same withFacilitatorSubmissionLock use to avoid a sequence-
  // number race against any other facilitator submission in flight) --
  // duplicated rather than shared because it targets a different contract
  // (the USDC SAC's own `transfer`, not the channel contract) and this
  // project already duplicates this exact shape once (channel.service.ts)
  // rather than building a generic abstraction for two call sites.
  private async submitTransfer(
    fromAddress: string,
    amountStroops: bigint,
  ): Promise<{ success: boolean; transaction?: string; errorReason?: string }> {
    const server = new rpc.Server(RPC_URL);
    const signer = await getFacilitatorSigner();
    const contract = new Contract(USDC_SAC_ID);
    const args = [
      new Address(fromAddress).toScVal(),
      new Address(TREASURY_CONTRACT_ID).toScVal(),
      nativeToScVal(amountStroops, { type: 'i128' }),
    ];

    return withFacilitatorSubmissionLock(async () => {
      let sentHash: string;
      try {
        const account = await server.getAccount(signer.address);
        const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
          .setTimeout(60)
          .addOperation(contract.call('transfer', ...args))
          .build();

        // server.prepareTran

/* … truncated 3040 chars — edit only what you need near the top … */
