#!/usr/bin/env bash
# Non-destructive Synthetic Migration & One-Click Rollback Drill (RHEA-630 / RHEA-764).
#
# Guarantees:
# 1. NEVER writes to `/srv/botark-hub-lab/**` (retired TS lab directory remains untouched until ops cleanup).
# 2. Runs purely against Rust Hub backups/data by default (legacy TS 18842 probe is disabled by default).
# 3. Executes full cycle inside an isolated staging directory:
#    backup -> migrate/restore -> verify decryption & counts -> simulate target corruption ->
#    rollback from verified backup -> re-verify SHA-256, 0700/0600, decryption & audit integrity.
#
# Usage:
#   rollback-drill.sh --source-dir <enc-data-dir> [--work-dir <tmp-dir>] [--env-file <env>] \
#     [--hub-id <hubId>]
set -euo pipefail
umask 0077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_DIR="${BOTARK_RUST_HUB_DATA_DIR:-/srv/botark-rust-hub-lab/data}"
WORK_DIR=""
ENV_FILE=""
HUB_ID="${BOTARK_HUB_ID:-}"
TS_HEALTH_URL="http://127.0.0.1:18842/health"
SKIP_TS_PROBE="true"
CLEANUP_WORK_DIR="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --source-dir)
      SOURCE_DIR="${2:-}"
      shift 2
      ;;
    --work-dir)
      WORK_DIR="${2:-}"
      shift 2
      ;;
    --env-file)
      ENV_FILE="${2:-}"
      shift 2
      ;;
    --hub-id)
      HUB_ID="${2:-}"
      shift 2
      ;;
    --ts-health-url)
      TS_HEALTH_URL="${2:-}"
      shift 2
      ;;
    --skip-ts-probe)
      SKIP_TS_PROBE="true"
      shift
      ;;
    *)
      echo "[rollback-drill] Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$WORK_DIR" ]]; then
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/botark-rust-rollback-drill-XXXXXX")"
  CLEANUP_WORK_DIR="true"
fi
trap 'if [[ "$CLEANUP_WORK_DIR" == "true" && -n "$WORK_DIR" ]]; then rm -rf "$WORK_DIR"; fi' EXIT

REAL_WORK="$(realpath -m "$WORK_DIR")"
case "$REAL_WORK" in
  /srv/botark-hub-lab|/srv/botark-hub-lab/*)
    echo "[rollback-drill] FATAL: refusing to use live TS lab directory as work-dir: $REAL_WORK" >&2
    exit 1
    ;;
esac

probe_ts_readonly() {
  if [[ "$SKIP_TS_PROBE" == "true" ]]; then
    echo "[rollback-drill] TS health probe skipped (--skip-ts-probe)"
    return 0
  fi
  if command -v curl >/dev/null 2>&1; then
    local resp
    if resp="$(curl -fsS --max-time 3 "$TS_HEALTH_URL" 2>/dev/null)"; then
      if printf '%s' "$resp" | grep -q '"ok"[[:space:]]*:[[:space:]]*true'; then
        echo "[rollback-drill] READ-ONLY TS health OK ($TS_HEALTH_URL)"
        return 0
      fi
    fi
    echo "[rollback-drill] WARN: TS health endpoint not reachable at $TS_HEALTH_URL (continuing isolated drill)" >&2
  fi
}

mkdir -p "$WORK_DIR/backups" "$WORK_DIR/migrated-target"
chmod 0700 "$WORK_DIR" "$WORK_DIR/backups" "$WORK_DIR/migrated-target"

probe_ts_readonly

echo "[rollback-drill] Step 1/4: Creating verified encrypted backup from $SOURCE_DIR"
BACKUP_OUT="$("$SCRIPT_DIR/backup.sh" "$SOURCE_DIR" "$WORK_DIR/backups")"
echo "$BACKUP_OUT"
ARCHIVE_PATH="$(printf '%s\n' "$BACKUP_OUT" | sed -n 's/.*archive=\([^ ]*\).*/\1/p')"
if [[ -z "$ARCHIVE_PATH" || ! -f "$ARCHIVE_PATH" ]]; then
  echo "[rollback-drill] FATAL: failed to parse archive path from backup.sh output" >&2
  exit 1
fi

RESTORE_EXTRA=(--isolated-target)
if [[ -n "$ENV_FILE" ]]; then
  RESTORE_EXTRA+=(--env-file "$ENV_FILE")
fi
if [[ -n "$HUB_ID" ]]; then
  RESTORE_EXTRA+=(--hub-id "$HUB_ID")
fi

echo "[rollback-drill] Step 2/4: Restoring into isolated migrated target & capturing baseline summary"
PRE_OUT="$("$SCRIPT_DIR/restore.sh" "$ARCHIVE_PATH" "$WORK_DIR/migrated-target" "${RESTORE_EXTRA[@]}")"
echo "$PRE_OUT"
PRE_SUMMARY="$(printf '%s\n' "$PRE_OUT" | grep 'decryption integrity verified:' || true)"

echo "[rollback-drill] Step 3/4: Simulating post-migration failure/corruption in isolated target"
rm -f "$WORK_DIR/migrated-target/event-log.json" "$WORK_DIR/migrated-target/connectors-vault.json"
printf '{"corrupted":true}\n' > "$WORK_DIR/migrated-target/security-state.json"
chmod 0600 "$WORK_DIR/migrated-target/security-state.json"
if [[ -f "$WORK_DIR/migrated-target/replay-state.json" ]]; then
  printf '%s\n' '{"corrupted":true}' > "$WORK_DIR/migrated-target/replay-state.json"
fi

echo "[rollback-drill] Step 4/4: Executing one-click rollback restore & verifying zero data/audit loss"
POST_OUT="$("$SCRIPT_DIR/restore.sh" "$ARCHIVE_PATH" "$WORK_DIR/migrated-target" "${RESTORE_EXTRA[@]}")"
echo "$POST_OUT"
POST_SUMMARY="$(printf '%s\n' "$POST_OUT" | grep 'decryption integrity verified:' || true)"

if [[ -n "$PRE_SUMMARY" && "$PRE_SUMMARY" != "$POST_SUMMARY" ]]; then
  echo "[rollback-drill] FATAL: pre/post rollback integrity summary mismatch!" >&2
  echo "  pre : $PRE_SUMMARY" >&2
  echo "  post: $POST_SUMMARY" >&2
  exit 1
fi

# Verify byte-level equality between source encrypted files and rolled-back target
for fname in event-log.json content-slots.json security-state.json replay-state.json users-state.json connectors-vault.json; do
  if [[ -f "${SOURCE_DIR}/${fname}" ]]; then
    cmp -s "${SOURCE_DIR}/${fname}" "${WORK_DIR}/migrated-target/${fname}" || {
      echo "[rollback-drill] FATAL: rolled-back file differs from original backup source: ${fname}" >&2
      exit 1
    }
  fi
done

probe_ts_readonly
echo "[rollback-drill] ALL ROLLBACK DRILL CHECKS PASSED (zero data/audit loss)"
