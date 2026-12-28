import { BadRequestException, ConflictException, HttpException } from '@nestjs/common';
import { Account, Asset, BASE_FEE, FeeBumpTransaction, Keypair, Memo, Operation, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { pool } from '../db/pool';
import { recordPreparedTx, submitPreparedTx } from './prepared-tx';
import { NETWORK_PASSPHRASE } from './stellar-network';

// Real Postgres (throwaway test DB); Horizon is a stub — nothing is sent to a network.
describe('prepared transaction relay', () => {
  const payer = Keypair.random();
  const dest = Keypair.random().publicKey();
  const stamp = Date.now();
  let merchantId: string;
  let otherMerchantId: string;
  let seq = 100;

  const build = (amount = '5', memo = 'm1', timeout = 60): Transaction =>
    new TransactionBuilder(new Account(payer.publicKey(), String(seq++)), { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(Operation.payment({ destination: dest, asset: Asset.native(), amount }))
      .addMemo(Memo.text(memo))
      .setTimeout(timeout)
      .build();
  const signed = (tx: Transaction) => {
    const copy = TransactionBuilder.fromXDR(tx.toXDR(), NETWORK_PASSPHRASE) as Transaction;
    copy.sign(payer);
    return copy.toXDR();
  };
  const horizonOk = () => ({ submitTransaction: jest.fn(async (tx: Transaction) => ({ hash: Buffer.from(tx.hash()).toString('hex'), ledger: 42 })) });

  beforeAll(async () => {
    const mk = async (tag: string) =>
      (
        await pool.query<{ id: string }>(
          `INSERT INTO merchants (email, name, stellar_base_address, password_hash) VALUES ($1, 'P', $2, 'h') RETURNING id`,
          [`prepared-${tag}-${stamp}@example.com`, payer.publicKey()],
        )
      ).rows[0].id;
    merchantId = await mk('a');
    otherMerchantId = await mk('b');
  });
  afterAll(async () => {
    await pool.query('DELETE FROM prepared_transactions WHERE source = $1', [payer.publicKey()]);
    await pool.query('DELETE FROM merchants WHERE id = ANY($1::uuid[])', [[merchantId, otherMerchantId]]);
    await pool.end();
  });

  it('relays exactly the prepared transaction and records the result', async () => {
    const tx = build();
    await recordPreparedTx('withdrawal', tx, merchantId);
    const horizon = horizonOk();
    const res = await submitPreparedTx('withdrawal', signed(tx), merchantId, horizon);
    const hash = Buffer.from(tx.hash()).toString('hex');
    expect(res).toEqual({ hash, ledger: 42 });
    expect(horizon.submitTransaction).toHaveBeenCalledTimes(1);
    const { rows } = await pool.query('SELECT result_hash, submitted_at FROM prepared_transactions WHERE tx_hash = $1', [hash]);
    expect(rows[0].result_hash).toBe(hash);
    expect(rows[0].submitted_at).not.toBeNull();
  });

  it('refuses a double submit without relaying again', async () => {
    const tx = build();
    await recordPreparedTx('withdrawal', tx, merchantId);
    const horizon = horizonOk();
    await submitPreparedTx('withdrawal', signed(tx), merchantId, horizon);
    await expect(submitPreparedTx('withdrawal', signed(tx), merchantId, horizon)).rejects.toBeInstanceOf(ConflictException);
    expect(horizon.submitTransaction).toHaveBeenCalledTimes(1);
  });

  it('relays at most once under concurrent submits', async () => {
    const tx = build();
    await recordPreparedTx('deposit_transfer', tx, null);
    const horizon = horizonOk();
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => submitPreparedTx('deposit_transfer', signed(tx), null, horizon)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(horizon.submitTransaction).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a different amount', () => build('500')],
    ['a different memo', () => build('5', 'other')],
  ])('refuses %s (not what was prepared)', async (_label, tamper) => {
    const prepared = build();
    await recordPreparedTx('withdrawal', prepared, merchantId);
    seq--; // same source + sequence, different content
    const tampered = tamper();
    const horizon = horizonOk();
    await expect(submitPreparedTx('withdrawal', signed(tampered), merchantId, horizon)).rejects.toThrow(/not the transaction that was prepared/);
    expect(horizon.submitTransaction).not.toHaveBeenCalled();
  });

  it("refuses another merchant's prepared transaction and a kind mismatch", async () => {
    const tx = build();
    await recordPreparedTx('withdrawal', tx, merchantId);
    const horizon = horizonOk();
    await expect(submitPreparedTx('withdrawal', signed(tx), otherMerchantId, horizon)).rejects.toBeInstanceOf(BadRequestException);
    await expect(submitPreparedTx('deposit_transfer', signed(tx), null, horizon)).rejects.toBeInstanceOf(BadRequestException);
    expect(horizon.submitTransaction).not.toHaveBeenCalled();
  });

  it('refuses unsigned, malformed and fee-bump envelopes', async () => {
    const tx = build();
    await recordPreparedTx('withdrawal', tx, merchantId);
    const horizon = horizonOk();
    await expect(submitPreparedTx('withdrawal', tx.toXDR(), merchantId, horizon)).rejects.toThrow(/not signed/);
    await expect(submitPreparedTx('withdrawal', 'AAAA', merchantId, horizon)).rejects.toThrow(/not a valid/);
    const inner = TransactionBuilder.fromXDR(signed(tx), NETWORK_PASSPHRASE) as Transaction;
    const bump: FeeBumpTransaction = TransactionBuilder.buildFeeBumpTransaction(payer, '1000', inner, NETWORK_PASSPHRASE);
    bump.sign(payer);
    await expect(submitPreparedTx('withdrawal', bump.toXDR(), merchantId, horizon)).rejects.toThrow(/fee-bump/);
    expect(horizon.submitTransaction).not.toHaveBeenCalled();
  });

  it('refuses an expired prepared transaction', async () => {
    const tx = build();
    await recordPreparedTx('withdrawal', tx, merchantId);
    await pool.query(`UPDATE prepared_transactions SET expires_at = NOW() - INTERVAL '1 second' WHERE tx_hash = $1`, [
      Buffer.from(tx.hash()).toString('hex'),
    ]);
    const horizon = horizonOk();
    await expect(submitPreparedTx('withdrawal', signed(tx), merchantId, horizon)).rejects.toThrow(/expired/);
    expect(horizon.submitTransaction).not.toHaveBeenCalled();
  });

  it("passes Horizon's result codes back as a 400", async () => {
    const tx = build();
    await recordPreparedTx('withdrawal', tx, merchantId);
    const horizon = {
      submitTransaction: jest.fn(async () => {
        throw Object.assign(new Error('Request failed with status code 400'), {
          response: { status: 400, data: { title: 'Transaction Failed', extras: { result_codes: { transaction: 'tx_bad_seq' } } } },
        });
      }),
    };
    const err = await submitPreparedTx('withdrawal', signed(tx), merchantId, horizon).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toEqual({ message: 'Transaction Failed', extras: { result_codes: { transaction: 'tx_bad_seq' } } });
    const { rows } = await pool.query('SELECT last_error FROM prepared_transactions WHERE tx_hash = $1', [Buffer.from(tx.hash()).toString('hex')]);
    expect(rows[0].last_error).toContain('tx_bad_seq');
  });

  it('keeps a timed-out submission claimed (502) so it is not relayed twice', async () => {
    const tx = build();
    await recordPreparedTx('withdrawal', tx, merchantId);
    const horizon = { submitTransaction: jest.fn(async () => { throw Object.assign(new Error('timeout'), { response: { status: 504 } }); }) };
    const err = await submitPreparedTx('withdrawal', signed(tx), merchantId, horizon).catch((e) => e);
    expect(err.getStatus()).toBe(502);
    await expect(submitPreparedTx('withdrawal', signed(tx), merchantId, horizon)).rejects.toBeInstanceOf(ConflictException);
    expect(horizon.submitTransaction).toHaveBeenCalledTimes(1);
  });
});
