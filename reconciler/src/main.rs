mod compliance;
mod horizon;
mod money;
mod muxed;
mod start_cursor;
mod store;
mod verdict;

use anyhow::{bail, Context, Result};
use horizon::{HorizonClient, PaymentOp};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use store::{SeedOutcome, Store};
use uuid::Uuid;

const HORIZON_TESTNET_DEFAULT: &str = "https://horizon-testnet.stellar.org";

// Same override as the backend's HORIZON_URL, so one env var points both
// processes at the same Horizon (a private node, say). Unset means the
// testnet default above.
fn horizon_url() -> String {
    std::env::var("HORIZON_URL").unwrap_or_else(|_| HORIZON_TESTNET_DEFAULT.to_string())
}

// Must equal konfirm-backend's src/common/stellar-assets.json (checked by
// shared_config_tests below) —
// the same asset the checkout flow itself resolves 'USDC' to. Duplicated
// here rather than shared because this is a separate Rust binary with no
// existing cross-language config-sharing mechanism; if that issuer ever
// changes, both places need updating together.
const USDC_TESTNET_ISSUER: &str = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

// The issuer the reconciler uses for USDC and EURC. Defaults to the testnet
// values above. USDC_ISSUER / EURC_ISSUER override them, the same variables
// the backend reads (src/common/stellar-network.ts), so both processes always
// agree.
pub fn usdc_issuer() -> String {
    std::env::var("USDC_ISSUER").unwrap_or_else(|_| USDC_TESTNET_ISSUER.to_string())
}

// Must equal konfirm-backend's src/common/stellar-assets.json (checked by
// shared_config_tests below) —
// Circle's official testnet EURC issuer (developers.circle.com/stablecoins/
// eurc-contract-addresses), confirmed live against Horizon's /assets
// endpoint before use, same as USDC's issuer above.
const EURC_TESTNET_ISSUER: &str = "GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO";

pub fn eurc_issuer() -> String {
    std::env::var("EURC_ISSUER").unwrap_or_else(|_| EURC_TESTNET_ISSUER.to_string())
}

// How often watch-all re-reads the merchants table for newly-active or
// newly-suspended merchants. Matches the "poll+cron" idiom already used
// everywhere else in this codebase (the keeper/sweeper services on the
// Node side) rather than inventing a push/signal-based reload mechanism.
// 5s, not 60s: a new merchant's first payment can't be Konfirmed before their
// watcher exists, so this is on the Konfirm-60 critical path. The query is one
// indexed-free scan of `merchants` — fine at beta scale; revisit (incremental
// by created_at, or LISTEN/NOTIFY) well before ~10^5 merchants.
const MERCHANT_REFRESH_SECS: u64 = 5;

// The liveness watchdog for watch-all: every loop iteration (the merchant
// refresh loop and each merchant's poll loop) stamps LAST_TICK. If nothing
// has stamped it for this long, the process is wedged rather than slow —
// exit so Railway's restartPolicyType: ALWAYS has something to react to.
// Well above MERCHANT_REFRESH_SECS so a normal refresh cycle never trips it.
const LIVENESS_STALE_SECS: u64 = 600;
const LIVENESS_CHECK_SECS: u64 = 30;

static LAST_TICK: AtomicU64 = AtomicU64::new(0);

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn record_tick() {
    LAST_TICK.store(now_secs(), Ordering::Relaxed);
}

// Runs on its own OS thread, not a tokio task, so it still fires even if
// the async runtime itself is the thing that's stuck.
fn spawn_liveness_watchdog() {
    record_tick();
    std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_secs(LIVENESS_CHECK_SECS));
        let idle = now_secs().saturating_sub(LAST_TICK.load(Ordering::Relaxed));
        if idle > LIVENESS_STALE_SECS {
            tracing::error!(idle_secs = idle, "no reconciler loop has ticked in {LIVENESS_STALE_SECS}s — exiting so the platform restarts the process");
            std::process::exit(1);
        }
    });
}

fn platform_fee_address() -> Option<String> {
    std::env::var("PLATFORM_FEE_ADDRESS").ok()
}

// Either env var marking this a production deployment. Only used to gate
// `seed-merchant`, which is a scripting convenience and must not run against
// production data without an explicit --force.
fn is_production() -> bool {
    ["NODE_ENV", "RECONCILER_ENV"]
        .iter()
        .any(|key| std::env::var(key).is_ok_and(|v| v.trim().eq_ignore_ascii_case("production")))
}

fn database_url() -> String {
    std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres:///konfirm_dev".to_string())
}

#[derive(Clone, Copy)]
enum StrkeyKind {
    Account,
    Contract,
}

const MAINNET_REQUIRED_VARS: &[&str] = &[
    "HORIZON_URL",
    "SOROBAN_RPC_URL",
    "USDC_ISSUER",
    "EURC_ISSUER",
    "COMPLIANCE_CONTRACT_ID",
    "DEPLOYER_ADDRESS",
];

const STRKEY_VARS: &[(&str, StrkeyKind)] = &[
    ("USDC_ISSUER", StrkeyKind::Account),
    ("EURC_ISSUER", StrkeyKind::Account),
    ("DEPLOYER_ADDRESS", StrkeyKind::Account),
    ("COMPLIANCE_CONTRACT_ID", StrkeyKind::Contract),
];

fn is_valid_strkey(value: &str, kind: StrkeyKind) -> bool {
    match kind {
        StrkeyKind::Account => stellar_strkey::ed25519::PublicKey::from_string(value).is_ok(),
        StrkeyKind::Contract => stellar_strkey::Contract::from_string(value).is_ok(),
    }
}

/// Validates that mainnet has every required network/asset/contract variable
/// set and that any set strkey-shaped variables are syntactically valid.
/// Testnet behaviour is unchanged when variables are unset.
fn assert_network_ready_with(env: &HashMap<String, String>) -> Result<()> {
    let network = env.get("STELLAR_NETWORK").map(|s| s.trim()).unwrap_or("");
    let is_mainnet = network == "mainnet";

    if is_mainnet {
        let missing: Vec<&str> = MAINNET_REQUIRED_VARS
            .iter()
            .copied()
            .filter(|var| env.get(*var).map(|s| s.trim()).unwrap_or("").is_empty())
            .collect();
        if !missing.is_empty() {
            bail!(
                "STELLAR_NETWORK=mainnet requires these environment variables to be set: {}",
                missing.join(", ")
            );
        }
    }

    let mut invalid = Vec::new();
    for (var, kind) in STRKEY_VARS {
        if let Some(val) = env.get(*var).map(|s| s.trim()).filter(|s| !s.is_empty()) {
            if !is_valid_strkey(val, *kind) {
                let expected = match kind {
                    StrkeyKind::Account => "account (G...)",
                    StrkeyKind::Contract => "contract (C...)",
                };
                invalid.push(format!("{var} is not a valid Stellar {expected} strkey"));
            }
        }
    }

    if !invalid.is_empty() {
        let label = if network.is_empty() { "testnet" } else { network };
        bail!(
            "STELLAR_NETWORK={label} has invalid identifiers: {}",
            invalid.join("; ")
        );
    }

    Ok(())
}

