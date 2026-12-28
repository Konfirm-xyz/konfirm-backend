/**
 * Unit tests for db/migrate.ts's orchestration layer — up()/down() pending-file
 * discovery, sorting, and the down() safety check for missing .down.sql files.
 *
 * These tests use a real tmpdir with real .sql files and a fake Pool so they
 * exercise the actual file-system logic without touching a database.
 */
import { mkdirSync, writeFileSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Pool } from 'pg';
import { up, down, ensureTrackingTable, loadMigrationRenames, loadMigrationEquivalents, assertUniquePrefixes } from './migrate';

// ── Minimal fake Pool ──────────────────────────────────────────────────────

type Row = { name: string };

function fakePool(applied: string[] = []): Pool {
  // Track which names are in schema_migrations.
  const rows = new Set<string>(applied);

  const query = jest.fn((sql: string, params?: unknown[]) => {
    if (sql.startsWith('CREATE TABLE')) return Promise.resolve({ rows: [] });
    if (sql.startsWith('ALTER TABLE')) return Promise.resolve({ rows: [] });
    // Applied rows predate checksums here, so verifyAppliedChecksums backfills them.
    if (sql.startsWith('SELECT name, checksum FROM schema_migrations')) {
      return Promise.resolve({ rows: [...rows].map((name) => ({ name, checksum: null })) });
    }
    if (sql.startsWith('SELECT name FROM schema_migrations ORDER BY')) {
      // Most recently applied first, matching ORDER BY applied_at DESC, name DESC.
      const limit = Number((params as number[])[0]);
      const toRevert = [...rows].reverse().slice(0, limit);
      return Promise.resolve({ rows: toRevert.map((name) => ({ name })) });
    }
    if (sql.startsWith('SELECT name FROM schema_migrations')) return Promise.resolve({ rows: [...rows].map((name) => ({ name })) });
    if (sql.startsWith('INSERT INTO schema_migrations')) {
      rows.add((params as string[])[0]);
      return Promise.resolve({ rows: [] });
    }
    if (sql.startsWith('DELETE FROM schema_migrations')) {
      rows.delete((params as string[])[0]);
      return Promise.resolve({ rows: [] });
    }
    // applyMigrationSql's transactional path goes through a client
    return Promise.resolve({ rows: [] });
  });

  // The transactional path runs the migration and its tracking row on a pool
  // client, so the client must answer the same queries as the pool.
  const client = {
    query,
    release: jest.fn(),
  };

  return {
    query,
    connect: jest.fn().mockResolvedValue(client),
    _rows: rows,
  } as unknown as Pool;
}

// ── Helpers ────────────────────────────────────────────────────────────────

let tmpDir: string;

