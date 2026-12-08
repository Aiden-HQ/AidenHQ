#!/usr/bin/env bash
# The images this change could alter (checks' outputs `dockerfiles`, `services`, `contexts`): each Dockerfile it changes, or whose
# directory gets a changed dependency manifest or lockfile. Every one is listed, whatever its FROM: a FROM that can't be resolved
# fails the scan, never skips it. Env: HEAD_SHA, GITHUB_OUTPUT; the diff base is base.sh's.
here=$(dirname "$0")
set -ef # DOCKERFILES is split on spaces below, never globbed
base=$(bash "$here/base.sh")
[ -n "$base" ] || base=$(git hash-object -t tree /dev/null) # no base to diff: the empty tree, so everything counts as changed
changed=$(git diff --name-only "$base" "$HEAD_SHA")
found=""
contexts=""
# The computer image's named build contexts (scripts/computers.ts COMPUTER_CONTEXTS) are part of its build: a dependency file
# under a context root selects its Dockerfile too. One "<Dockerfile> <ownerDockerfile> <name> <dir>" line each, read from this
# commit (the owner is the Dockerfile that names the context). The scan step takes a selected image's contexts (the
# `contexts` output) as its --context arguments, so selection and scan never disagree about where a context lives.
ctx=$(node "$here/computer-contexts.ts") || exit 1
# The mapping itself: a change to scripts/computers.ts can repoint a context with no file under any root changing, so it
# selects the computer image.
remap=""; grep -qx 'scripts/computers.ts' <<< "$changed" && remap=1
while IFS= read -r -d '' df; do
  # A path with whitespace would split in DOCKERFILES, one starting with - could pass for an option: refuse both.
  case "$df" in *[[:space:]]*|-*) echo "::error::Dockerfile path $(printf '%q' "$df") has whitespace or starts with -"; exit 1 ;; esac
  d=$(dirname "$df"); prefix=""; [ "$d" = . ] || prefix="$d/"
  roots=("$prefix"); mine=""
  while read -r cdf cowner cname cdir; do
    if [ "$cdf" != "$df" ]; then continue; fi
    # Each is one `--context <Dockerfile>:<name>=<dir>` argv word: refuse a name or path that would split or pass for an option.
    case "$cname" in ""|*[!A-Za-z0-9_.-]*) echo "::error::context name $(printf '%q' "$cname") is not a plain name"; exit 1 ;; esac
    case "$cdir" in ""|*[[:space:]]*|-*) echo "::error::context dir $(printf '%q' "$cdir") has whitespace or starts with -"; exit 1 ;; esac
    # Keyed by the Dockerfile that names it: a context of an image in this one's FROM chain reaches the chain that copies from it.
    mine="$mine $cowner:$cname=$cdir"
    # Selection stays the Dockerfile's own contexts: a dependency under them selects it, a base's does not.
    [ "$cowner" = "$df" ] && roots+=("$cdir/")
  done <<< "$ctx"
  selected=""
  case "$df" in services/computer/image/*) [ -n "$remap" ] && found="$found $df" && selected=1 ;; esac
  [ -z "$selected" ] && while IFS= read -r f; do
    hit=""
    for r in "${roots[@]}"; do case "$f" in "$r"*) hit=1 ;; esac; done
    if [ -z "$hit" ]; then continue; fi
    case "${f##*/}" in
      [Dd]ockerfile*|[Cc]ontainerfile*|*.dockerfile|.dockerignore|package.json|bun.lock|bunfig.toml|package-lock.json|npm-shrinkwrap.json|yarn.lock|pnpm-lock.yaml|requirements*.txt|poetry.lock|Pipfile.lock|uv.lock|go.mod|go.sum|Cargo.lock|Gemfile.lock)
        found="$found $df"; selected=1; break ;;
    esac
  done <<< "$changed"
  # A selected image's contexts go to the scan with it (the same mapping selection just read); one not selected needs none.
  [ -n "$selected" ] && contexts="$contexts$mine"
done < <(git ls-files -z | grep -izE '(^|/)(Dockerfile|Containerfile)[^/]*$|\.dockerfile$' | grep -zvE '\.(m?[jt]s|json|md|ya?ml|sh|dockerignore)$')
# A module's service image is pinned in its manifest (modules/<name>/module.yaml, services.run.<service>.image), not
# in a Dockerfile, so a module.yaml-only change would select nothing. The service images whose ref changes between
# base and head are printed one space-separated line of digest-pinned references (the scan step passes each as
# --service-image, one argv word), read from the head's file: only services.run's own `image:`, never the
# agent-level `image:` lines (a computer image, not a registry pin). An unpinned or odd ref is left out here: policy
# (pins.ts) is what fails it, and the scan takes only what it can pull.
# A schedule run's list is the whole repo: past one environment string's limit, so it goes to a file.
changed_file=$(mktemp)
trap 'rm -f "$changed_file"' EXIT
printf '%s\n' "$changed" > "$changed_file"
services=$(BASE="$base" HEAD="$HEAD_SHA" node "$here/service-images.ts" "$changed_file") || exit 1
echo "Images to scan:${found:- none}"
echo "Service images to scan:${services:- none}"
echo "Named build contexts:${contexts:- none}"
echo "dockerfiles=${found# }" >> "$GITHUB_OUTPUT"
echo "services=$services" >> "$GITHUB_OUTPUT"
echo "contexts=${contexts# }" >> "$GITHUB_OUTPUT"
