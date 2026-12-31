import { rpc } from '@stellar/stellar-sdk';

/**
 * What a sweep transfer whose confirmation was not observed turned out to
 * be, once its time bound has passed:
 * - landed: SUCCESS -- the money moved, keep the spend reservation.
 * - not_applied: FAILED, or NOT_FOUND by an RPC whose ledger window covers
 *   the transaction's whole validity period and has closed a ledger past
 *   its maxTime -- it can never land, release the reservation.
 * - unknown: anything else -- keep the reservation (fail closed).
 */
export type ExpiredTransferOutcome = 'landed' | 'not_applied' | 'unknown';

// Must be >= the TransactionBuilder.setTimeout() the sweeps use.
export const SWEEP_TX_TIMEOUT_SECS = 60;

export function classifyAfterExpiry(res: rpc.Api.GetTransactionResponse, maxTime: number): ExpiredTransferOutcome {
  if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return 'landed';
  if (res.status === rpc.Api.GetTransactionStatus.FAILED) return 'not_applied';
  if (
    res.status === rpc.Api.GetTransactionStatus.NOT_FOUND &&
    res.latestLedgerCloseTime > maxTime &&
    res.oldestLedgerCloseTime <= maxTime - SWEEP_TX_TIMEOUT_SECS
  ) {
    return 'not_applied';
  }
  return 'unknown';
}

export async function resolveAfterExpiry(
  server: Pick<rpc.Server, 'getTransaction'>,
  txHash: string,
  maxTime: number,
  opts: { nowMs?: () => number; sleep?: (ms: number) => Promise<void>; marginSecs?: number; attempts?: number; retryDelayMs?: number } = {},
): Promise<ExpiredTransferOutcome> {
  const nowMs = opts.nowMs ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const attempts = opts.attempts ?? 3;
  if (!Number.isFinite(maxTime) || maxTime <= 0) return 'unknown';

  const waitMs = (maxTime + (opts.marginSecs ?? 10)) * 1000 - nowMs();
  if (waitMs > 0) await sleep(waitMs);

  for (let i = 0; i < attempts; i++) {
    try {
      const outcome = classifyAfterExpiry(await server.getTransaction(txHash), maxTime);
      if (outcome !== 'unknown') return outcome;
    } catch {
      // RPC unreachable -- try again, then give up as unknown.
    }
    if (i < attempts - 1) await sleep(opts.retryDelayMs ?? 5_000);
  }
  return 'unknown';
}
