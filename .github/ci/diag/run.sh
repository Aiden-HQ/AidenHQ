#!/usr/bin/env bash
# TEMPORARY measurement (lane 9.18c): where the hosted runner's time goes. Never merged.
set -uo pipefail
printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap > /dev/null
sudo apparmor_parser -r /etc/apparmor.d/bwrap
until [ -f "$RUNNER_TEMP/pg.done" ]; do sleep 0.5; done
CID=$(docker ps -q | head -1); IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$CID")
PROXY=$DATABASE_URL; DIRECT="postgres://postgres:postgres@$IP:5432/postgres"
cd core
FILES=$(sed 's#\(^\| \)\([a-z]\)#\1./\2#g' ../.github/ci/diag/leg10.txt)
leg() { local s=$(date +%s.%N); DATABASE_URL=$1 bun test --parallel=$2 --timeout 60000 $FILES > /tmp/o.txt 2>&1; echo "leg10 db=$3 p=$2: $(echo "$(date +%s.%N) - $s" | bc) s $(grep -cE '^\(fail\)' /tmp/o.txt) fails"; }
leg "$DIRECT" 4 direct   # warm-up
for i in 1 2; do leg "$PROXY" 4 proxy; leg "$DIRECT" 4 direct; done
leg "$DIRECT" 3 direct; leg "$DIRECT" 6 direct; leg "$DIRECT" 3 direct; leg "$DIRECT" 6 direct
echo "### declarations alone: user/sys"; ( time bun test --timeout 60000 ./test/flows/declarations.test.ts > /dev/null 2>&1 ) 2>&1
echo "### strace -c"; strace -f -c -o /tmp/sc.txt bun test --timeout 60000 ./test/flows/declarations.test.ts > /dev/null 2>&1; head -25 /tmp/sc.txt
