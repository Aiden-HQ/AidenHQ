# ADR 0003: One Postgres, no SQLite

Status: accepted (2026-12-06)

## Context

Today's data sits in about 12 SQLite files and 3 Postgres instances, each with its own migration and backup story.

## Decision

Postgres only: schemas `core`, `events`, `src_*` (warehouse) and one per stateful module, in one Postgres. Forward-only migrations; readiness stays closed until migrations and startup checks pass. The vault stays file-based for secrets.

## Consequences

- Every tenant-owned row carries `workspace_id` and access goes through a non-bypass role, so a team version adds policies, not a port.
- Search starts as Postgres full-text search; pgvector joins when a measured need appears.

## Supersedes

The earlier decision that SQLite is the default store for our own data.
