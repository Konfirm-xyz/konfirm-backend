import { BadRequestException, ConflictException, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { FeeBumpTransaction, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { pool } from '../db/pool';
import { NETWORK_PASSPHRASE } from './stellar-network';

// Server-prepared transactions and the only way to relay them.
//
// prepare: the server builds the unsigned tx, records its hash here, and
// returns the XDR for the user's wallet to sign.
// submit: the signed envelope's hash must equal a recorded, unexpired,
// not-yet-submitted row of the same kind (and, for merchant flows, the same
// merchant). Signatures are not part of the hash, so any change to source,
// destination, amount, asset, memo, fee, sequence or time bounds produces a
// different hash and is refused. The row is claimed atomically before the
// Horizon call, so a double-submit can't relay twice.

export type PreparedKind = 'withdrawal' | 'deposit_transfer';

const logger = new Logger('PreparedTx');
// Grace past the tx's own maxTime: Horizon rejects it after maxTime anyway.
const EXPIRY_GRACE_SECONDS = 30;
const FALLBACK_TTL_SECONDS = 10 * 60;

export async function recordPreparedTx(kind: PreparedKind, tx: Transaction, merchantId: string | null): Promise<void> {
  const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
  const expiresAt =
    maxTime > 0 ? new Date((maxTime + EXPIRY_GRACE_SECONDS) * 1000) : new Date(Date.now() + FALLBACK_TTL_SECONDS * 1000);
  await pool.query(
    `INSERT INTO prepared_transactions (tx_hash, kind, merchant_id, source, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tx_hash) DO NOTHING`,
    [Buffer.from(tx.hash()).toString('hex'), kind, merchantId, tx.source, expiresAt],
  );
  // Opportunistic cleanup so the table stays small; never blocks prepare.
  pool
    .query(`DELETE FROM prepared_transactions WHERE expires_at < NOW() - INTERVAL '1 day'`)
    .catch((err) => logger.warn(`prepared_transactions cleanup failed: ${err instanceof Error ? err.message : err}`));
}

export interface SubmitResult {
  hash: string;
  ledger?: number;
}

// Horizon.Server satisfies this; tests pass a stub.
export interface Submitter {
  submitTransaction(tx: Transaction): Promise<{ hash: string; ledger?: number }>;
}

function parseSigned(xdr: string): Transaction {
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
  } catch {
    throw new BadRequestException('transaction is not a valid signed Stellar transaction');
  }
  if (parsed instanceof FeeBumpTransaction) {
    throw new BadRequestException('fee-bump transactions are not accepted here');
  }
  if (parsed.signatures.length === 0) {
    throw new BadRequestException('transaction is not signed');
  }
  return parsed;
}

export async function submitPreparedTx(
  kind: PreparedKind,
  signedXdr: string,
  merchantId: string | null,
  horizon: Submitter,
): Promise<SubmitResult> {
  const tx = parseSigned(signedXdr);
  const hash = Buffer.from(tx.hash()).toString('hex');

  const claimed = await pool.query(
    `UPDATE prepared_transactions SET submitted_at = NOW()
     WHERE tx_hash = $1 AND kind = $2 AND merchant_id IS NOT DISTINCT FROM $3
       AND submitted_at IS NULL AND expires_at > NOW()
     RETURNING tx_hash`,
    [hash, kind, merchantId],
  );
  if (!claimed.rowCount) {
    const { rows } = await pool.query<{ submitted_at: Date | null; expired: boolean }>(
      `SELECT submitted_at, expires_at <= NOW() AS expired FROM prepared_transactions
       WHERE tx_hash = $1 AND kind = $2 AND merchant_id IS NOT DISTINCT FROM $3`,
      [hash, kind, merchantId],
    );
    if (rows[0]?.submitted_at) throw new ConflictException('this transaction was already submitted');
    if (rows[0]?.expired) throw new BadRequestException('this transaction has expired — prepare it again');
    logger.warn(`refused submit-tx (${kind}) for a transaction this server did not prepare: ${hash}`);
    throw new BadRequestException('this is not the transaction that was prepared for you — prepare it again');
  }

  try {
    const res = await horizon.submitTransaction(tx);
    await pool.query('UPDATE prepared_transactions SET result_hash = $2, last_error = NULL WHERE tx_hash = $1', [hash, res.hash]);
    logger.log(`submitted ${kind} tx ${res.hash}`);
    return { hash: res.hash, ledger: res.ledger };
  } catch (err) {
    const data = (err as { response?: { status?: number; data?: { title?: string; extras?: { result_codes?: unknown } } } })
      .response;
    const codes = data?.data?.extras?.result_codes;
    const message = codes ? JSON.stringify(codes) : err instanceof Error ? err.message : String(err);
    await pool
      .query('UPDATE prepared_transactions SET last_error = $2 WHERE tx_hash = $1', [hash, message.slice(0, 500)])
      .catch(() => undefined);
    logger.warn(`Horizon rejected ${kind} tx ${hash}: ${message}`);
    if (data?.status && data.status >= 400 && data.status < 500) {
      // Horizon's own result codes, in the shape the frontend reads.
      throw new HttpException(
        { message: data.data?.title ?? 'the network rejected this transaction', extras: { result_codes: codes } },
        HttpStatus.BAD_REQUEST,
      );
    }
    // Timeout / 5xx: the tx may still land, so the row stays claimed and the
    // caller should poll status rather than resubmit.
    throw new HttpException(
      { message: 'the network did not confirm the submission in time — check status before retrying' },
      HttpStatus.BAD_GATEWAY,
    );
  }
}
