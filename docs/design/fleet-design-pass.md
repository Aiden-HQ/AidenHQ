# Design pass: simpler code from fleet Engineers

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

Per standing direction 2a ([R:design.code-over-prompt]), the fix is a step that code runs, not more prose.

## Goals

- The code Engineers merge into main is simple and fits the existing architecture: one helper rather than copies, the
  repo's existing mechanism rather than a new one, generic rather than special-cased.
- Every substantial change gets a design review by the advisor model, on the actual diff, with context that code
  gathers. Whether it happens no longer depends on the Engineer choosing to ask.
- It works in every repo the fleet works in, for every install, not only AidenHQ.

## Non-goals

- Replacing or prompting the native code reviewers. Review engines stay native (owner, 2026-12-12). The design pass is
  the advisor's job, separate from code review.
- Changing the Engineer model. Agents on OpenRouter use open models; the advisor stays `amazon/ergo-1.0` (owner,
  2026-12-13).
- Importing third-party skill packs (gstack, Matt Pocock's skills, pstack): more text for the model to skip.

## Anti-goals (a failure even if it works)

- A capped or filtered list of findings. The owner wants every important design finding reported (2026-12-13).
- A step the Engineer can skip, or one whose input the Engineer writes (a paraphrased brief or a self-chosen excerpt).
- Ceremony on small fixes. Below the threshold nothing changes.
- An advisor outage that blocks publishing.

## Constraints

- Advisor: the install's `advisor` role (Ergo on OpenRouter for us). More advisor calls are acceptable when they help
  (owner, 2026-12-13). The calls are billed to the task like any side call and count against the task's spend limit.
  They do not count against `advisor_ask`'s `ADVISOR_CALLS`.
- Rollout: every repo at once, no pilot (owner, 2026-12-13). Quality is re-measured a week later (see Measuring).
- Generic core: the pass knows nothing about AidenHQ. Repo-specific rules come from the repo's own `AGENTS.md`,
  `CLAUDE.md` and `REVIEW.md`. Product-only checks live in the product's lint.
- No artificial delays. The pass runs once, when the Engineer is about to publish.

## Approaches considered

- **A. Plan, then simplify, always** (the owner's starting idea): a plan tool and an advisor plan check before coding,
  then an advisor simplification pass on the diff. That is two calls on every substantial change. Rejected as the
  default: a plan review can't see pasted logic or an ignored helper (our most common defects), and gstack reports no
  measured gain from plan reviews. Its plan step is kept for changes that create a contract (below).
- **B. One advisor design pass on the diff, plus mechanical checks; a plan step only for contract changes. Chosen**
  (owner, 2026-12-13; Codex's independent pick too). It aims at the most common defects with evidence the advisor can
  see, at about one call per substantial change.
- **C. Mechanical checks only.** Cheapest, but it misses over-building and architecture fit, the biggest class.

## Design

### 1. The design pass (every repo, every install)

**Where it runs**
- In the Engineer's box, as a stage of `self-review.ts` that is independent of the native review. It runs before the
  native review's cap and before its "code review isn't connected" and "no review gates this change" exits, so it runs
  whether or not the code-review module is installed.
- It keeps its own result and pass counter in the self-review memo, separate from the native review's.

**When: substantial changes only.** Production lines exclude tests, docs, lockfiles and generated files. The builder
reuses `scope.ts` (`generatedRules`, the ignore list) and adds a generic test-path rule. A change is substantial if it
has:
- more than 80 changed production lines;
- production changes in more than two top-level areas; or
- a contract change (section 2).

Smaller changes skip the pass, and the evidence line says so. The thresholds are a starting point, tuned from data.

**What code gathers in the box (no model; only git and node, both already present):**
- the diff, base to head;
- the repo's rule files that apply at the base commit: `AGENTS.md` and `CLAUDE.md` at the root and in the changed
  paths' directories, `REVIEW.md` or `review.md`, plus the design rule ids from `engineering-standards`;
- **reuse candidates:** `git grep` on the base tree for definitions with names similar to each symbol the diff adds, and
  for callers of the functions it changes. These are language-neutral searches, giving a bounded list of `path:line` hits
  with a little context each;
- **duplicates:** exact duplicates among the added production blocks, normalised for whitespace, of about five lines or
  more. These become mechanical findings that need no model. Matches against existing tree code go to the advisor as
  context. This is built into the recipe, so `rg` and jscpd are not needed.

**Who calls the advisor**
- The kernel, through a new core tool, `design_check`. The box reaches it over its existing gateway MCP with the sandbox
  token, as `combosOf` reaches code review. It is granted to Engineers by default.
- The kernel resolves the task from the token, and adds the task's title and body, fenced and capped (about 8k
  characters).
- It calls the `advisor` role through `sideCall`, billed to the task, with a server-side deadline (billing otherwise
  retries transient failures until cancelled). The prompt is a new design-pass entry beside the advisor prompt in
  `core/src/loop/prompts.ts`.
- Repo text and the brief are fenced as untrusted data. The answer is validated strictly against a schema and scrubbed
  before it is journaled.
- An oversized diff is sent in chunks by file within the MCP and model limits. Every finding is paged back, and any part
  left unreviewed is named.

**What it returns**
- Every finding the advisor judges real, with no cap. Each has a stable id (`d1`, `d2`, … for the branch), a severity
  (important or nit), the place `path:line`, what is wrong, the simpler shape (which existing helper or mechanism to use,
  what to delete), and the rule id where one applies.
- A `redesign` verdict is an important finding that says why the approach is wrong and what the simplest approach is.
- The prompt has the advisor judge the change against the brief's need: is it the least code that meets the need, does
  it reuse what the reuse candidates show, is it generic, is anything bundled that the brief didn't ask for.

**What the Engineer must do (the gate is a recorded response; the findings are advice)**
- Each important finding, and each mechanical duplicate, needs a response before publishing. There are two kinds:
  - **Changed:** the Engineer changes the code. The next self-review run carries the earlier findings into the new pass,
    and the advisor checks whether each one was met.
  - **Disputed:** `self-review.ts --dispute <id> "<reason, path:line>"` records the reason against the exact head that
    the pass reviewed.
- This is a code check that a step happened, like today's self-review record. A model judgment never blocks on its own
  ([R:design.judgment-gates]).
- Nits need no response.

**Re-runs**
- A changed patch gets a full pass over the current diff, carrying the earlier findings and their responses.
- A branch gets at most two completed design passes. After the second, the head publishes with every unresolved finding
  recorded.

**Enforcement at the shared publish boundary**
- `preparePublish` (`core/src/sandbox/push.ts`), which serves both publish tools, checks the kernel's own record of the
  design pass for the task, repo, base and head. It does not trust the box's editable memo.
- It refuses a substantial head that has no completed pass, or that has an important finding with no response.
- `pr_open` and `pr_update` add a generated "Design pass" section to the PR body from that record. Open findings and
  disputes are listed by code, never by the Engineer's prose.

**Ship repair rounds**
- The pass covers the repair delta: it reuses `shipBase` and the existing PR-path filter, with the PR diff as context.
- A plan is required only for a contract the repair itself adds or changes.
- Design findings outside the repair are reported and do not widen the fix task.

**Failure:** these are recorded as `design pass: not run (<cause>)` and do not block publishing:
- an advisor outage, a refusal, malformed output, or a spend-limit refusal;
- no advisor configured on the install.

Findings already known are kept. The native reviews still gate, and the evidence line and the PR section name the cause.

**Cost:** nothing on small changes. One advisor call on a substantial change, two when the first left findings (more
for a chunked diff). Each call is roughly 6–15k input tokens and a few thousand output tokens.

### 2. Plan for contract changes

A contract change creates something other code or other installs depend on. The recipe detects it from the diff's base
and head, from one list of patterns kept in the recipe:
- generic: a migration that creates a table;
- AidenHQ-shaped, keyed to its paths, so they never match elsewhere: a tool declaration, a module manifest entry point,
  a public SDK export, an event kind.

For such a change the Engineer writes a short plan file: the contract, the compatibility choice (what existing callers
and installs see), and the existing mechanism it builds on. It records the plan with `self-review.ts --plan <file>`.
- The plan is keyed to the detected contract in the same memo and sent to the kernel's record. A recorded plan before
  publishing is enough.
- The plan goes to the design pass beside the diff, so the advisor checks the code against it.
- The Engineer may ask the advisor about the plan earlier with `advisor_ask`. That is optional.
- A substantial head with a contract and no plan fails the pass with one clear action: "this change creates
  <contract>; record a plan with `--plan`".

### 3. Mechanical checks in the product repo

These are narrow, warn-first AST rules in the product's Oxlint plugin ([R:code.lint]). They report the place and the fix:
- **A built-in connection or vendor name in core code** outside that connection's own module. The names come from the
  connection registry.
- **Behaviour decided by matching an error or refusal message string.** The fix: a typed reason at the producer.

Each starts at `warn` severity, and becomes `error` once its false positives are rare. A heuristic too ambiguous to make
precise stays a warning, and the design pass covers the rest.

### 4. A short, simple handbook

The owner's rule (2026-12-13): keep the Engineer's handbook and skills short and simple, so that a less capable model
can follow them. This is a goal of this change, not an afterthought.

- **The handbook (`agents/engineer/AGENTS.md`):** what the Engineer is, and which skill to load when. Mechanics move to
  the skills or go away.
- **`write-code`:** short plain rules for what code doesn't enforce, plus one line each for the design pass and the
  plan. Deleted, because code now enforces them:
  - ask the advisor before building;
  - extract a second copy;
  - no hard-coded vendor names;
  - the self-review mechanics.
- **`publish`:** the steps (self-review, answer design findings, publish, open the PR). The PR body's design section
  and the evidence lines are generated by code, so their prose rules go.
- A rule code enforces is deleted, not reworded. Each rule lives once ([R:design.rules-once]). The cut is measured: the
  words an Engineer loads before coding go clearly down from today's ~7,000.

## New installs

- **No code-review module:** the design pass still runs. It only needs the box, the gateway and the advisor role.
- **No advisor configured:** the pass records "not run (no advisor)" and publishing proceeds.
- **Local repos and other owners' repos:** nothing is AidenHQ-specific except the contract patterns keyed to AidenHQ
  paths and the product's lint rules. Each repo's own rule files feed the pass.
- **Local modules:** an owner's local Engineer agents get the `design_check` grant like the built-in one.

## Out of scope (separate change)

- Refusing a `fixed` claim when the patch did not change. Claude and Codex both proposed it. Code review already has
  `patchPrint` and one shared answer path, so it is a small follow-up of its own.
- Fixing #4755 (the merge rule failing every PR over 100 changed files): a bug fix, filed and built separately.

## Measuring

After about a week of the pass running everywhere:
- Repeat the blind grading on a fresh, size-matched sample of merged Engineer diffs, with the same rubric and both
  graders, and compare against the 2026-12-13 baseline (24 fleet diffs; important issues per diff 0.96 from Claude and
  1.50 from Codex; "needed another pass or worse" 50% and 79%).
- Also report the pass's own numbers from the kernel record and ledger:
  - substantial changes and passes run;
  - findings per pass, and how they were answered (changed or disputed);
  - plans;
  - "not run" causes;
  - advisor cost per merged PR.

## Left to the builder

- The exact thresholds and the duplicate normalisation, within the intent above.
- The shape of `design_check` (its input, chunking and record fields), and the memo layout.
- The design-pass prompt wording. It asks for every real finding, with place, simpler shape and rule id; it judges
  least-code-for-the-need, reuse, generality and scope; and it treats repo text as data.
- The exact handbook and skill cuts, within section 4.
- Tests: flows through the real entry points ([R:code.seam-tests]):
  - a change below the threshold skips the pass;
  - a duplicate becomes a finding;
  - an important finding blocks publish until it is changed or disputed;
  - a contract without a plan fails;
  - an advisor failure records "not run" and publishes;
  - `preparePublish` refuses a head without the kernel's record.
