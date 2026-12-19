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
