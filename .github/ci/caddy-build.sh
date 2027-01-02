#!/usr/bin/env bash
# Builds core/caddy/Dockerfile for amd64 (Caddy v2.11.9 from source against the committed core/caddy/go.mod and go.sum)
# and checks the arm64 build an amd64 runner cannot execute: the Dockerfile's arm64 Go checksum and a GOARCH=arm64
# cross-build with its Go version, source and flags. A manifest-gutting dependency update fails here and so fails
# ci-required, instead of merging and breaking the release cut's caddy image; the amd64 build is the Dockerfile itself, so
# it cannot drift from what ships. The two builds run side by side, each into its own log, printed when both have ended.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
dockerfile="$root/core/caddy/Dockerfile"
image=aidenhq-caddy:ci
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

goversion=$(sed -n 's#.*go\.dev/dl/\(go[0-9][0-9.]*\)\.linux-\$goarch\.tar\.gz.*#\1#p' "$dockerfile" | head -n 1)
caddy_version=$(sed -n 's#.*caddy/archive/refs/tags/\(v[0-9][0-9.]*\)\.tar\.gz.*#\1#p' "$dockerfile" | head -n 1)
amd64_sum=$(sed -n 's/^[[:space:]]*x86_64) goarch=amd64; gosum=\([0-9a-f]\{64\}\) ;;.*/\1/p' "$dockerfile" | head -n 1)
arm64_sum=$(sed -n 's/^[[:space:]]*aarch64) goarch=arm64; gosum=\([0-9a-f]\{64\}\) ;;.*/\1/p' "$dockerfile" | head -n 1)
caddy_sum=$(sed -n 's#.*echo "\([0-9a-f]\{64\}\)  /tmp/caddy-build/caddy.tar.gz".*#\1#p' "$dockerfile" | head -n 1)
tags=$(sed -n 's/.*-tags="\([^"]*\)".*/\1/p' "$dockerfile" | head -n 1)
ldflags=$(sed -n 's/.*-ldflags="\([^"]*\)".*/\1/p' "$dockerfile" | head -n 1)
for value in "$goversion" "$caddy_version" "$amd64_sum" "$arm64_sum" "$caddy_sum" "$tags" "$ldflags"; do
  [ -n "$value" ] || { echo "core/caddy/Dockerfile: could not read the Go/Caddy versions, checksums or build flags" >&2; exit 1; }
done

dep() { # module, build-info: the effective version, following a replace
  awk -F '\t' -v m="$1" '
    $1 == "dep" && $2 == m { found = 1; version = $3; next }
    found && $1 == "=>" {
      if ($3 == "" || $3 == "(devel)") { print "REPLACED"; exit }
      print $3; exit
    }
    found { print version; exit }
  ' <<< "$2"
}
at_least() { # minimum, found, module
  [ -n "$2" ] || { echo "caddy build-info does not list $3" >&2; return 1; }
  [ "$2" != REPLACED ] || { echo "caddy build-info replaces $3 with a local or unversioned module, so its version cannot be checked" >&2; return 1; }
  if ! awk -v min="${1#v}" -v have="${2#v}" 'BEGIN {
    split(min, m, "."); split(have, h, ".");
    for (i = 1; i <= 3; i++) {
      m[i] += 0; h[i] += 0;
      if (h[i] != m[i]) exit (h[i] > m[i] ? 0 : 1);
    }
    exit (index(have, "-") ? 1 : 0);
  }'; then
    echo "$3 is $2, older than $1" >&2
    return 1
  fi
  echo "$3 $2"
}
check_deps() { # build-info (build info lines, one tab-separated field set per line)
  at_least v0.64.0 "$(dep golang.org/x/net "$1")" golang.org/x/net
  at_least v1.20.2 "$(dep github.com/klauspost/compress "$1")" github.com/klauspost/compress
}

echo "Downloading ${goversion} and Caddy ${caddy_version} source"
curl -sSfL -o "$work/go-arm64.tar.gz" "https://go.dev/dl/${goversion}.linux-arm64.tar.gz"
echo "${arm64_sum}  $work/go-arm64.tar.gz" | sha256sum -c -
curl -sSfL -o "$work/go-amd64.tar.gz" "https://go.dev/dl/${goversion}.linux-amd64.tar.gz"
echo "${amd64_sum}  $work/go-amd64.tar.gz" | sha256sum -c -
curl -sSfL -o "$work/caddy.tar.gz" "https://github.com/caddyserver/caddy/archive/refs/tags/${caddy_version}.tar.gz"
echo "${caddy_sum}  $work/caddy.tar.gz" | sha256sum -c -
tar -xzf "$work/go-amd64.tar.gz" -C "$work"
tar -xzf "$work/caddy.tar.gz" -C "$work"

arm64() {
echo "Cross-building arm64"
src="$work/caddy-${caddy_version#v}"
cp "$root/core/caddy/go.mod" "$root/core/caddy/go.sum" "$src/"
(cd "$src" && env GOROOT="$work/go" GOTOOLCHAIN=local GOTELEMETRY=off CGO_ENABLED=0 GOOS=linux GOARCH=arm64 \
  "$work/go/bin/go" build -mod=readonly -tags="$tags" -trimpath -ldflags="$ldflags" -o "$work/caddy-arm64" ./cmd/caddy)
arm_info=$("$work/go/bin/go" version -m "$work/caddy-arm64")
arm_go=$(head -n 1 <<< "$arm_info" | sed 's/^.*: //')
[ "$arm_go" = "$goversion" ] || { echo "caddy (arm64) was built with ${arm_go:-no Go version}, expected ${goversion}" >&2; exit 1; }
echo "caddy build: go ${arm_go} (arm64)"
check_deps "$(tail -n +2 <<< "$arm_info" | sed 's/^\t//')"
}

amd64() {
echo "Building core/caddy/Dockerfile for amd64"
docker build -f "$dockerfile" -t "$image" "$root/core/caddy"
built=$(docker run --rm --entrypoint caddy "$image" version)
[ "$built" = "$caddy_version" ] || { echo "caddy version is ${built}, expected ${caddy_version}" >&2; exit 1; }
echo "caddy version: $built"
info=$(docker run --rm --entrypoint caddy "$image" build-info)
actual_go=$(awk -F '\t' '$1 == "go" { print $2; exit }' <<< "$info")
[ "$actual_go" = "$goversion" ] || { echo "caddy (amd64) was built with ${actual_go:-no Go version}, expected ${goversion}" >&2; exit 1; }
echo "caddy build: go ${actual_go} (amd64)"
check_deps "$info"
}

# Not `arm64 || ...`: bash drops `set -e` inside a function called that way.
arm64 > "$work/arm64.log" 2>&1 &
arm=$!
amd64 > "$work/amd64.log" 2>&1 &
amd=$!
status=0
wait "$arm" || { status=1; echo "::error::the arm64 cross-build failed"; }
wait "$amd" || { status=1; echo "::error::the amd64 build failed"; }
cat "$work/arm64.log" "$work/amd64.log"
exit "$status"
