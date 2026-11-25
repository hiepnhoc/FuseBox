#!/bin/sh
# Starts Fusebox on a hosted machine. On the first boot the volume is empty, so
# this writes config.yaml from the secrets set at deploy time; after that the
# file on the volume is the source of truth and the dashboard edits it in place.
#
#   FUSEBOX_MANAGEMENT_KEY   dashboard key (required on first boot)
#   FUSEBOX_CLIENT_KEYS      "desktop=<key>,laptop=<key>": one named client each
#                            (required on first boot; without clients anyone who
#                            reaches the URL could use the accounts)
#   FUSEBOX_TRUSTED_PROXIES  comma-separated addresses and ranges to look past in
#                            X-Forwarded-For. deploy.sh sets Fly's private
#                            networks plus the app's own public addresses, which
#                            Fly's proxy appends after the real client.
set -eu

DATA="${FUSEBOX_DATA:-/data}"
CONFIG="${FUSEBOX_CONFIG:-$DATA/config.yaml}"
BIN="${FUSEBOX_BIN:-fusebox}"

die() { echo "fusebox: $*" >&2; exit 1; }

# Values are written into YAML as they are: letters, digits, "_" and "-" only.
safe() {
  case "$1" in
    ''|*[!A-Za-z0-9_-]*) return 1 ;;
    *) return 0 ;;
  esac
}

# Prints one "name=key" per line, or fails on the first entry that isn't one.
clients() {
  old_ifs=$IFS; IFS=','
  # shellcheck disable=SC2086
  set -- $1
  IFS=$old_ifs
  [ $# -gt 0 ] || return 1
  for pair in "$@"; do
    id="${pair%%=*}"; key="${pair#*=}"
    [ "$id" != "$pair" ] && safe "$id" && safe "$key" || return 1
    echo "$id=$key"
  done
}

write_config() {
  [ -n "${FUSEBOX_MANAGEMENT_KEY:-}" ] && [ -n "${FUSEBOX_CLIENT_KEYS:-}" ] \
    || die "first boot needs FUSEBOX_MANAGEMENT_KEY and FUSEBOX_CLIENT_KEYS (fly secrets set ...)"
  safe "$FUSEBOX_MANAGEMENT_KEY" \
    || die "FUSEBOX_MANAGEMENT_KEY may only contain letters, digits, _ and -"
  list="$(clients "$FUSEBOX_CLIENT_KEYS")" \
    || die "FUSEBOX_CLIENT_KEYS must look like name=key,name=key (letters, digits, _ and -); refusing to start open to the internet"

  tmp="$CONFIG.tmp"
  umask 077
  {
    echo "# Written on first boot by deploy/fly/entrypoint.sh. Edit from the dashboard"
    echo "# (Config) or here; this file is never overwritten once it exists."
    echo 'host: "0.0.0.0"'
    echo 'port: 8317'
    echo "auth-dir: \"$DATA/auths\""
    echo "management-key: \"$FUSEBOX_MANAGEMENT_KEY\""
    # Fly's proxy reaches the machine over its private network and sends
    # X-Forwarded-For as "client, app's public address".
    echo 'trusted-proxies:'
    echo "${FUSEBOX_TRUSTED_PROXIES:-172.16.0.0/12,fdaa::/16}" | tr ',' '\n' | while IFS= read -r range; do
      [ -z "$range" ] || echo "  - \"$range\""
    done
    echo 'named-clients:'
    echo "$list" | while IFS='=' read -r id key; do
      echo "  - id: $id"
      echo "    label: $id"
      echo "    key: \"$key\""
    done
  } > "$tmp"
  mv "$tmp" "$CONFIG"
  echo "fusebox: wrote first config to $CONFIG"
}

mkdir -p "$DATA/auths"
chmod 700 "$DATA/auths" 2>/dev/null || true
[ -s "$CONFIG" ] || write_config

exec "$BIN" --config "$CONFIG" "$@"
