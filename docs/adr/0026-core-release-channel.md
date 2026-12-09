# ADR 0026: Core releases follow one channel file on the distro's main

Status: accepted (2026-12-09)

## Context

Installed core updaters found releases through the first page of GitHub Releases, then verified each against GitHub API
facts: tag on main, workflow path, job names, the `ci-required` check and product ancestry. They did this before they could
update themselves. Every one of those names was frozen into each install, and each cost unauthenticated API calls.

## Decision

- Discovery is one channel file, `core/stable.json` on the distro's `main`: the newest promoted release and the required
  stops. Only promotion writes it.
- A manifest is read from `core/releases/<name>.json` on the distro's `main`. It pins the updater binaries by sha256 and the
  images by digest. The checks are a name match, the kernel's review of the bytes, no downgrade by version order, and the
  image namespace. The updater makes no GitHub API calls.
- Promotion no longer touches GitHub's pre-release flag or "latest". An updater from before the channel never sees a
  promotion and moves only when its owner names a release.
- The name stays `core-<YYYY.M.D[.N]>`.

## Consequences

The frozen contract is `docs/design/core-releases.md` "The contract". The release workflow keeps the `tested` stamp and its
`verify`/`publish`/`latest` jobs until no install runs an updater from before the channel, because those updaters still
check them on an explicit update. Signed manifests can be added later as an extra check.

## Supersedes

None (refines the plan's phase 7 "Release manifest").
