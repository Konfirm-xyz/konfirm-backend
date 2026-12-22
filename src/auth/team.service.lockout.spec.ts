import { HttpException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { TeamService } from './team.service';
import { LOGIN_MAX_FAILURES, memberLoginAttempts } from '../common/login-attempts';

jest.mock('../db/pool', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
import { pool } from '../db/pool';

// #430: staff (member) login gets the same per-account lockout as owner login.
describe('TeamService.memberLogin lockout (#430)', () => {
  const service = new TeamService({ send: jest.fn() } as never);
  const query = pool.query as unknown as jest.Mock;
  let hash: string;

  beforeAll(() => {
    hash = bcrypt.hashSync('correct-horse', 4);
  });

  beforeEach(() => {
    memberLoginAttempts.clear();
    query.mockReset();
    query.mockResolvedValue({
      rows: [
        {
          id: 'mem-1',
          merchant_id: 'mer-1',
          email: 'staff@example.com',
          name: 'Staff',
          role: 'staff',
          password_hash: hash,
          session_version: 1,
          merchant_status: 'active',
          stellar_base_address: 'G',
        },
      ],
    });
  });

  it('returns 429 after LOGIN_MAX_FAILURES bad passwords, even with the right one', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) {
      await expect(service.memberLogin('staff@example.com', 'wrong')).rejects.toBeInstanceOf(UnauthorizedException);
    }
    const locked = service.memberLogin('staff@example.com', 'correct-horse');
    await expect(locked).rejects.toBeInstanceOf(HttpException);
    await expect(service.memberLogin('staff@example.com', 'correct-horse')).rejects.toMatchObject({ status: 429 });
  });

  it('counts unknown emails too, so lockout does not reveal whether an account exists', async () => {
    query.mockResolvedValue({ rows: [] });
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) {
      await expect(service.memberLogin('ghost@example.com', 'x')).rejects.toBeInstanceOf(UnauthorizedException);
    }
    await expect(service.memberLogin('ghost@example.com', 'x')).rejects.toMatchObject({ status: 429 });
  });

  it('a successful login clears the failure count', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) {
      await expect(service.memberLogin('staff@example.com', 'wrong')).rejects.toBeInstanceOf(UnauthorizedException);
    }
    await expect(service.memberLogin('staff@example.com', 'correct-horse')).resolves.toHaveProperty('token');
    await expect(service.memberLogin('staff@example.com', 'wrong')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('normalises email case so the counter cannot be dodged with capitals', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) {
      await expect(service.memberLogin(i % 2 ? 'STAFF@example.com' : 'staff@example.com', 'wrong')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    }
    await expect(service.memberLogin('Staff@Example.com', 'correct-horse')).rejects.toMatchObject({ status: 429 });
  });
});
