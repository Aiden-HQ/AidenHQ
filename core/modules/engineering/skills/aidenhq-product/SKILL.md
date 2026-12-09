---
name: aidenhq-product
description: "Covers working in the AidenHQ product repository: the live product is core/; which tests to run and the one-way conventions CI and the reviewer enforce. Use when the task's repository is the AidenHQ product."
---

# Working in the AidenHQ product repo

Read `docs/conventions-code.md`, `docs/conventions-design.md` and `docs/conventions-safety-delivery.md` whole with `cat` (each fits one
output; the rules are cited by id, `[R:design.one-way]`). Read `CLAUDE.md` by section
(layout, deploy flow; "Build and test" with `sed -n` on its line range): it is longer than one output shows.

- **Build in `core/`.** It is the live product (`core/CLAUDE.md`). `kernel/`, `modules/` and `services/` are the retired legacy tree: a PR
  that edits them fails CI's `legacy-tree` check without the `legacy` label. A task or issue that cites a path there: find the same code
  under `core/` and fix it there; if `core/` has no such code, the bug is moot.
- **Rules live in the conventions** (`[R:design.rules-once]`): cite an id, never copy the text into a handbook.
- **Gates in code.** Writes are approval records tiered in the kernel (`kernel/src/tier.ts`). Changes to
  `modules/ai-reviewer` or other `REVIEWER_CODE` paths run CI's reviewer eval: nothing to run by hand.
- **Neutral examples** in tests and docs (`acme`, `example.com`, documentation IP ranges).
- **Shared code:** after editing `kernel/sdk/src/{caller,fence,source-store}.ts`, `kernel/sdk/src/vendor/` or the design
  system's theme, run `node scripts/sync-shared.ts`; a test fails on drift.
- **An SDK change ships once:** test its consumers against the packed SDK before opening the `kernel/sdk` PR, as
  `kernel/sdk/README.md` ("Releasing") says, so one release carries everything they need.
- **Before pushing:** `node scripts/ci-local.ts` runs the suites CI runs for your diff (`--list` shows the selection). A ship fix
  round runs only the suites its own fix touches (the `ship` skill).
