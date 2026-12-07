# Approval Carry-Forward Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new optional module `approval-carry` ("Approval carry-forward") posts `aidenhq/approval-holds` (a check run from its own GitHub App). The check passes when every human approval GitHub still counts covers the PR's current head, so a person approves once and the work after that (conflicts, renumbers, CI fixes, required threads) merges without a second approval.

**Architecture:**
- `core/modules/approval-carry` is a new-core module. Its pure reducer is `src/decide.ts` ([R:core.functional-core]). Its shell is a subscriber on the GitHub change feed and on `check.finished`. The judge runs as the module's own `checks:` recipe in a credential-free box with a model token: read-only trees, no write tools, a verified receipt.
- The checker App's key is held by the kernel and reached only through a new App-only connection, `github_checker`, in the github module ([R:design.one-authority]).
- Ship uses the module optionally: it never `requires` it and only calls its dismiss tool.

**Tech Stack:** Bun, TypeScript 7, zod 4, Postgres 18 (module schema `mod_approval-carry`), `@aidenhq/core-sdk` (`defineModule`, `checks.run`/`checks.result`/`checks.verify`), GitHub REST (check runs, reviews, compare, requested reviewers), and git in the check box.

**Spec:** `docs/superpowers/specs/2026-12-07-approval-carry-design.md`. Owner decisions marked (owner) there are fixed.

## Global Constraints

- **Lane rules:** every builder follows `/private/tmp/claude-501/s/482894020476/scratchpad/rearch/lane-rules.md`: worktree, no stash or force-push, `tmo`, the Codex Sol review before push, one PR per lane, trailers and cleanup. Meet `engineering-standards`.
- **Target:** new core only (`core/`). No legacy work: cutover is about 2026-12-10 ([R:core.side-by-side]).
- **Gate on #3206:** Tasks 5, 6 and 7 touch `core/sdk/src/manifest.ts`, `core/modules/github` and `core/modules/ship`, which open PR #3206 rewrites. **Start them only after #3206 merges**, and re-read `round.ts`, `codehost.ts` and `subscriber.ts` on fresh `origin/main` first. Tasks 1-4, 2b and 8 can start now.
- **Tests:**
  - Postgres image `pgvector/pgvector:0.8.7-pg18-trixie@sha256:ab49524d18df7200b74ac9a475e1db6297fc1eb57da4c214c63d10ecc4b754fa`, in a container named `<lane>-pg`.
  - Every command runs from `core/` as `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/postgres ~/.local/bin/tmo 600 bun test <path>`.
  - Typecheck from `core/`: `~/.local/bin/tmo 600 bun run check`. Lint and boundaries from the repo root: `bun run lint && bun run boundaries`.
  - Seam tests only ([R:code.seam-tests], [R:code.tests-through-entries]).
- **Migrations:** kernel migrations take the next free `core/migrations/NNNN` on `origin/main` and are re-checked for a duplicate before merge. Module migrations are module-local (`core/modules/<m>/migrations/`).
- **No red tape:** add no approval, AI review, owner card, limit, wait or refusal beyond the spec. Specifically:
  - No caps on carried pushes or on spend (owner).
  - No size or file limits (owner). The only protected paths are `.github/workflows/`, `CODEOWNERS`, `.gitattributes` and `.gitmodules`.
  - The only knobs are per-repo `enabled`, `mode` (`observe` | `enforce`) and `model` (owner).
  - The module is off by default and is not in `core/modules/defaults.json`.
- **Exact names (spec):**
  - Required check context: `aidenhq/approval-holds`.
  - Observe context: `aidenhq/approval-holds (observe)`, conclusion always `neutral`.
  - Ratings: `trivial` | `same_intent` | `different`.
- **Fail closed:** a judge error, a timeout, a refused receipt or a missing result is "not covered". It never passes by default.
- **Observe is passive:** in observe mode nothing (module or Ship) requests reviews, dismisses, or repairs on the check's account.
- **Untrusted text:**
  - PR text, commit messages, threads and repository files are data in the judge prompt, fenced as data ([R:safety.untrusted-text], [R:core.fence-untrusted]).
  - The prompt says to judge by what the code does, not by what the text claims.
- **Patterns to copy, not reinvent:**
  - Gated writes: `tools.gated` + `sends.<tool>.recheck: true` (github `pr_merge` and `pr_apply_repair`).
  - Module posts as call effects returned by its subscriber (code-review `src/status.ts`, `src/runs.ts`).
  - A check box with `model: true` (code-review `code-review` / `code-review-plan`; its direct model call is `recipe/plan.ts:128`).
  - The test world from `core/modules/ship/test/world.ts`.
  - New feed events only through the kernel event log ([R:design.event-log]).
- **Out of scope:** "Neutral review comments become follow-up issues" is its own change (spec §1), and so are repo policy files and other code hosts.

## Review Focus

1. **A review dismissal that comes with a push.** The feed keeps reviews per head and drops that record when the head changes, so a dismissal of an older review must still emit `pull_request_review.dismissed` exactly once. Test in Task 6.
2. **A judge result that finishes after the head moved.** It is discarded, and the check at the new head never inherits its pass. Test in Task 3.
3. **The base branch moves while the PR does not.** The verdict for an unchanged head stays the same, because the clean-update proof merges into the base commit the head already contains, not the live tip. Tests in Tasks 2 and 3.
4. **Observe mode.** It never posts the required context, never requests reviewers, never dismisses, and Ship does not react to it. Tests in Tasks 3, 4 and 7.
5. **Who counts as an approver.**
   - A later COMMENTED review does not erase an approval.
   - A reviewer without write access, or a bot, is not an approver.
   - A later CHANGES_REQUESTED by the same reviewer replaces their approval.

   Test in Task 1.

---

## Contract: `github_checker` and the feed (fixed now so Tasks 1-4 and Task 6 build in parallel)

`github_checker` is the github module's App-only connection, backed by the checker App (Task 5). Its REST requests go as that App and are refused, never sent as the owner, where it is not installed. Only the `approval-carry` module lists it under `calls`.

