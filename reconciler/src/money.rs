use anyhow::{anyhow, Context, Result};
use rust_decimal::prelude::ToPrimitive;
use rust_decimal::Decimal;
use std::str::FromStr;

// The platform fee rule. Identical to src/common/money-rules.ts in the backend,
// and checked against the same golden vectors (money-rules/vectors.json).
// Amounts are exact in stroops (1e-7 of the asset), never floats.

const STROOPS: i128 = 10_000_000;

/// fee = floor(amount * bps / 10000) in stroops, raised to `floor` when positive.
/// A zero amount or zero rate charges nothing, even with a floor.
pub fn fee_stroops(amount: i128, bps: i32, floor: i128) -> i128 {
    if amount <= 0 || bps <= 0 {
        return 0;
    }
    let fee = amount * bps as i128 / 10_000;
    if fee < floor {
        floor
    } else {
        fee
    }
}

/// The owed fee for `amount` (asset units), with the floor in asset units.
pub fn owed_fee(amount: Decimal, bps: i32, floor: Decimal) -> Decimal {
    let amount_stroops = (amount * Decimal::from(STROOPS)).trunc().to_i128().unwrap_or(0);
    let floor_stroops = (floor * Decimal::from(STROOPS)).trunc().to_i128().unwrap_or(0);
    Decimal::from_i128_with_scale(fee_stroops(amount_stroops, bps, floor_stroops), 7)
}

/// Outcome of comparing an on-chain fee leg against the expected fee.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeeOutcome {
    /// The leg covers the expected fee (or no fee was expected).
    Collected,
    /// The merchant owes this much more, in the payment's asset.
    Owed(Decimal),
}

/// Compares in raw asset units, before any USD conversion. A leg of at least
/// `expected` is collected; a short or missing leg leaves the shortfall owed.
/// No leg at all is always `Owed(expected)`, even when that is zero, which
/// keeps the earlier no-leg behaviour unchanged.
pub fn fee_outcome(expected: Decimal, observed: Option<Decimal>) -> FeeOutcome {
    match observed {
        Some(got) if got >= expected => FeeOutcome::Collected,
        Some(got) if got > Decimal::ZERO => FeeOutcome::Owed(expected - got),
        _ => FeeOutcome::Owed(expected),
    }
}

/// Parses a non-negative decimal with the same rule as `DECIMAL_PATTERN` in
/// src/common/money-rules.ts: digits with at most one '.', at least one digit,
/// surrounding whitespace allowed. No sign, no inner whitespace, no exponent.
pub fn parse_non_negative_decimal(raw: &str) -> Result<Decimal> {
    let value = raw.trim();
    let (whole, frac) = value.split_once('.').unwrap_or((value, ""));
    let digits_only = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    let has_digit = !whole.is_empty() || !frac.is_empty();
    if !has_digit || !digits_only(whole) || !digits_only(frac) {
        return Err(anyhow!("not a non-negative decimal amount: {raw:?}"));
    }
    // Written out as "w.f" so the parser never has to accept "5." or ".5" itself.
    let normalized = format!(
        "{}.{}",
        if whole.is_empty() { "0" } else { whole },
        if frac.is_empty() { "0" } else { frac }
    );
    Decimal::from_str(&normalized).map_err(|e| anyhow!("not a non-negative decimal amount: {raw:?} ({e})"))
}

