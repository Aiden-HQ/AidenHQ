# ADR 0008: Flow tests on real Postgres gate merges

Status: accepted (2026-12-06)

## Context

Most failures cluster in state, lifecycle and deploy seams, which unit tests of pure functions do not exercise.

## Decision

Tests stay few and sit at seams: flow tests with a fake model and recorded vendor events (message to task to attempt to send; kill mid-step; upgrade mid-run), curated replay fixtures from real runs, and property tests for real invariants. A test must fail when behaviour breaks and survive a refactor.

## Consequences

- Flow tests run on real Postgres and gate merges; this amends "minimal tests" without abandoning it (`[R:code.seam-tests]`).
- Architecture-specific test rules are published with the component that needs them.

## Supersedes

The "minimal tests" decision, amended: still few, at seams.
