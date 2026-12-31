#!/usr/bin/env bash
# Encrypted legacy snapshot with optional replay-state.json restore & integrity verification for BotArk 152 Isolated Rust Hub Lab (RHEA-630).
# Usage:
#   restore.sh <archive.tar.gz> <target-data-dir> [--env-file <path>] [--hub-id <hubId>] [--isolated-target]
# Restoring the data of a Hub that uses remote management always ends with a recovery reset (RHEA-1009).
# --isolated-target says that no Hub will ever run on the target, as in rollback-drill.sh.
# Hard guard: NEVER writes to `/srv/botark-hub-lab/**` (live TS lab is 100% read-only / untouched).
set -euo pipefail
umask 0077

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 <archive.tar.gz> <target-data-dir> [--env-file <path>] [--hub-id <hubId>]" >&2
  exit 2
fi

ARCHIVE="$1"
TARGET_DIR="$2"
shift 2

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/manage-env.sh"

ENV_FILE=""
HUB_ID_ARG=""
ISOLATED=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      ENV_FILE="${2:-}"
      shift 2
      ;;
    --hub-id)
      HUB_ID_ARG="${2:-}"
      shift 2
      ;;
    --isolated-target)
      ISOLATED=true
      shift
      ;;
    *)
      echo "[rust-restore] Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

