import { ConflictException } from '@nestjs/common';
import { Account, Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE } from '../common/stellar-network';
import { AdminTreasurySettlementsService } from './admin-treasury-settlements.service';

jest.mock('../db/pool', () => ({ pool: { query: jest.fn() } }));
import { pool } from '../db/pool';

// Unit-level check with a mocked pool (not a live run) for #453: a submit that
// loses the atomic claim must 409 before sendTransaction and never touch status.
describe('AdminTreasurySettlementsService.submitSigned claim (#453)', () => {
  it('returns 409 and does not mark the build failed when the claim is lost', async () => {
    const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '1'), { fee: '100', networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(Operation.bumpSequence({ bumpTo: '10' }))
      .setTimeout(30)
      .build();
    const hash = Buffer.from(tx.hash()).toString('hex');
    const queries: string[] = [];
    (pool.query as jest.Mock).mockImplementation(async (sql: string) => {
      queries.push(sql);
      if (sql.includes('SELECT id, kind')) {
        return { rows: [{ id: 'b1', kind: 'approve', onchain_settlement_id: '1', tx_hash: hash, status: 'pending', expires_at: new Date(Date.now() + 60000).toISOString() }] };
      }
      return { rows: [] }; // claim UPDATE matches nothing
    });
    const service = new AdminTreasurySettlementsService();
    await expect(service.submitSigned(tx.toXDR(), 'b1')).rejects.toBeInstanceOf(ConflictException);
    expect(queries.some((q) => q.includes("status = 'failed'"))).toBe(false);
  });
});
