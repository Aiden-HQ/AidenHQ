#!/usr/bin/env bash
# The commit a change is judged against, from the run's own refs (checkout depth 2: a PR's merge commit and both its parents).
# The diff base: a pull request's is main now (the merge commit's first parent; the payload's base.sha goes stale as main moves),
# a merge train's is main, a push to main's is the commit it replaced. Only for choosing what to test: the commit a check's own code
# is read from (the scanner, the eval harness, the promtool image's file) is resolved inline in ci.yml from the base, never by a
# script from the checkout.
# Prints nothing when there is no usable base (a new branch or a force push has none, a base the checkout lacks): callers treat
# that as "everything changed".
set -euo pipefail
case "${GITHUB_REF:-}" in
  refs/heads/merge-train/*) base=$(git rev-parse -q --verify origin/main || true) ;;
  refs/heads/main) base="${PUSH_BEFORE:-}" ;;
  *) base=$(git rev-parse HEAD^1) ;;
esac
if [ -n "$base" ] && ! [[ "$base" =~ ^0+$ ]] && git cat-file -e "$base^{commit}" 2>/dev/null; then echo "$base"; fi
