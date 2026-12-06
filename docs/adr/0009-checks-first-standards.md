# ADR 0009: Standards are checks first; prose is the thin layer

Status: accepted (2026-12-06)

## Context

Rules held as prose drift, get copied into handbooks and are not enforced; a correction repeated by humans costs review time every time.

## Decision

Every repeated correction becomes a lint rule, type, test or script whose error names the fix, and its prose is deleted in the same change. What remains is one canonical text with stable rule ids (`[R:code.corrections-become-checks]`), cited by id and never copied (`[R:design.rules-once]`); a CI check fails on an unknown id or a restated rule.

## Consequences

- Mechanical rules land as checks scoped to new code; the pre-commit hook and CI run the same gate ladder (`[R:code.gate-ladder]`).
- Agent docs keep only judgment the checks cannot express: a short AGENTS.md, a GLOSSARY.md and ADRs.

## Supersedes

The convention "a convention is text, not a check" (reversed).
