#!/bin/bash
# Mandatory code review verdict for a PR at its current head: the `aidenhq/review` commit status the code-review module sets on
# that exact head (core/modules/code-review/src/status.ts), read with gh. The status is the module's own word: the same verdict
# the merge rule reads. A status on another sha is no verdict for this head. Usage: verdict.sh <pr> [repo]
# Exit 0 only on pass. Line 1 keeps the legacy shape (`#<pr> @ <head8>: 200 pass`): merge-sweep.sh greps "200 pass".
PR=$1; REPO=${2:-Aiden-HQ/AidenHQ}
HEAD=$(gh pr view "$PR" -R "$REPO" --json headRefOid -q .headRefOid) || exit 2
[ -n "$HEAD" ] || exit 2
S=$(gh api "repos/$REPO/commits/$HEAD/statuses?per_page=100" --jq '[.[]|select(.context=="aidenhq/review")][0] // empty | "\(.state)\t\(.description)"') || { echo "unreachable: gh could not read the statuses"; exit 1; }
STATE=${S%%$'\t'*}; WHY=${S#*$'\t'}
H8=${HEAD:0:8}
case "$STATE" in
  success) echo "#$PR @ $H8: 200 pass"; [ -n "$WHY" ] && echo " - $WHY"; exit 0 ;;
  failure|error) echo "#$PR @ $H8: 200 fail"; echo " - $WHY"; exit 1 ;;
  pending) echo "#$PR @ $H8: 200 wait"; echo " - $WHY"; exit 1 ;;
  *) echo "#$PR @ $H8: 200 wait"; echo " - no aidenhq/review status on this head yet (the repo is not gated, or the review has not been announced)"; exit 1 ;;
esac
