#!/usr/bin/env bash
# Installs (or updates) an OpenWorld dedicated server on a Linux VPS (x64).
#
#   curl -fsSL https://raw.githubusercontent.com/kingimann/openworld/main/deploy/install.sh | sudo bash
#   or, from the unpacked download:  sudo ./install.sh
#
# Any distribution with systemd. It installs the standalone server program
# (Node built in, from the newest server-v* GitHub release, or the
# openworld-server file next to this script) in /opt/openworld, keeps settings
# and saves in /var/lib/openworld, runs it as the "openworld" service (starts on
# boot, restarts if it stops) and opens the port in the firewall. Run it again
# to update; your settings stay.
#
# Optional, as environment variables (sudo -E, or VAR=value before bash):
#   HOST_NAME, HOST_OWNER, HOST_PASSWORD, HOST_REGION, PUBLIC_URL, PORT (10000),
#   ADMIN_TOKEN, VERSION (a release such as 1.0.0; default newest).
#   SOURCE=1 runs the server from source with Node.js 22 instead (BRANCH, REPO).
#   Without HOST_NAME/HOST_OWNER it asks.
set -euo pipefail

REPO="${REPO:-https://github.com/kingimann/openworld}"
BRANCH="${BRANCH:-main}"
DIR=/opt/openworld
DATA=/var/lib/openworld
CONF=/etc/openworld
ENVFILE="$CONF/openworld.env"
PORT="${PORT:-10000}"
say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }
ask() {   # ask VAR "Question" default — reads the terminal even when piped from curl
  local var=$1 q=$2 def=${3:-} ans=""
  if [ -n "${!var:-}" ]; then return; fi
  if [ -r /dev/tty ]; then read -r -p "$q${def:+ [$def]}: " ans < /dev/tty || true; fi
  printf -v "$var" '%s' "${ans:-$def}"
}

[ "$(id -u)" = 0 ] || die "Run this as root (sudo bash install.sh)."
command -v systemctl >/dev/null || die "This script needs systemd. Run ./openworld-server yourself, or use Docker (see DEDICATED.md)."

HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"
SOURCE="${SOURCE:-0}"
id openworld >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin openworld
mkdir -p "$DATA" "$CONF" "$DIR"

