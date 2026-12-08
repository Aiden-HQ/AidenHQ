#!/usr/bin/env bash
# Runs as root ON THE REHEARSAL VM while egress is still OPEN: fetches the candidate's manifest and updater binary (sha256-checked
# against the manifest, as core/install.sh does) and pulls every image the release names (images + foreign runtimes, including
# docker.io ones the LOCK mode would not reach), so the cutover never needs more than GitHub and ghcr.io.
#   prepull.sh core-2026.12.9
set -euo pipefail
REL="${1:?core-* release}"
D=Aiden-HQ/aidenhq-distro; W=/srv/rehearsal/release-$REL; mkdir -p "$W"
curl -fsSL -o "$W/$REL.json" "https://github.com/$D/releases/download/$REL/$REL.json"
want="$(jq -r '.updater["linux-amd64"] // .updater.amd64 // empty' "$W/$REL.json")"
curl -fsSL -o "$W/aidenhq-updater" "https://github.com/$D/releases/download/$REL/aidenhq-updater-linux-amd64"
have="sha256:$(sha256sum "$W/aidenhq-updater" | cut -d' ' -f1)"
[ -n "$want" ] && [ "$have" = "$want" ] || { echo "updater sha256 $have does not match the manifest's $want" >&2; exit 1; }
install -D -m 0755 "$W/aidenhq-updater" /usr/local/lib/aidenhq/aidenhq-updater
# An image already on the host is not pulled again (a docker.io digest cannot be reached under the lock); one that is neither there nor
# pullable is a failure, never a silent skip.
missing=0
while read -r img; do
  if docker image inspect "$img" >/dev/null 2>&1; then echo "have   $img"
  elif docker pull -q "$img" >/dev/null 2>&1; then echo "pulled $img"
  else echo "MISSING $img" >&2; missing=1; fi
done < <(jq -r '[.images[]?, (.foreign // {} | .. | strings | select(test("@sha256:")))] | unique[]' "$W/$REL.json")
[ "$missing" = 0 ] || { echo "prepull: an image the release names is neither here nor pullable" >&2; exit 1; }
# The importer reads exactly one legacy sha, baked into the kernel image (release-core's legacy_sha): it must be the pin.
k="$(jq -r .images.aidenhq "$W/$REL.json")"
echo "AIDENHQ_LEGACY_SHA in $REL: $(docker image inspect "$k" -f '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^AIDENHQ_LEGACY_SHA=//p')"
