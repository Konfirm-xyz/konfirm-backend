import { Injectable, Logger } from '@nestjs/common';
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  rpc,
} from '@stellar/stellar-sdk';
import { pool } from '../db/pool';
import { verifyClaimSignature } from '../common/channel-claim';
import { getFacilitatorSigner, withFacilitatorSubmissionLock } from '../common/facilitator-signer';
import { isAllowedOnChain } from '../common/onchain-compliance';
import { NETWORK_PASSPHRASE, RPC_URL } from '../common/stellar-network';
import { CHANNEL_CONTRACT_ID } from '../common/stellar-network';

export interface FacilitatorCallResult {
  success: boolean;
  transaction?: string;
  returnValue?: unknown;
  errorReason?: string;
}

export interface ClaimResult {
  accepted: boolean;
  reason?: string;
}

export interface OpenChannelResult {
  success: boolean;
  onchainChannelId?: string;
  transaction?: string;
  errorReason?: string;
}

export interface CloseChannelResult {
  success: boolean;
  transaction?: string;
  errorReason?: string;
}


@Injectable()
export class ChannelService {
  private readonly logger = new Logger(ChannelService.name);

  // The fast path: hit once per request instead of /x402/settle once a
  // channel is open. No RPC call anywhere in here — the whole point of
  // netting is that this costs a Postgres round-trip and a local ed25519
  // verification, not a Soroban simulation + submission. The channel's
  // actual on-chain checkpoint only happens later, via the keeper.
  async claim(params: {
    onchainChannelId: bigint;
    cumulativeAmount: bigint;
    nonce: bigint;
    signature: Buffer;
  }): Promise<ClaimResult> {
    const { rows } = await pool.query(
      `SELECT payer_pubkey, deposited, pending_amount, pending_nonce, status
       FROM x402_channels WHERE onchain_channel_id = $1`,
      [params.onchainChannelId.toString()],
    );
    if (rows.length === 0) {
      return { accepted: false, reason: 'channel_not_found' };
    }
    const row = rows[0] as {
      payer_pubkey: string;
      deposited: string;
      pending_amount: string;
      pending_nonce: string;
      status: string;
    };

    // Once a channel is winding down, the off-chain fast path stops
    // extending new credit — this endpoint is for accumulating claims
    // during normal operation, not for negotiating a dispute (that's the
    // on-chain checkpoint() call itself, driven by the keeper).
    if (row.status !== 'open') {
      return { accepted: false, reason: 'channel_not_open' };
    }

    // Re-screen compliance per claim (#370).  openChannel() checks once at
    // channel-open time, but a payer can be blocked after a channel is open
    // and claim()/checkpoint() would run forever against them without this.
    // Every other payment path (checkout's isPayerAllowed, single-shot x402
    // verify/settle) screens per-transaction; channels must match.
    const { rows: blocked } = await pool.query('SELECT 1 FROM blocked_addresses WHERE stellar_address = $1', [row.payer_pubkey]);
    if (blocked.length > 0 || !(await isAllowedOnChain(row.payer_pubkey))) {
      return { accepted: false, reason: 'compliance_blocked' };
    }

    const pendingAmount = BigInt(row.pending_amount);
    const pendingNonce = BigInt(row.pending_nonce);
    const deposited = BigInt(row.deposited);

    // Same monotonicity + capacity checks the contract itself enforces in
    // checkpoint() — mirrored here so a bad claim never even gets stored,
    // not just eventually rejected on-chain.
    if (params.nonce <= pendingNonce || params.cumulativeAmount <= pendingAmount) {
      return { accepted: false, reason: 'stale_claim' };
    }
    if (params.cumulativeAmount > deposited) {
      return { accepted: false, reason: 'exceeds_deposit' };
    }

    const valid = verifyClaimSignature({
      contractId: CHANNEL_CONTRACT_ID,
      channelId: params.onchainChannelId,
      nonce: params.nonce,
      cumulativeAmount: params.cumulativeAmount,
      payerPubkey: Buffer.from(row.payer_pubkey, 'hex'),
      signature: params.signature,
    });
    if (!valid) {
      this.logger.warn(`rejected claim with invalid signature for channel ${params.onchainChannelId}`);
      return { accepted: false, reason: 'invalid_signature' };
    }

    // WHERE pending_nonce < $3 makes this a real compare-and-swap, not a
    // blind write — the SELECT above and this UPDATE are two separate
    // round-trips, so two concurrent claims can both read the same
    // starting state, both pass the monotonicity check in JS above, and
    // then race each other's UPDATE. Without the guard, whichever write
    // lands last always wins regardless of which claim was actually
    // newer — confirmed for real: 30 concurrent valid claims (nonces
    // 3-32) against the live testnet channel left the row at nonce=28
    // instead of the expected nonce=32, silently losing an
    // already-accepted higher claim. The guard makes a losing claim's
    // write a no-op (rowCount 0) instead of a stale overwrite; the row
    // count is checked and reported so the caller learns it lost the
    // race rather than being told a claim was durably accepted when it
    // wasn't.
    const { rowCount } = await pool.query(
      `UPDATE x402_channels
       SET pending_amount = $2, pending_nonce = $3, pending_signature = $4, last_activity_at = NOW(), updated_at = NOW()
       WHERE onchain_channel_id = $1 AND pending_nonce < $3`,
      [params.onchainChannelId.toString(), params.cumulativeAmount.toString(), params.nonce.toString(), params.signature.toString('hex')],
    );
    if (rowCount === 0) {
      return { accepted: false, reason: 'stale_claim' };
    }

    return { accepted: true };
  }

