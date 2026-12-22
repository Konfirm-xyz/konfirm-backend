import { AdminBlockchainService } from './admin-blockchain.service';
import { ChannelService } from '../x402/channel.service';

// Pin the network the service sees, so the assertion can't pass by accident
// on a testnet default.
jest.mock('../common/stellar-network', () => ({
  ...jest.requireActual('../common/stellar-network'),
  STELLAR_NETWORK: 'mainnet',
}));

jest.mock('../common/onchain-compliance', () => ({
  checkComplianceCanary: jest.fn().mockResolvedValue({ configured: false, ok: null }),
}));

describe('AdminBlockchainService.status()', () => {
  it('reports the configured STELLAR_NETWORK rather than a hardcoded testnet', async () => {
    const service = new AdminBlockchainService({} as ChannelService);
    // Stub the chain reads so status() makes no network calls.
    (service as any).horizon = { loadAccount: jest.fn().mockResolvedValue({ balances: [] }) };
    (service as any).rpcServer = { getLatestLedger: jest.fn().mockResolvedValue({ sequence: 1 }) };

    const status = await service.status();

    expect(status.network).toBe('mainnet');
  });
});