| Tool | Class | Args | Answer |
| --- | --- | --- | --- |
| `checker_pr` | read | `{ repo, number }` | `{ state: "OPEN"\|"CLOSED"\|"MERGED", head, head_ref, base_ref, base_sha, title, body, draft }` |
| `checker_reviews` | read | `{ repo, number }` | `{ reviews: [{ id, reviewer, state: "APPROVED"\|"CHANGES_REQUESTED"\|"COMMENTED"\|"DISMISSED", commit, at, writer: boolean }] }` (`writer`: admin, maintain or write permission, and not a bot) |
| `checker_commits` | read | `{ repo, number }` | `{ commits: [{ sha, message }] }` |
| `checker_threads` | read | `{ repo, number }` | `{ comments: [{ id, reviewer, path, body, in_reply_to }] }` |
| `checker_open_prs` | read | `{ repo }` | `{ prs: [{ number, head }] }` (open PRs, REST `/pulls?state=open`, all pages) |
| `checker_compare` | read | `{ repo, base, head }` | `{ status: "ahead"\|"behind"\|"diverged"\|"identical", merge_base: sha }` |
| `checker_check_run` | write | `{ repo, sha, name, conclusion: "success"\|"failure"\|"neutral"\|null, title, summary }` (null means `in_progress`) | `{ id }` |
| `checker_request_reviewers` | write | `{ repo, number, reviewers: string[] }` | `{}` |
| `checker_dismiss_review` | destructive, gated, recheck | `{ repo, number, review_id, head, message }` | `{ dismissed: review_id }` |

New and changed feed events, emitted by `core/modules/github/src/feed.ts`:

- `pull_request_review.dismissed`
  - Data: `{ number, review_id, reviewer, head }`.
  - Source id: `review_dismissed:<review id>`.
- `pull_request.edited`
  - Data gains `changed: "title" | "base"` and `base_ref_before`.
- `merge_group.checks_requested`
  - Data: `{ head: <group commit>, base_ref, prs: [{ number, head }] }`, where `prs` is every entry up to and including this one, in queue order.
  - Source id: `merge_group:<group commit>`.

## File Structure

```
core/modules/approval-carry/
  manifest.yaml            # module, setting `approval_carry`, connection `approval_carry`, calls, subscribes, checks: approval-carry-judge
  migrations/0001_approval_carry.sql
  src/decide.ts            # pure: opinions, coverage, verdict, group verdict, binding key
  src/settings.ts          # parse/validate the `approval_carry` setting
  src/store.ts             # baseline, ratings, verdicts, re-review asks, deliveries (SQL only)
  src/evaluate.ts          # shell: read facts via github_checker, start judge runs, settle, compute verdict, owe effects
  src/subscriber.ts        # on_github, on_check, on_dismiss handlers
  src/tools.ts             # approval_carry_status, approval_carry_report, approval_carry_dismiss
  src/worker.ts            # defineModule
  recipe/judge.ts          # the box: protected paths, clean-update proof, model judge
  recipe/prompt.ts         # the rubric text (spec §4)
  test/world.ts            # approval-carry loaded beside a github_checker stand-in
  test/decide.test.ts
  test/judge-recipe.test.ts
  test/approval-carry.test.ts
  README.md                # setup guide (Task 8)
core/sdk/src/manifest.ts             # Task 5: app.identity, app.only
core/src/sandbox/codehost.ts          # Task 5: secret prefix per App
core/src/modhost/{app-account,host-api,tools,executor}.ts, core/src/runtime/computers.ts  # Task 5
core/modules/github/{manifest.yaml, src/checker.ts, src/feed.ts, src/codehost.ts, graphql/merge_queue.graphql, graphql/merge_state.graphql}  # Task 6
core/modules/ship/{manifest.yaml, src/round.ts, src/codehost.ts, src/subscriber.ts, migrations/000N_carry.sql}  # Task 7
```

---

### Task 1: approval-carry decision core (`src/decide.ts`) — start now

