# ADR 0039: Code review runs each vendor's own reviewer

Status: accepted (2026-12-12)

## Context

The code-review module wrapped finder recipes, lenses, plans and combos of our own around each engine, so what reviewed a PR was our prompting as much as the vendor's reviewer.

## Decision

- Three engines, each running its vendor's native review with no prompt of ours: Codex (`codex exec review`), Claude Code (the `/code-review` skill) and codegenie (its native review mode).
- The custom recipes, lenses, plans, combos and the whole-repo audit recipe are gone.
- The review box loads no repository guidance (a PR's text is untrusted), so the conventions bind authors and builder agents, and rules that can be checked are checks.

## Consequences

Review quality follows the vendors' reviewers. A repeated review miss becomes a convention, a lint rule or a test ([R:code.corrections-become-checks]), not a prompt.

## Supersedes

none
