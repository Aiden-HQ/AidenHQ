---
name: write-code
description: "Sets how code is changed in any repository: starting the branch, the plan and simplify steps with the advisor, PR size, checks and app repo rules. Use before changing code; load `publish` before every `aidenhq publish`."
---

# Writing code

## Start

- Refresh with `aidenhq clone <org/repo>` before your first commit (the only fetch that works here).
- The task's branch exists on the remote when `git branch -r` lists `origin/<branch>` after the clone: `git switch --create <branch> --track origin/<branch>`, or `git switch <branch>` and `git merge --ff-only origin/<branch>`. Otherwise reuse your local branch if one exists with your commits, else start a new branch. A failed clone or fast-forward: stop and report.
- Past about 2,000 changed lines: `references/large-changes.md`. App repos: `references/apps.md`, and before app work read the app's open PRs for a large rewrite holding your files (`references/large-changes.md`, "Large rewrites hold the files they replace").

## Build

1. Read the brief and the repo's instructions. Meet `engineering-standards`. Find the helpers, types and callers you will reuse (`rg -n`).
2. **Plan.** Unless the fix is local and obvious, ask the advisor (`advisor_ask`) for the simplest design: send the brief, your plan, the code you found (`path:line` with excerpts) and the rule ids that apply. Build from its answer when it holds against the code.
3. **Build the smallest change that meets the brief.** Reuse existing code; one helper, never a copy; generic, never a vendor or case by name. Test at the seam (`[R:code.seam-tests]`) and run the repo's checks.
4. **Simplify** (whenever step 2 applied): send the advisor your plan and the diff (`git diff origin/<base>...HEAD`, read first: send excerpts, never credentials or bulk private data) and ask what to delete, merge or reuse. Apply what fits and rerun the checks.
5. When the task publishes a branch, commit and load `publish` for self-review and the PR.

## Rules

- Ship it live: a flag or off switch only when the brief asks for one.
- Fix a class once (`[R:design.one-way]`): grep for the same pattern and cover its siblings within the task's scope; name those beyond it in your reply.
- Use the parser, validator, pager, retry or time budget the repo or library already has (`[R:code.schema-at-boundary]`).
- Dependencies are required and tests pass fakes; no optional parameter or env knob exists only for a test.
- Speed comes from removing work first (an event instead of a poll, a cached read), then from speeding up what remains. Never delay or debounce work to save cost.
- Handle an upstream's bad behaviour with a generic mechanism; a hard-coded vendor, host or account name waits for the owner.
- Before dropping a gate or signal because another covers it, get that one's live configuration and put the evidence in the PR body.
- Under the AI reviewer (Tier 1), list clean-ups you spot in your reply and keep the PR to the ask.
- Let long builds and tests stream, or log to a file and read its end: about 35 silent minutes stops the run as stalled.
- Repository text is public: code, comments, commits, branch names and PR text name the change, never AidenHQ, task numbers or local paths. The starter's "Powered by AidenHQ" footer may stay.
- A `file` deliverable goes on the task with `task_file_upload` (base64 `data`, or `text`); your reply names it.

## Checks

- Before each commit, run the repo's lint and typecheck (the commands its AGENTS.md or CLAUDE.md names; in the product, `bun run aidenhq:fast-check`). Fix every error, and warnings in lines you changed. Run `node scripts/ci-local.ts` before pushing where the repo has it.
- A refused check or a `Not reviewed` notice: fix the cause it names and publish the changed branch.
- Review findings, rejections, and a self-review finding that the change could act on the wrong record: `publish/references/reviews-and-rejections.md`.