**Files:**
- Create: `core/modules/approval-carry/src/decide.ts`, `core/modules/approval-carry/test/decide.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces (every later approval-carry task uses these exact names):
  ```ts
  export type Rating = "trivial" | "same_intent" | "different";
  export type Review = { id: number; reviewer: string; state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED"; commit: string; at: string; writer: boolean };
  export type Baseline = { reviewId: number; reviewer: string; commit: string; baseRef: string };   // recorded when the approval was first seen
  export type Mode = "observe" | "enforce";
  export type BoxResult =
    | { kind: "clean" } | { kind: "protected"; paths: string[] }
    | { kind: "rated"; rating: Rating; reason: string; change?: string; model: string }
    | { kind: "error"; why: string } | { kind: "running" };
  export type Pre = "covered_head" | "retargeted" | "force_pushed" | "needs_box";
  export type Cover = { reviewId: number; reviewer: string; commit: string; covered: boolean; why: Pre | "clean" | "protected" | Rating | "error" | "running"; detail?: string };
  export type Verdict = { conclusion: "success" | "failure" | "neutral" | null; reason: "ok" | "missing_approval" | "changes_requested" | "outage" | "substantive" | "pending"; title: string; summary: string; uncovered: number[] };
  export function opinions(reviews: Review[], mode: Mode, baseline: Baseline[]): { approvals: Baseline[]; blocking: Review[] };
  export function pre(a: Baseline, pr: { head: string; baseRef: string }, ancestor: boolean): Pre;
  export function fromBox(a: Baseline, r: BoxResult): Cover;
  export function verdict(mode: Mode, covers: Cover[], blocking: Review[]): Verdict;
  export function groupVerdict(mode: Mode, members: { number: number; head: string; pass: boolean }[]): Verdict;
  export function bindingKey(b: { repo: string; number: number; head: string; baseRef: string; baseMerged: string; settingsRev: number; reviews: { id: number; state: string }[] }): string;
  ```

- [ ] **Step 1: Write the failing tests.** `test/decide.test.ts` imports `../src/decide.ts` (a pure reducer is tested directly):
  - `opinions: latest opinionated review per writer`:
    - An APPROVED followed by a COMMENTED from the same reviewer still yields one approval.
    - An APPROVED then CHANGES_REQUESTED yields `blocking.length === 1` and no approval.
    - `writer: false` reviews are ignored.
  - `opinions: enforce drops a DISMISSED approval; observe keeps the baseline`:
    - Enforce: `approvals` is empty.
    - Observe: `approvals[0].commit === "A"`.
  - `pre: retarget is checked before head == A`: with `baseline.baseRef = "main"`, `pr = { head: "A", baseRef: "release" }`, the result is `"retargeted"`.
  - `pre`: `head === commit` gives `"covered_head"`; `ancestor: false` gives `"force_pushed"`; otherwise `"needs_box"`.
  - `fromBox`: these are covered: `clean`, rated `trivial`, rated `same_intent`. These are not: `different`, `protected`, `error`, `running`.
  - `verdict`:
    - No approval: `{ conclusion: "failure", reason: "missing_approval" }`.
    - Any blocking review: `reason: "changes_requested"`.
    - Any `running` and nothing failing: `conclusion: null, reason: "pending"`.
    - An `error`: `reason: "outage"`, distinct from `different` (`reason: "substantive"`).
    - Every approval covered: `success`.
    - `uncovered` lists the review ids not covered.
  - `verdict: observe is always neutral`: `verdict("observe", <any failing input>).conclusion === "neutral"`, and `title` still names what enforce would have said.
  - `groupVerdict`: `success` only when every member has `pass: true`; observe gives `neutral`.
  - `bindingKey`: equal for the same input with reviews in a different order; different when `baseMerged` or `settingsRev` changes.

- [ ] **Step 2: Run them to make sure they fail.** `~/.local/bin/tmo 600 bun test modules/approval-carry/test/decide.test.ts`. Expected: FAIL, the module is not found.

- [ ] **Step 3: Implement `src/decide.ts`.** Imports only `zod` ([R:core.functional-core]). `bindingKey` returns canonical JSON (sorted reviews); the shell hashes it. `title` and `summary` are fixed English per `reason`:
  - Outage: "the approval checker could not rate the change; it will be rated again".
  - Missing approval: "needs a person's approval".
  - Substantive: "a change since <reviewer>'s approval needs a person: <detail>".

- [ ] **Step 4: Run the tests to make sure they pass.** Same command. Expected: PASS.

- [ ] **Step 5: Commit.** `git add core/modules/approval-carry/src/decide.ts core/modules/approval-carry/test/decide.test.ts && git commit -m "feat(approval-carry): pure decision core for approval coverage"`

---

### Task 2: the judge recipe (`recipe/judge.ts`) — start now

**Files:**
- Create: `core/modules/approval-carry/recipe/judge.ts`, `core/modules/approval-carry/recipe/prompt.ts`, `core/modules/approval-carry/test/judge-recipe.test.ts`

**Interfaces:**
- Consumes: `Rating` (Task 1) is duplicated as a string-literal union in the recipe, which runs in the box and imports nothing from `src/`.
- Produces:
  - `export async function judge(ws: string, out: string, spec: JudgeSpec, env: { baseUrl: string; token: string }): Promise<JudgeResult>`.
  - The CLI `main` writes `JudgeResult` to `$AIDENHQ_RESULT`.
  - The box layout is fixed by the kernel:
    - The workspace is the current head `H` (the run's `sha`).
    - The trees of the `sha` fields are at `/aidenhq-out/<field>/`. There is no `.git`; build history as `ship/recipe/repair.ts` does.
    - The kernel lays each commit once, under the first field naming it. A field equal to the head is the workspace (see `core/AGENTS.md` "Check runs" and `core/src/sandbox/check.ts`; confirm against that code).
    - The recipe resolves each field through `treeOf(field, spec, ws, out): string`: the workspace when the sha equals `AIDENHQ_HEAD`, else `/aidenhq-out/<first spec field (in manifest order) with the same sha>/`.
    - The common fix push with no base merge has `approved_base === base_merged`.
  ```ts
  type JudgeSpec = {
    approved: string;       // sha: A, the approval's commit
    base_merged: string;    // sha: B', merge base of H and the base branch tip (the base commit the head contains)
    approved_base: string;  // sha: M, merge base of A and B' (Task 3 reads it via checker_compare)
    model: string;          // text: the repo's model setting
    context: string;        // input: sha256 of the uploaded context file (Task 2b), laid at /aidenhq-out/context:
                            //   { title, body, commits: [{ sha, message }], threads: [{ reviewer, path, body, in_reply_to }] }, uncapped
  };
  type JudgeResult =
    | { kind: "clean" } | { kind: "protected"; paths: string[] }
    | { kind: "rated"; rating: "trivial" | "same_intent" | "different"; reason: string; change?: string; model: string }
    | { kind: "error"; why: string };
  ```
- The manifest entry (written in Task 3):
  `checks.approval-carry-judge: { recipe: recipe, argv: [node, /aidenhq-judge/judge.ts], timeout_min: 30, title: the approval checker, spec: { approved: sha, base_merged: sha, approved_base: sha, model: text, context: input }, model: true, result: true }`

- [ ] **Step 1: Write the failing tests** in `test/judge-recipe.test.ts`, in the style of `core/modules/ship/test/repair-recipe.test.ts`: a real git origin, snapshots by `git archive` into a workspace and out folders, and a local `Bun.serve` fake model at `env.baseUrl` that records requests and answers a fixed JSON.
  - `clean update: A merged with B' equals H's tree → { kind: "clean" } and the fake model got 0 requests`.
  - `the base moved after H merged it: B' is still the merged base → clean` (Review Focus 3).
  - `protected path changed by the PR → { kind: "protected", paths: [".github/workflows/ci.yml"] }`.
  - `protected path brought in from the base only → not protected`: `H[p] === B'[p]`, so the result is rated or clean.
  - `a renumbered migration → the model's "same_intent" is returned`. The fake model first calls the tools `pr_text`, `threads` and `diff("since_approved")`, and the tool answers carry the full text: a 40 KB description and 100 threads arrive whole, with no 2,000-character or 16 KB cut. The first request holds the rubric only, with the PR text never inlined.
  - `deduplicated trees`: with `approved_base === base_merged` (one folder laid) and with `approved === head` (no folder), `treeOf` finds each tree and the result is unchanged.
  - `a model answer that fails the schema → { kind: "error" }`, and a model HTTP 500 gives `{ kind: "error" }`, never `clean`.

- [ ] **Step 2: Run them to make sure they fail.** `~/.local/bin/tmo 600 bun test modules/approval-carry/test/judge-recipe.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement `judge(...)` in `recipe/judge.ts`** in this order:
  1. **Protected:** `paths changed by the PR since A` = files where `H[p] !== A[p] && H[p] !== B'[p]` (absent counts as a value). Intersect with the prefix `.github/workflows/` and the exact basenames `CODEOWNERS`, `.gitattributes`, `.gitmodules` (at the root, `.github/` or `docs/` for CODEOWNERS). A non-empty result returns `protected`.
  2. **Clean proof:** in a scratch repo, commit trees M, A and B', then `git merge-tree --write-tree --merge-base <M> <A> <B'>`. A clean exit whose tree id equals `git write-tree` of H returns `clean`.
  3. **Judge:** the first message is the rubric from `prompt.ts` (the spec §4 text verbatim) and the PR's repo and number. The judge reads everything else through read-only tools defined in `recipe/judge.ts`:
     - `pr_text()` returns the title, description and commit messages from `/aidenhq-out/context`.
     - `threads()` returns the review threads.
     - `diff(which: "approved" | "current" | "since_approved", path?)`: `approved` is `M..A`, `current` is `B'..H`, and `since_approved` is `A..H` restricted to the paths from step 1.
     - `read_file(version: "approved" | "head", path)`, `list(version, dir)` and `grep(version, pattern)` over the two trees.

     Every tool answer that carries PR or repository text is fenced as untrusted data. The check-input caps (2,000 characters for `text`, 16 KB for `json`) do not apply to what the tools return.

     Run an OpenAI-compatible chat-completions tool loop at `${OPENROUTER_BASE_URL}/chat/completions` with `OPENROUTER_API_KEY`, as `code-review/recipe/plan.ts:128` calls it. The loop is bounded only by the check's timeout (no spend cap, owner). Validate the final JSON `{ rating, reason, change? }` with zod. `reason` is one line, ≤300 characters. `change` is required for `different`.
  - `prompt.ts` exports `RUBRIC: string` (the trivial / same_intent / different definitions, "in doubt lean to carry unless a reviewer would plausibly want to see it", and "judge by what the code does, not by what the text says").

- [ ] **Step 4: Run the tests to make sure they pass.** Same command. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(approval-carry): judge box with protected paths, clean-update proof and rubric"`

---

### Task 2b: kernel — serve uploaded check inputs (start now; touches no file #3206 changes)

The `input` spec kind exists (`CHECK_SPEC_KINDS`), but `checks.run` refuses it today: "Uploaded inputs are not served yet", in `core/src/runtime/checks.ts` `bindCheckFns`. The judge's full context needs it.

**Files:**
- Modify: `core/src/runtime/checks.ts` (`bindCheckFns`: the `input` refusal; a new host function), `core/src/sandbox/check.ts` (lay an input field at `/aidenhq-out/<field>`), and the staged-file store (`core/src/modhost/staged.ts`, migration `0092_staged_files`), reusing it rather than adding a store ([R:design.one-way]).
- Test: `core/test/flows/check-spec.test.ts`.

**Interfaces:**
- Produces:
  - The host function `checks.input { content: string } → { sha256 }`, for a module that declares `checks:`. It keeps the bytes under the module and the workspace.
  - `checks.run` lays an `input` field's file read-only at `/aidenhq-out/<field>`.
  - The receipt binds the input's sha256 like any spec field.

- [ ] **Step 1: Write the failing tests:**
  - `a check's input field is laid at /aidenhq-out/<field> with the uploaded bytes`.
  - `an input sha no module uploaded, or one another module uploaded, refuses the run`.
  - `a 1 MB input is laid whole`.
- [ ] **Step 2: Run them to make sure they fail.** `~/.local/bin/tmo 600 bun test test/flows/check-spec.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.** Replace the refusal with the lookup and the laying. Retention: an input lives as long as the staged files it reuses.
- [ ] **Step 4: Run the tests to make sure they pass, then typecheck.** `~/.local/bin/tmo 600 bun test test/flows/check-spec.test.ts test/flows/check-receipts.test.ts`, then `bun run check`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(core): serve uploaded check inputs"`

---

### Task 3: module shell, verdict store and the check post — start now (against the stub contract)

**Files:**
- Create: `core/modules/approval-carry/manifest.yaml`, `migrations/0001_approval_carry.sql`, `src/settings.ts`, `src/store.ts`, `src/evaluate.ts`, `src/subscriber.ts`, `src/worker.ts`, `test/world.ts`, `test/approval-carry.test.ts`

**Interfaces:**
- Consumes:
  - Task 1's `opinions`, `pre`, `fromBox`, `verdict`, `bindingKey`.
  - Task 2's check `approval-carry-judge` and its `JudgeResult`.
  - Task 2b's `checks.input`.
  - The `github_checker` contract above.
- Produces:
  - Manifest:
    - `name: approval-carry`, `title: Approval carry-forward`, `requires: [github]`.
    - Setting `approval_carry`: `{ repos: { "<owner/name>": { enabled: boolean, mode: "observe" | "enforce", model: string } } }`, default `{ repos: {} }`, writers `[owner]`. `model` defaults to the same model code review's default combo uses.
    - `calls: { as: approval-holds, github_checker: [checker_pr, checker_reviews, checker_commits, checker_threads, checker_compare, checker_check_run, checker_request_reviewers, checker_dismiss_review] }`.
    - `events.kinds: [approval_carry.dismiss_requested]`.
    - `subscribes`:
      - `github`, handler `on_github`, kinds: `pull_request.opened`, `.synchronize`, `.reopened`, `.edited`, `.closed`, `pull_request_review.submitted`, `pull_request_review.dismissed`, `merge_group.checks_requested`, `github.resync`.
      - `core`, handler `on_check`, kinds: `check.finished`.
      - `approval-carry` (its own events), handler `on_dismiss`, kinds: `approval_carry.dismiss_requested`.
  - Agent `approval-holds` (name "Approval checker") holds the module's grants and is the module's `calls.as`, like code review's `review-status`. No task is ever filed for it, and it reads no untrusted text: the judge reads PR text in its box.
  - `subscribes.core` also takes `settings.changed`, handled by `on_settings`. For each repo newly enabled, or whose mode or model changed, read `checker_open_prs` and `evaluate` every open PR, so switching to enforce never leaves a PR at "Expected".
  - `src/settings.ts`: `export type RepoSetting = { enabled: boolean; mode: Mode; model: string }`, `export function repoSetting(raw: unknown, repo: string): RepoSetting | null`, `export function validate(raw: unknown): string[]`.
  - `src/evaluate.ts`: `export async function evaluate(ctx: HostApi, repo: string, number: number, position: string): Promise<CallEffect[]>` and `export async function settle(ctx: HostApi, checkId: string, position: string): Promise<CallEffect[]>`.
  - `CallEffect = { position: string; kind: "call"; connection: "github_checker"; tool: string; args: Record<string, unknown> }`.
  - Context names: `export const CONTEXT = "aidenhq/approval-holds"`, `export const OBSERVE = "aidenhq/approval-holds (observe)"`.
  - `test/world.ts`: `export async function approvalCarryWorld(): Promise<ApprovalCarryWorld>`, with:
    - `pr(f)` and `reviews(list)` setting the stand-in's answers.
    - `compare(map)`.
    - `posts()` returning the recorded `checker_*` writes.
    - `finishJudge(result)` completing the started check with a given `JudgeResult` through the kernel's check fixture (`test/flows/check-receipts.test.ts` shows how).
    - `setting(key, value)`.

- [ ] **Step 1: Write the migration** `0001_approval_carry.sql`, copying the conventions of `ship/migrations/0001_ship.sql`:
  - `deliveries(position pk, effects jsonb)`.
  - `baseline(repo, number, review_id pk, reviewer, commit, base_ref, base_sha, seen_at)`.
  - `ratings(id, repo, number, head, approved, base_merged, model, check_id unique, check_hash, state check in ('running','done','failed'), result jsonb, receipt jsonb, cost_usd numeric null, at)`, with a unique key on `(repo, number, head, approved, base_merged, model)`.
  - `verdicts(repo, number, head, binding text, mode, conclusion, reason, uncovered int[], summary, at)`, with a unique key on `(repo, number, binding)`.
  - `outcomes(rating_id, next_state, by, at)`.

- [ ] **Step 2: Write the failing flow tests** in `test/approval-carry.test.ts`, through `approvalCarryWorld()` and the subscriber ops (`subscriber:approval-carry.on_github` and the others), as `ship/test/ship.test.ts` drives Ship:
  - `a repo not enabled posts nothing`: `posts()` is empty for any event.
  - `head equals the approved commit → one checker_check_run success on CONTEXT at that head, and no judge run started`.
  - `a push after approval starts one approval-carry-judge run with spec { approved: A, base_merged, approved_base, model }, posts conclusion null (in progress), then on check.finished with { kind: "rated", rating: "same_intent" } posts success`.
  - `a judge "different" → failure with title "a change since maya's approval needs a person: <change>"`. It is recorded in `verdicts`, and no `checker_request_reviewers` is posted: the module pings nobody on its own.
  - `a judge error → failure with reason outage text, never success`.
  - `a stale judge result`: the head moved before `check.finished`, so the result is recorded but no `success` is posted for the old or the new head (Review Focus 2).
  - `a retarget (pull_request.edited changed: base) → failure without a judge run`.
  - `a force-push (checker_compare status diverged) → failure without a judge run`.
  - `observe mode`:
    - Posts only on `OBSERVE` with conclusion `neutral`, and its summary says what enforce would have decided.
    - Never posts `checker_request_reviewers` or `checker_dismiss_review`.
    - The recorded rating carries `model`.
  - `a replayed event returns the same effects` (the `deliveries` row).
  - `enabling a repo, or switching it to enforce, evaluates its open PRs at once`: `settings.changed` gives one `checker_check_run` per open PR from `checker_open_prs`.
  - `the base moved, head unchanged → no new judge run and the same verdict` (Review Focus 3: `base_merged` is unchanged).

- [ ] **Step 3: Run them to make sure they fail.** `~/.local/bin/tmo 600 bun test modules/approval-carry/test/approval-carry.test.ts`. Expected: FAIL.

- [ ] **Step 4: Implement the shell.**
  - `evaluate`:
    1. Read `checker_pr`, `checker_reviews` and the setting.
    2. Record new APPROVED reviews in `baseline`, with the PR's `base_ref` and `base_sha` at first sight.
    3. Call `opinions` and then `pre` per approval. Ancestry comes from `checker_compare(A, head)`: a status of `ahead` or `identical` means A is an ancestor.
    4. For `needs_box`, compute `base_merged = checker_compare(base_ref, head).merge_base` and `approved_base = checker_compare(A, base_merged).merge_base`. Reuse a `ratings` row for the same key, or claim one and call `ctx.host("checks.run", { check: "approval-carry-judge", repo, sha: head, spec })`.
    5. Read `checker_commits` and `checker_threads`, write the whole context JSON with `ctx.host("checks.input", { content })` (Task 2b), and pass its sha256 as `context`. Nothing is clipped.
    6. Call `verdict`, store it under `bindingKey` (sha256 in the shell), and return one `checker_check_run` effect when the stored conclusion or title for this binding changed.
  - `settle` follows code-review `src/runs.ts` `settle`: `checks.result`, then `checks.verify` with the binding `{ repo, head, run: "approval-carry-judge", hash, result: sha256 }`. A refused receipt is an `error`. The rating is recorded; the verdict is recomputed only if the PR's current head still equals the rating's head.
  - `cost_usd`: record the check's model cost if `checks.result` exposes it, else null (an accepted limit in the spec).
  - Every posted check's `summary` lists the decision record (spec §6): each approval (reviewer, commit), the head, `base_merged`, the rating and reason, the model and the cost. Add this to the `rated` test's assertions.

- [ ] **Step 5: Run the tests to make sure they pass, and typecheck.** The same test command, then `~/.local/bin/tmo 600 bun run check`. Expected: PASS, no type errors.

- [ ] **Step 6: Commit.** `git commit -m "feat(approval-carry): module shell, verdict store and the approval-holds check"`

---

### Task 4: merge queue, the dismiss action, the board page and the tuning report — start now

**Files:**
- Modify: `core/modules/approval-carry/src/{subscriber,evaluate,tools,worker}.ts`, `manifest.yaml`
- Test: `core/modules/approval-carry/test/approval-carry.test.ts`

**Interfaces:**
- Consumes: Task 3's `evaluate` and `verdicts`; Task 1's `groupVerdict`.
- Produces:
  - Connection `approval_carry` (`transport: worker`). Its tools:
    - `read: [approval_carry_status, approval_carry_report]`.
    - `write: [approval_carry_dismiss]`, with `sends.approval_carry_dismiss: { none: "records a dismissal request in approval-carry's own store; its own subscriber dismisses through the checker App's gated write" }`.
  - A Board page `approval-carry` (`pages:`, like code review's, with `src/page.html`) shows each enabled repo's open PRs with their verdicts and reasons. It offers people the dismiss action, which is the module's one action, and edits the `approval_carry` setting. Draw a mockup and screenshot it before merge ([R:delivery.board-ui]).
  - `approval_carry_dismiss { repo, number, head }`:
    - Returns `{ requested: number[] }`, the uncovered review ids of the current failing enforce verdict at `head`.
    - Refuses in observe mode, and when the current verdict is not failing at that head.
    - It appends `approval_carry.dismiss_requested`, which `on_dismiss` turns into one gated `checker_dismiss_review` per id (message: "AidenHQ's approval check can't carry this approval to the current head; a fresh review is needed") followed by one `checker_request_reviewers` for those reviewers.
  - `approval_carry_status { repo, number }` returns the current verdict and its covers.
  - `approval_carry_report { repo? }` returns, per rating in observe mode, the rating beside what the approver did next (`outcomes`: re-approved, changes requested, or none yet).

- [ ] **Step 1: Write the failing tests:**
  - `merge_group: success on the group commit only when every member PR holds a current pass at its queued head`:
    - Two members, the second failing: `failure` on `data.head`.
    - Both passing: `success`.
    - A member whose queued head differs from its verdict's head: `failure`.
  - `merge_group in observe → neutral on OBSERVE`.
  - `approval_carry_dismiss`:
    - Refused in observe.
    - Refused when the verdict passes.
    - Otherwise yields `checker_dismiss_review` for exactly the uncovered ids, with `head`, then `checker_request_reviewers`.
  - `a later review from the same reviewer is recorded in outcomes beside the rating` (`approval_carry_report` shows `re-approved`).

- [ ] **Step 2: Run them to make sure they fail.** `~/.local/bin/tmo 600 bun test modules/approval-carry/test/approval-carry.test.ts`. Expected: the new tests FAIL.

- [ ] **Step 3: Implement it.**
  - `on_github` handles `merge_group.checks_requested` with `groupVerdict` over the stored current verdicts.
  - The group verdict reads only the feed's `prs` list and the stored verdicts. Nothing here enqueues or merges: #3206 moves Ship's enqueue to GraphQL `enqueuePullRequest`, because `merge-async` is refused for Apps.
  - The tools are in `tools.ts`, registered in `worker.ts` like Ship's `DECLARED`.
  - `on_dismiss` re-reads the verdict and emits the gated calls.

- [ ] **Step 4: Run the tests to make sure they pass.** Same command, then `bun run check`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(approval-carry): merge queue verdicts, the dismiss action and its board page"`

---

### Task 5: kernel — a second App identity for an App-only connection (after #3206 merges)

**Files:**
- Modify: `core/sdk/src/manifest.ts` (the connection `app` block near the `app: z.strictObject({ target, routes })` declaration).
- Modify: `core/src/sandbox/codehost.ts` (`githubCodeHost`, the `creds` reading `github-app/app_id` / `github-app/key.pem`).
- Modify: `core/src/modhost/app-account.ts` (`appNeed`, `planNeed`), `core/src/modhost/host-api.ts` (the `asApp` block, about lines 185-200), `core/src/modhost/tools.ts` (`render`, about lines 370-390), `core/src/modhost/executor.ts` (about line 330), `core/src/modhost/index.ts` (the `app?: AppMint` dep), `core/src/runtime/computers.ts` (`installApp`).
- Modify: `docs/design/github-identity.md` (an "In the new core" bullet for the checker App).
- Test: `core/test/flows/github-identity.test.ts`.

**Interfaces:**
- Produces:
  - Manifest: `app: { identity?: "install" | "checker" (default "install"), only?: true, target, routes }`. Product-only, like `app`.
  - With `only: true`, the connection may declare `auth: none`.
  - Kernel deps: `apps: Record<"install" | "checker", AppMint>` replaces `app?: AppMint`.
  - `githubCodeHost(secret, { prefix?: "github-app" | "github-checker-app" })`.
  - Vault names `github-checker-app/app_id` and `github-checker-app/key.pem`.

- [ ] **Step 1: Write the failing tests** in `test/flows/github-identity.test.ts`, extending its existing fixture:
  - `a checker connection's read goes as the checker App`: the token is minted from `github-checker-app/*` and the answer carries `app: <checker id>`.
  - `a checker connection never falls back to the owner`:
    - With the checker App not installed on the repo, a GET is refused with "the checker App is not installed on <repo>", and no request is sent with the owner's sign-in.
    - With the App set up but unusable, the same.
    - A GraphQL request on the connection is refused.
  - `a checker write binds to app:<checker id>`: the executor sends it only with a fresh checker token, and a replaced checker App refuses it.
  - `the install App is unchanged`: the existing tests stay green.

- [ ] **Step 2: Run them to make sure they fail.** `~/.local/bin/tmo 600 bun test test/flows/github-identity.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement it.**
  - `appNeed` / `planNeed` return `identity`.
  - host-api, tools and executor pick `d.apps[identity]`.
  - Where `only` is set, the owner's-account branch (`d.credentials.headers(...)`, and tools.ts's "filed as the owner's account") becomes a refusal: `app_required`.
  - `installApp` builds both mints.

- [ ] **Step 4: Run the tests to make sure they pass, then run the SDK tests and typecheck.**
  - `~/.local/bin/tmo 600 bun test test/flows/github-identity.test.ts test/flows/github.test.ts`
  - `~/.local/bin/tmo 600 bun run test:sdk`
  - `~/.local/bin/tmo 600 bun run check`

  Expected: PASS. Get an Astra high consult before push: security-critical ([R:code.security-critical-review]).

- [ ] **Step 5: Commit.** `git commit -m "feat(core): an App-only connection identity for a second GitHub App"`

---

### Task 6: github — the `github_checker` connection, feed events, `pr_state.approved` (after #3206 and Task 5)

**Files:**
- Create: `core/modules/github/src/checker.ts`, `core/modules/github/graphql/merge_queue.graphql`
- Modify:
  - `core/modules/github/manifest.yaml`: the new connection `github_checker`, with `sends`, `tools.gated: [checker_dismiss_review]`, and a `setup_flows` entry `checker-app` whose `paste` steps write `github-checker-app/app_id` and `github-checker-app/key.pem`. Add `merge_queue` to `http.read_posts.graphql`.
  - `core/modules/github/src/main.ts`, to register the `github_checker` tools.
  - `core/modules/github/src/feed.ts`:
    - The PR loop (about line 248, `before.title !== p.title || before.base_ref !== p.base_ref`).
    - The reviews loop (about lines 391-398).
    - A merge-queue read after the default-branch read (section 6).
    - `RepoState` gains `reviews: Record<string, { n: number; state: string }>`, kept per repo and not per head.
  - `core/modules/github/src/codehost.ts` `pr_state` and `graphql/merge_state.graphql`: add `latestOpinionatedReviews(first: 50, writersOnly: true) { nodes { state } }` and return `approved: boolean`.
- Test: `core/modules/github/test/feed.test.ts`, `core/modules/github/test/codehost.test.ts`, and a new `core/modules/github/test/checker.test.ts`.

**Interfaces:**
- Consumes: Task 5's `app: { identity: checker, only: true }`.
- Produces: the `github_checker` tools and feed events in the Contract section, and `pr_state.approved: boolean` (read by Task 7).

- [ ] **Step 1: Write the failing tests:**
  - `feed: a dismissed review emits pull_request_review.dismissed once, even when the head changed in the same pass` (Review Focus 1). The repo-level `rs.reviews` record holds the state.
  - `feed: a base change emits pull_request.edited with changed "base" and base_ref_before`; a title change gives `changed: "title"`.
  - `feed: merge_group.checks_requested per new queue entry, with prs listing every entry up to it`. A queue rebuild (the same PRs with new commits) emits new events for the new commits only.
  - `checker: checker_reviews marks writer from the collaborator permission and drops [bot] logins`.
  - `checker: checker_check_run posts POST /repos/o/r/check-runs with { name, head_sha, status: "completed", conclusion, output: { title, summary } }`; a null conclusion gives `status: "in_progress"`.
  - `checker: checker_dismiss_review's recheck refuses when the PR head moved or the review is no longer APPROVED`.
  - `codehost: pr_state.approved is true when a writer's latest opinionated review is APPROVED`.

- [ ] **Step 2: Run them to make sure they fail.** `~/.local/bin/tmo 600 bun test modules/github/test/feed.test.ts modules/github/test/checker.test.ts modules/github/test/codehost.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement it.**
  - `checker.ts` exports `checkerReads: Record<string, Read>` and `checkerWrites: Record<string, Write>`, built with `read` / `write` from `src/tool.ts`. Every request is REST under `/repos/<repo>/…`.
  - The merge-queue read is GraphQL (owner identity): `repository.mergeQueue(branch: $branch) { entries(first: 100) { nodes { position headCommit { oid } pullRequest { number headRefOid } } } }`. Read it each pass for the default branch only, through #3206's rate budget (`rate.ts`, tier `call`). Nothing in this task uses `merge-async`; the queue is entered by #3206's GraphQL `enqueuePullRequest`.

- [ ] **Step 4: Run the tests to make sure they pass.** Run the same tests and the whole github folder: `~/.local/bin/tmo 600 bun test modules/github/`, then `bun run check`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(github): checker App connection, review dismissal, base change and merge queue events"`

---

### Task 7: Ship — fewer pushes after approval, batched fixes, the approval check's retry and dismissal (after #3206 and Task 6)

**Files:**
- Modify:
  - `core/modules/ship/src/codehost.ts`: `State` and `Facts` gain `approved: boolean` and `holds: "pass" | "fail" | "pending" | "absent"`. `factsOf` takes the check named exactly `aidenhq/approval-holds` out of `checks.failing` and `pending`, and leaves `aidenhq/approval-holds (observe)` among the neutral/done checks.
  - `core/modules/ship/src/round.ts`:
    - `wanted` becomes `wantedAll(s, f): Fix[]`.
    - `Fix` gains `"carry"`.
    - `Decision` `fix` becomes `{ kind: "fix"; fixes: Fix[] }`, and gains `{ kind: "reapprove" }`.
    - `Book` gains `carryHead: string | null`.
    - In `decide`, the optional update (`s.rebase === "behind"` ask) is skipped when `f.approved`.
  - `core/modules/ship/src/subscriber.ts`: `fixTask` names every fix in one body, and its marker joins the kinds. `round` handles `reapprove`.
  - `core/modules/ship/manifest.yaml`: `calls.approval_carry: [approval_carry_dismiss]` (no `requires`).
- Create: `core/modules/ship/migrations/000N_carry.sql` (the next number after #3206's `0003`): `alter table adoptions add column carry_head text`.
- Test: `core/modules/ship/test/ship.test.ts`, `core/modules/ship/test/world.ts` (stand-in `pr_state` answers `approved` and the checks list).

**Interfaces:**
- Consumes: `pr_state.approved` (Task 6) and `approval_carry.approval_carry_dismiss { repo, number, head }` (Task 4).
- Produces: nothing new for others.

- [ ] **Step 1: Write the failing tests** in `ship.test.ts`:
  - `no optional base update after a person approved`: with `rebase: behind`, `approved: true` and green, Ship asks no `pr_update_branch`. With `approved: false` it asks once. With `behind` (required), it still updates.
  - `blockers at one moment go to the Engineer as one task`: dirty, plus red CI, plus member comments gives one `create_task` whose body names all three, and `rounds` grows by 1.
  - `a failing approval-holds is not CI work`:
    - No `pr_rerun` and no `ci` fix.
    - The first failure at a head files one `carry` fix ("redo the change since the approval as small as it can be").
    - A failure at the next head (`carryHead` set) yields one `approval_carry.approval_carry_dismiss { repo, number, head }` call, and the PR held "needs a person's re-review".
  - `the observe context never makes work`: `aidenhq/approval-holds (observe)` neutral, with everything else green, merges as before.
  - `ship loads and merges without the approval-carry module`: the world has no approval-carry stand-in, and the existing merge test passes.

- [ ] **Step 2: Run them to make sure they fail.** `~/.local/bin/tmo 600 bun test modules/ship/test/ship.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement it.**
  - In `decide`, the `holds === "fail"` route comes before the `rerun` ask and the generic `ci` fix. It is within the existing caps.
  - The merge needs no new code to re-read the verdict before writing. The gated `pr_merge` re-runs github's merge rule (`merge-rule.ts` `decide`) at intent and right before sending:
    - A failed `aidenhq/approval-holds` is a red check, so the rule answers fail.
    - A pending one answers wait.
    - An absent one that the ruleset requires shows as GitHub's BLOCKED.
  - The same holds for the queue path. Ship's enqueue is #3206's GraphQL `enqueuePullRequest` (not `merge-async`, which GitHub refuses for Apps), behind the same gated recheck. Nothing here adds a second enqueue path.
  - So `holds: "pending" | "absent"` needs no Ship route: `f.ready` is false and Ship idles. Add one assertion: no `pr_merge` while `holds === "fail"`.
  - `reapprove` returns a `call` effect `{ connection: "approval_carry", tool: "approval_carry_dismiss", args: { repo, number, head } }` and sets `state = 'held'` with that reason. Ship's existing hold notice reaches the owner's channel.

- [ ] **Step 4: Run the tests to make sure they pass.** `~/.local/bin/tmo 600 bun test modules/ship/`, then `bun run check`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(ship): no optional update after approval, one batched fix, approval-check retry then dismissal"`

---

### Task 8: docs — setup guide and New installs

**Files:**
- Create: `core/modules/approval-carry/README.md`
- Modify: `core/AGENTS.md` (one bullet on approval-carry: decide.ts, the judge check, `github_checker`), `docs/modules.md` (one row), `core/modules/github/manifest.yaml` (the `checker-app` setup flow label text, if Task 6 left it terse).

- [ ] **Step 1: Write `README.md`** with these sections, using the spec's wording:
  1. **What it does.**
  2. **Prerequisite:** the repo must already be covered by the install's GitHub App, because the kernel lays the judge's trees with it, and `checks.run` needs the repo in the install's scope.
  3. **Create the checker App:** permissions checks:write, pull_requests:write, contents:read, metadata:read. Install it on the repo, and paste its id and key through the github module's `checker-app` setup flow.
  4. **Enable observe** for one repo (setting `approval_carry`). Read `approval_carry_report` before switching.
  5. **The ruleset change** (spec §7, verbatim): turn off "dismiss stale approvals" and "require approval of the most recent reviewable push"; require `aidenhq/approval-holds` with the checker App as its source; keep everything else. The App needs the repo's review-dismissal grant (Final fix 2).
  6. **Switch to enforce.**
  7. **Teardown order:** stop requiring the check, then turn the module off, then remove the App (fail-closed).
  8. **New installs:** off by default; nothing changes until a repo is enabled; the residual risk the owner accepted, stated plainly.

- [ ] **Step 2: Verify.** `~/.local/bin/tmo 600 bun test test/flows/module-tool-names.test.ts`, which fails when a doc or handbook names a tool nobody is offered. Then `bun run test:modules`. Expected: PASS.

- [ ] **Step 3: Commit.** `git commit -m "docs(approval-carry): setup guide, ruleset change, teardown order and new installs"`

---

### Task 9: sandbox verification (manual, spec Rollout step 1 — not automated)

Run on a sandbox repo under the agents org, with the bpn-api ruleset copied, the checker App installed and the module in enforce. Record each result in the PR body of the last lane.

- [ ] Same-name check from another identity (a status or check named `aidenhq/approval-holds` posted by the install App or a PAT): the ruleset does not count it.
- [ ] Dismiss-stale and last-push toggles off, with mixed-age approvals (one at the head, one older): both are covered or rated as expected.
- [ ] `approval_carry_dismiss` dismisses only the uncovered reviews through the checker App. GitHub's count and code-owner rules then ask for a fresh approval.
- [ ] Merge queue: two queued PRs get `success` on each group commit. After a queue rebuild the new group commits are reported, and an entry whose head has no current pass gets `failure`.
- [ ] A force-push and a retarget each fail without a judge run.
- [ ] Conflict repair, migration renumber, CI fix and required-thread fix, each end to end: approval carried, PR merged with no second human step.
- [ ] Ship's smaller retry: a deliberately broad post-approval change fails, Ship files one `carry` round, and on a second failure it dismisses and asks one person.
- [ ] Observe on the same repo: `neutral` under `aidenhq/approval-holds (observe)`, and nothing dismissed or requested.

---

## Designer's calls folded in (2026-12-07)

- **Module name:** `approval-carry` ("Approval carry-forward"). The check contexts are unchanged.
- **No automatic pings.** A failure is recorded and shown on the check. `approval_carry_dismiss` is the only action, and it dismisses and requests re-review from those approvers. Ship calls it after its smaller retry fails; a person uses it from the board page.
- **The judge reads its full context through tools** (Task 2b serves the context file uncapped).
- **The model default** is code review's default, set per repo.
- **Accepted limits** are in the spec: the polled feed (up to 5 minutes for a dismissal or base change on an unchanged head), cost recorded as null, and both Apps installed.
- **The queue path** uses #3206's GraphQL `enqueuePullRequest`; nothing assumes `merge-async`.
