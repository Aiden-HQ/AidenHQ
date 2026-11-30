# Sourced by fast.sh and tests.sh: commits the base tree ($OUT/base) then the head tree, so `git diff $AIDENHQ_BASE HEAD` is exactly the change.
set -e
g() { git -c user.name=aidenhq-check -c user.email=check@aidenhq.invalid -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@"; }
g init -q .
GIT_WORK_TREE=$OUT/base g add -A -f
g commit -q --allow-empty -m base
g add -A -f
g commit -q --allow-empty -m head
AIDENHQ_BASE=$(git rev-parse HEAD~1); export AIDENHQ_BASE
set +e
