import { parseMinBalanceEnv } from './env-amount';

describe('parseMinBalanceEnv', () => {
  it('returns null when the variable is unset', () => {
    expect(parseMinBalanceEnv('MIN_BALANCE', {})).toBeNull();
  });

  it.each(['', ' ', '   \t\n '])('returns null for an empty or whitespace-only value %p', (raw) => {
    expect(parseMinBalanceEnv('MIN_BALANCE', { MIN_BALANCE: raw })).toBeNull();
  });

  it.each(['abc', '1e5', '-1', '-0.5', '0x10', '1.12345678', '1,5', '$1', '.5', '5.', 'NaN', 'Infinity'])(
    'returns null for the invalid value %p',
    (raw) => {
      expect(parseMinBalanceEnv('MIN_BALANCE', { MIN_BALANCE: raw })).toBeNull();
    },
  );

  it('reads the variable named by the argument', () => {
    expect(parseMinBalanceEnv('OTHER', { MIN_BALANCE: '1', OTHER: '2.5' })).toBe(25_000_000n);
  });

  it('parses a valid decimal exactly in stroops, with no float round-trip', () => {
    // Number('90071992547409.93') cannot represent this exactly; the parser
    // must not go through Number().
    expect(parseMinBalanceEnv('MIN_BALANCE', { MIN_BALANCE: '90071992547409.93' })).toBe(900719925474099300000n);
    expect(parseMinBalanceEnv('MIN_BALANCE', { MIN_BALANCE: '1' })).toBe(10_000_000n);
    expect(parseMinBalanceEnv('MIN_BALANCE', { MIN_BALANCE: '1.2345678' })).toBe(12_345_678n);
    expect(parseMinBalanceEnv('MIN_BALANCE', { MIN_BALANCE: '0' })).toBe(0n);
  });

  it('accepts surrounding whitespace from a dashboard paste', () => {
    expect(parseMinBalanceEnv('MIN_BALANCE', { MIN_BALANCE: ' 1.5 ' })).toBe(15_000_000n);
  });

  it('defaults to process.env when no env object is passed', () => {
    process.env.KONFIRM_TEST_MIN_BALANCE = '2';
    try {
      expect(parseMinBalanceEnv('KONFIRM_TEST_MIN_BALANCE')).toBe(20_000_000n);
    } finally {
      delete process.env.KONFIRM_TEST_MIN_BALANCE;
    }
  });
});
