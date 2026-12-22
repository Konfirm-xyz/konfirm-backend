import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AdminReconcilerService } from './admin-reconciler.service';

jest.mock('../db/pool', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
import { pool } from '../db/pool';

// Unit-level (fake client, not a live Postgres run) checks for #451.
function useClient(cursorRows: unknown[]) {
  const statements: string[] = [];
  const client = {
    release: jest.fn(),
    query: jest.fn(async (sql: string) => {
      statements.push(sql.trim().split(/\s+/).slice(0, 2).join(' '));
      if (sql.includes('FOR UPDATE')) return { rows: cursorRows };
      if (sql.includes('UPDATE reconciler_state')) return { rows: [{ value: '100', updated_at: new Date() }] };
      return { rows: [] };
    }),
  };
  (pool.connect as jest.Mock).mockResolvedValue(client);
  return { client, statements };
}

describe('AdminReconcilerService.rewind (#451)', () => {
  const service = new AdminReconcilerService();

  it('throws NotFound and rolls back when no cursor row exists', async () => {
    const { statements } = useClient([]);
    await expect(service.rewind('123')).rejects.toBeInstanceOf(NotFoundException);
    expect(statements).toContain('ROLLBACK');
    expect(statements.some((s) => s.startsWith('UPDATE'))).toBe(false);
  });

  it('rejects a forward move and rolls back', async () => {
    const { statements } = useClient([{ value: '50' }]);
    await expect(service.rewind('100')).rejects.toBeInstanceOf(BadRequestException);
    expect(statements).toContain('ROLLBACK');
  });

  it('rewinds under the row lock and commits', async () => {
    const { statements } = useClient([{ value: '500' }]);
    await expect(service.rewind('100')).resolves.toMatchObject({ previous: '500', value: '100' });
    expect(statements).toContain('COMMIT');
  });
});
