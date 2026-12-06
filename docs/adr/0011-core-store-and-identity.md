# ADR 0011: The core's store, its non-bypass role and identity on Better Auth

Status: accepted (2026-12-06)

## Context

The core needs one tenant model, a role for future row policies, and owner sign-in with TOTP without our own auth code.

## Decision

- One Postgres (`core`, `events`, `auth`); every tenant row has `workspace_id`; attachments are `bytea` (25 MiB cap).
- Kernel queries run as `aidenhq_app` (`NOLOGIN NOBYPASSRLS`), set as a connection startup option so a connection that
  cannot take it fails; migrations and fixtures use the login role.
- Better Auth 1.7.28 with its `twoFactor` plugin runs on the app pool. Its `user` model is `core.users`; its session,
  account, verification and two-factor tables are in `auth`, placed by schema-qualified model names (no `search_path`
  pool). Their DDL was generated once from its schema and is checked in; the runtime never runs its migrations.

## Consequences

- No row policies yet: the team version adds them on `aidenhq_app`. Upgrading Better Auth means diffing its generated schema against `0002_model.sql` by hand.

## Supersedes

none
