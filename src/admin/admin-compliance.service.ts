import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { pool } from '../db/pool';
import type { AuditHook } from './admin-actions.service';

@Injectable()
export class AdminComplianceService {
  async list() {
    const { rows } = await pool.query(
      `SELECT ba.id, ba.stellar_address, ba.reason, ba.created_at, a.name AS blocked_by_name
       FROM blocked_addresses ba
       LEFT JOIN admins a ON a.id = ba.blocked_by
       ORDER BY ba.created_at DESC`,
    );
    return rows;
  }

  // The audit hook runs in the same transaction as the insert/delete so the
  // audit row and the blocklist change commit or roll back together (#529).
  async block(stellarAddress: string, adminId: string, reason?: string, audit?: AuditHook<Record<string, unknown>>) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO blocked_addresses (stellar_address, reason, blocked_by) VALUES ($1, $2, $3)
         RETURNING id, stellar_address, reason, created_at`,
        [stellarAddress, reason ?? null, adminId],
      );
      const blocked = rows[0];
      if (audit) await audit(client, blocked);
      await client.query('COMMIT');
      return blocked;
    } catch (err) {
      await client.query('ROLLBACK');
      if ((err as { code?: string }).code === '23505') throw new ConflictException('this address is already blocked');
      throw err;
    } finally {
      client.release();
    }
  }

  // Returns the deleted row so the caller can write the address into the
  // audit log — once the row is gone, its id alone resolves to nothing.
  async unblock(id: string, audit?: AuditHook<{ stellar_address: string; reason: string | null }>): Promise<{ stellar_address: string; reason: string | null }> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'DELETE FROM blocked_addresses WHERE id = $1 RETURNING stellar_address, reason',
        [id],
      );
      if (rows.length === 0) throw new NotFoundException('blocked address not found');
      const removed = rows[0];
      if (audit) await audit(client, removed);
      await client.query('COMMIT');
      return removed;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
