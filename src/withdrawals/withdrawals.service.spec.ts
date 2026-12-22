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
import { BadRequestException } from '@nestjs/common';
import { Account, Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { describe, expect, it, jest } from '@jest/globals';
import { WithdrawalsService } from './withdrawals.service';
import { NETWORK_PASSPHRASE } from '../common/stellar-network';

describe('WithdrawalsService.prepareWithdrawalTx anchor response validation', () => {
  const merchant = Keypair.random().publicKey();
  const anchorAccount = Keypair.random().publicKey();

  function makeService() {
    const service = new WithdrawalsService();
    // Stub the Horizon read so the test never touches the network.
    jest.spyOn(service['horizon'], 'loadAccount').mockResolvedValue(new Account(merchant, '1') as never);
    return service;
  }

  const validTxn = {
    status: 'pending_user_transfer_start',
    amount_in: '10.5',
    withdraw_anchor_account: anchorAccount,
    withdraw_memo: '12345',
    withdraw_memo_type: 'id',
  };

  it('returns 400 instead of a 500 when the anchor response has no transaction', async () => {
    const service = makeService();
    await expect(service.prepareWithdrawalTx(merchant, 'XLM', undefined)).rejects.toThrow(
      new BadRequestException('the cash-out partner has not confirmed transfer details yet'),
    );
  });

  it('returns 400 when the anchor account is not a valid Stellar address', async () => {
    const service = makeService();
    await expect(
      service.prepareWithdrawalTx(merchant, 'XLM', { ...validTxn, withdraw_anchor_account: 'not-an-address' }),
    ).rejects.toThrow(new BadRequestException('the cash-out partner returned an invalid destination'));
  });

  it('builds the payment to a valid anchor account', async () => {
    const service = makeService();
    const { xdr, network_passphrase } = await service.prepareWithdrawalTx(merchant, 'XLM', validTxn);
    expect(network_passphrase).toBe(NETWORK_PASSPHRASE);
    const tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    expect(tx.operations[0]).toMatchObject({ type: 'payment', destination: anchorAccount });
  });
});
