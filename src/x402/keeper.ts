import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { X402Channel } from './entities/x402-channel.entity';
import { X402ChannelService } from './channel.service';
import { X402FacilitatorService } from './facilitator.service';
import { X402Config } from './x402.config';

/**
 * Keeper that periodically reconciles x402 channel state with on-chain state.
 *
 * Responsibilities:
 *  - Resolve channels stuck in `opening` (open tx timed out during confirmation)
 *    by checking the transaction and on-chain channel info.
 *  - Resolve channels stuck in `closing` (close tx timed out during confirmation)
 *    by checking the transaction and on-chain channel info.
 *  - Finalize channels that have been closed on-chain.
 */
@Injectable()
export class X402Keeper {
  private readonly logger = new Logger(X402Keeper.name);
  private running = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @InjectRepository(X402Channel)
    private readonly channelRepo: Repository<X402Channel>,
    private readonly channelService: X402ChannelService,
    private readonly facilitatorService: X402FacilitatorService,
    private readonly configService: ConfigService,
  ) {}

  private get config(): X402Config {
    return this.configService.get<X402Config>('x402')!;
  }

  start(): void {
    if (this.timer) return;
    const intervalMs = this.config.keeperIntervalMs ?? 30_000;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.logger.log(`X402 keeper started (interval=${intervalMs}ms)`);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.resolvePendingOpens();
      await this.resolvePendingCloses();
      await this.finalizeClosedChannels();
    } catch (err) {
      this.logger.error(`X402 keeper tick failed: ${(err as Error).message}`, (err as Error).stack);
    } finally {
      this.running = false;
    }
  }

  /**
   * Resolve channels whose open transaction timed out during confirmation.
   * If the tx landed on-chain, create/update the x402_channels row so claims
   * and checkpoints can proceed. If the tx failed or never landed, mark the
   * pending row as failed so it can be retried.
   */
  async resolvePendingOpens(): Promise<void> {
    const pending = await this.channelRepo.find({
      where: { status: 'opening' },
      take: 50,
    });
    if (pending.length === 0) return;

    for (const row of pending) {
      try {
        await this.resolvePendingOpen(row);
      } catch (err) {
        this.logger.error(
          `Failed to resolve pending open for channel ${row.channelId} (tx=${row.openTxHash}): ${(err as Error).message}`,
          (err as Error).stack,
        );
      }
    }
  }

  private async resolvePendingOpen(row: X402Channel): Promise<void> {
    const txHash = row.openTxHash;
    if (!txHash) {
      this.logger.warn(`Pending open row ${row.channelId} has no openTxHash; marking failed`);
      await this.channelRepo.update({ channelId: row.channelId }, { status: 'failed' });
      return;
    }

    const tx = await this.facilitatorService.getTransaction(txHash);
    if (!tx) {
      // Still not found; leave as opening for next tick.
      return;
    }

    if (tx.status === 'failed' || tx.err) {
      this.logger.warn(`Open tx ${txHash} for channel ${row.channelId} failed on-chain; marking failed`);
      await this.channelRepo.update({ channelId: row.channelId }, { status: 'failed' });
      return;
    }

    // Tx confirmed. Verify channel exists on-chain and hydrate the row.
    const info = await this.facilitatorService.getChannelInfo(row.channelId);
    if (!info) {
      // Tx confirmed but channel not visible yet; retry next tick.
      return;
    }

    await this.channelRepo.update(
      { channelId: row.channelId },
      {
        status: 'open',
        payer: info.payer,
        payee: info.payee,
        deposit: info.deposit,
        openedAt: info.openedAt ? new Date(info.openedAt) : new Date(),
        openTxHash: txHash,
      },
    );
    this.logger.log(`Resolved pending open for channel ${row.channelId} (tx=${txHash})`);
  }

  /**
   * Resolve channels whose close transaction timed out during confirmation.
   * If the close tx landed, transition the row to `closing` with closing_at.
   */
  async resolvePendingCloses(): Promise<void> {
    const pending = await this.channelRepo.find({
      where: { status: 'open' },
      take: 50,
    });
    const candidates = pending.filter((r) => !!r.closingRequestedAt);
    if (candidates.length === 0) return;

    for (const row of candidates) {
      try {
        await this.resolvePendingClose(row);
      } catch (err) {
        this.logger.error(
          `Failed to resolve pending close for channel ${row.channelId} (tx=${row.closeTxHash}): ${(err as Error).message}`,
          (err as Error).stack,
        );
      }
    }
  }

  private async resolvePendingClose(row: X402Channel): Promise<void> {
    const txHash = row.closeTxHash;
    if (!txHash) {
      // No close tx hash recorded yet; nothing to resolve.
      return;
    }

    const tx = await this.facilitatorService.getTransaction(txHash);
    if (!tx) {
      // Still not found; leave for next tick.
      return;
    }

    if (tx.status === 'failed' || tx.err) {
      this.logger.warn(`Close tx ${txHash} for channel ${row.channelId} failed on-chain; clearing closing request`);
      await this.channelRepo.update(
        { channelId: row.channelId },
        { closingRequestedAt: null, closeTxHash: null },
      );
      return;
    }

    const info = await this.facilitatorService.getChannelInfo(row.channelId);
    if (!info) {
      // Tx confirmed but channel info not visible yet; retry next tick.
      return;
    }

    const closingAt = info.closedAt ? new Date(info.closedAt) : new Date();
    await this.channelRepo.update(
      { channelId: row.channelId },
      {
        status: 'closing',
        closingAt,
        closeTxHash: txHash,
      },
    );
    this.logger.log(`Resolved pending close for channel ${row.channelId} (tx=${txHash})`);
  }

  /**
   * Finalize channels that have been closed on-chain and are past the
   * challenge window.
   */
  async finalizeClosedChannels(): Promise<void> {
    const closing = await this.channelRepo.find({
      where: { status: 'closing' },
      take: 50,
    });
    if (closing.length === 0) return;

    const now = Date.now();
    const challengeWindowMs = (this.config.challengeWindowSeconds ?? 0) * 1000;

    for (const row of closing) {
      try {
        const closingAt = row.closingAt ? new Date(row.closingAt).getTime() : 0;
        if (closingAt && now - closingAt < challengeWindowMs) {
          continue;
        }
        const info = await this.facilitatorService.getChannelInfo(row.channelId);
        if (!info) continue;
        if (info.status === 'closed' || info.closedAt) {
          await this.channelRepo.update(
            { channelId: row.channelId },
            { status: 'closed', closedAt: info.closedAt ? new Date(info.closedAt) : new Date() },
          );
          this.logger.log(`Finalized channel ${row.channelId}`);
        }
      } catch (err) {
        this.logger.error(
          `Failed to finalize channel ${row.channelId}: ${(err as Error).message}`,
          (err as Error).stack,
        );
      }
    }
  }
}
