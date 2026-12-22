import { BadRequestException } from '@nestjs/common';
import { uuidParamPipe } from '../admin-uuid-param.pipe';

describe('uuidParamPipe', () => {
  const meta = { type: 'param' as const, metatype: String, data: 'id' };

  it('rejects a malformed id with 400', async () => {
    await expect(uuidParamPipe.transform('not-a-uuid', meta)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('passes a valid UUID through', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    await expect(uuidParamPipe.transform(id, meta)).resolves.toBe(id);
  });
});
