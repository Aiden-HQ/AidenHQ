#!/usr/bin/env bash
# cpu.sh <out> -- cmd...: runs cmd while sampling every process's CPU ticks; prints CPU seconds by command name.
out=$1; shift 2
( while :; do awk '{ c=$0; sub(/^[0-9]+ \(/,"",c); sub(/\) .*/,"",c); n=split($0,a,") "); split(a[n],b," "); print $1, c, b[12]+b[13] }' /proc/[0-9]*/stat 2>/dev/null; sleep 0.1; done ) > "$out.raw" &
S=$!
s=$(date +%s.%N); "$@" > "$out.log" 2>&1; rc=$?; e=$(date +%s.%N)
kill $S; wait $S 2>/dev/null
echo "wall $(echo "$e - $s" | bc) rc=$rc"
awk '{ k=$1" "$2; if ($3>m[k]) m[k]=$3 } END { for (k in m) { split(k,p," "); c=substr(k, length(p[1])+2); t[c]+=m[k]; n[c]++ } for (c in t) printf "%8.2f s %5d procs  %s\n", t[c]/100, n[c], c }' "$out.raw" | sort -rn | head -15
