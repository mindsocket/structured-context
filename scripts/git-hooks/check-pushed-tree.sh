#!/usr/bin/env bash
# Runs lint, typecheck and the unit and hook-unit suites against the commits being
# pushed rather than the working tree, so uncommitted work in progress can neither
# mask a problem nor block a good push.
#
# The checks run in a detached worktree at HEAD, created in a temp directory, with
# node_modules symlinked in. A linked worktree nested inside the main checkout (e.g.
# .claude/worktrees/*) has no node_modules of its own, so fall back to the main
# checkout's.
#
# Lefthook does not forward git's pre-push stdin, so the pushed ref is taken as
# HEAD. Pushing a ref other than the current branch checks HEAD instead.
set -uo pipefail

root="$(git rev-parse --show-toplevel)" || exit 1
cd "$root" || exit 1

tmp="$(mktemp -d)"
wt="$tmp/pushed-tree"
cleanup() {
  git -C "$root" worktree remove --force "$wt" >/dev/null 2>&1
  git -C "$root" worktree prune >/dev/null 2>&1
  rm -rf "$tmp"
}
trap cleanup EXIT

if ! git worktree add --detach "$wt" HEAD >/dev/null 2>&1; then
  echo "could not create a worktree for the pushed commits; skipping checks"
  exit 0
fi

modules="$root/node_modules"
if [ ! -d "$modules" ]; then
  main_root="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
  modules="$main_root/node_modules"
fi
if [ ! -d "$modules" ]; then
  echo "no node_modules found (run bun install); skipping checks"
  exit 0
fi
# A stale node_modules (installed before a lockfile change) fails or passes with
# tool versions the pushed code doesn't expect. Refresh it first; a no-op install
# costs well under a second.
if ! bun install --frozen-lockfile >/dev/null 2>&1; then
  echo "bun install --frozen-lockfile failed; fix dependencies before pushing"
  exit 1
fi

ln -s "$modules" "$wt/node_modules"
cd "$wt" || exit 1

status=0
echo "checking $(git rev-parse --short HEAD), not the working tree"

# Run the four read-only checks in parallel, buffering each log so output stays readable.
names=(lint typecheck test test:hook)
pids=()
for name in "${names[@]}"; do
  bun run "$name" >"$tmp/$name.log" 2>&1 &
  pids+=($!)
done

for i in "${!names[@]}"; do
  name="${names[$i]}"
  if ! wait "${pids[$i]}"; then
    echo "--- $name failed ---"
    cat "$tmp/$name.log"
    status=1
  fi
done

exit "$status"
