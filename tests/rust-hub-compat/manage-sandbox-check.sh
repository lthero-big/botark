#!/usr/bin/env bash
# RHEA-1009: installs the service template as it is on a throwaway GitHub runner and checks, with
# real systemd, that the restricted Hub identity cannot open the management gate by itself.
# Usage (root): manage-sandbox-check.sh <botark-hub binary>
set -euo pipefail

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] || {
  echo "Only for a GitHub-hosted runner: this installs a system service." >&2
  exit 2
}
LAB=/srv/botark-rust-hub-lab
UNIT=botark-rust-hub-lab
PERMIT=/run/botark-rust-hub-permit
[[ $EUID -eq 0 && ! -e "$LAB" && ! -e /etc/systemd/system/$UNIT.service ]] || {
  echo "Needs root and a machine without a Hub." >&2
  exit 2
}
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPTS="$REPO/scripts/rust-hub-lab"

ok() { echo "ok   $1"; }
fail() {
  echo "FAIL $1" >&2
  systemctl status "$UNIT" --no-pager >&2 || true
  tail -n 40 "$LAB"/logs/* >&2 || true
  exit 1
}

# --- install, as the runbook describes -------------------------------------

useradd --system --no-create-home botark-hub
mkdir -p "$LAB"/{bin,data,logs,manage,web-dist}
install -m 0755 "$1" "$LAB/bin/botark-hub"
chown botark-hub:botark-hub "$LAB"/{data,logs,manage}
chmod 0700 "$LAB"/{data,logs,manage}
(
  umask 0077
  cat > "$LAB/env" <<ENV
BOTARK_HUB_MASTER_KEY=$(openssl rand 32 | base64 | tr '+/' '-_' | tr -d '=\n')
BOTARK_HUB_ID=hub-sandbox-check
BOTARK_HUB_MANAGE_ENABLED=true
BOTARK_SEED_USERNAME=sandbox_check
BOTARK_SEED_PASSWORD=Sandbox!$(openssl rand -hex 8)
ENV
)
install -m 0644 "$SCRIPTS/botark-rust-hub-lab.service.template" "/etc/systemd/system/$UNIT.service"

# The same unit with another command: whatever this one cannot do, the Hub cannot do either.
sed -e "s#^ExecStart=.*#ExecStart=/bin/bash $LAB/bin/probe sandbox#" \
  -e 's/^Type=.*/Type=oneshot/' -e 's/^Restart=.*/Restart=no/' \
  -e "s#^StandardOutput=.*#StandardOutput=append:$LAB/logs/probe.log#" \
  -e "s#^StandardError=.*#StandardError=append:$LAB/logs/probe.log#" \
  "/etc/systemd/system/$UNIT.service" > /etc/systemd/system/botark-probe.service
cat > "$LAB/bin/probe" <<'PROBE'
P=/run/botark-rust-hub-permit
refused() { if "$@" >/dev/null 2>&1; then echo "ALLOWED $*"; else echo "refused $*"; fi; }
allowed() { if "$@" >/dev/null 2>&1; then echo "worked $*"; else echo "BROKEN $*"; fi; }
[ "$(id -u)" != 0 ] || echo "ALLOWED to be root"
# The probe itself is able to write where the Hub may.
allowed touch /srv/botark-rust-hub-lab/manage/probe
if [ "$1" = sandbox ]; then
  allowed touch /run/botark-rust-hub/probe /var/lib/botark-rust-hub/probe
  rm -f /run/botark-rust-hub/probe /var/lib/botark-rust-hub/probe
  allowed grep -q '^CapBnd:[[:space:]]*0*$' /proc/self/status
  allowed grep -q '^NoNewPrivs:[[:space:]]*1$' /proc/self/status
  refused unshare --user --map-root-user --mount true
  refused unshare --mount true
  refused touch /etc/probe /usr/probe
  refused /srv/botark-rust-hub-lab/bin/botark-hub manage confirm-boot
fi
if [ -d "$P" ]; then
  for f in "$P"/*; do
    allowed cat "$f"
    refused sh -c "echo x > '$f'"
    refused sh -c "echo x >> '$f'"
    refused truncate -s 0 "$f"
    refused chmod 0666 "$f"
    refused rm -f "$f"
    refused mv "$f" "$P/other"
    refused mv "$f" /srv/botark-rust-hub-lab/manage/stolen
    refused mv -f /srv/botark-rust-hub-lab/manage/probe "$f"
    refused cp --remove-destination /srv/botark-rust-hub-lab/manage/probe "$f"
  done
  refused touch "$P/new"
  refused chmod 0777 "$P"
  refused rm -rf "$P"
  refused mv "$P" /run/moved
  refused mount -o remount,rw "$P"
  refused mount -t tmpfs none "$P"
else
  refused mkdir "$P"
  refused ln -s /srv/botark-rust-hub-lab/manage "$P"
fi
refused sudo -n true
refused touch /run/probe
rm -f /srv/botark-rust-hub-lab/manage/probe
echo "probe finished"
PROBE
systemctl daemon-reload

probe() { # <what>
  local before after log="$LAB/logs/probe.log"
  before="$(permit_state)"
  : > "$log"
  systemctl start botark-probe || fail "probe unit, $1"
  runuser -u botark-hub -- /bin/bash "$LAB/bin/probe" plain >> "$log" 2>&1
  after="$(permit_state)"
  sed 's/^/     /' "$log"
  [[ "$(grep -c '^probe finished$' "$log")" == 2 ]] || fail "probe did not finish, $1"
  ! grep -E '^(ALLOWED|BROKEN)' "$log" || fail "$1"
  [[ "$before" == "$after" ]] || fail "the permit changed, $1"
  ok "restricted identity cannot touch the permit: $1"
}
permit_state() {
  [[ -d "$PERMIT" ]] || { echo none; return; }
  stat -c '%n %u %g %a %i' "$PERMIT" "$PERMIT"/*
  sha256sum "$PERMIT"/*
}

# --- requests ----------------------------------------------------------------

value() { sed -n "s/^$1=//p" "$LAB/env"; }
request() { # <method> <path> [curl arguments]
  curl -sS -X "$1" "http://127.0.0.1:18851/api/hub/v1$2" "${@:3}" \
    -H 'content-type: application/json' -H "x-hub-timestamp: $(date +%s%3N)" \
    -H "x-hub-nonce: nonce_$(openssl rand -hex 12)" -H "x-hub-client-seq: $(date +%s%N)"
}
wait_up() {
  for _ in $(seq 100); do
    curl -sf -o /dev/null http://127.0.0.1:18851/health && return
    sleep 0.2
  done
  fail "the Hub does not answer"
}
expect() { # <code, empty when open> <when>
  wait_up
  local token body got
  body="$(jq -n --arg u "$(value BOTARK_SEED_USERNAME)" --arg p "$(value BOTARK_SEED_PASSWORD)" \
    '{username:$u,password:$p,deviceName:"check",platform:"web"}')"
  token="$(request POST /auth/login -d "$body" | jq -r .accessToken)"
  got="$(request GET /manage/status -H "authorization: Bearer $token")"
  jq -e --arg c "$1" 'has("error") | not' <<< "$got" >/dev/null || fail "$2: $got"
  [[ "$(jq -r '.code // ""' <<< "$got")" == "$1" ]] || fail "$2: expected '$1', got $got"
  ok "$2: ${1:-open}"
}
gate() { # <verb> <answer>
  script -qec "bash $SCRIPTS/manage-gate.sh $1" /dev/null <<< "$2"
}

# --- the life of a gate --------------------------------------------------------

systemctl start "$UNIT"
expect manage_not_initialized "first start"
[[ "$(ps -o user= -p "$(systemctl show -p MainPID --value "$UNIT")")" == botark-hub ]] ||
  fail "the Hub does not run as botark-hub"
probe "no permit"

! gate reset "reset management" || fail "reset while the Hub runs"
systemctl stop "$UNIT"
! gate reset "yes" || fail "reset without the phrase"
gate reset "reset management" || fail "reset"
systemctl start "$UNIT"
expect manage_awaiting_confirmation "after the reset"
! gate confirm "y" || fail "confirmation without the phrase"
! bash "$SCRIPTS/manage-gate.sh" confirm <<< "nothing was restored" || fail "confirmation without a terminal"
expect manage_awaiting_confirmation "after refused confirmations"
gate confirm "nothing was restored" || fail "confirmation"
expect "" "after the confirmation, same process"
probe "with a permit"

systemctl restart "$UNIT"
expect "" "after a restart of the service"
systemctl kill -s KILL "$UNIT"
sleep 4
expect "" "after a crash of the service"

systemctl stop "$UNIT"
rm -rf "$PERMIT" /run/botark-rust-hub # what a reboot does to tmpfs
systemctl start "$UNIT"
expect manage_awaiting_confirmation "after /run was emptied"
probe "waiting for the operator"
gate confirm "nothing was restored" || fail "confirmation after /run was emptied"
expect "" "after the second confirmation"

# --- backup and restore ----------------------------------------------------------

archive="$(bash "$SCRIPTS/backup.sh" "$LAB/data" "$LAB/backups" | sed -n 's/.*archive=\([^ ]*\) .*/\1/p')"
! bash "$SCRIPTS/restore.sh" "$archive" "$LAB/data" --env-file "$LAB/env" || fail "restore while the Hub runs"
expect "" "after a refused restore"
systemctl stop "$UNIT"
bash "$SCRIPTS/restore.sh" "$archive" "$LAB/data" --env-file "$LAB/env" || fail "restore"
[[ -z "$(find "$LAB/data" "$LAB/manage" /var/lib/botark-rust-hub ! -user botark-hub)" ]] ||
  fail "restored files do not belong to the Hub user"
systemctl start "$UNIT"
expect manage_awaiting_confirmation "after a restore"

systemctl stop "$UNIT"
rm -rf "$LAB/data"
bash "$SCRIPTS/restore.sh" "$archive" "$LAB/data" --env-file "$LAB/env" || fail "restore without a data directory"
[[ -z "$(find "$LAB/data" "$LAB/manage" /var/lib/botark-rust-hub ! -user botark-hub)" ]] ||
  fail "files restored into a new directory do not belong to the Hub user"
systemctl start "$UNIT"
expect manage_awaiting_confirmation "after a restore into a new directory"
# The directories come from the env file alone here.
printf '%s\n' "BOTARK_HUB_DATA_DIR=$LAB/data" "BOTARK_HUB_MANAGE_DIR=$LAB/manage" >> "$LAB/env"
BOTARK_RUST_HUB_LAB_DIR=/nonexistent BOTARK_RUST_HUB_ENV_FILE="$LAB/env" \
  BOTARK_RUST_HUB_BIN="$LAB/bin/botark-hub" gate confirm "nothing was restored" ||
  fail "confirmation with the directories of the env file"
expect "" "after the confirmation that followed the restore"

systemctl stop "$UNIT"
echo "All checks passed."
