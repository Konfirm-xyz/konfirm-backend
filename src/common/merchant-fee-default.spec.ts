import { assertDefaultMerchantFeeBpsValid, defaultMerchantFeeBps } from './merchant-fee-default';

const env = (v?: string) => (v === undefined ? {} : { DEFAULT_MERCHANT_FEE_BPS: v }) as NodeJS.ProcessEnv;

describe('defaultMerchantFeeBps', () => {
  it('keeps the historical 10 bps when unset or empty', () => {
    expect(defaultMerchantFeeBps(env())).toBe(10);
    expect(defaultMerchantFeeBps(env(''))).toBe(10);
    expect(defaultMerchantFeeBps(env('  '))).toBe(10);
  });
  it.each([['0', 0], ['10', 10], [' 25 ', 25], ['10000', 10000]])('accepts %p', (v, want) =>
    expect(defaultMerchantFeeBps(env(v))).toBe(want),
  );
  it.each(['-1', '10001', '1.5', '1e2', 'abc', '0x10', '+5', '100000', '5 bps'])('fails boot on %p', (v) => {
    expect(() => assertDefaultMerchantFeeBpsValid(env(v))).toThrow(/DEFAULT_MERCHANT_FEE_BPS/);
  });
});
