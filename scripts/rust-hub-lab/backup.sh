#!/usr/bin/env bash
# Encrypted legacy snapshot with optional replay-state.json backup for BotArk 152 Isolated Rust Hub Lab (RHEA-630).
# - Archives ONLY AES-256-GCM encrypted state files (`botark-hub-enc-v1`).
# - NEVER includes master keys or `env` files.
# - Hard guard: NEVER writes to `/srv/botark-hub-lab/**` (live TS lab is strictly untouched).
set -euo pipefail
umask 0077
if ! command -v node >/dev/null 2>&1; then
  echo "[rust-backup] FATAL: Node.js is required for encrypted envelope validation. Check PATH." >&2
  exit 1
fi

LAB_DIR="${BOTARK_RUST_HUB_LAB_DIR:-/srv/botark-rust-hub-lab}"
DATA_DIR="${1:-${BOTARK_RUST_HUB_DATA_DIR:-${LAB_DIR}/data}}"
BACKUP_DIR="${2:-${BOTARK_RUST_HUB_BACKUP_DIR:-${LAB_DIR}/backups}}"
STATE_FILES=(
  "event-log.json"
  "content-slots.json"
  "security-state.json"
  "replay-state.json"
  "users-state.json"
  "connectors-vault.json"
)

REAL_BACKUP_PARENT="$(realpath -m "$BACKUP_DIR")"
case "$REAL_BACKUP_PARENT" in
  /srv/botark-hub-lab|/srv/botark-hub-lab/*)
    echo "[rust-backup] FATAL: refusing to write backup inside live TS lab directory: $REAL_BACKUP_PARENT" >&2
    exit 1
    ;;
esac

if [[ ! -d "$DATA_DIR" ]]; then
  echo "[rust-backup] ERROR: data directory not found: $DATA_DIR" >&2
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
  if [[ -L "$src" || ( -e "$src" && ! -f "$src" ) ]]; then
    echo "[rust-backup] FATAL: invalid state file type: $fname" >&2
    exit 1
  fi
  if [[ -f "$src" ]]; then
    if ! grep -q '"format"[[:space:]]*:[[:space:]]*"botark-hub-enc-v1"' "$src" || ! grep -q '"cipher"[[:space:]]*:[[:space:]]*"AES-256-GCM"' "$src"; then
      echo "[rust-backup] FATAL: refusing to archive unencrypted state file: $src" >&2
      exit 1
    fi
    cp -p "$src" "${STAGE_DIR}/${fname}"
    chmod 0600 "${STAGE_DIR}/${fname}"
    FOUND_COUNT=$((FOUND_COUNT + 1))
  fi
done

# Validate the actual staged bytes, including the optional hot snapshot. Reject
# extra plaintext fields and mixed files even if they contain envelope markers.
node --input-type=module - "$STAGE_DIR" <<'EOF'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
for (const name of readdirSync(process.argv[2])) {
  try {
    const e = JSON.parse(readFileSync(join(process.argv[2], name), 'utf8'))
    if (Object.keys(e).sort().join(',') === 'cipher,format,payload' &&
        e.format === 'botark-hub-enc-v1' && e.cipher === 'AES-256-GCM' &&
        typeof e.payload === 'string' && e.payload.length >= 40 &&
        Buffer.from(e.payload, 'base64').toString('base64') === e.payload) continue
  } catch {}
  console.error('[rust-backup] FATAL: invalid encrypted envelope:', name)
  process.exit(1)
}
EOF

ATT_COUNT=0
if [[ -d "${DATA_DIR}/attachments" ]]; then
  while IFS= read -r -d '' att_file; do
    base="$(basename "$att_file")"
    if [[ ! "$base" =~ ^att_[a-f0-9]{16,32}\.bin\.enc$ ]]; then
      echo "[rust-backup] FATAL: refusing to archive unexpected attachment entry: $att_file" >&2
      exit 1
    fi
    if ! grep -q '"format"[[:space:]]*:[[:space:]]*"botark-hub-att-v1"' "$att_file" || ! grep -q '"cipher"[[:space:]]*:[[:space:]]*"AES-256-GCM"' "$att_file"; then
      echo "[rust-backup] FATAL: refusing to archive unencrypted attachment blob: $att_file" >&2
      exit 1
    fi
    mkdir -p "${STAGE_DIR}/attachments"
    chmod 0700 "${STAGE_DIR}/attachments"
    cp -p "$att_file" "${STAGE_DIR}/attachments/${base}"
    chmod 0600 "${STAGE_DIR}/attachments/${base}"
    ATT_COUNT=$((ATT_COUNT + 1))
  done < <(find "${DATA_DIR}/attachments" -maxdepth 1 -type f -print0)
fi

if [[ "$FOUND_COUNT" -eq 0 ]]; then
  echo "[rust-backup] ERROR: no encrypted state files found in $DATA_DIR" >&2
  exit 1
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SUFFIX="$(printf '%04d' "$$")"
ARCHIVE="${BACKUP_DIR}/botark-rust-hub-lab-${STAMP}-${SUFFIX}.tar.gz"
CHECKSUM="${ARCHIVE}.sha256"

tar -C "$STAGE_DIR" -czf "$ARCHIVE" .
chmod 0600 "$ARCHIVE"
(cd "$BACKUP_DIR" && sha256sum "$(basename "$ARCHIVE")" > "$(basename "$CHECKSUM")")
chmod 0600 "$CHECKSUM"

echo "[rust-backup] OK archive=${ARCHIVE} files=${FOUND_COUNT} attachments=${ATT_COUNT} sha256=$(awk '{print $1}' "$CHECKSUM")"