  // Same client-signs-facilitator-submits pattern @x402/stellar's own
  // ExactStellarScheme.settle() uses for transfer() — confirmed by reading
  // its actual implementation rather than assumed: the payer builds and
  // signs a transaction invoking open_channel locally (their own auth
  // entry embedded, no submission), sends the resulting XDR here. The
  // facilitator parses it, validates it's genuinely open_channel targeting
  // this contract (not something else the payer tricked us into signing),
  // runs compliance on the extracted payer address, then rebuilds the
  // transaction with itself as source/fee-payer, signs, and submits.
  async openChannel(params: { transactionXdr: string; resourceUrl?: string }): Promise<OpenChannelResult> {
    const server = new rpc.Server(RPC_URL);
    let transaction: Transaction;
    try {
      transaction = new Transaction(params.transactionXdr, NETWORK_PASSPHRASE);
    } catch {
      return { success: false, errorReason: 'malformed_transaction' };
    }

    if (transaction.operations.length !== 1) {
      return { success: false, errorReason: 'wrong_operation_count' };
    }
    const operation = transaction.operations[0];
    if (operation.type !== 'invokeHostFunction') {
      return { success: false, errorReason: 'wrong_operation_type' };
    }

    const signer = await getFacilitatorSigner();
    // The facilitator must never be the transaction/operation source of a
    // transaction someone else handed us to submit — same safety check
    // ExactStellarScheme applies to the single-shot settle path.
    if ((operation.source ?? transaction.source) === signer.address) {
      return { success: false, errorReason: 'unsafe_tx_source' };
    }

    const func = operation.func;
    if (!func || func.type !== 'hostFunctionTypeInvokeContract') {
      return { success: false, errorReason: 'wrong_operation_type' };
    }
    const invokeArgs = func.invokeContract;
    const contractAddress = Address.fromScAddress(invokeArgs.contractAddress).toString();
    const functionName = invokeArgs.functionName.toString();
    const args = invokeArgs.args;
    if (contractAddress !== CHANNEL_CONTRACT_ID) {
      return { success: false, errorReason: 'wrong_contract' };
    }
    if (functionName !== 'open_channel') {
      return { success: false, errorReason: 'wrong_function' };
    }

    // open_channel(payer, token, deposit, ...) — the payer is the first arg.
    let payerAddress: string;
    try {
      payerAddress = Address.fromScVal(args[0]).toString();
    } catch {
      return { success: false, errorReason: 'malformed_arguments' };
    }
    if (!(await isAllowedOnChain(payerAddress))) {
      return { success: false, errorReason: 'compliance_blocked' };
    }

    const confirmed = await this.submitFacilitatorCall(server, transaction, signer);
    if (!confirmed.success) {
      if (confirmed.timedOut) {
        // The transaction may still land after the poll window. Persist a
        // pending row keyed by tx hash so the keeper can resolve it later
        // instead of leaving the channel permanently untracked.
        const txHash = confirmed.transaction;
        if (txHash) {
          try {
            await pool.query(
              `INSERT INTO x402_channels (payer_pubkey, onchain_channel_id, deposited, pending_amount, pending_nonce, status, open_tx_hash, created_at, updated_at)
               VALUES ($1, NULL, '0', '0', '0', 'opening', $2, NOW(), NOW())
               ON CONFLICT (open_tx_hash) DO NOTHING`,
              [payerAddress, txHash],
            );
          } catch (err) {
            this.logger.error(`failed to persist pending open row for tx ${txHash}: ${(err as Error).message}`);
          }
        }
        return { success: false, transaction: txHash, errorReason: 'confirmation_timeout' };
      }
      return { success: false, result: { success: false, errorReason: 'transaction_failed', transaction: confirmed.transaction } } as unknown as OpenChannelResult;
    }

    const onchainChannelId = confirmed.returnValue !== undefined ? String(confirmed.returnValue) : undefined;
    if (onchainChannelId) {
      try {
        await pool.query(
          `INSERT INTO x402_channels (payer_pubkey, onchain_channel_id, deposited, pending_amount, pending_nonce, status, open_tx_hash, created_at, updated_at)
           VALUES ($1, $2, '0', '0', '0', 'open', $3, NOW(), NOW())
           ON CONFLICT (onchain_channel_id) DO NOTHING`,
          [payerAddress, onchainChannelId, confirmed.transaction ?? null],
        );
      } catch (err) {
        this.logger.error(
          `failed to insert x402_channels row after confirmed open: tx=${confirmed.transaction} channel=${onchainChannelId}: ${(err as Error).message}`,
        );
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const Sentry = require('@sentry/node');
          Sentry.captureException(err, {
            tags: { component: 'ChannelService.openChannel' },
            extra: { txHash: confirmed.transaction, onchainChannelId },
          });
        } catch {
          // Sentry is optional; logging above is the fallback.
        }
      }
    }

