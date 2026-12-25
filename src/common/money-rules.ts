// The platform fee rule, in one place (docs/architecture/target-architecture.md,
// section 3.1). The same rule is in reconciler/src/money.rs. Both are checked
// against money-rules/vectors.json, so a change here has to change the vectors.
//
// Amounts are exact integers in stroops (1e-7 of the asset), never floats. Floats
// drift across many payments, and a settlement must pay exactly what was owed.

const STROOPS_PER_UNIT = 10_000_000n;

// Non-negative only. No caller has a reason to pass a negative amount, and
// the split-on-'.' arithmetic below would get the sign wrong on the fraction
// ('-5.5' would come out as -4.5), so a signed or malformed string throws
// instead of returning a wrong number. This decision is recorded in
// money-rules/vectors.json under "rejected_inputs".
// Forms that already worked ('.05', '5.', surrounding whitespace from an env
// var) are still accepted. Digits past the seventh decimal are truncated.
const DECIMAL_PATTERN = /^(\d+(\.\d*)?|\.\d+)$/;

// Strict pattern for env-configured minimum balances: digits with an optional
// fraction of at most seven decimals. No sign, no exponent, no empty string.
const MIN_BALANCE_PATTERN = /^\d+(\.\d{1,7})?$/;

export function toStroops(decimal: string): bigint {
  const value = decimal.trim();
  if (!DECIMAL_PATTERN.test(value)) {
    throw new RangeError(`not a non-negative decimal amount: ${JSON.stringify(decimal)}`);
  }
  const [whole, frac = ''] = value.split('.');
  return BigInt(whole) * STROOPS_PER_UNIT + BigInt((frac + '0000000').slice(0, 7));
}

export function fromStroops(stroops: bigint): string {
  if (stroops < 0n) {
    throw new RangeError(`negative stroop amount: ${stroops}`);
  }
  const whole = stroops / STROOPS_PER_UNIT;
  const frac = (stroops % STROOPS_PER_UNIT).toString().padStart(7, '0');
  return `${whole}.${frac}`;
}

// fee = floor(amount * bps / 10000) in stroops, raised to floor when positive.
// Zero amount or zero rate charges nothing, so a promo at 0 bps stays free even
// with a floor configured.
export function feeStroops(amount: bigint, bps: number, floor: bigint = 0n): bigint {
  if (amount <= 0n || bps <= 0) return 0n;
  const fee = (amount * BigInt(bps)) / 10_000n;
  return fee < floor ? floor : fee;
}

export function owedFee(amount: string, bps: number, floor = '0'): string {
  return fromStroops(feeStroops(toStroops(amount), bps, toStroops(floor)));
}

// The configured floor, in asset units (PLATFORM_FEE_FLOOR). Unset means no
// floor, which is today's behaviour. The reconciler reads the same variable.
export function platformFeeFloor(env: NodeJS.ProcessEnv = process.env): string {
  return env.PLATFORM_FEE_FLOOR || '0';
}

// Parses a *_MIN_USDC_BALANCE env var into exact stroops. Returns null when the
// variable is unset, empty, or whitespace-only (callers treat that as "no
// minimum configured"). Throws a RangeError for any other value that does not
// match the strict decimal pattern, so a bad value fails closed instead of
// silently sweeping the whole balance or throwing later in toStroops.
export function parseMinBalanceEnv(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): bigint | null {
  const raw = env[name];
  if (raw === undefined) return null;
  const value = raw.trim();
  if (value === '') return null;
  if (!MIN_BALANCE_PATTERN.test(value)) {
    throw new RangeError(`${name} is not a valid non-negative decimal amount: ${JSON.stringify(raw)}`);
  }
  return toStroops(value);
// Fail fast at boot if PLATFORM_FEE_FLOOR is set to something toStroops()
// cannot parse, instead of 500ing every checkout and link preview at runtime.
export function assertPlatformFeeFloorValid(env: NodeJS.ProcessEnv = process.env): void {
  const value = platformFeeFloor(env);
  try {
    toStroops(value);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid PLATFORM_FEE_FLOOR=${JSON.stringify(env.PLATFORM_FEE_FLOOR)}: ${detail}`);
  }
}
