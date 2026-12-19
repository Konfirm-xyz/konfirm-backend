import { BadRequestException } from '@nestjs/common';
import { WithdrawalsController } from './withdrawals.controller';

describe('WithdrawalsController.status', () => {
  const mockWithdrawals = {
    getStatus: jest.fn().mockResolvedValue({ status: 'pending_user_transfer_start' }),
  };
  const controller = new WithdrawalsController(mockWithdrawals as never);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('accepts anchor token via X-Anchor-Token header', async () => {
    await controller.status('header-jwt', undefined, 'tx-1');
    expect(mockWithdrawals.getStatus).toHaveBeenCalledWith('header-jwt', 'tx-1');
  });

  it('falls back to query token during deprecation window', async () => {
    await controller.status(undefined, 'query-jwt', 'tx-1');
    expect(mockWithdrawals.getStatus).toHaveBeenCalledWith('query-jwt', 'tx-1');
  });

  it('prefers header token when both header and query are provided', async () => {
    await controller.status('header-jwt', 'query-jwt', 'tx-1');
    expect(mockWithdrawals.getStatus).toHaveBeenCalledWith('header-jwt', 'tx-1');
  });

  it('throws 400 when both header and query token are missing', () => {
    expect(() => controller.status(undefined, undefined, 'tx-1')).toThrow(BadRequestException);
  });
});
