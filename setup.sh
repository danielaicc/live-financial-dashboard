#!/usr/bin/env bash
# One-time setup (Docker and developer path). Run it from this folder:  ./setup.sh
# It creates your private .env file, makes a strong password, optionally
# saves your Plaid keys, checks that Docker is running or Node 22+ is ready,
# and offers to start the dashboard and open it in your browser.
# Safe to run again: it never overwrites a value you already have.
set -euo pipefail
cd "$(dirname "$0")"

ENV_FILE=.env
say() { printf '%s\n' "$*"; }

get() {
  local raw
  raw=$(grep -E "^$1=" "$ENV_FILE" 2>/dev/null | head -n1 | cut -d= -f2- || true)
  # Strip inline # comments from unquoted values.
  raw="${raw%%#*}"
  printf '%s' "$raw" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'
}
put() { # put KEY VALUE: replace the KEY= line (commented or not), or add it
  local key=$1 value=$2 tmp
  tmp=$(mktemp)
  if grep -qE "^#? ?$key=" "$ENV_FILE"; then
    awk -v k="$key" -v v="$value" '
      !done && $0 ~ "^#? ?" k "=" { print k "=" v; done = 1; next } { print }' "$ENV_FILE" > "$tmp"
  else
    cat "$ENV_FILE" > "$tmp"
    printf '%s=%s\n' "$key" "$value" >> "$tmp"
  fi
  cat "$tmp" > "$ENV_FILE"
  rm -f "$tmp"
}

open_url() {
  local url="$1"
  if command -v open >/dev/null 2>&1; then
    open "$url" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$url" >/dev/null 2>&1 || true
  fi
}

