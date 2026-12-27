import { ConflictException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { pool } from '../../db/pool';
import { AdminActionsService } from '../admin-actions.service';
import { AdminComplianceService } from '../admin-compliance.service';
import { AdminMerchantsService } from '../admin-merchants.service';
import { AdminPaymentsService } from '../admin-payments.service';
import { AdminReconcilerService } from '../admin-reconciler.service';
import { FacilitatorSpendGuardService } from '../../facilitator/facilitator-spend-guard.service';

jest.mock('../../db/pool', () => ({
  pool: {
    query: jest.fn(),
    connect: jest.fn(),
  },
}));

// Issue #529: the audit row must commit or roll back with the mutation it
// records. This is a unit-level check against a fake transactional client,
// not a live Postgres run: it verifies the service issues the audit insert on
// the same transaction client as the mutation, and that a failed insert
// ROLLBACKs the mutation instead of leaving it committed.
function fakeClient(respond: (sql: string) => { rows: unknown[] }) {
  const statements: string[] = [];
  return {
    statements,
    query: jest.fn(async (sql: string) => {
      statements.push(sql);
      return respond(sql);
    }),
    release: jest.fn(),
  };
}

const AUDIT_INSERT = 'INSERT INTO admin_actions';
const failAudit = (sql: string) => {
  if (sql.includes(AUDIT_INSERT)) throw new Error('audit insert failed');
};

const actions = new AdminActionsService();

describe('admin mutations write their audit row in the same transaction (#529)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('AdminReconcilerService.rewind', () => {
    const respond = (sql: string) => {
      failAudit(sql);
      if (sql.includes('SELECT value FROM reconciler_state')) return { rows: [{ value: '500' }] };
      if (sql.includes('INSERT INTO reconciler_state')) return { rows: [{ value: '100', updated_at: new Date() }] };
      return { rows: [] };
    };

    it('rolls back the cursor move when the audit insert fails', async () => {
      const client = fakeClient(respond);
      (pool.connect as jest.Mock).mockResolvedValue(client);
      const audit = (c: PoolClient, r: { previous: string }) =>
        actions.log('admin-1', 'reconciler.rewind', 'reconciler_cursor', 'cursor', { previous: r.previous }, c);

      await expect(new AdminReconcilerService().rewind('m-1', '100', audit)).rejects.toThrow('audit insert failed');

      expect(client.statements).toContain('ROLLBACK');
      expect(client.statements).not.toContain('COMMIT');
      expect(pool.query).not.toHaveBeenCalled();
      expect(client.release).toHaveBeenCalled();
    });

    it('commits the cursor move and the audit row together on success', async () => {
      const client = fakeClient((sql) => {
        if (sql.includes('SELECT value FROM reconciler_state')) return { rows: [{ value: '500' }] };
        if (sql.includes('INSERT INTO reconciler_state')) return { rows: [{ value: '100', updated_at: new Date() }] };
        return { rows: [] };
      });
      (pool.connect as jest.Mock).mockResolvedValue(client);
      const audit = (c: PoolClient, r: { previous: string }) =>
        actions.log('admin-1', 'reconciler.rewind', 'reconciler_cursor', 'cursor', { previous: r.previous }, c);

      const result = await new AdminReconcilerService().rewind('m-1', '100', audit);

      expect(result.previous).toBe('500');
      expect(client.statements).toContain('COMMIT');
      expect(client.statements).not.toContain('ROLLBACK');
      expect(client.statements.some((s) => s.includes(AUDIT_INSERT))).toBe(true);
    });
  });

  describe('FacilitatorSpendGuardService.setDailyCap', () => {
    it('rolls back the cap write when the audit insert fails', async () => {
      const client = fakeClient((sql) => {
        failAudit(sql);
        return { rows: [] };
      });
      (pool.connect as jest.Mock).mockResolvedValue(client);
      const audit = (c: PoolClient) =>
        actions.log('admin-1', 'facilitator.set_cap', 'facilitator', 'spend-guard', { capUsdc: 50 }, c);

      await expect(new FacilitatorSpendGuardService().setDailyCap(50, audit)).rejects.toThrow('audit insert failed');

      expect(client.statements.some((s) => s.includes('INSERT INTO facilitator_state'))).toBe(true);
      expect(client.statements).toContain('ROLLBACK');
      expect(client.statements).not.toContain('COMMIT');
    });
  });

  describe('AdminComplianceService.block', () => {
    it('rolls back the blocklist insert when the audit insert fails', async () => {
      const client = fakeClient((sql) => {
        failAudit(sql);
        return { rows: [{ id: 'b1', stellar_address: 'GABC', reason: null, created_at: new Date() }] };
      });
      (pool.connect as jest.Mock).mockResolvedValue(client);
      const audit = (c: PoolClient) =>
        actions.log('admin-1', 'compliance.block-address', 'stellar_address', 'GABC', { reason: null }, c);

      await expect(new AdminComplianceService().block('GABC', 'admin-1', undefined, audit)).rejects.toThrow(
        'audit insert failed',
      );

      expect(client.statements).toContain('ROLLBACK');
      expect(client.statements).not.toContain('COMMIT');
    });

    it('still maps a duplicate address to ConflictException after rolling back', async () => {
      const client = fakeClient((sql) => {
        if (sql.includes('INSERT INTO blocked_addresses')) throw Object.assign(new Error('duplicate'), { code: '23505' });
        return { rows: [] };
      });
      (pool.connect as jest.Mock).mockResolvedValue(client);

      await expect(new AdminComplianceService().block('GABC', 'admin-1')).rejects.toBeInstanceOf(ConflictException);
      expect(client.statements).toContain('ROLLBACK');
    });
  });

  describe('AdminMerchantsService.setFeeBps', () => {
    it('rolls back the fee change when the audit insert fails', async () => {
      const client = fakeClient((sql) => {
        failAudit(sql);
        if (sql.includes('UPDATE merchants')) {
          return { rows: [{ id: 'm1', email: 'x@example.com', name: 'M', fee_bps: 50, previous_fee_bps: 10 }] };
        }
        return { rows: [] };
      });
      (pool.connect as jest.Mock).mockResolvedValue(client);
      const audit = (c: PoolClient) =>
        actions.log('admin-1', 'merchant.fee-bps', 'merchant', 'm1', { fee_bps: 50 }, c);

      await expect(new AdminMerchantsService().setFeeBps('m1', 50, audit)).rejects.toThrow('audit insert failed');

      expect(client.statements).toContain('ROLLBACK');
      expect(client.statements).not.toContain('COMMIT');
    });
  });

  describe('AdminPaymentsService.setStatus', () => {
    it('rolls back the status change when the audit insert fails', async () => {
      const client = fakeClient((sql) => {
        failAudit(sql);
        if (sql.includes('UPDATE payments')) return { rows: [{ id: 'p1', status: 'voided', previous_status: 'held' }] };
        return { rows: [] };
      });
      (pool.connect as jest.Mock).mockResolvedValue(client);
      const audit = (c: PoolClient) =>
        actions.log('admin-1', 'payment.set-status.voided', 'payment', 'p1', { previous: 'held' }, c);

      await expect(new AdminPaymentsService({} as never, {} as never).setStatus('p1', 'voided', audit)).rejects.toThrow(
        'audit insert failed',
      );

      expect(client.statements).toContain('ROLLBACK');
      expect(client.statements).not.toContain('COMMIT');
    });
  });

  describe('AdminActionsService.log', () => {
    it('writes through the shared pool when no client is passed', async () => {
      (pool.query as jest.Mock).mockResolvedValue({ rows: [] });
      await actions.log('admin-1', 'x', 't', 'id', { a: 1 });
      expect(pool.query).toHaveBeenCalledWith(expect.stringContaining(AUDIT_INSERT), expect.any(Array));
      expect(pool.connect).not.toHaveBeenCalled();
    });
  });
});
