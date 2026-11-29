// A deliberately small migration runner — no framework, matching the
// project's existing "raw pg, no ORM" approach. Tracks what's been applied
// in a schema_migrations table so `up` only ever runs what's actually
// pending, and `down` can revert the most recent migration(s) for real,
// which the previous `for f in *.sql; do psql -f "$f"; done` approach never
// could — it had no record of state and no way back.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

const MIGRATIONS_DIR = join(__dirname, 'migrations');
const pool = new Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres:///konfirm_dev' });

// Postgres refuses CREATE INDEX CONCURRENTLY inside a transaction block, and
// CONCURRENTLY is the only way to index a hot table (payments, etc.) without
// a SHARE lock blocking every write for the whole build. A migration whose
// first line is exactly this marker runs outside BEGIN/COMMIT. Keep such a
// file to a single statement: there's no rollback, so a multi-statement
// file that fails halfway stays half-applied. A failed CONCURRENTLY build
// leaves an INVALID index behind — write the .up.sql with IF NOT EXISTS and
// the .down.sql with DROP INDEX CONCURRENTLY IF EXISTS so a retry is clean.
export const NO_TRANSACTION_MARKER = '-- no-transaction';

export function isNonTransactional(sql: string): boolean {
  return sql.split(/\r?\n/, 1)[0].trim() === NO_TRANSACTION_MARKER;
}

async function ensureTrackingTableOn(db: Pool): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // Existing installs predate the checksum column; add it in place. Rows
  // applied before this change have NULL and are backfilled on the next `up`.
  await db.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT');
}

// Every .up.sql must have a matching .down.sql, otherwise `down` can only
// fail halfway through a revert. Checked before applying anything so a
// missing pair is caught at startup rather than at rollback time.
export function findMissingDownMigrations(dir: string = MIGRATIONS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.up.sql'))
    .filter((f) => !existsSync(join(dir, f.replace(/\.up\.sql$/, '.down.sql'))))
    .sort();
}

function assertDownMigrationsExist(): void {
  const missing = findMissingDownMigrations();
  if (missing.length > 0) {
    throw new Error(
      `missing down-migration(s) for: ${missing.join(', ')} — every .up.sql needs a matching .down.sql`,
    );
  }
}

function pendingUpFiles(applied: Set<string>): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.up.sql'))
    .filter((f) => !existsSync(join(dir, f.replace(/\.up\.sql$/, '.down.sql'))))
    .sort();
}

function assertDownMigrationsExist(dir: string = MIGRATIONS_DIR): void {
  const missing = findMissingDownMigrations(dir);
  if (missing.length > 0) {
    throw new Error(
      `missing down-migration(s) for: ${missing.join(', ')} — every .up.sql needs a matching .down.sql`,
    );
  }
}

/** @deprecated Use ensureTrackingTableOn(db) */
async function ensureTrackingTable(): Promise<void> {
  await ensureTrackingTableOn(pool);
}

function pendingUpFilesFrom(migrationsDir: string, applied: Set<string>): string[] {
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.up.sql'));
  assertUniquePrefixes(files);
  return files.sort().filter((f) => !applied.has(f.replace(/\.up\.sql$/, '')));
}

/** @deprecated Use pendingUpFilesFrom(dir, applied) */
function pendingUpFiles(applied: Set<string>): string[] {
  return pendingUpFilesFrom(MIGRATIONS_DIR, applied);
}

/** @deprecated Use pendingUpFilesFrom(dir, applied) */
function pendingUpFiles(applied: Set<string>): string[] {
  return pendingUpFilesFrom(MIGRATIONS_DIR, applied);
}

// The migration's own SQL and its tracking-table record land in the same
// transaction — a failure applying one can't leave the other out of sync
// with what actually happened in the database.
async function runInTransaction(db: Pool, sql: string, trackingQuery: string, trackingParams: string[]): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query(trackingQuery, trackingParams);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// The non-transactional path: the tracking row is written only after the
// SQL succeeds, so a failure leaves the migration pending (and retryable)
// rather than recorded as applied.
async function runWithoutTransaction(db: Pool, sql: string, trackingQuery: string, trackingParams: string[]): Promise<void> {
  await db.query(sql);
  await db.query(trackingQuery, trackingParams);
}

export async function applyMigrationSql(db: Pool, sql: string, trackingQuery: string, trackingParams: string[]): Promise<void> {
  if (isNonTransactional(sql)) {
    await runWithoutTransaction(db, sql, trackingQuery, trackingParams);
  } else {
    await runInTransaction(db, sql, trackingQuery, trackingParams);
  }
}

async function up(): Promise<void> {
  assertDownMigrationsExist();
  await ensureTrackingTable();
  const { rows } = await pool.query('SELECT name FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.name as string));
  const pending = pendingUpFilesFrom(migrationsDir, applied);

  if (pending.length === 0) {
    console.log('up to date — nothing to apply.');
    return;
  }

  for (const file of pending) {
    const name = file.replace(/\.up\.sql$/, '');
    console.log(`applying ${name}...`);
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    await applyMigrationSql(db, sql, 'INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
  }
  console.log(`applied ${pending.length} migration(s).`);
}

async function down(steps: number): Promise<void> {
  assertDownMigrationsExist();
  await ensureTrackingTable();
  const { rows } = await pool.query('SELECT name FROM schema_migrations ORDER BY applied_at DESC LIMIT $1', [steps]);

  if (rows.length === 0) {
    console.log('nothing to revert.');
    return;
  }

  for (const { name } of rows) {
    const downFile = join(migrationsDir, `${name}.down.sql`);
    if (!existsSync(downFile)) {
      throw new Error(`no down-migration found for ${name} (expected ${downFile}) — refusing to leave the tracking table out of sync`);
    }
    console.log(`reverting ${name}...`);
    const sql = readFileSync(downFile, 'utf8');
    await applyMigrationSql(db, sql, 'DELETE FROM schema_migrations WHERE name = $1', [name]);
  }
  console.log(`reverted ${rows.length} migration(s).`);
}

async function main(): Promise<void> {
  const [, , cmd, arg] = process.argv;
  if (cmd === 'up') {
    await up(pool, MIGRATIONS_DIR);
  } else if (cmd === 'down') {
    await down(arg ? Number(arg) : 1, pool, MIGRATIONS_DIR);
  } else {
    console.error('usage: ts-node db/migrate.ts <up|down|check> [steps]');
    process.exitCode = 1;
    return;
  }
}

// Only run as a CLI — importing this module (the regression test does) must
// not kick off a real migration run against whatever DATABASE_URL is set.
if (require.main === module) {
  main()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

// Exported for the checksum regression test, which drives `up` against a
// throwaway migrations directory.
export { up as runUp, verifyAppliedChecksums };
