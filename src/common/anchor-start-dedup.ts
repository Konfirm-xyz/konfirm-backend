import { ConflictException } from '@nestjs/common';
import { createHash } from 'crypto';
import { pool } from '../db/pool';
import { AnchorInteractiveSession } from './anchor-client';

// Server-side idempotency for starting a SEP-24 interactive session. The
// anchor mints a new transaction on every successful start, so two inbound
// requests for the same (direction, account, currency, token) must resolve
// to one anchor call. Same idea as x402.service.ts's idempotencyKey.
//
// The in-flight claim is a row, not a lock. The winner inserts the row with
// a JSON `null` session (the column is NOT NULL, but JSON null is not SQL
// NULL), calls the anchor with no pooled connection held, then fills in the
// session. A concurrent duplicate sees the claim and polls for the session.
// Holding a connection (or an advisory lock on one) across the anchor's
// outbound HTTP call would starve the whole pool (default max 10) on a
// handful of concurrent starts; every query here acquires and releases its
// own connection.
export function startIdempotencyKey(direction: string, account: string, currency: string, token: string): string {
  return createHash('sha256').update(JSON.stringify([direction, account, currency, token])).digest('hex');
}

// Upper bound on how long a duplicate waits for an in-flight start. The
// anchor client's own timeout is 10s, so this covers one full anchor call.
const WAIT_MS = 15_000;
const POLL_MS = 200;
// A claim older than this belongs to a process that died mid-start (the
// winner's own failure path deletes it). Reclaiming it lets a retry proceed
// instead of blocking the token until the hourly sweeper runs.
const STALE_CLAIM_SECONDS = 30;

type Row = { session: AnchorInteractiveSession | null };

async function findRow(key: string): Promise<Row | undefined> {
  const { rows } = await pool.query<Row>('SELECT session FROM anchor_interactive_sessions WHERE idempotency_key = $1', [
    key,
  ]);
  return rows[0];
}

async function tryClaim(key: string, direction: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO anchor_interactive_sessions (idempotency_key, direction, session) VALUES ($1, $2, $3)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [key, direction, JSON.stringify(null)],
  );
  return rowCount === 1;
}

export async function startInteractiveOnce(
  direction: 'deposit' | 'withdraw',
  account: string,
  currency: string,
  token: string,
  start: () => Promise<AnchorInteractiveSession>,
): Promise<AnchorInteractiveSession> {
  const key = startIdempotencyKey(direction, account, currency, token);
  const deadline = Date.now() + WAIT_MS;

  for (;;) {
    const row = await findRow(key);
    if (row?.session) return row.session;

    if (!row && (await tryClaim(key, direction))) return runClaimed(key, start);

    // Another request holds the claim (or just won the insert race) and is
    // calling the anchor: poll until it records the session.
    await pool.query(
      `DELETE FROM anchor_interactive_sessions
       WHERE idempotency_key = $1 AND session = 'null'::jsonb
         AND created_at < NOW() - ($2 * INTERVAL '1 second')`,
      [key, STALE_CLAIM_SECONDS],
    );
    if (Date.now() >= deadline) {
      throw new ConflictException('anchor start already in progress');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function runClaimed(key: string, start: () => Promise<AnchorInteractiveSession>): Promise<AnchorInteractiveSession> {
  try {
    const session = await start();
    await pool.query('UPDATE anchor_interactive_sessions SET session = $2 WHERE idempotency_key = $1', [
      key,
      JSON.stringify(session),
    ]);
    return session;
  } catch (err) {
    // Release the claim so a retry can start again.
    await pool
      .query("DELETE FROM anchor_interactive_sessions WHERE idempotency_key = $1 AND session = 'null'::jsonb", [key])
      .catch(() => undefined);
    throw err;
  }
}
