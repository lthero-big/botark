#!/usr/bin/env bash
# Encrypted snapshot backup for BotArk 152 Isolated Hub Lab (RHEA-650).
# - Archives ONLY the AES-256-GCM encrypted state files from data/.
# - NEVER includes the master encryption key (`env`).
# - Fails closed if any state file is not encrypted with `botark-hub-enc-v1`.
set -euo pipefail
umask 0077

LAB_DIR="${BOTARK_HUB_LAB_DIR:-/srv/botark-hub-lab}"
DATA_DIR="${1:-${BOTARK_HUB_DATA_DIR:-${LAB_DIR}/data}}"
BACKUP_DIR="${2:-${BOTARK_HUB_BACKUP_DIR:-${LAB_DIR}/backups}}"
STATE_FILES=("event-log.json" "content-slots.json" "security-state.json" "users-state.json")

if [[ ! -d "$DATA_DIR" ]]; then
  echo "[backup] ERROR: data directory not found: $DATA_DIR" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 0700 "$BACKUP_DIR"

STAGE_DIR="$(mktemp -d "${BACKUP_DIR}/.stage-XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT
chmod 0700 "$STAGE_DIR"

FOUND_COUNT=0
for fname in "${STATE_FILES[@]}"; do
  src="${DATA_DIR}/${fname}"
  if [[ -f "$src" ]]; then
    if ! grep -q '"format": "botark-hub-enc-v1"' "$src" || ! grep -q '"cipher": "AES-256-GCM"' "$src"; then
      echo "[backup] FATAL: refusing to archive unencrypted state file: $src" >&2
      exit 1
    fi
    cp -p "$src" "${STAGE_DIR}/${fname}"
    chmod 0600 "${STAGE_DIR}/${fname}"
    FOUND_COUNT=$((FOUND_COUNT + 1))
  fi
done

if [[ "$FOUND_COUNT" -eq 0 ]]; then
  echo "[backup] ERROR: no encrypted state files found in $DATA_DIR" >&2
  exit 1
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
ARCHIVE="${BACKUP_DIR}/botark-hub-lab-${STAMP}.tar.gz"
CHECKSUM="${ARCHIVE}.sha256"

tar -C "$STAGE_DIR" -czf "$ARCHIVE" .
chmod 0600 "$ARCHIVE"
(cd "$BACKUP_DIR" && sha256sum "$(basename "$ARCHIVE")" > "$(basename "$CHECKSUM")")
chmod 0600 "$CHECKSUM"

echo "[backup] OK archive=${ARCHIVE} files=${FOUND_COUNT} sha256=$(awk '{print $1}' "$CHECKSUM")"
