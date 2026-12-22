import { UnauthorizedException } from '@nestjs/common';
import { TeamService } from './team.service';
import { LoginAttempts } from '../common/login-attempts';

jest.mock('bcrypt', () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

import * as bcrypt from 'bcrypt';

describe('TeamService.memberLogin lockout', () => {
  let service: TeamService;
  let teamMemberRepo: { findOne: jest.Mock };
  let merchantRepo: { findOne: jest.Mock };

  beforeEach(() => {
    teamMemberRepo = { findOne: jest.fn() };
    merchantRepo = { findOne: jest.fn() };
    service = new TeamService(teamMemberRepo as any, merchantRepo as any);
    (bcrypt.compare as jest.Mock).mockReset();
  });

  it('locks the account after repeated failed logins for one email', async () => {
    teamMemberRepo.findOne.mockResolvedValue({
      id: 'm1',
      email: 'staff@example.com',
      merchantId: 'merchant-1',
      status: 'active',
      passwordHash: 'hash',
    });
    (bcrypt.compare as jest.Mock).mockResolvedValue(false);

    const maxAttempts = (LoginAttempts as any).MAX_ATTEMPTS ?? 5;
    for (let i = 0; i < maxAttempts; i++) {
      await expect(service.memberLogin('staff@example.com', 'wrong')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    }

    await expect(service.memberLogin('staff@example.com', 'wrong')).rejects.toThrow(/locked/i);
  });

  it('resets the failure counter on successful login', async () => {
    teamMemberRepo.findOne.mockResolvedValue({
      id: 'm1',
      email: 'staff@example.com',
      merchantId: 'merchant-1',
      status: 'active',
      passwordHash: 'hash',
    });
    merchantRepo.findOne.mockResolvedValue({ id: 'merchant-1' });
    (bcrypt.compare as jest.Mock).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await expect(service.memberLogin('staff@example.com', 'wrong')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(service.memberLogin('staff@example.com', 'correct')).resolves.toBeDefined();

    (bcrypt.compare as jest.Mock).mockResolvedValue(false);
    const maxAttempts = (LoginAttempts as any).MAX_ATTEMPTS ?? 5;
    for (let i = 0; i < maxAttempts; i++) {
      await expect(service.memberLogin('staff@example.com', 'wrong')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    }
    await expect(service.memberLogin('staff@example.com', 'wrong')).rejects.toThrow(/locked/i);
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
