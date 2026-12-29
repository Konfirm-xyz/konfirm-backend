//! Where `watch-all` starts reading a merchant's payments the first time it
//! sees them (no stored cursor yet).
//!
//! It used to resolve "now" = the account's newest payment at the moment the
//! watcher task started. `watch-all` only discovers new merchant rows on its
//! periodic refresh, so a payment that landed between signup and that first
//! refresh *was* the newest payment: the cursor was set to it and the payment
//! was skipped forever (seen live on testnet: payment at signup+20s, watcher
//! started at signup+37s, never Konfirmed).
//!
//! Now the start cursor is the newest payment that is older than the
//! merchant's signup (minus a clock-skew margin). Nothing payable can be
//! older than signup — links and sessions only exist after it — so this can't
//! miss a Konfirm payment, and it replays at most the margin plus whatever
//! arrived since signup, not the account's whole history.

use crate::horizon::CursorRecord;
use anyhow::{bail, Result};
use std::future::Future;

/// Ledger close times vs. the DB clock; anything inside this window before
/// signup is re-read (at worst recorded as a held `no_session` payment).
pub const SIGNUP_MARGIN_SECS: i64 = 120;
pub const SCAN_PAGE_LIMIT: u32 = 200;
/// 50 × 200 = 10k payments since signup before giving up loudly (retried with
/// backoff by the caller) rather than guessing a cursor and skipping something.
pub const SCAN_MAX_PAGES: u32 = 50;

/// Walks the account's payments newest-first (`fetch(None)` = first page,
/// `fetch(Some(token))` = the page after `token`) and returns the paging token
/// of the first record created strictly before `before_epoch`. "0" when the
/// account has no such record (read from the beginning). A record whose
/// time can't be parsed counts as "not provably before", so it's re-read.
pub async fn resolve_start_cursor<F, Fut>(before_epoch: i64, mut fetch: F) -> Result<String>
where
    F: FnMut(Option<String>) -> Fut,
    Fut: Future<Output = Result<Vec<CursorRecord>>>,
{
    let mut page_cursor: Option<String> = None;
    for _ in 0..SCAN_MAX_PAGES {
        let page = fetch(page_cursor.clone()).await?;
        for r in &page {
            if let Some(t) = r.created_at.as_deref().and_then(parse_horizon_time) {
                if t < before_epoch {
                    return Ok(r.paging_token.clone());
                }
            }
        }
        if (page.len() as u32) < SCAN_PAGE_LIMIT {
            return Ok("0".to_string());
        }
        page_cursor = page.last().map(|r| r.paging_token.clone());
    }
    bail!("more than {} payments since signup — refusing to guess a start cursor", SCAN_MAX_PAGES * SCAN_PAGE_LIMIT)
}

/// Horizon's `created_at` ("2026-12-28T21:30:26Z", UTC, whole seconds) → Unix
/// seconds. Anything else → None.
pub fn parse_horizon_time(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() != 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' || b[19] != b'Z' {
        return None;
    }
    let num = |from: usize, to: usize| -> Option<i64> {
        let part = s.get(from..to)?;
        if !part.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    };
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (h, mi, se) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || se > 60 {
        return None;
    }
    Some(days_from_civil(y, mo, d) * 86_400 + h * 3_600 + mi * 60 + se)
}

