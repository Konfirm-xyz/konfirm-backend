import { BadRequestException } from '@nestjs/common';
import { DepositsController } from './deposits.controller';

describe('DepositsController.status', () => {
  const mockDeposits = {
    getStatus: jest.fn().mockResolvedValue({ status: 'completed' }),
  };
  const controller = new DepositsController(mockDeposits as never);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('accepts anchor token via X-Anchor-Token header', async () => {
    await controller.status('header-jwt', undefined, 'tx-1');
    expect(mockDeposits.getStatus).toHaveBeenCalledWith('header-jwt', 'tx-1');
  });

  it('falls back to query token during deprecation window', async () => {
    await controller.status(undefined, 'query-jwt', 'tx-1');
    expect(mockDeposits.getStatus).toHaveBeenCalledWith('query-jwt', 'tx-1');
  });

  it('throws 400 when both header and query token are missing', () => {
    expect(() => controller.status(undefined, undefined, 'tx-1')).toThrow(BadRequestException);
  });
});
