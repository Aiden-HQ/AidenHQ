# ADR 0023: App images build from source on the host daemon's BuildKit, through the launcher

Status: accepted (2026-12-07)

## Context
Legacy built every repo app with `compose up --build` on the host daemon, with its shared build cache capped at 15% of the
disk within [20, 45] GB. The new core runs one image per app and had no builder. The gVisor build box can't run a `RUN` that
upgrades libc6 (velocity's Dockerfile does) and keeps no cache.

## Decision
The launcher, the one Docker client, runs `docker buildx build` of the app's folder at one commit (sent by the kernel's git
cache) on the host daemon's BuildKit with fixed flags: no entitlement, secret, ssh or build argument. The image's local id is
what deploys. A build outlasting its tool call is handed to the kernel, which files the deploy once built.

## Consequences
Builds share the daemon's cache and image store, as legacy's did, and reach the default bridge network. Third-party modules'
apps build nowhere: they deploy digest-pinned images only, and the kernel refuses a build or preview of one (owner,
2026-12-11). The updater caps the build cache every 4 hours.

## Supersedes
none
