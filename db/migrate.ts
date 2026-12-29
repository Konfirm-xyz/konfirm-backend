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
import { requireDatabaseUrl } from './database-url';

const MIGRATIONS_DIR = join(__dirname, 'migrations');
// No fallback URL — see database-url.ts. Constructing a Pool doesn't connect,
// so importing this module from tests stays safe; main() checks the URL
// before any command that touches a database.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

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

// SHA-256 of the migration file's exact bytes. Recorded at apply time so a
// later edit to an already-applied file is caught instead of silently
// ignored — the bug class that let 006_admins' role column drift unnoticed.
export function checksumOf(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

// Old → new names for migrations renumbered to clear a duplicate prefix. The
// file content is unchanged, so a renamed row's recorded checksum still matches
// (docs/RUNBOOK.md "Renumbering a migration whose prefix collides").
const RENAMES_FILE = join(__dirname, 'migration-renames.json');

export function loadMigrationRenames(file: string = RENAMES_FILE): Record<string, string> {
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>) : {};
}

// Re-keys tracking rows written under an old name, so an already-applied
// migration isn't seen as pending. Idempotent: once renamed, the old name no
// longer matches any row.
async function applyMigrationRenames(db: Pool, renames: Record<string, string>): Promise<void> {
  for (const [oldName, newName] of Object.entries(renames)) {
    await db.query('UPDATE schema_migrations SET name = $2 WHERE name = $1', [oldName, newName]);
  }
}

// Pairs of migrations that are byte-identical copies of each other (the same
// change landed twice under different names). A database can only ever have
// run one of them — the second would fail on "already exists". When one is
// applied, the other is recorded as applied without running its SQL, and
// reverting it only removes its tracking row, so it can never undo the
// change its partner made. Symmetric: list each pair once.
const EQUIVALENTS_FILE = join(__dirname, 'migration-equivalents.json');

export function loadMigrationEquivalents(file: string = EQUIVALENTS_FILE): Map<string, string> {
  const pairs = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>) : {};
  const map = new Map<string, string>();
  for (const [a, b] of Object.entries(pairs)) {
    map.set(a, b);
    map.set(b, a);
  }
  return map;
}

async function ensureTrackingTable(db: Pool = pool, renames: Record<string, string> = loadMigrationRenames()): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // Existing installs predate the checksum column; add it in place. Rows
  // applied before this change have NULL and are backfilled on the next `up`.
  await db.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT');
  await applyMigrationRenames(db, renames);
}

// Fails loudly, before applying anything, when an already-applied migration
// file no longer matches the checksum recorded when it ran. NULL checksums
// (rows from before checksums existed) are backfilled rather than rejected.
async function verifyAppliedChecksums(db: Pool = pool, dir: string = MIGRATIONS_DIR): Promise<void> {
  const { rows } = await db.query('SELECT name, checksum FROM schema_migrations');
  const mismatches: string[] = [];

  for (const { name, checksum } of rows as { name: string; checksum: string | null }[]) {
    const file = join(dir, `${name}.up.sql`);
    if (!existsSync(file)) {
      mismatches.push(`${name}: applied but ${name}.up.sql is missing`);
      continue;
    }
    const actual = checksumOf(readFileSync(file, 'utf8'));
    if (checksum === null) {
      await db.query('UPDATE schema_migrations SET checksum = $2 WHERE name = $1', [name, actual]);
    } else if (checksum !== actual) {
      mismatches.push(`${name}: recorded ${checksum}, file is now ${actual}`);
    }
  }

  if (mismatches.length > 0) {
    throw new Error(
      `migration checksum mismatch — refusing to apply anything:\n  ${mismatches.join('\n  ')}\n` +
        'An already-applied migration file was edited. Revert the edit and add a new migration instead.',
    );
  }
}

// Every .up.sql must have a matching .down.sql, otherwise `down` can only
// fail halfway through a revert. Checked before applying anything so a
// missing pair is caught at startup rather than at rollback time.
export function validateMigrationPairs(dir: string = MIGRATIONS_DIR): { missingDown: string[] } {
  const files = readdirSync(dir);
  const upFiles = files.filter((f) => f.endsWith('.up.sql'));
  const missingDown: string[] = [];
  for (const f of upFiles) {
    const base = f.replace(/\.up\.sql$/, '');
    const downFile = join(dir, `${base}.down.sql`);
    if (!existsSync(downFile)) {
      missingDown.push(base);
    }
  }
  return { missingDown };
}

function assertDownMigrationsExist(dir: string = MIGRATIONS_DIR): void {
  const { missingDown } = validateMigrationPairs(dir);
  if (missingDown.length > 0) {
    throw new Error(
      `missing down-migration(s) for: ${missingDown.join(', ')} — every .up.sql needs a matching .down.sql`,
    );
  }
}

// Two files sharing a numeric prefix (e.g. three `023_*`, five `028_*`) sort
// by their name suffix, so a fresh build applies them in an order that has
// nothing to do with when they actually landed — and can't be reconciled with
// the order production already applied them in. Prefixes must be unique.
export function findDuplicatePrefixes(files: string[]): Map<string, string[]> {
  const byPrefix = new Map<string, string[]>();
  for (const file of files) {
    const match = /^(\d+)_/.exec(file);
    if (!match) continue;
    const group = byPrefix.get(match[1]) ?? [];
    group.push(file);
    byPrefix.set(match[1], group);
  }
  return new Map([...byPrefix].filter(([, group]) => group.length > 1));
}

