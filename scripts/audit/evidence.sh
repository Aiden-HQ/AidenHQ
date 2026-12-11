#!/bin/bash
# Rerunnable evidence for the simplification audit. Usage: evidence.sh <worktree> <outdir> [since=2026-12-01]
set -u; WT=$(cd "$1" && pwd) || exit 1; OUT=$(cd "$2" 2>/dev/null && pwd) || { echo "no output folder: $2" >&2; exit 1; }
[ -w "$OUT" ] || { echo "output folder not writable: $OUT" >&2; exit 1; }
SINCE=${3:-2026-12-01}; cd "$WT" || exit 1
EXT='\.(ts|tsx|mjs|js|sql|css|sh)$'; TEST='\.test\.|/test/|/tests/|/fixtures/'
# 1. per-file lines + kind
git ls-files | grep -E "$EXT" | grep -v node_modules | while read f; do n=$(wc -l <"$f"); k=P; echo "$f" | grep -qE "$TEST" && k=T; echo "$n $k $f"; done | sort -rn > "$OUT/files.txt"
# 2. churn since SINCE (commits touching each file) -> hotspots = churn x lines
git log --since="$SINCE" --format=%H --name-only | grep -E "$EXT" | sort | uniq -c | sort -rn > "$OUT/churn.txt"
awk 'NR==FNR{c[$2]=$1; next} ($3 in c){print c[$3]*$1, c[$3], $1, $2, $3}' "$OUT/churn.txt" "$OUT/files.txt" | sort -rn | head -150 > "$OUT/hotspots.txt"
# 3. co-change pairs across top-level areas (core/<a>/<b>)
git log --since="$SINCE" --pretty=tformat:COMMIT --name-only | awk -v ext="$EXT" -v tst="$TEST" '
 /^COMMIT$/{n=0; delete s; next} $0~ext && $0!~tst {split($0,p,"/"); a=p[1]"/"p[2]"/"p[3]; if(!(a in s)){s[a]=1; for(x in s) if(x!=a){k=(x<a)?x" <> "a:a" <> "x; pair[k]++}}}
 END{for(k in pair) if(pair[k]>=8) print pair[k], k}' | sort -rn | head -120 > "$OUT/cochange.txt"
# 4. special cases
SRC=$(git ls-files -- core/src core/modules core/sdk core/launcher core/web/src | grep -E '\.(ts|tsx)$' | grep -vE "$TEST")
KSRC=$(git ls-files -- core/src | grep -E '\.ts$' | grep -vE "$TEST")
if [ -n "$SRC" ]; then git grep -nE 'setTimeout\(|sleep\(|retry|retries|catch *(\([^)]*\))? *\{ *\}|\.skip\(|test\.todo|// *TODO|FIXME|HACK|workaround' -- $SRC 2>/dev/null; fi > "$OUT/special-cases.txt"
if [ -n "$KSRC" ]; then git grep -noiE '"(slack|github|google|telegram|whatsapp|jira|notion|hubspot|linear|microsoft|primer)"' -- $KSRC 2>/dev/null; fi > "$OUT/vendor-names-in-kernel.txt"
# 5. ratio per area
# Test-only buckets get their own rows (no production lines to divide by): flow tests cover several areas, so no mapping is made.
awk '{split($3,p,"/"); a=p[1]"/"p[2]; if(p[2]=="modules"||p[2]=="src"||p[2]=="test") a=a"/"p[3]; if($2=="P") pp[a]+=$1; else tt[a]+=$1} END{for(a in pp) printf "%d %d %s %s\n", pp[a], tt[a], (pp[a]?sprintf("%.2f",tt[a]/pp[a]):"-"), a; for(a in tt) if(!(a in pp)) printf "0 %d - %s\n", tt[a], a}' "$OUT/files.txt" | sort -rn > "$OUT/areas.txt"
echo done