fn assert_network_ready() -> Result<()> {
    let env: HashMap<String, String> = std::env::vars().collect();
    assert_network_ready_with(&env)
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt().with_target(false).init();

    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("seed-merchant") => {
            let force = args.iter().skip(2).any(|a| a == "--force");
            let positional: Vec<&String> = args.iter().skip(2).filter(|a| a.as_str() != "--force").collect();
            let stellar_address = positional
                .first()
                .expect("usage: seed-merchant <stellar_base_address> <email> [name] [--force]")
                .as_str();
            let email = positional.get(1).expect("email required").as_str();
            let name = positional.get(2).map(|s| s.to_string()).unwrap_or_else(|| "Demo Merchant".to_string());
            if is_production() && !force {
                bail!("refusing to seed-merchant with NODE_ENV/RECONCILER_ENV=production without --force");
            }
            let store = Store::connect(&database_url()).await?;
            match store.seed_merchant(stellar_address, email, &name, force).await? {
                SeedOutcome::Created(merchant) => {
                    tracing::info!(merchant_id = %merchant.id, stellar_address, fee_bps = merchant.fee_bps, "merchant seeded in Postgres");
                }
                SeedOutcome::Overwritten { merchant, previous_address } => {
                    tracing::warn!(
                        merchant_id = %merchant.id,
                        old_stellar_address = ?previous_address,
                        new_stellar_address = stellar_address,
                        "--force: overwrote existing merchant's payout address"
                    );
                }
            }
            Ok(())
        }
        Some("watch") => {
            let merchant = args.get(2).expect("usage: watch <merchant_base> [max_polls] [interval_secs]");
            let max_polls: u32 = args.get(3).map(|s| s.parse()).transpose()?.unwrap_or(20);
            let interval_secs: u64 = args.get(4).map(|s| s.parse()).transpose()?.unwrap_or(3);
            watch(merchant, max_polls, interval_secs).await
        }
        // Production's real entrypoint (see Dockerfile) — watches every
        // `active` merchant concurrently from one process instead of one
        // process per merchant. `watch` above is kept exactly as it was
        // for focused local single-merchant debugging; this is additive,
        // not a replacement of that command.
        Some("watch-all") => {
            let interval_secs: u64 = args.get(2).map(|s| s.parse()).transpose()?.unwrap_or(3);
            watch_all(interval_secs).await
        }
        Some("set-cursor") => {
            // Operational escape hatch, not a routine path — see
            // docs/RUNBOOK.md §4 ("never manually set-cursor forward").
            // Real production restarts always resume from the last
            // persisted cursor; this exists for deliberate replays and
            // disaster recovery, not everyday use.
            let value = args.get(2).expect("usage: set-cursor <value|'now'>");
            let store = Store::connect(&database_url()).await?;
            store.set_cursor(value).await?;
            tracing::info!(cursor = %value, "cursor manually reset");
            Ok(())
        }
        _ => {
            bail!("usage: reconciler <seed-merchant|watch|watch-all|set-cursor> ...");
        }
    }
}

// Which reconciler_state row a given watch session's cursor lives under.
// `watch` (single-merchant, bounded) keeps using the original global
// 'cursor' key unchanged — local single-merchant debugging is unaffected
// either way. `watch-all` keys by address: each watched merchant keeps its own
// `cursor:<id>` row, all kept in step by the one watcher for their address.
enum CursorKey {
    Legacy,
    /// watch-all: one watcher per address; see Store::get_cursor_for_address.
    Address { primary: Uuid, address: String },
}

impl CursorKey {
    async fn get(&self, store: &Store) -> Result<String> {
        match self {
            CursorKey::Legacy => store.get_cursor().await,
            CursorKey::Address { primary, address } => store.get_cursor_for_address(*primary, address).await,
        }
    }

    async fn set(&self, store: &Store, cursor: &str) -> Result<()> {
        match self {
            CursorKey::Legacy => store.set_cursor(cursor).await,
            CursorKey::Address { primary, address } => store.set_cursor_for_address(*primary, address, cursor).await,
        }
    }
}

async fn watch(merchant_address: &str, max_polls: u32, interval_secs: u64) -> Result<()> {
    assert_network_ready()?;
    // Fail fast on a malformed PLATFORM_FEE_FLOOR, before any payment is recorded.
    money::configured_floor()?;
    let store = Store::connect(&database_url()).await?;
    store.assert_schema_ready().await?;
    let horizon = HorizonClient::new(&horizon_url());

    let merchant = store
        .find_merchant_by_stellar_address(merchant_address)
        .await?
        .context("no merchant row for this stellar address — run seed-merchant first")?;
    tracing::info!(merchant_id = %merchant.id, "resolved merchant (payments are attributed per payment, by session)");

    let cursor_key = CursorKey::Legacy;
    let mut cursor = cursor_key.get(&store).await?;
    if cursor == "now" {
        cursor = horizon.resolve_now_cursor(merchant_address).await?;
        tracing::info!(cursor, "resolved 'now' cursor to current head — never starting from a hardcoded value");
        cursor_key.set(&store, &cursor).await?;
    }

    // Background on-chain compliance checks spawned below — collected here
    // so a clean exit from this function (either return point) waits for
    // them rather than dropping a pending check silently. An abrupt kill of
    // the whole process can still drop one; that's an accepted gap, matching
    // the existing fail-open philosophy rather than a new category of risk.
    let mut pending_checks: Vec<tokio::task::JoinHandle<()>> = Vec::new();

    let mut found_any = false;
    let mut in_flight: Option<PaymentOp> = None;
    for poll_num in 1..=max_polls {
        tracing::info!(poll_num, cursor, "polling horizon");
        let found = poll_once(
            &horizon,
            &store,
            merchant_address,
            &mut cursor,
            &cursor_key,
            &mut pending_checks,
            &mut in_flight,
        )
        .await?;
        found_any = found_any || found;

        tokio::time::sleep(Duration::from_secs(interval_secs)).await;
    }

    if !found_any {
        tracing::warn!("no matching payment observed within the polling budget");
    }
    await_pending_checks(pending_checks).await;
    Ok(())
}

