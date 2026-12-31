#!/usr/bin/env bash
# Copies the app out of a .dmg, checks its signature is intact (macOS calls an
# app with a broken or missing signature "damaged"), and opens it.
#   bash scripts/open-mac-dmg.sh path/to/app.dmg
set -euo pipefail
dmg=$1
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
mount="$work/mount"
mkdir "$mount"
hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$mount"
trap 'hdiutil detach "$mount" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
app="$work/Personal Finance Dashboard.app"
ditto "$mount/Personal Finance Dashboard.app" "$app"
codesign --verify --deep --strict --verbose=2 "$app"
codesign --display --verbose=2 "$app"
node "$here/smoke-test.mjs" "$app/Contents/MacOS/Personal Finance Dashboard"
