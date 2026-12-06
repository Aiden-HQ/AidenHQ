# ADR 0017: The Board on the kernel, one origin

Status: accepted (2026-12-06)

## Context

The legacy Board is its own server with its own SQLite state, a second sign-in origin (the kernel admin listener and a
session handoff), a mock API for UI work and status derived in several places. The new core already orders every change
in `events.log` and holds every value in Postgres.

## Decision

- The kernel serves the Board API, the web, the module frames, `/mcp` and the vendor sign-in callbacks on one listener.
  Each API route is a typed `Route` (`core/src/board`); reads are SQL over the core tables and writes go through their
  owning entry. The web imports only `contract.ts`, type-only.
- One session class: the owner's Better Auth session, as a cookie for the web and as an OAuth access token (the
  `oauthProvider`) for the owner's MCP clients. OIDC owner sign-in is kept; with `login: oidc` the password, TOTP and
  first-run doors close. Device decisions use the paired device key.
- Live updates are one SSE projection of `events.log` (`reset` past a pruned gap), plus a per-task stream for live text.
- One connection-status record (`core.connections`, written by `reportStatus`) feeds every surface.
- Module pages stay MCP Apps resources in the sandboxed frame with today's CSP; page tools run through one tool route,
  and a page write is an owner write with a receipt.
- The owner MCP's tools are thin adapters over the same routes (`via: "mcp"`), returning other people's text fenced.

## Consequences

- `services/board` and the kernel admin listener stay only for legacy installs until phase 9 deletes them.
- Interfaces not yet merged (3a sign-in and setup, phase 2's `StreamBus`, phase 4's `whyNot`/`resync`/`replay`, the
  updater) are ports in `core/src/board/ports.ts` and beside their routes; their phases bind them.

## Supersedes

The board/kernel session handoff and the kernel admin sign-in pages (R7).