// Watches every `active` merchant concurrently, re-reading the merchant
// list every MERCHANT_REFRESH_SECS to pick up new signups and drop
// suspensions without a redeploy. Runs forever under normal operation —
// the hosting platform's restart-on-exit policy is still the backstop for
// a genuinely fatal error (e.g. Postgres itself unreachable at startup),
// but a single merchant's transient Horizon trouble no longer takes any
// other merchant's polling down with it — see watch_merchant_supervised.
async fn watch_all(interval_secs: u64) -> Result<()> {
    assert_network_ready()?;
    // Fail fast on a malformed PLATFORM_FEE_FLOOR, before any payment is recorded.
    money::configured_floor()?;
    let store = Store::connect(&database_url()).await?;
    store.assert_schema_ready().await?;
    spawn_liveness_watchdog();

    // One-time legacy-cursor migration, and only for the specific merchant
    // that was actually being watched under the old single-process model —
    // identified by the same env var that model required. Applying this to
    // every merchant indiscriminately would be wrong: Horizon's paging
    // tokens are real, comparable ledger positions (TOIDs), not opaque
    // per-account handles, so handing a brand-new merchant a cursor
    // position that reflects a *different* merchant's progress would
    // silently skip real history it never actually processed.
    if let Ok(legacy_address) = std::env::var("MERCHANT_STELLAR_ADDRESS") {
        match store.find_merchant_by_stellar_address(&legacy_address).await {
            Ok(Some(merchant)) => {
                if let Err(err) = store.bootstrap_merchant_cursor_from_legacy(merchant.id).await {
                    tracing::error!(error = %err, "failed to bootstrap legacy cursor for MERCHANT_STELLAR_ADDRESS");
                }
            }
            Ok(None) => tracing::warn!("MERCHANT_STELLAR_ADDRESS is set but no merchant row matches it — skipping legacy cursor bootstrap"),
            Err(err) => tracing::error!(error = %err, "failed to resolve MERCHANT_STELLAR_ADDRESS for legacy cursor bootstrap"),
        }
    }

    // One watcher per distinct address, not per merchant: merchants sharing
    // an address would otherwise stream the same Horizon feed twice. Keyed by
    // address, with the primary merchant whose cursor key the watcher uses.
    let mut tasks: HashMap<String, (Uuid, tokio::task::JoinHandle<()>)> = HashMap::new();

    loop {
        record_tick();
        // A transient refresh failure (e.g. a pool acquire timeout during a
        // Postgres blip) must not tear down every merchant task: keep the
        // current watchers as-is and retry on the next cycle.
        let active = match store.find_active_merchants().await {
            Ok(active) => active,
            Err(err) => {
                tracing::warn!(error = %err, "failed to refresh active merchant list — keeping existing watchers and retrying");
                tokio::time::sleep(Duration::from_secs(MERCHANT_REFRESH_SECS)).await;
                continue;
            }
        };
        let targets = watch_targets(&active);

        // A suspension takes effect within one refresh cycle, not a
        // redeploy — abort the task outright rather than waiting for it to
        // notice on its own next poll. A watcher whose address lost its
        // primary merchant (suspended) is restarted under the next oldest.
        tasks.retain(|address, (primary, handle)| {
            if targets.get(address) == Some(primary) {
                true
            } else {
                handle.abort();
                tracing::info!(merchant_id = %primary, "address no longer watched under this merchant — stopped watcher");
                false
            }
        });

        for (merchant_address, merchant_id) in &targets {
            if tasks.contains_key(merchant_address) {
                continue;
            }
            let store = store.clone();
            let merchant_address = merchant_address.clone();
            let merchant_id = *merchant_id;
            tracing::info!(merchant_id = %merchant_id, %merchant_address, "starting to watch address");
            let address_key = merchant_address.clone();
            let handle = tokio::spawn(async move {
                watch_merchant_supervised(store, merchant_id, merchant_address, interval_secs).await;
            });
            tasks.insert(address_key, (merchant_id, handle));
        }

        tokio::time::sleep(Duration::from_secs(MERCHANT_REFRESH_SECS)).await;
    }
}

// Distinct addresses to watch, each with its primary merchant: the first
// (oldest, given find_active_merchants' ordering) merchant at that address.
// The primary only names the cursor/skipped-op keys; which merchant a payment
// belongs to is decided per payment, by Store::payment_owner.
fn watch_targets(active: &[(Uuid, String)]) -> HashMap<String, Uuid> {
    let mut targets: HashMap<String, Uuid> = HashMap::new();
    for (merchant_id, address) in active {
        targets.entry(address.clone()).or_insert(*merchant_id);
    }
    targets
}

