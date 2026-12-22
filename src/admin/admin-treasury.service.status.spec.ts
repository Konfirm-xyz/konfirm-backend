const balanceMock = jest.fn();

jest.mock('@stellar/stellar-sdk/contract', () => ({
  Client: { from: jest.fn(async () => ({ balance: balanceMock })) },
}));

import { AdminTreasuryService } from './admin-treasury.service';

describe('AdminTreasuryService.status (no derived G-address trustline)', () => {
  it('reports the SAC balance and no longer exposes contract_account_id / usdc_trustline', async () => {
    balanceMock.mockResolvedValue({ result: BigInt(25_000_000) });
    const status = await new AdminTreasuryService().status();
    expect(status.usdc_balance).toBe('2.5000000');
    expect(status.reachable).toBe(true);
    expect(status).not.toHaveProperty('usdc_trustline');
    expect(status).not.toHaveProperty('contract_account_id');
  });

  it('marks the treasury unreachable when the SAC balance read fails', async () => {
    balanceMock.mockRejectedValue(new Error('rpc down'));
    const status = await new AdminTreasuryService().status();
    expect(status.usdc_balance).toBeNull();
    expect(status.reachable).toBe(false);
  });
});
