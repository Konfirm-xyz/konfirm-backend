// Parsers for operator-configured USDC amounts that arrive as env vars.
//
// An env var that is present but empty is a familiar dashboard mistake (the
// field was cleared, or never filled in). Passing that to Number() gives 0,
// which for a "keep at least this much in the account" setting means "sweep
// everything". This parser fails closed instead: null means "do not act".
import { toStroops } from './money-rules';

// A plain non-negative decimal with at most 7 fractional digits (USDC has 7).
// Deliberately stricter than toStroops(), which also accepts ".05", "5." and
// truncates extra decimals: for a minimum-balance setting an operator typo
// like "-1", "1e3", "0x10" or "1.12345678" is far more likely than an intent
// to specify such a value.
const MIN_BALANCE_PATTERN = /^\d+(\.\d{1,7})?$/;

/**
 * Reads env[name] as a non-negative USDC amount and returns it in stroops
 * (exact integer arithmetic, never through a float).
 *
 * Returns null when the variable is unset, empty/whitespace-only, or not a
 * plain decimal with at most 7 fractional digits. Callers must skip whatever
 * they were about to do with the amount.
 */
export function parseMinBalanceEnv(name: string, env: NodeJS.ProcessEnv = process.env): bigint | null {
  const raw = env[name];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !MIN_BALANCE_PATTERN.test(trimmed)) return null;
  return toStroops(trimmed);
}
