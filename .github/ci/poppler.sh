#!/usr/bin/env bash
# The core-pg legs' system tools, without a package-index dependency on the hot path.
#   bubblewrap: on the runner image already (the module sandbox tests fail, never skip, without it); only its AppArmor profile is
#     written, since hosted Ubuntu restricts unprivileged user namespaces.
#   poppler-utils (`pdftotext`, which core/test/flows/task-tools.test.ts runs for real): not on the image. Its .deb files come from
#     the actions cache (key: release + this file's hash) and install as local files (`apt-get install ./x.deb`): no network, no index. Only a cold cache
#     (the first run, an eviction after 7 idle days, an edit of this file) downloads them with apt, once; main's run saves them.
# Usage: poppler.sh <debs dir> <cache-hit: true|false>
set -euo pipefail
dir=$1 hit=$2

explain() {
  echo "::error::$1"
  echo "--- apt state: $(ls /var/lib/apt/lists | wc -l) list files; /etc/apt/apt-mirrors.txt:"; cat /etc/apt/apt-mirrors.txt 2> /dev/null || true
  for f in /etc/apt/sources.list.d/* /etc/apt/sources.list; do [ -f "$f" ] && { echo "--- $f"; grep -v '^#' "$f"; }; done
  exit 1
}

# apt checks the dependencies before it unpacks anything (a failed `dpkg -i` can leave half-installed packages) and needs no network when they are present.
install_cached() { ls "$dir"/*.deb > /dev/null 2>&1 && sudo apt-get install -y -qq --no-install-recommends "$dir"/*.deb > /dev/null; }

download() {
  rm -rf "$dir"; mkdir -p "$dir"
  for i in 1 2 3; do
    sudo apt-get install -y -qq --download-only --no-install-recommends poppler-utils && break
    [ "$i" -lt 3 ] || explain "poppler-utils did not download after 3 tries: the runner's apt source gave no usable index (state below). Nothing on the runner can fix it from here; re-run, and if it persists the image's Ubuntu source changed."
    echo "download failed (try $i)"; sudo apt-get update || true; sleep $((i * 5))
  done
  cp /var/cache/apt/archives/*.deb "$dir"/
}

if [ "$hit" = true ] && ! install_cached; then
  echo "::warning::the cached poppler .deb files do not install on this runner image (a dependency changed); re-downloading. Edit .github/ci/poppler.sh (any change re-keys the cache) so main saves fresh ones."
  hit=false
fi
if [ "$hit" != true ]; then
  download
  install_cached || explain "the downloaded poppler .deb files do not install"
fi

command -v pdftotext > /dev/null || explain "pdftotext is missing after the install"
command -v bwrap > /dev/null || explain "bubblewrap is not on this runner image any more: install it here (apt-get install bubblewrap) or add it to the cached packages"
printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap > /dev/null
sudo apparmor_parser -r /etc/apparmor.d/bwrap
