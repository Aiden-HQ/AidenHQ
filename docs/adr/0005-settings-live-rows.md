# ADR 0005: Settings are live revisioned rows, not compiled from the instance repo

Status: accepted (2026-12-06)

## Context

Changing a setting today means commit, card, apply and restarts; the compile step generates files from the instance repo.

## Decision

Modules declare setting schemas; Board renders forms from them; humans and agents save through one revision API (undo is the previous revision). Values apply live. No compile step, no generated files. The instance repo holds only local module code.

## Consequences

- A revision check stops an upgrade overwriting a concurrent save.
- Exposure-mode changes and foreign-runtime modules are the only changes that touch the host, through the updater.

## Supersedes

The earlier decisions (O-14, O-17) that the instance repo plus compile is the settings source.
