# ADR 0025: The hosted team version is one install per workspace

Status: accepted (2026-12-09)

## Context

ADR 0003 and 0011 said every tenant row carries `workspace_id`, so a team version adds row policies, not a port. Module
schemas (`mod_<name>`, 124 tables) carry none, and one workspace claims each schema per database. Third-party and local
modules would freeze that gap into code we don't control once the core goes public.

## Decision

- The hosted team version runs one install (kernel and its own Postgres) per workspace. Tenants share no database.
- Module tables carry no `workspace_id`; a module's schema is its install's. Core tables keep theirs, unchanged.
- [R:core.workspace-scoped] covers the core's own tables (`core`, `events`, `src_*`), not module schemas.

## Consequences

- No RLS port for module data or third-party migrations. Hosting cost is one small Postgres per workspace.
- A workspace that outgrows its install is moved whole (a database copy), never split.

## Supersedes

ADR 0003's "a team version adds policies, not a port" and ADR 0011's "the team version adds them on `aidenhq_app`", and
the core rebuild spec's "the team version adds RLS policies, not a port" (instance repo, `2026-12-06-core-rebuild-design.md`).
