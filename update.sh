#!/usr/bin/env bash
# Updates this copy of the dashboard to the newest release.
#
#   ./update.sh            update to the newest release
#   ./update.sh --check    only say whether an update is available
#   ./update.sh --latest   update to the very latest code, released or not
#
# Your .env settings and your data are never touched by the download. If the
# new version changes the database, the app saves a backup copy first
# (data/backups). See docs/UPDATING.md.
set -euo pipefail
cd "$(dirname "$0")"

say() { printf '%s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }
version() { sed -n 's/^  "version": "\(.*\)",\{0,1\}$/\1/p' package.json | head -n1; }

mode=update
target_kind=release
for arg in "$@"; do
  case "$arg" in
    --check) mode=check ;;
    --latest) target_kind=latest ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $arg (try ./update.sh --help)" ;;
  esac
done

command -v git >/dev/null 2>&1 || die "git is needed to update. Install it, or download a fresh copy (docs/UPDATING.md)."
[ -d .git ] || die "This folder was not downloaded with git, so it cannot update itself. See 'Without git' in docs/UPDATING.md."
[ "$(git rev-parse --abbrev-ref HEAD)" != "HEAD" ] || die "This copy is not on a branch. Run: git checkout main   and then ./update.sh again."
if ! git diff --quiet || ! git diff --cached --quiet; then
  die "Some of the app's own files were changed here, so updating could overwrite your edits:
$(git status --short --untracked-files=no | sed 's/^/  /')
Undo them with 'git checkout -- .' or see 'If you changed the code' in docs/UPDATING.md."
fi

say "Checking for updates..."
git fetch --quiet --tags origin main || die "Could not reach the download site. Check your internet connection and try again."

target=origin/main
if [ "$target_kind" = release ]; then
  newest=$(git tag --merged origin/main --list 'v[0-9]*' --sort=-v:refname | head -n1)
  [ -z "$newest" ] || target=$newest
fi

have=$(version)
if git merge-base --is-ancestor "$target" HEAD; then
  say "You are up to date (version $have)."
  exit 0
fi
label=${target#v}
[ "$target" != origin/main ] || label="the latest code"

if [ "$mode" = check ]; then
  say "An update is available: $label (you have $have). Run ./update.sh to install it."
  exit 0
fi

before=$(git rev-parse HEAD)
git merge --quiet --ff-only "$target" 2>/dev/null || die "This copy has changes of its own that the update cannot be placed on top of. See 'If you changed the code' in docs/UPDATING.md."
say "Downloaded version $(version) (you had $have)."

undo_hint() {
  say ""
  say "The update did not finish. Your data and settings are untouched."
  say "Fix the problem above and run ./update.sh again, or go back to the version you had with:"
  say "  git reset --hard $before"
}
trap undo_hint ERR

restarted=0
if command -v docker >/dev/null 2>&1 && [ -n "$(docker compose ps -a -q dashboard 2>/dev/null || true)" ]; then
  say "Rebuilding and restarting the Docker container..."
  docker compose up -d --build
  restarted=1
fi
if [ -d node_modules ]; then
  command -v npm >/dev/null 2>&1 || die "Node.js (npm) was not found, so the new version's parts could not be installed."
  say "Installing the new version's parts..."
  npm ci --omit=dev --no-audit --no-fund >/dev/null
  if [ "$(uname)" = Darwin ] && node src/cli/service.js status 2>/dev/null | grep -q '^Running'; then
    node src/cli/service.js restart
    restarted=1
  fi
fi
trap - ERR

say ""
if [ "$restarted" = 1 ]; then
  say "Done. Version $(version) is running. Reload the dashboard in your browser."
else
  say "Done. Version $(version) is installed. Restart the app to use it:"
  say "  stop it (Control C in its window), then run: npm start"
  say "  (or, with Docker: docker compose up -d --build)"
fi
