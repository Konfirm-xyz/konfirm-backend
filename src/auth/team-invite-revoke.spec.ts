import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { pool } from '../db/pool';
import { TeamService } from './team.service';
import { AdminTeamService } from '../admin/admin-team.service';

// Unit tests with the pool mocked: they check the control flow and the SQL
// filters for invite revocation (issue #545). They do not exercise Postgres.
jest.mock('../db/pool', () => ({ pool: { query: jest.fn() } }));

const query = pool.query as unknown as jest.Mock;

const mailer = { send: jest.fn() };
const team = new TeamService(mailer as any);
const adminTeam = new AdminTeamService();

beforeEach(() => {
  query.mockReset();
  mailer.send.mockReset();
});

describe('TeamService.revokeInvite (owner route, issue #545)', () => {
  it('lets an owner revoke an open invite scoped to the merchant', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ role: 'owner' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'inv-1' }] });

    await expect(team.revokeInvite('mem-owner', 'merchant-1', 'inv-1')).resolves.toBeUndefined();

    const updateSql = query.mock.calls[1][0];
    expect(updateSql).toContain('SET revoked_at = NOW()');
    expect(updateSql).toContain('merchant_id = $2');
    expect(updateSql).toContain('revoked_at IS NULL');
    expect(query.mock.calls[1][1]).toEqual(['inv-1', 'merchant-1']);
  });

  it('rejects a staff member with 403 and does not touch the invite', async () => {
    query.mockResolvedValueOnce({ rows: [{ role: 'staff' }] });

    await expect(team.revokeInvite('mem-staff', 'merchant-1', 'inv-1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('returns 404 when the invite is missing, accepted, revoked, expired, or on another merchant', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ role: 'owner' }] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(team.revokeInvite('mem-owner', 'merchant-1', 'other-merchant-invite')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('TeamService.acceptInvite after revoke (issue #545)', () => {
  it('rejects a revoked invite with the same error as an expired one', async () => {
    // The UPDATE filters out revoked and expired rows, so a revoked invite
    // matches zero rows — the same path an expired invite takes.
    query.mockResolvedValueOnce({ rows: [] });

    const err = await team.acceptInvite('a'.repeat(43), 'Name', 'password123').catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe('this invite link is invalid or has expired — ask for a new one');
    expect(query.mock.calls[0][0]).toContain('revoked_at IS NULL');
  });
});

describe('TeamService.listPendingInvites excludes revoked invites', () => {
  it('filters revoked rows out of the owner list', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await team.listPendingInvites('merchant-1');
    expect(query.mock.calls[0][0]).toContain('revoked_at IS NULL');
  });
});

describe('AdminTeamService.revokeInvite (admin route, issue #545)', () => {
  it('revokes an open invite on the given merchant', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'inv-1' }] });

    await expect(adminTeam.revokeInvite('merchant-1', 'inv-1')).resolves.toBeUndefined();
    expect(query.mock.calls[0][0]).toContain('SET revoked_at = NOW()');
    expect(query.mock.calls[0][1]).toEqual(['inv-1', 'merchant-1']);
  });

  it('returns 404 when no open invite matches', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(adminTeam.revokeInvite('merchant-1', 'inv-x')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('hides revoked invites from the admin pending list', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: 'merchant-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    await adminTeam.getMerchantTeam('merchant-1');
    expect(query.mock.calls[2][0]).toContain('revoked_at IS NULL');
  });
});
