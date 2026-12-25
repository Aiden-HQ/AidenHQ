#!/usr/bin/env bash
# Installs one pinned release binary: tool.sh <url> <sha256 of the download> <path of the binary inside the tarball>. The checksum is
# checked before anything is unpacked; the binary lands in /usr/local/bin under its own name.
set -euo pipefail
url=$1 sha=$2 bin=$3
dir=$(mktemp -d)
curl -sSfL -o "$dir/pkg.tgz" "$url"
echo "$sha  $dir/pkg.tgz" | sha256sum -c -
tar xzf "$dir/pkg.tgz" -C "$dir" "$bin"
sudo install -m 0755 "$dir/$bin" "/usr/local/bin/$(basename "$bin")"
rm -rf "$dir"
