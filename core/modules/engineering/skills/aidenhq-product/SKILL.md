---
name: aidenhq-product
description: "Covers working in the AidenHQ product repository: the live product is core/; which tests to run and the one-way conventions CI and the reviewer enforce. Use when the task's repository is the AidenHQ product."
---

# Working in the AidenHQ product repo

Read `docs/conventions-code.md`, `docs/conventions-design.md` and `docs/conventions-safety-delivery.md` whole with `cat` (each fits one
output; the rules are cited by id, `[R:design.one-way]`). Read `CLAUDE.md` by section
(layout; "Build and test" with `sed -n` on its line range): it is longer than one output shows.

- **Build in `core/`.** It is the product (`core/AGENTS.md`). A task or issue that cites a path under `kernel/`, `modules/` or
  `services/` names the retired legacy product (history on the `legacy` branch): find the same code under `core/` and fix it
  there; if `core/` has no such code, the bug is moot.
- **Rules live in the conventions** (`[R:design.rules-once]`): cite an id, never copy the text into a handbook.
- **Gates in code.** Writes are approval records decided in the kernel (`core/src/writes/`, `core/src/policy/`).
- **Neutral examples** in tests and docs (`acme`, `example.com`, documentation IP ranges).
- **Shared code:** after editing a file `scripts/sync-shared.ts` lists, run `node scripts/sync-shared.ts`; a lint check fails on drift.
- **An SDK change ships once:** test its consumers against the packed SDK before opening the `kernel/sdk` PR, as
  `kernel/sdk/README.md` ("Releasing") says, so one release carries everything they need.
- **Before pushing:** `node scripts/ci-local.ts` runs the suites CI runs for your diff (`--list` shows the selection). A ship fix
  round runs only the suites its own fix touches (the `ship` skill).
