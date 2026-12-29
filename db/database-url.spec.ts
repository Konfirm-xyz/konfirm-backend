import { requireDatabaseUrl } from './database-url';

describe('requireDatabaseUrl', () => {
  it('returns the URL when set', () => {
    expect(requireDatabaseUrl({ DATABASE_URL: 'postgres://u@h/db' })).toBe('postgres://u@h/db');
  });

  it('throws when DATABASE_URL is unset, even if TEST_DATABASE_URL is set', () => {
    expect(() => requireDatabaseUrl({ TEST_DATABASE_URL: 'postgres://u@h/test' })).toThrow(/DATABASE_URL is not set/);
  });

  it('throws when DATABASE_URL is blank', () => {
    expect(() => requireDatabaseUrl({ DATABASE_URL: '   ' })).toThrow(/DATABASE_URL is not set/);
  });
});
