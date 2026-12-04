# Runs what the product's CI runs, from copies the change can't edit: secret scan (gitleaks, base's .gitleaks.toml) and supply-chain checks (read-only modules/ci/template/.github/supply-chain) before any install; then the repo's lint, tests and build.
OUT=$(dirname "$(dirname "$(readlink -f "$0")")")
. "$OUT/recipe/history.sh"
status=0
git show "$AIDENHQ_BASE:.gitleaks.toml" > "$OUT/gitleaks.toml" 2>/dev/null || printf '[extend]\nuseDefault = true\n' > "$OUT/gitleaks.toml"
echo "secret scan (gitleaks, the base's config)"
gitleaks git --no-banner --redact --exit-code 1 --config "$OUT/gitleaks.toml" --log-opts "$AIDENHQ_BASE..HEAD" . || status=1
echo "supply chain (the product's checks)"
node /opt/aidenhq/supply-chain/npm-age.ts "$AIDENHQ_BASE" HEAD || status=1
node /opt/aidenhq/supply-chain/pins.ts "$AIDENHQ_BASE" HEAD || status=1
[ "$status" = 0 ] || exit 1
if [ -f bun.lock ]; then
  bun install --frozen-lockfile --ignore-scripts && bun run --if-present lint && bun run test && bun run --if-present build
else
  npm ci && npm run --if-present lint && npm test && npm run --if-present build
fi
