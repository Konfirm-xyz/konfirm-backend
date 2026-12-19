import { ConflictException } from '@nestjs/common';
import { Account, Keypair, Transaction } from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE } from '../common/stellar-network';
import { WithdrawalsService } from './withdrawals.service';

describe('WithdrawalsService.prepareWithdrawalTx', () => {
  const sourceAddress = Keypair.random().publicKey();
  const anchorAddress = Keypair.random().publicKey();
  let service: WithdrawalsService;

  const baseTxn = {
    status: 'pending_user_transfer_start',
    withdraw_anchor_account: anchorAddress,
    withdraw_memo: '123456',
    withdraw_memo_type: 'id',
    amount_in: '10.0000000',
  };

  beforeEach(() => {
    service = new WithdrawalsService();
    (service as unknown as { horizon: { loadAccount: jest.Mock } }).horizon = {
      loadAccount: jest.fn().mockResolvedValue(new Account(sourceAddress, '1')),
    };
  });

  it('builds an unsigned payment XDR when status is pending_user_transfer_start', async () => {
    const result = await service.prepareWithdrawalTx(sourceAddress, 'XLM', baseTxn);
    expect(result.network_passphrase).toBe(NETWORK_PASSPHRASE);
    const tx = new Transaction(result.xdr, NETWORK_PASSPHRASE);
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0]).toMatchObject({
      type: 'payment',
      destination: anchorAddress,
      amount: '10.0000000',
    });
  });

  it('throws 409 Conflict when status is completed', async () => {
    await expect(
      service.prepareWithdrawalTx(sourceAddress, 'XLM', { ...baseTxn, status: 'completed' }),
    ).rejects.toThrow(new ConflictException('this cash-out is not waiting for your payment (status: completed)'));
  });

  it('throws 409 Conflict when status is pending_anchor', async () => {
    await expect(
      service.prepareWithdrawalTx(sourceAddress, 'XLM', { ...baseTxn, status: 'pending_anchor' }),
    ).rejects.toThrow(new ConflictException('this cash-out is not waiting for your payment (status: pending_anchor)'));
  });
});
