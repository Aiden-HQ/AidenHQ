---
name: write-code
description: "Sets how code is changed in any repository: starting the branch, PR size, checks, rejections, code-review findings and app repo rules. Use before changing code; load `publish` before every `aidenhq publish`."
---

# Writing code

## Start

- Before your first commit, refresh with `aidenhq clone <org/repo>` (the only fetch that works here). A first clone
  (`cloned into`) holds exactly the code host's branches; on a refresh, a remote branch exists only if an
  `origin/<branch> is at …` line names it.
  - The task's branch exists: `git switch --create <branch> --track origin/<branch>`, or `git switch <branch>` to your local
    one and fast-forward it (`git merge --ff-only origin/<branch>`).
  - It doesn't: start a new branch, or keep your local one as it is.
  - A failed clone or fast-forward: stop and report. Build on the branch's existing commits (rebasing is fine).
- Split work by area past about 2,000 changed lines, into as few PRs as the areas need, each merged in turn: `references/large-changes.md`.
- App repos: `references/apps.md`. Before app work, check the app's open PRs for a large rewrite holding your files
  (`references/large-changes.md`).

## Build

- Meet `engineering-standards` before writing code: it holds the code and design rules. Pin a refactor first (`[R:code.refactor-pin]`) and keep what you add readable in one pass (`[R:code.reader-load]`).
- Before building anything beyond a small fix, ask the advisor (`advisor_ask`: the decision as `question`, your plan and the facts as `context`) for the simplest design that
  meets the need: give it your plan, the facts you gathered and what the live system already records. Check its answer against
  the request and the evidence, then build the simplest design that meets the need (`[R:design.simplest]`), and ask again before
  publishing if the diff has grown well past the plan.
- Ship it live: a flag or off switch only when the request asks for one.
- Shape a fix as one rule that covers the whole class (`[R:design.one-way]`). Handle the failures the real system produces; rare
  ones throw a message that names the cause.
- Before writing a parser, validator, pager, retry or time budget, find the one the repo or library already has and use it
  (`[R:design.one-way]`, `[R:code.schema-at-boundary]`).
- Meet a review finding by simplifying the function it points at; the fix adds no layer.
- A second copy of a block longer than about five lines is extracted in the same change; an export with no production caller is
  removed with its test.
- Dependencies are required and tests pass fakes; no optional parameter or env knob exists only for a test.
- Tests (`[R:code.seam-tests]`, `[R:code.test-tiers]`): a flow through the real entry, edited into the existing flow file; a fix adds at most the test that fails without it, and no unit test a flow already covers. Run `node scripts/ci-local.ts` before pushing.
- Improve speed by removing work first (an event instead of a poll, a cached read, a narrower query), then by speeding up what remains.
- Fix a UX or bug class everywhere it occurs within the task's scope: grep for the same pattern and cover those siblings in the same PR; name occurrences beyond the brief in your report or ask the delegator.
- Before dropping a gate or signal because another one already covers it, get that one's live configuration (from the delegator or the brief when you can't read it yourself) and put the evidence in the PR body.
- Handle an upstream's bad behaviour with a generic mechanism; a hard-coded vendor, host or account name is a special case and waits for the owner.
- Work runs at once; cut cost by cancelling, reusing or going incremental, never by delaying or debouncing.
- Under the AI reviewer (Tier 1), list clean-ups you spot in your reply and keep the PR to the ask.
- Find a symbol with `rg -n`, read that range with `sed -n`, and note what you learned in your plan so you can use it later.
- Let long builds and tests stream, or log to a file and read its end: about 35 silent minutes stops the run as stalled.
- The reviewer eval (`modules/ai-reviewer`) runs in CI on every PR that touches the reviewer: open the PR and read CI's result.
- Image CVEs are the PR's `image-scan` check: in the product repo its findings are advisory, and the check fails only when the scan couldn't run. Never install or run grype in your box: its vulnerability database is about 3.6 GB and nothing sweeps it. Prove image-scan changes with the PR's `image-scan` check; read deployed-image findings from `src_security`.
- Repository text is public: code, comments, commits, branch names and PR text name the change, never AidenHQ,
  task numbers or local paths. The starter's "Powered by AidenHQ" footer may stay.
