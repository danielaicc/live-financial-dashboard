#!/usr/bin/env bash
# One-time setup. Run it from this folder:   ./setup.sh
# It creates your private .env file, makes a strong password, optionally
# saves your Plaid keys, and tells you how to start the app.
# Safe to run again: it never overwrites a value you already have.
set -euo pipefail
cd "$(dirname "$0")"

ENV_FILE=.env
say() { printf '%s\n' "$*"; }

get() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | head -n1 | cut -d= -f2- || true; }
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

say ""
say "Setup done. Start the dashboard one of these ways:"
say ""
if command -v docker >/dev/null 2>&1; then
  say "  With Docker:     docker compose up -d --build"
fi
if command -v node >/dev/null 2>&1; then
  say "  With Node.js:    npm install && npm start"
fi
if ! command -v docker >/dev/null 2>&1 && ! command -v node >/dev/null 2>&1; then
  say "  First install Docker (https://docs.docker.com/get-docker/) or Node.js 20+ (https://nodejs.org)."
  say "  Then:  docker compose up -d --build     or     npm install && npm start"
fi
say ""
say "Then open http://localhost:3000"
say "More ways to host it (phone access, a server, tunnels): docs/HOSTING.md"