// Howard Hinnant's days_from_civil: days since 1970-01-01 (proleptic Gregorian).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn rec(token: &str, at: &str) -> CursorRecord {
        CursorRecord { paging_token: token.to_string(), created_at: Some(at.to_string()) }
    }

    #[test]
    fn parses_horizon_times() {
        assert_eq!(parse_horizon_time("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_horizon_time("2000-03-01T00:00:00Z"), Some(951_868_800));
        // `date -u -j -f %Y-%m-%dT%H:%M:%SZ 2026-12-28T21:30:26Z +%s`
        assert_eq!(parse_horizon_time("2026-12-28T21:30:26Z"), Some(1_798_493_426));
        for bad in ["", "2026-12-28 21:30:26Z", "2026-12-28T21:30:26", "2026-13-01T00:00:00Z", "2026-12-28T21:30:26.5Z", "+026-12-28T21:30:26Z"] {
            assert_eq!(parse_horizon_time(bad), None, "{bad}");
        }
    }

    // The live bug: signup 21:30:06, payment 21:30:26, watcher starts 21:30:43.
    // The old "now" cursor was the payment itself; the new one is the newest
    // record before signup-margin, so the payment is read.
    #[tokio::test]
    async fn payment_after_signup_but_before_watcher_start_is_not_skipped() {
        let signup = parse_horizon_time("2026-12-28T21:30:06Z").unwrap();
        let newest_first = vec![
            rec("27891315756785665", "2026-12-28T21:30:26Z"), // the customer's payment
            rec("27891298576969729", "2026-12-28T21:30:06Z"), // friendbot create_account
            rec("27000000000000001", "2026-12-01T10:00:00Z"), // old history
        ];
        let cursor = resolve_start_cursor(signup - SIGNUP_MARGIN_SECS, |_c| {
            let page = newest_first.clone();
            async move { Ok(page) }
        })
        .await
        .unwrap();
        assert_eq!(cursor, "27000000000000001");
        assert!(cursor.parse::<u64>().unwrap() < 27891315756785665, "cursor must sit before the payment");
    }

    #[tokio::test]
    async fn account_with_nothing_before_signup_starts_from_zero() {
        let signup = parse_horizon_time("2026-12-28T21:30:06Z").unwrap();
        let page = vec![rec("2", "2026-12-28T21:30:26Z"), rec("1", "2026-12-28T21:30:06Z")];
        let c = resolve_start_cursor(signup - SIGNUP_MARGIN_SECS, |_c| {
            let p = page.clone();
            async move { Ok(p) }
        })
        .await
        .unwrap();
        assert_eq!(c, "0");
        let empty = resolve_start_cursor(signup, |_c| async { Ok(Vec::new()) }).await.unwrap();
        assert_eq!(empty, "0");
    }

    #[tokio::test]
    async fn unparseable_times_are_reread_not_skipped() {
        let page = vec![
            CursorRecord { paging_token: "9".into(), created_at: None },
            CursorRecord { paging_token: "8".into(), created_at: Some("garbage".into()) },
            rec("7", "2020-01-01T00:00:00Z"),
        ];
        let c = resolve_start_cursor(parse_horizon_time("2026-01-01T00:00:00Z").unwrap(), |_c| {
            let p = page.clone();
            async move { Ok(p) }
        })
        .await
        .unwrap();
        assert_eq!(c, "7");
    }

    #[tokio::test]
    async fn pages_until_it_reaches_signup() {
        let before = parse_horizon_time("2026-06-01T00:00:00Z").unwrap();
        let calls = RefCell::new(Vec::<Option<String>>::new());
        let c = resolve_start_cursor(before, |cur| {
            calls.borrow_mut().push(cur.clone());
            let page: Vec<CursorRecord> = match cur.as_deref() {
                None => (0..SCAN_PAGE_LIMIT).map(|i| rec(&format!("{}", 1000 - i), "2026-07-01T00:00:00Z")).collect(),
                Some(_) => vec![rec("500", "2026-07-01T00:00:00Z"), rec("499", "2026-05-31T23:59:59Z")],
            };
            async move { Ok(page) }
        })
        .await
        .unwrap();
        assert_eq!(c, "499");
        let last_of_first_page = format!("{}", 1000 - (SCAN_PAGE_LIMIT - 1));
        assert_eq!(*calls.borrow(), vec![None, Some(last_of_first_page)]);
    }

    #[tokio::test]
    async fn gives_up_loudly_instead_of_guessing() {
        let page: Vec<CursorRecord> = (0..SCAN_PAGE_LIMIT).map(|i| rec(&i.to_string(), "2026-07-01T00:00:00Z")).collect();
        let err = resolve_start_cursor(0, |_c| {
            let p = page.clone();
            async move { Ok(p) }
        })
        .await
        .unwrap_err();
        assert!(err.to_string().contains("refusing to guess"));
    }

    #[tokio::test]
    async fn fetch_errors_propagate_so_the_caller_retries() {
        let r = resolve_start_cursor(0, |_c| async { Err(anyhow::anyhow!("horizon down")) }).await;
        assert!(r.is_err());
    }
}