// Per-merchant supervisor task — never returns under normal operation. Any
// error from a single poll (a Horizon hiccup, a decimal parse failure,
// whatever) is caught, logged, and backed off from here, so one merchant's
// transient trouble never touches any other merchant's task and never
// brings down the whole process — unlike watch()'s bounded, single-
// merchant, let-the-whole-process-crash model, which is fine when a
// process only ever watches one merchant but would be a real availability
// regression if carried into a shared multi-merchant process unchanged.
async fn watch_merchant_supervised(store: Store, merchant_id: Uuid, merchant_address: String, interval_secs: u64) {
    let horizon = HorizonClient::new(&horizon_url());
    let cursor_key = CursorKey::Address { primary: merchant_id, address: merchant_address.clone() };
    // Backing off longer than the normal poll interval on failure — no
    // point hammering a Horizon endpoint that just errored every
    // interval_secs seconds.
    let backoff = Duration::from_secs(interval_secs.max(1) * 5);

    let mut cursor = loop {
        match cursor_key.get(&store).await {
            Ok(c) => break c,
            Err(err) => {
                tracing::warn!(merchant_id = %merchant_id, error = %err, "failed to load cursor — retrying");
                tokio::time::sleep(backoff).await;
            }
        }
    };
    // First-ever start for this merchant: begin just before signup, never at
    // "newest payment now" (that skipped a payment made before this task
    // started; see start_cursor.rs).
    let created_epoch = loop {
        match store.merchant_created_epoch(merchant_id).await {
            Ok(e) => break e,
            Err(err) => {
                tracing::warn!(merchant_id = %merchant_id, error = %err, "failed to load merchant signup time — retrying");
                tokio::time::sleep(backoff).await;
            }
        }
    };
    let mut pending_checks: Vec<tokio::task::JoinHandle<()>> = Vec::new();
    let mut failures = OpFailureTracker::default();
    let mut in_flight: Option<PaymentOp> = None;

    let horizon_ref = &horizon;
    let address: &str = &merchant_address;
    let store_ref = &store;
    let cursor_key_ref = &cursor_key;

    loop {
        record_tick();
        // Resolve 'now' inside the loop, not once before it: a failed resolve
        // must be retried, and payments_since must never see the literal
        // 'now' (Horizon would return only ops after this request, silently
        // skipping anything that lands between polls).
        if let Err(err) = advance_now_cursor(
            &mut cursor,
            move || {
                start_cursor::resolve_start_cursor(created_epoch - start_cursor::SIGNUP_MARGIN_SECS, move |c: Option<String>| async move {
                    horizon_ref.payments_desc_page(address, c.as_deref(), start_cursor::SCAN_PAGE_LIMIT).await
                })
            },
            move |c: String| async move { cursor_key_ref.set(store_ref, &c).await },
        )
        .await
        {
            tracing::warn!(merchant_id = %merchant_id, error = %err, "failed to resolve 'now' cursor — backing off and retrying; no poll until resolved");
            tokio::time::sleep(backoff).await;
            continue;
        }

        match poll_once(&horizon, &store, &merchant_address, &mut cursor, &cursor_key, &mut pending_checks, &mut in_flight).await {
            Ok(_found) => {
                // Liveness signal for the watchdog, for every merchant at this
                // address. Only on success: a merchant whose polls keep failing
                // should look stale.
                if let Err(err) = store.record_heartbeat_for_address(&merchant_address).await {
                    tracing::warn!(merchant_id = %merchant_id, error = %err, "failed to record heartbeat");
                }
                failures.reset();
                // watch-all runs indefinitely, unlike watch()'s bounded
                // run which only ever drains this Vec once at the very
                // end — pruning here every poll keeps it bounded to
                // genuinely in-flight checks instead of accumulating every
                // historical one for the life of the process.
                pending_checks.retain(|h| !h.is_finished());
                tokio::time::sleep(Duration::from_secs(interval_secs)).await;
            }
            Err(err) => {
                // A failure attributable to one specific op is counted against
                // that op; after MAX_CONSECUTIVE_OP_FAILURES it is recorded for
                // review and skipped, so it can't wedge the cursor forever. A
                // failure with no op in flight (e.g. the Horizon page fetch
                // itself) is just backed off, as before.
                if let Some(op) = in_flight.take() {
                    let attempts = failures.record_failure(&op.paging_token);
                    if attempts >= MAX_CONSECUTIVE_OP_FAILURES {
                        let last_error = format!("{err:#}");
                        match store.record_skipped_op(merchant_id, &op, attempts, &last_error).await {
                            Ok(()) => {
                                tracing::error!(
                                    merchant_id = %merchant_id,
                                    paging_token = %op.paging_token,
                                    attempts,
                                    error = %last_error,
                                    "skipping op after repeated failures — recorded in reconciler_skipped_ops for review"
                                );
                                cursor = op.paging_token.clone();
                                if let Err(err) = cursor_key.set(&store, &cursor).await {
                                    tracing::warn!(merchant_id = %merchant_id, error = %err, "failed to persist cursor past skipped op");
                                }
                                failures.reset();
                                continue;
                            }
                            Err(record_err) => {
                                tracing::error!(merchant_id = %merchant_id, error = %record_err, "failed to record skipped op — will retry");
                            }
                        }
                    }
                }
                tracing::warn!(merchant_id = %merchant_id, error = %err, "poll failed — backing off and retrying; other merchants unaffected");
                tokio::time::sleep(backoff).await;
            }
        }
    }
}

// Horizon's per-account feed mixes every asset-moving op. A payment counts
// only if it lands in the merchant's account. Path payments (the payer
// sends a different asset and the destination receives an exact amount)
// report the destination leg in `to`/`amount`/`asset_*`, so they reuse the
// same pipeline as a plain payment. Outgoing ops and non-payment ops
// (create_account, account_merge, ...) are skipped.
fn is_payment_to_merchant(op: &horizon::PaymentOp, merchant_address: &str) -> bool {
    matches!(
        op.op_type.as_str(),
        "payment" | "path_payment_strict_send" | "path_payment_strict_receive"
    ) && op.to.as_deref() == Some(merchant_address)
}

// Consecutive failures on the same op before the supervisor gives up on it.
// Low enough that a permanently bad op can't stall a merchant for long, high
// enough that a few transient Horizon errors on one op don't skip a real payment.
const MAX_CONSECUTIVE_OP_FAILURES: u32 = 5;

// Counts consecutive failures on one paging token. A failure on a different
// token restarts the count, and any successful poll clears it, so only an op
// that keeps failing is ever skipped.
#[derive(Default)]
struct OpFailureTracker {
    paging_token: Option<String>,
    count: u32,
}

impl OpFailureTracker {
    fn record_failure(&mut self, paging_token: &str) -> u32 {
        if self.paging_token.as_deref() == Some(paging_token) {
            self.count += 1;
        } else {
            self.paging_token = Some(paging_token.to_string());
            self.count = 1;
        }
        self.count
    }

    fn reset(&mut self) {
        *self = Self::default();
    }
}

// If `cursor` is still the literal 'now', replace it with the account's
// current head via `resolve` and persist it via `persist`. Errors from
// `resolve` propagate so the caller can back off and retry on the next
// iteration with the cursor still 'now'. A persist failure is only logged:
// the resolved cursor is already correct in memory, and poll_once persists
// the cursor again on every matched payment anyway.
async fn advance_now_cursor<R, RFut, P, PFut>(cursor: &mut String, resolve: R, persist: P) -> Result<()>
where
    R: FnOnce() -> RFut,
    RFut: std::future::Future<Output = Result<String>>,
    P: FnOnce(String) -> PFut,
    PFut: std::future::Future<Output = Result<()>>,
{
    if cursor.as_str() != "now" {
        return Ok(());
    }
    let resolved = resolve().await?;
    tracing::info!(cursor = %resolved, "resolved initial cursor");
    *cursor = resolved.clone();
    if let Err(err) = persist(resolved).await {
        tracing::warn!(error = %err, "failed to persist initial cursor — will retry via next matched payment");
    }
    Ok(())
}