- A `file` deliverable goes on the task with `task_file_upload` (base64 `data`, or `text`); your reply names it.

## Checks and reviews

- Before each commit, run the repo's lint and typecheck (the commands its AGENTS.md or CLAUDE.md names; in the product, `bun run aidenhq:fast-check` at the root). Fix every error, and warnings only in lines you changed.
- The `code-review` check fails on critical and high findings: fix them. List its others in your reply under
  "Non-blocking code-review findings" with the PR link.
- A **self-review** finding that the change could act on the wrong record — a false match, or the wrong target or
  recipient — is not a note to publish on once the code confirms the risk. Before you ask the brief's author, take
  every already-open PR it is on out of automatic merging: `pr_hold` it; when this task did not open it (a handed-off
  PR whose cancelled task cannot hold it), ask its delegator — or the owner when there is none — to hold it, and ask
  the brief's author only once `pr_state` shows the hold on. Then `ask` the brief's author to confirm or amend the
  contract and implement the answer, or fix it inside the brief when the author has no part to play. The author's
  reply ends only the wait, not the hold — `publish`'s lift does not apply here — and the hold stays until the
  corrected head is published and its checks and review pass; lift only the hold this task placed. A finding the code
  proves false is dismissed with that evidence. Other self-review findings stay non-blocking: judge each as `publish`
  says, and list any open one in the PR body.
- A refused check or a `Not reviewed` notice (code's refusal): fix the cause it names and publish the changed branch.
- **An AI reviewer rejection** comes as a task comment in your next prompt. Fix the defect it names and publish the
  changed branch (the same commits stay rejected).
  - When a second rejection names nothing still wrong at the current head, stop publishing, whatever the notice's tail
    says. Red checks don't count.
  - `ask` (it goes to the delegator, the owner when none) with a question holding both rejection ids, what the
    notes said, what you would change and what the change must do. Your final reply repeats the ids and question.
  - Publish again once a reply says what the change must do; meet any other reply with the same question.
- **Code-review findings:** Ship owns a fleet PR once it adopts it (when it opens) and files a "Ship: fix …" task for each
  finding, red check or conflict; while it has no open one, the task that opened the PR may still repair it, and when Ship
  holds the PR its comment says what resumes it (`publish` says what it does). A "Ship: fix"
  task works the kinds its brief names. The merge waits on each important finding (the wait reason, `code_review_findings`,
  or `github_pr_threads`, which lists the unresolved threads); answer each with `code_review_resolve` (`repo`, `number`, `id`,
  `word`, `reason`): `fixed` with `<what changed, commit>` after publishing the fix, or `disputed` with `<reason, file:line>`.
  Each answer closes the finding at once, and code review resolves the finding's thread. A reply in that thread
  (`fixed: what changed`) is the same answer.
  - Decide first: if the findings point at a design problem, change the architecture and simplify; otherwise fix.
  - Push one commit that fixes every finding, then mark each `fixed` or dispute it with `file:line`.
  - Answer a speculative important finding `by design:` with why it can't happen or already fails loudly; simplicity wins
    over added code.

## App repositories

- The repo's `code_review` entry in the instance settings holds its risk tier `rules`: a path rule naming `sensitive` makes
  `code-review` look harder. Ask for the paths of a new app, and of code that reads owner data, handles sign-in or identity,
  takes public input or payments, or sends messages out, to be added there. `REVIEW.md` holds the repo's house rules for the reviewer.
- A data app (`database: warehouse`) migrates by adding: tables, nullable or defaulted columns, indexes. A replaced
  column or table is dropped only by a later release, once the deployed one already runs without it, so a deploy can
  roll back.
- A security fix carries the trailer `No-Auto-Rollback: security fix`.
