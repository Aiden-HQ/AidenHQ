# Installs each touched package's dependencies from its lockfile (bun.lock: Bun, package-lock.json: npm), then runs the repo's `aidenhq:fast-check` script (Bun when the repo has a bun.lock).
OUT=$(dirname "$(dirname "$(readlink -f "$0")")")
. "$OUT/recipe/history.sh"
git ls-files -- ':(glob)**/bun.lock' ':(glob)**/package-lock.json' | while IFS= read -r lock; do
  d=$(dirname "$lock")
  git diff --quiet "$AIDENHQ_BASE" HEAD -- "$d" && continue
  case "$lock" in
    bun.lock|*/bun.lock) echo "bun install in $d"; (cd "$d" && bun install --frozen-lockfile --ignore-scripts) || exit 1 ;;
    *) echo "npm ci in $d"; (cd "$d" && npm ci) || exit 1 ;;
  esac
done || exit 1
if [ -n "$(git ls-files -- ':(glob)**/bun.lock')" ]; then bun run --silent aidenhq:fast-check; else npm run --silent aidenhq:fast-check; fi