beforeEach(() => {
  tmpDir = join(tmpdir(), `migrate-test-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function writeMigration(name: string, upSql = 'SELECT 1', downSql = 'SELECT 2'): void {
  writeFileSync(join(tmpDir, `${name}.up.sql`), upSql);
  writeFileSync(join(tmpDir, `${name}.down.sql`), downSql);
}

function writeUpOnly(name: string, upSql = 'SELECT 1'): void {
  writeFileSync(join(tmpDir, `${name}.up.sql`), upSql);
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('up()', () => {
  it('applies all pending migrations in sorted order', async () => {
    writeMigration('002_b');
    writeMigration('001_a');
    const pool = fakePool([]);

    await up(pool, tmpDir);

    // Both should now be recorded (we track INSERT calls).
    const inserts = (pool.query as jest.Mock).mock.calls
      .filter(([sql]: [string]) => sql.startsWith('INSERT INTO schema_migrations'))
      .map(([, params]: [string, string[]]) => params[0]);
    expect(inserts).toEqual(['001_a', '002_b']);
  });

  it('skips already-applied migrations', async () => {
    writeMigration('001_a');
    writeMigration('002_b');
    const pool = fakePool(['001_a']); // 001_a already applied

    await up(pool, tmpDir);

    const inserts = (pool.query as jest.Mock).mock.calls
      .filter(([sql]: [string]) => sql.startsWith('INSERT INTO schema_migrations'))
      .map(([, params]: [string, string[]]) => params[0]);
    expect(inserts).toEqual(['002_b']);
  });

  it('does nothing when all migrations are applied', async () => {
    writeMigration('001_a');
    const pool = fakePool(['001_a']);

    await up(pool, tmpDir);

    const inserts = (pool.query as jest.Mock).mock.calls.filter(([sql]: [string]) =>
      sql.startsWith('INSERT INTO schema_migrations'),
    );
    expect(inserts).toHaveLength(0);
  });
});

describe('down()', () => {
  it('reverts the most recent migration by default (steps=1)', async () => {
    writeMigration('001_a');
    writeMigration('002_b');
    const pool = fakePool(['001_a', '002_b']);

    await down(1, pool, tmpDir);

    const deletes = (pool.query as jest.Mock).mock.calls
      .filter(([sql]: [string]) => sql.startsWith('DELETE FROM schema_migrations'))
      .map(([, params]: [string, string[]]) => params[0]);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toBe('002_b');
  });

  it('throws when a .down.sql file is missing', async () => {
    writeUpOnly('001_no_down');
    const pool = fakePool(['001_no_down']);

    // down() checks every .up.sql for a pair before reverting anything.
    await expect(down(1, pool, tmpDir)).rejects.toThrow('missing down-migration(s) for: 001_no_down');
  });

  it('does nothing when nothing has been applied', async () => {
    const pool = fakePool([]);

    await expect(down(1, pool, tmpDir)).resolves.toBeUndefined();
    const deletes = (pool.query as jest.Mock).mock.calls.filter(([sql]: [string]) =>
      sql.startsWith('DELETE FROM schema_migrations'),
    );
    expect(deletes).toHaveLength(0);
  });
});

describe('migration renames', () => {
  it('re-keys tracking rows written under an old name', async () => {
    const pool = fakePool([]);

    await ensureTrackingTable(pool, { '034_old': '046_new' });

    const updates = (pool.query as jest.Mock).mock.calls
      .filter(([sql]: [string]) => sql.startsWith('UPDATE schema_migrations'))
      .map(([, params]: [string, string[]]) => params);
    expect(updates).toEqual([['034_old', '046_new']]);
  });

  it('every rename points at a migration file that exists under the new name', () => {
    const migrationsDir = join(__dirname, 'migrations');
    const renames = loadMigrationRenames();
    for (const [oldName, newName] of Object.entries(renames)) {
      expect(existsSync(join(migrationsDir, `${newName}.up.sql`))).toBe(true);
      expect(existsSync(join(migrationsDir, `${oldName}.up.sql`))).toBe(false);
    }
  });

  it('the real migrations directory has unique prefixes', () => {
    const files = readdirSync(join(__dirname, 'migrations')).filter((f) => f.endsWith('.up.sql'));
    expect(() => assertUniquePrefixes(files)).not.toThrow();
  });
});

describe('identical duplicate migrations (migration-equivalents.json)', () => {
  let dir: string;
  const SQL = 'ALTER TABLE t ADD CONSTRAINT c CHECK (true);\n';

  beforeEach(() => {
    dir = join(tmpdir(), `mig-eq-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '001_a.up.sql'), SQL);
    writeFileSync(join(dir, '001_a.down.sql'), 'ALTER TABLE t DROP CONSTRAINT IF EXISTS c;\n');
    writeFileSync(join(dir, '002_b.up.sql'), SQL);
    writeFileSync(join(dir, '002_b.down.sql'), 'ALTER TABLE t DROP CONSTRAINT IF EXISTS c;\n');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const eq = new Map([
    ['001_a', '002_b'],
    ['002_b', '001_a'],
  ]);
  const ranSql = (pool: Pool) =>
    (pool.query as jest.Mock).mock.calls.filter(([sql]: [string]) => sql.startsWith('ALTER TABLE t')).length;

  it('runs the first copy and only records the second', async () => {
    const pool = fakePool([]);
    await up(pool, dir, eq);
    expect(ranSql(pool)).toBe(1);
    expect([...(pool as unknown as { _rows: Set<string> })._rows]).toEqual(['001_a', '002_b']);
  });

  it('records the earlier copy when only the later one was applied (renamed prod row)', async () => {
    const pool = fakePool(['002_b']);
    await up(pool, dir, eq);
    expect(ranSql(pool)).toBe(0);
    expect((pool as unknown as { _rows: Set<string> })._rows.has('001_a')).toBe(true);
  });

  it('refuses to skip when the listed files are not byte-identical', async () => {
    writeFileSync(join(dir, '002_b.up.sql'), SQL + '-- edited\n');
    const pool = fakePool([]);
    await expect(up(pool, dir, eq)).rejects.toThrow(/differ/);
  });

  it('reverting one copy while its partner is applied only forgets the row', async () => {
    const pool = fakePool([]);
    await up(pool, dir, eq);
    (pool.query as jest.Mock).mockClear();
    const original = (pool.query as jest.Mock).getMockImplementation()!;
    (pool.query as jest.Mock).mockImplementation((sql: string, params?: unknown[]) =>
      sql.startsWith('SELECT 1 FROM schema_migrations')
        ? Promise.resolve({ rows: (pool as unknown as { _rows: Set<string> })._rows.has((params as string[])[0]) ? [{}] : [] })
        : original(sql, params),
    );
    await down(1, pool, dir, eq);
    expect(ranSql(pool)).toBe(0);
    expect([...(pool as unknown as { _rows: Set<string> })._rows]).toEqual(['001_a']);
  });

  it('the real equivalents file only pairs byte-identical migrations', () => {
    const { readFileSync } = require('node:fs');
    const migrationsDir = join(__dirname, 'migrations');
    for (const [a, b] of loadMigrationEquivalents()) {
      expect(readFileSync(join(migrationsDir, `${a}.up.sql`), 'utf8')).toBe(readFileSync(join(migrationsDir, `${b}.up.sql`), 'utf8'));
    }
  });
});
