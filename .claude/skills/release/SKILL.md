---
name: release
description: Cut an npm release for the structured-context project. Use when the user asks to cut a release, publish a new version, or run /release <major|minor|patch>.
---

## Task

Cut a **$ARGUMENTS** release (major, minor, or patch). Releases run in GitHub Actions (`.github/workflows/release.yml`), which runs CI checks, bumps `package.json` (plus `plugin/.claude-plugin/plugin.json` and schema metadata if needed), pushes the commit and tag to `main` atomically, publishes to npm with provenance, and creates the GitHub release.

1. Check whether local `main` has unpushed commits or uncommitted changes that should land first (`git status -sb`). If anything looks intended for this release, stop and check with the user.

2. Trigger the Release workflow on `main`:
   ```
   gh workflow run release.yml --ref main -f bump=$ARGUMENTS
   ```

3. Watch the workflow run to completion:
   ```
   sleep 5
   id=$(gh run list --workflow release.yml --branch main --event workflow_dispatch --limit 1 --json databaseId --jq '.[0].databaseId')
   gh run watch "$id" --exit-status
   ```
   If it fails, show the user `gh run view "$id" --log-failed`. For a transient failure after the tag is pushed, offer `gh run rerun "$id" --failed`. If the code needs a fix, fix it on `main` and cut a new patch release; never move or reuse a tag.

4. Fetch the new tag and wait for npm to serve the new version (polling for up to 5 minutes):
   ```
   git fetch origin main --tags
   v=$(git describe --tags --abbrev=0 origin/main | sed 's/^v//')
   for i in $(seq 20); do [ "$(npm view structured-context@$v version 2>/dev/null)" = "$v" ] && break; sleep 15; done
   npm view structured-context dist-tags
   ```
   If `latest` is not the new version after 5 minutes, stop and tell the user.

5. Update the global install and smoke test it:
   ```
   bun add -g structured-context@latest
   sctx --version
   sctx plugins >/dev/null && sctx docs concepts >/dev/null && echo ok
   ```
   `sctx --version` must print the new version. Report the results to the user. If the installed CLI fails, tell the user to deprecate the version (`npm deprecate structured-context@<version> "<reason>"`) and fix forward with a patch release.
