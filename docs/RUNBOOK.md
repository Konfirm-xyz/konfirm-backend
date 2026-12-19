# Konfirm Runbook

## 1. Service overview

- **API**: NestJS service (`src/`).
- **Reconciler**: Rust service (`reconciler/`) that records on-chain payments.
- **Web**: Next.js frontend (`web/`).

## 2. Health checks

- API: `GET /health`.
- Reconciler: logs `starting to watch merchant` for each active merchant on startup.

## 3. Common incidents

### Payments not appearing

1. Check reconciler logs for `starting to watch merchant` entries.
2. Confirm the merchant is `active`.
3. Confirm Horizon is reachable from the reconciler.

## 4. Reconciler

The reconciler runs `konfirm-reconciler watch-all "${RECONCILER_INTERVAL_SECS:-3}"`,
which watches every `active` merchant concurrently. It also runs a liveness
watchdog (600s) that restarts the process if a Horizon or DB call hangs.

`MERCHANT_STELLAR_ADDRESS` is optional and only used for the one-time legacy
cursor bootstrap; it is not required for normal operation.

## 5. Escalation

- Page on-call if the reconciler has not logged `starting to watch merchant`
  for an active merchant after a deploy.
- Escalate to the platform team if the liveness watchdog restarts repeatedly.
