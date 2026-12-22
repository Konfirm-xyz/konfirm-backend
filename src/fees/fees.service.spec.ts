import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Account, Keypair } from '@stellar/stellar-sdk';
import { FeesService, totalsByAsset } from './fees.service';
import { fromStroops, toStroops } from '../common/money-rules';
import { pool } from '../db/pool';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, jest } from '@jest/globals';

describe('fee arithmetic', () => {
  it('converts to stroops and back without drift', () => {
    expect(toStroops('0.1000000')).toBe(1_000_000n);
    expect(fromStroops(toStroops('12.3456789'))).toBe('12.3456789');
    expect(fromStroops(toStroops('0.0000001'))).toBe('0.0000001');
    expect(fromStroops(0n)).toBe('0.0000000');
  });

  it('sums many small fees exactly, where floats would drift', () => {
    // 0.1 + 0.2 is not 0.3 in binary floating point. Settlement must be exact.
    const rows = [
      { id: '1', fee_owed_raw: '0.1000000', fee_asset_code: 'XLM', fee_asset_issuer: null },
      { id: '2', fee_owed_raw: '0.2000000', fee_asset_code: 'XLM', fee_asset_issuer: null },
    ];
    expect(totalsByAsset(rows)).toEqual([{ code: 'XLM', issuer: null, amount: '0.3000000', payments: 2 }]);
  });

  it('keeps each asset and issuer separate', () => {
    const rows = [
      { id: '1', fee_owed_raw: '1.0000000', fee_asset_code: 'USDC', fee_asset_issuer: 'GISSUER' },
      { id: '2', fee_owed_raw: '2.0000000', fee_asset_code: 'USDC', fee_asset_issuer: 'GOTHER' },
      { id: '3', fee_owed_raw: '0.5000000', fee_asset_code: 'USDC', fee_asset_issuer: 'GISSUER' },
    ];
    const totals = totalsByAsset(rows);
    expect(totals).toHaveLength(2);
    expect(totals.find((t) => t.issuer === 'GISSUER')).toMatchObject({ amount: '1.5000000', payments: 2 });
    expect(totals.find((t) => t.issuer === 'GOTHER')).toMatchObject({ amount: '2.0000000', payments: 1 });
  });
});

