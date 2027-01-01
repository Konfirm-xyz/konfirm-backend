use anyhow::{bail, Context, Result};
use crate::horizon::PaymentOp;
use rust_decimal::Decimal;
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use std::str::FromStr;
use std::time::Duration;
use uuid::Uuid;

// Real Postgres, against the real migrations in db/migrations/. This
// replaces the SQLite placeholder used earlier in the build — same
// UNIQUE(paging_token) dedup guarantee, same "advance the cursor only after
// the commit" discipline, now against the actual schema.

const DB_ACQUIRE_TIMEOUT_SECS: u64 = 10;
const DB_MAX_CONNECTIONS_DEFAULT: u32 = 5;
const DB_MAX_CONNECTIONS_ENV: &str = "RECONCILER_DB_MAX_CONNECTIONS";
// A static literal: sqlx only accepts &'static str as query text.
const DB_STATEMENT_TIMEOUT_SQL: &str = "SET statement_timeout = '30s'";

/// Pure parsing of `RECONCILER_DB_MAX_CONNECTIONS`: unset means the default,
/// anything else must be a positive integer. Kept free of env access so it's
/// unit-testable.
fn parse_max_connections(raw: Option<&str>) -> Result<u32> {
    let Some(raw) = raw else {
        return Ok(DB_MAX_CONNECTIONS_DEFAULT);
    };
    let n: u32 = raw
        .trim()
        .parse()
        .with_context(|| format!("{DB_MAX_CONNECTIONS_ENV} must be a positive integer, got {raw:?}"))?;
    anyhow::ensure!(n > 0, "{DB_MAX_CONNECTIONS_ENV} must be at least 1, got 0");
    Ok(n)
}

#[derive(Clone)]
pub struct Store {
    pool: PgPool,
}

#[derive(Debug, Clone)]
pub struct Merchant {
    pub id: Uuid,
    pub fee_bps: i32,
}

pub enum SeedOutcome {
    Created(Merchant),
    /// An existing merchant's address was overwritten (`--force`). `previous_address`
    /// is `None` if the row had no address before.
    Overwritten { merchant: Merchant, previous_address: Option<String> },
}

