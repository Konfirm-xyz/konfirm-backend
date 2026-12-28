// Fee rate (basis points) given to NEW merchants at signup. Existing merchants
// keep whatever fee_bps they already have; this never rewrites rows.
//
// Unset or empty keeps the historical rate (10 bps, the schema default in
// 001_merchants). Anything else must be a whole number 0–10000, or the
// process refuses to boot: a typo must never silently become a different
// price. Business decision, reversible: set DEFAULT_MERCHANT_FEE_BPS=0 for a
// free beta, remove it (or set 10) to go back.

export const HISTORICAL_DEFAULT_FEE_BPS = 10;
export const MAX_FEE_BPS = 10_000;

export function defaultMerchantFeeBps(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DEFAULT_MERCHANT_FEE_BPS;
  if (raw === undefined || raw.trim() === '') return HISTORICAL_DEFAULT_FEE_BPS;
  const value = raw.trim();
  if (!/^\d{1,5}$/.test(value)) {
    throw new Error('DEFAULT_MERCHANT_FEE_BPS must be a whole number of basis points between 0 and 10000');
  }
  const bps = Number(value);
  if (bps > MAX_FEE_BPS) {
    throw new Error('DEFAULT_MERCHANT_FEE_BPS must be a whole number of basis points between 0 and 10000');
  }
  return bps;
}

/** Boot check: throws on an invalid value so the process never starts with it. */
export function assertDefaultMerchantFeeBpsValid(env: NodeJS.ProcessEnv = process.env): number {
  return defaultMerchantFeeBps(env);
}