// One polling pass for one merchant: fetch whatever's new since `cursor`,
// process each payment op, advance and persist `cursor` via `cursor_key` as
// each op is handled. Extracted so watch() (bounded, single merchant) and
// watch_merchant_supervised() (unbounded, one of many concurrent merchants)
// share the exact same per-payment logic rather than maintaining two
// copies of it.
//
// `in_flight` is set to the op being processed, so when a per-op failure
// returns Err the caller knows which op to count it against. It is cleared
// at the start of every poll, so a failure before any op (the page fetch)
// leaves it None.
async fn poll_once(
    horizon: &HorizonClient,
    store: &Store,
    merchant_address: &str,
    cursor: &mut String,
    cursor_key: &CursorKey,
    pending_checks: &mut Vec<tokio::task::JoinHandle<()>>,
    in_flight: &mut Option<PaymentOp>,
) -> Result<bool> {
    *in_flight = None;
    let ops = horizon.payments_since(merchant_address, cursor, 50).await?;
    let mut found_any = false;

    // Fetched at most once per poll per currency, lazily, only if this
    // batch actually contains a payment in that currency — most batches
    // won't, and the rate doesn't meaningfully change within one poll
    // interval anyway.
    let mut xlm_usdc_rate: Option<rust_decimal::Decimal> = None;
    let mut eurc_usdc_rate: Option<rust_decimal::Decimal> = None;

    for op in &ops {
        *in_flight = Some(op.clone());
        if !is_payment_to_merchant(op, merchant_address) {
            *cursor = op.paging_token.clone();
            // Persisted here too, not only after a matched payment: a batch
            // of nothing but skipped ops would otherwise never advance the
            // stored cursor, so the same ops are re-fetched after a restart.
            cursor_key.set(store, cursor).await?;
            continue;
        }

        // /accounts/{merchant}/payments also returns payments the merchant
        // *sends* (e.g. a cash-out with an anchor-supplied id memo). Those
        // must never be recorded as incoming payments.
        if !is_incoming(op, merchant_address) {
            tracing::debug!(paging_token = %op.paging_token, "skipping outgoing payment");
            *cursor = op.paging_token.clone();
            continue;
        }

        // Primary path: the session id travels as a MEMO_ID now (see
        // horizon.rs) — this is what Freighter-signed checkout payments
        // carry. Fallback: decode a muxed destination address, which is
        // how the non-wallet harness script (pay.js) still pays, since
        // that path never went through Freighter's buggy confirm UI.
        let memo_id = op.transaction.as_ref().and_then(|t| {
            if t.memo_type.as_deref() == Some("id") {
                t.memo.as_deref()?.parse::<u64>().ok()
            } else {
                None
            }
        });
        let muxed_id = memo_id.or_else(|| {
            muxed::payment_muxed_id(
                op.to_muxed_id.as_deref(),
                op.to_muxed.as_deref(),
                op.to.as_deref().unwrap_or(""),
            )
        });

        // Money that arrived without a usable session id is still recorded:
        // muxed_id stays NULL, the link lookup finds nothing, and the verdict
        // below holds it as 'no_session' so the merchant and an admin can see it.
        let muxed_id: Option<i64> = match muxed_id {
            None => {
                tracing::warn!(paging_token = %op.paging_token, "payment carries no session memo or muxed destination — recording as held (no_session)");
                None
            }
            Some(id) => match i64::try_from(id) {
                Ok(id) => Some(id),
                Err(_) => {
                    tracing::warn!(paging_token = %op.paging_token, muxed_id = id, "muxed id exceeds the signed BIGINT range — recording as held (no_session)");
                    None
                }
            },
        };

        // The payment's owner comes from its session, not from this watcher:
        // several merchants can share one address (see Store::payment_owner).
        let owner = store
            .payment_owner(merchant_address, muxed_id)
            .await?
            .context("no merchant row for this stellar address")?;
        let merchant = &owner.merchant;
        if muxed_id.is_some() && !owner.session_matched {
            tracing::warn!(paging_token = %op.paging_token, merchant_id = %merchant.id, "no checkout session reserved this muxed id at this address — recording as held (no_session)");
        }

        let (asset_code, asset_issuer): (String, Option<String>) = match op.asset_type.as_deref() {
            Some("native") => ("XLM".to_string(), None),
            _ => (
                op.asset_code.clone().unwrap_or_default(),
                op.asset_issuer.clone(),
            ),
        };
        let payer = op.from.clone().unwrap_or_default();
        let raw_amount = op.amount.as_deref().unwrap_or("0");
        let muxed_address = op.to_muxed.clone().unwrap_or_else(|| op.to.clone().unwrap_or_default());

        // amount_usdc/fee_usdc/net_usdc are meant to be USD-equivalent
        // regardless of what asset was actually sent — asset_code/
        // asset_issuer already preserve the real audit trail of what
        // was paid, so converting here doesn't lose that information.
        let applied_rate: Option<rust_decimal::Decimal> = if asset_code == "XLM" {
            Some(match xlm_usdc_rate {
                Some(r) => r,
                None => {
                    let r = horizon.xlm_usdc_rate(&usdc_issuer()).await?;
                    xlm_usdc_rate = Some(r);
                    r
                }
            })
        } else if asset_code == "EURC" {
            Some(match eurc_usdc_rate {
                Some(r) => r,
                None => {
                    let r = horizon.eurc_usdc_rate(&eurc_issuer(), &usdc_issuer()).await?;
                    eurc_usdc_rate = Some(r);
                    r
                }
            })
        } else {
            None
        };
        let usd_amount: String = match applied_rate {
            Some(rate) => {
                let raw: rust_decimal::Decimal = raw_amount.parse().context("horizon returned a non-decimal XLM amount")?;
                (raw * rate).to_string()
            }
            None => raw_amount.to_string(),
        };

        // Additive fee collection means the merchant's own leg above
        // (usd_amount) is untouched — it's exactly what the merchant
        // received, same as before this feature existed. The fee itself
        // is a *separate* payment operation, in the same transaction, to
        // PLATFORM_FEE_ADDRESS — invisible to payments_since's per-account
        // feed since it never touches the merchant's address at all. Only
        // look for it when a fee is actually expected, to avoid a Horizon
        // round trip on every single payment.
        let expected_fee_bps = store.effective_fee_bps(merchant).await?;
        // The fee leg's raw amount (payment asset units) and paging token, if
        // one exists. Its amount is compared against the expected fee below:
        // a leg's presence alone proves nothing.
        let (observed_fee_raw, fee_paging_token): (Option<rust_decimal::Decimal>, Option<String>) = if expected_fee_bps > 0 {
            match platform_fee_address() {
                Some(fee_address) => {
                    let sibling_ops = horizon.operations_for_transaction(&op.transaction_hash).await?;
                    let fee_op = sibling_ops.iter().find(|o| {
                        if o.op_type != "payment" || o.to.as_deref() != Some(fee_address.as_str()) {
                            return false;
                        }
                        let (sibling_code, sibling_issuer): (&str, Option<&str>) = match o.asset_type.as_deref() {
                            Some("native") => ("XLM", None),
                            _ => (o.asset_code.as_deref().unwrap_or(""), o.asset_issuer.as_deref()),
                        };
                        sibling_code == asset_code && sibling_issuer == asset_issuer.as_deref()
                    });
                    match fee_op {
                        Some(fee_op) => {
                            let raw_fee: rust_decimal::Decimal = fee_op
                                .amount
                                .as_deref()
                                .unwrap_or("0")
                                .parse()
                                .context("horizon returned a non-decimal fee amount")?;
                            (Some(raw_fee), Some(fee_op.paging_token.clone()))
                        }
                        None => {
                            tracing::warn!(
                                tx_hash = %op.transaction_hash,
                                merchant_id = %merchant.id,
                                expected_fee_bps,
                                "expected a platform fee leg but found none in this transaction"
                            );
                            (None, None)
                        }
                    }
                }
                None => (None, None),
            }
        } else {
            (None, None)
        };

        // Checked against the session's link before anything is written, so a
        // payment that doesn't match what was asked for lands as 'held' with
        // a reason. A fee that was expected but absent is flagged, not held:
        // the merchant was paid in full.
        let raw_paid: rust_decimal::Decimal = raw_amount.parse().context("horizon returned a non-decimal payment amount")?;
        // The merchant's leg, exactly, in the payment's own asset: what
        // GET /payments/mine shows as net_amount. Parsed to whole stroops so
        // a malformed or sub-stroop amount fails loudly instead of rounding.
        // Display-only exact value; never blocks recording (NULL falls back in the API).
        let net_amount_raw = money::exact_asset_amount_or_none(raw_amount);
        let link = match muxed_id {
            Some(id) => store.link_expectation(merchant.id, id).await?,
            None => None,
        };
        let verdict_issuer = asset_issuer.as_deref();
        let verdict = verdict::assess(link.as_ref(), raw_paid, &asset_code, verdict_issuer);

        // Fee status (docs/design/qr-fee-collection.md, Option B). A fee leg of
        // at least the expected fee means collected. A short leg or no leg
        // means the merchant owes the difference, in the payment's own asset,
        // rounded down to a stroop so it never asks for more than is owed.
        // A short leg counts as a partial payment: only the shortfall is owed.
        // A deployment without a fee account collects no fee, so nothing is owed.
        let to_usd = |raw: rust_decimal::Decimal| match applied_rate {
            Some(rate) => raw * rate,
            None => raw,
        };
        let (fee_status, fee_owed_raw, fee_usdc): (&str, Option<rust_decimal::Decimal>, rust_decimal::Decimal) =
            if expected_fee_bps == 0 || platform_fee_address().is_none() {
                ("none", None, rust_decimal::Decimal::ZERO)
            } else {
                let expected = money::owed_fee(raw_paid, expected_fee_bps, money::configured_floor()?);
                match money::fee_outcome(expected, observed_fee_raw) {
                    money::FeeOutcome::Collected => ("collected", None, to_usd(observed_fee_raw.unwrap_or(expected))),
                    money::FeeOutcome::Owed(owed) => {
                        if let Some(observed) = observed_fee_raw {
                            tracing::warn!(
                                tx_hash = %op.transaction_hash,
                                merchant_id = %merchant.id,
                                expected = %expected,
                                observed = %observed,
                                owed = %owed,
                                "platform fee leg is short of the expected fee; recording the shortfall as owed"
                            );
                        } else {
                            tracing::info!(merchant_id = %merchant.id, owed = %owed, asset = %asset_code, "fee owed by merchant (no fee leg on-chain)");
                        }
                        ("owed", Some(owed), to_usd(expected))
                    }
                }
            };
        if verdict.status == "held" {
            tracing::warn!(
                muxed_id = ?muxed_id,
                tx_hash = %op.transaction_hash,
                reason = ?verdict.flag_reason,
                "payment held for review: does not match its session's link"
            );
        }

        let recorded = store
            .record_payment_if_new(
                merchant,
                muxed_id,
                &muxed_address,
                &payer,
                &asset_code,
                asset_issuer.as_deref(),
                &usd_amount,
                net_amount_raw,
                fee_usdc,
                fee_paging_token.as_deref(),
                applied_rate,
                &op.paging_token,
                &op.transaction_hash,
                &verdict,
                fee_status,
                fee_owed_raw,
                &asset_code,
                asset_issuer.as_deref(),
            )
            .await?;

        if let Some(recorded) = recorded {
            tracing::info!(
                muxed_id = ?muxed_id,
                merchant_id = %merchant.id,
                payer = %payer,
                raw_amount = %raw_amount,
                usd_amount = %usd_amount,
                asset = %asset_code,
                tx_hash = %op.transaction_hash,
                locally_blocked = recorded.locally_blocked,
                "MATCHED: payment recorded in Postgres with real fee math"
            );
            found_any = true;

            if recorded.duplicate_session {
                tracing::warn!(
                    payment_id = %recorded.id,
                    merchant_id = %merchant.id,
                    muxed_id = ?muxed_id,
                    tx_hash = %op.transaction_hash,
                    "second payment to an already-paid session — recorded as held (duplicate_session) for review"
                );
            }

            // Auto-deactivate the link if it is single-use (reusable=false)
            // or has now hit its max_uses cap. Only fires when the payment
            // landed as 'paid' (not held) and is not a duplicate session —
            // a held or duplicate payment should never count against a link's
            // usage budget. Done synchronously, before the compliance spawn,
            // because deactivation is cheap (one indexed UPDATE) and must
            // happen before the cursor advances — another checkout request
            // arriving in the window between this payment and the next poll
            // must see the link as inactive, not accept a new checkout.
            if !recorded.duplicate_session && verdict.status == "paid" {
                if let Err(err) = store.maybe_deactivate_link(recorded.link_id).await {
                    tracing::warn!(
                        merchant_id = %merchant.id,
                        link_id = ?recorded.link_id,
                        error = %err,
                        "failed to check/deactivate link after payment — link may remain active past its cap"
                    );
                }
            }

            // Already flagged and held via the cheap local check above —
            // no need for the slower on-chain check too.
            if !recorded.locally_blocked {
                let store = store.clone();
                let payer = payer.clone();
                let payment_id = recorded.id;
                pending_checks.push(tokio::spawn(async move {
                    if !compliance::is_allowed_on_chain(&payer).await {
                        match store.mark_held(payment_id).await {
                            Ok(()) => tracing::warn!(
                                payment_id = %payment_id,
                                payer = %payer,
                                "payment flagged by on-chain compliance check after the fact — marked held for review"
                            ),
                            Err(err) => tracing::warn!(
                                payment_id = %payment_id,
                                error = %err,
                                "failed to mark a compliance-flagged payment held"
                            ),
                        }
                    }
                }));
            }
        } else {
            tracing::debug!(paging_token = %op.paging_token, "already seen — dedup no-op, as expected on replay");
        }

        // Advance only after the record is durably committed above — never
        // before. A crash between insert and this line just reprocesses
        // the same op next run, which record_payment_if_new makes a safe
        // no-op.
        *cursor = op.paging_token.clone();
        cursor_key.set(store, cursor).await?;
    }

    *in_flight = None;
    Ok(found_any)
}

