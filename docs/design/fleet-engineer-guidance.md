# Simpler code from fleet Engineers: a short handbook with advisor steps

Status: design, awaiting owner approval (2026-12-13).

## Why

Blind grading of 36 diffs merged after the core cutover (2026-12-10..13), by Claude Opus and Codex Sol against
`docs/conventions-*.md`, rated half to three quarters of the Engineers' merged changes as needing another pass. The
owner's own Claude Code sessions scored somewhat better on the same rubric. The Engineers' weakest dimensions were
simplicity and architecture, not correctness:

- logic pasted two or three times instead of one helper;
- over-built machinery where the repo already has a helper (a hand-rolled readiness poll instead of compose `--wait`;
  JSON packed into a notice subject plus a regex shim);
- vendor or source special cases inside generic modules;
- conditions detected by regex on English error text;
- unrelated fixes bundled into one change.

Several of these were later rewritten on main by other PRs, and at least 8 of 152 merged Engineer PRs needed a
follow-up defect fix.

The rules against every one of these already exist in `write-code` and `engineering-standards`. Engineers do not follow
them:

- Only 14% of Engineer tasks (70 of 502) made any advisor call, although `write-code` tells them to ask before anything
  beyond a small fix.
- An Engineer reads about 7,000 words of guidance before writing code.
- The native reviewers (self-review and the PR's gate) are bug-focused, so design problems pass them.

Published evidence agrees:

- weaker models skip long procedures;
- a model's self-critique with no external signal changes little;
- concrete feedback from a check does work.

The owner chose guidance over gates (2026-12-13): "We trust our models and agents… As smarter models release, the harness will only make them worse." So the fix is a much shorter handbook whose steps sit where they are used, with the advisor at fixed stages, all in text that is easy to change as models improve.

## Goals

- The code Engineers merge into main is simple and fits the existing architecture: one helper rather than copies, the
  repo's existing mechanism rather than a new one, generic rather than special-cased, only what the brief asks.
- The Engineer's guidance is short and simple enough for a less capable model to follow, and easy to edit as models
  change.
- The advisor is asked at the stages where it helps most: before code, and on the finished diff.

## Non-goals and anti-goals

- **No gates in the kernel or harness** (owner, 2026-12-13): the steps are guidance only. No publish refusals, no
  enforced plan records, no new tool, memo fields or kernel records.
- **No new product lint rules** for this.
- **Native code review untouched.**
- **The Engineer model is unchanged.** The advisor stays `amazon/ergo-1.0`, an open model on OpenRouter.
- **No imported third-party skill packs.**
- **Anti-goal:** a handbook that grows. This change must leave the Engineer reading clearly fewer words than today's
  ~7,000.

## Approaches considered

- **Code-enforced design pass.** An advisor pass on every substantial diff, gated at publish (the first draft of this
  doc). Rejected by the owner: gates make smarter future models worse, and they are hard to change.
- **Mechanical lint only.** It misses over-building and architecture fit, the biggest class.
- **A short handbook with advisor steps at fixed stages. Chosen.** It costs about two advisor calls on a non-trivial
  change and nothing on a one-place fix. Everything stays in editable text.

## When the advisor is asked (Claude's call, per the owner's "decide at which stages")

1. **Plan, after reading the code and before editing.** For any change beyond an obvious local fix (a one-file change
   can still change a shared contract):
   - send the brief, the plan, the existing helpers and callers found with `rg` (`path:line`), and the rule ids that
     apply;
   - ask for the simplest design that reuses what exists.

   This catches a wrong approach and over-built machinery before they cost anything. It is the stage where a strong
   planner with a cheap coder helped most in Aider's measurements.
2. **Simplify, after the code works and before self-review:**
   - send the diff (`git diff origin/<base>...HEAD`) and the plan;
   - ask what can be deleted, merged, made generic, or replaced by existing code.

   This catches pasted logic, an ignored helper, special cases and bundled extras: the most common defects in the
   grading, which a plan review can't see.
3. **When review findings point at the design** (a step in `publish`): send the finding and the relevant patch, and ask
   what design change would resolve it.
4. **When the same approach has failed twice:** already in `advisor_ask`'s description.

A typical change uses two calls. `ADVISOR_CALLS` (5 a run) leaves room for stages 3 and 4, so it stays as it is. The
advisor sees only what the Engineer sends, so each step names exactly what to send.

## The handbook change

- **`agents/engineer/AGENTS.md`** says only what the Engineer is and which skill to load when. Its mechanics move into
  the skills or go away.
- **`write-code`** becomes short: the build steps below, then only the rules a model can't infer, each one line.
  - Deleted: rules repeated elsewhere, rules a tool's own messages already state, and the long mechanics of review
    findings and rejections. Those move to `publish`, cut to the steps.
  - Kept, in short form: every behaviour that is still wanted.
- **`publish`** is cut to its numbered steps.
- **Each rule lives once** ([R:design.rules-once]), stated positively.

The draft build steps for `write-code`, which replace today's "Build" list:

> ## Build
> 1. Read the brief and the repo's instructions. Find the helpers, types and callers you will reuse (`rg -n`).
> 2. **Plan.** Unless the fix is local and obvious, ask the advisor (`advisor_ask`) for the simplest design: send the
>    brief, your plan, the code you found (`path:line` with excerpts) and the rule ids that apply. Build from its answer
>    when it holds against the code.
> 3. **Build the smallest change that meets the brief.** Reuse existing code; one helper, never a copy; generic, never a
>    vendor or case by name. Test at the seam ([R:code.seam-tests]), run the repo's checks, commit.
> 4. **Simplify** (whenever step 2 applied): send the advisor your plan and the diff (`git diff origin/<base>...HEAD`) and
>    ask what to delete, merge or reuse. Apply what fits, rerun the checks, commit.
> 5. Load `publish` for self-review and the PR.

`publish` gains one step: when review findings point at the design, send the advisor the finding and the relevant
patch, and ask what design change would resolve it, instead of patching around it.

### What gets cut (from Codex's read of the three files)

- **`agents/engineer/AGENTS.md`:**
  - Keep: the mission, the skill triggers, and the rule that the scope widens only on explicit approval from the brief's
    author or the owner.
  - Cut: the tool catalogue and the delegation mechanics.
  - Move into `publish`: closing on **Done**, refused credentials, and expired approvals.
- **`write-code`:**
  - **Start:** shortened to refresh the branch, fast-forward, and stop on failure.
  - **Build:** replaced with the steps above, citing the shared rules once.
  - The large-change and app checks stay as reference links.
  - Product CI exceptions move to `aidenhq-product`, and **App repositories** moves into the app reference.
  - Pre-commit checks stay. Review handling moves to `publish`.
- **`publish`:**
  - **Closing a duplicate PR** and manual merges move to on-demand references.
  - **Merging** is cut to: Ship owns it, wait, close.
  - The wrong-target hold and the stop after a second rejection stay.
  - The **Decisions** line quota goes; the reply keeps only the decisions the next wake needs.

## Out of scope (separate changes)

- Fixing #4755, the merge rule failing every PR over 100 changed files: a bug fix, built separately.

## Revision after the first day (2026-12-14)

In the first ~22 hours after #4767 went live (52 Engineer tasks), 21% of tasks asked the advisor (14% before), but
every one asked once: about 4 at the plan stage, about 6 on review findings and none at the simplify stage, although
`write-code` was read in 45 of 52 runs. Engineers read `write-code` at the start and are in `publish` by the time the
diff exists, and `publish`'s self-review is the step they never skip. So:

- The simplify step moves from `write-code` to `publish`, as step 1 before self-review, once per branch before its
  first publish.
- "Unless the fix is local and obvious" becomes a test a weaker model can check: the plan and simplify steps are skipped
  only when the change stays in one file and changes no exported function, type or schema.
- The re-grade samples diffs merged after this revision went live.

## Measuring

After about a week:
- Repeat the blind grading on a fresh, size-matched sample of merged Engineer diffs, with the same rubric and both
  graders, and compare against the 2026-12-13 baseline (24 fleet diffs; important issues per diff 0.96 from Claude and
  1.50 from Codex; "needed another pass or worse" 50% and 79%).
- Also report advisor use per Engineer task from `core.sandboxes.run_state` (today 14% of tasks make any call), and the
  advisor's cost per merged PR.
- If quality hasn't moved and the steps are still skipped, rework the guidance first. Any harder mechanism comes back
  to the owner.

## Left to the builder

- The exact wording of the cut handbook and skills, within the above. The draft steps can be tightened, not expanded.
- Updating the tests that assert handbook text (`services/computer`, `scripts`, `core/test`) to the new text.
