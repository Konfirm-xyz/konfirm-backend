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
  });
});
