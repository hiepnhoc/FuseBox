#!/usr/bin/env bash
# Deploy or update Fusebox (HiBox) on Fly.io. Safe to run again: it creates what
# is missing (app, volume, keys) and then deploys the newest release.
#
#   bash deploy/fly/deploy.sh <app-name> [region]
#
#   <app-name>  becomes https://<app-name>.fly.dev (must be unique on Fly.io)
#   [region]    Fly region code, default sin (Singapore)
#
# Environment:
#   FUSEBOX_CLIENTS="desktop laptop"   one client key is made for each name
#   FUSEBOX_VERSION=latest             or a release tag such as v0.14.0-hibox.1
#
# Needs flyctl (https://fly.io/docs/flyctl/install/) and `fly auth login` first.
set -euo pipefail

APP="${1:-${FLY_APP:-}}"
REGION="${2:-${FLY_REGION:-sin}}"
CLIENTS="${FUSEBOX_CLIENTS:-desktop laptop}"
VERSION="${FUSEBOX_VERSION:-latest}"
VOLUME="fusebox_data"
HERE="$(cd "$(dirname "$0")" && pwd)"

say()  { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

[[ -n "$APP" ]] || die "usage: bash deploy/fly/deploy.sh <app-name> [region]"
[[ "$APP" =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]] || die "app name: lowercase letters, digits and dashes only"

if command -v fly >/dev/null 2>&1; then FLY=fly
elif command -v flyctl >/dev/null 2>&1; then FLY=flyctl
else die "flyctl is not installed. See https://fly.io/docs/flyctl/install/ (Windows: winget install Fly-io.flyctl, macOS: brew install flyctl)"
fi
"$FLY" auth whoami >/dev/null 2>&1 || die "not signed in to Fly.io. Run: $FLY auth login"

# Whether a command's output mentions a word. The output is read whole first: with
# pipefail, `cmd | grep -q` fails when grep leaves before cmd has finished writing, which
# reads as "not there" and would create a second volume or address.
has() {
  local word="$1" out
  shift
  out="$("$@" 2>/dev/null)" || true
  grep -q -i -- "$word" <<<"$out"
}

random_key() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex 24
  else LC_ALL=C tr -dc 'a-f0-9' < /dev/urandom | head -c 48; fi
}

# ------------------------------------------------------------------- app ----
APPS="$("$FLY" apps list 2>/dev/null || true)"
if "$FLY" status -a "$APP" >/dev/null 2>&1 || awk -v app="$APP" '$1 == app { found = 1 } END { exit !found }' <<<"$APPS"; then
  say "App $APP exists"
else
  say "Creating app $APP"
  "$FLY" apps create "$APP" || die "could not create $APP (the name may be taken; pick another)"
fi

# ---------------------------------------------------------------- volume ----
if has "$VOLUME" "$FLY" volumes list -a "$APP"; then
  say "Volume $VOLUME exists"
else
  # 2GB, not 1: the dashboard reports "Disk almost full" under 1GiB free, which a 1GB
  # volume is from its first day.
  say "Creating 2GB volume $VOLUME in $REGION (sign-ins, config and usage database live here)"
  "$FLY" volumes create "$VOLUME" -a "$APP" -r "$REGION" -s 2 --yes
fi

# ------------------------------------------------------------------- ips ----
# Allocated before the first boot so the config can name them: Fly's proxy
# appends the app's own public address to X-Forwarded-For, and Fusebox only
# looks past addresses it trusts to find the real client.
# The Free plan has no dedicated IPv4; a shared one (free) is enough for HTTPS.
if ! has v4 "$FLY" ips list -a "$APP"; then
  "$FLY" ips allocate-v4 --shared -a "$APP" >/dev/null 2>&1 || warn "could not allocate a shared IPv4; run: $FLY ips allocate-v4 --shared -a $APP"
fi
if ! has v6 "$FLY" ips list -a "$APP"; then
  "$FLY" ips allocate-v6 -a "$APP" >/dev/null 2>&1 || true
fi
APP_IPS="$("$FLY" ips list -a "$APP" --json 2>/dev/null | grep -o '"Address": *"[^"]*"' | cut -d'"' -f4 | tr '\n' ',' | sed 's/,$//')"
TRUSTED="172.16.0.0/12,fdaa::/16${APP_IPS:+,$APP_IPS}"

# --------------------------------------------------------------- secrets ----
# The keys only seed config.yaml on the first boot. They are written to a local
# file (ignored by git) rather than printed, so they stay out of the terminal log.
KEYS_FILE="$HERE/.keys-$APP.txt"
if has FUSEBOX_MANAGEMENT_KEY "$FLY" secrets list -a "$APP"; then
  say "Secrets already set"
else
  say "Generating the dashboard key and one client key for: $CLIENTS"
  MGMT="mgmt_$(random_key)"
  PAIRS=""
  umask 077
  {
    echo "# Fusebox on Fly.io: https://$APP.fly.dev"
    echo "# Keep this file private. These keys seeded config.yaml on the first boot;"
    echo "# later changes are made in the dashboard (Config, Clients)."
    echo
    echo "dashboard (management key): $MGMT"
  } > "$KEYS_FILE"
  for name in $CLIENTS; do
    [[ "$name" =~ ^[A-Za-z0-9_-]+$ ]] || die "client name '$name': letters, digits, _ and - only"
    key="fbx_$(random_key)"
    PAIRS="${PAIRS:+$PAIRS,}$name=$key"
    echo "client $name (FUSEBOX_KEY on that machine): $key" >> "$KEYS_FILE"
  done
  "$FLY" secrets set -a "$APP" --stage \
    "FUSEBOX_MANAGEMENT_KEY=$MGMT" "FUSEBOX_CLIENT_KEYS=$PAIRS"     "FUSEBOX_TRUSTED_PROXIES=$TRUSTED" >/dev/null
  say "Keys saved to $KEYS_FILE"
fi

# ---------------------------------------------------------------- deploy ----
say "Deploying (release: $VERSION, region: $REGION)"
"$FLY" deploy "$HERE" -a "$APP" -c "$HERE/fly.toml" \
  --primary-region "$REGION" --ha=false --no-cache \
  --build-arg "FUSEBOX_VERSION=$VERSION"

URL="https://$APP.fly.dev"
say "Waiting for $URL/healthz"
ok=0
for _ in $(seq 1 "${FUSEBOX_WAIT_TRIES:-40}"); do
  if curl -fsS --max-time 5 "$URL/healthz" >/dev/null 2>&1; then ok=1; break; fi
  sleep 3
done
if [[ $ok -eq 1 ]]; then say "Fusebox is up at $URL"; else warn "$URL is not answering yet; check: $FLY logs -a $APP"; fi

cat <<NEXT

Next steps
  1. Open $URL and enter the dashboard (management) key from:
       $KEYS_FILE
     Then click "Connect account" for ChatGPT / Claude. After approving in the
     browser, paste the localhost URL it lands on back into the dashboard.

  2. On each machine, Codex's ~/.codex/config.toml:

       model = "gpt-6-astra"
       model_provider = "fusebox"

       [model_providers.fusebox]
       name = "Fusebox"
       base_url = "$URL/v1"
       wire_api = "responses"
       env_key = "FUSEBOX_KEY"

     and set FUSEBOX_KEY to that machine's client key from the keys file:
       Windows:  setx FUSEBOX_KEY <key>      (then open a new terminal)
       macOS:    echo 'export FUSEBOX_KEY=<key>' >> ~/.zshrc

  Update to a newer release: run this script again.
  Logs: $FLY logs -a $APP        Cost so far: Fly dashboard, Billing.
NEXT
