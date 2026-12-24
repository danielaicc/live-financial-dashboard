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

# On macOS with Homebrew Node 22, prefer it so better-sqlite3 matches the LaunchAgent ABI.
if [ "$(uname)" = Darwin ] && [ -x /opt/homebrew/opt/node@22/bin/node ]; then
  export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
fi

say() { printf '%s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }
version() { sed -n 's/^  "version": "\(.*\)",\{0,1\}$/\1/p' package.json | head -n1; }
upstream_url() {
  # Read parent repository URL from package.json so forks automatically pull releases
  # from the upstream project without needing a manual `git remote add upstream`.
  sed -n 's/.*"url"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' package.json | head -n1 | sed 's/^git+//'
}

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

fetch_src="$(upstream_url)"
if [ -z "$fetch_src" ]; then
  fetch_src="origin"
fi

say "Checking for updates..."
git fetch --quiet --no-tags "$fetch_src" +refs/heads/main:refs/remotes/pfd-upstream/main || die "Could not reach the download site. Check your internet connection and try again."

target=refs/remotes/pfd-upstream/main
label="the latest code"
if [ "$target_kind" = release ]; then
  newest=$(git ls-remote --tags --refs --sort=-v:refname "$fetch_src" 'v[0-9]*' 2>/dev/null | head -n1 | awk -F/ '{print $NF}')
  if [ -n "$newest" ]; then
    git fetch --quiet --no-tags --force "$fetch_src" "refs/tags/$newest:refs/tags/pfd-upstream-$newest"
    target="refs/tags/pfd-upstream-$newest"
    label="${newest#v}"
  fi
fi

have=$(version)
if git merge-base --is-ancestor "$target" HEAD; then
  say "You are up to date (version $have)."
  exit 0
fi

if [ "$mode" = check ]; then
  say "An update is available: $label (you have $have). Run ./update.sh to install it."
  exit 0
fi

before=$(git rev-parse HEAD)
if ! git merge --quiet --ff-only "$target" 2>/dev/null; then
  git_name="$(git config user.name 2>/dev/null || true)"
  git_email="$(git config user.email 2>/dev/null || true)"
  if ! git -c "user.name=${git_name:-Personal Finance Dashboard}" -c "user.email=${git_email:-dashboard@localhost}" merge --quiet --no-edit "$target" 2>/dev/null; then
    git merge --abort 2>/dev/null || true
    die "This copy has changes of its own that conflict with the update. Your files were left untouched. See 'If you changed the code' in docs/UPDATING.md."
  fi
fi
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
