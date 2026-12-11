# ADR 0004: One owned agent loop; the coding harness is a tool

Status: superseded by ADR 0024 (2026-12-08): the owned loop is deleted; every agent runs in its computer

## Context

Every agent turn today is a Codex process started in a container: wake to first model call has a p50 of 17 s and a p99 of 37 min.

## Decision

One agent loop, owned by us: build context from Postgres, call the model provider directly with prompt caching, parse output strictly, run tools through one policy check. Coding is a tool: a coding agent calls `code_session`, one durable step that starts a tuned coding harness in an agent computer.

## Consequences

- Each workload picks one model by recorded-task evals.
- Pushes and PRs from a coding session go through the kernel's signed write path; "done" means evidence attached, not the model's word.

## Supersedes

The earlier decision to run a Codex process for every agent.
