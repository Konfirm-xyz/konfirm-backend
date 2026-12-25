import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { pool } from '../db/pool';
import { getFacilitatorSigner } from '../common/facilitator-signer';
import { ChannelService, FacilitatorCallResult } from './channel.service';
import { captureException } from '../observability/sentry';
import { KEEPER_LOCK_KEY } from '../common/advisory-lock-keys';
import { runCronJob } from '../observability/cron-job';

// The on-chain channel contract was deployed with challenge_period_secs =
// 86400 (24h) — see konfirm-contracts/README.md. There's no on-chain getter
// for this, so it's duplicated here rather than fetched; if the deployed
// value ever changes, this constant has to change with it.
const CHALLENGE_PERIOD_SECS = 86_400;

// Arbitrary but stable pg_advisory_lock key, namespaced away from any other
// advisory lock this codebase might use in the future.

// Retry pacing for a channel whose checkpoint/finalize keeps failing. A
// transient failure backs off exponentially from one sweep interval up to
// the cap; a terminal one goes straight to the cap. Both are still retried
// at the cap, never abandoned outright: on-chain state can move underneath
// (a new claim, a status change picked up by resync), and the keeper is the
// only thing that will ever submit these. The 1h cap is well inside the 24h
// challenge period, so it can't cost the watchtower its window.
const BACKOFF_BASE_MS = 2 * 60_000;
const BACKOFF_CAP_MS = 60 * 60_000;
// Consecutive failures after which a channel is reported as stuck every
// sweep, the same way logIdleChannels() reports idle ones.
const STUCK_FAILURE_THRESHOLD = 5;

export type KeeperFailureKind = 'terminal' | 'transient';

// errorReason values come from ChannelService.submitFacilitatorCall,
// prefixed with the operation ('checkpoint_', 'finalize_close_').
//
// Terminal: the contract or the network looked at exactly this call and
// rejected it. A simulation failure is the contract refusing these args
// against current on-chain state (stale claim, bad signature, challenge
// period not over, wrong channel status); a transaction failure is the
// same verdict after submission. Resubmitting the same thing two minutes
// later gets the same answer.
//
// Transient: nothing about the call itself was judged. Signing (KMS),
// submission refused by the RPC, an exception reaching the RPC at all, or a
// confirmation poll that ran out of time with the transaction possibly
// still landing. Anything unrecognised is treated as transient too, so it
// keeps retrying (with backoff) rather than being written off.
export function classifyKeeperFailure(errorReason: string | undefined): KeeperFailureKind {
  if (errorReason && (errorReason.endsWith('_simulation_failed') || errorReason.endsWith('_transaction_failed'))) {
    return 'terminal';
  }
  return 'transient';
}

// `failureCount` includes the failure being scheduled (so it's >= 1).
// +/-20% jitter so channels that started failing together during one RPC
// outage don't all retry on the same sweep when it recovers.
export function keeperBackoffMs(kind: KeeperFailureKind, failureCount: number, random: () => number = Math.random): number {
  const base =
    kind === 'terminal' ? BACKOFF_CAP_MS : Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, failureCount - 1));
  return Math.round(base * (0.8 + 0.4 * random()));
}

interface ChannelRow {
  onchain_channel_id: string;
  claimed: string;
  pending_amount: string;
  pending_nonce: string;
  pending_signature: string | null;
  status: string;
  keeper_failure_count: number;
}

// Channels the keeper is not currently backing off from.
const ATTEMPT_DUE = '(keeper_next_attempt_at IS NULL OR keeper_next_attempt_at <= NOW())';

// checkpoint() and finalize_close() are both fully permissionless (see
// channel.service.ts's comment on checkpointChannel/finalizeCloseChannel),
// so the facilitator can drive them on its own authority with no live
// party signature needed. In-process @Cron(), not a separate Railway
// service — deliberate, see the approved plan (Step 4): a standalone
// "channel-keeper" service would need its own railwayConfigFile, deploy
// pipeline, and crash/restart story, which is exactly the extra surface
// that caused a real multi-day production bug elsewhere in this codebase
// (backup-cron silently sharing api's root railway.json). The keeper needs
// the same Postgres pool and Soroban signer api already owns, so coupling
// its uptime to api's restarts is a reasonable, explicit trade.
//
// Idle-close: the contract was redeployed (PRD docs/PRD.md M2) with the
// open-time delegated-closer this module's previous comment said was the
// real fix needed — initiate_close() now accepts a caller who is neither
// payer nor payee, as long as the channel's delegated_closer equals that
// caller (konfirm-contracts/contracts/channel/src/lib.rs's
// initiate_close). ChannelService.openChannel() records whether the payer
// actually granted that to this facilitator (column: delegated_closer on
// x402_channels); sweepIdleClose() below only attempts initiate_close on
// channels where it was. A payer who declined just has no idle-close
// safety net for that channel — logIdleChannels() still reports those so
// the gap stays visible operationally, same as before.
@Injectable()
export class ChannelKeeperService {
  private readonly logger = new Logger(ChannelKeeperService.name);

