# ADR 0010: Unsticking by journal and leases replaces the Steward's role

Status: accepted (2026-12-06)

## Context

A fleet agent (the Steward) owns unsticking stuck work today, which makes recovery depend on another agent being healthy.

## Decision

Attempts resume from the journal; leases expire and are fenced at result acceptance; waits name a dependency and an expiry, and expiry escalates visibly. Unsticking is a property of the engine, not a role.

## Consequences

- Unchanged: the dev fleet (code review, Ship, Maintainer, grading, graduation, security scanning) stays on by default; no scheduled backups (the updater keeps one pre-upgrade dump); minimal limits with one install-wide spend limit.

## Supersedes

The earlier decision that the Steward owns unsticking.
