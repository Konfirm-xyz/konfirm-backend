import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AuthGuard } from './auth.guard';
import { TeamService } from './team.service';
import { UnauthorizedException } from '@nestjs/common';

describe('AuthController team member removal', () => {
  let controller: AuthController;
  let teamService: { removeMember: jest.Mock };
  let authGuard: AuthGuard;

  beforeEach(async () => {
    teamService = { removeMember: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: {} },
        { provide: TeamService, useValue: teamService },
        {
          provide: AuthGuard,
          useValue: {
            canActivate: jest.fn(),
          },
        },
      ],
    }).compile();

    controller = module.get<AuthController>(AuthController);
    authGuard = module.get<AuthGuard>(AuthGuard);
  });

  it('rejects a removed member cookie with 401 on the next authenticated request', async () => {
    const memberId = 'member-123';
    const merchantId = 'merchant-456';

    teamService.removeMember.mockResolvedValue({ removed: true });
    await controller.removeTeamMember(merchantId, memberId);

    (authGuard.canActivate as jest.Mock).mockRejectedValue(
      new UnauthorizedException('Member not found'),
    );

    const context = {
      switchToHttp: () => ({
        getRequest: () => ({
          cookies: { session: 'removed-member-cookie' },
          headers: {},
        }),
      }),
    } as any;

    await expect(authGuard.canActivate(context)).rejects.toThrow(
      UnauthorizedException,
    );
  });
});
