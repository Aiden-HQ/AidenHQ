# ADR 0038: Module API 3 breaks once, for every user's modules

Status: accepted (2026-12-12)

## Context

ADR 0027 gives each breaking change one deprecation window. Users also run local and third-party modules the core team never sees.

## Decision

- The break list is approved, each item with a codemod. Per-tool `sends` declarations stay explicit and fail closed (one rule, no inheritance, no `sends_default`).
- The core translates an old manifest or code shape at load where that is mechanical; otherwise it refuses the module visibly with the named fix.
- The codemod is self-serve and the release notes name every break ([R:design.module-api]).
- Event deliveries to database work keep the module API 2.0 lane for a module whose range still admits 2.0, until API 3.

## Consequences

An outdated local module either loads unchanged or says exactly what to run. Official modules change only with the kernel.

## Supersedes

ADR 0027's deprecation window for the 3.0 break.
