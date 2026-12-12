#!/usr/bin/env bash
# CI's copy of the third-party images core/compose.dev.yaml pins (pgvector today), on ghcr under the org: a Docker Hub outage
# (2026-12-11, 504 on auth.docker.io) then cannot fail the jobs that start that Postgres. The pin stays in compose.dev.yaml, where
# Dependabot and the supply-chain checks read it; this script derives everything from it.
#   mirror.sh ref <image>   the mirror's reference for a Hub reference pinned by digest (same digest, other host)
#   mirror.sh copy          copies each of the file's images to its mirror reference (mirror-images.yml; docker is logged in to ghcr)
#   mirror.sh up            `docker compose up -d --wait` from the mirrored images, Hub for any the mirror lacks (a bump's own PR);
#                           on a self-hosted runner, the Postgres its image bundles
set -euo pipefail
file=core/compose.dev.yaml

ref() {
  local img=$1 digest name
  [[ $img =~ @(sha256:[0-9a-f]{64})$ ]] || { echo "::error::$img is not pinned by digest" >&2; return 1; }
  digest=${BASH_REMATCH[1]} name=${img%@*}; name=${name%:*}
  name=${name#docker.io/}; name=${name#library/}
  echo "ghcr.io/aiden-hq/mirror-${name//\//-}@$digest"
}

# `service image` lines of the file, as compose resolves them.
services() { docker compose -f "$file" config --format json | jq -r '.services | to_entries[] | "\(.key) \(.value.image)"'; }

case "${1:-}" in
  ref) ref "${2:?an image reference}" ;;
  copy)
    rows=$(services) # not a process substitution: a failed discovery stops here, not as an empty loop
    [ -n "$rows" ] || { echo "::error::$file names no image"; exit 1; }
    while read -r _ img; do
      to=$(ref "$img") want=${img##*@}
      tagged="${to%@*}:${want#sha256:}"
      # One source, no changes: the index is copied as it is, so its digest is the pin's. Checked, not assumed.
      docker buildx imagetools create --prefer-index=false --tag "$tagged" "$img"
      got=$(docker buildx imagetools inspect "$tagged" --format '{{.Manifest.Digest}}')
      [ "$got" = "$want" ] || { echo "::error::$tagged is $got, not the pin $want"; exit 1; }
      echo "mirrored $img -> $to"
    done <<< "$rows"
    ;;
  up)
    # A self-hosted CI runner has no Docker: its image bundles this Postgres (core/modules/ci/runner: pg-start), which must be the
    # file's pin (pgvector <version>-pg<major>), or a pin bump would pass against the old one.
    if [ -x /opt/aidenhq/pg-start ]; then
      want=$(sed -n 's#^ *image: *pgvector/pgvector:\([0-9.]*-pg[0-9]*\)-.*#\1#p' "$file")
      control=$(ls /usr/share/postgresql/*/extension/vector.control 2>/dev/null | head -n 1)
      major=${control#/usr/share/postgresql/}; major=${major%%/*}
      have="$(sed -n "s/^default_version = '\(.*\)'$/\1/p" "$control" 2>/dev/null)-pg$major"
      [ -n "$want" ] && [ "$want" = "$have" ] || { echo "::error::$file pins pgvector ${want:-<none>}, this runner bundles $have"; exit 1; }
      exec /opt/aidenhq/pg-start
    fi
    override=$(mktemp "${RUNNER_TEMP:-/tmp}/mirror-override.XXXXXX")
    rows=$(services)
    while read -r svc img; do echo "$svc $(ref "$img")"; done <<< "$rows" \
      | jq -Rn '{services: ([inputs | split(" ") | {(.[0]): {image: .[1]}}] | add)}' > "$override"
    if docker compose -f "$file" -f "$override" up -d --wait; then exit 0; fi
    echo "the mirror could not serve the images (not copied yet, or ghcr is down): Docker Hub"
    exec docker compose -f "$file" up -d --wait
    ;;
  *) echo "usage: mirror.sh ref <image> | copy | up" >&2; exit 2 ;;
esac
