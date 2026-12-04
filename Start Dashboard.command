#!/usr/bin/env bash
# Double-click starter for macOS (and Linux).
# Finds Node.js 22 or newer in the usual install locations and runs the
# launcher, which installs required files on first run, starts the dashboard,
# waits until it is ready, and opens it in your browser.
set -uo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

open_url() {
  local url="$1"
  if [ -n "${START_DASHBOARD_NO_OPEN:-}" ]; then
    return 0
  fi
  if command -v open >/dev/null 2>&1; then
    open "$url" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$url" >/dev/null 2>&1 || true
  fi
}

pause_if_interactive() {
  if [ -t 0 ]; then
    echo ""
    read -r -p "Press Enter to close this window..." _ || true
  fi
}

node_major() {
  local bin="$1"
  "$bin" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
}

node_version() {
  local bin="$1"
  "$bin" -p 'process.versions.node' 2>/dev/null || echo "unknown"
}

FOUND_NODE=""
FOUND_OLD_VERSION=""

try_node() {
  local bin="$1"
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  local major
  major="$(node_major "$bin")"
  if [ "$major" -ge 22 ] 2>/dev/null; then
    FOUND_NODE="$bin"
    return 0
  fi
  if [ -z "$FOUND_OLD_VERSION" ] && [ "$major" -gt 0 ] 2>/dev/null; then
    FOUND_OLD_VERSION="$(node_version "$bin")"
  fi
  return 1
}

CANDIDATES=()
if [ -n "${START_DASHBOARD_NODE_PATHS+x}" ]; then
  # Test override: colon-separated list of candidate Node binaries.
  IFS=':' read -r -a CANDIDATES <<< "$START_DASHBOARD_NODE_PATHS"
else
  # 1. Check PATH and standard macOS / Linux Node.js install locations.
  if command -v node >/dev/null 2>&1; then
    CANDIDATES+=("$(command -v node)")
  fi
  CANDIDATES+=(
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
    "/opt/local/bin/node"
    "/home/linuxbrew/.linuxbrew/bin/node"
    "$HOME/.volta/bin/node"
    "$HOME/.asdf/shims/node"
    "$HOME/.local/share/mise/shims/node"
  )

  # 2. Check version managers (nvm, fnm), newest versions first.
  shopt -s nullglob
  NVM_NODES=("$HOME/.nvm/versions/node/"*/bin/node)
  FNM_NODES_LINUX=("$HOME/.local/share/fnm/node-versions/"*/installation/bin/node)
  FNM_NODES_MAC=("$HOME/Library/Application Support/fnm/node-versions/"*/installation/bin/node)
  shopt -u nullglob

  for ((i=${#NVM_NODES[@]}-1; i>=0; i--)); do CANDIDATES+=("${NVM_NODES[$i]}"); done
  for ((i=${#FNM_NODES_MAC[@]}-1; i>=0; i--)); do CANDIDATES+=("${FNM_NODES_MAC[$i]}"); done
  for ((i=${#FNM_NODES_LINUX[@]}-1; i>=0; i--)); do CANDIDATES+=("${FNM_NODES_LINUX[$i]}"); done
fi

for cand in ${CANDIDATES[@]+"${CANDIDATES[@]}"}; do
  if try_node "$cand"; then
    break
  fi
done

if [ -z "$FOUND_NODE" ]; then
  echo ""
  if [ -n "$FOUND_OLD_VERSION" ]; then
    echo "Problem: This computer has Node.js $FOUND_OLD_VERSION, but the dashboard needs Node.js 22 or newer."
    echo "What to do: Download and install Node.js 22 or newer from https://nodejs.org, then double-click Start Dashboard again."
  else
    echo "Problem: Node.js is not installed on this computer."
    echo "What to do: Download and install Node.js 22 or newer from https://nodejs.org, then double-click Start Dashboard again."
  fi
  echo ""
  echo "Opening https://nodejs.org in your browser..."
  open_url "https://nodejs.org"
  pause_if_interactive
  exit 1
fi

# Make sure npm next to the chosen Node binary is first on PATH.
NODE_DIR="$(dirname "$FOUND_NODE")"
export PATH="$NODE_DIR:$PATH"

"$FOUND_NODE" "$DIR/src/cli/launch.js" "$@"
STATUS=$?

if [ "$STATUS" -ne 0 ]; then
  pause_if_interactive
  exit "$STATUS"
fi

ONE_SHOT=0
for arg in "$@"; do
  case "$arg" in
    --stop|--status|--autostart-on|--autostart-off|--autostart-status|--check-docker)
      ONE_SHOT=1
      ;;
  esac
done

echo ""
if [ "$ONE_SHOT" -eq 1 ]; then
  echo "You can close this window."
else
  echo "You can close this window; the dashboard stays running in the background."
fi
pause_if_interactive
