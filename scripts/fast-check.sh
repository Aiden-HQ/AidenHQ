#!/bin/sh
# The fast check, run as a check job (kernel/src/checkjobs.ts) before a push or PR card: typechecks each touched package that has node_modules (others are skipped; CI covers them).
base=${AIDENHQ_BASE:-$(git merge-base origin/main HEAD 2>/dev/null)}
[ -n "$base" ] && export AIDENHQ_BASE="$base"
changed=$( { git diff --name-only "$base" HEAD 2>/dev/null; git diff --name-only HEAD 2>/dev/null; } )
status=0
for pkg in kernel services/board core; do
  printf '%s\n' "$changed" | grep -q "^$pkg/" || continue
  if [ ! -d "$pkg/node_modules" ]; then
    echo "skipped $pkg: its dependencies aren't installed"
    continue
  fi
  echo "typecheck $pkg"
  (cd "$pkg" && bun run --silent typecheck) || status=1
done
if [ -d node_modules ]; then
  echo "lint"
  bun run --silent lint || status=1
else
  echo "skipped lint: the root dependencies aren't installed"
fi
exit $status
