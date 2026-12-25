import { Keypair } from '@stellar/stellar-sdk';
import { pool } from '../db/pool';
import { FacilitatorSpendGuardService } from '../facilitator/facilitator-spend-guard.service';
import { ReconcilerWatchdogService } from './reconciler-watchdog.service';

describe('ReconcilerWatchdogService', () => {
  const svc = new ReconcilerWatchdogService();
  const errors: string[] = [];
  const realError = (svc as unknown as { logger: { error: (m: string) => void } }).logger.error;
  const fixtureEmail = `watchdog-${Date.now()}@example.com`;
  const originalCap = process.env.FACILITATOR_DAILY_SPEND_CAP_USDC;
  const spendGuard = new FacilitatorSpendGuardService();
  // Definite assignment (`!`): both are set inside the test body before any
  // given test's afterEach runs. The `?? null` below each use is the real
  // safety net -- it's what actually protects a test that fails before
  // assignment (e.g. an early assertion throw) from an undefined-id delete.
  let fixtureMerchantId!: string;
  let fixtureSettlementId!: string;

  beforeEach(() => {
    errors.length = 0;
    (svc as unknown as { logger: { error: (m: string) => void } }).logger.error = (m: string) => void errors.push(m);
  });
  // Stamps every active merchant's heartbeat (the reconciler's liveness row)
  // at the given age, so the test DB's own merchants can't leak into a case.
  const setHeartbeats = (age: string) =>
    pool.query(
      `INSERT INTO reconciler_state (key, value, updated_at)
       SELECT 'heartbeat:' || id::text, 'ok', NOW() - $1::interval
         FROM merchants WHERE status = 'active' AND stellar_base_address IS NOT NULL
       ON CONFLICT (key) DO UPDATE SET updated_at = excluded.updated_at`,
      [age],
    );

  afterEach(async () => {
    (svc as unknown as { logger: { error: (m: string) => void } }).logger.error = realError;
    await pool.query('DELETE FROM fee_settlements WHERE id = $1', [fixtureSettlementId ?? null]);
    await pool.query('DELETE FROM merchants WHERE id = $1', [fixtureMerchantId ?? null]);
    await pool.query("DELETE FROM facilitator_state WHERE key IN ('halted_at', 'halt_reason')");
    await pool.query("DELETE FROM reconciler_state WHERE key LIKE 'heartbeat:%'");
    if (originalCap === undefined) delete process.env.FACILITATOR_DAILY_SPEND_CAP_USDC;
    else process.env.FACILITATOR_DAILY_SPEND_CAP_USDC = originalCap;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('does not alert for an idle but healthy reconciler', async () => {
    // The payment cursor hasn't moved in 30 minutes (no payments), but every
    // merchant's poll loop is still heartbeating. That must not be a stall.
    const { rows } = await pool.query(
      `INSERT INTO merchants (email, password_hash, name, status, stellar_base_address)
       VALUES ($1, 'test', 'watchdog fixture', 'active', $2) RETURNING id`,
      [fixtureEmail, Keypair.random().publicKey()],
    );
    fixtureMerchantId = rows[0].id;
    await pool.query("UPDATE reconciler_state SET updated_at = NOW() - INTERVAL '30 minutes' WHERE key = 'cursor'");
    await setHeartbeats('5 seconds');
    const r = await svc.check();
    expect(r.stalled).toBe(false);
    expect(errors).toEqual([]);
  });

  it('names the one merchant whose poll loop has stopped, even when others are healthy', async () => {
    const { rows } = await pool.query(
      `INSERT INTO merchants (email, password_hash, name, status, stellar_base_address)
       VALUES ($1, 'test', 'watchdog fixture', 'active', $2) RETURNING id`,
      [fixtureEmail, Keypair.random().publicKey()],
    );
    fixtureMerchantId = rows[0].id;
    // Every other active merchant is fresh; only the fixture's task is wedged.
    await setHeartbeats('5 seconds');
    await pool.query(
      `UPDATE reconciler_state SET updated_at = NOW() - INTERVAL '30 minutes' WHERE key = $1`,
      [`heartbeat:${fixtureMerchantId}`],
    );
    const r = await svc.check();
    expect(r.stalled).toBe(true);
    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/stalled/);
    expect(errors[0]).toContain(fixtureMerchantId);
  });

  it('does not alert for a just-activated merchant the reconciler has not picked up yet', async () => {
    // Heartbeat only for the other merchants; the fixture has no row yet, so
    // it's aged from its own updated_at (now), inside the grace window.
    await setHeartbeats('5 seconds');
    const { rows } = await pool.query(
      `INSERT INTO merchants (email, password_hash, name, status, stellar_base_address)
       VALUES ($1, 'test', 'watchdog fixture', 'active', $2) RETURNING id`,
      [fixtureEmail, Keypair.random().publicKey()],
    );
    fixtureMerchantId = rows[0].id;
    const r = await svc.check();
    expect(r.stalled).toBe(false);
    expect(errors).toEqual([]);
  });

  it('logs a failed query through its own logger instead of throwing', async () => {
    const spy = jest.spyOn(pool, 'query').mockRejectedValueOnce(new Error('connection terminated') as never);
    try {
      const r = await svc.check();
      // spendGuardHalted/failedFeeSettlements were added to the real return
      // shape (reconciler-watchdog.service.ts's catch branch) after this
      // expectation was written -- confirmed against the current service
      // code, not assumed; this was a stale expectation, not a bug.
      expect(r).toEqual({ stalled: false, ageMinutes: null, spendGuardHalted: false, failedFeeSettlements: 0 });
      expect(errors.length).toBe(1);
      expect(errors[0]).toMatch(/watchdog check failed: connection terminated/);
    } finally {
      spy.mockRestore();
    }
  });
});
