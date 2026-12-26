#!/usr/bin/env bash
# Encrypted snapshot restore & integrity verification for BotArk 152 Isolated Hub Lab (RHEA-650).
# Usage:
#   restore.sh <archive.tar.gz> <target-data-dir> [--env-file /srv/botark-hub-lab/env]
set -euo pipefail
umask 0077

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 <archive.tar.gz> <target-data-dir> [--env-file <path>]" >&2
  exit 2
fi

ARCHIVE="$1"
TARGET_DIR="$2"
shift 2

ENV_FILE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      ENV_FILE="${2:-}"
      shift 2
      ;;
    *)
      echo "[restore] Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "$ARCHIVE" ]]; then
  echo "[restore] ERROR: archive not found: $ARCHIVE" >&2
  exit 1
fi

CHECKSUM="${ARCHIVE}.sha256"
if [[ -f "$CHECKSUM" ]]; then
  (cd "$(dirname "$ARCHIVE")" && sha256sum -c "$(basename "$CHECKSUM")" >/dev/null)
  echo "[restore] SHA-256 checksum verified"
fi

# Guard against path traversal or unexpected entries inside the archive.
while IFS= read -r entry; do
  clean="${entry#./}"
  [[ -z "$clean" || "$clean" == "." ]] && continue
  case "$clean" in
    event-log.json|content-slots.json|security-state.json|users-state.json) ;;
    *)
      echo "[restore] FATAL: unexpected archive entry rejected: $entry" >&2
      exit 1
      ;;
  esac
done < <(tar -tzf "$ARCHIVE")

mkdir -p "$TARGET_DIR"
chmod 0700 "$TARGET_DIR"

tar -xzf "$ARCHIVE" -C "$TARGET_DIR" --no-same-owner

RESTORED_COUNT=0
for fname in event-log.json content-slots.json security-state.json users-state.json; do
  if [[ -f "${TARGET_DIR}/${fname}" ]]; then
    chmod 0600 "${TARGET_DIR}/${fname}"
    if ! grep -q '"format": "botark-hub-enc-v1"' "${TARGET_DIR}/${fname}"; then
      echo "[restore] FATAL: restored file missing AES-256-GCM envelope: ${fname}" >&2
      exit 1
    fi
    RESTORED_COUNT=$((RESTORED_COUNT + 1))
  fi
done

if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
  # Extract BOTARK_HUB_MASTER_KEY safely without printing it.
  MASTER_KEY="$(grep -E '^BOTARK_HUB_MASTER_KEY=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d "\"'")"
  export BOTARK_VERIFY_MASTER_KEY="$MASTER_KEY"
elif [[ -n "${BOTARK_HUB_MASTER_KEY:-}" ]]; then
  export BOTARK_VERIFY_MASTER_KEY="${BOTARK_HUB_MASTER_KEY}"
fi

if [[ -n "${BOTARK_VERIFY_MASTER_KEY:-}" ]]; then
  node --input-type=module - "$TARGET_DIR" <<'EOF'
import { createDecipheriv } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2]
const key = Buffer.from(process.env.BOTARK_VERIFY_MASTER_KEY.trim(), 'base64url')
if (key.length !== 32) {
  console.error('[restore] FATAL: invalid 32-byte master key')
  process.exit(1)
}
const files = ['event-log.json', 'content-slots.json', 'security-state.json', 'users-state.json']
const summary = {}
for (const fname of files) {
  const full = join(dir, fname)
  if (!existsSync(full)) continue
  const env = JSON.parse(readFileSync(full, 'utf8'))
  const buf = Buffer.from(env.payload, 'base64')
  const iv = buf.subarray(0, 12)
  const tag = buf.subarray(buf.length - 16)
  const ct = buf.subarray(12, buf.length - 16)
  const dec = createDecipheriv('aes-256-gcm', key, iv)
  dec.setAuthTag(tag)
  const plain = JSON.parse(Buffer.concat([dec.update(ct), dec.final()]).toString('utf8'))
  if (plain.schemaVersion !== 1) {
    console.error(`[restore] FATAL: unexpected schemaVersion in ${fname}`)
    process.exit(1)
  }
  if (fname === 'users-state.json') summary.users = plain.users?.length ?? 0
  if (fname === 'event-log.json') {
    summary.conversations = plain.conversations?.length ?? 0
    summary.events = plain.events?.length ?? 0
  }
  if (fname === 'security-state.json') {
    summary.devices = plain.devices?.length ?? 0
    summary.seenNonces = plain.seenNonces?.length ?? 0
  }
  if (fname === 'content-slots.json') {
    summary.contentSlots = Object.keys(plain.slots ?? {}).length
  }
}
console.log('[restore] decryption integrity verified:', JSON.stringify(summary))
EOF
fi

echo "[restore] OK target=${TARGET_DIR} restored_files=${RESTORED_COUNT}"
