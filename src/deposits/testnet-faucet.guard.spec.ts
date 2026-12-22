import { NotFoundException } from '@nestjs/common';
import { TestnetFaucetGuard } from './testnet-faucet.guard';

describe('TestnetFaucetGuard', () => {
  const guard = new TestnetFaucetGuard();
  const originalFlag = process.env.ENABLE_TESTNET_FAUCET;
  const originalNetwork = process.env.STELLAR_NETWORK;

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.ENABLE_TESTNET_FAUCET;
    else process.env.ENABLE_TESTNET_FAUCET = originalFlag;

    if (originalNetwork === undefined) delete process.env.STELLAR_NETWORK;
    else process.env.STELLAR_NETWORK = originalNetwork;
  });

  it('is closed by default', () => {
    delete process.env.ENABLE_TESTNET_FAUCET;
    delete process.env.STELLAR_NETWORK;
    expect(() => guard.canActivate({} as never)).toThrow(NotFoundException);
  });

  it('is closed for any value other than the exact string "true"', () => {
    process.env.ENABLE_TESTNET_FAUCET = '1';
    expect(() => guard.canActivate({} as never)).toThrow(NotFoundException);
  });

  it('opens on testnet when explicitly enabled', () => {
    process.env.STELLAR_NETWORK = 'testnet';
    process.env.ENABLE_TESTNET_FAUCET = 'true';
    expect(guard.canActivate({} as never)).toBe(true);
  });

  it('returns 404 on mainnet even when ENABLE_TESTNET_FAUCET is true', () => {
    process.env.STELLAR_NETWORK = 'mainnet';
    process.env.ENABLE_TESTNET_FAUCET = 'true';
    expect(() => guard.canActivate({} as never)).toThrow(NotFoundException);
  });
});