// A clean exit from watch() waits for any in-flight background compliance
// checks rather than dropping them — see the comment where pending_checks
// is declared. A failed/panicked task is logged, not propagated: losing one
// compliance re-check must never crash the reconciler. Only used by
// watch()'s bounded run; watch_merchant_supervised() prunes pending_checks
// continuously instead, since it never reaches a normal exit point to drain
// from.
async fn await_pending_checks(pending_checks: Vec<tokio::task::JoinHandle<()>>) {
    for handle in pending_checks {
        if let Err(err) = handle.await {
            tracing::warn!(error = %err, "a background compliance check task panicked");
        }
    }
}

// A payment op is incoming only if its destination is the watched merchant.
// Horizon's `to` is always the base account (muxed form is in `to_muxed`),
// so comparing it to the merchant's G-address is sufficient.
fn is_incoming(op: &horizon::PaymentOp, merchant_address: &str) -> bool {
    op.to.as_deref() == Some(merchant_address)
}

#[cfg(test)]
mod incoming_direction_tests {
    use super::{horizon::PaymentOp, is_incoming};

    const MERCHANT: &str = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ";
    const OTHER: &str = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

    fn payment(from: &str, to: &str) -> PaymentOp {
        let body = format!(
            r#"{{"id":"1","paging_token":"1","type":"payment","transaction_hash":"deadbeef","from":"{from}","to":"{to}","amount":"1.0000000","asset_type":"native"}}"#
        );
        serde_json::from_str(&body).unwrap()
    }

