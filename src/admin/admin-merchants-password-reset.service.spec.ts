import { ConflictException } from '@nestjs/common';
import { AdminMerchantsService } from './admin-merchants.service';
import { pool } from '../db/pool';

describe('AdminMerchantsService.emailForPasswordReset (#447)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rejects a suspended merchant with 409 Conflict', async () => {
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ email: 'a@b.c', status: 'suspended' }] } as any);
    await expect(new AdminMerchantsService().emailForPasswordReset('m1')).rejects.toBeInstanceOf(ConflictException);
  });

  it.each(['active', 'pending'])('allows a %s merchant', async (status) => {
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ email: 'a@b.c', status }] } as any);
    await expect(new AdminMerchantsService().emailForPasswordReset('m1')).resolves.toBe('a@b.c');
  });
});
