#!/usr/bin/env bash
# Brings a copy of this repository (made by the Deploy to Cloudflare button, or
# a fork) up to the newest release. Run by .github/workflows/sync-upstream-pr.yml
# inside the copy, which fetches the newest version of this script first. So a
# fix here reaches every copy, while the workflow file itself never changes.
#
# Two things shape how it works:
# - GitHub does not let a workflow push changes to workflow files, so the
#   copy keeps its own .github/workflows.
# - The button makes a copy without our history, and a copy may have version
#   tags of its own. So it compares with the release the copy is on (from
#   package.json) and never with the copy's tags or a shared history.
#
# Settings: TARGET_MODE release|main, APPLY_MODE pr|direct, BASE_BRANCH.
set -euo pipefail
shopt -s inherit_errexit # A failure inside $(...) stops the update too.

UPSTREAM_URL="${UPSTREAM_URL:-https://github.com/danielaicc/live-financial-dashboard.git}"
TARGET_MODE="${TARGET_MODE:-release}"
APPLY_MODE="${APPLY_MODE:-pr}"
BASE_BRANCH="${BASE_BRANCH:-main}"
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
SYNC_BRANCH=chore/sync-upstream
WORKFLOWS=.github/workflows
RELEASES=https://github.com/danielaicc/live-financial-dashboard/releases

stop() {
  echo "::error::$1"
  echo "### The update did not go in"$'\n\n'"$1" >> "$SUMMARY"
  exit 1
}
version_at() { git show "$1:package.json" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version'; }

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
# Our tags get a place of their own: the copy may have different ones by the same name.
git fetch --quiet --no-tags "$UPSTREAM_URL" \
  '+refs/heads/main:refs/remotes/upstream/main' '+refs/tags/v*:refs/upstream-tags/v*'

HAVE=$(version_at HEAD)
if [ "$TARGET_MODE" = main ]; then
  TARGET=refs/remotes/upstream/main
  LABEL="latest upstream main"
  RELEASE_URL=$RELEASES
else
  TARGET=$(git for-each-ref --merged refs/remotes/upstream/main --sort=-v:refname --format='%(refname)' 'refs/upstream-tags/v[0-9]*' | head -n1)
  [ -n "$TARGET" ] || stop "No release was found to update to."
  LABEL=${TARGET##*/}
  RELEASE_URL=$RELEASES/tag/$LABEL
  if [ "$(printf '%s\n' "${LABEL#v}" "$HAVE" | sort -V | tail -n1)" = "$HAVE" ]; then
    echo "Already up to date: this copy is on v$HAVE and the newest release is $LABEL."
    exit 0
  fi
fi

# What the copy started from: the release it is on, or a newer shared commit.
START=$(git rev-parse --quiet --verify "refs/upstream-tags/v$HAVE^{commit}" || true)
SHARED=$(git merge-base HEAD "$TARGET" 2>/dev/null || true)
if [ -n "$SHARED" ] && { [ -z "$START" ] || git merge-base --is-ancestor "$START" "$SHARED"; }; then START=$SHARED; fi
[ -n "$START" ] || stop "This copy says it is version $HAVE, which is not one of our releases, so the changes cannot be worked out."

# The same commit, but with the copy's own workflow files.
with_own_workflows() {
  local index tree
  index=$(mktemp -u)
  GIT_INDEX_FILE=$index git read-tree "$1"
  GIT_INDEX_FILE=$index git rm -r -q -f --cached --ignore-unmatch -- "$WORKFLOWS"
  if git rev-parse --quiet --verify "HEAD:$WORKFLOWS" >/dev/null; then
    GIT_INDEX_FILE=$index git read-tree --prefix="$WORKFLOWS/" "HEAD:$WORKFLOWS"
  fi
  tree=$(GIT_INDEX_FILE=$index git write-tree)
  rm -f "$index"
  git commit-tree "$tree" -m "$1"
}

FROM=$(with_own_workflows "$START")
TO=$(with_own_workflows "$TARGET")
if ! MERGED=$(git merge-tree --write-tree --name-only --no-messages --merge-base="$FROM" HEAD "$TO"); then
  stop "$LABEL changes files that were also changed in this copy: $(echo "$MERGED" | tail -n +2 | sort -u | paste -sd, | sed 's/,/, /g'). Merge it by hand, or undo your changes to these files and run this again. Nothing was changed."
fi
if [ "$MERGED" = "$(git rev-parse 'HEAD^{tree}')" ]; then
  echo "Already up to date with $LABEL."
  exit 0
fi

# Keep the shared history where there is one and GitHub will accept it.
PARENTS=(-p HEAD)
if [ -n "$SHARED" ] && [ -z "$(git rev-list -n1 "HEAD..$TARGET" -- "$WORKFLOWS")" ]; then PARENTS+=(-p "$TARGET"); fi
COMMIT=$(git commit-tree "$MERGED" "${PARENTS[@]}" -m "Update dashboard from v$HAVE to $LABEL")
git checkout --quiet -B "$SYNC_BRANCH" "$COMMIT"

npm ci --no-audit --no-fund
npm run cf:build

if [ "$APPLY_MODE" = direct ]; then
  if git push origin "$SYNC_BRANCH:$BASE_BRANCH"; then
    echo "Updated $BASE_BRANCH to $LABEL." | tee -a "$SUMMARY"
    exit 0
  fi
  echo "$BASE_BRANCH does not accept a direct update, so opening a pull request instead."
fi

git fetch origin "+refs/heads/$SYNC_BRANCH:refs/remotes/origin/$SYNC_BRANCH" 2>/dev/null || true
git push --force-with-lease origin "$SYNC_BRANCH"

TITLE="Update dashboard to $LABEL"
BODY="Updates this copy from **v$HAVE** to **$LABEL**.

- What is new: $RELEASE_URL
- \`npm run cf:build\` passes.
- Merging this starts your Cloudflare or Railway deploy. Your data and settings stay as they are.
- The files in \`$WORKFLOWS\` stay as they are in this copy, because GitHub does not let an update like this change them."

EXISTING=$(gh pr list --head "$SYNC_BRANCH" --state open --json number --jq '.[0].number' 2>/dev/null || true)
if [ -n "$EXISTING" ]; then
  gh pr edit "$EXISTING" --title "$TITLE" --body "$BODY"
elif ! gh pr create --base "$BASE_BRANCH" --head "$SYNC_BRANCH" --title "$TITLE" --body "$BODY"; then
  COMPARE_URL="https://github.com/${GITHUB_REPOSITORY:-}/compare/$BASE_BRANCH...$SYNC_BRANCH?expand=1"
  {
    echo "### $LABEL is ready: one more click"
    echo
    echo "GitHub does not let this workflow open pull requests here, so [open it yourself]($COMPARE_URL), then merge it."
    echo
    echo "To skip this step next time: **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**."
  } >> "$SUMMARY"
  echo "Open the pull request here: $COMPARE_URL"
fi
