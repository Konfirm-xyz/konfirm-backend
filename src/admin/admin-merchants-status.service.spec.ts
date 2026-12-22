import { AdminMerchantsService } from './admin-merchants.service';
import { pool } from '../db/pool';

describe('AdminMerchantsService.setStatus (#448)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['pending', 'suspended'])('returns the previous status (%s)', async (previous_status) => {
    const spy = jest
      .spyOn(pool, 'query')
      .mockResolvedValue({ rows: [{ id: 'm1', email: 'a@b.c', name: 'A', status: 'active', previous_status }] } as any);

    const result = await new AdminMerchantsService().setStatus('m1', 'active');

    expect(spy.mock.calls[0][0]).toContain('FOR UPDATE');
    expect(result).toEqual({
      merchant: { id: 'm1', email: 'a@b.c', name: 'A', status: 'active' },
      previous: previous_status,
    });
  });

  it('throws NotFound when the merchant does not exist', async () => {
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] } as any);
    await expect(new AdminMerchantsService().setStatus('nope', 'suspended')).rejects.toThrow('merchant not found');
  });
});
