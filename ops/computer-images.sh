#!/usr/bin/env bash
# Build the images config/computers.json names: always the browser image (agent-browser and its pinned Chrome; apps-mcp renders
# its views in it), and the computer images some agent uses, each FROM its parent's tag. Each is tagged by content hash
# (scripts/computers.ts), so an unchanged image is never rebuilt. Run by the apply's validate on the staged config (--stage:
# config.next/computers.json, beside the service pulls and builds, nothing tagged current), then by its switch after compile.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
cfg=config/computers.json; [ "${1:-}" != --stage ] || cfg=config.next/computers.json
[ -f "$cfg" ] || { echo "$cfg missing: run node scripts/compile.ts" >&2; exit 1; }
declare -A parent=([agent-base]=browser [engineer]=agent-base [session]=engineer)
# A release's prebuilt images (computers.json `pull`: tag -> digest) are pulled all at once and tagged as the build would be.
pulled=()
for name in browser agent-base engineer session; do
  tag="$(jq -r --arg n "$name" '.images[$n] // empty' "$cfg")"
  ref="$(jq -r --arg t "$tag" '.pull[$t] // empty' "$cfg")"
  [ -n "$tag" ] && [ -n "$ref" ] || continue
  docker image inspect "$tag" >/dev/null 2>&1 && continue
  echo "pulling computer image $tag"
  { docker pull --quiet "$ref" >/dev/null && docker tag "$ref" "$tag"; } & pulled+=($!)
done
for pid in ${pulled[@]+"${pulled[@]}"}; do wait "$pid" || { echo "a computer image failed to pull" >&2; exit 1; }; done
for name in browser agent-base engineer session; do
  tag="$(jq -r --arg n "$name" '.images[$n] // empty' "$cfg")"
  [ -n "$tag" ] || continue
  if docker image inspect "$tag" >/dev/null 2>&1; then continue; fi
  base=""
  if [ -n "${parent[$name]:-}" ]; then base="$(jq -r --arg n "${parent[$name]}" '.images[$n]' "$cfg")"; fi
  echo "building computer image $tag"
  # Extra named build contexts (computers.json `contexts`: scripts/computers.ts COMPUTER_CONTEXTS), a Dockerfile's `COPY --from=<name>`.
  ctx=()
  while IFS= read -r c; do ctx+=(--build-context "$c"); done < <(jq -r --arg n "$name" '.contexts[$n] // {} | to_entries[] | "\(.key)=\(.value)"' "$cfg")
  docker build --quiet ${base:+--build-arg BASE="$base"} ${ctx[@]+"${ctx[@]}"} -t "$tag" "services/computer/images/$name" >/dev/null
done
# apps-mcp's renderer runs the browser image by this name (modules/apps-platform/apps-mcp/src/main.ts): it always names the current build.
[ "$cfg" = config/computers.json ] || exit 0
docker tag "$(jq -r '.images.browser' "$cfg")" aidenhq/computer-browser:current
