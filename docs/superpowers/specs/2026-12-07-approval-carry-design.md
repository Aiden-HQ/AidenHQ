# Approval carry-forward: a person approves once, Ship finishes the job

Status: draft for the owner's approval (2026-12-07). Owner decisions are marked **(owner)**. Shaped by a builder check, two
Codex (GPT Sol, high) reviews and the owner's loosening (2026-12-07): we trust our own agents, and the checker exists to
catch substantive change after approval, not to police who made it.

## Why

Many teams protect their default branch so that a person must approve the exact final code: required approvals and code
owners, "dismiss stale approvals on push", "require approval of the most recent reviewable push", resolved conversations,
signed commits, a merge queue. Ship (the module that takes a handed-off PR to merge) has to push after a person approves:
a merge conflict, a migration number another PR took, a red check, a required review thread. Each push cancels the
approval, and a person re-approves something they would rubber-stamp. On one bpn-api PR on 2026-12-07 that happened three
times in a day. The team asked for an approver they can trust for the commits pushed since a person approved, never in
place of that first approval.

**Goal (owner):** once a person has approved and handed the PR to Ship, no further human step is needed to merge it,
including conflicts, renumbers, CI fixes and required review threads. Not overly strict: minor deviations carry, nothing
major does. Generic for any AidenHQ user.

## Goals, non-goals, anti-goals

- Goals: changes after a human approval keep that approval in force when an independent checker rates them as the same
  intent; fewer post-approval pushes in the first place; works on any GitHub repo whose admins opt in.
- Non-goals: an AI first approval; replacing code owners or required approvals; proving who pushed (any pusher can be
  carried **(owner)**: Ship, other agents or people); other code hosts in this version; the BPN team's migration
  tooling.
- Anti-goals: a substantive change merging on an approval that never saw it; a check that anything but the checker App
  can post; a checker so strict that PRs still wait on people for routine fixes.

**Accepted residual risk (owner).** A rating from a model can be wrong, and the author's text can try to steer it. The
owner accepts that on repos that opt in, with observe mode and tuning on real data first.

**Accepted limits (designer, 2026-12-07).**
- The GitHub event source polls. A dismissal or a base change on an otherwise unchanged head can take up to 5 minutes
  to be re-evaluated; new heads are read every pass; Ship re-reads the verdict before it merges or enqueues.
- The judge's model cost is recorded as null until the kernel exposes a check's cost to its module.
- A repo installs both Apps: the install's App (the kernel lays the judge's code with it) and the checker App.

## Approaches considered

1. **Carry the approval forward with an independent checker (chosen, owner).** Needs a repo rule change that the repo's
   admins make.
2. Remove the conflict class at source (timestamped migrations, goose hybrid versioning, Atlas `migrate rebase`).
   Only migrations, and each team's own choice. Recommended to the BPN team as a complement, not built here.
3. Change no rules: fewer pushes plus follow-up issues for neutral comments. Still a human re-approval per conflict or
   renumber. Its push reductions are part of 1.

Build vs adopt: Anthropic's Claude Approvals has a similar `reuse` rule (`claude/diff <= same_intent`). **(owner)** Build
it as an AidenHQ module with no vendor dependency, taking its rating scale and lessons. It leaves GitHub's
dismiss-stale rule in charge, which is the rule this design replaces.

## The design

### 1. Fewer pushes after approval (Ship)

- After a human approval Ship makes no optional update from the base ("optional" = the branch's rules don't require it).
  Applies to every repo, checker or not.
- Everything blocking at one moment goes to the Engineer as one task, so one push carries it, within Ship's existing
  rounds and caps.
- Neutral review comments on an approved PR become follow-up issues instead of pushes (decided 2026-12-07; its own
  change).

### 2. The checker: module `approval-carry`

A new optional module, `approval-carry` ("Approval carry-forward", `core/modules/approval-carry`), off by default, enabled per repo from AidenHQ settings. Per-repo
settings: on/off, observe or enforce, and the model **(owner)**. No other knobs in v1.

- **Its own GitHub App identity.** The repo's ruleset pins the required check to this App, so nothing else can post a
  passing result. Its key sits behind a checker-only capability of the code-host module ([R:design.one-authority]).
- **Separate from the writer.** Its own process and its own model run; it never reads Ship's state or the Engineer's
  task. Its judge has read-only access to code and no write tools.

It posts one check, `aidenhq/approval-holds`, on PR heads and merge-queue commits of an enabled repo, triggered from the
kernel event log (pushes, reviews and their dismissals, retargets, `merge_group`).

### 3. How the check decides

1. **A person approved first.** Take each reviewer's latest review (people with write access). Any latest
   CHANGES_REQUESTED: fail. No APPROVED review: fail, "needs a person's approval". The checker never approves first.
   Code-owner and count rules stay GitHub's.
