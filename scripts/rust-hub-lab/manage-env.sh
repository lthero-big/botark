# Sourced by restore.sh and manage-gate.sh: where the management state lives (RHEA-1009).
# Order: process environment, env file, the paths of botark-rust-hub-lab.service.template.

env_file_value() { # <env-file> <key>
  [[ -n "$1" && -f "$1" ]] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1 | tr -d "\"'"
}

load_manage_env() { # <env-file> <lab-dir>
  local pair key value
  for pair in \
    "BOTARK_HUB_MANAGE_DIR=$2/manage" \
    "BOTARK_HUB_MANAGE_ANCHOR_DIR=/var/lib/botark-rust-hub" \
    "BOTARK_HUB_MANAGE_RUNTIME_DIR=/run/botark-rust-hub" \
    "BOTARK_HUB_MANAGE_PERMIT_DIR=/run/botark-rust-hub-permit"; do
    key="${pair%%=*}"
    value="${!key:-}"
    [[ -n "$value" ]] || value="$(env_file_value "$1" "$key")"
    export "$key=${value:-${pair#*=}}"
  done
}