    #[test]
    fn payment_to_merchant_is_incoming() {
        assert!(is_incoming(&payment(OTHER, MERCHANT), MERCHANT));
    }

    #[test]
    fn payment_from_merchant_to_other_is_outgoing() {
        assert!(!is_incoming(&payment(MERCHANT, OTHER), MERCHANT));
    }

    #[test]
    fn self_payment_counts_as_incoming() {
        // Funds land on the merchant's own account, so it is recorded as
        // incoming, same as any other payment whose destination is the merchant.
        assert!(is_incoming(&payment(MERCHANT, MERCHANT), MERCHANT));
    }
}

#[cfg(test)]
mod op_failure_tests {
    use super::{OpFailureTracker, MAX_CONSECUTIVE_OP_FAILURES};

    #[test]
    fn repeated_failures_on_one_op_count_up_to_the_threshold() {
        let mut tracker = OpFailureTracker::default();
        for expected in 1..=MAX_CONSECUTIVE_OP_FAILURES {
            assert_eq!(tracker.record_failure("op-a"), expected);
        }
    }

    #[test]
    fn a_failure_on_a_different_op_does_not_share_the_counter() {
        let mut tracker = OpFailureTracker::default();
        tracker.record_failure("op-a");
        tracker.record_failure("op-a");
        assert_eq!(tracker.record_failure("op-b"), 1);
        assert_eq!(tracker.record_failure("op-a"), 1);
    }

    #[test]
    fn a_successful_poll_clears_the_count_so_transient_failures_skip_nothing() {
        let mut tracker = OpFailureTracker::default();
        for _ in 0..MAX_CONSECUTIVE_OP_FAILURES - 1 {
            tracker.record_failure("op-a");
        }
        tracker.reset();
        assert_eq!(tracker.record_failure("op-a"), 1);
    }
}

#[cfg(test)]
mod now_cursor_tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    // Reproduces issue #518: Horizon fails once during the initial 'now'
    // resolve. The cursor must not stay 'now' — the next attempt has to
    // resolve it and persist the numeric head.
    #[tokio::test]
    async fn transient_resolve_failure_then_success_persists_a_numeric_cursor() {
        let mut cursor = "now".to_string();
        let attempts = Cell::new(0u32);
        let persisted = RefCell::new(Vec::<String>::new());

        let resolve = || async {
            attempts.set(attempts.get() + 1);
            if attempts.get() == 1 {
                bail!("horizon unreachable");
            }
            Ok("123456".to_string())
        };
        let persist = |c: String| async {
            persisted.borrow_mut().push(c);
            Ok(())
        };

        // First loop iteration: resolve fails, caller backs off and retries.
        assert!(advance_now_cursor(&mut cursor, resolve, persist).await.is_err());
        assert_eq!(cursor, "now", "a failed resolve must leave the cursor as 'now' so it is retried");
        assert!(persisted.borrow().is_empty());

        // Next iteration: resolve succeeds.
        let resolve = || async {
            attempts.set(attempts.get() + 1);
            Ok("123456".to_string())
        };
        let persist = |c: String| async {
            persisted.borrow_mut().push(c);
            Ok(())
        };
        advance_now_cursor(&mut cursor, resolve, persist).await.unwrap();

        assert_eq!(cursor, "123456");
        assert_eq!(*persisted.borrow(), vec!["123456".to_string()]);
        assert_eq!(attempts.get(), 2);
    }

    // Once the cursor is numeric, resolve must never run again.
    #[tokio::test]
    async fn numeric_cursor_is_left_alone_without_resolving() {
        let mut cursor = "42".to_string();
        let resolve = || async { panic!("resolve must not be called for a numeric cursor") };
        let persist = |_c: String| async { panic!("persist must not be called for a numeric cursor") };
        advance_now_cursor(&mut cursor, resolve, persist).await.unwrap();
        assert_eq!(cursor, "42");
    }
}