wait_for_healthz() {
  local port="$1"
  local url="http://127.0.0.1:${port}/healthz"
  local deadline=$((SECONDS + 60))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if command -v curl >/dev/null 2>&1; then
      if curl -fsS --max-time 2 "$url" 2>/dev/null | grep -q '"personal-finance-dashboard"'; then
        return 0
      fi
    elif command -v node >/dev/null 2>&1; then
      if node -e 'fetch(`http://127.0.0.1:${process.argv[1]}/healthz`).then(r=>r.ok?r.json():null).then(b=>process.exit(b&&b.ok&&b.app==="personal-finance-dashboard"?0:1)).catch(()=>process.exit(1))' "$port" 2>/dev/null; then
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

if [ ! -f "$ENV_FILE" ]; then
  cp .env.example "$ENV_FILE"
  say "Created .env (your private settings; it is never uploaded)."
fi
chmod 600 "$ENV_FILE"

# A password that is easy to type and impossible to guess: 5 groups of 5.
if [ -z "$(get APP_PASSWORD)" ]; then
  raw=$(LC_ALL=C tr -dc 'abcdefghjkmnpqrstuvwxyz23456789' < /dev/urandom | head -c 25 || true)
  password=$(printf '%s' "$raw" | sed 's/.\{5\}/&-/g; s/-$//')
  put APP_PASSWORD "$password"
  say ""
  say "Your dashboard password (save it in your password manager now):"
  say ""
  say "    $password"
  say ""
  say "You need it to open the dashboard from another device, in Docker, and to connect AI apps."
fi

# Plaid keys are optional. Typed here, they go straight into .env on this computer.
if [ -z "$(get PLAID_CLIENT_ID)" ] && [ -t 0 ]; then
  say ""
  say "Plaid links your banks so they sync by themselves. It is optional:"
  say "press Enter twice to skip and use bank files (CSV) only. You can add keys later."
  say "Free keys: https://dashboard.plaid.com/developers/keys  (guide: docs/PLAID.md)"
  read -r -p "Plaid client_id: " client_id || true
  if [ -n "${client_id:-}" ]; then
    read -r -s -p "Plaid Sandbox secret (hidden as you paste): " secret || true
    say ""
    if [ -n "${secret:-}" ]; then
      put PLAID_CLIENT_ID "$client_id"
      put PLAID_SECRET "$secret"
      say "Saved. The app starts in Sandbox (test banks). docs/PLAID.md explains going live."
    else
      say "No secret entered, so Plaid was left off."
    fi
  fi
fi

# Check prerequisites: Docker running, and/or Node.js 22+.
DOCKER_READY=0
DOCKER_STOPPED=0
if command -v docker >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1; then
    DOCKER_READY=1
  else
    DOCKER_STOPPED=1
  fi
fi

NODE_READY=0
NODE_OLD_VERSION=""
if command -v node >/dev/null 2>&1; then
  node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  if [ "$node_major" -ge 22 ] 2>/dev/null; then
    NODE_READY=1
  elif [ "$node_major" -gt 0 ] 2>/dev/null; then
    NODE_OLD_VERSION=$(node -p 'process.versions.node' 2>/dev/null || echo "unknown")
  fi
fi

PORT_NUM="${PORT:-$(get PORT)}"
PORT_NUM="${PORT_NUM:-3000}"

say ""
# Only emit a single Problem/What to do block when neither runtime is ready.
if [ "$DOCKER_READY" -eq 0 ] && [ "$NODE_READY" -eq 0 ]; then
  if [ "$DOCKER_STOPPED" -eq 1 ]; then
    say "Problem: Docker is installed, but Docker Desktop is not running."
    say "What to do: Open Docker Desktop, wait until it says it is running, and run ./setup.sh again."
  elif [ -n "$NODE_OLD_VERSION" ]; then
    say "Problem: This computer has Node.js $NODE_OLD_VERSION, but the dashboard needs Node.js 22 or newer."
    say "What to do: Download and install Node.js 22 or newer from https://nodejs.org, then run ./setup.sh again."
  else
    say "Problem: Neither Node.js 22+ nor Docker is installed on this computer."
    say "What to do: Download and install Node.js 22 or newer from https://nodejs.org, then run ./setup.sh again."
  fi
  exit 1
fi

start_with_docker() {
  say "Starting the dashboard with Docker..."
  docker compose up -d --build
  say "Waiting for the dashboard to answer on http://localhost:${PORT_NUM}..."
  if ! wait_for_healthz "$PORT_NUM"; then
    say ""
    say "Problem: The dashboard did not answer within 60 seconds."
    say "What to do: Run \"docker compose logs\" to see why it stopped, then try again."
    exit 1
  fi
  say "Personal Finance Dashboard is running at http://localhost:${PORT_NUM}"
  open_url "http://localhost:${PORT_NUM}"
}

start_with_node() {
  node src/cli/launch.js
}

if [ -t 0 ]; then
  choice=""
  if [ "$DOCKER_READY" -eq 1 ] && [ "$NODE_READY" -eq 1 ]; then
    say "Setup done. Start the dashboard now?"
    say "  [1] With Node.js (runs directly on this computer)"
    say "  [2] With Docker (runs in a container with password sign-in)"
    say "  [3] Not now"
    read -r -p "Choose 1, 2 or 3 [1]: " choice || true
    case "${choice:-1}" in
      1) start_with_node ;;
      2) start_with_docker ;;
      *) say "Run \"node src/cli/launch.js\" or \"docker compose up -d --build\" when you are ready." ;;
    esac
  elif [ "$DOCKER_READY" -eq 1 ]; then
    read -r -p "Setup done. Start the dashboard with Docker now? [Y/n]: " choice || true
    case "${choice:-y}" in
      [Nn]*) say "Run \"docker compose up -d --build\" when you are ready." ;;
      *) start_with_docker ;;
    esac
  else
    read -r -p "Setup done. Start the dashboard with Node.js now? [Y/n]: " choice || true
    case "${choice:-y}" in
      [Nn]*) say "Run \"node src/cli/launch.js\" when you are ready." ;;
      *) start_with_node ;;
    esac
  fi
else
  say "Setup done. Start the dashboard one of these ways:"
  say ""
  if [ "$DOCKER_READY" -eq 1 ]; then
    say "  With Docker:     docker compose up -d --build"
  fi
  if [ "$NODE_READY" -eq 1 ]; then
    say "  With Node.js:    node src/cli/launch.js"
  fi
  say ""
  say "Then open http://localhost:${PORT_NUM}"
fi
say "More ways to host it (phone access, a server, tunnels): docs/HOSTING.md"
