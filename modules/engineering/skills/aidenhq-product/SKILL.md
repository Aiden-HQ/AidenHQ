---
name: aidenhq-product
description: "Covers working in the AidenHQ product repository (modules/, services/, scripts/, ops/): which tests to run, sync-shared and the one-way conventions CI and the reviewer enforce. Use when the task's repository is the AidenHQ product."
---

# Working in the AidenHQ product repo

Read `docs/conventions-design.md` and `docs/conventions-safety-delivery.md` whole with `cat` (each fits one output). Read `CLAUDE.md` by section
(layout, deploy flow; "Build and test" with `sed -n` on its line range): it is longer than one output shows.

- **One way, generic core.** New behaviour is an agent definition, handbook text, a module `prompts:` entry (cross-agent) or a
  module skill (`modules/<m>/skills/<name>/SKILL.md`), never a special case. Extend the existing path (grep the concern
  first) and delete the one it replaces; variation lives in a module behind one interface. One authority per concern: kernel
  for identity, credentials, policy and write tiers; `notify` for the owner; the wake inbox for starting jobs. A rule lives
  once and is linked, never copied into handbooks. A new path gets a security review before it switches on.
- **Gates in code.** Writes are approval records tiered in the kernel (`kernel/src/tier.ts`). Changes to
  `modules/ai-reviewer` or other `REVIEWER_CODE` paths run CI's reviewer eval: nothing to run by hand.
- **Neutral examples** in tests and docs (`acme`, `example.com`, documentation IP ranges).
- **Shared code:** after editing `kernel/sdk/src/{caller,fence,source-store}.ts`, `kernel/sdk/src/vendor/` or the design
  system's theme, run `node scripts/sync-shared.ts`; a test fails on drift.
- **An SDK change ships once:** before opening a `kernel/sdk` PR, build and test its consumers against the locally packed SDK
  (`scripts/sdk-pack.ts`), so the one SDK release carries everything they need; the consumers' PR then pins the published version.
- **Before pushing:** `node scripts/ci-local.ts` runs the suites CI runs for your diff (`--list` shows the selection). A ship fix
  round runs only the suites its own fix touches (the `ship` skill).
