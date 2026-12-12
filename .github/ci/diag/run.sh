#!/usr/bin/env bash
# TEMPORARY measurement (lane 9.18c): where the hosted runner's time goes. Never merged.
set -uo pipefail
printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap > /dev/null
sudo apparmor_parser -r /etc/apparmor.d/bwrap
lscpu | grep -E 'Model name|^CPU\(s\)|Thread|MHz'; free -m; docker info 2>/dev/null | grep -iE 'proxy|cgroup|storage'
ps aux --sort=-%cpu | head -12
until [ -f "$RUNNER_TEMP/pg.done" ]; do sleep 0.5; done
cat "$RUNNER_TEMP/pg.log" | tail -3
CID=$(docker ps -q | head -1); IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$CID")
export DB_DIRECT="postgres://postgres:postgres@$IP:5432/postgres"
echo "direct: $DB_DIRECT"; pgrep -a docker-proxy | head -3
cd core
bun bench-diag.ts; bun bench-diag.ts
FILES=$(sed 's#\(^\| \)\([a-z]\)#\1./\2#g' ../.github/ci/diag/leg10.txt)
t() { local s=$(date +%s.%N); "$@" > /tmp/out.txt 2>&1; local rc=$?; echo "== $(echo "$(date +%s.%N) - $s" | bc) s rc=$rc: ${*:0:0}"; tail -2 /tmp/out.txt; }
echo "### declarations alone, via proxy"; t bun test --timeout 60000 ./test/flows/declarations.test.ts
echo "### declarations alone, direct"; DATABASE_URL=$DB_DIRECT t bun test --timeout 60000 ./test/flows/declarations.test.ts
echo "### fleet-ops alone, via proxy"; t bun test --timeout 60000 ./test/flows/fleet-ops.test.ts
echo "### leg10 parallel=4 via proxy, vmstat"; vmstat 2 > /tmp/vm1.txt & V=$!; t bun test --parallel=4 --timeout 60000 $FILES; kill $V; cat /tmp/vm1.txt
echo "### leg10 parallel=4 direct"; DATABASE_URL=$DB_DIRECT t bun test --parallel=4 --timeout 60000 $FILES
echo "### leg10 parallel=2 direct"; DATABASE_URL=$DB_DIRECT t bun test --parallel=2 --timeout 60000 $FILES
echo "### leg10 serial direct"; DATABASE_URL=$DB_DIRECT t bun test --timeout 60000 $FILES
