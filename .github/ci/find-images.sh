#!/usr/bin/env bash
# The images this change could alter (checks' output `dockerfiles`): each Dockerfile it changes, or whose directory gets a
# changed dependency manifest or lockfile. Every one is listed, whatever its FROM: a FROM that can't be resolved fails the
# scan, never skips it. Env: HEAD_SHA, GITHUB_OUTPUT; the diff base is base.sh's.
here=$(dirname "$0")
set -ef # DOCKERFILES is split on spaces below, never globbed
base=$(bash "$here/base.sh")
[ -n "$base" ] || base=$(git hash-object -t tree /dev/null) # no base to diff: the empty tree, so everything counts as changed
changed=$(git diff --name-only "$base" "$HEAD_SHA")
found=""
while IFS= read -r -d '' df; do
  # A path with whitespace would split in DOCKERFILES, one starting with - could pass for an option: refuse both.
  case "$df" in *[[:space:]]*|-*) echo "::error::Dockerfile path $(printf '%q' "$df") has whitespace or starts with -"; exit 1 ;; esac
  d=$(dirname "$df"); prefix=""; [ "$d" = . ] || prefix="$d/"
  # The computer image's build context is the repository root: it also installs deepsec from .deepsec's manifest, lock and bunfig.
  extra=""; [ "$df" = core/image/Dockerfile ] && extra=".deepsec/"
  while IFS= read -r f; do
    case "$f" in "$prefix"*) ;; ${extra:+"$extra"*}) ;; *) continue ;; esac
    case "${f##*/}" in
      [Dd]ockerfile*|[Cc]ontainerfile*|*.dockerfile|.dockerignore|package.json|bun.lock|bunfig.toml|package-lock.json|npm-shrinkwrap.json|yarn.lock|pnpm-lock.yaml|requirements*.txt|poetry.lock|Pipfile.lock|uv.lock|go.mod|go.sum|Cargo.lock|Gemfile.lock)
        found="$found $df"; break ;;
    esac
  done <<< "$changed"
done < <(git ls-files -z | grep -izE '(^|/)(Dockerfile|Containerfile)[^/]*$|\.dockerfile$' | grep -zvE '\.(m?[jt]s|json|md|ya?ml|sh|dockerignore)$')
echo "Images to scan:${found:- none}"
echo "dockerfiles=${found# }" >> "$GITHUB_OUTPUT"