/// The configured floor, in asset units. Unset or empty means no floor, which is
/// today's behaviour. Anything else must parse, or the caller fails: a bad floor
/// must never be silently read as zero. Matches `platformFeeFloor` in the backend.
pub fn configured_floor() -> Result<Decimal> {
    match std::env::var("PLATFORM_FEE_FLOOR") {
        Ok(v) if !v.is_empty() => parse_non_negative_decimal(&v).context("PLATFORM_FEE_FLOOR is invalid"),
        _ => Ok(Decimal::ZERO),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    #[test]
    fn fee_outcome_exact_leg_is_collected() {
        assert_eq!(fee_outcome(d("0.1"), Some(d("0.1000000"))), FeeOutcome::Collected);
    }

    #[test]
    fn fee_outcome_over_leg_is_collected() {
        assert_eq!(fee_outcome(d("0.1"), Some(d("0.25"))), FeeOutcome::Collected);
    }

    #[test]
    fn fee_outcome_short_leg_owes_the_shortfall() {
        // A 1-stroop leg against a 0.1 fee must not count as collected.
        assert_eq!(fee_outcome(d("0.1"), Some(d("0.0000001"))), FeeOutcome::Owed(d("0.0999999")));
        assert_eq!(fee_outcome(d("0.1"), Some(d("0.0999999"))), FeeOutcome::Owed(d("0.0000001")));
    }

    #[test]
    fn fee_outcome_absent_or_zero_leg_owes_everything() {
        assert_eq!(fee_outcome(d("0.1"), None), FeeOutcome::Owed(d("0.1")));
        assert_eq!(fee_outcome(d("0.1"), Some(Decimal::ZERO)), FeeOutcome::Owed(d("0.1")));
        assert_eq!(fee_outcome(Decimal::ZERO, None), FeeOutcome::Owed(Decimal::ZERO));
    }

    #[test]
    fn fee_outcome_advisory_scenario() {
        // 100 USDC at 10 bps, payer sends a 1-stroop fee leg.
        let expected = owed_fee(d("100"), 10, Decimal::ZERO);
        assert_eq!(expected, d("0.1"));
        assert_eq!(fee_outcome(expected, Some(d("0.0000001"))), FeeOutcome::Owed(d("0.0999999")));
    }

    // The same vectors the backend's money-rules.spec.ts checks.
    #[test]
    fn golden_vectors_match_the_shared_file() {
        let file: serde_json::Value =
            serde_json::from_str(include_str!("../../money-rules/vectors.json")).unwrap();
        let vectors = file["vectors"].as_array().unwrap();
        assert!(!vectors.is_empty());
        for v in vectors {
            let amount = Decimal::from_str(v["amount"].as_str().unwrap()).unwrap();
            let bps = v["bps"].as_i64().unwrap() as i32;
            let floor = Decimal::from_str(v["floor"].as_str().unwrap()).unwrap();
            let want = Decimal::from_str(v["fee"].as_str().unwrap()).unwrap();
            let got = owed_fee(amount, bps, floor);
            assert_eq!(
                got.round_dp(7),
                want.round_dp(7),
                "vector {:?}",
                v["name"].as_str().unwrap()
            );
        }
    }

    // The rejected inputs the backend throws on. Each entry must be refused by
    // at least one of its amount or floor, so a bad floor can't slip through.
    #[test]
    fn rejected_inputs_are_rejected() {
        let file: serde_json::Value =
            serde_json::from_str(include_str!("../../money-rules/vectors.json")).unwrap();
        let rejected = file["rejected_inputs"].as_array().unwrap();
        assert!(!rejected.is_empty());
        for v in rejected {
            let amount = v["amount"].as_str().unwrap();
            let floor = v["floor"].as_str().unwrap();
            let name = v["name"].as_str().unwrap();
            assert!(
                parse_non_negative_decimal(amount).is_err() || parse_non_negative_decimal(floor).is_err(),
                "rejected input {name:?} was accepted"
            );
        }
    }

    #[test]
    fn parser_accepts_the_forms_the_backend_accepts() {
        for ok in ["5", "5.", ".5", "0.05", " 0.05 ", "1234.5678901"] {
            assert!(parse_non_negative_decimal(ok).is_ok(), "{ok:?} should parse");
        }
        for bad in ["", " ", ".", "-0.05", "0,05", "abc", "5.-5", "+5", "1.2.3"] {
            assert!(parse_non_negative_decimal(bad).is_err(), "{bad:?} should be rejected");
        }
    }

    // One test for all env cases: they share a process-wide env var, so
    // separate tests would race under cargo's parallel runner.
    #[test]
    fn floor_is_zero_when_unconfigured_parsed_when_set_and_rejected_when_malformed() {
        std::env::remove_var("PLATFORM_FEE_FLOOR");
        assert_eq!(configured_floor().unwrap(), Decimal::ZERO);

        std::env::set_var("PLATFORM_FEE_FLOOR", "");
        assert_eq!(configured_floor().unwrap(), Decimal::ZERO);

        std::env::set_var("PLATFORM_FEE_FLOOR", "0.05");
        assert_eq!(configured_floor().unwrap(), Decimal::from_str("0.05").unwrap());

        for bad in ["0,05", "abc", "-0.05", " "] {
            std::env::set_var("PLATFORM_FEE_FLOOR", bad);
            assert!(configured_floor().is_err(), "{bad:?} should fail, not read as zero");
        }
        std::env::remove_var("PLATFORM_FEE_FLOOR");
    }
}
