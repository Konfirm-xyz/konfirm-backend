// Scripts that write to a database (migrate, seed-admin) must be told which
// one. They used to fall back to `postgres:///konfirm_dev` when DATABASE_URL
// was unset, so running `migrate:up` with only TEST_DATABASE_URL exported
// silently migrated the developer's own dev database. No fallback: fail loud.
export function requireDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. Refusing to guess a database — export DATABASE_URL ' +
        'pointing at the database you mean to change (e.g. DATABASE_URL=$TEST_DATABASE_URL).',
    );
  }
  return url;
}