if [ "$SOURCE" = 1 ]; then
  # ---- From source: git and Node.js 22 ----
  if command -v apt-get >/dev/null; then PM=apt; elif command -v dnf >/dev/null; then PM=dnf; else die "SOURCE=1 needs apt or dnf. Leave SOURCE unset to use the standalone program."; fi
  say "Installing git and curl"
  if [ "$PM" = apt ]; then apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git curl ca-certificates >/dev/null
  else dnf install -y -q git curl ca-certificates >/dev/null; fi
  node_major() { command -v node >/dev/null && node -p 'process.versions.node.split(".")[0]' || echo 0; }
  if [ "$(node_major)" -lt 20 ]; then
    say "Installing Node.js 22"
    if [ "$PM" = apt ]; then curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null && apt-get install -y -qq nodejs >/dev/null
    else curl -fsSL https://rpm.nodesource.com/setup_22.x | bash - >/dev/null && dnf install -y -q nodejs >/dev/null; fi
  fi
  [ "$(node_major)" -ge 20 ] || die "Node.js 20 or newer could not be installed."
  if [ -d "$DIR/.git" ]; then
    say "Updating the server ($BRANCH)"
    git -C "$DIR" fetch -q --depth 1 origin "$BRANCH" && git -C "$DIR" reset -q --hard FETCH_HEAD
  else
    say "Downloading the server ($BRANCH)"
    rm -rf "$DIR" && git clone -q --depth 1 --branch "$BRANCH" "$REPO" "$DIR"
  fi
  (cd "$DIR" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
  START="$(command -v node) server.js"
else
  # ---- The standalone program (no Node needed) ----
  [ "$(uname -m)" = x86_64 ] || die "The standalone server is built for x64. On other machines use SOURCE=1."
  command -v curl >/dev/null || die "Install curl first (apt-get install curl)."
  if [ -x "$HERE/openworld-server" ] && [ -z "${VERSION:-}" ]; then
    say "Installing the server from $HERE"
    install -m 755 "$HERE/openworld-server" "$DIR/openworld-server.new"
  else
    API="https://api.github.com/repos/kingimann/openworld/releases?per_page=50"
    TAG="server-v${VERSION:-}"
    if [ -z "${VERSION:-}" ]; then
      TAG=$(curl -fsSL "$API" | grep -oE '"tag_name": *"server-v[0-9.]+"' | grep -oE 'server-v[0-9.]+' | sort -V | tail -1)
      [ -n "$TAG" ] || die "No server release found on GitHub yet."
    fi
    V="${TAG#server-v}"
    URL="https://github.com/kingimann/openworld/releases/download/$TAG/openworld-server-$V-linux-x64.tar.gz"
    say "Downloading the server $V"
    TMP=$(mktemp -d)
    curl -fsSL "$URL" -o "$TMP/server.tgz" || die "Could not download $URL"
    if curl -fsSL "https://github.com/kingimann/openworld/releases/download/$TAG/SHA256SUMS" -o "$TMP/SHA256SUMS" 2>/dev/null; then
      WANT=$(grep "linux-x64.tar.gz" "$TMP/SHA256SUMS" | cut -d' ' -f1)
      GOT=$(sha256sum "$TMP/server.tgz" | cut -d' ' -f1)
      [ "$WANT" = "$GOT" ] || die "The download's checksum does not match SHA256SUMS."
    fi
    tar -xzf "$TMP/server.tgz" -C "$TMP" openworld-server
    install -m 755 "$TMP/openworld-server" "$DIR/openworld-server.new"
    rm -rf "$TMP"
  fi
  mv -f "$DIR/openworld-server.new" "$DIR/openworld-server"
  START="$DIR/openworld-server"
fi
chown -R openworld:openworld "$DATA"

# ---- Settings (first install only; later the dashboard changes them) ----
if [ ! -f "$ENVFILE" ]; then
  ask HOST_NAME "Server name" "My OpenWorld server"
  ask HOST_OWNER "Your OpenWorld username (you will own the server)" ""
  if [ -z "${PUBLIC_URL:-}" ]; then
    IP=$(curl -4 -fsS --max-time 5 https://api.ipify.org || true)
    ask PUBLIC_URL "Public address players connect to" "${IP:+ws://$IP:$PORT/ws}"
  fi
  umask 077
  cat > "$ENVFILE" <<CONF
# OpenWorld dedicated server. Settings changed in the dashboard are kept in
# $DATA/server.json and win over these. Restart after editing: systemctl restart openworld
PORT=$PORT
DATA_DIR=$DATA
MASTER_URL=https://character-multiplayer.onrender.com
SUPABASE_URL=https://xvrcbtnnmjgdauldnqiq.supabase.co
SUPABASE_KEY=sb_publishable_FY_psQ1rvUyylul5ukgfBA_CCBpw3-O
HOST_NAME=${HOST_NAME}
HOST_OWNER=${HOST_OWNER:-}
HOST_PASSWORD=${HOST_PASSWORD:-}
HOST_REGION=${HOST_REGION:-}
PUBLIC_URL=${PUBLIC_URL:-}
${ADMIN_TOKEN:+ADMIN_TOKEN=$ADMIN_TOKEN}
CONF
  chown root:openworld "$ENVFILE"; chmod 640 "$ENVFILE"
fi

cat > /etc/systemd/system/openworld.service <<UNIT
[Unit]
Description=OpenWorld dedicated server
After=network-online.target
Wants=network-online.target

[Service]
User=openworld
Group=openworld
WorkingDirectory=$DIR
EnvironmentFile=$ENVFILE
ExecStart=$START
Restart=always
RestartSec=3
# exit 3: stopped on purpose from the dashboard
RestartPreventExitStatus=3
TimeoutStopSec=15
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
UNIT

# ---- Firewall ----
PORT_NOW=$(grep -E '^PORT=' "$ENVFILE" | cut -d= -f2 || echo "$PORT")
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then say "Opening port $PORT_NOW (ufw)"; ufw allow "$PORT_NOW/tcp" >/dev/null; fi
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  say "Opening port $PORT_NOW (firewalld)"; firewall-cmd -q --permanent --add-port="$PORT_NOW/tcp" && firewall-cmd -q --reload
fi

say "Starting the server"
systemctl daemon-reload
systemctl enable -q openworld
systemctl restart openworld
for _ in $(seq 1 30); do [ -s "$DATA/admin-token" ] || grep -q '^ADMIN_TOKEN=' "$ENVFILE" && break; sleep 1; done

ADDR=$(grep -E '^PUBLIC_URL=' "$ENVFILE" | sed -E 's#^PUBLIC_URL=wss?://([^/:]+).*#\1#')
KEY=$(grep -E '^ADMIN_TOKEN=' "$ENVFILE" | cut -d= -f2- || true)
[ -n "$KEY" ] || KEY=$(cat "$DATA/admin-token" 2>/dev/null || echo "(see: journalctl -u openworld)")
echo
say "Done. Your server is running."
echo "   Dashboard:  http://${ADDR:-<server address>}:$PORT_NOW/admin"
echo "   Key:        $KEY"
echo "   Logs:       journalctl -u openworld -f"
echo "   Update:     run this script again"
echo "   If your provider has its own firewall (AWS, Oracle, Google Cloud…), open TCP $PORT_NOW there too."