  constructor(private readonly channel: ChannelService) {}

  @Cron('*/2 * * * *')
  async sweep(): Promise<void> {
    await runCronJob('channel-keeper-sweep', this.logger, async () => {
      const client = await pool.connect();
      try {
        const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [
          KEEPER_LOCK_KEY,
        ]);
        if (!rows[0].locked) {
          // Another sweep — or another api replica — is already running.
          // Never overlap; see the plan's explicit crash-safety requirement.
          return;
        }
        try {
          await this.sweepCheckpointsDue();
          await this.sweepFinalizeDue();
          await this.sweepWatchtower();
          await this.sweepIdleClose();
          await this.logIdleChannels();
          await this.logStuckChannels();
        } finally {
          await client.query('SELECT pg_advisory_unlock($1)', [KEEPER_LOCK_KEY]);
        }
      } finally {
        client.release();
      }
    });
  }

  // Any open channel with an unsettled claim gets checkpointed every
  // sweep (unless it's backing off after failures — see recordAttempt) —
  // at most a 2-minute settlement lag, which is the simple,
  // schema-supported cadence decided at implementation time (the plan left
  // "amount/count vs. time threshold" open; there's no per-checkpoint
  // timestamp or request-count column to base a fancier threshold on, and
  // adding one isn't justified by anything this pass actually needs).
  private async sweepCheckpointsDue(): Promise<void> {
    const { rows } = await pool.query<ChannelRow>(
      `SELECT onchain_channel_id, claimed, pending_amount, pending_nonce, pending_signature, status, keeper_failure_count
       FROM x402_channels
       WHERE status = 'open' AND pending_amount > claimed AND pending_signature IS NOT NULL AND ${ATTEMPT_DUE}`,
    );
    for (const row of rows) {
      await this.checkpointAndResync(row);
    }
  }

  // Any channel mid-close whose best-known claim exceeds what's actually
  // checkpointed on-chain gets defended immediately — this is what makes
  // the payee safe against a stale/malicious close with no new trust
  // assumption: Konfirm already holds the latest signed claim as an
  // ordinary side effect of /x402/channel/claim.
  private async sweepWatchtower(): Promise<void> {
    const { rows } = await pool.query<ChannelRow>(
      `SELECT onchain_channel_id, claimed, pending_amount, pending_nonce, pending_signature, status, keeper_failure_count
       FROM x402_channels
       WHERE status = 'closing' AND pending_amount > claimed AND pending_signature IS NOT NULL AND ${ATTEMPT_DUE}`,
    );
    for (const row of rows) {
      await this.checkpointAndResync(row);
    }
  }

  // Channels whose challenge period has elapsed since closing_at get
  // finalize_close() submitted. closing_at is set by ChannelService's
  // closeChannel() and, for channels that reach 'closing' any other way
  // (idle close, a party calling initiate_close directly on-chain), by
  // resyncFromChain() and the initiateCloseAsDelegate success path below.
  private async sweepFinalizeDue(): Promise<void> {
    const { rows } = await pool.query<ChannelRow>(
      `SELECT onchain_channel_id, claimed, pending_amount, pending_nonce, pending_signature, status, keeper_failure_count
       FROM x402_channels
       WHERE status = 'closing' AND closing_at IS NOT NULL
         AND closing_at <= NOW() - ($1 * INTERVAL '1 second') AND ${ATTEMPT_DUE}`,
      [CHALLENGE_PERIOD_SECS],
    );
    for (const row of rows) {
      await this.finalizeAndResync(row);
    }
  }

  private async checkpointAndResync(row: ChannelRow): Promise<void> {
    const result = await this.channel.checkpointChannel(row.onchain_channel_id, {
      amount: row.pending_amount,
      nonce: row.pending_nonce,
      signature: row.pending_signature as string,
    });
    await this.recordAttempt(row, 'checkpoint', result);
    await this.resyncFromChain(row.onchain_channel_id);
  }

  private async finalizeAndResync(row: ChannelRow): Promise<void> {
    const result = await this.channel.finalizeCloseChannel(row.onchain_channel_id);
    await this.recordAttempt(row, 'finalize_close', result);
    await this.resyncFromChain(row.onchain_channel_id);
  }

  private async recordAttempt(row: ChannelRow, op: string, result: FacilitatorCallResult): Promise<void> {
    if (result.ok) {
      await pool.query(
        `UPDATE x402_channels
         SET keeper_failure_count = 0, keeper_next_attempt_at = NULL, keeper_last_error = NULL
         WHERE onchain_channel_id = $1`,
        [row.onchain_channel_id],
      );
      return;
    }
    const kind = classifyKeeperFailure(result.errorReason);
    const failureCount = row.keeper_failure_count + 1;
    const backoffMs = keeperBackoffMs(kind, failureCount);
    await pool.query(
      `UPDATE x402_channels
       SET keeper_failure_count = $2,
           keeper_next_attempt_at = NOW() + ($3 * INTERVAL '1 millisecond'),
           keeper_last_error = $4
       WHERE onchain_channel_id = $1`,
      [row.onchain_channel_id, failureCount, backoffMs, `${op}_${result.errorReason ?? 'unknown'}`],
    );
    if (failureCount >= STUCK_FAILURE_THRESHOLD) {
      this.logger.warn(
        `channel ${row.onchain_channel_id} ${op} failing (${failureCount}x, ${kind}): ${result.errorReason}`,
      );
    }
  }

  // Pulls the authoritative on-chain channel state back into x402_channels.
  // Called after every keeper action and by the API on demand. When the
  // contract reports the channel as Closing, we stamp closing_at if it's
  // still NULL so sweepFinalizeDue() can pick the row up once the challenge
  // period has elapsed — this covers channels that entered 'closing' via
  // idle close or a party calling initiate_close directly on-chain, neither
  // of which goes through ChannelService.closeChannel().
  async resyncFromChain(onchainChannelId: string): Promise<void> {
    const info = await this.channel.getChannelInfo(onchainChannelId);
    if (!info) return;
    const mappedStatus = mapOnchainStatus(info.status);
    await pool.query(
      `UPDATE x402_channels
       SET claimed = $2,
           status = COALESCE($3, status),
           closing_at = CASE WHEN $3 = 'closing' THEN COALESCE(closing_at, NOW()) ELSE closing_at END
       WHERE onchain_channel_id = $1`,
      [onchainChannelId, info.claimed, mappedStatus],
    );
  }

  // Idle-close: channels with delegated_closer = facilitator that have been
  // idle past the threshold get initiate_close() submitted on the
  // facilitator's authority. On success we stamp closing_at immediately so
  // the row is finalizable even before the next resync runs.
  private async sweepIdleClose(): Promise<void> {
    const { rows } = await pool.query<{ onchain_channel_id: string }>(
      `SELECT onchain_channel_id
       FROM x402_channels
       WHERE status = 'open'
         AND delegated_closer = $1
         AND last_activity_at <= NOW() - ($2 * INTERVAL '1 second')`,
      [await getFacilitatorSigner().getAddress(), IDLE_CLOSE_SECS],
    );
    for (const row of rows) {
      const result = await this.channel.initiateCloseAsDelegate(row.onchain_channel_id);
      if (result.ok) {
        await pool.query(
          `UPDATE x402_channels
           SET status = 'closing', closing_at = COALESCE(closing_at, NOW())
           WHERE onchain_channel_id = $1`,
          [row.onchain_channel_id],
        );
      }
      await this.resyncFromChain(row.onchain_channel_id);
    }
  }

  private async logIdleChannels(): Promise<void> {
    const { rows } = await pool.query<{ onchain_channel_id: string }>(
      `SELECT onchain_channel_id
       FROM x402_channels
       WHERE status = 'open'
         AND last_activity_at <= NOW() - ($1 * INTERVAL '1 second')`,
      [IDLE_CLOSE_SECS],
    );
    for (const row of rows) {
      this.logger.warn(`channel ${row.onchain_channel_id} idle past threshold`);
    }
  }

  private async logStuckChannels(): Promise<void> {
    const { rows } = await pool.query<{ onchain_channel_id: string; keeper_last_error: string | null }>(
      `SELECT onchain_channel_id, keeper_last_error
       FROM x402_channels
       WHERE keeper_failure_count >= $1`,
      [STUCK_FAILURE_THRESHOLD],
    );
    for (const row of rows) {
      this.logger.warn(`channel ${row.onchain_channel_id} stuck: ${row.keeper_last_error}`);
      captureException(new Error(`channel ${row.onchain_channel_id} stuck: ${row.keeper_last_error}`));
    }
  }
}

const IDLE_CLOSE_SECS = 7 * 86_400;

function mapOnchainStatus(status: string): string | null {
  switch (status) {
    case 'Open':
      return 'open';
    case 'Closing':
      return 'closing';
    case 'Closed':
      return 'closed';
    default:
      return null;
  }
}
