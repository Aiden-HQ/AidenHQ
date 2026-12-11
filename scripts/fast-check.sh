#!/bin/sh
# The fast check (`bun run aidenhq:fast-check`), an agent's own loop before a push: typechecks core when touched and installed (CI covers the rest), then lints.
base=${AIDENHQ_BASE:-$(git merge-base origin/main HEAD 2>/dev/null)}
[ -n "$base" ] && export AIDENHQ_BASE="$base"
changed=$( { git diff --name-only "$base" HEAD 2>/dev/null; git diff --name-only HEAD 2>/dev/null; } )
status=0
for pkg in core; do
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
