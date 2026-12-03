#!/usr/bin/env bash
# The commit a change is judged against, from the run's own refs (checkout depth 2: a PR's merge commit and both its parents).
#   base.sh           the diff base: a pull request's is main now (the merge commit's first parent; the payload's base.sha goes
#                     stale as main moves), a merge train's is main, a push to main's is the commit it replaced.
#   base.sh trusted   where the checks' own code is read from (the scanner, the eval gate): the same, but a push to main runs its
#                     own tree, so it prints nothing.
# Prints nothing when there is no usable base (a new branch or a force push has none, a base the checkout lacks): callers treat
# that as "everything changed".
set -euo pipefail
case "${GITHUB_REF:-}" in
  refs/heads/merge-train/*) base=$(git rev-parse origin/main) ;;
  refs/heads/main) base="${PUSH_BEFORE:-}"; [ "${1:-}" = trusted ] && base="" ;;
  *) base=$(git rev-parse HEAD^1) ;;
esac
if [ -n "$base" ] && ! [[ "$base" =~ ^0+$ ]] && git cat-file -e "$base^{commit}" 2>/dev/null; then echo "$base"; fi
