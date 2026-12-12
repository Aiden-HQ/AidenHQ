---
name: engineering-standards
description: "Sets the engineering rules every code change meets: types, boundaries, tests, comments, checks. Use before writing or reviewing code in any repository."
---

# Engineering standards

The rules live in the conventions, each as a bullet with a stable id (`[R:code.no-any]`). This skill states none of them.

## Read

1. `references/conventions-code.md`, in full: it applies to every code change in every repository.
2. `references/conventions-design.md` when a `design` rule id is cited to you and before a design decision: `design.one-way`
   and `design.simplest` apply in every repository. In the AidenHQ product repository also read `docs/conventions-safety-delivery.md`
   (the `aidenhq-product` skill points there). Another repository's own CLAUDE.md or AGENTS.md adds to these and never replaces them.
3. For work under `core/`, also the `references/conventions-core-*.md` that cover the area you change (and `references/conventions-web.md` for React code): `store` (state, events, data, migrations), `runtime` (tool policy, model request, agent loop), `modules` (SDK, module sandbox, executors, Board), `sandbox` (boxes, code sessions).

## Apply

- Meet each rule as you write the code; the repository's checks (typecheck, lint, boundary check) enforce the mechanical ones
  and their messages name the fix.
- Cite an id where it carries information: a review finding that breaks a rule names its id in the title, and a deliberate
  deviation names the id it departs from and why. Routine commits and PR replies need no citations.
- A correction you or a reviewer make twice is a check waiting to be written (`[R:code.corrections-become-checks]`): file it
  as a lint rule, type, test or script rather than adding prose.
