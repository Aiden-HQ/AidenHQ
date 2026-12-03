#!/usr/bin/env bash
# Whether the change touches the AI reviewer's code (REVIEWER_CODE in evalgate.ts, the one list), read from the PR's base (main for
# a merge train) so a PR can't take itself off it; a push to main reads its own. Also the reviewer-eval job's cache key: every file
# of the one list by object id, at the head (the reviewer judged) and at the judging commit (the harness and cases the job takes
# from it), as evalgate.ts's reviewerAt. Writes `eval` and `eval_key` to $GITHUB_OUTPUT. Env: HEAD_SHA, RUNNER_TEMP.
set -euo pipefail
here=$(dirname "$0")
base=$(bash "$here/base.sh")
[ -n "$base" ] || base=$(git hash-object -t tree /dev/null) # no base to diff: the empty tree, so everything counts as changed
src=$(bash "$here/base.sh" trusted)
gate="$RUNNER_TEMP/evalgate.ts"
# a base without it takes main's, never the head's
if [ -z "$src" ]; then cp modules/github/service/src/evalgate.ts "$gate"
elif ! git show "$src:modules/github/service/src/evalgate.ts" > "$gate" 2>/dev/null; then git show "origin/main:modules/github/service/src/evalgate.ts" > "$gate" || exit 1; fi
# NUL-separated and unquoted, so a path with an odd character can't drop out of either.
git -c core.quotePath=false diff --name-only -z "$base" "$HEAD_SHA" > "$RUNNER_TEMP/changed"
git -c core.quotePath=false ls-tree -r -z --full-tree "$HEAD_SHA" > "$RUNNER_TEMP/head.tree"
git -c core.quotePath=false ls-tree -r -z --full-tree "${src:-$HEAD_SHA}" > "$RUNNER_TEMP/judge.tree"
node "$here/eval-key.ts" "$gate"
