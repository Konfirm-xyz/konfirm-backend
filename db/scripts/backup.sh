#!/usr/bin/env bash
# Dumps the Konfirm database to a timestamped, compressed file.
# Usage: db/scripts/backup.sh [database_name]
set -euo pipefail

DB_NAME="${1:-konfirm_dev}"
# Resolve the parent (db/) directory first, since it's guaranteed to exist
# (this script lives inside it) — then append backups/ as a plain string.
# Doing this in one step via `cd .../backups && pwd` requires backups/ to
# already exist, which it won't on a fresh container that only copies this
# script in, not the whole db/ tree; mkdir -p below only runs after this
# line, so that ordering would always fail there.
BACKUP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/backups"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="$BACKUP_DIR/${DB_NAME}_${TIMESTAMP}.dump"

mkdir -p "$BACKUP_DIR"

# Custom format (-Fc): compressed, and restorable with pg_restore including
# --clean/--if-exists for a clean re-import — a plain SQL dump would work
# too, but this is smaller and lets pg_restore do selective/parallel restores
# if the database ever grows enough for that to matter.
# Write to a .partial file and only rename it to the final name once it has
# been verified. A dump that fails midway (connection drop, disk full, version
# mismatch) would otherwise leave a truncated *.dump that looks valid, gets
# counted toward the retention below, and is accepted by restore.sh.
# The trap removes the partial file on any exit, including failures above.
trap 'rm -f "$OUT_FILE.partial"' EXIT
pg_dump -Fc "$DB_NAME" > "$OUT_FILE.partial"
pg_restore --list "$OUT_FILE.partial" > /dev/null
mv "$OUT_FILE.partial" "$OUT_FILE"

echo "Backed up '$DB_NAME' to $OUT_FILE ($(du -h "$OUT_FILE" | cut -f1))"

# Off-machine copy, before anything local gets pruned below — a local-only
# backup doesn't survive the disk it's sitting on failing. Set
# BACKUP_S3_BUCKET to enable; unset is still a normal local-only backup, so
# this stays free to run without an AWS account for day-to-day dev use.
if [ -n "${BACKUP_S3_BUCKET:-}" ]; then
  aws s3 cp "$OUT_FILE" "s3://${BACKUP_S3_BUCKET}/$(basename "$OUT_FILE")"
  echo "Uploaded to s3://${BACKUP_S3_BUCKET}/$(basename "$OUT_FILE")"
else
  echo "BACKUP_S3_BUCKET not set — skipping off-machine upload (this backup only exists locally)." >&2
fi

# Keep the last 14 backups locally, prune older ones — this is NOT a
# substitute for offsite storage, just bounds local disk usage for
# day-to-day dev use. Pruning only ever happens after the upload above, so
# nothing is deleted locally before it's shipped off-machine.
#
# Guarded with a non-empty check rather than piping straight into xargs:
# with fewer than 15 backups present (the normal case on a fresh
# container, which starts with none — this only ever accumulates history
# on a persistent volume, not backup-cron's stateless one), `tail -n +15`
# produces no output, and xargs's default behavior on empty input still
# runs the command once with zero arguments ("rm --" with no operand
# fails). GNU xargs has -r/--no-run-if-empty for this, but this script
# also runs locally on macOS's BSD xargs, which doesn't support that flag
# — checking non-emptiness first works identically on both.
OLD_BACKUPS="$(ls -1t "$BACKUP_DIR"/"${DB_NAME}"_*.dump 2>/dev/null | tail -n +15)"
if [ -n "$OLD_BACKUPS" ]; then
  echo "$OLD_BACKUPS" | xargs rm --
fi