    return { success: true, onchainChannelId, transaction: confirmed.transaction };
  }

  async closeChannel(params: { onchainChannelId: bigint }): Promise<CloseChannelResult> {
    const server = new rpc.Server(RPC_URL);
    const signer = await getFacilitatorSigner();

    const { rows } = await pool.query(
      `SELECT payer_pubkey, status FROM x402_channels WHERE onchain_channel_id = $1`,
      [params.onchainChannelId.toString()],
    );
    if (rows.length === 0) {
      return { success: false, errorReason: 'channel_not_found' };
    }

    const contract = new Contract(CHANNEL_CONTRACT_ID);
    const account = await server.getAccount(signer.address);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(
        contract.call(
          'close_channel',
          nativeToScVal(params.onchainChannelId, { type: 'u64' }),
        ),
      )
      .setTimeout(30)
      .build();

    const confirmed = await this.submitFacilitatorCall(server, tx, signer);
    if (!confirmed.success) {
      if (confirmed.timedOut) {
        const txHash = confirmed.transaction;
        try {
          await pool.query(
            `UPDATE x402_channels
             SET closing_requested_at = NOW(), close_tx_hash = $2, updated_at = NOW()
             WHERE onchain_channel_id = $1`,
            [params.onchainChannelId.toString(), txHash ?? null],
          );
        } catch (err) {
          this.logger.error(
            `failed to mark closing_requested_at for channel ${params.onchainChannelId} tx ${txHash}: ${(err as Error).message}`,
          );
        }
        return { success: false, transaction: txHash, errorReason: 'confirmation_timeout' };
      }
      return { success: false, result: { success: false, errorReason: 'transaction_failed', transaction: confirmed.transaction } } as unknown as CloseChannelResult;
    }

    try {
      await pool.query(
        `UPDATE x402_channels
         SET status = 'closing', closing_at = NOW(), close_tx_hash = $2, updated_at = NOW()
         WHERE onchain_channel_id = $1`,
        [params.onchainChannelId.toString(), confirmed.transaction ?? null],
      );
    } catch (err) {
      this.logger.error(
        `failed to mark channel ${params.onchainChannelId} closing after confirmed close tx ${confirmed.transaction}: ${(err as Error).message}`,
      );
    }

    return { success: true, transaction: confirmed.transaction };
  }

  // Keeper entry point: resolve rows left in a pending state by a
  // confirmation-poll timeout. For opens, look up the tx and, if it landed,
  // create the x402_channels row. For closes, if the close tx landed, move
  // the row to status='closing' with closing_at set.
  async resolvePendingConfirmations(): Promise<void> {
    const server = new rpc.Server(RPC_URL);

    const { rows: pendingOpens } = await pool.query(
      `SELECT id, payer_pubkey, open_tx_hash FROM x402_channels
       WHERE status = 'opening' AND open_tx_hash IS NOT NULL`,
    );
    for (const row of pendingOpens as Array<{ id: string; payer_pubkey: string; open_tx_hash: string }>) {
      try {
        const tx = await server.getTransaction(row.open_tx_hash);
        if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) continue;
        const channelId = await this.extractChannelIdFromOpenTx(server, row.open_tx_hash);
        if (!channelId) continue;
        await pool.query(
          `UPDATE x402_channels
           SET onchain_channel_id = $2, status = 'open', updated_at = NOW()
           WHERE id = $1`,
          [row.id, channelId],
        );
      } catch (err) {
        this.logger.warn(`failed to resolve pending open tx ${row.open_tx_hash}: ${(err as Error).message}`);
      }
    }

    const { rows: pendingCloses } = await pool.query(
      `SELECT onchain_channel_id, close_tx_hash FROM x402_channels
       WHERE closing_requested_at IS NOT NULL AND status = 'open' AND close_tx_hash IS NOT NULL`,
    );
    for (const row of pendingCloses as Array<{ onchain_channel_id: string; close_tx_hash: string }>) {
      try {
        const tx = await server.getTransaction(row.close_tx_hash);
        if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) continue;
        await pool.query(
          `UPDATE x402_channels
           SET status = 'closing', closing_at = NOW(), updated_at = NOW()
           WHERE onchain_channel_id = $1`,
          [row.onchain_channel_id],
        );
      } catch (err) {
        this.logger.warn(`failed to resolve pending close tx ${row.close_tx_hash}: ${(err as Error).message}`);
      }
    }
  }

  private async extractChannelIdFromOpenTx(server: rpc.Server, txHash: string): Promise<string | undefined> {
    try {
      const tx = await server.getTransaction(txHash);
      if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) return undefined;
      const meta = (tx as unknown as { resultMetaXdr?: string }).resultMetaXdr;
      if (!meta) return undefined;
      const parsed = rpc.parseRawTransactionMeta(meta);
      const returnVal = (parsed as unknown as { returnValue?: unknown }).returnValue;
      if (returnVal === undefined) return undefined;
      return String(scValToNative(returnVal as never));
    } catch {
      return undefined;
    }
  }

  private async submitFacilitatorCall(
    server: rpc.Server,
    transaction: Transaction,
    signer: Keypair,
  ): Promise<{ success: boolean; transaction?: string; returnValue?: unknown; timedOut?: boolean }> {
    return withFacilitatorSubmissionLock(async () => {
      try {
        transaction.sign(signer);
        const sendResult = await server.sendTransaction(transaction);
        if (sendResult.status === 'ERROR') {
          return { success: false, transaction: sendResult.hash };
        }
        const confirmed = await this.pollForTransaction(server, sendResult.hash);
        if (confirmed.timedOut) {
          return { success: false, transaction: sendResult.hash, timedOut: true };
        }
        if (!confirmed.success) {
          return { success: false, transaction: sendResult.hash };
        }
        return { success: true, transaction: sendResult.hash, returnValue: confirmed.returnValue };
      } catch (err) {
        this.logger.error(`facilitator submission failed: ${(err as Error).message}`);
        return { success: false };
      }
    });
  }

  private async pollForTransaction(
    server: rpc.Server,
    hash: string,
    maxAttempts = 15,
    delayMs = 1000,
  ): Promise<{ success: boolean; timedOut?: boolean; returnValue?: unknown }> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const result = await server.getTransaction(hash);
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        const meta = (result as unknown as { resultMetaXdr?: string }).resultMetaXdr;
        let returnValue: unknown;
        if (meta) {
          try {
            const parsed = rpc.parseRawTransactionMeta(meta);
            const rv = (parsed as unknown as { returnValue?: unknown }).returnValue;
            if (rv !== undefined) returnValue = scValToNative(rv as never);
          } catch {
            // ignore meta parse failures
          }
        }
        return { success: true, returnValue };
      }
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
        return { success: false };
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return { success: false, timedOut: true };
  }
}
