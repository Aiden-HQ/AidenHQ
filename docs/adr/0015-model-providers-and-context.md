# ADR 0015: Model providers behind one interface, and a context persisted per work item

Status: accepted (2026-12-06)

## Context

The legacy gateway proxied one active provider per install through adapters, and every job rebuilt its prompt from live
files. The core loop calls providers directly (spec 4.3, 11.2) and must replay a work item exactly after a retry.

## Decision

- `models` has one `Provider` interface. OpenRouter with zero data retention is the default; the user's own ChatGPT
  (Codex backend) and Claude (claude box) plans are selectable providers. No SDK.
- One provider-neutral builder makes every request body; the OpenRouter provider alone finishes OpenRouter bodies and
  always sets ZDR. Roles (`default`, `checker`, `advisor`, `chat`) map through the active provider's picks.
- Caching by construction: a byte-stable prefix, a per-agent session affinity, Anthropic `cache_control`.
- One stream timeout: a 120 s idle cut, reset on every byte; no first-event deadline.
- A work item's rendered context is persisted once by its first attempt and replayed by every later attempt.

## Consequences

- Phase 3a fills module prompts, skill roots and recipe scopes; phase 5 binds the active provider and the facts to
  settings. Context growth is never compacted: a request past the model's window fails loudly.

## Supersedes

none
