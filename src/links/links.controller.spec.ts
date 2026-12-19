import { AuthedRequest } from '../auth/auth.guard';
import { pool } from '../db/pool';
import { LinksController } from './links.controller';
import { LinksService } from './links.service';

describe('LinksController.listMine', () => {
  it('passes undefined to service for non-numeric or negative limit/offset', async () => {
    const listForMerchant = jest.fn().mockResolvedValue([]);
    const controller = new LinksController({ listForMerchant } as unknown as LinksService);
    const req = { merchant: { id: 'merchant-1' } } as unknown as AuthedRequest;

    await controller.listMine(req, 'abc', 'xyz');
    expect(listForMerchant).toHaveBeenLastCalledWith('merchant-1', undefined, undefined);

    await controller.listMine(req, '-5', '-1');
    expect(listForMerchant).toHaveBeenLastCalledWith('merchant-1', undefined, undefined);

    await controller.listMine(req, '25', '10');
    expect(listForMerchant).toHaveBeenLastCalledWith('merchant-1', 25, 10);
  });
});

describe('LinksService.listForMerchant (unit)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('guards against NaN/non-finite limit and offset and clamps valid values', async () => {
    const querySpy = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] } as never);
    const service = new LinksService();

    await service.listForMerchant('merchant-1', Number.NaN, Number.NaN);
    expect(querySpy).toHaveBeenLastCalledWith(expect.any(String), ['merchant-1', 50, 0]);

    await service.listForMerchant('merchant-1', 999, -10);
    expect(querySpy).toHaveBeenLastCalledWith(expect.any(String), ['merchant-1', 500, 0]);

    await service.listForMerchant('merchant-1', 0, 15);
    expect(querySpy).toHaveBeenLastCalledWith(expect.any(String), ['merchant-1', 1, 15]);
  });
});
