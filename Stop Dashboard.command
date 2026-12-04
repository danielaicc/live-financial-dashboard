#!/usr/bin/env bash
# Double-click stopper for macOS (and Linux).
set -uo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/Start Dashboard.command" --stop "$@"
