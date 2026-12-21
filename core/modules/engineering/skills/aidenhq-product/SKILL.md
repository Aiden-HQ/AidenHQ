---
name: aidenhq-product
description: "Covers working in the AidenHQ product repository: the live product is core/; which tests to run and the one-way conventions CI and the reviewer enforce. Use when the task's repository is the AidenHQ product."
---

# Working in the AidenHQ product repo

Read `docs/conventions-code.md` whole with `cat`, then the other `docs/conventions-*.md` your change touches (design,
safety-delivery, web, `core-*`; each fits one output; rules are cited by id, `[R:design.one-way]`). With no product checkout in reach,
the same files are this skill's `references/conventions-*.md` (copies; the checkout's are the source). Read `CLAUDE.md` by section
(layout; "Build and test" with `sed -n` on its line range): it is longer than one output shows.

- **Build in `core/`.** It is the product (`core/AGENTS.md`). A task or issue that cites a path under `kernel/`, `modules/` or
  `services/` names the retired legacy product (history on the `legacy` branch): find the same code under `core/` and fix it
  there; if `core/` has no such code, the bug is moot.
- **Rules live in the conventions** (`[R:design.rules-once]`): cite an id, never copy the text into a handbook.
- **Gates in code.** Writes are approval records decided in the kernel (`core/src/writes/`, `core/src/policy/`).
- **Neutral examples** in tests and docs (`acme`, `example.com`, documentation IP ranges).
- **Shared code:** after editing a file `scripts/sync-shared.ts` lists, run `node scripts/sync-shared.ts`; a lint check fails on drift.
- **Before pushing:** `node scripts/ci-local.ts` runs the suites CI runs for your diff (`--list` shows the selection). A ship fix
  round runs only the suites its own fix touches (the `ship` skill).
- **Reviewer eval:** `modules/ai-reviewer` runs in CI on every PR that touches the reviewer; open the PR and read CI's result.
- **Image CVEs** are the PR's `image-scan` check: in this repo its findings are advisory, and the check fails only when the scan couldn't run. Never install or run grype in your box (its database is about 3.6 GB and nothing sweeps it). Prove image-scan changes with the check; read deployed-image findings from `src_security`.
