import { AdminNotificationsService } from './admin-notifications.service';
import { pool } from '../db/pool';

describe('AdminNotificationsService partial failure', () => {
  afterEach(() => jest.restoreAllMocks());

  it('still returns the facilitator halt when another source throws', async () => {
    jest.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
      if (sql.includes('x402_settlements')) throw new Error('boom');
      if (sql.includes("key = 'halted_at'")) return { rows: [{ value: '2026-01-01T00:00:00.000Z' }] };
      if (sql.includes("key = 'halt_reason'")) return { rows: [{ value: 'cap' }] };
      return { rows: [] };
    }) as any);

    const list = await new AdminNotificationsService().list();
    expect(list.some((n) => n.type === 'facilitator' && n.id.startsWith('facilitator-halt-'))).toBe(true);
    const gap = list.find((n) => n.id === 'source-unavailable-settlementFailures');
    expect(gap?.severity).toBe('critical');
  });
});
