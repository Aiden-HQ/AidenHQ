#!/bin/bash
# Rerunnable evidence for the simplification audit. Usage: evidence.sh <worktree> <outdir> [since=2026-12-01]
set -u; WT=$1; OUT=$2; SINCE=${3:-2026-12-01}; cd "$WT" || exit 1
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
grep -rnE --include='*.ts' --include='*.tsx' 'setTimeout\(|sleep\(|retry|retries|catch *(\([^)]*\))? *\{ *\}|\.skip\(|test\.todo|// *TODO|FIXME|HACK|workaround' core/src core/modules core/sdk core/launcher core/web/src 2>/dev/null | grep -vE "$TEST" > "$OUT/special-cases.txt"
grep -rnoiE --include='*.ts' '"(slack|github|google|telegram|whatsapp|jira|notion|hubspot|linear|microsoft|primer)"' core/src 2>/dev/null | grep -vE "$TEST" > "$OUT/vendor-names-in-kernel.txt"
# 5. ratio per area
awk '{split($3,p,"/"); a=p[1]"/"p[2]; if(p[2]=="modules"||p[2]=="src"||p[2]=="test") a=a"/"p[3]; if($2=="P") pp[a]+=$1; else tt[a]+=$1} END{for(a in pp) printf "%d %d %.2f %s\n", pp[a], tt[a], (pp[a]?tt[a]/pp[a]:0), a}' "$OUT/files.txt" | sort -rn > "$OUT/areas.txt"
echo done
