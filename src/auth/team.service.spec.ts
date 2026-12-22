import { TeamService } from './team.service';

describe('TeamService.removeMember', () => {
  it('locks owner rows and deletes inside a single transaction', async () => {
    const queries: string[] = [];
    const client = {
      query: jest.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes('SELECT COUNT(*)')) {
          return { rows: [{ cnt: '2' }] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const pool = {
      connect: jest.fn(async () => client),
      query: jest.fn(),
    };

    const service = new TeamService(pool as any);

    await service.removeMember('merchant-1', 'member-b', 'member-a');

    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(queries[0]).toMatch(/BEGIN/i);
    expect(queries[1]).toMatch(/SELECT COUNT\(\*\)/i);
    expect(queries[1]).toMatch(/FOR UPDATE/i);
    expect(queries[2]).toMatch(/DELETE FROM merchant_members/i);
    expect(queries[3]).toMatch(/COMMIT/i);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('rejects removing the last owner with the existing error message', async () => {
    const client = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('SELECT COUNT(*)')) {
          return { rows: [{ cnt: '1' }] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    const pool = {
      connect: jest.fn(async () => client),
      query: jest.fn(),
    };

    const service = new TeamService(pool as any);

    await expect(
      service.removeMember('merchant-1', 'member-a', 'member-a'),
    ).rejects.toThrow('Cannot remove the last owner of a merchant');

    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