REAL_TARGET="$(realpath -m "$TARGET_DIR")"
case "$REAL_TARGET" in
  /srv/botark-hub-lab|/srv/botark-hub-lab/*)
    echo "[rust-restore] FATAL: refusing to write into live TS lab directory: $REAL_TARGET" >&2
    exit 1
    ;;
esac

if [[ ! -f "$ARCHIVE" ]]; then
  echo "[rust-restore] ERROR: archive not found: $ARCHIVE" >&2
  exit 1
fi

CHECKSUM="${ARCHIVE}.sha256"
if [[ -f "$CHECKSUM" ]]; then
  (cd "$(dirname "$ARCHIVE")" && sha256sum -c "$(basename "$CHECKSUM")" >/dev/null)
  echo "[rust-restore] SHA-256 checksum verified"
fi

# Never combine an older backup with an unrelated hot replay window.
if [[ -L "$TARGET_DIR" || ( -d "$TARGET_DIR" && -n "$(find "$TARGET_DIR" -type l -print -quit)" ) ]]; then
  echo "[rust-restore] FATAL: refusing symbolic links in restore target" >&2
  exit 1
fi
if ! tar -tvzf "$ARCHIVE" | awk 'substr($0,1,1) !~ /^[-d]$/ {bad=1} END {exit bad}'; then
  echo "[rust-restore] FATAL: unsupported archive member type" >&2
  exit 1
fi

# Strictly reject path traversal or unexpected entries inside the archive.
HAS_REPLAY=false
while IFS= read -r entry; do
  clean="${entry#./}"
  [[ -z "$clean" || "$clean" == "." ]] && continue
  case "$clean" in
    replay-state.json) HAS_REPLAY=true ;;
    event-log.json|content-slots.json|security-state.json|users-state.json|connectors-vault.json|attachments|attachments/) ;;
    *)
      if [[ ! "$clean" =~ ^attachments/att_[a-f0-9]{16,32}\.bin\.enc$ ]]; then
        echo "[rust-restore] FATAL: unexpected archive entry rejected: $entry" >&2
        exit 1
      fi
      ;;
  esac
done < <(tar -tzf "$ARCHIVE")

if [[ "$HAS_REPLAY" == false && -e "$TARGET_DIR/replay-state.json" ]]; then
  echo "[rust-restore] FATAL: legacy archive would leave a stale replay window. Restore into a fresh directory." >&2
  exit 1
fi

# Everything the reset needs is checked before the first file is replaced.
LAB_DIR="$(dirname "$REAL_TARGET")"
MANAGE_CONFIGURED="${BOTARK_HUB_MANAGE_DIR:-$(env_file_value "$ENV_FILE" BOTARK_HUB_MANAGE_DIR)}"
load_manage_env "$ENV_FILE" "$LAB_DIR"
RESET_MANAGE=false
if [[ -d "$LAB_DIR/manage" ]]; then
  RESET_MANAGE=true
elif [[ "$ISOLATED" == false && -n "$MANAGE_CONFIGURED" && -d "$BOTARK_HUB_MANAGE_DIR" ]]; then
  RESET_MANAGE=true
fi
if [[ "$RESET_MANAGE" == true ]]; then
  HUB_BIN="${BOTARK_RUST_HUB_BIN:-$LAB_DIR/bin/botark-hub}"
  if [[ "$ISOLATED" == true || ! -x "$HUB_BIN" || ! -d "$BOTARK_HUB_MANAGE_DIR" ||
    ! -d "$BOTARK_HUB_MANAGE_ANCHOR_DIR" || ! -d "$BOTARK_HUB_MANAGE_RUNTIME_DIR" ]]; then
    echo "[rust-restore] FATAL: this Hub uses remote management, but the recovery reset cannot run (binary, manage, anchor or runtime directory missing)" >&2
    exit 1
  fi
  if [[ -z "$ENV_FILE" && -z "${BOTARK_HUB_MASTER_KEY:-}" ]]; then
    echo "[rust-restore] FATAL: --env-file is required to reset remote management" >&2
    exit 1
  fi
  if [[ -e "$BOTARK_HUB_MANAGE_DIR/serve.lock" ]] && ! flock -n "$BOTARK_HUB_MANAGE_DIR/serve.lock" true; then
    echo "[rust-restore] FATAL: stop the Hub before restoring" >&2
    exit 1
  fi
  # From here on management stays locked until the reset has finished, whatever happens.
  touch "$BOTARK_HUB_MANAGE_DIR/restore-pending" "$BOTARK_HUB_MANAGE_ANCHOR_DIR/restore-pending"
  sync "$BOTARK_HUB_MANAGE_DIR" "$BOTARK_HUB_MANAGE_ANCHOR_DIR"
fi

# The Hub may run as its own user, which owns the directory. A new one gets the owner of the
# management state, or else of the directory around it, so that the Hub can still read its data.
OWNER_REF="$TARGET_DIR"
if [[ ! -d "$TARGET_DIR" ]]; then
  OWNER_REF="$LAB_DIR"
  [[ "$RESET_MANAGE" == false ]] || OWNER_REF="$BOTARK_HUB_MANAGE_DIR"
fi
mkdir -p "$TARGET_DIR"
chmod 0700 "$TARGET_DIR"

tar -xzf "$ARCHIVE" -C "$TARGET_DIR" --no-same-owner
if [[ $EUID -eq 0 ]]; then
  chown -R --reference="$OWNER_REF" "$TARGET_DIR"
fi

RESTORED_COUNT=0
for fname in event-log.json content-slots.json security-state.json replay-state.json users-state.json connectors-vault.json; do
  if [[ -f "${TARGET_DIR}/${fname}" ]]; then
    chmod 0600 "${TARGET_DIR}/${fname}"
    if ! grep -q '"format"[[:space:]]*:[[:space:]]*"botark-hub-enc-v1"' "${TARGET_DIR}/${fname}" || ! grep -q '"cipher"[[:space:]]*:[[:space:]]*"AES-256-GCM"' "${TARGET_DIR}/${fname}"; then
      echo "[rust-restore] FATAL: restored file missing AES-256-GCM envelope: ${fname}" >&2
      exit 1
    fi
    RESTORED_COUNT=$((RESTORED_COUNT + 1))
  fi
done

RESTORED_ATT_COUNT=0
if [[ -d "${TARGET_DIR}/attachments" ]]; then
  chmod 0700 "${TARGET_DIR}/attachments"
  while IFS= read -r -d '' att_file; do
    base="$(basename "$att_file")"
    if [[ ! "$base" =~ ^att_[a-f0-9]{16,32}\.bin\.enc$ ]]; then
      echo "[rust-restore] FATAL: unexpected restored attachment entry: $att_file" >&2
      exit 1
    fi
    chmod 0600 "$att_file"
    if ! grep -q '"format"[[:space:]]*:[[:space:]]*"botark-hub-att-v1"' "$att_file" || ! grep -q '"cipher"[[:space:]]*:[[:space:]]*"AES-256-GCM"' "$att_file"; then
      echo "[rust-restore] FATAL: restored attachment missing AES-256-GCM envelope: ${base}" >&2
      exit 1
    fi
    RESTORED_ATT_COUNT=$((RESTORED_ATT_COUNT + 1))
  done < <(find "${TARGET_DIR}/attachments" -maxdepth 1 -type f -print0)
fi

if [[ "$RESTORED_COUNT" -eq 0 ]]; then
  echo "[rust-restore] FATAL: archive contained zero valid encrypted state files" >&2
  exit 1
fi

if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
  MASTER_KEY="$(grep -E '^BOTARK_HUB_MASTER_KEY=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d "\"'")"
  ENV_HUB_ID="$(grep -E '^BOTARK_HUB_ID=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d "\"'")"
  export BOTARK_VERIFY_MASTER_KEY="$MASTER_KEY"
  export BOTARK_VERIFY_HUB_ID="${HUB_ID_ARG:-${ENV_HUB_ID:-hub-152-rust-lab}}"
elif [[ -n "${BOTARK_HUB_MASTER_KEY:-}" ]]; then
  export BOTARK_VERIFY_MASTER_KEY="${BOTARK_HUB_MASTER_KEY}"
  export BOTARK_VERIFY_HUB_ID="${HUB_ID_ARG:-${BOTARK_HUB_ID:-hub-152-rust-lab}}"
fi

if [[ -n "${BOTARK_VERIFY_MASTER_KEY:-}" ]]; then
  node --input-type=module - "$TARGET_DIR" <<'EOF'
import { createDecipheriv, hkdfSync } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2]
const masterKey = Buffer.from(process.env.BOTARK_VERIFY_MASTER_KEY.trim(), 'base64url')
const hubId = (process.env.BOTARK_VERIFY_HUB_ID || 'hub-152-rust-lab').trim()
if (masterKey.length !== 32) {
  console.error('[rust-restore] FATAL: invalid 32-byte master key')
  process.exit(1)
}
const vaultKey = Buffer.from(
  hkdfSync('sha256', masterKey, Buffer.from(hubId, 'utf8'), Buffer.from('botark-tz2b-vault-v1', 'utf8'), 32)
)

const dirMode = statSync(dir).mode & 0o777
if (dirMode !== 0o700) {
  console.error(`[rust-restore] FATAL: target dir mode must be 0700 (got ${dirMode.toString(8)})`)
  process.exit(1)
}

function decryptFile(fullPath, keyBuf) {
  const env = JSON.parse(readFileSync(fullPath, 'utf8'))
  if (env.format !== 'botark-hub-enc-v1' || env.cipher !== 'AES-256-GCM') {
    throw new Error(`Invalid envelope header in ${fullPath}`)
  }
  const buf = Buffer.from(env.payload, 'base64')
  const iv = buf.subarray(0, 12)
  const tag = buf.subarray(buf.length - 16)
  const ct = buf.subarray(12, buf.length - 16)
  const dec = createDecipheriv('aes-256-gcm', keyBuf, iv)
  dec.setAuthTag(tag)
  return JSON.parse(Buffer.concat([dec.update(ct), dec.final()]).toString('utf8'))
}

const files = [
  'users-state.json',
  'security-state.json',
  'replay-state.json',
  'event-log.json',
  'content-slots.json',
  'connectors-vault.json'
]
const summary = {
  users: 0,
  devices: 0,
  auditEntries: 0,
  seenNonces: 0,
  conversations: 0,
  events: 0,
  contentSlots: 0,
  connectors: 0
}
for (const fname of files) {
  const full = join(dir, fname)
  if (!existsSync(full)) continue
  const mode = statSync(full).mode & 0o777
  if (mode !== 0o600) {
    console.error(`[rust-restore] FATAL: ${fname} mode must be 0600 (got ${mode.toString(8)})`)
    process.exit(1)
  }
  const plain = decryptFile(full, fname === 'connectors-vault.json' ? vaultKey : masterKey)
  if (plain.schemaVersion !== 1 && !(fname === 'users-state.json' && plain.schemaVersion === 2)) {
    console.error(`[rust-restore] FATAL: unexpected schemaVersion in ${fname}`)
    process.exit(1)
  }
  if (fname === 'replay-state.json') summary.replayNonces = plain.seenNonces.length
  if (fname === 'users-state.json') summary.users = plain.users?.length ?? 0
  if (fname === 'security-state.json') {
    if (plain.replaySplit && !existsSync(join(dir, 'replay-state.json'))) throw Error('Missing replay-state.json')
    summary.devices = plain.devices?.length ?? 0
    summary.auditEntries = plain.auditLog?.length ?? 0
    summary.seenNonces = plain.seenNonces?.length ?? 0
  }
  if (fname === 'event-log.json') {
    summary.conversations = plain.conversations?.length ?? 0
    summary.events = plain.events?.length ?? 0
  }
  if (fname === 'content-slots.json') {
    summary.contentSlots = Object.keys(plain.slots ?? {}).length
  }
  if (fname === 'connectors-vault.json') {
    summary.connectors = plain.records?.length ?? 0
  }
}
console.log('[rust-restore] decryption integrity verified:', JSON.stringify(summary))
EOF
fi

if [[ "$RESET_MANAGE" == true ]]; then
  RESET_ARGS=(manage reset --data-dir "$TARGET_DIR")
  [[ -z "$ENV_FILE" ]] || RESET_ARGS+=(--env-file "$ENV_FILE")
  if ! BOTARK_HUB_ID="${HUB_ID_ARG:-${BOTARK_HUB_ID:-}}" "$HUB_BIN" "${RESET_ARGS[@]}"; then
    echo "[rust-restore] FATAL: data restored, but the recovery reset failed. Remote management stays locked; run manage-gate.sh reset" >&2
    exit 1
  fi
fi

echo "[rust-restore] OK target=${TARGET_DIR} restored_files=${RESTORED_COUNT}"
