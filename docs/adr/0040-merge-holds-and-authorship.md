# ADR 0040: Merge holds follow the base branch's checks; authorship needs proof

Status: accepted (2026-12-12)

## Context

Ship merged on its own idea of green, and PR text could claim an author's authority.

## Decision

- A merge hold is the base branch's required checks. Where none can be read (a private repo on a free plan), Ship waits until every check that reported is green, plus the AI review. No repo merges unchecked, and the organisation is not upgraded to a paid plan. `ci-required` is marked required on our own repos first.
- A supply-chain exception entry naming a published advisory merges on green checks and an AI review that covered the entry; a person approves a new package source and an entry without an advisory, and the owner is told (owner, 2026-12-24).
- PR authorship is the App's identity or a matched outgoing-write receipt. Uncertain text never gets owner authority.

## Consequences

A repo without readable required checks merges more slowly than one with them.

## Supersedes

none
