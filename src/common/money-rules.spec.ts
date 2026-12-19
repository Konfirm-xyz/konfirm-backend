import { parseMinBalanceEnv } from './env-amount';

describe('parseMinBalanceEnv', () => {
  it('returns undefined when unset', () => {
    expect(parseMinBalanceEnv(undefined)).toBeUndefined();
  });

  it('returns null for empty string', () => {
    expect(parseMinBalanceEnv('')).toBeNull();
  });

  it('returns null for whitespace-only string', () => {
    expect(parseMinBalanceEnv('   ')).toBeNull();
    expect(parseMinBalanceEnv('\t\n')).toBeNull();
  });

  it('returns null for non-numeric values', () => {
    expect(parseMinBalanceEnv('abc')).toBeNull();
    expect(parseMinBalanceEnv('1.2.3')).toBeNull();
    expect(parseMinBalanceEnv('1e5')).toBeNull();
  });

  it('returns null for negative values', () => {
    expect(parseMinBalanceEnv('-1')).toBeNull();
    expect(parseMinBalanceEnv('-0.5')).toBeNull();
  });

  it('returns null for more than 7 fractional digits', () => {
    expect(parseMinBalanceEnv('1.12345678')).toBeNull();
  });

  it('returns the exact string for valid decimals', () => {
    expect(parseMinBalanceEnv('0')).toBe('0');
    expect(parseMinBalanceEnv('10')).toBe('10');
    expect(parseMinBalanceEnv('1.5')).toBe('1.5');
    expect(parseMinBalanceEnv(' 2.1234567 ')).toBe('2.1234567');
  });
});