export function assertUniquePrefixes(files: string[]): void {
  const duplicates = findDuplicatePrefixes(files);
  if (duplicates.size === 0) return;
  const detail = [...duplicates]
    .map(([prefix, group]) => `  ${prefix}: ${group.join(', ')}`)
    .join('\n');
  throw new Error(`duplicate migration prefixes — renumber so each prefix is unique:\n${detail}`);
}

function pendingUpFilesFrom(migrationsDir: string, applied: Set<string>): string[] {
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.up.sql'));
  assertUniquePrefixes(files);
  return files.sort().filter((f) => !applied.has(f.replace(/\.up\.sql$/, '')));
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

export async function up(
  db: Pool = pool,
  dir: string = MIGRATIONS_DIR,
  equivalents: Map<string, string> = loadMigrationEquivalents(),
): Promise<void> {
  assertDownMigrationsExist(dir);
  await ensureTrackingTable(db);
  await verifyAppliedChecksums(db, dir);
  const { rows } = await db.query('SELECT name FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.name as string));
  const pending = pendingUpFilesFrom(dir, applied);

  if (pending.length === 0) {
    console.log('up to date — nothing to apply.');
    return;
  }

  for (const file of pending) {
    const name = file.replace(/\.up\.sql$/, '');
    const sql = readFileSync(join(dir, file), 'utf8');
    const partner = equivalents.get(name);
    if (partner !== undefined && applied.has(partner)) {
      const partnerFile = join(dir, `${partner}.up.sql`);
      if (!existsSync(partnerFile) || checksumOf(readFileSync(partnerFile, 'utf8')) !== checksumOf(sql)) {
        throw new Error(`${name} is listed as equivalent to ${partner} but their .up.sql files differ — refusing to skip it`);
      }
      console.log(`recording ${name} as applied (identical to already-applied ${partner}; SQL not run)`);
      await db.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [name, checksumOf(sql)]);
      applied.add(name);
      continue;
    }
    console.log(`applying ${name}...`);
    await applyMigrationSql(db, sql, 'INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [name, checksumOf(sql)]);
    applied.add(name);
  }
  console.log(`applied ${pending.length} migration(s).`);
}

// `down [steps]`: omitted means 1; anything else must be a positive integer.
// Parsed before any DB work so a bad argument never reaches the LIMIT clause.
export function parseSteps(arg?: string): number {
  if (arg === undefined) return 1;
  const steps = Number(arg);
  if (!/^\d+$/.test(arg) || !Number.isSafeInteger(steps) || steps < 1) {
    throw new Error(`invalid steps "${arg}" — expected a positive integer`);
  }
  return steps;
}

export async function down(
  steps: number,
  db: Pool = pool,
  dir: string = MIGRATIONS_DIR,
  equivalents: Map<string, string> = loadMigrationEquivalents(),
): Promise<void> {
  assertDownMigrationsExist(dir);
  await ensureTrackingTable(db);
  // applied_at can tie (backfilled rows, several migrations in one run), so
  // break ties by name: migration names are zero-padded and unique, so this is
  // the reverse of apply order.
  const { rows } = await db.query('SELECT name FROM schema_migrations ORDER BY applied_at DESC, name DESC LIMIT $1', [steps]);

  if (rows.length === 0) {
    console.log('nothing to revert.');
    return;
  }

  for (const { name } of rows) {
    const downFile = join(dir, `${name}.down.sql`);
    if (!existsSync(downFile)) {
      throw new Error(`no down-migration found for ${name} (expected ${downFile}) — refusing to leave the tracking table out of sync`);
    }
    const partner = equivalents.get(name);
    if (partner !== undefined) {
      const { rows: partnerRows } = await db.query('SELECT 1 FROM schema_migrations WHERE name = $1', [partner]);
      if (partnerRows.length > 0) {
        // The change belongs to the partner too; only forget this copy.
        console.log(`forgetting ${name} (identical to still-applied ${partner}; SQL not run)`);
        await db.query('DELETE FROM schema_migrations WHERE name = $1', [name]);
        continue;
      }
    }
    console.log(`reverting ${name}...`);
    const sql = readFileSync(downFile, 'utf8');
    await applyMigrationSql(db, sql, 'DELETE FROM schema_migrations WHERE name = $1', [name]);
  }
  console.log(`reverted ${rows.length} migration(s).`);
}

async function main(): Promise<void> {
  const [, , cmd, arg] = process.argv;
  if (cmd === 'up' || cmd === 'down') requireDatabaseUrl();
  if (cmd === 'up') {
    await up();
  } else if (cmd === 'down') {
    let steps: number;
    try {
      steps = parseSteps(arg);
    } catch (err) {
      console.error(`${(err as Error).message}\nusage: ts-node db/migrate.ts down [steps]`);
      process.exitCode = 1;
      return;
    }
    await down(steps);
  } else if (cmd === 'check') {
    // No database needed: CI runs this before `up` so a duplicate prefix
    // fails the build with a clear message instead of a confusing apply order.
    assertUniquePrefixes(readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.up.sql')));
    assertDownMigrationsExist();
    console.log('migration prefixes are unique and every .up.sql has a .down.sql.');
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
// throwaway migrations directory and its own database/schema.
export { verifyAppliedChecksums, ensureTrackingTable };
