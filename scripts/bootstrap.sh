#!/usr/bin/env bash
# Prepare a fresh checkout: secrets directory, config files and data directories. Idempotent. Never uses sudo and never prints secrets.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"

say() { printf '  %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# Hosted (AIDENHQ_RUNTIME=kubernetes, kernel/src/kube/bootstrap.ts): the chart sets the environment, and there is no Docker.
hosted=""; [ "${AIDENHQ_RUNTIME:-}" = kubernetes ] && hosted=1
env_file="${AIDENHQ_ENV_FILE:-.env}"
if [ -z "$hosted" ]; then
  [ -f "$env_file" ] || { cp .env.example "$env_file"; die "$env_file created from .env.example; edit it, then re-run."; }
  set -a; . "$env_file"; set +a
fi
config_dir="${AIDENHQ_CONFIG_DIR:-config}"

: "${AIDENHQ_SECRETS_DIR:?set in .env}"
case "$AIDENHQ_SECRETS_DIR" in "$repo"*) die "AIDENHQ_SECRETS_DIR must be outside the repository";; esac

[ -n "$hosted" ] || {
echo "Checking prerequisites"
command -v docker >/dev/null || die "docker not found"
docker compose version >/dev/null 2>&1 || die "docker compose plugin not found"
command -v node >/dev/null || die "node (>= 24) not found; it runs scripts/paperclip-setup.ts"
if docker info --format '{{.SecurityOptions}}' 2>/dev/null | grep -q rootless; then
  say "docker: rootless"
else
  say "docker: rootful (rootless Docker is safer: see https://docs.docker.com/engine/security/rootless/)"
fi
}

echo "Secrets: $AIDENHQ_SECRETS_DIR"
# The secret vault (ops/vault): once it exists, its view must be mounted, or new secrets land on disk in plaintext.
if [ -e "$HOME/.local/share/aidenhq/vault.enc" ] && ! mountpoint -q "$AIDENHQ_SECRETS_DIR"; then
  die "the secret vault isn't mounted at $AIDENHQ_SECRETS_DIR: sudo systemctl start aidenhq-vault (ops/vault/README.md)"
fi
umask 077
mkdir -p "$AIDENHQ_SECRETS_DIR"
chmod 0700 "$AIDENHQ_SECRETS_DIR"
gen_secret() { # name
  local f="$AIDENHQ_SECRETS_DIR/$1"
  if [ ! -s "$f" ]; then
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$f"
    say "generated $1"
  fi
}
placeholder() { # name content
  local f="$AIDENHQ_SECRETS_DIR/$1"
  [ -e "$f" ] || { printf '%s' "$2" > "$f"; say "created placeholder $1"; }
}
gen_secret paperclip_auth_secret
gen_secret paperclip_agent_jwt_secret
gen_secret slack_mcp_read_token
gen_secret primer_mcp_read_token
gen_secret grafana_mcp_token
gen_secret clickhouse_mcp_token
gen_secret board_internal_token
gen_secret apps_internal_token   # apps-mcp POST /internal/deploy: the board and apps-mcp only
gen_secret paperclip_master_key
gen_secret computer_progress_token  # the board → the launcher's /progress only (live view)
gen_secret computer_session_key  # the board → the launcher's /session/<lease>/… only (a session's terminal and web view)
placeholder paperclip_ops_key ""
placeholder paperclip_board_key ""   # written by scripts/paperclip-setup.ts; held by the kernel alone (the board goes through it)
mkdir -p "$AIDENHQ_SECRETS_DIR/modules/google" && chmod 0700 "$AIDENHQ_SECRETS_DIR/modules" "$AIDENHQ_SECRETS_DIR/modules/google"
placeholder modules/google/google_oauth.json "{}"   # the google module's own vault dir (read-write at its /state)
placeholder slack_live_app_token ""             # xapp- Socket Mode token
placeholder slack_live_bot_token ""             # xoxb- bot token, posts DMs to the paired owner
placeholder telegram_notify_bot_token ""       # BotFather token; the owner's Telegram chat with Aiden, and a channel for notify
find "$AIDENHQ_SECRETS_DIR" -maxdepth 1 -type f -exec chmod 0600 {} + # files only: a folder without x (apps/, identity/) can no longer be opened
for m in slack primer glean grafana clickhouse jira; do mkdir -p "$AIDENHQ_SECRETS_DIR/modules/$m" && chmod 0700 "$AIDENHQ_SECRETS_DIR/modules/$m"; done
mkdir -p "$AIDENHQ_SECRETS_DIR/apps" && chmod 0700 "$AIDENHQ_SECRETS_DIR/apps"   # <app>.env files for apps-mcp

