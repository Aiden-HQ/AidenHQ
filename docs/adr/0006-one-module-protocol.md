# ADR 0006: One module protocol: a bundled worker and a sandboxed third-party worker

Status: accepted (2026-12-06)

## Context

Modules today are separate containers with their own Dockerfiles and compose entries, so a module adds process hops and deploy seams.

## Decision

A module is a package: `module.yaml` plus TypeScript implementing tools, sources and pages against a small host API, spoken over a local socket. Official modules are bundled into one bounded module worker; each third-party module runs in its own sandboxed worker with deadline-bound capabilities and no ambient credentials.

## Consequences

- The kernel kills a hung worker; Board, dispatch and signing keep working. Module licences stay free of AGPL.
- No module has its own Dockerfile unless it needs a foreign runtime.

## Supersedes

The earlier decision to run modules as separate containers.
