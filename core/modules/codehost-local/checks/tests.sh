# The change check: what the product's CI runs, from copies the change can't edit. The secret scan (gitleaks, the base's
# .gitleaks.toml) and supply-chain checks run before any install; then the repo's lint, tests and build. The box holds the head
# (the workspace) and the merge base's tree at /aidenhq-out/base; it commits base then head, so `git diff $AIDENHQ_BASE HEAD`
# is exactly the change.
OUT=/aidenhq-out
set -e
g() { git -c user.name=aidenhq-check -c user.email=check@aidenhq.invalid -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@"; }
g init -q .
GIT_WORK_TREE=$OUT/base g add -A -f
g commit -q --allow-empty -m base
g add -A -f
g commit -q --allow-empty -m head
AIDENHQ_BASE=$(git rev-parse HEAD~1); export AIDENHQ_BASE
set +e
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