# apps-mcp runs as your uid with the docker group (the Docker socket); apps reach the warehouse over a shared network.
if [ -z "$hosted" ]; then
  if ! grep -q '^DOCKER_GID=' "$env_file"; then
    echo "DOCKER_GID=$(getent group docker | cut -d: -f3)" >> "$env_file"
    say "added DOCKER_GID to $env_file"
  fi
  docker network inspect apps_warehouse >/dev/null 2>&1 || { docker network create --internal apps_warehouse >/dev/null; say "created network apps_warehouse"; }
fi

echo "Config"
mkdir -p "$config_dir"
for f in system routing; do
  [ -f "$config_dir/$f.yaml" ] || { cp "config/$f.example.yaml" "$config_dir/$f.yaml"; say "created $config_dir/$f.yaml"; }
done
grep -q 'names: \[\]' "$config_dir/system.yaml" && say "edit self.names/self.emails in $config_dir/system.yaml"

echo "Data"
data="${AIDENHQ_DATA_DIR:-./data}"
mkdir -p "$data/paperclip/instances/default/companies" "$data/modules/meetings/ops-mcp" "$data/board" "$data/kernel/auth" "$data/apps" "$data/apps-mcp" "$data/apps-edge/state" "$data/apps-edge/serve"   # as you, so Docker never creates them as root
# apps-mcp's Docker socket proxy (ops/units/aidenhq-docker-proxy.socket): compose mounts this directory, so it must exist as you
# before any `docker compose up`, or Docker makes it as root. apps-mcp reaches the daemon only through the proxy, so install and
# start it here too: a direct compose up after bootstrap then finds the socket listening.
if [ -z "$hosted" ]; then
  mkdir -p -m 0700 "$HOME/.local/state/aidenhq/docker-proxy"
  mkdir -p "$HOME/.config/systemd/user"
  cp ops/units/aidenhq-docker-proxy.socket ops/units/aidenhq-docker-proxy.service "$HOME/.config/systemd/user/"
  if systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user daemon-reload
    systemctl --user enable --now --quiet aidenhq-docker-proxy.socket
    say "started aidenhq-docker-proxy.socket"
  else
    say "no user systemd here: start aidenhq-docker-proxy.socket before 'docker compose up' (docs/setup.md, By hand)"
  fi
fi
# (the board mounts Paperclip's companies folder: made by Docker as root, Paperclip itself could no longer write its home)
umask 022
# Hosted: the image carries the dependencies, and there is no compose to validate.
[ -z "$hosted" ] || { echo "Done (hosted)."; exit 0; }

echo "Installing setup-script dependency"
# Bun, the pinned package manager (ops/lib/bun.sh): downloaded once, sha256-checked, into your own data dir.
. ops/lib/bun.sh
ensureBun
[ -d scripts/node_modules/yaml ] || bun install --cwd scripts --frozen-lockfile --ignore-scripts --silent

echo "Validating compose"
docker compose --env-file "$env_file" -f compose.yaml config --quiet
echo "Done. Next:"
echo "  1. set AIDENHQ_INSTANCE_DIR in $env_file (your instance repo checkout)"
echo "  2. node scripts/compile.ts"
echo "  3. make sure aidenhq-docker-proxy.socket is active (this script starts it when user systemd is available)"
echo "  4. node scripts/service-base.ts && docker compose up -d --build"
echo "  5. node scripts/paperclip-setup.ts   (or ops/apply-config.sh)"