// Real Postgres (konfirm_test, see test/env.ts). Only the Horizon calls are
// stubbed, so nothing here touches the network.
describe('fee settlements (Postgres)', () => {
  const merchantIds: string[] = [];
  let nextMuxedId = 1;

  async function seedMerchant(stellarAddress: string | null = null): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO merchants (id, email, password_hash, name, stellar_base_address) VALUES ($1, $2, 'test', 'test', $3)`,
      [id, `${id}@example.test`, stellarAddress],
    );
    merchantIds.push(id);
    return id;
  }

  async function seedPayment(
    merchantId: string,
    feeOwed: string,
    feeStatus = 'owed',
    settlementId: string | null = null,
  ): Promise<string> {
    const token = randomUUID();
    const { rows } = await pool.query(
      `INSERT INTO payments (
         merchant_id, muxed_id, muxed_address, payer_address, asset_code,
         amount_usdc, net_usdc, paging_token, tx_hash, ledger_sequence,
         fee_status, fee_owed_raw, fee_asset_code, fee_settlement_id
       ) VALUES ($1, $2, 'muxed', 'payer', 'XLM', 1, 1, $3, $4, 1, $5, $6, 'XLM', $7)
       RETURNING id`,
      [merchantId, nextMuxedId++, `paging-${token}`, `payment-${token}`, feeStatus, feeOwed, settlementId],
    );
    return rows[0].id;
  }

  async function seedSettlement(merchantId: string): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO fee_settlements (id, merchant_id, tx_hash, unsigned_xdr, expires_at)
       VALUES ($1, $2, $3, 'test', NOW() + INTERVAL '1 hour')`,
      [id, merchantId, id.replace(/-/g, '')],
    );
    return id;
  }

  // A pending settlement with one claimed payment, as createSettlement()
  // leaves it.
  async function seedClaimedSettlement(feeOwed = '1.0000000') {
    const merchantId = await seedMerchant();
    const settlementId = await seedSettlement(merchantId);
    const paymentId = await seedPayment(merchantId, feeOwed, 'claimed', settlementId);
    await pool.query('INSERT INTO fee_settlement_items (settlement_id, payment_id, amount) VALUES ($1, $2, $3)', [
      settlementId,
      paymentId,
      feeOwed,
    ]);
    return { merchantId, settlementId, paymentId };
  }

  async function stateOf(settlementId: string, paymentId: string) {
    const { rows } = await pool.query(
      `SELECT s.status, s.confirmed_at, p.fee_status, p.fee_owed_raw::text, p.fee_settlement_id
       FROM fee_settlements s, payments p
       WHERE s.id = $1 AND p.id = $2`,
      [settlementId, paymentId],
    );
    return rows[0];
  }

  // Every client checked out of the pool fails statements matching `failOn`
  // until the returned function is called.
  function failPooledStatements(failOn: RegExp): () => void {
    const originalConnect = pool.connect;
    const realConnect = pool.connect.bind(pool);
    const restores: Array<() => void> = [];
    pool.connect = (async () => {
      const client = await realConnect();
      const realQuery = client.query;
      client.query = ((text: unknown, ...rest: unknown[]) => {
        if (typeof text === 'string' && failOn.test(text)) return Promise.reject(new Error('simulated failure'));
        return (realQuery as (...args: unknown[]) => unknown).call(client, text, ...rest);
      }) as unknown as typeof client.query;
      restores.push(() => {
        client.query = realQuery;
      });
      return client;
    }) as typeof pool.connect;
    return () => {
      for (const restore of restores) restore();
      pool.connect = originalConnect;
    };
  }

  afterEach(async () => {
    if (merchantIds.length === 0) return;
    const ids = merchantIds.splice(0);
    await pool.query('DELETE FROM payments WHERE merchant_id = ANY($1::uuid[])', [ids]);
    await pool.query('DELETE FROM fee_settlements WHERE merchant_id = ANY($1::uuid[])', [ids]);
    await pool.query('DELETE FROM merchants WHERE id = ANY($1::uuid[])', [ids]);
  });

  afterAll(async () => {
    await pool.end();
  });

  describe('createSettlement()', () => {
    it('claims each owed payment exactly once when two requests race', async () => {
      const fees = new FeesService();
      const merchantId = await seedMerchant(Keypair.random().publicKey());
      const paymentIds = [await seedPayment(merchantId, '0.5000000'), await seedPayment(merchantId, '0.2500000')];
      jest
        .spyOn((fees as any).horizon, 'loadAccount')
        .mockImplementation(async (address: any) => new Account(address, '1'));

      const results = await Promise.allSettled([fees.createSettlement(merchantId), fees.createSettlement(merchantId)]);

      const settlements = await pool.query('SELECT id FROM fee_settlements WHERE merchant_id = $1', [merchantId]);
      expect(settlements.rows).toHaveLength(1);
      const settlementId = settlements.rows[0].id;
      // The loser either finds nothing left to claim, or (if it ran after the
      // winner committed) gets the winner's settlement back.
      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
      for (const r of results) {
        if (r.status === 'fulfilled') expect(r.value.settlement_id).toBe(settlementId);
        else expect(r.reason).toBeInstanceOf(NotFoundException);
      }

      const items = await pool.query(
        `SELECT payment_id, COUNT(*)::int AS n FROM fee_settlement_items
         WHERE payment_id = ANY($1::uuid[]) GROUP BY payment_id`,
        [paymentIds],
      );
      expect(items.rows).toHaveLength(2);
      expect(items.rows.every((row) => row.n === 1)).toBe(true);
      const claimed = await pool.query(
        `SELECT COUNT(*)::int AS n FROM payments WHERE id = ANY($1::uuid[]) AND fee_status = 'claimed' AND fee_settlement_id = $2`,
        [paymentIds, settlementId],
      );
      expect(claimed.rows[0].n).toBe(2);
    });

  describe('disputeSettlement()', () => {
    it('returns 409 and confirms the settlement when the tx already landed on-chain', async () => {
      const fees = new FeesService();
      const { settlementId, paymentId } = await seedClaimedSettlement();
      const { rows } = await pool.query('SELECT tx_hash FROM fee_settlements WHERE id = $1', [settlementId]);
      const txHash = rows[0].tx_hash;

      jest.spyOn((fees as any).horizon, 'transactions').mockReturnValue({
        transaction: () => ({
          call: async () => ({ successful: true, hash: txHash, ledger_attr: 1 }),
        }),
      } as any);

      await expect(fees.disputeSettlement(settlementId)).rejects.toBeInstanceOf(ConflictException);

      const state = await stateOf(settlementId, paymentId);
      expect(state.status).toBe('confirmed');
      expect(state.confirmed_at).not.toBeNull();
      expect(state.fee_status).toBe('paid');
    });
  });

  describe('sweepPendingLocked()', () => {
    it('reconciles a disputed settlement whose tx landed before expiry', async () => {
      const fees = new FeesService();
      const { settlementId, paymentId } = await seedClaimedSettlement();
      const { rows } = await pool.query('SELECT tx_hash FROM fee_settlements WHERE id = $1', [settlementId]);
      const txHash = rows[0].tx_hash;

      // Simulate a dispute that released the payment back to owed.
      await pool.query(`UPDATE fee_settlements SET status = 'disputed' WHERE id = $1`, [settlementId]);
      await pool.query(`UPDATE payments SET fee_status = 'owed', fee_settlement_id = NULL WHERE id = $1`, [paymentId]);

      jest.spyOn((fees as any).horizon, 'transactions').mockReturnValue({
        transaction: () => ({
          call: async () => ({ successful: true, hash: txHash, ledger_attr: 1 }),
        }),
      } as any);

      await (fees as any).sweepPendingLocked();

      const state = await stateOf(settlementId, paymentId);
      expect(state.status).toBe('confirmed');
      expect(state.confirmed_at).not.toBeNull();
      expect(state.fee_status).toBe('paid');
    it('rejects a partial selection while a different settlement is pending', async () => {
      const fees = new FeesService();
      const { merchantId, settlementId } = await seedClaimedSettlement();

      await expect(
        fees.createSettlement(merchantId),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(settlementId).toBeTruthy();
    });
  });

  describe('sweepPending()', () => {
    it('isolates a per-row Horizon error and still confirms later settlements', async () => {
      const fees = new FeesService();
      const first = await seedClaimedSettlement();
      const second = await seedClaimedSettlement();

      const lookup = jest.spyOn(fees as any, 'lookup');
      lookup.mockImplementation(async (txHash: string) => {
        if (txHash === first.settlementId.replace(/-/g, '')) {
          const err: any = new Error('Horizon unavailable');
          err.response = { status: 503 };
          throw err;
        }
        return { successful: true };
      });

      const result = await fees.sweepPending();

      expect(result.errored).toBeGreaterThanOrEqual(1);
      expect(result.confirmed).toBeGreaterThanOrEqual(1);

      const secondState = await stateOf(second.settlementId, second.paymentId);
      expect(secondState.status).toBe('confirmed');
      expect(secondState.fee_status).toBe('settled');

      const firstState = await stateOf(first.settlementId, first.paymentId);
      expect(firstState.status).toBe('pending');
      expect(firstState.fee_status).toBe('claimed');
    });
  });
});
