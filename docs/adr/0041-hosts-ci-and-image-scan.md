# ADR 0041: Supported hosts, CI target and the release scan

Status: accepted (2026-12-12)

## Context

Hosts were noble-only, PR CI took about 4.5 minutes, and image-scan waivers needed renewing.

## Decision

- Supported hosts: Ubuntu 24.04 (noble), Ubuntu 26.04 (resolute) and Debian 13 (trixie). Graduation stays on one distro; the others get at most a weekly non-blocking fresh install.
- PR CI targets about one minute. Same-repo PRs overflow to the self-hosted `aidenhq` runner pool; fork PRs never use it. There is no UI-review CI job.
- Only known-exploited (KEV) findings block a release cut; the scan otherwise annotates, and waivers are not renewed.
- When a connection has a live feed, polling is only a backstop and runs rarely ([R:design.event-log]).

## Consequences

Three distros to keep working; a quieter, faster pipeline.

## Supersedes

none (it replaces the noble-only host rule in the release docs).