impl SeedOutcome {
    pub fn merchant(&self) -> &Merchant {
        match self {
            SeedOutcome::Created(merchant) | SeedOutcome::Overwritten { merchant, .. } => merchant,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RecordedPayment {
    pub id: Uuid,
    pub locally_blocked: bool,
    /// True when this muxed id already had a payment recorded, so this one
    /// was stored 'held' with flag_reason 'duplicate_session' instead of
    /// failing the insert. See `record_payment_if_new`.
    pub duplicate_session: bool,
    /// The link this payment was matched against (via link_sessions). NULL when
    /// the payment had no session reservation — used by the caller to run
    /// lifecycle controls (reusable / max_uses deactivation) after the insert.
    pub link_id: Option<Uuid>,
}

/// Which merchant a payment belongs to, decided by the payment itself and
/// never by which watcher happened to see it. See `Store::payment_owner`.
#[derive(Debug, Clone)]
pub struct PaymentOwner {
    pub merchant: Merchant,
    /// True when a checkout session (link_sessions row) reserved this
    /// payment's muxed id under a merchant paid at this address.
    pub session_matched: bool,
}

/// The partial unique index allowing one primary payment per session
/// (db/migrations/026_payments_duplicate_session.up.sql). Matched by name,
/// so a 23505 on any *other* constraint still surfaces as an error.
const SESSION_PAYMENT_CONSTRAINT: &str = "payments_muxed_id_idx";
const DUPLICATE_SESSION_FLAG: &str = "duplicate_session";

fn violates_constraint(err: &sqlx::Error, constraint: &str) -> bool {
    err.as_database_error()
        .is_some_and(|db| db.is_unique_violation() && db.constraint() == Some(constraint))
}

/// Pure decision logic for the referral-trial discount, deliberately
/// separated from the SQL that fetches its inputs (see
/// `Store::effective_fee_bps`) so it's unit-testable without a database or
/// any date/time handling in Rust — `promo_time_valid` is a plain bool
/// already resolved by Postgres's own `NOW()`, not a timestamp this
/// function has to parse or compare itself.
fn resolve_effective_fee_bps(
    base_fee_bps: i32,
    promo_fee_bps: Option<i32>,
    promo_time_valid: bool,
    promo_volume_cap_usdc: Option<Decimal>,
    volume_so_far_usdc: Decimal,
) -> i32 {
    match promo_fee_bps {
        Some(promo) if promo_time_valid && promo_volume_cap_usdc.map_or(true, |cap| volume_so_far_usdc < cap) => promo,
        _ => base_fee_bps,
    }
}

impl Store {
    /// Columns this binary writes that arrive via backend migrations. Refuse to
    /// poll until they exist, so a reconciler deployed ahead of its migration
    /// (or left running after a rollback) fails loudly at startup instead of
    /// failing every payment insert.
    pub async fn assert_schema_ready(&self) -> Result<()> {
        let present: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM information_schema.columns
                             WHERE table_schema = current_schema()
                               AND table_name = 'payments' AND column_name = 'net_amount_raw')",
        )
        .fetch_one(&self.pool)
        .await?;
        if !present {
            return Err(anyhow::anyhow!(
                "payments.net_amount_raw is missing: run the backend migrations (063) before starting the reconciler"
            ));
        }
        let verified_col: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM information_schema.columns
                             WHERE table_schema = current_schema()
                               AND table_name = 'merchants' AND column_name = 'address_verified_at')",
        )
        .fetch_one(&self.pool)
        .await?;
        if !verified_col {
            return Err(anyhow::anyhow!(
                "merchants.address_verified_at is missing: run the backend migrations (065) before starting the reconciler"
            ));
        }
        Ok(())
    }

    pub async fn connect(database_url: &str) -> Result<Self> {
        // Without these, a Postgres-side stall (lock contention, a half-open
        // TCP connection) blocks a store.* .await forever inside a
        // merchant's polling loop. Bounded, it surfaces as an Err the
        // supervisor already logs and backs off from.
        let max_connections = parse_max_connections(std::env::var(DB_MAX_CONNECTIONS_ENV).ok().as_deref())?;
        let pool = PgPoolOptions::new()
            .max_connections(max_connections)
            .acquire_timeout(Duration::from_secs(DB_ACQUIRE_TIMEOUT_SECS))
            .after_connect(|conn, _meta| {
                Box::pin(async move {
                    sqlx::query(DB_STATEMENT_TIMEOUT_SQL)
                        .execute(&mut *conn)
                        .await?;
                    Ok(())
                })
            })
            .connect(database_url)
            .await
            .context("failed to connect to Postgres")?;
        tracing::info!(max_connections, "reconciler Postgres pool ready");
        Ok(Self { pool })
    }

    /// Creates the merchant row for `email`. If one already exists, this errors
    /// unless `force` is set, in which case its payout address is overwritten and
    /// the previous address is returned so the caller can log the change.
    pub async fn seed_merchant(
        &self,
        stellar_base_address: &str,
        email: &str,
        name: &str,
        force: bool,
    ) -> Result<SeedOutcome> {
        let created = sqlx::query_as::<_, (Uuid, i32)>(
            "INSERT INTO merchants (email, password_hash, name, stellar_base_address)
             VALUES ($1, 'demo-harness-no-login', $2, $3)
             ON CONFLICT (email) DO NOTHING
             RETURNING id, fee_bps",
        )
        .bind(email)
        .bind(name)
        .bind(stellar_base_address)
        .fetch_optional(&self.pool)
        .await?;
        if let Some((id, fee_bps)) = created {
            return Ok(SeedOutcome::Created(Merchant { id, fee_bps }));
        }
        if !force {
            bail!("merchant with this email already exists");
        }
        // The previous address is read in the same statement as the update, so
        // the value reported back is exactly the one this overwrote.
        let (id, fee_bps, previous) = sqlx::query_as::<_, (Uuid, i32, Option<String>)>(
            "WITH previous AS (
               SELECT id, stellar_base_address FROM merchants WHERE email = $1 FOR UPDATE
             )
             UPDATE merchants m SET stellar_base_address = $2
             FROM previous p
             WHERE m.id = p.id
             RETURNING m.id, m.fee_bps, p.stellar_base_address",
        )
        .bind(email)
        .bind(stellar_base_address)
        .fetch_one(&self.pool)
        .await?;
        Ok(SeedOutcome::Overwritten { merchant: Merchant { id, fee_bps }, previous_address: previous })
    }

    /// Merchant signup time, Unix seconds (compared with Horizon's created_at
    /// to pick a first cursor that can't skip a post-signup payment).
    pub async fn merchant_created_epoch(&self, merchant_id: Uuid) -> Result<i64> {
        let (epoch,): (i64,) = sqlx::query_as("SELECT EXTRACT(EPOCH FROM created_at)::bigint FROM merchants WHERE id = $1")
            .bind(merchant_id)
            .fetch_one(&self.pool)
            .await?;
        Ok(epoch)
    }

    pub async fn find_merchant_by_stellar_address(&self, address: &str) -> Result<Option<Merchant>> {
        let row = sqlx::query_as::<_, (Uuid, i32)>(
            "SELECT id, fee_bps FROM merchants WHERE stellar_base_address = $1
             ORDER BY created_at ASC, id ASC LIMIT 1",
        )
        .bind(address)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(id, fee_bps)| Merchant { id, fee_bps }))
    }

    /// Attributes a payment to a merchant from the payment itself.
    ///
    /// Several merchant rows can carry the same `stellar_base_address` (the
    /// address is not unique, and nothing proves ownership at signup yet), so
    /// the merchant whose watcher saw the payment says nothing about whose it
    /// is. Instead:
    ///
    /// 1. With a session id (memo id or muxed destination), the checkout
    ///    session that reserved that id under a merchant paid at this address
    ///    owns the payment. The backend refuses to reserve an id already
    ///    reserved at the same address, so there is normally one match; for
    ///    rows that predate that check, the earliest reservation wins (a
    ///    reservation always precedes its payment, so a later one cannot be
    ///    the payer's).
    /// 2. With no session id, or one no session reserved, the payment is
    ///    held under the address's oldest registered merchant, preferring
    ///    non-suspended ones. Oldest, not newest, so registering the same
    ///    address later can never redirect an existing merchant's records.
    ///
    /// `None` only when no merchant row has this address at all.
    pub async fn payment_owner(&self, address: &str, muxed_id: Option<i64>) -> Result<Option<PaymentOwner>> {
        if let Some(id) = muxed_id {
            let sessions: Vec<(Uuid, i32)> = sqlx::query_as(
                "SELECT m.id, m.fee_bps
                 FROM link_sessions ls
                 JOIN merchants m ON m.id = ls.merchant_id
                 WHERE m.stellar_base_address = $1 AND ls.muxed_id = $2
                 ORDER BY ls.created_at ASC, ls.id ASC
                 LIMIT 2",
            )
            .bind(address)
            .bind(id)
            .fetch_all(&self.pool)
            .await?;
            if sessions.len() > 1 {
                tracing::warn!(muxed_id = id, "muxed id reserved by more than one merchant at this address; attributing to the earliest reservation");
            }
            if let Some(&(merchant_id, fee_bps)) = sessions.first() {
                return Ok(Some(PaymentOwner { merchant: Merchant { id: merchant_id, fee_bps }, session_matched: true }));
            }
        }
        // No session matched: the merchant that proved control of the address
        // (at most one, migration 065) first, then the oldest non-suspended,
        // then the oldest.
        let fallback: Option<(Uuid, i32)> = sqlx::query_as(
            "SELECT id, fee_bps FROM merchants
             WHERE stellar_base_address = $1
             ORDER BY (address_verified_at IS NULL) ASC, (status = 'suspended') ASC, created_at ASC, id ASC
             LIMIT 1",
        )
        .bind(address)
        .fetch_optional(&self.pool)
        .await?;
        Ok(fallback.map(|(id, fee_bps)| PaymentOwner { merchant: Merchant { id, fee_bps }, session_matched: false }))
    }

    // The SEP-7/QR checkout path has no payer address to screen before the
    // fact — this is the local half of the after-the-fact check that closes
    // that gap, mirroring payments.service.ts's isPayerAllowed query exactly.
    pub async fn is_locally_blocked(&self, address: &str) -> Result<bool> {
        let row: Option<(i32,)> = sqlx::query_as("SELECT 1 FROM blocked_addresses WHERE stellar_address = $1")
            .bind(address)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.is_some())
    }

    /// Called synchronously after a payment is confirmed as 'paid' — deactivates
    /// the link if:
    ///   - reusable = false (single-use link, must stop after first payment), OR
    ///   - max_uses IS NOT NULL AND
    ///     COUNT of paid payments for this link >= max_uses (cap reached).
    ///
    /// A link_id of NULL means the payment had no session and is not tied to any
    /// link, so this is a no-op. A link that was already inactive is also a
    /// no-op — the WHERE clause's `active = true` guard prevents duplicate UPDATEs
    /// and makes the call safe to retry.
    ///
    /// The use_count is recounted from the payments table (COUNT WHERE status='paid')
    /// rather than being passed in, so this is always accurate against the real
    /// committed state — no risk of an off-by-one from a cached value.
    pub async fn maybe_deactivate_link(&self, link_id: Option<Uuid>) -> Result<()> {
        let Some(link_id) = link_id else {
            return Ok(());
        };
        sqlx::query(
            "UPDATE links
             SET active = false
             WHERE id = $1
               AND active = true
               AND (
                 reusable = false
                 OR (
                   max_uses IS NOT NULL
                   AND (
                     SELECT COUNT(*) FROM payments
                     WHERE link_id = $1 AND status = 'paid'
                   ) >= max_uses
                 )
               )",
        )
        .bind(link_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Called by the background on-chain compliance check, never inline in
    /// the poll loop — see record_payment_if_new's doc comment for why.
    ///
    /// Only a row still 'paid' is flipped: if an admin already moved it
    /// (e.g. 'refunded') while this check was running, that status wins.
    /// The flag_reason is 'blocked_address' — the same value the local
    /// blocklist uses, since verdict.rs/the migration CHECK have no
    /// on-chain-specific value.
    pub async fn mark_held(&self, payment_id: Uuid) -> Result<()> {
        let result = sqlx::query(
            "UPDATE payments SET status = 'held', flag_reason = 'blocked_address' WHERE id = $1 AND status = 'paid'",
        )
        .bind(payment_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 0 {
            tracing::info!(
                payment_id = %payment_id,
                "compliance hold skipped — payment is no longer 'paid' (status already changed)"
            );
        }
        Ok(())
    }

    /// Inserts a materialized Payment row against the real schema. Returns
    /// Ok(None) if paging_token was already seen — the UNIQUE constraint on
    /// paging_token *is* the idempotency guarantee, not application-level
    /// dedup logic — or Ok(Some(RecordedPayment)) if this was genuinely new.
    ///
    /// The local blocklist is checked here, synchronously, before the
    /// insert — it's a cheap in-process DB read with no meaningful latency
    /// cost, so a locally-blocked address lands as 'held' immediately. The
    /// slower on-chain compliance contract is deliberately NOT checked here:
    /// this function is called once per payment inside the reconciler's
    /// strictly sequential poll loop, and blocking that loop on an ~9s
    /// worst-case external process call risks the reconciler itself falling
    /// behind — a worse, already-documented incident (docs/RUNBOOK.md §4)
    /// than a flagged payment sitting as 'paid' for a few extra seconds. The
    /// caller (main.rs) is expected to run that check afterward, out of
    /// band, using the returned id to flip the row via mark_held if needed.
    ///
    /// link_id resolves via link_sessions — the reservation the API's
    /// session-reserve endpoint writes before the payment happens (§1: the
    /// one unavoidable server round trip, compliance screening, now also
    /// doing double duty as the nonce registration). If nothing reserved
    /// this muxed_id — a terminal tap, an agent payment, or a payer who
    /// bypassed the API and sent XLM straight to the address — link_id is
    /// correctly NULL rather than a guess.
    ///
    /// A second payment to a muxed_id that already has one (a double-send,
    /// a wallet retry, a top-up) is real money already on-chain, so it is
    /// recorded and flagged, never dropped: it's stored as status 'held',
    /// flag_reason 'duplicate_session', and returned with
    /// `duplicate_session: true`. Before this, it hit the session-uniqueness
    /// index (which ON CONFLICT (paging_token) doesn't cover), returned Err,
    /// and stopped the caller's cursor from ever advancing past it.
    /// Recomputed fresh on every payment, not cached alongside `Merchant`
    /// (which is fetched once per `watch` run and reused across the whole
    /// session) — a promo can expire, or its volume cap can be crossed,
    /// partway through a long-running session, and the next payment must
    /// see that. All date/time comparison happens here in SQL (`NOW()`),
    /// not in Rust, specifically so the decision logic in
    /// `resolve_effective_fee_bps` stays a pure, unit-testable function
    /// with no chrono dependency at all.
    pub async fn effective_fee_bps(&self, merchant: &Merchant) -> Result<i32> {
        let row: (Option<i32>, bool, Option<Decimal>, Decimal) = sqlx::query_as(
            "SELECT
                promo_fee_bps,
                (promo_expires_at IS NOT NULL AND promo_expires_at > NOW()) AS promo_time_valid,
                promo_volume_cap_usdc,
                COALESCE((SELECT SUM(amount_usdc) FROM payments WHERE merchant_id = $1 AND status = 'paid'), 0)
             FROM merchants WHERE id = $1",
        )
        .bind(merchant.id)
        .fetch_one(&self.pool)
        .await?;
        let (promo_fee_bps, promo_time_valid, promo_volume_cap_usdc, volume_so_far_usdc) = row;
        Ok(resolve_effective_fee_bps(
            merchant.fee_bps,
            promo_fee_bps,
            promo_time_valid,
            promo_volume_cap_usdc,
            volume_so_far_usdc,
        ))
    }

    // fee_usdc/fee_paging_token arrive already resolved by the caller
    // (main.rs), which separately observes the real fee-collection leg in
    // the same transaction (or confirms none exists) — this function no
    // longer computes fee as a fraction of gross itself. Additive fee
    // collection means gross/net here are the merchant's own leg, untouched
    // by whatever the fee leg did or didn't do: net_usdc is simply what the
    // merchant actually received, same as before this feature existed.
    // `amount` is that leg in USD equivalent (leg * fx rate); `net_amount_raw`
    // is the same leg exactly, in the payment's own asset (see
    // money::asset_amount), stored so nothing has to divide the USD value
    // back out by the rate and drift a stroop.
    #[allow(clippy::too_many_arguments)]
    pub async fn record_payment_if_new(
        &self,
        merchant: &Merchant,
        muxed_id: Option<i64>,
        muxed_address: &str,
        payer_address: &str,
        asset_code: &str,
        asset_issuer: Option<&str>,
        amount: &str,
        net_amount_raw: Option<Decimal>,
        fee_usdc: Decimal,
        fee_paging_token: Option<&str>,
        fx_rate_to_usd: Option<Decimal>,
        paging_token: &str,
        tx_hash: &str,
        verdict: &crate::verdict::Verdict,
        fee_status: &str,
        fee_owed_raw: Option<Decimal>,
        fee_asset_code: &str,
        fee_asset_issuer: Option<&str>,
    ) -> Result<Option<RecordedPayment>> {
        let gross = Decimal::from_str(amount).context("horizon returned a non-decimal amount")?;
        let net = gross;

        // Horizon paging tokens for operations are TOIDs: ledger sequence in
        // the high 32 bits, tx order and op order in the low 32. Decoding it
        // is the correct way to get ledger_sequence without a second round
        // trip to fetch the transaction.
        let ledger_sequence = ledger_sequence_from_paging_token(paging_token);

        // No muxed_id (memo-less payment) means no session, so no link.
        let link_id: Option<Uuid> = match muxed_id {
            Some(id) => sqlx::query_as::<_, (Uuid,)>(
                "SELECT link_id FROM link_sessions WHERE merchant_id = $1 AND muxed_id = $2",
            )
            .bind(merchant.id)
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .map(|(id,)| id),
            None => None,
        };

        // A locally-blocked payer overrides any verdict: held, reason says why.
        let locally_blocked = self.is_locally_blocked(payer_address).await?;
        let status = if locally_blocked { "held" } else { verdict.status };
        let flag_reason = if locally_blocked { Some("blocked_address") } else { verdict.flag_reason };

        // First attempt is the normal insert; if the session already has its
        // primary payment, the second attempt records this one flagged.
        let mut duplicate_session = false;
        let inserted: Option<(Uuid,)> = loop {
            let (row_status, row_flag_reason) = if duplicate_session {
                ("held", Some(DUPLICATE_SESSION_FLAG))
            } else {
                (status, flag_reason)
            };
            let attempt = sqlx::query_as(
                "INSERT INTO payments
                    (merchant_id, link_id, muxed_id, muxed_address, payer_address,
                     asset_code, asset_issuer, amount_usdc, fee_usdc, net_usdc, fx_rate_to_usd,
                     channel, status, paging_token, tx_hash, ledger_sequence, fee_paging_token,
                     flag_reason, fee_status, fee_owed_raw, fee_asset_code, fee_asset_issuer,
                     net_amount_raw)
                 VALUES
                    ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                     'hosted_checkout', $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
                 ON CONFLICT (paging_token) DO NOTHING
                 RETURNING id",
            )
            .bind(merchant.id)
            .bind(link_id)
            .bind(muxed_id)
            .bind(muxed_address)
            .bind(payer_address)
            .bind(asset_code)
            .bind(asset_issuer)
            .bind(gross)
            .bind(fee_usdc)
            .bind(net)
            .bind(fx_rate_to_usd)
            .bind(row_status)
            .bind(paging_token)
            .bind(tx_hash)
            .bind(ledger_sequence)
            .bind(fee_paging_token)
            .bind(row_flag_reason)
            .bind(fee_status)
            .bind(fee_owed_raw)
            .bind(fee_asset_code)
            .bind(fee_asset_issuer)
            .bind(net_amount_raw)
            .fetch_optional(&self.pool)
            .await;
            match attempt {
                Err(err) if !duplicate_session && violates_constraint(&err, SESSION_PAYMENT_CONSTRAINT) => {
                    duplicate_session = true;
                }
                other => break other?,
            }
        };

        Ok(inserted.map(|(id,)| RecordedPayment { id, locally_blocked, duplicate_session, link_id }))
    }

    /// What the session reserved for this muxed id: its link, expected amount
    /// and currency. `None` when no session matches, which the verdict treats
    /// as a payment nobody asked for. Fetched per payment rather than cached,
    /// so a link deactivated mid-session is seen on the next payment.
    pub async fn link_expectation(
        &self,
        merchant_id: Uuid,
        muxed_id: i64,
    ) -> Result<Option<crate::verdict::LinkExpectation>> {
        let row: Option<(Option<Decimal>, String, bool)> = sqlx::query_as(
            "SELECT l.amount_usdc, l.currency, l.active
             FROM link_sessions ls
             JOIN links l ON l.id = ls.link_id
             WHERE ls.merchant_id = $1 AND ls.muxed_id = $2",
        )
        .bind(merchant_id)
        .bind(muxed_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(amount, currency, active)| crate::verdict::LinkExpectation {
            amount,
            currency,
            active,
        }))
    }

    pub async fn get_cursor(&self) -> Result<String> {
        let row: Option<(String,)> =
            sqlx::query_as("SELECT value FROM reconciler_state WHERE key = 'cursor'")
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(v,)| v).unwrap_or_else(|| "now".to_string()))
    }

    /// Only ever called after a payment has been durably committed above —
    /// advancing the cursor before the commit is how a crash mid-stream
    /// turns into a silently skipped payment.
    pub async fn set_cursor(&self, cursor: &str) -> Result<()> {
        sqlx::query(
            "INSERT INTO reconciler_state (key, value, updated_at) VALUES ('cursor', $1, NOW())
             ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = NOW()",
        )
        .bind(cursor)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The `watch-all` equivalent of `get_cursor` — same table, a
    /// per-merchant key (`cursor:<id>`) instead of the single hardcoded
    /// `'cursor'` row, so two merchants polling concurrently in the same
    /// process never share (and clobber) one position.
    pub async fn get_cursor_for_merchant(&self, merchant_id: Uuid) -> Result<String> {
        let key = format!("cursor:{merchant_id}");
        let row: Option<(String,)> = sqlx::query_as("SELECT value FROM reconciler_state WHERE key = $1")
            .bind(&key)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|(v,)| v).unwrap_or_else(|| "now".to_string()))
    }

    /// watch-all's cursor for one address, polled on behalf of every merchant
    /// registered there. Each of them keeps a `cursor:<id>` row (see
    /// `set_cursor_for_address`); the lowest numeric one wins, so a rewind of
    /// any of them (admin-reconciler.service.ts) is honoured on the next
    /// watcher start and nothing behind any merchant's position is skipped.
    /// With no numeric position yet, falls back to the primary's own row.
    pub async fn get_cursor_for_address(&self, primary: Uuid, address: &str) -> Result<String> {
        let lowest: Option<(String,)> = sqlx::query_as(
            "SELECT value FROM reconciler_state
             WHERE key IN (
                 SELECT 'cursor:' || id::text FROM merchants
                 WHERE stellar_base_address = $1 AND (status IN ('pending', 'active') OR id = $2)
             )
             AND value ~ '^[0-9]+$'
             ORDER BY value::numeric ASC
             LIMIT 1",
        )
        .bind(address)
        .bind(primary)
        .fetch_optional(&self.pool)
        .await?;
        match lowest {
            Some((value,)) => Ok(value),
            None => self.get_cursor_for_merchant(primary).await,
        }
    }

    /// Writes the address's position to every watched merchant there (and the
    /// primary), so their rows stay current for the admin view and a change of
    /// primary carries the position over. Same "only after the commit"
    /// discipline as `set_cursor`.
    pub async fn set_cursor_for_address(&self, primary: Uuid, address: &str, cursor: &str) -> Result<()> {
        sqlx::query(
            "INSERT INTO reconciler_state (key, value, updated_at)
             SELECT 'cursor:' || id::text, $2, NOW() FROM merchants
             WHERE stellar_base_address = $1 AND (status IN ('pending', 'active') OR id = $3)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = NOW()",
        )
        .bind(address)
        .bind(cursor)
        .bind(primary)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The `watch-all` equivalent of `set_cursor` — same "only after the
    /// commit" discipline applies here, unchanged.
    pub async fn set_cursor_for_merchant(&self, merchant_id: Uuid, cursor: &str) -> Result<()> {
        let key = format!("cursor:{merchant_id}");
        sqlx::query(
            "INSERT INTO reconciler_state (key, value, updated_at) VALUES ($1, $2, NOW())
             ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = NOW()",
        )
        .bind(&key)
        .bind(cursor)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Records an op the reconciler gave up on after repeated failures
    /// (db/migrations/028_reconciler_skipped_ops.up.sql). The caller advances
    /// the cursor past it only after this insert succeeds, so a failed insert
    /// leaves the op to be retried rather than silently dropped.
    pub async fn record_skipped_op(
        &self,
        merchant_id: Uuid,
        op: &PaymentOp,
        failure_count: u32,
        last_error: &str,
    ) -> Result<()> {
        let cursor_key = format!("cursor:{merchant_id}");
        let raw_operation = serde_json::to_string(op).context("failed to serialize skipped op")?;
        sqlx::query(
            "INSERT INTO reconciler_skipped_ops
                (merchant_id, cursor_key, paging_token, operation_id, failure_count, last_error, raw_operation)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)",
        )
        .bind(merchant_id.to_string())
        .bind(&cursor_key)
        .bind(&op.paging_token)
        .bind(&op.id)
        .bind(failure_count as i32)
        .bind(last_error)
        .bind(&raw_operation)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Liveness, not progress: stamped after every successful poll whether
    /// or not it found a payment, so an idle merchant keeps a fresh row
    /// while a wedged merchant task stops moving it. The watchdog reads
    /// this (`heartbeat:<id>`) rather than the cursor, because the cursor
    /// only moves on payments and can't tell "quiet" from "stuck".
    /// watch-all runs one watcher per address, which polls on behalf of every
    /// watched merchant there, so each of them gets the heartbeat.
    pub async fn record_heartbeat_for_address(&self, address: &str) -> Result<()> {
        sqlx::query(
            "INSERT INTO reconciler_state (key, value, updated_at)
             SELECT 'heartbeat:' || id::text, 'ok', NOW() FROM merchants
             WHERE stellar_base_address = $1 AND status IN ('pending', 'active')
             ON CONFLICT (key) DO UPDATE SET updated_at = NOW()",
        )
        .bind(address)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// One-time migration helper, not a schema migration: carries the old
    /// single global `'cursor'` row forward as *one specific* merchant's
    /// starting point, the one that was actually being watched under the
    /// old single-process `watch` command. Idempotent — a no-op once that
    /// merchant already has its own `cursor:<id>` row, so it's safe to call
    /// on every `watch-all` startup rather than needing a "have I already
    /// done this" flag anywhere.
    ///
    /// Deliberately NOT applied to every merchant indiscriminately: Horizon
    /// paging tokens are TOIDs (see record_payment_if_new's doc comment) —
    /// real, comparable ledger positions, not an opaque per-account handle
    /// — so handing a brand-new merchant a cursor position that reflects a
    /// *different* merchant's progress would silently skip real history it
    /// never actually processed, not just harmlessly replay a starting
    /// point.
    pub async fn bootstrap_merchant_cursor_from_legacy(&self, merchant_id: Uuid) -> Result<()> {
        let key = format!("cursor:{merchant_id}");
        let already_has_own_cursor: Option<(String,)> =
            sqlx::query_as("SELECT value FROM reconciler_state WHERE key = $1")
                .bind(&key)
                .fetch_optional(&self.pool)
                .await?;
        if already_has_own_cursor.is_some() {
            return Ok(());
        }
        let legacy: Option<(String,)> = sqlx::query_as("SELECT value FROM reconciler_state WHERE key = 'cursor'")
            .fetch_optional(&self.pool)
            .await?;
        if let Some((legacy_cursor,)) = legacy {
            self.set_cursor_for_merchant(merchant_id, &legacy_cursor).await?;
        }
        Ok(())
    }

    /// Drives `watch-all`'s merchant-registry refresh loop. Must accept the
    /// same merchant statuses as `assertLinkPayable` (src/common/payable-link.ts):
    /// a 'pending' (not yet email-verified) merchant can take checkout
    /// payments, so it has to be watched too — only 'suspended' is excluded.
    /// Also mirrored by reconciler-watchdog.service.ts's active-merchant count.
    /// Filters out a NULL `stellar_base_address` (a merchant who hasn't
    /// finished onboarding yet) rather than letting it reach Horizon as an
    /// empty-string account id. Oldest first, so `watch_targets` in main.rs
    /// picks the same primary merchant for a shared address every refresh.
    pub async fn find_active_merchants(&self) -> Result<Vec<(Uuid, String)>> {
        let rows: Vec<(Uuid, String)> = sqlx::query_as(
            "SELECT id, stellar_base_address FROM merchants
             WHERE status IN ('pending', 'active') AND stellar_base_address IS NOT NULL
             ORDER BY created_at ASC, id ASC",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }
}

/// The ledger sequence encoded in a Horizon operation paging token (a TOID:
/// ledger in the high 32 bits). 0 when the token isn't a TOID.
fn ledger_sequence_from_paging_token(token: &str) -> i64 {
    token.parse::<u64>().map(|toid| (toid >> 32) as i64).unwrap_or(0)
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn ledger_sequence_is_the_high_32_bits_of_the_toid() {
        // Ledger 123456, tx order 7, op order 1.
        let toid: u64 = (123_456u64 << 32) | (7 << 12) | 1;
        assert_eq!(ledger_sequence_from_paging_token(&toid.to_string()), 123_456);
        assert_eq!(ledger_sequence_from_paging_token("530841924481025"), 123_596);
    }

    #[test]
    fn non_toid_paging_token_decodes_to_zero() {
        assert_eq!(ledger_sequence_from_paging_token("not-a-toid"), 0);
    }

    #[test]
    fn no_promo_uses_the_base_rate() {
        assert_eq!(resolve_effective_fee_bps(10, None, false, None, Decimal::from(0)), 10);
    }

    #[test]
    fn active_promo_within_time_and_volume_uses_the_promo_rate() {
        assert_eq!(
            resolve_effective_fee_bps(10, Some(0), true, Some(Decimal::from(500)), Decimal::from(100)),
            0
        );
    }

    #[test]
    fn expired_promo_falls_back_to_the_base_rate_even_with_volume_left() {
        assert_eq!(
            resolve_effective_fee_bps(10, Some(0), false, Some(Decimal::from(500)), Decimal::from(100)),
            10
        );
    }

    #[test]
    fn promo_exactly_at_the_volume_cap_no_longer_applies() {
        // Strictly less-than, not less-than-or-equal — the 500th dollar
        // itself is charged at the base rate, matching "first $500 free"
        // read the ordinary way (500 dollars have already been covered).
        assert_eq!(
            resolve_effective_fee_bps(10, Some(0), true, Some(Decimal::from(500)), Decimal::from(500)),
            10
        );
    }

    #[test]
    fn promo_just_under_the_volume_cap_still_applies() {
        assert_eq!(
            resolve_effective_fee_bps(10, Some(0), true, Some(Decimal::new(4999, 1)), Decimal::from(499)),
            0
        );
    }

    #[test]
    fn referrer_reward_has_no_volume_cap_and_applies_purely_on_time() {
        // The referrer's reward is time-only (promo_volume_cap_usdc = NULL)
        // — a large existing volume must never disqualify it.
        assert_eq!(
            resolve_effective_fee_bps(10, Some(5), true, None, Decimal::from(1_000_000)),
            5
        );
    }

    #[test]
    fn no_promo_fee_bps_set_uses_base_rate_regardless_of_other_fields() {
        // A merchant who was never referred has promo_fee_bps = NULL —
        // stray non-NULL time/volume fields (shouldn't happen, but this is
        // the function's actual contract) must not accidentally activate
        // a discount that was never granted.
        assert_eq!(resolve_effective_fee_bps(10, None, true, Some(Decimal::from(500)), Decimal::from(0)), 10);
    }

    #[test]
    fn max_connections_unset_uses_default() {
        assert_eq!(parse_max_connections(None).unwrap(), DB_MAX_CONNECTIONS_DEFAULT);
    }

    #[test]
    fn max_connections_parses_positive_integer_with_whitespace() {
        assert_eq!(parse_max_connections(Some("20")).unwrap(), 20);
        assert_eq!(parse_max_connections(Some(" 7\n")).unwrap(), 7);
    }

    #[test]
    fn max_connections_rejects_zero() {
        assert!(parse_max_connections(Some("0")).is_err());
    }

    #[test]
    fn max_connections_rejects_non_numeric_and_negative() {
        assert!(parse_max_connections(Some("")).is_err());
        assert!(parse_max_connections(Some("five")).is_err());
        assert!(parse_max_connections(Some("-3")).is_err());
        assert!(parse_max_connections(Some("5.0")).is_err());
    }
}

#[cfg(test)]
mod db_tests {
    use super::*;
    use crate::verdict::Verdict;

    // Needs a migrated Postgres. Run with:
    //   TEST_DATABASE_URL=postgres:///konfirm_test cargo test -- --ignored
    // Exercises the real INSERT, including the fee columns, which only a live
    // schema can check.
    #[tokio::test]
    #[ignore]
    async fn schema_check_requires_net_amount_raw() {
        let url = std::env::var("TEST_DATABASE_URL").expect("set TEST_DATABASE_URL explicitly");
        let store = Store::connect(&url).await.unwrap();
        store.assert_schema_ready().await.expect("migrated schema passes");
        // Rename inside a transaction-free pair so the column is restored even
        // though the check reads through the pool.
        sqlx::query("ALTER TABLE payments RENAME COLUMN net_amount_raw TO net_amount_raw_hidden").execute(&store.pool).await.unwrap();
        let err = store.assert_schema_ready().await;
        sqlx::query("ALTER TABLE payments RENAME COLUMN net_amount_raw_hidden TO net_amount_raw").execute(&store.pool).await.unwrap();
        assert!(err.unwrap_err().to_string().contains("net_amount_raw is missing"));
    }

    #[tokio::test]
    #[ignore]
    async fn records_an_owed_fee_with_its_asset() {
        let url = std::env::var("TEST_DATABASE_URL").unwrap_or_else(|_| "postgres:///konfirm_test".to_string());
        let store = Store::connect(&url).await.unwrap();
        let email = format!("owed-{}@example.com", Uuid::new_v4());
        let address = "GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB";
        let merchant = store.seed_merchant(address, &email, "Owed Test", false).await.unwrap().merchant().clone();

        let paging = format!("owed-paging-{}", Uuid::new_v4());
        let owed = Decimal::from_str("0.0100000").unwrap();
        let verdict = Verdict { status: "paid", flag_reason: None };
        let recorded = store
            .record_payment_if_new(
                &merchant,
                Some(4242),
                address,
                "GDIET4T37N35XU4FY52RMR4Z653WYFITEHGIJXN4VEQTDYR5JSURJDPL",
                "XLM",
                None,
                // 1.25 XLM at 0.1234567 USD/XLM: the USD column rounds, the
                // asset column must not.
                "0.1543209",
                Some(crate::money::asset_amount("1.25").unwrap()),
                owed,
                None,
                Some(Decimal::from_str("0.1234567").unwrap()),
                &paging,
                "owed-tx",
                &verdict,
                "owed",
                Some(owed),
                "XLM",
                None,
            )
            .await
            .unwrap()
            .expect("a new paging token is inserted");

        let row: (String, Option<String>, Option<String>, Option<String>) = sqlx::query_as(
            "SELECT fee_status, fee_owed_raw::text, fee_asset_code, net_amount_raw::text FROM payments WHERE id = $1",
        )
        .bind(recorded.id)
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(row.0, "owed");
        assert_eq!(row.1.as_deref(), Some("0.0100000"));
        assert_eq!(row.2.as_deref(), Some("XLM"));
        assert_eq!(row.3.as_deref(), Some("1.2500000"));

        sqlx::query("DELETE FROM payments WHERE id = $1").bind(recorded.id).execute(&store.pool).await.unwrap();
        sqlx::query("DELETE FROM merchants WHERE id = $1").bind(merchant.id).execute(&store.pool).await.unwrap();
    }

    // A payment with no session memo (muxed_id None) must still be recorded,
    // held as 'no_session', with muxed_id NULL. A replay of the same op is a
    // no-op via paging_token, the same as any other payment.
    #[tokio::test]
    #[ignore]
    async fn memo_less_payment_is_recorded_held_as_no_session() {
        let url = std::env::var("TEST_DATABASE_URL").unwrap_or_else(|_| "postgres:///konfirm_test".to_string());
        let store = Store::connect(&url).await.unwrap();
        let email = format!("memoless-{}@example.com", Uuid::new_v4());
        let address = "GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB";
        let merchant = store.seed_merchant(address, &email, "Memo-less Test", false).await.unwrap().merchant().clone();

        let paging = format!("memoless-paging-{}", Uuid::new_v4());
        let verdict = crate::verdict::assess(None, Decimal::ZERO, "USDC", None);
        assert_eq!(verdict.status, "held");
        let record = || {
            store.record_payment_if_new(
                &merchant,
                None,
                address,
                "GDIET4T37N35XU4FY52RMR4Z653WYFITEHGIJXN4VEQTDYR5JSURJDPL",
                "USDC",
                None,
                "5.0000000",
                Some(Decimal::from_str("5.0000000").unwrap()),
                Decimal::ZERO,
                None,
                None,
                &paging,
                "memoless-tx",
                &verdict,
                "none",
                None,
                "USDC",
                None,
            )
        };

        let recorded = record().await.unwrap().expect("a memo-less payment is recorded, not dropped");
        assert!(!recorded.duplicate_session);
        assert_eq!(recorded.link_id, None);
        assert!(record().await.unwrap().is_none(), "replaying the same op stays a no-op");

        let row: (Option<i64>, String, Option<String>) =
            sqlx::query_as("SELECT muxed_id, status, flag_reason FROM payments WHERE id = $1")
                .bind(recorded.id)
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(row, (None, "held".to_string(), Some("no_session".to_string())));

        sqlx::query("DELETE FROM payments WHERE merchant_id = $1").bind(merchant.id).execute(&store.pool).await.unwrap();
        sqlx::query("DELETE FROM merchants WHERE id = $1").bind(merchant.id).execute(&store.pool).await.unwrap();
    }

    // A second, well-formed payment to the same (merchant_id, muxed_id) must
    // come back Ok — that's what lets poll_once advance its cursor past it —
    // and must be kept, flagged, rather than dropped.
    #[tokio::test]
    #[ignore]
    async fn second_payment_to_the_same_session_is_recorded_flagged_not_an_error() {
        let url = std::env::var("TEST_DATABASE_URL").unwrap_or_else(|_| "postgres:///konfirm_test".to_string());
        let store = Store::connect(&url).await.unwrap();
        let email = format!("dup-{}@example.com", Uuid::new_v4());
        let address = "GBXBABMFZIJPTOFI6STUXA2FMEXDBB4URBD3VS5XDHKMFHGLJZ5WPQBB";
        let merchant = store.seed_merchant(address, &email, "Dup Test", false).await.unwrap().merchant().clone();
        let verdict = Verdict { status: "paid", flag_reason: None };

        let record = |paging: String, tx: &'static str| {
            let store = store.clone();
            let merchant = merchant.clone();
            let verdict = Verdict { status: verdict.status, flag_reason: verdict.flag_reason };
            async move {
                store
                    .record_payment_if_new(
                        &merchant,
                        Some(777),
                        address,
                        "GDIET4T37N35XU4FY52RMR4Z653WYFITEHGIJXN4VEQTDYR5JSURJDPL",
                        "XLM",
                        None,
                        "1.0000000",
                        Some(Decimal::from_str("1.0000000").unwrap()),
                        Decimal::ZERO,
                        None,
                        None,
                        &paging,
                        tx,
                        &verdict,
                        "none",
                        None,
                        "XLM",
                        None,
                    )
                    .await
            }
        };

        let first_paging = format!("dup-paging-1-{}", Uuid::new_v4());
        let second_paging = format!("dup-paging-2-{}", Uuid::new_v4());
        let first = record(first_paging, "dup-tx-1").await.unwrap().expect("first payment is new");
        assert!(!first.duplicate_session);

        let second = record(second_paging.clone(), "dup-tx-2")
            .await
            .expect("a second payment to the same session must not be an error")
            .expect("and must be recorded, not dropped");
        assert!(second.duplicate_session);
        assert_ne!(second.id, first.id);

        // Replaying the duplicate's op stays the ordinary dedup no-op.
        assert!(record(second_paging, "dup-tx-2").await.unwrap().is_none());

        let rows: Vec<(Uuid, String, Option<String>)> = sqlx::query_as(
            "SELECT id, status, flag_reason FROM payments WHERE merchant_id = $1 AND muxed_id = 777 ORDER BY flag_reason NULLS FIRST",
        )
        .bind(merchant.id)
        .fetch_all(&store.pool)
        .await
        .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], (first.id, "paid".to_string(), None));
        assert_eq!(rows[1], (second.id, "held".to_string(), Some("duplicate_session".to_string())));

        sqlx::query("DELETE FROM payments WHERE merchant_id = $1").bind(merchant.id).execute(&store.pool).await.unwrap();
        sqlx::query("DELETE FROM merchants WHERE id = $1").bind(merchant.id).execute(&store.pool).await.unwrap();
    }

    // A skipped op must land in the review table with its cursor key, failure
    // count, error, and raw Horizon payload, so an operator can inspect it.
    #[tokio::test]
    #[ignore]
    async fn record_skipped_op_inserts_a_review_row() {
        let url = std::env::var("TEST_DATABASE_URL").unwrap_or_else(|_| "postgres:///konfirm_test".to_string());
        let store = Store::connect(&url).await.unwrap();
        let merchant_id = Uuid::new_v4();
        let op = PaymentOp {
            id: "skip-op-1".to_string(),
            paging_token: format!("skip-paging-{}", Uuid::new_v4()),
            op_type: "payment".to_string(),
            transaction_hash: "skip-tx".to_string(),
            asset_type: Some("native".to_string()),
            asset_code: None,
            asset_issuer: None,
            from: None,
            to: None,
            amount: Some("not-a-decimal".to_string()),
            to_muxed: None,
            to_muxed_id: None,
            transaction: None,
        };

        store.record_skipped_op(merchant_id, &op, 5, "horizon returned a non-decimal XLM amount").await.unwrap();

        let row: (String, String, String, Option<String>, i32, String, String) = sqlx::query_as(
            "SELECT merchant_id, cursor_key, paging_token, operation_id, failure_count, last_error, raw_operation->>'amount'
             FROM reconciler_skipped_ops WHERE merchant_id = $1",
        )
        .bind(merchant_id.to_string())
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(row.0, merchant_id.to_string());
        assert_eq!(row.1, format!("cursor:{merchant_id}"));
        assert_eq!(row.2, op.paging_token);
        assert_eq!(row.3.as_deref(), Some("skip-op-1"));
        assert_eq!(row.4, 5);
        assert_eq!(row.5, "horizon returned a non-decimal XLM amount");
        assert_eq!(row.6, "not-a-decimal");

        sqlx::query("DELETE FROM reconciler_skipped_ops WHERE merchant_id = $1")
            .bind(merchant_id.to_string())
            .execute(&store.pool)
            .await
            .unwrap();
    }

    // ---- Payment attribution when several merchants share one address ----

    /// A fresh, valid G-address per test, so parallel tests never share one.
    fn random_address() -> String {
        let mut key = [0u8; 32];
        key[..16].copy_from_slice(Uuid::new_v4().as_bytes());
        key[16..].copy_from_slice(Uuid::new_v4().as_bytes());
        stellar_strkey::ed25519::PublicKey(key).to_string().as_str().to_string()
    }

    async fn test_store() -> Store {
        let url = std::env::var("TEST_DATABASE_URL").expect("set TEST_DATABASE_URL explicitly");
        Store::connect(&url).await.unwrap()
    }

    /// Merchant at `address`, created `age_secs` ago (so "oldest" is explicit).
    async fn merchant_at(store: &Store, address: &str, age_secs: i64, status: &str) -> Merchant {
        let (id, fee_bps): (Uuid, i32) = sqlx::query_as(
            "INSERT INTO merchants (email, password_hash, name, stellar_base_address, status, created_at)
             VALUES ($1, 'x', 'Routing Test', $2, $3, NOW() - make_interval(secs => $4))
             RETURNING id, fee_bps",
        )
        .bind(format!("routing-{}@example.com", Uuid::new_v4()))
        .bind(address)
        .bind(status)
        .bind(age_secs as f64)
        .fetch_one(&store.pool)
        .await
        .unwrap();
        Merchant { id, fee_bps }
    }

    /// A 5 XLM link for `merchant` with a session reserving `muxed_id`.
    async fn session_for(store: &Store, merchant: &Merchant, muxed_id: i64) -> Uuid {
        let (link_id,): (Uuid,) = sqlx::query_as(
            "INSERT INTO links (merchant_id, amount_usdc, currency) VALUES ($1, 5, 'XLM') RETURNING id",
        )
        .bind(merchant.id)
        .fetch_one(&store.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO link_sessions (link_id, merchant_id, muxed_id) VALUES ($1, $2, $3)")
            .bind(link_id)
            .bind(merchant.id)
            .bind(muxed_id)
            .execute(&store.pool)
            .await
            .unwrap();
        link_id
    }

    /// What poll_once does for one op: attribute, assess against the owner's
    /// session, record. Returns the owner and the insert outcome.
    async fn route_and_record(
        store: &Store,
        address: &str,
        muxed_id: Option<i64>,
        paging: &str,
    ) -> (PaymentOwner, Option<RecordedPayment>) {
        let owner = store.payment_owner(address, muxed_id).await.unwrap().expect("a merchant owns this address");
        let link = match muxed_id {
            Some(id) => store.link_expectation(owner.merchant.id, id).await.unwrap(),
            None => None,
        };
        let raw = Decimal::from_str("5.0000000").unwrap();
        let verdict = crate::verdict::assess(link.as_ref(), raw, "XLM", None);
        let recorded = store
            .record_payment_if_new(
                &owner.merchant,
                muxed_id,
                address,
                "GDIET4T37N35XU4FY52RMR4Z653WYFITEHGIJXN4VEQTDYR5JSURJDPL",
                "XLM",
                None,
                "5.0000000",
                Some(raw),
                Decimal::ZERO,
                None,
                None,
                paging,
                "routing-tx",
                &verdict,
                "none",
                None,
                "XLM",
                None,
            )
            .await
            .unwrap();
        (owner, recorded)
    }

    async fn cleanup(store: &Store, merchants: &[&Merchant]) {
        for m in merchants {
            for sql in [
                "DELETE FROM payments WHERE merchant_id = $1",
                "DELETE FROM link_sessions WHERE merchant_id = $1",
                "DELETE FROM links WHERE merchant_id = $1",
                "DELETE FROM reconciler_state WHERE key = 'heartbeat:' || $1::text",
                "DELETE FROM merchants WHERE id = $1",
            ] {
                sqlx::query(sql).bind(m.id).execute(&store.pool).await.unwrap();
            }
        }
    }

    /// The session poll the checkout page runs (sessions.service.ts statusFor):
    /// true once the session's own payment row exists.
    async fn session_confirmed(store: &Store, link_id: Uuid, muxed_id: i64) -> bool {
        let row: (Option<String>,) = sqlx::query_as(
            "SELECT p.tx_hash FROM link_sessions ls
             LEFT JOIN payments p ON p.merchant_id = ls.merchant_id AND p.muxed_id = ls.muxed_id
               AND p.flag_reason IS DISTINCT FROM 'duplicate_session'
             WHERE ls.link_id = $1 AND ls.muxed_id = $2",
        )
        .bind(link_id)
        .bind(muxed_id)
        .fetch_one(&store.pool)
        .await
        .unwrap();
        row.0.is_some()
    }

    // Two merchants registered at one address; the session is the newer one's.
    // The payment carrying that session's id must confirm that session, under
    // that merchant, whatever merchant row the address resolves to first.
    #[tokio::test]
    #[ignore]
    async fn shared_address_payment_is_attributed_to_its_session_merchant() {
        let store = test_store().await;
        let address = random_address();
        let older = merchant_at(&store, &address, 3600, "active").await;
        let newer = merchant_at(&store, &address, 60, "active").await;
        let link_id = session_for(&store, &newer, 9_001).await;

        let paging = format!("routing-{}", Uuid::new_v4());
        let (owner, recorded) = route_and_record(&store, &address, Some(9_001), &paging).await;
        let recorded = recorded.expect("a new payment is recorded");
        assert_eq!(owner.merchant.id, newer.id);
        assert!(owner.session_matched);
        assert_eq!(recorded.link_id, Some(link_id));

        let row: (Uuid, String, Option<String>) =
            sqlx::query_as("SELECT merchant_id, status, flag_reason FROM payments WHERE id = $1")
                .bind(recorded.id)
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(row, (newer.id, "paid".to_string(), None));
        assert!(session_confirmed(&store, link_id, 9_001).await, "the newer merchant's checkout session confirms");

        cleanup(&store, &[&older, &newer]).await;
    }

    // Replaying the same Horizon op (a second watcher, a restart) stays a
    // no-op: one row, still under the session's merchant.
    #[tokio::test]
    #[ignore]
    async fn same_paging_token_twice_records_once_under_the_session_merchant() {
        let store = test_store().await;
        let address = random_address();
        let older = merchant_at(&store, &address, 3600, "active").await;
        let newer = merchant_at(&store, &address, 60, "active").await;
        session_for(&store, &newer, 9_002).await;

        let paging = format!("routing-{}", Uuid::new_v4());
        assert!(route_and_record(&store, &address, Some(9_002), &paging).await.1.is_some());
        assert!(route_and_record(&store, &address, Some(9_002), &paging).await.1.is_none(), "replay is a no-op");

        let rows: Vec<(Uuid,)> = sqlx::query_as("SELECT merchant_id FROM payments WHERE paging_token = $1")
            .bind(&paging)
            .fetch_all(&store.pool)
            .await
            .unwrap();
        assert_eq!(rows, vec![(newer.id,)]);

        cleanup(&store, &[&older, &newer]).await;
    }

    // A memo no session reserved at this address — including one reserved
    // under a merchant at a *different* address — is held under the address's
    // oldest merchant, never under the other address's merchant.
    #[tokio::test]
    #[ignore]
    async fn unknown_memo_is_held_under_the_oldest_merchant_at_the_address() {
        let store = test_store().await;
        let address = random_address();
        let elsewhere = merchant_at(&store, &random_address(), 7200, "active").await;
        session_for(&store, &elsewhere, 9_003).await;
        let older = merchant_at(&store, &address, 3600, "active").await;
        let newer = merchant_at(&store, &address, 60, "active").await;

        let paging = format!("routing-{}", Uuid::new_v4());
        let (owner, recorded) = route_and_record(&store, &address, Some(9_003), &paging).await;
        let recorded = recorded.expect("recorded, not dropped");
        assert_eq!(owner.merchant.id, older.id);
        assert!(!owner.session_matched);
        assert_eq!(recorded.link_id, None);

        let row: (Uuid, Option<i64>, String, Option<String>) =
            sqlx::query_as("SELECT merchant_id, muxed_id, status, flag_reason FROM payments WHERE id = $1")
                .bind(recorded.id)
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(row, (older.id, Some(9_003), "held".to_string(), Some("no_session".to_string())));

        cleanup(&store, &[&elsewhere, &older, &newer]).await;
    }

    // No memo at all, at a shared address: held under the oldest merchant.
    // A merchant registering the same address later doesn't change that.
    #[tokio::test]
    #[ignore]
    async fn memo_less_payment_at_a_shared_address_is_held_under_the_oldest_merchant() {
        let store = test_store().await;
        let address = random_address();
        let newer = merchant_at(&store, &address, 60, "active").await;
        let older = merchant_at(&store, &address, 3600, "pending").await;

        let paging = format!("routing-{}", Uuid::new_v4());
        let (owner, recorded) = route_and_record(&store, &address, None, &paging).await;
        let recorded = recorded.expect("recorded, not dropped");
        assert_eq!(owner.merchant.id, older.id);
        assert!(!owner.session_matched);

        let row: (Uuid, Option<i64>, String, Option<String>) =
            sqlx::query_as("SELECT merchant_id, muxed_id, status, flag_reason FROM payments WHERE id = $1")
                .bind(recorded.id)
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(row, (older.id, None, "held".to_string(), Some("no_session".to_string())));

        cleanup(&store, &[&older, &newer]).await;
    }

    // A suspended merchant is skipped for unattributed payments while a
    // non-suspended one shares the address; with none, the address still has
    // an owner (the payment is real money and must be recorded somewhere).
    #[tokio::test]
    #[ignore]
    async fn unattributed_payment_skips_a_suspended_oldest_merchant() {
        let store = test_store().await;
        let address = random_address();
        let suspended = merchant_at(&store, &address, 3600, "suspended").await;
        let owner = store.payment_owner(&address, None).await.unwrap().unwrap();
        assert_eq!(owner.merchant.id, suspended.id, "the only row still owns the address");

        let active = merchant_at(&store, &address, 60, "active").await;
        let owner = store.payment_owner(&address, None).await.unwrap().unwrap();
        assert_eq!(owner.merchant.id, active.id);

        assert!(store.payment_owner(&random_address(), None).await.unwrap().is_none(), "no merchant, no owner");

        cleanup(&store, &[&suspended, &active]).await;
    }

    async fn mark_verified(store: &Store, merchant: &Merchant) {
        sqlx::query("UPDATE merchants SET address_verified_at = NOW() WHERE id = $1")
            .bind(merchant.id)
            .execute(&store.pool)
            .await
            .unwrap();
    }

    // An unattributed payment at a shared address goes to the merchant that
    // proved control of the address, even when it is the newest account.
    #[tokio::test]
    #[ignore]
    async fn unattributed_payment_prefers_the_verified_merchant() {
        let store = test_store().await;
        let address = random_address();
        let oldest = merchant_at(&store, &address, 3600, "active").await;
        let verified = merchant_at(&store, &address, 60, "active").await;
        mark_verified(&store, &verified).await;

        let owner = store.payment_owner(&address, None).await.unwrap().unwrap();
        assert_eq!(owner.merchant.id, verified.id);
        assert!(!owner.session_matched);

        // An unmatched memo takes the same fallback.
        let owner = store.payment_owner(&address, Some(9_006)).await.unwrap().unwrap();
        assert_eq!(owner.merchant.id, verified.id);
        assert!(!owner.session_matched);

        cleanup(&store, &[&oldest, &verified]).await;
    }

    // The verified merchant is preferred even while suspended: attribution
    // decides whose records show the payment, and the verified account is the
    // one that controls the address the funds reached.
    #[tokio::test]
    #[ignore]
    async fn unattributed_payment_prefers_verified_even_if_suspended() {
        let store = test_store().await;
        let address = random_address();
        let verified = merchant_at(&store, &address, 60, "suspended").await;
        let active = merchant_at(&store, &address, 3600, "active").await;
        mark_verified(&store, &verified).await;

        let owner = store.payment_owner(&address, None).await.unwrap().unwrap();
        assert_eq!(owner.merchant.id, verified.id);

        cleanup(&store, &[&verified, &active]).await;
    }

    // A session match still decides attribution, whoever is verified.
    #[tokio::test]
    #[ignore]
    async fn session_match_wins_over_the_verified_merchant() {
        let store = test_store().await;
        let address = random_address();
        let verified = merchant_at(&store, &address, 3600, "active").await;
        let other = merchant_at(&store, &address, 60, "active").await;
        mark_verified(&store, &verified).await;
        session_for(&store, &other, 9_007).await;

        let owner = store.payment_owner(&address, Some(9_007)).await.unwrap().unwrap();
        assert_eq!(owner.merchant.id, other.id);
        assert!(owner.session_matched);

        cleanup(&store, &[&verified, &other]).await;
    }

    // Legacy data: the same id reserved by two merchants at one address (the
    // backend now refuses this). The earliest reservation wins.
    #[tokio::test]
    #[ignore]
    async fn doubly_reserved_muxed_id_goes_to_the_earliest_reservation() {
        let store = test_store().await;
        let address = random_address();
        let first = merchant_at(&store, &address, 60, "active").await;
        let second = merchant_at(&store, &address, 3600, "active").await;
        session_for(&store, &first, 9_004).await;
        session_for(&store, &second, 9_004).await;
        sqlx::query("UPDATE link_sessions SET created_at = NOW() - interval '1 hour' WHERE merchant_id = $1")
            .bind(first.id)
            .execute(&store.pool)
            .await
            .unwrap();

        let owner = store.payment_owner(&address, Some(9_004)).await.unwrap().unwrap();
        assert_eq!(owner.merchant.id, first.id);
        assert!(owner.session_matched);

        cleanup(&store, &[&first, &second]).await;
    }

    // The address cursor: lowest numeric position among the merchants there
    // (so a rewind of any of them counts), written back to all of them (so a
    // change of primary carries it over).
    #[tokio::test]
    #[ignore]
    async fn address_cursor_takes_the_lowest_position_and_syncs_every_merchant() {
        let store = test_store().await;
        let address = random_address();
        let primary = merchant_at(&store, &address, 3600, "active").await;
        let secondary = merchant_at(&store, &address, 60, "pending").await;
        let suspended = merchant_at(&store, &address, 30, "suspended").await;

        assert_eq!(store.get_cursor_for_address(primary.id, &address).await.unwrap(), "now", "no position yet");

        store.set_cursor_for_merchant(primary.id, "5000").await.unwrap();
        store.set_cursor_for_merchant(secondary.id, "4000").await.unwrap(); // e.g. an admin rewind
        store.set_cursor_for_merchant(suspended.id, "1000").await.unwrap(); // not watched: ignored
        assert_eq!(store.get_cursor_for_address(primary.id, &address).await.unwrap(), "4000");

        store.set_cursor_for_address(primary.id, &address, "6000").await.unwrap();
        assert_eq!(store.get_cursor_for_merchant(primary.id).await.unwrap(), "6000");
        assert_eq!(store.get_cursor_for_merchant(secondary.id).await.unwrap(), "6000");
        assert_eq!(store.get_cursor_for_merchant(suspended.id).await.unwrap(), "1000");
        // The secondary becoming primary resumes where the address was.
        assert_eq!(store.get_cursor_for_address(secondary.id, &address).await.unwrap(), "6000");

        for m in [&primary, &secondary, &suspended] {
            sqlx::query("DELETE FROM reconciler_state WHERE key = 'cursor:' || $1::text")
                .bind(m.id)
                .execute(&store.pool)
                .await
                .unwrap();
        }
        cleanup(&store, &[&primary, &secondary, &suspended]).await;
    }

    // watch-all's one watcher per address heartbeats every watched merchant
    // there, so the backend watchdog doesn't see the others as stalled.
    #[tokio::test]
    #[ignore]
    async fn address_heartbeat_covers_every_watched_merchant_there() {
        let store = test_store().await;
        let address = random_address();
        let a = merchant_at(&store, &address, 3600, "active").await;
        let b = merchant_at(&store, &address, 60, "pending").await;
        let c = merchant_at(&store, &address, 30, "suspended").await;
        store.record_heartbeat_for_address(&address).await.unwrap();

        let keys: Vec<(String,)> = sqlx::query_as("SELECT key FROM reconciler_state WHERE key = ANY($1) ORDER BY key")
            .bind(vec![format!("heartbeat:{}", a.id), format!("heartbeat:{}", b.id), format!("heartbeat:{}", c.id)])
            .fetch_all(&store.pool)
            .await
            .unwrap();
        let mut expected = vec![(format!("heartbeat:{}", a.id),), (format!("heartbeat:{}", b.id),)];
        expected.sort();
        assert_eq!(keys, expected);

        cleanup(&store, &[&a, &b, &c]).await;
    }
}
