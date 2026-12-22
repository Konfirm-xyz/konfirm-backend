import * as vectors from '../../money-rules/vectors.json';
import { assertPlatformFeeFloorValid, feeStroops, fromStroops, owedFee, platformFeeFloor, toStroops } from './money-rules';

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

describe('assertPlatformFeeFloorValid', () => {
  it('accepts unset and empty PLATFORM_FEE_FLOOR', () => {
    expect(() => assertPlatformFeeFloorValid({})).not.toThrow();
    expect(() => assertPlatformFeeFloorValid({ PLATFORM_FEE_FLOOR: '' })).not.toThrow();
  });

  it.each(['0', '0.05', '1', '.05', ' 0.10 '])('accepts valid PLATFORM_FEE_FLOOR=%p', (value) => {
    expect(() => assertPlatformFeeFloorValid({ PLATFORM_FEE_FLOOR: value })).not.toThrow();
  });

  it.each(['0.05USDC', '$0.1', '1e-2', '-0.5', 'abc', '   '])(
    'rejects malformed PLATFORM_FEE_FLOOR=%p with a message naming the variable',
    (value) => {
      expect(() => assertPlatformFeeFloorValid({ PLATFORM_FEE_FLOOR: value })).toThrow(/PLATFORM_FEE_FLOOR/);
    },
  );
});
