import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from './auth.guard';

describe('AuthGuard', () => {
  const createContext = (cookie?: string): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ headers: cookie ? { cookie } : {} }),
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    }) as unknown as ExecutionContext;

  it('rejects a removed member cookie with 401 on the next request', async () => {
    const memberId = 'member-removed';
    const query = jest.fn().mockResolvedValue({ rows: [] });
    const dataSource = { query } as unknown as { query: jest.Mock };
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as unknown as Reflector;
    const guard = new AuthGuard(reflector, dataSource as never);

    const context = createContext(`member_id=${memberId}`);

    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('merchant_members'),
      [memberId],
    );
  });
});
