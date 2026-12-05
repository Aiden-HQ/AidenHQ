#!/usr/bin/env bash
# Build the one agent computer image config/computers.json names (every box runs it; apps-mcp renders its views in it), tagged by
# content hash (scripts/computers.ts), so an unchanged image is never rebuilt. Run by the apply's validate on the staged config
# (--stage: config.next/computers.json, beside the service pulls and builds, nothing tagged current), then by its switch after compile.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
cfg=config/computers.json; [ "${1:-}" != --stage ] || cfg=config.next/computers.json
[ -f "$cfg" ] || { echo "$cfg missing: run node scripts/compile.ts" >&2; exit 1; }
tag="$(jq -er '.image' "$cfg")" || { echo "$cfg names no computer image: run node scripts/compile.ts" >&2; exit 1; }
if ! docker image inspect "$tag" >/dev/null 2>&1; then
  # A release's prebuilt image (computers.json `pull`: its digest) is pulled and tagged as the build would be.
  ref="$(jq -r '.pull // empty' "$cfg")"
  if [ -n "$ref" ]; then
    echo "pulling computer image $tag"
    docker pull --quiet "$ref" >/dev/null || { echo "the computer image failed to pull" >&2; exit 1; }
    docker tag "$ref" "$tag"
  else
    echo "building computer image $tag"
    # Extra named build contexts (computers.json `contexts`: scripts/computers.ts COMPUTER_CONTEXTS), a Dockerfile's `COPY --from=<name>`.
    ctx=()
    while IFS= read -r c; do ctx+=(--build-context "$c"); done < <(jq -r '.contexts // {} | to_entries[] | "\(.key)=\(.value)"' "$cfg")
    docker build --quiet ${ctx[@]+"${ctx[@]}"} -t "$tag" services/computer/image >/dev/null
  fi
fi
# apps-mcp's renderer runs the image by this name (modules/apps-platform/apps-mcp/src/view.ts): it always names the current build.
[ "$cfg" = config/computers.json ] || exit 0
docker tag "$tag" aidenhq/computer:current
