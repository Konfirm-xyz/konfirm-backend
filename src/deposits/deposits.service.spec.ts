import { BadRequestException } from '@nestjs/common';
import { Account, Horizon, Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE } from '../common/stellar-network';
import { DepositsService } from './deposits.service';

function notFound(): Error {
  return Object.assign(new Error('Not Found'), { response: { status: 404 } });
}

describe('DepositsService.prepareTransferPayment', () => {
  const from = Keypair.random().publicKey();
  const service = new DepositsService();
  // destination address -> behaviour of Horizon's loadAccount for it
  let accounts: Record<string, { balances: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string }> } | 'missing'>;

  beforeEach(() => {
    accounts = {};
    jest.spyOn(Horizon.Server.prototype, 'loadAccount').mockImplementation(async (id: string) => {
      const found = id === from ? { balances: [{ asset_type: 'native' }] } : accounts[id];
      if (!found || found === 'missing') throw notFound();
      return new Account(id, '1') as never;
    });
  });

  afterEach(() => jest.restoreAllMocks());

  function decodeOps(xdr: string) {
    const tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE) as unknown as {
      operations: Array<{ type: string }>;
    };
    return tx.operations;
  }

  it('XLM to an unfunded account builds a createAccount op', async () => {
    const to = Keypair.random().publicKey();
    accounts[to] = 'missing';

    const { xdr } = await service.prepareTransferPayment(from, to, 'XLM', '5');
    const ops = decodeOps(xdr);

    expect(ops).toHaveLength(1);
    expect(ops[0].type).toBe('createAccount');
  });

  it('XLM to a funded account still builds a payment op', async () => {
    const to = Keypair.random().publicKey();
    accounts[to] = { balances: [{ asset_type: 'native' }] };

    const { xdr } = await service.prepareTransferPayment(from, to, 'XLM', '5');
    expect(decodeOps(xdr)[0].type).toBe('payment');
  });

  it('rejects an XLM amount below the base reserve for an unfunded account with 400', async () => {
    const to = Keypair.random().publicKey();
    accounts[to] = 'missing';

    await expect(service.prepareTransferPayment(from, to, 'XLM', '0.5')).rejects.toThrow(BadRequestException);
    await expect(service.prepareTransferPayment(from, to, 'XLM', '0.5')).rejects.toThrow(/at least 1 XLM/);
  });

  it('propagates non-404 Horizon errors instead of treating the account as unfunded', async () => {
    const to = Keypair.random().publicKey();
    jest.spyOn(Horizon.Server.prototype, 'loadAccount').mockImplementation(async (id: string) => {
      if (id === from) return new Account(id, '1') as never;
      throw Object.assign(new Error('Service Unavailable'), { response: { status: 503 } });
    });

    await expect(service.prepareTransferPayment(from, to, 'XLM', '5')).rejects.toThrow('Service Unavailable');
  });

  it('USDC to an account with no trustline is still rejected (unchanged)', async () => {
    const to = Keypair.random().publicKey();
    accounts[to] = { balances: [{ asset_type: 'native' }] };

    await expect(service.prepareTransferPayment(from, to, 'USDC', '5')).rejects.toThrow(
      'the destination wallet has no trustline for this asset yet',
    );
  });

  it('USDC to a missing account is still rejected as not found (unchanged)', async () => {
    const to = Keypair.random().publicKey();
    accounts[to] = 'missing';

    await expect(service.prepareTransferPayment(from, to, 'USDC', '5')).rejects.toThrow(
      'the destination account was not found on the network',
    );
  });
});
