# ADR 0007: The Board is the only console

Status: accepted (2026-12-06)

## Context

Two consoles (the control plane's UI and the Board) split the owner's attention and duplicate settings and state.

## Decision

The Board is a view of the kernel, served from the same tables and live over SSE, in five doors: Home, Tasks, Agents, Connections, Settings. Module feature pages live inside the Agents door's sidebar.

## Consequences

- The existing React web app is ported onto the kernel's API and the board server is deleted.
- UI changes keep the clarity floors, a mockup first and a look before merge.

## Supersedes

The earlier decision to keep two consoles (the fleet console and the Board).
