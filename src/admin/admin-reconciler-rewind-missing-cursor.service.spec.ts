import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AdminReconcilerService } from './admin-reconciler.service';

jest.mock('../db/pool', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
import { pool } from '../db/pool';

// Unit-level (fake client, not a live Postgres run) checks for #451, on the
// per-merchant cursor (`cursor:<merchant_id>`) that watch-all reads.
function useClient(cursorRows: unknown[], merchantRows: unknown[] = [{ '?column?': 1 }]) {
  const statements: string[] = [];
  const client = {
    release: jest.fn(),
    query: jest.fn(async (sql: string) => {
      statements.push(sql.trim().split(/\s+/).slice(0, 2).join(' '));
      if (sql.includes('FOR UPDATE')) return { rows: cursorRows };
      if (sql.includes('FROM merchants')) return { rows: merchantRows };
      if (sql.includes('INSERT INTO reconciler_state')) return { rows: [{ value: '100', updated_at: new Date() }] };
      return { rows: [] };
    }),
  };
  (pool.connect as jest.Mock).mockResolvedValue(client);
  return { client, statements };
}

describe('AdminReconcilerService.rewind (#451)', () => {
  const service = new AdminReconcilerService();
  const MERCHANT = '00000000-0000-4000-8000-000000000001';

  it('throws NotFound and rolls back when the merchant does not exist', async () => {
    const { statements } = useClient([], []);
    await expect(service.rewind(MERCHANT, '123')).rejects.toBeInstanceOf(NotFoundException);
    expect(statements).toContain('ROLLBACK');
    expect(statements.some((s) => s.startsWith('INSERT'))).toBe(false);
  });

  it('creates the cursor for a real merchant that has none yet', async () => {
    const { statements } = useClient([]);
    await expect(service.rewind(MERCHANT, '100')).resolves.toMatchObject({ previous: 'now', value: '100' });
    expect(statements).toContain('COMMIT');
  });

  it('rejects a forward move and rolls back', async () => {
    const { statements } = useClient([{ value: '50' }]);
    await expect(service.rewind(MERCHANT, '100')).rejects.toBeInstanceOf(BadRequestException);
    expect(statements).toContain('ROLLBACK');
  });

  it('rewinds under the row lock and commits', async () => {
    const { statements } = useClient([{ value: '500' }]);
    await expect(service.rewind(MERCHANT, '100')).resolves.toMatchObject({ previous: '500', value: '100', key: `cursor:${MERCHANT}` });
    expect(statements).toContain('COMMIT');
  });
});
