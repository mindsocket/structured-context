#!/usr/bin/env bash
# Runs the review check for the repo holding the hook's cwd: the session's checkout, or a
# subagent's own worktree on SubagentStop. Where cwd is a folder above several checkouts,
# each git checkout directly under it gets the check. The hook's cwd follows the session's
# shell, which can move into another repo the session reads or writes; a cwd outside the
# project directory falls back to the project directory, so only the project's repos are checked.
#
# The diff can hold work from another session, which this session must leave alone. So the
# check blocks only the first stop: on the stop after it (stop_hook_active) the hook lets the
# session end, and pre-push still blocks the unreviewed additions.
set -uo pipefail

check="$(dirname "$0")/review-check.sh"

# Without jq the hook stays in the directory Claude Code ran it from and blocks every stop.
input="$(cat)"
[ "$(jq -r '.stop_hook_active // false' <<<"$input" 2>/dev/null)" = "true" ] && exit 0
cwd="$(jq -r '.cwd // empty' <<<"$input" 2>/dev/null)"
project="${CLAUDE_PROJECT_DIR:-}"
if [ -n "$project" ] && [[ "${cwd%/}/" != "${project%/}/"* ]]; then
  cwd="$project"
fi
[ -n "$cwd" ] && cd "$cwd" 2>/dev/null

status=0
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  bash "$check"
  status=$?
else
  for dir in */; do
    [ -e "$dir.git" ] || continue
    (cd "$dir" && bash "$check")
    [ $? -eq 2 ] && status=2
  done
fi

if [ "$status" -eq 2 ]; then
  echo "Review only additions this session made. If it made none of them, change nothing: tell the user they are unreviewed and stop." >&2
fi
exit "$status"