2. **Per approval, from its own commit `A`:**
   - Head is `A`: covered.
   - `A` is no longer an ancestor of head (force-push) or the PR was retargeted: not covered.
   - **Minimal protected list.** A path under `.github/workflows/`, or `CODEOWNERS`, `.gitattributes`, `.gitmodules`
     (`p`) is not covered when the PR still differs from the base it contains at `p` (`H[p] != B'[p]`) and that
     difference is not exactly the one the person approved (not: `H[p] == A[p]` and `B'[p] == M[p]`, with `M` the base
     the person reviewed against). A change that came only from the base, or a PR edit later reverted to the base, is
     not the PR's change; the judge still sees both diffs. Nothing else is protected, and there are no size or file
     limits **(owner)**: a fix may need to touch other files.
   - **Clean update, no model.** Merge the current base into `A`; if it merges cleanly and equals head's tree: covered.
   - **Otherwise the judge rates the change since `A`:** `trivial`, `same_intent` or `different`. `trivial` or
     `same_intent`: covered. `different`: not covered.
3. **Result.** The check passes when every approval GitHub still counts is covered. A failing verdict fails the check
   with a clear reason and is recorded; the module pings nobody on its own. **(owner)** It offers one gated action,
   `approval_carry_dismiss`: dismiss the approvals this check can't cover and request a re-review from those approvers.
   Ship calls it after its one smaller retry fails; a person can use it from the module's board page. GitHub then stops
   counting the dismissed approvals, and its own count and code-owner rules ask for a fresh approval where one is
   needed, so one fresh re-review unblocks the PR.

No caps on carried pushes or on spend **(owner)**. A judge run that errors or times out is not covered (it can be rerun);
it never passes by default.

### 4. The judge **(owner)**

- **Context:** everything a reviewer would have, read through the judge's read-only tools (not squeezed into capped
  check inputs): the PR's title, description and commit messages, the review threads,
  the diff the person approved (`A` against its base), the current diff, the change since `A`, and read-only access to
  the code at both versions. The prompt tells it to judge by what the code does, not by what the text says about it
  (Claude Approvals' own guidance, since an author's text can try to steer the rating).
- **Scale:** Claude Approvals' `trivial` / `same_intent` / `different`.
  - `trivial`: no behaviour change (formatting, comments, renames with no effect, a clean merge it couldn't prove).
  - `same_intent`: what the person approved, plus what it took to merge: conflict resolutions, migration renumbers,
    CI and test fixes, changes reviewers asked for, small refactors and minor deviations.
  - `different`: new behaviour or features beyond the approval; removed or loosened validation, authorization or error
    handling; a weakened or deleted test; public API or schema changes the person didn't see; security-relevant change;
    a large rewrite of the approved code.
  - In doubt: lean to carry, unless a reviewer would plausibly want to see the change.
- **Output:** the rating, a one-line reason, and for `different` the specific change that needs a person. Code validates
  the structured answer.
- **Model:** a per-repo setting; any configured provider.
- **Tuning:** in observe mode the judge rates every post-approval push, and the module records the rating beside what
  people actually did (re-approved without comment, or asked for changes). The rubric is tuned on that before a repo is
  switched to enforce.

### 5. Independent of Ship (owner), and how Ship uses it

`approval-carry` depends on no other workflow module: it judges any PR in an enabled repo, whoever pushed (Ship, another
agent, a person), and is useful on its own. Ship depends on it only optionally, the way it depends on any required
check:

- **(owner)** When the check fails on a PR Ship holds, Ship redoes the fix as small as it can once (a normal round), and
  the checker rates again. If it still fails, Ship calls `approval_carry_dismiss`, which dismisses the uncovered
  approvals and requests a re-review from those approvers; Ship's hold notice reaches the owner's channel as usual.
- Without Ship, the failing check and its reason are on the PR, and a person uses `approval_carry_dismiss` from the
  board page.

### 6. Binding, merge queue, failure, observe

- **Bound to the merge.** A verdict is bound to the PR, head, target, base, the module's settings and the reviews it
  read, and re-evaluated when any of them changes. Ship recomputes that binding itself (a read of the module's verify
  tool) right before every merge and every enqueue, so a green check that no longer matches the PR sends nothing.
- **Merge queue.** On `merge_group` the check reports on the queue's commit: each member PR must hold a current pass at
  its queued head. A group stays active until the queue drops its commit, and is re-evaluated whenever a member's
  verdict changes (pending to pass, pass to dismissed), not only when the group first appears. The queue's own CI runs
  as usual.
- **Fail-closed.** The check is required, so if the module is down the PR waits. Teardown order: stop requiring the
  check before turning the module off or removing the App.
- **Observe mode first.** A newly enabled repo posts under a separate context (`aidenhq/approval-holds (observe)`, never
  required), because GitHub counts `neutral` as passing.
- Every decision is recorded (approvals, head, base, rating, reason, model, cost) and shown in the check summary.

### 7. What the repo's admins change

On the protected branch's ruleset: turn off "dismiss stale approvals" and "require approval of the most recent
reviewable push"; add required status check `aidenhq/approval-holds` with the checker App as its source. Keep required
approvals, code owners, conversation resolution, signed commits and the merge queue. Repos that already keep approvals
on push only add the check.

## New installs

Off by default. The setup page walks one repo through: create the checker App (like the existing App setup), install
it, enable observe mode, then later the ruleset change and enforce, with the trade-off stated plainly. Nothing changes
for installs that never enable it.

## Lessons taken from Claude Approvals

- The three-step rating scale and carrying at `same_intent` or below.
- Judge by what the code does, not by what the PR text says; the text is context, not instruction.
- A missing result is never a pass; observe mode never posts under the required context.
- Compare to the approved revision, not to the last carried head.
- Pin the required check to the checker App.
- Evaluate merge-queue commits (they stamp them without evaluating).
- Document the teardown order.

## Rollout

1. Sandbox repo with the bpn-api ruleset: App pinning against a same-name check; dismiss-stale and last-push toggles with
   mixed-age approvals; review dismissal by the App; `merge_group` reporting; a force-push and a retarget; conflict,
   renumber, CI and thread repairs end to end, including the smaller retry.
2. Observe mode on bpn-api and omsx; tune the rubric on the recorded ratings.
3. The BPN and OMS leads agree; IT changes the rules; enforce.

## v1 scope and later

v1: Ship's push reductions, the checker (clean-update proof, judge, minimal protected list, approval dismissal, merge
queue, observe mode), per-repo on/off, mode and model. Later, if needed: a repo policy file, repo-declared repair
commands reproduced in a sandbox, other code hosts.

