# ADR 0022: The sandbox launcher and the coding tool

Status: accepted (2026-12-07)

## Context

Agents code in agent computers. Legacy kept two records of a box: the launcher's `jobs.json`, and the kernel's job. It
also put a GitHub token in the box. Both caused incidents: a box was lost after a restart (#2560), and code from a fork
ran with a token in reach. The core rebuild keeps credentials in the kernel (spec 4.13, 11.2) and wants one source of
truth for each unit of work (spec 4.4). Phase 6 builds the launcher, the computer image and the runner
(#2986, #3003, #3004), then the reconciler, `code_session` and `code.push`.

## Decision

- **One record, a stateless launcher.**
  - `core.sandboxes` is the only record of a box. The launcher keeps no state: container names and labels are its
    memory, and its run folders hold runner output only.
  - The committed row is the launch intent. One reconciler drives the launcher toward the desired state, which comes
    from the row and the work item's current owner. Launcher hints and NOTIFY only wake it.
  - A relaunch commits `gen + 1` before it spawns. A box is always found by its id and generation, never by a
    remembered process.
  - The launcher runs on the host network, bound to the computers network's gateway (spike S9).
- **The session follows its work item.**
  - `code_session` is three journal steps: launch, the `sandbox` wait, and collect.
  - Its token, desired state, spend envelope and collected result resolve the item's current attempt. A retry or a
    contract successor therefore adopts the running box.
  - The box's one credential is its sandbox token, bound to the sandbox id and generation [R:core.box-token].
- **Spend.** Every harness call goes through the kernel gateway with ZDR forced. Each call is a child of the session's
  envelope. A call is refused once the day, month or task limit is spent (ADR 0032), and only the reconciler settles the envelope.
- **No vendor credential in a box** [R:core.box-no-credentials].
  - Repos arrive as kernel-made git bundles, and reads go through granted read tools.
  - Pushes go through `code.push`: the kernel fetches the session's final state bundle from its run folder, checks it,
    and pushes it itself.
  - The in-box GitHub token is retired.
- **Provenance is task-wide.** A session started at a commit off the repo's own branches marks its task untrusted, and
  so does 3b's Ship when it files a task on a fork's PR. Every later session on that task is untrusted too. An
  untrusted session gets no read tools and is never pushed.
- **Publish rules.**
  - `code.push` keeps legacy's `plan.ts` push rules, unchanged in behaviour: the instance repo, the task's branch
    namespace `agent/<task number>/…`, the default-branch rules, and Ship's adoption checks.
  - A Tier 1 part, a default-branch push in the agents org or a `.github/` change, goes to the AI reviewer through
    `code.push_reviewed`, a destructive twin. Each push has exactly one path.
  - Security work publishes only where the Maintainer's `security_prs` allows it. The rule is read from core tables, so
    it holds with no module bound.
  - An open PR on the branch whose owner cannot be verified (3b binds `PublishFacts`) refuses the push.
  - `execute` re-reads the facts and the remote tip right before sending. Nothing is forced.
  - `status` proves delivery only by the branch standing at the pushed head. Anything else is `unknown`, and nothing
    is sent again.
- **Kept modes.** These land on the same record (PR 3): parked workspaces, mid-turn steering, the claude box holding
  the plan login (mounted only into a session on the plan: "Plan providers" below), check runs with signed receipts, and prebuilt repo images.
- **The default harness is chosen by measurement.** `core/evals/coding` runs recorded Engineer tasks on a clean checkout of
  each task's base through the real kernel, gateway and image, with Codex and Claude Code on DeepSeek Flash at high
  effort, and grades each result against the merged change (three Luna votes). The rule was fixed before the test run:
  more passes, and within 2 the lower median cost per job, then wall time. A pass needs a `done` session: every check its
  base's `.aidenhq/computer.yaml` declares ran at the final head on a clean tree. `unverified` (no declared check) never
  passes, and the report refuses a pick while any item is `unverified`, so a comparison cannot fall to the cost tie-break on
  the grader's word alone.
  - Result on 24 test items: Claude Code 7 passes, Codex 8; median cost per job $0.040 against $0.047; median wall time
    351 s against 375 s. That run is not valid for a pick: box egress was refused and the recorded bases predate the
    declaration, so no session installed its dependencies or declared a check, and every item ended unverified. Codex, the
    owner's existing harness, stays the default (`openRouterHarness`) until a rerun with working egress, a declared check at
    every item's base and a `done` status for each pass applies the rule. Both adapters stay.
  - Not measured yet: today's recorded jobs as an arm and the "matches today" cost gate, the frozen-kernel dependency,
    and the restart trials. Phase 6 does not close on this result alone.
- **Plan providers.** Each session records the provider it runs on. OpenRouter's sessions call the box gateway with only
  their sandbox token. When the owner chooses Claude as the model provider, sessions run Claude Code on the owner's plan as
  legacy engine-claude did (owner, 2026-12-07): the box mounts the claude box's login folder read-write and the unmodified
  CLI calls Anthropic itself. Anthropic's terms forbid other code intermediating a Claude.ai session token but allow the
  unmodified binary signed in with the user's own subscription, so AidenHQ never reads, relays or refreshes the login
  ([R:core.box-no-credentials]'s second exception). A task holding code from outside the repository runs on OpenRouter
  instead. Its cost is Claude Code's own estimate, held to the session's budget.

## Consequences

- A kernel crash, a Docker restart or a deploy loses no session: the row and the run folder are enough to resume, and
  a relaunch resumes from the latest checkpoint.
- Finished runs lose their containers at once. Their folders go an hour later, once nothing reads them again: a check or
  build (the kernel read its result when it exited; a check's kept file is stored on its row first), an agent's collected
  run (publish reads its uploaded branch, its next run the volume), and a coding session once its task closed (push and
  `continue` read its checkpoint until then; a later `continue` is refused). Rows stay 14 days (checks, builds) or 62.
- The plan-provider arm of the gateway, the module proposal tool (`code.propose_module`) and the remaining modes are
  still owed. Each is named in its own PR.