#[cfg(test)]
mod refresh_cadence_tests {
    use super::{watch_targets, LIVENESS_STALE_SECS, MERCHANT_REFRESH_SECS};
    use uuid::Uuid;

    // Merchants sharing an address get one watcher, under the first (oldest)
    // merchant listed; distinct addresses each get their own.
    #[test]
    fn one_watcher_per_address_under_the_oldest_merchant() {
        let (a, b, c) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let active = vec![(a, "GSHARED".to_string()), (b, "GOTHER".to_string()), (c, "GSHARED".to_string())];
        let targets = watch_targets(&active);
        assert_eq!(targets.len(), 2);
        assert_eq!(targets.get("GSHARED"), Some(&a));
        assert_eq!(targets.get("GOTHER"), Some(&b));
    }

    #[test]
    fn new_merchants_are_picked_up_fast_enough_for_konfirm_60() {
        assert!(MERCHANT_REFRESH_SECS <= 10, "new-merchant pickup delay eats into the 60s Konfirm budget");
        assert!(MERCHANT_REFRESH_SECS >= 1);
    }

    #[test]
    fn refresh_never_trips_the_liveness_watchdog() {
        assert!(LIVENESS_STALE_SECS >= MERCHANT_REFRESH_SECS * 10);
    }
}

#[cfg(test)]
mod shared_config_tests {
    use super::{EURC_TESTNET_ISSUER, USDC_TESTNET_ISSUER};

    // Fails the build if the reconciler's issuers and the backend's shared
    // config ever disagree, instead of relying on a comment being read.
    #[test]
    fn issuers_match_the_shared_config() {
        let shared: serde_json::Value =
            serde_json::from_str(include_str!("../../src/common/stellar-assets.json")).unwrap();
        assert_eq!(shared["testnet"]["USDC"], USDC_TESTNET_ISSUER);
        assert_eq!(shared["testnet"]["EURC"], EURC_TESTNET_ISSUER);
    }
}

#[cfg(test)]
mod network_guard_tests {
    use super::{assert_network_ready_with, MAINNET_REQUIRED_VARS};
    use std::collections::HashMap;

    const VALID_ACCOUNT: &str = "GAEMG5TVLEIQYCY3XB4EJT742DIE3FQO53RSESSYJQUZIWZOJQIZATJS";
    const VALID_CONTRACT: &str = "CDDVLE2DZQAYFY3Z2Z74TUNNPC4ROUACSBXOB2P64IT75EZFAQXSRSXY";

    fn complete_mainnet_env() -> HashMap<String, String> {
        HashMap::from([
            ("STELLAR_NETWORK".to_string(), "mainnet".to_string()),
            ("HORIZON_URL".to_string(), "https://horizon.stellar.org".to_string()),
            ("SOROBAN_RPC_URL".to_string(), "https://mainnet.sorobanrpc.com".to_string()),
            ("USDC_ISSUER".to_string(), VALID_ACCOUNT.to_string()),
            ("EURC_ISSUER".to_string(), VALID_ACCOUNT.to_string()),
            ("COMPLIANCE_CONTRACT_ID".to_string(), VALID_CONTRACT.to_string()),
            ("DEPLOYER_ADDRESS".to_string(), VALID_ACCOUNT.to_string()),
        ])
    }

    #[test]
    fn testnet_and_unset_allow_missing_vars() {
        assert!(assert_network_ready_with(&HashMap::new()).is_ok());

        let testnet_env = HashMap::from([
            ("STELLAR_NETWORK".to_string(), "testnet".to_string()),
        ]);
        assert!(assert_network_ready_with(&testnet_env).is_ok());
    }

    #[test]
    fn mainnet_with_all_required_vars_passes() {
        let env = complete_mainnet_env();
        assert!(assert_network_ready_with(&env).is_ok());
    }

    #[test]
    fn mainnet_fails_when_any_required_var_is_missing_or_empty() {
        for var in MAINNET_REQUIRED_VARS {
            let mut missing_env = complete_mainnet_env();
            missing_env.remove(*var);
            let err = assert_network_ready_with(&missing_env)
                .expect_err(&format!("expected error when {var} is missing"));
            assert!(
                err.to_string().contains(var),
                "error {err:?} should name missing variable {var}"
            );

            let mut empty_env = complete_mainnet_env();
            empty_env.insert((*var).to_string(), "   ".to_string());
            let err = assert_network_ready_with(&empty_env)
                .expect_err(&format!("expected error when {var} is empty"));
            assert!(
                err.to_string().contains(var),
                "error {err:?} should name empty variable {var}"
            );
        }
    }

    #[test]
    fn mainnet_fails_when_any_strkey_is_malformed_or_wrong_kind() {
        for (var, bad_val) in [
            ("USDC_ISSUER", "not-a-strkey"),
            ("USDC_ISSUER", VALID_CONTRACT),
            ("EURC_ISSUER", "not-a-strkey"),
            ("DEPLOYER_ADDRESS", VALID_CONTRACT),
            ("COMPLIANCE_CONTRACT_ID", "not-a-strkey"),
            ("COMPLIANCE_CONTRACT_ID", VALID_ACCOUNT),
        ] {
            let mut env = complete_mainnet_env();
            env.insert(var.to_string(), bad_val.to_string());
            let err = assert_network_ready_with(&env)
                .expect_err(&format!("expected error for malformed {var}={bad_val}"));
            assert!(
                err.to_string().contains(var),
                "error {err:?} should name invalid variable {var}"
            );
        }
    }
}
