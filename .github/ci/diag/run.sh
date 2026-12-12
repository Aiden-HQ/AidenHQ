#!/usr/bin/env bash
# TEMPORARY measurement (lane 9.18c): where the hosted runner's time goes. Never merged.
set -uo pipefail
printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap > /dev/null
sudo apparmor_parser -r /etc/apparmor.d/bwrap
grep -o -w -E 'avx2|avx512f' /proc/cpuinfo | sort | uniq -c; uname -r
sudo apt-get install -y -qq time >/dev/null 2>&1
until [ -f "$RUNNER_TEMP/pg.done" ]; do sleep 0.5; done
BASE=$(command -v bun)
curl -fsSL -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip && (cd /tmp && unzip -q bun.zip) && STD=/tmp/bun-linux-x64/bun
echo "base=$BASE std=$STD"; $STD --version
cd core
FILES=$(sed 's#\(^\| \)\([a-z]\)#\1./\2#g' ../.github/ci/diag/leg10.txt)
for B in "$BASE" "$STD"; do
  echo "######## $B"
  "$B" bench-diag.ts
  echo "### declarations alone"; /usr/bin/time -v "$B" test --timeout 60000 ./test/flows/declarations.test.ts 2>&1 | grep -E "Ran |Elapsed|User time|System time|context switches"
  echo "### leg10 parallel=4 cpu"; bash ../.github/ci/diag/cpu.sh /tmp/leg -- "$B" test --parallel=4 --timeout 60000 $FILES; grep -E "^Ran| fail$" /tmp/leg.log
done
echo "### kworker / system"; cat /proc/loadavg
