---
name: engineering-standards
description: "Sets the engineering rules every code change meets in any repository: follow the repo's own instructions, test behaviour, keep diffs small, no secrets. Use before writing or reviewing code."
---

# Engineering standards

A repository's own rules come first. They are in its `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md` and CI config, and any
conventions those name.

- Read the repo's instructions before the first edit: the root `AGENTS.md` or `CLAUDE.md`, and the nearest one to each
  folder you change (a nested one applies to its folder). The kernel's task note names where a repository's own are.
- Follow the repo's conventions, layout and tooling: its formatter, linter, typecheck, test runner and package manager.
  Where the repo is silent, match the code beside yours.
- Reuse what exists (helpers, types, the library already in use) before writing new code; one implementation, not a copy.
- Test the behaviour you change, at the seam a caller uses, in the repo's own test style. Run the checks the repo names
  before you commit.
- Keep the diff small and on the brief: no unrelated clean-ups, renames or reformatting. Name anything beyond the brief in
  your reply.
- Comments say the non-obvious why only. Validate input where it enters the code.
- No secrets, tokens or personal data in code, tests, logs, commits or PR text; examples use neutral values (`example.com`).
- A rule you meet twice from review is a check waiting to be written: add it to the repo's lint or tests where it has them.
- In the AidenHQ product repository, load `aidenhq-product`: it adds that repo's conventions.
