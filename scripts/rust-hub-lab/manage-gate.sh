#!/usr/bin/env bash
# Operator gate for remote management (RHEA-1009). See docs/architecture/rhea-1009-manage-gate-runbook.md.
#
#   manage-gate.sh confirm            after a normal reboot, when nothing was restored
#   manage-gate.sh reset              after any restore, when unsure, and for the first setup
#   manage-gate.sh release-damaged    after a reset, unlocks operations nobody can identify
#   manage-gate.sh purge              before going back to a Hub version without management
#
# Asks a person on purpose. Never call it from a boot script, a timer or a unit file.
set -euo pipefail
umask 0077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/manage-env.sh"

LAB_DIR="${BOTARK_RUST_HUB_LAB_DIR:-/srv/botark-rust-hub-lab}"
ENV_FILE="${BOTARK_RUST_HUB_ENV_FILE:-$LAB_DIR/env}"
DATA_DIR="${BOTARK_HUB_DATA_DIR:-$(env_file_value "$ENV_FILE" BOTARK_HUB_DATA_DIR)}"
DATA_DIR="${DATA_DIR:-$LAB_DIR/data}"
BIN="${BOTARK_RUST_HUB_BIN:-$LAB_DIR/bin/botark-hub}"

die() { echo "[manage-gate] $1" >&2; exit 1; }

case "${1:-}" in
  confirm) OPERATION=confirm-boot; PHRASE="nothing was restored"
    QUESTION="Since the last time management was open, has any disk, directory or VM snapshot been restored?" ;;
  reset) OPERATION=reset; PHRASE="reset management"
    QUESTION="This removes every management grant and copy. Each bot must be allowed again on the Mac after a new login." ;;
  release-damaged) OPERATION=release-damaged; PHRASE="release damaged"
    QUESTION="Damaged operations may still take effect on the platform. Check the bots first." ;;
  purge) OPERATION=purge; PHRASE="purge management"
    QUESTION="This removes all management state, including the record of unfinished operations." ;;
  *) sed -n '2,9p' "${BASH_SOURCE[0]}"; exit 2 ;;
esac

[[ $EUID -eq 0 ]] || die "Run this as root."
[[ -t 0 && -t 1 ]] || die "Run this from a terminal. It must not be automated."
[[ -x "$BIN" ]] || die "Hub binary not found: $BIN"
load_manage_env "$ENV_FILE" "$LAB_DIR"

echo "$QUESTION"
read -r -p "Type '$PHRASE' to go on: " answer
[[ "$answer" == "$PHRASE" ]] || die "Not confirmed, nothing changed."
exec "$BIN" manage "$OPERATION" --env-file "$ENV_FILE" --data-dir "$DATA_DIR"