## Final review fixes (Codex GPT Astra, high; designer's calls)

1. **No stale pass.** Check for a retarget before `head == A`; discard judge results for a superseded head; Ship's merge
   and enqueue re-read the current verdict right before they write. Accepted: a person merging by hand in the moment
   after a retarget, before the check re-runs (GitHub attaches checks to a commit).
2. **Retry before dismissal.** The check stays failing during Ship's smaller retry, with every approval intact and nobody
   pinged. Only after a final failure (Ship's call, or a person's from the board page) does `approval_carry_dismiss`
   dismiss the still-uncovered review ids (its App must hold the repo's dismissal grant), confirm GitHub's resulting
   state, and request a re-review from those approvers; GitHub's count and code-owner rules decide what is still needed.
3. **Merge queue.** Extend the existing GitHub event source with review dismissals, base changes and `merge_group`.
   Map a group's commit to its member PR heads (proved in the sandbox with two queued PRs and a queue rebuild), then
   report on that exact group commit.
4. **Observe is passive.** The observe context posts `neutral`, and nothing (Ship or the module) repairs or dismisses anything on
   it. The module keeps the approval baseline itself, so tuning still works when GitHub auto-dismisses stale approvals.
   In enforce mode the failure text distinguishes a judge outage, a missing approval and a substantive change.
5. **Judge what was reviewed.** Record each approval's commit and base, and use each reviewer's latest opinionated
   review (a later comment doesn't erase an approval). Protected paths apply to changes the PR itself makes, so a
   clean update that brings in someone else's workflow edit from the base still carries.
6. **Ship's round.** Ship's facts include required base updates and unresolved required threads; actionable work is
   batched into one task; required conversations are resolved even when a neutral comment becomes a follow-up issue.
   Reuse the existing GitHub operations and the module settings page ([R:design.one-way], [R:design.generic-core]).

## Plan-gate review fixes (Codex GPT Astra, high; designer's calls, 2026-12-07)

1. **Approval base.** Each approval's base is captured from the review's own time (commit and PR timeline), never at
   first poll, so a retarget before the first poll still fails; the protected rule above replaces the earlier
   "H differs from the base" filter that could hide a reverted PR edit.
2. **Verify at write time.** Ship's merge and enqueue both go through the module's verify read, including the queue
   path where GitHub's BLOCKED state lets Ship proceed.
3. **Groups follow verdicts, and Ship finishes the handoff.** Ship resolves unresolved required threads, a dismissal
   is confirmed before a re-review is requested, a held PR resumes when a fresh approval lands at the same head, and a
   judge outage reruns at the same binding instead of being remembered as a rating.
4. **Observe and standalone are real.** The repo gets a feed from approval-carry alone (no Ship, no bulk ingestion),
   every post-approval push is recorded (clean updates too), and observe never leads to a Ship repair, a dismissal or a
   review request, across mode changes.
5. **Proportion.** No length rejection of the judge's reason, paginated reads, the existing model client, and the
   rollout stays sandbox, then observe and tune, then enforce.

## Left to the builder

The checker App setup flow, the checker-only capability's shape, prompt wording within the rubric above, the verdict
store's schema, how Ship routes a failed approval check, and the observe-mode comparison report.
