# Architecture review fixes: design

Status: revised after Astra rounds 1-4 and closure checks; ready to build. Baseline: main `119f9f5421` (kernel unchanged since the reviewed `b25c0570a3`).
Source: the external architecture review (`Action-plan.md` P0 and P1) as revised after independent feedback, plus three
concrete P2 items. The broad P2 areas (natural-language agent creation, memory/recall design, measured performance) are
out of scope and get their own brainstorm later.

## Goal

Aiden keeps its promises through Stop, reassignment, restarts and lost replies; any publisher's module can do what an
official one can, with the owner's grant deciding; a quiet host stays cheap; releases are authenticated. Each fix is the
smallest change to an existing seam: no new service, broker, scheduler or memory engine.

## Owner decisions (fixed)

1. Third-party modules get every power official modules have, decided by the owner's grant at install. Remove the tier
   limits on coding tools, writes on official connections, saved grants above a ceiling, review `none`/`gated`/live
   review setting, compute reads and routines starting paused. Keep only: a third-party connection cannot `attest`
   (carry the owner's authority) and its words cannot reach the owner as a kernel notice. Keep isolation: own worker,
   sandboxed no-network build, kernel-made credentialed calls. `[R:core.module-powers]`'s third-party clause is superseded.
2. The AI reviewer failing open stays, for every tier. The owner MCP keeps full authority, including deciding approvals.
   Outbound network stays free. The telemetry `@polygon.technology` contact rule stays (private testing).
3. No scheduled or off-host backups; keep more than one pre-upgrade dump generation.
4. Release signing is Sigstore keyless (GitHub OIDC from the distro release workflow).
5. Every owner disruption is a defect: AI settles what it can; the owner sees only what no agent can resolve.

## Cross-lane decisions (made while merging; reviewers check these)

- **Stop (L1):** item-attributed, per Codex's narrower rule: `fact_waits.item` records the arming item; Stop detaches
  only that item's open waits. A late outcome lands as a held `wait.ended` input (`stopped: true`, never runs on its
  own), so the next real run sees it regardless of how long the thread is.
- **Unresolved writes go to the agent before the owner (amends L2).** When automatic checks end (`proof_ended_at`), a
  write whose task is open with an agent enqueues one `write.unresolved` input to that agent. The agent settles it with a
  new core tool `write_settle {write, outcome: delivered|unverifiable, evidence}`. `delivered` needs `evidence` (a quote
  from a completed read in the same attempt, bound by account, recency, target and the write's own sent text) and is
  recorded with the agent as actor. Agents cannot record `not_delivered` (round 4): a wrong one causes a resend, the
  worst outcome, so those cases go to the owner through `unverifiable`, which sets `owner_needed_at`. Needs You lists unknown writes with `owner_needed_at` set, or
  with `proof_ended_at` set and no open task with an agent, excluding system origin. `[R:core.delivery-unknown]` changes
  from "only the owner or the module's proof settles" to "the module's proof, the owning agent (delivered only, with
  read-back evidence), or the owner". One added column: `writes.owner_needed_at`.
- **Engineer selection (L5)** is the one core setting `code_agent` (see Delegation key), read by Ship, Maintainer and
  the delegate-work skill. L5 owns `core/modules/tasks/skills/**`. A skill reference to a disabled module fails loudly
  at load (L4 confirms).
- **What L4 keeps restricted** must each be isolation or owner identity, nothing else: owner identity (`attests`,
  `identity`, `channel`, `returns: trusted`, `powers: owner_words`, owner notices) and isolation (own worker, sandboxed
  build, kernel credentialed calls, adapters that run in the kernel process, `adapter_env`, app `caps`/`isolation`,
  `services.share`, `secret_probes`, runsc for services). Reviewers flag any kept bar that is neither.
- **Memory (L9):** `memory_rewrite` is deleted; its only purpose was compacting under the page ceiling, which is gone.
  Fixing or merging a fact stays possible (note the new one, forget the old), so no good behaviour is dropped.
- **Prompts reach only the agents they select (L4, moved from L9 after Astra round 1):** it ships in the same PR that
  removes the official-only cross-agent prompt guard. A prompt with no selector, or keyed on `profile` alone, applies
  only to its own module's agents: a mechanical translation at load, not a refusal, so module API 3 needs no major
  bump. Only a vacuous `tools: []` is refused, with the fix named. L9 keeps selecting prompts before tool ranking.
  The one shipped prompt this narrows, `chief-of-staff.privacy`, moves into `core/prompts/rules.md` in the same L4 PR
  (not L9), so main never loses it between merges. Chief-of-Staff's core-tool guidance sections move to `tasks` as a
  follow-up (not this build).
- **Replay appends (L3, after Astra round 1):** replaying a withheld event appends a new event that copies the
  original and links it in `core.event_replays` (at most one copy in flight per queue; a failed copy may be followed by another copy of the same original), so readers consume it in order with no separate fan-out; the original
  stays withheld. The hold stays in force until the router routes the copy (round 2).
- **Holds are per connection (L3, before round 4):** three rounds found ordering and duplication holes in per-event
  identity matching, so a routing failure now holds only its own connection. A copy of the same ask arriving through
  another connection routes normally, and the router's existing ask claim delivers the ask once. Replay releases that connection's held rows in original order, one copy in flight at a time.
  No chain merging, no per-event identity rules. Accepted cost: a held connection pauses visibly until replay, which
  Fleet Steward can do without the owner. Routing failures are rare.
- **Signed channel (L7, round 2):** the release workflow signs with the manifest as the bundle's payload (DSSE), so the
  updater fetches one file and parses the manifest from the verified payload.
- **Selectors that select (L4, rounds 2-3):** a prompt reaches other modules' agents only when its selector has
  non-empty `tools`/`tools_any` or `fields.key|module|settler`. Anything else (none, empty `when`, profile-only,
  `modules`, `fields.enabled|model|profile`, `unless`-only, `tools: []`) is narrowed at load to the module's own agents;
  nothing is refused, so module API 3 holds.
- **Delegation key (L5, after closure check):** `code_agent` is a core setting (`core-settings.ts`, default value
  `"engineer"` as data). Agents see it as a "code agent: <key>" row in the existing `fleet_catalog`
  (`loop/tools/fleet.ts`); modules read it through the core-settings read allowlist (`runtime/settings-host.ts`).
  L5 makes these three edits itself. No tasks worker, no fallback.
- **Convention copies (L2, L4, L5):** a lane that edits `docs/conventions-*.md` reruns `scripts/sync-shared.ts` in its
  own PR. L5, which moves the copies, merges after L2 and L4 and reruns the sync.

## Lanes

Each lane section below is the full design for that lane: current behaviour with file:line, design, files, tests,
acceptance and tasks. Where a lane section and the cross-lane decisions above disagree, the cross-lane decision wins.

## Build-time amendments (docs-PR review, 2026-12-21)

These override the lane text below where they differ.

- **L4 consent:** the check is skipped only for a revision that was admitted with a matching consent, never because a refused digest matches. Consent entries carry the access class (`connection.tool:read|write`), so a tool reclassified from read to write refuses with `access_changed`.
- **L2 settle:** `delivered` needs the quote and the target in the same result record, and that record's own time must be at or after the send attempt. Anything else cannot settle `delivered`. This replaces the "mixed-result page" accepted risk. The live-run exception applies only when the `write.unresolved` input is inside that run's claimed range.
- **L1 hand-over:** agent-bound policy work (service or representation policies) is refused at reassignment with a clear error, or moved through a policy-checked transfer, before the original pending row is retired.
- **L6 catch-up:** an omitted `catch_up` keeps per-period catch-up, with the date fixed so each run shows its own slot's date. Shipped routines opt into `latest` explicitly. Module API 3 behaviour is unchanged.

---

## Lane L1: Work engine (Stop, hand-over, blocker outcomes, fair slot)

**Goal.** Stop never restarts stopped work. A reassignment keeps every obligation. A dependent learns how each prerequisite ended. A busy task cannot hold the last slot while an older one waits. Covers action-plan P0 "Stop/late waits", P0 "reassignment carry-over", P0 "blocker outcomes" and P1 "fair slot handoff".

### Current behaviour (main 119f9f5421, core/)
- **Stop** (`src/work/tasks.ts:529-555`) supersedes the run and acks its item. Open `core.fact_waits` rows stay open. `endFactWaits` (`src/work/fact-waits.ts:31-63`) wakes the assignee when `t.agent === wait.agent_id` (line 52), so a late fact starts a new run. The row has no item column (`migrations/0001_baseline.sql:3455`). Arming already knows the item: `armFactWait(..., {item})` (`fact-waits.ts:18`), `runtime/fact-waits.ts:26`, `writes/record.ts:873`. Observed.
- **Assign** (`src/work/decide.ts:95-104`) emits `retire_pending` and then `enqueue assigned`. `retire_pending` (`tasks.ts:435-445`) acks every owed input and deletes non-chat timed wakes (`wake.dropped why=reassigned`). Fact waits keep the old `agent_id`, so their end wakes nobody (`fact-waits.ts:52`). `rebalance.ts:64-76` copies queued inputs itself, but it uses the row's `due_at` for every input and drops `policy_id`/`ask_id` provenance. Observed.
- **Scope does not grant authority.** `fact_waits.tools` and `inputs.tools` only narrow. `authorize` refuses anything outside the agent's own grants (`src/policy/scope.ts:7-11`). Re-pointing a wait to a new agent therefore cannot give that agent tools it lacks. The wake's authority is fixed at `external`. Observed.
- **Blockers.** `releaseEdges` (`tasks.ts:1193-1214`) deletes every edge on close. Only the last edge (`!still`) enqueues `{kind:"unblocked", last:<number>}` (`tasks.ts:1137-1145`), so the outcomes of earlier blockers are never delivered as input. A task's status is only `done` or `cancelled` (`decide.ts:14`). There is no "failed". **Merge** (`src/work/board.ts:143-163`) calls `close(from,"cancelled")` before it sets `merged_into`, so dependents are released as if the work had been cancelled. Observed.
- **Slots.** `finished` (`decide.ts:247-251`) re-spawns the same task, because the cap counts only *other* tasks (`tasks.ts:105-107`). The freed-slot hand-off (`tasks.ts:188-198`) runs only when `liveRun` becomes null. This matches the review's 20/20 reproduction.

### Design
**1. Stop (item-attributed, no new flag).** This adopts Codex's narrower rule over mine. Stop is per run (`tasks.ts:521-528` doc), and a wait armed by an earlier finished item is a live commitment that a Stop of later work must not erase. Cancelling the task already silences everything. The design:
- Add `fact_waits.item text` and record it in `armFactWait`. Add `item = excluded.item` to the upsert.
- In `stop()`, before the `stopped` transition (both the live-run branch and the resuming branch), run `update core.fact_waits set agent_id = null where task_id = $t and ended_at is null and item = $stoppedItem`. This reuses the existing "nobody this fact is news to" skip (`fact-waits.ts:52`) and needs no new state. A later run that re-arms the same key re-takes it, because the upsert already fires on `agent_id is distinct`.
- **How the agent sees the outcome.** When `endFactWaits` gives no wake and the task is still open with an agent, it enqueues the usual `wait.ended` body plus `stopped: true` with `due: NEVER_RUNS`. This is the held-input pattern `deliverClose` uses (`tasks.ts:1236`): it starts nothing, and the next real input brings it into the run's own inputs. That is more reliable than a comment, because comment history is budgeted (`loop/context.ts:241-251`). The row still records `outcome` for the Board. Delivery proof continues on the write's own backoff (L2), whatever state the wait is in.

**2. One hand-over path.** In `decide.ts`, `assign` emits `{kind:"hand_over", from?, to?, input?}` (the `assigned` input, omitted when `quiet`) in place of `retire_pending` plus `enqueue`. `close` keeps `retire_pending`. The handler `handOver(w, task, from, to, input)` lives in `tasks.ts` and runs in one transaction:
1. Read the owed inputs of `from`: `revision > acked`, ordered by revision, with `key, sender, authority, body, comment_id, tools, policy_id, ask_id, due_at`. Also read its open item (`pending.item`).
2. **Claimed work keeps its item, so no write repeats.** Effect keys are `effectKey(item, step)` (`record.ts:708`), and a replay finds a landed write by item, digest and ordinal without checking the agent (`record.ts:497-499,508-519`). A new item would lose that binding. So a new pending event, `hand_off`, works like `retire` but does not emit `end_item`; the old row is acked and its item stays open. If `to` is an agent:
   - enqueue the claimed inputs (`revision <= item.toRev`) with `hold`, due now;
   - re-home the item with `update core.work_items set agent_id = to, from_rev = <to's acked>, to_rev = <to's revision after them>`;
   - set `pending(to).item` to it;
   - `delete from core.contexts where work_item = item`. Persisted context is keyed only by item and is rebuilt only when the range grows (`tasks.ts:164`, `loop/context.ts:359-369`), so it must be rebuilt for the new agent's handbook and grants. **Fence for a slow old builder:** in `ensureContext` (`loop/context.ts:359-375`), just before the inserts, take `select 1 from core.work_items wi join core.attempts a on a.workspace_id = wi.workspace_id and a.work_item = wi.id where wi.id = $item and a.id = $attempt and wi.agent_id = a.agent_id and a.state = 'running' for share of wi`. With no row, throw (the attempt is already superseded and fenced), so nothing is published. The hand-over's `update work_items` conflicts with that share lock, so in either order the stale row is never left behind: either the builder sees the new holder, or the hand-over waits and then deletes the builder's row.
   The new run is then the item's next generation (`extend_item`, `decide.ts:216-219`), the same path a kept item takes after a failure: settled writes are found again, including unknown ones, and nothing is resent. With no agent `to` (an owner-held task), use `retire` as today, which abandons the item.
   **Disputed (partly):** this window already exists today. A reassigned agent gets `assigned` and can redo the work under a new item. The fix closes it for both cases.
3. If `to` is an agent: enqueue `input` with `hold`, then each unclaimed input with `hold` under its own `due_at` (`NEVER_RUNS` stays held), the key `carried:<from>:<key ?? revision>`, `tools` and `provenance {policy, ask}`. Then `applyPending(to, due)`. Order is claimed inputs (due), then `assigned` (due), then unclaimed inputs, so a future-due input never blocks `assigned` in the contiguous prefix.
4. Timed wakes: `update core.wakes set agent_id = to` for non-chat rows. With no agent `to` (an owner-held task), delete them and emit `wake.dropped` as today.
5. Fact waits: `update core.fact_waits set agent_id = to where task_id = $t and agent_id = from and ended_at is null`. `item` is left untouched, so a later Stop of the re-homed item under the new assignee still silences its waits. A wait from an older, finished item is not affected by a Stop either way. The narrowing `tools` stays, which is safe as shown above.

`rebalance.ts` drops its own copy loop (lines 64-76) and relies on `assign quiet`, so there is exactly one transfer path and it preserves each input's due time and provenance.

**3. Blocker outcomes.** `releaseEdges` also reads the closed task's `number` and `merged_into`. Every released edge to an open dependent that has an agent (other than the requester already told via `child.done`) enqueues `{kind:"unblocked", blocker:<number>, status:"done"|"cancelled", mergedInto?:<number>}`. If the dependent is `still` blocked, the input uses `due: NEVER_RUNS`, the existing held pattern (`deliverClose`, `tasks.ts:1236`). The last edge's input is due now, so the one wake carries every prerequisite's outcome. Keys are unchanged.

**Merge.** Inside `merge()`, after the task locks, take `lockBlockers(w.tx,w.ws)` and then `lockHead`, and only then touch edges. This is the order `block()` uses (graph lock, head, edges: `blockers.ts:43,98`) and the order `close()` uses (head before `releaseEdges`). Redirecting edges before the head would deadlock against a concurrent close of a dependent, which holds the head and deletes that dependent's edges (`tasks.ts:1194`). Set `merged_into` first. Then, when `into` is open, redirect `update task_blockers set blocker_id = into where blocker_id = from and task_id <> into`. Skip a dependent that already waits on `into`, and skip one that `into` reaches through blockers (cycle). Skipped edges release through `close` with `mergedInto`. Children, reminders and fact waits of `from` are out of scope (see below).

**3b. Held input must not strand a due one.** In `loadPending` (`tasks.ts:113-128`), `after_due` is the `due_at` of the first input beyond the claimed range. If that input is held (`NEVER_RUNS`) and a due input comes after it, `finished` sets the row's `due_at` to `NEVER_RUNS` (`decide.ts:247-251`), and the scheduler never runs the due input. This already happens today with `deliverClose`'s held `child.done`. Fix: `after_due` becomes `coalesce(<first input beyond the range with due_at <> NEVER_RUNS, by revision>, <first input beyond the range>)`. The sentinel remains only when every later input is held.

**4. Fair slot.** In `applyPending`, compute `contested` only for `finished` and `stopped` events. It is true when the agent's other slots equal `max_parallel - 1` and another of its pending rows is `ELIGIBLE_SQL` with `due_at` strictly before this row's ready time (`afterDue ?? due_at`). `pendingStep` takes `contested` and, for those two events, calls `spawnIfDue({...next, atCap:true})`. The existing freed-slot branch then starts the oldest row. If that row fails to spawn (the contiguous-prefix edge case), apply `due` to this row once, so a slot never sits idle. There is no competition when nothing older waits, and ties continue. No classes, no aging.

**Schema:** `core/migrations/202612220100_fact_wait_item.sql`: `alter table core.fact_waits add column item text;`. Existing rows get null, which means "not attributable" and keeps today's behaviour. There are no API or tool shape changes and no settings.

### Files owned
`src/work/{tasks,decide,fact-waits,rebalance,board}.ts`, the new migration, `test/flows/{fact-waits,work}.test.ts`.
**Shared, single-line edit:** `src/loop/render.ts:198`, the `unblocked` framing: "Tasks this one waited on have closed; each input names one and how it ended (done, cancelled, or merged into another task). Check a cancelled one (core__task_get) before relying on it." The same edit adds a `wait.ended` variant for `stopped: true` inputs: "A result of work that was stopped has arrived. It is for your information: do not resume the stopped work unless asked." L2 adds its own WAKES line after this one.
**Shared, small edit:** `src/loop/context.ts` `ensureContext`, the holder check above.
**Read only:** `src/work/blockers.ts`, `src/policy/scope.ts`, `src/kinds/sql.ts`, `src/runtime/fact-waits.ts`, `src/writes/record.ts`, `src/work/unarmed-sql.ts`, `src/loop/context.ts`.

### Tests ([R:code.seam-tests], flow seam), run from core/ with `~/.local/bin/tmo 600 bun test test/flows/<file>`
- `fact-waits.test.ts`:
  - Change :55 so the new assignee is woken once by the old wait.
  - Change :68 so `arm()` by the new holder returns `false` (it is already held) and the wait wakes it once.
  - New case: Stop the arming run, then end the fact. No run starts. Then post 40 long comments (enough to exceed the comment budget) followed by an owner comment. That run's inputs include `wait.ended` with `stopped: true`.
  - New case: a wait armed by an earlier finished item still wakes after a Stop of a later item.
  - New case: re-arming after a Stop wakes again.
  - New case: arm, hand over, Stop under the new assignee, then the late fact arrives: no wake, and the held input is present.
- `work.test.ts`:
  - Change :288: reassignment moves the wake (only close drops it).
  - Reassign after a write has landed: the body makes a write through a fake executor, the test reassigns before the item is acked, and the new agent's body makes the same call. Assert exactly one wire send, and that the new run's `work_item` equals the old one.
  - Hand over between agents with different handbooks and grants: the new run's context is rebuilt (its tools are the new agent's).
  - The old builder pauses between its cache-miss read and its insert, using a latch in the body's context deps. Hand over, then release it: the builder publishes nothing, and the new agent's context is its own.
  - Merge racing a concurrent close of a dependent that shares the edge (two transactions with `Promise.all`): both commit with no deadlock.
  - Reassign with owed and future-due input: the new agent runs `assigned` plus the due input now, and the future one at its time with its provenance.
  - Two blockers closing done and cancelled give one run that sees both statuses.
  - While the dependent's run is live, close blocker 1 (a held input), then blocker 2 (due). When the run finishes, a next run starts at once and sees both inputs.
  - A merge redirects a dependent, which stays blocked until `into` closes.
  - Fair slot with `max_parallel=1`: A has new input after B waited, and B runs before A's next item. With nothing waiting, A continues at once.
- Re-run `teams.test.ts` (:229 rebalance), `autonomy.test.ts`, `amendments.test.ts` (:613 max_parallel) and `board-api.test.ts` (:901 merge).

### Acceptance
1. A Stop followed by the stopped item's fact gives 0 new attempts and 1 held `wait.ended` input, which the next run sees even in a crowded thread. A fact from an earlier item still gives 1 wake. A reassignment never resends a write its item already recorded: one wire send.
2. After `assign`, the new pending row owes every input the old one owed, with the same `due_at`, `policy_id` and `ask_id`. Open fact waits and non-chat wakes name the new agent.
3. The run woken by the last blocker sees one `unblocked` input per blocker, each with its status.
4. A merge leaves no dependent released while the survivor is open.
5. With `max_parallel=1`, a waiting older row spawns before the finishing task's newer input.

### Risks / open questions
- The fleet detector's unarmed check (`unarmed-sql.ts:37`) ignores a stopped wait whose `agent_id` is null, so a stopped task with nothing else armed may be reported as idle. That is arguably correct. `UNARMED` (`tasks.ts:847`) still counts it.
- A carried input passes `enqueue`'s `policy_mismatch` check for the new agent's task. This is the same rule as any input, but it is worth confirming in review.
- **Re-homing a `work_items` row:** its id string still names the old agent, which is cosmetic. Check that nothing derives the agent from that id instead of from `agent_id`.

### Out of scope
- Moving children, reminders or fact waits of a merged source.
- Write-record rechecks and unknown writes (writes lane).
- Router hold-back.
- Engineer selection.
- The contiguous-prefix queue redesign.

### Tasks
1. Add the migration and `item` in `armFactWait`. Make Stop null the stopped item's waits. Add the held `wait.ended` input (`stopped: true`) in `endFactWaits`. Add the fact-wait tests.
2. Add the `hand_off` pending event, `hand_over` on the `decide.ts` assign path and `handOver()` in `tasks.ts`, which re-homes the open item. Reduce `rebalance.ts` to `assign quiet`. Update the work and fact-wait tests and add the one-send test.
3. Make `releaseEdges` send per-blocker held inputs carrying status and `mergedInto`. Change `after_due` in `loadPending` to skip held inputs. Change the render.ts line.
4. In `merge()`, take the graph lock and then the head, set `merged_into`, and redirect edges (with the cycle and closed-`into` guards). Add the merge flow test.
5. Add `contested` to `applyPending` and `pendingStep` with the fallback spawn. Add the slot test.
6. Run the listed suites, then `codex exec review` per repo rules.

---

## Lane L2: Uncertain writes keep being checked, then go to the agent, then to the owner

- **Goal**: an `unknown` write is checked again on its own backoff, whether or not a task waits on it. When automatic checks end, the agent that owns the write's task settles it with read-back evidence. Only when no agent can settle it does it reach the owner, once, in Needs You. Nothing is ever resent, and checks made in the background never resume an attempt's unsent remainder. Action plan P0 "Check uncertain deliveries after Stop or restart without resending". Implements the cross-lane decision "Unresolved writes go to the agent before the owner" (fixed).

**Current behaviour** (tree 119f9f5421, observed)
- `reconcileSends` settles `sending` claims older than 15 min through `statusOf` (core/src/writes/record.ts:60, 1354-1381).
- `proveUnknown` stamps `proved_at` on `unknown` and on `unsupported` alike (record.ts:1269-1290). `proveUnknowns` retries only while an open `core:writes` fact wait or a legacy parked run exists (record.ts:1292-1313, every 120 s). A stale run arms no wait (record.ts:866). After Stop, the write gets one check and then no more.
- `claimResume` sets `updated_at = now()` while the write is still `unknown` (record.ts:678-685). `updated_at` is therefore not a stable "unknown since".
- `statusOf` always passes a resume callback (record.ts:692-701). For `origin is null`, `reauthorize` refuses an attempt that is not running (record.ts:630-633; policy/decide.ts:12-13). The executor sends nothing without a callback (modhost/executor.ts:697). Vendor MCP connections answer `unsupported` (executor.ts:808-810).
- Settling already has one locked path. `resolve` runs `select … for update … where state='unknown'` and moves the row (record.ts:1185-1220). `deliver` then ends fact waits and runs the waiters (record.ts:1223-1237).
- The Needs You `delivery` row comes only from tasks with `waiting_on.kind='delivery'` (board/reads/needs.ts:55-58, 83), and nothing creates those any more (record.ts:1239-1253).

**Design**
1. **Migration `core/migrations/202612220200_write_proof_ended.sql`** adds `unknown_at timestamptz`, `proof_ended_at timestamptz` and `owner_needed_at timestamptz` to `core.writes`, and `account text` to `core.tool_calls`. It backfills `unknown_at = updated_at where state='unknown'`. `moveRow` (record.ts:212) sets `unknown_at = coalesce(unknown_at, now())` when the target is `unknown`, so a resume claim or re-entry never restarts it.
2. **Checking.** `proveUnknowns` checks `state='unknown' and proof_ended_at is null` rows, but does not call a `disabled` connection. A write is due when `proved_at is null or now()-proved_at >= least(greatest((proved_at-unknown_at)/4, 2 min), 1 h)`. The `exists` clauses and `PROOF_RETRY_S` are dropped. Checks made in the background pass `statusOf(…, {observe:true})`, which gives no `ResumeCheck`, for every `origin is null` write in `proveUnknowns` and `reconcileSends`. Module, owner and system writes keep their reauthorized resume (record.ts:640-672), and a live run's own `:prove` step keeps its callback.
3. **Exhaustion, once, in one transaction** (`exhaust(tx, ws, id)`). **Lock order** is task (if any), then write, then head, the same as `resolve` (record.ts:1193-1212, which locks task then write and appends its event, taking the head, last). It reads the write's `task_id` unlocked and takes `lockTask` on that task if there is one. It then runs `update … set proof_ended_at=now() where id=$ and state='unknown' and proof_ended_at is null returning task_id` (the write lock), and only after that appends the event and calls `enqueue` (the head). A write with no task skips the first step. It triggers on an `unsupported` answer or on `unknown_at < now()-7 days`. Expiry runs first in each pass: it selects the ids, then calls `exhaust` per row so the lock order holds. It runs whatever the connection's status, so a disabled connection's writes still reach the settlement queues. No vendor is called for it. Only when the update returns a row does it:
   - append the `write.unresolved` event, whose `write.` prefix refreshes Home (board/sse.ts:21);
   - call a new `TaskWaits.unresolved(tx, ws, write)` seam, if the task is open with an agent assignee. The seam calls `enqueue` (work/tasks.ts:228) with key `write-unresolved:<write id>` and body `{kind:'write.unresolved', write, connection, tool}` for the current assignee. The obligation is found by `body->>'kind'='write.unresolved' and body->>'write'=<id>`, never by key: L1's carry-over re-keys carried inputs as `carried:<from>:…` (tasks.ts:267).
   - **Wake framing:** one `WAKES` entry in loop/render.ts:194-203, `"write.unresolved"`: "A write on this task could not be confirmed automatically, and it was not sent again. Check its target with a read on the same connection, then settle it with core__write_settle: delivered, quoting that read as evidence, or unverifiable to ask the owner (anything you cannot confirm delivered, including a likely failure). If this run ends without settling it, the owner is asked." This is a single line; L2 merges after L1's one-line edit to render.ts.
4. **`write_settle` core tool.**
   - **Declaration:** a `CORE_DECLS` entry in tool-rows/core.ts with `access:'write', fenced:false` and no `granted`. It is therefore offered to every agent by default, and no grant row is needed. Schema: `{write: uuid, outcome: 'delivered'|'unverifiable', evidence?: {quote: string(8..500)}}`. Its text says: settle in this run; if the run ends without settling, the owner is asked.
   - **Handler:** a new file core/src/loop/tools/writes.ts, spread into `HANDLERS` (loop/tools/index.ts:22).
   - **Evidence** (needed for `delivered`). The agent cannot settle a write as not delivered: a wrong `not_delivered` would lead to a resend and a duplicate, the worst outcome, so those cases go to the owner through `unverifiable`. The kernel runs nothing itself. The evidence refers to a completed call in this run's journal: `core.tool_calls`, which loop/codex-tools.ts:327-330 writes with the connection, tool, args, result `text`, `is_error` and `access` of every call a box makes. The model never sees a call's `seq`, so it cites the call by quoting its result. The kernel picks the newest row that matches the checks below, refusing with `no_readback` when none does:
     - the row belongs to one of this attempt's sandboxes (`core.sandboxes.launched_by = ref.attempt`, as codex-tools.ts:366 reads it), since an attempt may launch several;
     - `tool_calls.at > w.unknown_at`;
     - `connection = w.connection`;
     - `access = 'read'`;
     - `is_error` is false;
     - `tool_calls.account = w.account`. This is the account the call actually used, never the raw args: modhost resolves mailbox addresses and the default to the real account name (modhost/tools.ts:233-258). The module host's read returns the resolved account on `ToolResult` (`ok` gains `account?`), it rides `runCall`'s outcome (loop/dispatch.ts), and `counts()` (codex-tools.ts:327-330) writes it to the new column. A row with a null account never matches;
     - `quote` is a substring of the journaled `text`.

     **Target binding:** when the write records a target (`rules.destination`, record.ts:485), it is a kernel conversation key `connection|account|resource|thread[|entry]` (work/tasks.ts:604-605, compared in decide-bound.ts:27). The kernel splits it by position: index 3 is the thread and index 2 the resource; index 4, the entry, is never used. The thread must appear when it is non-empty, otherwise the resource must. When the thread is short (under 8 characters) or purely numeric, the resource must appear as well. Each match is on token boundaries (not inside a longer run of letters, digits, `.`, `_` or `-`) in the journaled result `text`, not only in the args; otherwise the refusal is `readback_off_target`. An empty search and a read of another object both fail. Only a key with an empty resource and an empty thread falls to the owner, through `unverifiable` or the idle bound. **Own text:** for every write, the quote, with whitespace collapsed, must also be a substring of the write's own sent text (the strings in `writes.rendered`, else `writes.args`, with whitespace collapsed), otherwise `quote_not_sent`. This proves that this write arrived, not another message in the same thread.

     A run with no box journal (no sandbox row) has no evidence to cite and can only answer `unverifiable`.
   - **Settle:** a new `writes.settleByAgent(ref, id, outcome, detail)`, reached through a new loop port `settleWrite` (core-kit.ts `Ports`, wired in runtime/index.ts). In one transaction it runs `lockTask` on the write's task, then locks the write row (task, then write, then head when the event is appended), and requires:
     - `holdsUnderTaskLock(tx, ref)` (policy/held.ts:44-47, the check for callers that already hold the task lock) and `w.task_id = ref.task`, otherwise `stale_authority`;
     - `state='unknown'`, otherwise `not_unknown`. A write still `sending` is not unknown, so an active send cannot be preempted;
     - `proof_ended_at` set, otherwise `not_exhausted`, so an agent never preempts proof;
     - no recent `resume:` claim, otherwise `in_flight`. `resolve`'s guard at record.ts:1205 becomes `actor.kind !== 'system' && resuming`, so it covers agents as well as users. It then calls `resolve(…, {kind:'agent', agent, attempt}, {detail})` and `deliver`. `unverifiable` sets `owner_needed_at=now()` under the same checks and appends `write.unresolved`.
5. **Nothing goes unseen.** On every tick, `proveUnknowns` sets `owner_needed_at=now()`, with one event each, on rows where all of these hold:
   - `state='unknown'`, `proof_ended_at` is set, `owner_needed_at` is null, and the origin is not `system`;
   - no agent still owes the write. An agent owes it while the task is open, its current assignee is an agent, and that assignee has an input with body `{kind:'write.unresolved', write:<id>}` on that task, under any key so carried inputs count, whose actual `revision` is unacknowledged (`pending.acked < input.revision`) or held by a live run (`pending.live_run` not null). It counts as owed only while that agent is `enabled`, and, when no live run holds the input, only while the input's `at` is within `UNRESOLVED_IDLE_MS` (60 min, a constant defined in L2's record.ts with no dependency on L6). A live run holding the input stays owed whatever its age, so a long settle is never interrupted. A disabled agent never spawns (tasks.ts:107 `agent_off`, decide.ts:203), and a wedged one never acts, so either case falls through to `owner_needed_at`.

   A run that ends without settling, a Stop that acknowledges the input, a reassignment whose new assignee holds no such input, and a closed task therefore all reach the owner on the next tick.
6. **Needs You.** Replace the dead task-based union (needs.ts:55-58) with rows from writes: `state='unknown'`, origin not `system`, and either `owner_needed_at` set, or `proof_ended_at` set with no open task that has an agent assignee. Each row has `since = coalesce(owner_needed_at, proof_ended_at)`, `id = w.id` and snooze ref `'write:'||w.id`.
   - Contract: the `delivery` row gets `task: TaskRef.nullable()`, `connection` and `tool` (board/contract.ts:374).
   - The snooze `Ref` accepts `write:` (work/board.ts:179).
   - The web reuses the existing card: the title falls back to the connection and tool, and `laterRef` uses `write:`. "It arrived" and "It didn't arrive" call `resolveUnknown` (routes.ts:366) and go through the same `resolve`.
7. **Rule.** [R:core.delivery-unknown] (docs/conventions-core-runtime.md:26) becomes: "settled by the module's proof, the owning agent with a read-back the kernel ran in that run, or the owner. Checks follow the write's own backoff from `unknown_at` until proof, `unsupported` or 7 days. Background checks of an attempt's write only observe."

**Files owned**:
- core/src/writes/{record.ts,types.ts} (`ToolResult.ok.account`)
- core/src/modhost/tools.ts (a single hunk: the read returns its resolved account)
- core/src/loop/dispatch.ts and core/src/loop/codex-tools.ts (single hunks: pass the account through and write `tool_calls.account` in `counts()`)
- core/migrations/202612220200_write_proof_ended.sql
- core/src/loop/tools/writes.ts (new) and core/src/work/write-unresolved.ts (new, the seam's body)
- core/src/board/reads/needs.ts
- core/web/src/{needs.ts,HomeDrawer.tsx,Home.tsx}
- docs/conventions-core-runtime.md
- core/test/flows/{writes,executor-http,board-api,write-settle}.test.ts

Single-hunk edits in files other lanes also touch:
- core/src/tool-rows/core.ts (one `CORE_DECLS` entry; L9 also edits it)
- core/src/loop/tools/index.ts (`HANDLERS` spread)
- core/src/loop/core-kit.ts (`Ports.settleWrite`)
- core/src/runtime/index.ts (port wiring)
- core/src/board/contract.ts (the `delivery` row)
- core/src/work/board.ts (the `Ref` regex)
- core/src/loop/render.ts (one `WAKES` line, after L1)
- core/src/work/fact-waits.ts (one line in `taskWaits()`: `unresolved: (tx, ws, id) => tellUnresolved(at(tx, ws), id)`). L2 adds it after L1 merges, so each merge head typechecks.

**Read, not edited**: core/src/modhost/executor.ts, core/src/policy/{authorize,decide,held}.ts, core/src/work/tasks.ts (`enqueue`), core/src/board/sse.ts.

**L1 dependency**: L2 merges after L1. The seam type, its implementation (work/write-unresolved.ts) and the one wiring line in fact-waits.ts all land in L2. L1's Stop or carry-over may acknowledge or re-key the input; item 5 matches by body and revision, so both cases are covered.

**Tests** ([R:code.seam-tests], DB-backed flows; from core/: `~/.local/bin/tmo 600 bun test test/flows/<file>`)
- writes.test.ts:
  - A stopped or stale run with no fact wait still gets rechecked on the backoff, and a later proof settles the write. The vendor is called once.
  - Backoff spacing: no call before the interval, one call after it.
  - `unsupported` ends checking: no further calls, still `unknown`, never resent.
  - **Day 7 and resumes:** with `unknown_at` set 6.9 days ago, repeated inconclusive resume claims bump `updated_at` but do not move the window. Crossing day 7 ends the write exactly once, with one input and one event.
  - A disabled connection is not called, but its 8-day-old unknown write still expires and enqueues the input or reaches Needs You.
  - Update the test at :726.
- executor-http.test.ts: after Stop, an attempt write with a resumable remainder gets the scheduled check without that remainder being sent. A module-origin write still resumes.
- write-settle.test.ts:
  - Evidence refusals, each leaving the row unchanged:
    - no evidence;
    - a quote found only in a write call, an errored call, a call on another connection, another attempt's call, or a call made before `unknown_at`;
    - **Account mismatch:** a read made with an explicitly bound secondary account (`account: "secondary"`, no dependency on L8) and cited for a default-account write is refused;
    - **No `not_delivered`:** a settle passing `outcome: 'not_delivered'`, for example a positive receipt submitted as a failure, is refused by the schema (`bad_args`), and the row is unchanged;
    - **Mailbox address:** a read whose args name the mailbox address of the write's own account is accepted, because the resolved account matches.
  - **Several sandboxes:** a read from another sandbox of the same attempt is accepted.
    - a quote that is not in the journaled result.
  - **Own text:**
    - a read-back of a different message in the same thread (thread ts present, quote not from this write's text) is refused (`quote_not_sent`);
    - a read-back showing the vendor's reformatted text (the quote is not in the sent text) is refused, so the agent answers `unverifiable` and the write reaches Needs You;
    - an exact read-back (thread ts present, quote from the sent text) settles the write;
    - a numeric 6-digit thread with the resource absent from the result is refused;
    - a thread value appearing only inside a longer token is refused.
  - **Slack send with a target, key built with `conversationKey("slack", acct, "C123", "1700000000.0001")`:**
    - a read-back whose result contains the thread ts `1700000000.0001` settles the write;
    - an empty search result, or a result where the ts appears only in the args, is refused (`readback_off_target`);
    - a top-level send (empty thread) settles when the result contains `C123`;
    - a key with neither a resource nor a thread goes to the owner.
  - **Valid read-back:** a write with no recorded target, a journaled read on the right account after `unknown_at` and a matching quote settle the write.
  - Two new refusals:
    - settle before exhaustion (`not_exhausted`);
    - settle under a recent `resume:` claim (`in_flight`);
  - A read on another connection is refused.
  - A `delivered` settle with a successful read-back resolves the write with the agent as actor and wakes armed waiters once.
  - **Reassignment, then a proof tick before the replacement runs:** the input is carried and re-keyed `carried:<from>:…`. The tick leaves `owner_needed_at` unset, and the new assignee's settle succeeds.
  - **Reassignment between enqueue and settle:** the old agent's settle is refused (`stale_authority`). If the new assignee holds no input, the write reaches Needs You on the next tick.
  - **Stop after enqueue:** the input is acknowledged and no run is live, so the write reaches Needs You.
  - A run that ends without settling reaches Needs You.
  - **Disabled assignee:** the input stays unacked, but the next tick sets `owner_needed_at`.
  - **Long live run:** a live run holds the input for more than 60 minutes. The tick leaves `owner_needed_at` unset, and the run's settle succeeds.
  - **Wedged run:** the input is unacked with its `at` moved back past 60 minutes, so the tick sets `owner_needed_at`.
  - **Lock order:**
    - `exhaust` running concurrently with `task_close` and with `resolveUnknown` on the same task finishes with no deadlock and one input;
    - **Taskless race:** owner resolution of a module-origin (taskless) write racing its 7-day expiry gives one terminal state, no deadlock, and either a resolved write or a Needs You row, never both.
  - **Wake framing:** the render of a run woken by `write.unresolved` includes the `WAKES` line (a `loop/render` test).
  - `unverifiable` puts the write in Needs You.
  - **Races:** the owner's `resolveUnknown`, the agent's settle and a late `settleUnknown` proof run concurrently. Exactly one terminal outcome results, the others are refused with `not_unknown`, and there is one `delivery.resolved` event.
  - A module-origin exhausted write (no task) goes straight to Needs You. A system-origin write is in neither place.
- board-api.test.ts: replace the legacy case at :745. Cover a task-less row, a `write:` snooze, and resolve removing the row.

**Acceptance**
1. An unknown write is rechecked on the backoff from `unknown_at`, with no task wait. Resume claims never extend the 7-day window.
2. Exhaustion stamps `proof_ended_at` and enqueues exactly one `write.unresolved` input in the same transaction, and only on that transition.
3. An agent can settle only an exhausted write of the task it currently holds, never under an in-flight resume. It needs to cite a successful journaled read from its own run, on the write's connection and account. The quote must be in that read's result, and so must the write's destination when one is recorded. The kernel runs no read itself. Every settler goes through `resolve`, so exactly one terminal outcome results.
4. Every non-system exhausted write is either owed by a live or pending agent input or listed in Needs You. Background passes never pass a resume callback for `origin is null`.

**Risks / open questions**
- `delivered` on a mixed-result page: a search page could contain the target in one result and a quote of the sent text in another, and so falsely confirm delivery. This risk is accepted: a false `delivered` causes no duplicate effect, and the agent's judgment is trusted. It is documented, not tested as refused.
- A vendor that reformats the sent text (markup, links, signature wrapping) makes the quote fail. The agent then answers `unverifiable` and the owner decides. This is safe, and the owner is disrupted only for such vendors.
- The read-back proves only that a read on the same connection and account happened. Whether it shows the write is the agent's judgment, which the owner's decision accepts.
- A run that arms a reminder instead of settling hands the write to the owner when it ends. That is intended, and the tool text says so.

**Out of scope**: wake suppression and the carry-over mechanics (L1); a per-provider evidence window; removing the legacy `WaitOn` delivery kind (in work/decide.ts, L1).

**Tasks**
1. Write the migration and the `unknown_at` handling in `moveRow`.
2. Make the `proveUnknowns` backoff query, `observe` on `statusOf`, and `exhaust` with its event and seam call.
3. Add `write-unresolved.ts`, the `TaskWaits.unresolved` type and the one-line wiring in fact-waits.ts, rebased on L1's merge.
4. Add `settleByAgent`, the `write_settle` declaration and handler, and the port wiring.
5. Add the "nobody owes it" update to the pass.
6. Make the Needs You union, the contract and snooze changes, and the web fallback.
7. Write the tests above, then update the rule text.

---

## Lane L3: Event routing and delivery

- **Goal:** an event the router keeps failing on is set aside, and routing and delivery go on. No set-aside event, and nothing that depends on it, reaches a reader before it gets a route decision. Separately, stop paying per-subscription locks on every 1 s pass when nothing is waiting.
- **Action-plan items:** P0 "router hold-back" and P1 "skip caught-up subscriptions before locking". Chapters: Job-handling.md "How far can a failure spread?" and Performance.md "Why a quiet system keeps working".

### Current behaviour (main 119f9f5421)
- *Observed.* `passWs` routes one routable event per transaction (`core/src/conversation/summon.ts:603-606`; `routeOne` at 288). There is no catch: a throw rolls back, the router position (`:634-647`) never moves, and the same event is retried on every pass.
- *Observed.* The router runs inside the consumer pass (`if (o.route) await o.route()`, `core/src/work/subscribe/deliver.ts:783`). A router throw aborts the consumer pass before the agent loop (`:785-791`); `serialPass` only logs it (`core/src/proc/pass.ts:18`). So agent delivery of events that are *already routed* stops too. Module lanes are kicked first (`:782`), so they keep draining up to the frozen position.
- *Observed.* A missing `core.event_routes` row means "deliver". Agents skip only `held`/`pending` (`deliver.ts:446-448`), and modules see those routes flagged (`:525-536`). So recording a failure and advancing would release an unclassified message (Codex is right).
- *Observed.* Routing links events by more than thread keys. A deletion is matched to claims by message id, with no thread (`summon.ts:310-323`). A second-door copy is matched by canonical ask key, `askKeyOf` = `ns|object` (`summon.ts:348-356`, `policy/decide-background.ts:47`), and that copy can arrive on another connection. Claims match by thread base, loose prefix, and attached line ids (`summon.ts:570-585`).
- *Observed.* Each 1 s pass lists every active agent subscription (`deliver.ts:785`). For each one, `lockedAgentSub` runs:
  - an unlocked read;
  - the routine lock and the task lock;
  - a `FOR UPDATE SKIP LOCKED` row lock;
  - a re-read;
  - an assignee `FOR SHARE` (`:330-357`).

  Only then does it read the ceiling and return when caught up (`:378-379`). Module lanes reread their rows and the ceiling on both kicks (`:777-781`, `:803-811`).
- *Observed (review probe).* The consumer's own commands in an idle pass with 14 module groups: 59. That is 2 module listings, 1 agent listing, 28 lane reads and 28 ceiling reads. Each caught-up task subscription adds 7 (100 subscriptions give 759). The probe excludes the router.

### Design
**1. Withholding a failing event: hold its connection (router).**
- **Retry count.** `startRouter` keeps an in-memory count of tries per `ws:position`. Transient errors are rethrown without counting: pg SQLSTATE class `40`, `08` and `57P*`. On the 3rd counted failure of `first`, one new transaction:
  - locks the router row and rechecks `position = after`;
  - upserts route `withheld`;
  - inserts an event disposition `outcome = 'withheld'`, with `why` (≤300 chars) and `detail = { queue: <key or null>, event: <payload snapshot> }`. For a release copy, the snapshot also stores the **effective sender and time**, read through `originalsOf` (`deliver.ts:176-184`): the original message's actor and `at`.;
  - advances the router, with the usual `event_reach` row.

  A restart resets the count; that costs at most 3 more tries.
- **The hold is one rule, with no identity matching.**
  - **Queue key:**
    - a connector event: `e.actor.connection`;
    - a release copy (`source: release:<conn>`): `<conn>`;
    - `connection.status` and `connection.account`: the body's `connection`;
    - anything else: no key, so it is withheld alone and holds nothing else.
  - While a key has an open `withheld` row in this workspace, every later routable event with that key is withheld into the same queue, without calling `routeOne`.
  - **Second-door copies are not held.** A copy of the same ask arriving on another connection routes normally. The router's existing ask record dedupes it:
    - `recordAsk` inserts on `(workspace_id, key)` with `on conflict do nothing` (`policy/request.ts:94-99`);
    - a later fresh copy whose first arrival was also fresh is held as "same ask" (`summon.ts:348-356`, `freshFirst` at `:89-95`).

    So whichever arrives second (the other-door copy, or the replayed original) is held.
  - **The same-ask duplicate gets its own route, `duplicate`.** Today the same-ask branch sets route `held` (`summon.ts:358-361`). Module readers receive held events with a flag (`deliver.ts:525-537`), and their effect keys include the position (`:701`), so a module covering both doors acts twice. With `duplicate`, agent and module readers both skip the event. Every other `held` event stays visible to modules, as now. With this change the ask is delivered once to every reader. Intake today marks a `held` copy's object processed; with `duplicate` skipped, a later edit of a second-door object with its own id may be triaged once more. Accepted: one extra triage, no lost item.
  - Each held row stores the same payload snapshot. The check is one query on a partial index before `routeOne`, and normally returns 0 rows.
  - Events the bulk skip passes (`noRouting`) carry no routing decision and are not held.
  - Copies the queue appends are exempt from every *other* queue's hold. Their own queue's one-in-flight drain orders them, and their `event_replays` link identifies them.
- **Readers.** Agent and module readers skip `withheld` entirely (`deliver.ts:448`, `:519-525`). `[R:core.routed-before-delivered]` becomes: a withheld event reaches no one. The originals stay `withheld` forever.
- **Isolation.**
  - `pass()` (`summon.ts:650-667`) catches failures per workspace, logs and goes on.
  - The consumer catches an `o.route` failure (`deliver.ts:783`), logs it and still runs the agent loop.
- **Surfacing.**
  - The fleet-detector dead query (`fleet-detector.ts:645`) adds `withheld`, one row per queue, with reader `router`.
  - `sources-port.ts:13` makes `withheld` replayable.
  - The Fleet Steward replays through `fleet_operate replay_events` with no owner step. The Board offers Replay.
- **Replay drains one connection's queue.**
  - **Entry points:** `fleet_operate replay_events` with the router's subscription id, where `poisoned()` (`fleet-ops.ts:134`) also lists router queues; and the Board's Replay, where `consumer.replay` (`deliver.ts:848`) delegates the router kind to `router.replay(ws, at, by)`. Any held position resolves to its row's `queue`.
  - **Starting a drain.** Under the router row lock, if the queue has open rows and **no unrouted copy** (an `event_replays.copy_position` above the router position for that queue), the oldest open row is copied:
    - append a copy built from its snapshot: original `source`, `kind`, `actor` (including `attestedOwner`), `taskId` and `body`, with `sourceId = <original>#r<position>.<n>`;
    - a release copy's copy is appended with the snapshot's effective sender as its `actor` and its time as `at`. `originalsOf` falls back to the copy's own actor and `at` when the join to the original log row finds nothing (because retention pruned it), so readers still see the real sender;
    - insert into `core.event_replays (workspace_id, original_position, copy_position, queue)`.

    Otherwise replay does nothing. That makes double and concurrent requests harmless (D1).
  - **Routing a copy.** When `routeOne` succeeds on copy X′, the same transaction resolves X (recording `replayed`) and copies the queue's next-oldest open row the same way. So exactly one copy is in flight at a time, in original position order, with no length limit.
    - Events arriving during the drain join the tail of the queue.
    - The hold lifts when the queue has no open rows.
  - **A copy that fails again.** If a copy fails 3 times, it is withheld with `detail.copy_of` and resolved at once. Its original stays open as the queue head, the connection stays held, and the next replay copies it again (`n+1`).
  - **Crash safety.** The copy and its link commit together. Resolving a row and appending the next copy commit with the routing of the previous copy.
  - **Release copies.** A withheld release copy also gets a `summon_releases` row for its new copy, so rule 0 (`summon.ts:290-295`) still marks it `released`. That row's `original_position` is the withheld copy's own `summon_releases.original_position` (the owner's real message), never the withheld copy's position, so `originalsOf` (`deliver.ts:180`) joins to the owner's message while the log is unpruned and falls back to the snapshot sender once it is pruned.
  - **Downstream dedupe.**
    - A failed `routeOne` rolled back, and held rows never ran it. So there is no `core.asks` row or claim attachment for the original, and the copy is the ask's first arrival.
    - Agent keys are `event:<position>`, which is new for the copy.
    - In core, only `sub:` and `tick:` source-id prefixes are read, and the suffix leaves both untouched.
    - Grep `modules/` for `sourceId` dedupe, and list anything found in the PR.
  - **Retention.**
    - Copies are built from the snapshot, so log pruning (`events/index.ts:138-150`) is unchanged: prefix-only, and `pruned_through` stays a safe resume point.
    - The disposition cleanup (`sources/pass.ts:762`) adds `and not (outcome = 'withheld' and resolved_at is null)`.
  - **Caveats.**
    - Copies arrive after unrelated traffic that came in meanwhile.
    - `at` is the replay time; the body keeps the source's own timestamps.
- **Accepted cost (second door).** A copy arriving by another door may route before the held original. The ask is still delivered once. That dedupe covers outsiders' messages, which are the ones recorded as asks (`summon.ts:342`).
- **Accepted cost.** A held connection pauses: all its routable traffic waits until replay drains it. The pause is visible in `dead_events` and `router_lag`, and the Fleet Steward replays it once the fix is live. Every other connection keeps flowing.
- **Schema.** `core/migrations/202612220300_route_withheld.sql`, expand only ([R:core.migrations-forward]):
  - add `withheld` and `duplicate` to `event_routes_route_check`, and `withheld` to `dispositions_outcome_check`;
  - create `core.event_replays (workspace_id, original_position, copy_position, queue)`, with pk `(workspace_id, original_position, copy_position)`, `unique (workspace_id, copy_position)` and an index on `(workspace_id, queue)`;
  - add a partial index `core.dispositions (workspace_id, (detail->>'queue'), position) where outcome = 'withheld' and resolved_at is null`.

  There is no new setting. The `fleet_status` and `fleet_operate` description text names withheld router events.

**2. Preselect lagging readers.**
- The agent listing (`deliver.ts:785`) joins the router row and adds `s.position < r.position`. This is exact: every branch of `agentPass` after `:379` (paused advance, hold window, read) needs `after < through`. Agent passes have no retry or due trigger that runs without lag.
- `kickLanes` (`:777-781`) lists `distinct module` only where some active subscription is behind the router. Parked and shrunk subscriptions are still behind, so they stay selected.
- Unchanged: lock, recheck, the in-transaction ceiling, eligibility, the 1 s backstop, NOTIFY/reconnect kicks and ordering.
- **Probe target.** The consumer's own commands in an idle pass go from 59 (+7 per subscription) to 3 (2 module listings + 1 agent listing), whatever the number of groups or subscriptions. The whole idle pass in production also runs the router: 1 workspace listing and 1 head check per workspace (`summon.ts:652-655`). That makes 5 for one workspace, against 61 + 7N today.

### Files owned
`core/src/conversation/summon.ts`, `core/src/work/subscribe/deliver.ts`, `core/src/work/fleet-detector.ts` (dead query), `core/src/runtime/fleet-ops.ts`, `core/src/runtime/index.ts` (router replay wiring, 825-884 and 936), `core/src/board/sources-port.ts`, `core/src/tool-rows/core.ts` (text), `core/src/sources/pass.ts` (disposition cleanup line only), `core/migrations/202612220300_route_withheld.sql`, `core/test/flows/summon.test.ts`, `core/test/flows/subscribe.test.ts`.
**Read only:** `core/src/conversation/decide.ts`, `core/src/policy/decide-background.ts`, `core/src/events/index.ts`, `core/src/work/subscribe/routines.ts`, `core/src/proc/pass.ts`.

### Tests ([R:code.seam-tests])
Run from `core/`: `~/.local/bin/tmo 600 bun test test/flows/summon.test.ts test/flows/subscribe.test.ts`.

**summon**, with an injected `routeOne` fault on one position:
- Two throws are retried; a `40001` never counts; the 3rd withholds.
- **Two connections:** connection X is held; later X events reach no reader, while connection Y events route and are delivered.
- **Ordered drain:** A, B, C are held on X, and B and C are appended before the replay and beyond the router checkpoint. One replay delivers A′, B′, C′ through a real subscriber, in order. At most one unrouted copy exists at any time, and D, arriving mid-drain, follows C′.
- **Second door:** while A is held on X, an outsider's copy on Y with A's ask key routes and is delivered. Replaying X then holds A′ as the same ask, so the ask is delivered once in total.
- **Two doors, one module effect:** a module subscriber that selects both doors and records one effect per delivered event records exactly one effect for a two-door ask. That holds both live and after the held original replays.
- **Release sender, unpruned:** a withheld release copy is replayed while the owner's original message is still in the log. A real reader gets the owner as the sender and authority, with the original time (not the release copy's system actor).
- **Release sender after retention:** a withheld release copy is replayed after its original message has been pruned. A real reader still gets the owner as the sender, with the original time.
- **Queue keys:** a held release copy holds its connection's queue, a held `connection.status` event holds the body's connection, and a held event with no connection holds nothing else.
- **Retention:** a log prune and the disposition cleanup run, then the replay still delivers every row from its snapshot.
- **Two workspaces:** two workspaces replay withheld events at the same positions; each gets its own copy and delivery.
- **Double replay:** two requests, concurrent and then in sequence, give one delivery per reader. So does an injected throw before commit, followed by a retry.
- **Copy fails again:** a copy that fails 3 times keeps X held, with the original at the head; the next replay delivers it once.

**subscribe**, with a counting store, N caught-up agent subscriptions and module groups:
- The consumer issues ≤3 commands per idle pass, for any N.
- A missed NOTIFY is delivered on the backstop pass.
- A lagging subscription is still locked and rechecked.

### Acceptance (pass/fail)
1. A routeOne fault that repeats on one event stops blocking other connections within 3 router passes. A router throw never stops delivery of events already routed.
2. While a connection is held, none of its routable events reaches any reader, and each ask is delivered once. Only their replay copies are delivered.
3. Replay (by the Steward op or the Board) drains the connection's queue: exactly once per eligible reader, in original order, one copy in flight at a time, for any length. This holds across a crash and duplicate requests, and it clears `dead_events`.
4. The consumer's idle pass issues 3 commands, independent of N (counting-store test).

### Risks / open questions
- Accepted: a held connection pauses until replay. It is visible in `dead_events` and `router_lag`.
- Telemetry `DeadOutcome` (`kinds/telemetry.ts:155`) is pinned by the telemetry repo. `withheld` stays out of `telemetry-health.ts` unless the reviewer wants a telemetry PR.

### Out of scope
Fact waits, stops and reassignment (L1). Router throughput and the `ROUTE_*` limits. `router_lag` (already exists).

### Tasks
1. Write the migration (checks, `event_replays`, partial index).
2. In `summon.ts`: retry count, transient classes, `withhold()`, queue-key hold check before `routeOne`, per-workspace catch, `router.replay` (copy the queue head when no copy is in flight), and on a routed copy: resolve its original and copy the queue's next row.
3. In `deliver.ts`: skip `withheld` and `duplicate`; `originalsOf` falls back to the copy's own actor and `at`; catch the route failure; delegate the router kind in `consumer.replay`; preselect lagging agents and lanes.
4. Update the fleet-detector dead query, `fleet-ops` router replay, `sources-port`, the runtime wiring and the description text.
5. Grep `modules/` for `sourceId` dedupe and note the result in the PR.
6. Write the seam tests above, then run both files and `bunx tsc --noEmit`.

---

## Lane L4: Third-party parity and effective-grant consent

- **Goal**: a third-party module gets every power an official one has, limited only by the owner's grant at install. The only limits that stay are isolation and owner-identity protection. Consent at listing, install, update and share comes from one effective-access function, the same one grant seeding uses. Covers P0 "Give third parties equal access" and "Show effective access".

### Current behaviour (observed, tree 119f9f5421)
- `TIER` table, `core/src/modhost/module.ts:23-45`. These flags differ for third-party: `routinesStartPaused` (read at `declarations.ts:505`), `liveReviewSetting` (`modhost/index.ts:279`), `computeReads` (`host-api.ts:75,83`), `mayAttest` (`connection.ts:85`), `ownerNotices` (`incidents.ts:28`, `host-api.ts:626`, `declarations.ts:1150`), plus the isolation flags.
- Grant ceiling: `NEVER_UNTRUSTED` (`declarations.ts:85`) and `ceilingFor` (`:726-749`, writes only on the module's own connections) are applied at seeding (`:857`). The loader also deletes grants above the ceiling, including ones the owner saved (`:895-903`). The same ceiling is enforced on owner saves through `SettingsPorts.ceilingOf` (`settings/kinds.ts:23,266`, `settings/index.ts:26`, `runtime/settings-host.ts:51`).
- A third-party routine may not run as another module's agent (`declarations.ts:483`). A third-party offer may reach the team only, using core and web tools only (`policy/offers.ts:245`, `declarations.ts:1078`).
- The SDK refuses keys for non-official modules: `PRODUCT_ONLY` + `tierErrors` (`sdk/src/manifest.ts:1355-1430`). It also downgrades `visibility: workspace` to `external` (`:1446-1470`).
- Gated destructive writes are official-only (`runtime/routing.ts:42-51`). `trusted()` (`routing.ts:74`) gates both subscriber `notify` and `closes_labelled` (`work/subscribe/deliver.ts:504-505`, `effects.ts:501`).
- Repository checkout: a third-party agent gets no named repos, bundle or token (`loop/codex-body.ts:180-185`, `sandbox/token-gate.ts:6-31`).
- Official-only host checks: any-repo checks (`code/checks.ts:76,107,157`), `listedRepos` (`code/computers.ts:85`), `codehost.deploy_branches` (`runtime/code-ops.ts:43`), code-host App setup (`code/github-app.ts:111`), and owner name/email/signature reads (`settings-host.ts:15,75`).
- Consent: `consentOf(man)` (`modhost/consent.ts:29-50`) renders from the manifest only, at listing time (`fetch.ts:455`). The update route (`board/modules.ts:135`) and share preview (`share.ts:161`) show none. Share parses as `local` (`share.ts:161`), while the destination parses as third-party (`fetch.ts:452`). Probe result: Review Chaser's consent says "can read and change slack", but its third-party ceiling keeps only `slack_read_channel` (`evidence/portability-results.txt`).

### Design
**1. Decision per limit.**

| Limit | Decision |
|---|---|
| `NEVER_UNTRUSTED`, `ceilingFor`, `ceilingOf`, deletion at `:895-903`, `SettingsPorts.ceilingOf` | **Remove** all of them. |
| TIER `routinesStartPaused`, `liveReviewSetting`, `computeReads` | **Remove the fields.** All tiers behave as official today. A manifest `status: paused` still starts paused. |
| `declarations.ts:483` routine runs as another module's agent; `thirdPartyProblem` and the `outside` refusal | **Remove.** Offers still start off until the owner turns them on. |
| PRODUCT_ONLY: `review: none\|owner`, `gated`, `owner_actions`, `egress`, `provides`, `publish_scope`, `powers: hub\|apps_host\|local_repos`, `app_seed`, `checks.images`, default_grants that reach other agents | **Remove from the list.** Open to local and third-party. |
| `closes_labelled` (close by key only), `agent_skills`, app `owner` = another module's agent, `visibility: workspace`, services' connected-key `when`, services' `${settings.owner_name\|owner_email}` env | **Open to all tiers.** Services: the SDK check at `manifest.ts:1411` keeps only `SERVICE_DOOR_SETTING`, and `modhost/services.ts` fills the owner settings for local and third-party services, as `host-apply.ts:126` does for official ones. |
| Owner adoption (`effects.ts:289` attach with `role: owner`, `:298` role upgrade) | **Keep: owner voice.** Both paths use `closesLabelled` as their authority today, so opening `closes_labelled` would open adoption too. Both branches now also require `ctx.ownerVoice`; otherwise the result is `evidence` or refused. |
| `app` (GitHub App token on a module's own http connection) | **Open, bound to the provider origin.** `appNeed` (`app-account.ts:39-49`) checks the URL only against the manifest's own `transport.base`, so a third-party base could receive the App token. `appNeed` now also requires `url.origin` to equal the kernel's code-host API origin (the `api` that `bindAppSetup` uses, passed in through `AppMints`). Callers: `host-api.ts:194`, `app-account.ts:82`, `tools.ts:166`. |
| `checks.cache`, `checks.images` | **Open to all tiers; the cache is namespaced per module.** Today `launcher/kinds.ts:116` mounts one writable `CHECK_CACHE_VOLUME` for every publisher. The check's launch spec now carries `module` (already in `CheckSpec`, `sandbox/check.ts:70`, checked against `^[a-z0-9][a-z0-9_-]*$`). `launchInputs` mounts `named(`${CHECK_CACHE_VOLUME}-${module}`, CACHE_DIR)`, so no tier shares a writable cache with another module. The launcher deletes the old shared `aidenhq-check-cache` volume once at start: a cache rebuilds. `images` is a read-only bind and opens as is. |
| Prompts that select nothing | **One rule for every tier, decided by the selector's contents; translate at load, refuse nothing.** A `when` has an effective test only if it has a non-empty `tools`, a non-empty `tools_any`, or a `fields` key among `key`, `module` and `settler`: the fields that pick out particular agents. `modules` does not count, because `AgentView.modules` is the install's loaded modules, not the agent's (`runtime/index.ts:423`, `render.ts:93`), so `modules: [tasks]` matches every agent. Nor do `fields` like `enabled`, `model` or `profile`. When there is no effective test, `declarations.ts:232-235` adds `fields.module: <own name>` and keeps the rest of the `when`, so the prompt reaches only its own module's agents. That covers no `when`, an empty `when`, profile-only, `tools: []`, `modules: [...]` alone and `fields: {enabled: true}` alone. `unless` never widens reach. No new SDK refusal, so every module that loads today still loads, and no API major is needed. Text every agent must get lives in `core/prompts/rules.md`. This replaces the PRODUCT_ONLY guard at `manifest.ts:1349`; matching stays `applies` (`kinds/index.ts:393-399`). |
| `routing.ts gated` official check; checks/computers/code-ops/github-app official checks; `thirdPartyAgent` in codex-body and token-gate; `OWNER_CORE` | **Remove.** The owner's grants decide. |
| `attests`, `identity`, `channel`, `returns: trusted`, `powers: owner_words`, `share-port` official check; TIER `mayAttest` and `ownerNotices` (incidents, `connection.need`, services notice, subscriber `notify`, owner adoption); destructive page calls (`board/pages.ts:176`, a script posing as the owner's press) | **Keep: owner identity.** Rename `trusted()` to `ownerVoice()`, which reads `TIER.ownerNotices`. |
| `tasks.find` evidence and counterparty search (`modhost/finds.ts:130-134`): third-party sees only its own filings, no evidence and no counterparty search | **Remove.** This is neither isolation nor owner identity. Reads follow the owner's install. |
| `app.identity` host fn (`host-api.ts:314`): official and local only | **Remove.** It reads the App's id and bot login so module code can recognise its own bot's events. That is a read, not an assertion of the owner's identity, and it goes with the opened `app` power. |
| No auto-deploy from a repository for third-party apps (`apps/apps.ts:420`); PR previews exclude third-party parents (`apps/app-previews.ts:61-72`, `m.tier <> 'third-party'`) and call `confinement(decl, undefined)` at build and launch (`:43-46,103-108,127`) | **Remove the exclusions; carry the tier.** The `parents` query selects `m.tier` and drops the filter. `previewSpec` and `deploy` pass `parent.tier` to `confinement`, so a third-party preview builds and runs untrusted. The app still runs confined (`confinement`, `apps.ts:112`, kept). |
| `apps/apps.ts:112` caps refusal and forced `untrusted`; `apps.ts:391` `thirdParty` flag | **Keep: isolation.** |
| Module door, official only (`modhost/gate.ts:201`) | **Keep: isolation** (board-origin door, same as `services.share`). |
| `organisations.ts:53`: shared sign-in client values are claimed only by official modules' secret names | **Keep: credential isolation.** An organisation's client secret is configured for a named official module, and secret names are module-local, so a same-named third-party secret must not receive it. |
| `settings/host-apply.ts:106-139`, `revisions.ts:104`: official modules run in the release's foreign runtimes, others through `module_services` | **Keep: runtime placement** (isolation). Owner settings for non-official services come from `services.ts` (above). |
| Not capability limits: `lifecycle/module-compat.ts`, `registry.ts:506-590`, `fetch.ts:584-644`, `check-local.ts`, `index.ts:311` (provenance and names); `share.ts:249,266` (only local modules are shared); `sandbox/propose.ts:200` (official changes go through the product repo); `kernel.ts:396,492`, `lifecycle/telemetry*`, `problems.ts` (naming and counts); `board/modules.ts:114`, `mcp.ts:640`, `reads/agents.ts:129` (display) | **Unchanged.** |
| `ownWorker`, `buildInSandbox`, `plannedCredentialedCalls`; third-party `adapter` transport and `adapter_env`; app `caps` and `isolation`; `services.share` (board-origin door); `secret_probes` (a probe sends a secret to an address the kernel didn't plan); runsc for services (`kinds/index.ts:208`); the marketplace pin (`settings/kinds.ts:355`); the owner-only rating for enabling a module or moving its pin (`settings/decide.ts:168-172`, which is the consent itself) | **Keep: isolation or provenance.** |

`tierErrors` reads the TIER table, not tier names:
- Identity keys are refused when `!mayAttest` (local and third-party).
- Isolation keys are refused when `buildInSandbox` (third-party).

`PRODUCT_ONLY` is renamed `OWNER_IDENTITY_ONLY` and keeps only the identity keys. Bump the SDK and `MODULE_API` minor, because the manifest only widens.

**2. Effective access is a rolled-back install, not a second computation.** A preview built from manifests and tool lists understates access. Seeding also depends on:
- peers' `default_grants`, companions and listed-agent settings (`declarations.ts:840-886`);
- saved overrides;
- agent rows that a fresh install has not created yet (`:805-819`);
- team members, which are skipped there and get their grants from `syncTeams` after seeding (`:904`).

So the preview runs the real declaration pass and discards it.

`effectiveAccess(ws, candidate)` in `core/src/modhost/access.ts` works in four steps.

1. **Fetch the candidate first.** `loadDeclarations` reads handbook and prompt files from the module's folder (`declarations.ts:183,223`). So the candidate's pinned tree is fetched with the same `cachedTree` call install uses, then parsed as `LoadedModule` (tier third-party for a marketplace candidate) without building its worker.
2. **Run the real publish body and discard it.** The preview runs `publishTx`'s body (`registry.ts:255-318`), extracted into `publishBody(tx, …)` so both paths share it. It runs in one `store.tx` with `SET LOCAL lock_timeout = '2s'` and `SET LOCAL transaction_timeout = '5s'` (the install runs PostgreSQL 18.7, `core/postgres/Dockerfile:3`, which has it). So the total lock hold is bounded, not only the wait. `publishBody(tx, …, {preview: true})`, passed on as `DeclOpts.preview`, skips everything that takes the workspace event head or touches in-memory state a rollback can't undo:
   - `reportStatus` (`registry.ts:268`), which locks connection rows and the event head (`status.ts:91`) and mutates `signedOutAt` and `unavailableStreak` (`status.ts:101-102`);
   - `recordNotice` (`declarations.ts:1156,1175`);
   - event-routine subscription sync.

   The body then does:
   - `lockDeclarations`;
   - snapshot `core.grants` (after the lock, matching the real publish; see item 4);
   - the connection and tool upserts;
   - `loadDeclarations`, which seeds grants and syncs teams;
   - diff `core.grants` per agent, covering new agents, existing agents and team members;
   - throw a private `Rollback`.

   No worker build, module migration or service is started.
3. **Cost, stated.** The transaction holds the workspace's declarations lock and `subject_revs` row locks (`revisions.ts:231`) for one publish pass, at most 5 s. It never takes the event head, so enqueue, comment and router transactions are not blocked. The scheduler (`scheduler.ts:136,141,204`), settings saves and publishes wait behind it for that long. A preview that can't get a lock within 2 s answers "busy, try again" and blocks nothing.
4. **Shown is what's granted.** The preview locks are released before the owner presses Install or Update. In that gap, a peer default or a saved grant can change at the same pin, and today the update route checks only the pin and the module revision (`board/modules.ts:135-146`). So:
   - The confirmation carries `consent`, the canonical `after` set it showed (`{agentKey: [connection.tool]}`, sorted), with no hash. It is stored inside the marketplace pin: `MarketplacePin` (`core/src/kinds/index.ts:217`, a `strictObject`) gains an optional `consent` field. The module setting's writer and reader persist only `enabled` and `source` (`settings/kinds.ts:345-363`), and `source` is the `core.modules.source` JSON, so consent survives restart and revisions, and Undo restores it with the pin. `ModuleValue` itself (`settings/decide.ts:116`) is unchanged.
   - In the real `publishTx`, the baseline `core.grants` snapshot is taken after `lockDeclarations` (`registry.ts:255-258`), in the preview too. The first publish of a new digest (the stored `core.modules.digest` differs from `m.digest`) diffs `core.grants` against that baseline before commit.
   - If any agent's tools are not a subset of the stored set, the publish refuses with `access_changed: access changed since you reviewed it; review again`. The module shows refused, and opening its dialog shows the new consent. Reconfirming at the same pin goes through `POST /api/modules/:name/update {pin, consent}`. That route now answers `up_to_date` only when both the pin and the stored `consent` are unchanged (`board/modules.ts:139-146`), so a new consent at the same pin is saved and the module republishes.
   - Narrower access passes. Later reloads of the same digest skip the check.
   - With no stored `consent` there is no check. That covers official and local modules, and pin moves through the owner MCP or a typed settings save, which the owner authorizes directly. A pin moved by the owner MCP or a typed settings save drops `consent` unless that save sets it, so a stale consent is never carried to a new pin (it would refuse the publish with no dialog to explain it).
5. **When it runs.** Only when the owner opens the install or update dialog, and at share preview. Never in listings, the module list or any page read.

It returns, per affected agent:
- `before` and `after` tool lists;
- `proposed`: the manifest's own grants, so a proposed tool that an override keeps off can be named;
- `waits`: `{connection, why}` for each optional connection that is not loaded or not connected;
- `refused`: a declaration refusal, shown before install instead of after.

Because the preview is the install code itself, the displayed grants are the post-install grants by construction.
`consentOf(man, access)` renders its lines from `Access`. "can read and change X" appears only when a write is in `after`. A proposed tool that an owner override keeps out reads "asks for X; your saved choice keeps it off".

One port, `modhost.consent(ws, manifest)`, serves:
- the Library: listing tiles keep manifest-only `needs`. Opening the install dialog calls the new route `POST /api/library/consent {marketplace, name, pin}`.
- update: opening the update dialog calls `POST /api/modules/:name/consent {pin}`, which marks the lines added against the current pin. The modules list read is unchanged.
- the share preview: consent as the destination will see it, with the view of the sharer's install.

Share also parses as `third-party` and reports its errors as `not-portable` findings before anything goes public. No new prompt and no held-privilege state: the install or update tap is the consent.

**2a. Shipped prompts this rule narrows.** I scanned every `core/modules/*/manifest.yaml` prompt with the rule above (an effective test is non-empty `tools`/`tools_any` or `fields.key|module|settler`). There is one match:

| Prompt | Today reaches | After | Intended? |
|---|---|---|---|
| `chief-of-staff` `privacy` (`when: {fields: {profile: crew}}`, `prompts/privacy.md`) | Every crew agent of every module | Chief-of-staff's own agents only | **No.** Privacy must reach every agent. **This lane** moves its text (697 chars) into `core/prompts/rules.md` and deletes the manifest entry (`chief-of-staff/manifest.yaml:390-391`) and `prompts/privacy.md`, in the same PR as the load rule. |

Every other shipped prompt has a real selector (for example apps-platform `definitions`, github `product-bugs`, memory, model-tools, platform `improving`, tasks `chat-writing`) and is unchanged. The test asserts this list, so a new selector-less official prompt fails CI.

**3. Data.** No migration:
- Grants the old ceiling deleted (`:895-903`, a deletion that included owner-saved grants) are handled in two ways:
  - Seeded defaults come back at the next load's seeding.
  - Owner-saved grants above the old ceiling stay gone. The owner grants them again in the agent's grants or at the module's next install or update consent. No migration restores them: the loop left no record of them.
- A schedule the loader paused only because of its tier is reseeded to unpaused if the owner never saved it (seed rule). An owner's saved pause stays.

### Files owned
- `core/src/modhost/{module.ts,declarations.ts,consent.ts,access.ts(new),fetch.ts,share.ts,host-api.ts,index.ts,connection.ts}`
- `core/sdk/src/manifest.ts`
- `core/src/runtime/{routing.ts,settings-host.ts,code-ops.ts}`
- `core/src/policy/{offers.ts,index.ts}`
- `core/src/settings/{kinds.ts,index.ts,decide.ts}`
- `core/src/sandbox/{token-gate.ts,index.ts}`
- `core/src/loop/codex-body.ts` (lines 180-185 only)
- `core/src/code/{checks.ts,computers.ts,github-app.ts}`
- `core/src/work/subscribe/deliver.ts` (lines 504-505 only), `core/src/work/subscribe/effects.ts` (lines 289, 298 only)
- `core/src/modhost/{app-account.ts,services.ts,tools.ts,finds.ts,registry.ts}` (`registry.ts`: extract `publishBody` from `publishTx`)
- `core/src/apps/apps.ts` (line 420 only), `core/src/apps/app-previews.ts` (tier through `parents`, `previewSpec`, `deploy`) (the `appNeed` origin and owner settings in services)
- `core/src/board/{modules.ts,contract.ts}`, `core/src/kinds/index.ts` (the `MarketplacePin.consent` field only), `core/src/settings/decide.ts` (drop `consent` on a pin move without one), `core/sdk/package.json`, `core/sdk/manifest.schema.json`, `MODULE_API` in `core/sdk/src/manifest.ts` (first SDK minor bump; see the plan's SDK row)
- `core/web/src/{Library.tsx,ModulePage.tsx}`
- `docs/conventions-core-modules.md`, plus its regenerated copy `core/modules/engineering/skills/engineering-standards/references/conventions-core-modules.md`: run `bun scripts/sync-shared.ts` in the same PR. L5 moves those copies, so whichever lane merges second reruns the sync.
- `docs/USAGE.md:91`, `docs/design/{sharing.md,module-api-3.md,sandboxing.md}`
- `core/prompts/rules.md`, `core/modules/chief-of-staff/manifest.yaml` (prompt entry only), `core/modules/chief-of-staff/prompts/privacy.md` (deleted); plus any test asserting rules or privacy text (`test/flows/context.test.ts`)
- `core/launcher/{kinds.ts,api.ts}` (per-module check cache volume; delete the old volume once)
- Tests listed below.

Read but not edited: `board/pages.ts`, `kinds/index.ts`, `modules/library-hub/kits/*`.

### Tests [R:code.seam-tests]
- `sdk/test/manifest.test.ts`:
  - Identity keys are refused for local and third-party.
  - Formerly product-only keys parse for every tier.
  - Isolation keys are refused for third-party only.
  - Workspace visibility is kept.
  - `checks.cache` and `checks.images` load for every tier.
  - Third-party services may read `owner_name`, but `SERVICE_DOOR_SETTING` is still refused.
- `test/flows/declarations.test.ts`:
  - Replace "the untrusted ceiling holds" with: a third-party agent with `code: write` plus a peer write is seeded like official, and a saved grant survives reload.
  - A third-party routine starts unpaused; `status: paused` stays paused.
  - A third-party routine can run as another module's agent.
  - Displayed equals actual. `effectiveAccess().after` equals `core.grants` after the real publish in three cases:
    - a fresh install whose agent has no row yet, including a peer default_grant and a companion;
    - a team member whose template's grants change;
    - an upgrade where the owner removed `slack.write` and v2 adds a write, so `proposed` shows it and `after` keeps the owner's list.
  - The preview leaves `core.grants`, `core.agents`, `core.connections` and the notices unchanged.
  - A preview started while another transaction holds the declarations lock answers busy within about 2 s.
  - Consent drift, through the Board routes in `test/flows/board-modules.test.ts`:
    - install with consent, restart the host, and `core.modules.source.consent` is still there;
    - preview, then a peer's `default_grants` gains a write for the candidate's agent, then install: the publish refuses with `access_changed` and the grants are unchanged;
    - re-preview and update at the same pin with the new set: not `up_to_date`, and it loads;
    - Undo restores the previous pin and consent;
    - a narrower drift (the peer drops a grant) loads.
  - A preview appends no event (the event head is unchanged) and leaves `signedOutAt` and `unavailableStreak` unchanged, including for a candidate whose connection would report a problem.
  - The modules list read runs no preview.
  - For each tier, each of these shapes loads (none is refused) and lands in `module_prompts.applies` with `fields.module` set, so another module's agent doesn't get it: no `when`, `when: {}`, `{fields: {profile: crew}}`, `{tools: []}`, `{modules: []}`, and `unless`-only.
  - `{modules: [tasks]}` alone, `{fields: {enabled: true}}` and `{fields: {model: x}}` gain `fields.module`.
  - `{tools_any: [x]}`, `{tools: [x]}`, `{fields: {key: k}}`, `{fields: {settler: true}}` and `{modules: [m], tools: [x]}` are unchanged.
  - The privacy text reaches another module's agent through `rules.md`.
  - The shipped modules hold no selector-less prompt once privacy has moved to `rules.md` (pins the list in 2a).
- Consent cases go in `test/flows/declarations.test.ts`, because they need the DB:
  - Review Chaser with Slack loaded shows the write line, and `effective` includes `slack_send_message_draft`.
  - Without Slack, the line waits with "not connected".
  - `review: none` and `gated` produce exempt lines.
- `test/flows/finds.test.ts` (or the existing `tasks.find` flow test), through the `tasks.find` host fn: a third-party module gets others' filings with evidence and a counterparty search.
- `test/flows/apps.test.ts`:
  - A third-party app with `repo` is in `autoDeploying` and deploys `untrusted`.
  - From PR discovery, a third-party parent is listed by `parents`, and its preview's image build and `AppSpec` both carry `untrusted: true`.
- `test/flows/codex-body.test.ts:626-633`: a third-party Engineer gets named repos and a token like official.
- `test/flows/offers.test.ts`: a third-party `to: anyone` offer loads and stays off.
- `test/flows/subscribe.test.ts`:
  - Third-party `closes_labelled` closes by key.
  - `notify` is still refused.
  - Both adoption paths, through the subscriber runtime entry: `:289` attach is refused, and `:298` gives `evidence`, not `owner`, for a third-party module whose `closes_labelled` matches.
- `test/flows/module-api.test.ts`:
  - Third-party compute read and live review setting.
  - Third-party `app.identity` answers through the host fn.
  - Through the `http.fetch` host fn, a third-party connection with `app:` and a non-provider `base` gets no App token: it goes as the owner's sign-in or is refused with `app_required`. The provider origin still gets the token.
- `test/flows/module-api.test.ts` (services): a third-party service's env gets the owner's name.
- `test/flows/bound-cache.test.ts`: through the launcher's runtime entry, using `runArgs` built by `launchInputs`, check runs of modules `a` and `b` with `cache: true` mount `aidenhq-check-cache-a` and `aidenhq-check-cache-b`, never the same volume. Update `test/sandbox/launcher.test.ts:345` to the per-module name.
- `test/flows/settings-authority*.test.ts`: no ceiling refusal on grant save.
- `test/flows/library-hub.test.ts`:
  - Share preview carries consent.
  - Third-party parse errors become findings.

Run each from `core/` with `~/.local/bin/tmo 600 bun test <file>`.

### Acceptance (pass/fail)
1. The shipped Engineer manifest loaded as third-party is seeded all 27 of its tools (`evidence/engineer-replacement.mjs` logic: 27/27).
2. In `portability-probe.mjs`, the third-party chaser keeps `slack_send_message_draft`, and consent matches `effectiveAccess` both with Slack absent and with it present.
3. `grep -rnE "tier\s*[!=]==\s*\"|tier (=|<>|!=) '(official|third-party|local)'" core/src core/launcher core/sdk/src` returns only lines in the table's Keep and Unchanged rows. A new hit fails review until it is classified. TIER has 5 fields, and `tierErrors` reads TIER flags only.
4. Parsing all 59 official manifests as third-party fails only on identity or isolation keys.
5. A recipe installed through the Library files its task at the next due slot without Resume.

### Risks / open questions
- **Gated tools trust the caller.** A gated tool's check may trust its caller's arguments (Ship's repair plan). Opening `gated` makes the install consent line the only gate on a third-party caller. That follows the owner decision, but the reviewer should confirm it is acceptable.
- **github-app.** Verify that no App-setup host fn returns key material to the module. If one does, that path stays under `plannedCredentialedCalls`. App token use is bound to the provider origin (above).
- **`deliver.ts` overlap.** The P1 subscription-lock lane also edits `deliver.ts` (around `:371`). This lane touches only `:504-505`.

### Out of scope
- Engineer selection and Ship/Maintainer/Platform dependencies (L5).
- Version-gated multi-install.
- Package file lists.
- Public offers with caller identity.

### Tasks
1. Delete the ceiling, its settings port and the three TIER fields, then fix the call sites. Update the declarations and settings tests.
2. SDK: shrink the list to `OWNER_IDENTITY_ONLY`, add the TIER-driven isolation checks, drop the visibility downgrade, bump the API minor. Update the manifest tests.
3. Open the runtime checks: routing `gated` and `ownerVoice`, offers, checks, computers, code-ops, github-app, token-gate, codex-body, settings-host. Update the flow tests.
4. Extract `publishBody`, then build `effectiveAccess`: fetch, run `publishBody` under `lock_timeout`, diff, roll back. Add `consentOf(man, access)`, used by the install and update dialog routes and the share preview (plus the third-party parse findings). Update the Library and ModulePage.
5. Close the boundaries: owner-voice adoption (`effects.ts`), the `appNeed` provider origin, the per-module check cache, the content-based prompt translation for every tier (with the privacy move into `rules.md`), and owner settings in services. Each gets its runtime-entry test.
6. Rewrite [R:core.module-powers]: "A local or third-party module has exactly an official module's powers, granted by the owner at install, except owner identity (`OWNER_IDENTITY_ONLY`, owner notices) and third-party isolation (own worker, sandboxed build, kernel-made credentialed calls)." Then fix `USAGE.md:91` and the design docs, and run `bun scripts/sync-shared.ts`.
7. Run the touched test files and the portability and Engineer probes.

---

## Lane L5: Replaceable Engineer, portable role guidance, guide repair, housekeeping

- **Goal**: any agent can be the code-writing teammate (Ship, Maintainer and owner requests reach it); engineering can be disabled; role guidance is generic outside the AidenHQ repo; `build_guide` serves real material. Action-plan items: one Engineer selection, portable role guidance, guide repair, designer-taste default, stray files.
- **Current behaviour** (observed):
  - `ENGINEER = "engineer"` hard-coded: ship `src/intake.ts:16` (used `:207`, fix tasks in `intake.ts` fixTask `agent: ENGINEER`), ship `src/work.ts:51`, maintainer `src/shared.ts:8`, `src/work.ts:36` (`isEngineerTask`: `assignee === "engineer"` or `assignee_module === "engineering" && assignee_template === "engineer"`), `:55` (fix task).
  - Ship manifest `requires: [github, code-review, engineering, board]` (`ship/manifest.yaml:13`); platform `requires: [engineering]` (`platform/manifest.yaml:9`). Maintainer already omits it.
  - Borrowed skills: `engineering.{supply-chain,engineering-standards,write-code}` in agent-builder (`manifest.yaml:18-20`), apps-platform (`:114`), design (`:116-118`, `:146-147`); `apps-tools.ts:36` MATERIAL reads `engineering/skills/write-code/references/apps.md`.
  - Task bodies say "Follow your ship skill / dependabot skill"; the `ship` skill lives in ship, `dependabot` and `publish` in engineering.
  - `engineering-standards` ships the 7 product conventions as references (synced by `scripts/sync-shared.ts:16-18`), so every repo gets AidenHQ rules; `aidenhq-product` skill already exists for the product repo.
  - Runner cwd is `/workspace` (`agent.ts:199-200` removes root AGENTS.md); repos sit below it, so a repo's AGENTS.md is read only if the agent happens to look. Notes only cover repos cloned elsewhere (`bringRepo`, `agent.ts:89-100`).
  - `apps-tools.ts:31-38`: `## A new app` is read from `apps-platform/agents/app-maintainer/AGENTS.md`, which now has no such heading (moved to `skills/new-app/SKILL.md:8`, ending at `:38`). Inferred: the guide serves an empty section. `build-guide.md:4,26,34` assumes Claude ("owner's own Claude", "claude.ai", Playwright).
  - `design/agents/ui-designer/AGENTS.md:16-20` and `apps-platform/skills/design-system/SKILL.md:16` state "the owner's taste: Stripe/Linear" as fact.
  - Repo root has `decide2.bak`, `review.md` (stray).

- **Design**
  1. **One selection.** A string setting `code_agent` (title "Agent that takes code work", default `"engineer"`, writers `[owner]`) declared as a core setting (see Round-1 fixes: delegation key). Core names no module; it stores an agent key. Ship and Maintainer read it per pass via `settings.read` (as `ship/src/settings.ts:211`) and use it in place of `ENGINEER`; delete both `ENGINEER` constants. Recognition is: assignee is the selected agent or a member of its template (open fixes are found by their `maintainer-fix:` marker first). A selection naming no agent fails loudly at filing (existing create_task error), not silently. Drop `engineering` from ship `requires`; keep it in platform only if its checks truly need it (they do not name it: drop it).
  2. **Task bodies self-contained.** Replace "Follow your ship skill"/"dependabot skill" with the load-bearing steps inline in the task body (check out the PR branch, `aidenhq publish`, never open a new PR), so any selected code agent can do the task without a skill grant. Move the `dependabot` skill into the `ship` module. Decided; not an open question.
  3. **Skill extraction.** Move `engineering-standards`, `write-code`, `supply-chain` (generic role text, below) and `write-code/references/apps.md` out of `engineering`: the three generic skills to `tasks/skills/`, `apps.md` to `apps-platform/skills/new-app/references/`. Borrowers reference `tasks.*` / `apps-platform.*`. `engineering` keeps `aidenhq-product`, `fleet-change`, `dependabot`(to ship, see 2), `publish`, `build-app`. Engineering can then be disabled with no dangling skill refs.
  4. **Portable guidance.** `engineering-standards` SKILL becomes ~15 generic lines (follow the repo's own CLAUDE.md/AGENTS.md and conventions; tests beside behaviour; small diffs; no secrets). The 7 `conventions-*` references move to `engineering/skills/aidenhq-product/references/` (sync target in `sync-shared.ts:16-18` updated; the "rule-ids check skips them" note follows). Engineer `AGENTS.md` loads `aidenhq-product` only when the task repo is the product (already its text). Repo instructions: after `bringRepo`, for each repo with `AGENTS.md`/`CLAUDE.md` at its root, add a kernel note "`<repo>` at `<path>` has its own instructions: read `<path>/AGENTS.md` first; nested AGENTS.md apply to their folders." Deterministic, one way, harness-independent; cwd stays `/workspace`.
  5. **build_guide**: set `file: "apps-platform/skills/new-app/SKILL.md"`, `title` to match, heading `A new app`; apps.md path updated. `build-guide.md`: "the owner's own coding agent", no claude.ai/Playwright-only wording ("a browser tool").
  6. **Designer taste**: reword both files to "Default look (change it when the owner states another preference): Stripe polish..."; the owner-preference memory wins.
  7. `git rm decide2.bak review.md`.
  No migration needed for the setting (new default equals today's behaviour).

- **Files owned**: `core/modules/ship/{manifest.yaml,src/intake.ts,src/work.ts,src/settings.ts}`, `core/modules/maintainer/{manifest.yaml,src/shared.ts,src/work.ts}` + their tests, `core/modules/platform/manifest.yaml`, `core/modules/engineering/**` (skill moves, `manifest.yaml`, `agents/engineer/AGENTS.md`), `core/modules/{agent-builder,apps-platform,design}/**` (skill refs, `skills/design-system/SKILL.md`, `prompts/build-guide.md`, `new-app/references/apps.md`), `core/modules/tasks/{manifest.yaml,skills/**}` (**needs adding to the lane; not in the brief**), `core/src/board/apps-tools.ts`, `core/src/settings/core-settings.ts`, `core/src/loop/tools/fleet.ts`, `core/src/runtime/settings-host.ts` (the `code_agent` allowlist hunk only), `core/image/runner/agent.ts`, `scripts/sync-shared.ts`, `decide2.bak`, `review.md`.
- **Read, not edited**: `core/src/modhost/{finds,declarations}.ts` (L4: confirm `read_by` accepts cross-module reads of a `tasks` setting and that skill refs to a disabled module fail at load), `fleet-steward`, `intake`, `tasks/skills/delegate-work` prose naming "engineer" (flag to owners of those lanes: replace with "the agent that writes code").

- **Tests** (from `core/`, `~/.local/bin/tmo 600 bun test <file>`):
  - `modules/ship/test/*` intake/work: fix and dependabot tasks go to the configured key; default `engineer`.
  - `modules/maintainer/test/*`: `fixInFlight` recognises an open task assigned to a custom key and ignores one assigned to `engineer` when another is selected.
  - new `test/board/apps-tools.test.ts`: every `MATERIAL` entry resolves to non-empty text (`heading` section found).
  - `image/runner` test: note lists repo AGENTS.md/CLAUDE.md paths only when present.
  - manifest-load test (existing `test/flows/declarations` style, no DB): bundle loads with `engineering` removed (no dangling `engineering.*` refs). Run `node scripts/sync-shared.ts` and the lint checks.
- **Acceptance**:
  1. Setting `code_agent` to another agent with engineering disabled: Ship fix/dependabot tasks and Maintainer fix tasks are filed to it and recognised as in flight.
  2. No file under `core/modules` outside `engineering` references `engineering.*` skills or `requires` it; the bundle loads without it.
  3. `build_guide` app and teammate material: every section non-empty (test).
  4. `engineering-standards` contains no AidenHQ-specific rule; the product conventions load only through `aidenhq-product`; a repo task's kernel note names that repo's AGENTS.md.
  5. `decide2.bak`, `review.md` gone; designer text says "default".
  6. A calendar-agent design produced under the new guidance has no `web_view`/`app_view` and no `engineering.*`/`tasks` builder skills.
  7. After changing `code_agent`, a new Ship task goes to the new agent and an old open task is untouched.
- **Risks / open questions**:
  1. Task bodies reference skills the selected third-party agent may not have; inline vs grant. Recommend inline essentials plus moving `dependabot` into ship.
  2. Home of the setting and generic skills (`tasks`): needs L4 confirmation that skill refs to a missing module fail loudly at load, and the lane list widened to `tasks`.
  3. Other handbooks still say "the Engineer"; out of my files.
- **Addendum (owner-approved)**:
  - *Minimal grants for new agents.* `agent-definition/SKILL.md:~54-56` says every agent gets `apps: [web_view, app_view]`; `:63-64` and `agent-builder/manifest.yaml:18-20` name `engineering.*` skills. Rewrite: grant only what the outcome needs (viewers only for an agent that owns or maintains an app or must look at pages; builder skills only for an agent that writes code, as `tasks.*` per item 3). `agent-build-flow/SKILL.md:~60` still names `module.yaml`; correct it to `manifest.yaml` and drop the hard-coded `assignee: { agent: engineer }` for "the code agent (the `code_agent` setting)". Also grep `agent-builder/templates/**` for baked-in `web_view`/`app_view` (none found in `agent-builder` or `kits.ts` by grep of those names; re-check when implementing and flag `core/src/modhost/kits.ts` as an L4 cross-lane touch only if a default grant appears there).
  - *Selection change.* New filings go to the newly selected agent at once (setting read per pass). Open tasks of the old agent stay with it until reassigned through L1's transfer path; no code here reassigns. Project knowledge lives in repo AGENTS.md and project facts (item 4 note); the old agent's private notes do not move.
- **Round-1 fixes**:
  - *Delegation key* (round 3, replaces the tasks worker): `code_agent` becomes a CORE setting in `core/src/settings/core-settings.ts` (key `code_agent`, title "Agent that takes code work", string agent-key pattern, default `"engineer"` as data, writer owner; no module name in kernel code, [R:core.module-powers]). Agents see it in `fleet_catalog` (`core/src/loop/tools/fleet.ts:184-186`, `tool-rows/core.ts:320`): add one row `code agent: <key>` to the catalog output (e.g. a `settings` entry in the catalog, or a leading line). `delegate-work/SKILL.md:23-25` says "Code goes to the code agent the fleet catalog names". Ship and Maintainer read it with `settings.read`: module reads of core settings are an allowlist (`runtime/settings-host.ts:12-14,75`: `TIME_CORE`, `OWNER_CORE`), so add `code_agent` to that list for first-party and third-party alike (Ship/Maintainer are first-party; third parties also file work). Feasible per source. Drop the tasks worker, `tasks` setting declaration and `read_by`. L5 owns these three hunks (`settings-host.ts`, `core-settings.ts`, `loop/tools/fleet.ts`), not L4. Test: the Chief's `fleet_catalog` output names the code agent after the setting changes; a module `settings.read(["code_agent"])` succeeds.
  - *Maintainer `issue:` fallback* (`maintainer/src/work.ts:35-42,237,323`): its own filings already match on the `maintainer-fix:` key with no assignee test (`:41`), and `mod_maintainer` has no fix rows (`0006_no_fix_tasks.sql`), so no migration. Replace `isEngineerTask` (used only for the `issue:` marker) with: assignee is the selected agent, or a member copied from the selected agent's template. No former-agent clause; instead, Maintainer reads `code_agent` every pass and stores the last value it saw in its own module state (none stored yet: the previous selection is taken as the historical default `engineer`, so a change made before the first upgraded pass still stamps); when the value differs it stamps each open `issue:` task held by the previous agent or its template members with the `maintainer-fix:<ref>` marker it already recognises (re-stamping is a no-op), stamping runs before any duplicate-fix check, and the new value is persisted only after stamping succeeds; then it evaluates `fixInFlight` in the same pass, closing the duplicate-fix window; those fixes stay in flight with no assignee test. Add test: with no stored value and `code_agent` still `engineer`, nothing is stamped; with the setting changed before the first upgraded pass, `engineer`'s open `issue:` fixes are stamped; change the setting, run one pass: a former member's `issue:`-only fix stays in flight and an unrelated triage task beside it does not. Tests: unrelated triage by another agent on the issue is not in flight; selected agent and a template member are; no second fix is filed.
  - *Conventions copies.* L2 and L4 edit `docs/conventions-*.md`, whose copies `sync-shared.ts` writes. L5 merges after them: rebase on main, update the sync target to `aidenhq-product/references/` (my move), rerun `node scripts/sync-shared.ts`, and commit the regenerated copies; the drift lint must pass.
- **Out of scope**: allowing multiple concurrent code agents, per-repo agent choice, nested-AGENTS.md loading by harness, changing runner cwd.

### Tasks
1. Add `code_agent` as the core setting in `core/src/settings/core-settings.ts` (allowlist hunk in `runtime/settings-host.ts`, catalog row in `loop/tools/fleet.ts`); read it in ship and maintainer; delete `ENGINEER`; update recognition and tests.
2. Drop `requires: engineering` (ship, platform); make task bodies self-contained; move `dependabot` skill to ship.
3. Move the three generic skills to `tasks` and `apps.md` to apps-platform; fix every `engineering.*` ref.
4. Rewrite `engineering-standards` generic; move the 7 conventions under `aidenhq-product/references`; update `sync-shared.ts`; run sync.
5. Add the repo-instructions note in `agent.ts` + test.
6. Fix `MATERIAL`, add the resolve test, reword `build-guide.md`.
7. Designer default wording; delete stray files; run lint and affected tests.


---

## Lane L6: Scheduling, capacity and Steward stall detection

- **Goal**: a missed period files the right work once, small hosts get a right-sized capacity, and a stranded incident repair is noticed and moved on. Action-plan P0 "capacity floor 1"; P1 "missed-period catch-up", "stalled-Steward detection". The "recovered needs observed success" sub-item is already done on main (below): no work.

### Current behaviour
- Catch-up (observed): `schedules()` loops every slot `<= now` and files one task per slot (`work/scheduler.ts:395-412`). `fileRun` renders the body at `w.now()` (`:50`), so `{{date}}` is the filing day for every slot (`routine-body.ts:24-43`). The input key is per slot, so each is distinct. `concurrency` only drops slots while a run is active (`:388`); the default is `always_enqueue`. Module ticks already do "latest slot only" (`:466-478`), the precedent. Held slots (paused, agent off, connection missing) are dropped, correctly (`:384-385`, `:413-415`).
- 15 shipped routines use `{{date}}`, e.g. standup-draft (`modules/standup-draft/manifest.yaml:37`: "Today is {{date}}") and meeting-prep (every 2 hours, "meetings in the next 2 hours").
- Capacity (observed): `computersMaxOf` = `max(4, min(64, floor(GiB/1.5), vCPU))` (`runtime/index.ts:1214-1217`); a set integer wins. `max_parallel` is capped 1..10 in four places: `sdk/src/manifest.ts:740`, `settings/kinds.ts:203`, `work/teams.ts:30`, `core/web/src/AgentSettings.tsx` (Board cap), DB CHECK `migrations/0001_baseline.sql:3145`.
- Stalled repair (observed): `raiseIncident` assigns to an enabled agent via `responsible()` and a recurrence only adds a notice (`work/incidents.ts:64-100`). Nothing re-checks that the assignee ever ran. `fleet-detector.ts` lists stuck runs for the Steward, which is the thing that may be broken. The scheduler pass already has `kernelHeartbeat`/`gapMs` (`work/heartbeat.ts`) to exclude host sleep.
- Recovery (observed, already correct): a bare `module.health ok` only clears the health row; closing needs `evidence` (`runtime/incidents.ts:8-14, 40-49`).

### Design
**1. Catch-up policy.** One optional routine field `catch_up: "latest" | "each" | "none"`, default `latest`.
- `latest`: of the slots due this pass, only the newest files; earlier ones emit `schedule.skipped` (`why: "a later slot covers it"`, code `other`, no telemetry contract change). Digests, standup, syncs-by-cursor are this.
- `each`: today's behaviour, for period-specific work such as accounting.
- `none`: a slot files only if filed within `LATE_MS` (5 min) of its time; otherwise skipped. For reminders and meeting prep.
- Reuse: `concurrency` stays as is (it is about overlap, a different question). The field rides the template like `concurrency`: add to `Routine` in `sdk/src/manifest.ts:~816`, `Template` in `modhost/declarations.ts:318,487` and `scheduler.ts:40`. The loop decides with one lookahead: `nextSlot(...) <= now` means this slot is superseded.
- Rendering: `fileRun` renders with the slot. `{{date}}` becomes the slot's date in the routine's zone (`dayIn(zone, slot)`); `{{timestamp}}` stays the actual time (so "now" is honest); new `{{slot}}` is the slot's ISO time. Add `slot` and `filed_at` to the task input body. `runNow`, standing tasks and one-off runs keep `w.now()` (no slot). Update the placeholder comment and routine docs/authoring skill text that name `{{date}}`.
- Standup-draft and others keep working unedited: with `latest`, Monday's late slot renders Monday's date once. No manifest edits needed; mark `each` only where the owner has accounting-style routines (none found in shipped modules; verify with `grep -L` while implementing).

**2. Capacity.** `computersMaxOf` auto = `max(1, min(64, floor((GiB - 1) / 1.5), vCPU))`. One GiB is the kernel/Postgres headroom, one simple rule, vCPU term unchanged. Results for the review's hosts: 2/4 -> 2, 4/8 -> 4, 8/16 -> 8, 16/16 -> 10; 1/2 -> 1. A set integer still wins. Update the setting doc (`settings/core-settings.ts:~158`) and the comment at `code/computers.ts:49`.
`max_parallel` ceiling: remove the upper bound (keep `>= 1`) in the five places (the Board's `web/src/AgentSettings.tsx:73-79` also disables Save above 10 and says "1 to 10": drop `num > 10`, `max={10}`, the hint and the alert text). Admission is already bounded by `computers_max` and the install spend limits, so a second cap of 10 only blocks capable hosts. Migration `202612220400_max_parallel_unbounded.sql`: `alter table core.agents drop constraint agents_max_parallel_check, add constraint agents_max_parallel_check check (max_parallel >= 1)`. Keep `computers_max` max 64 (a host-sized sanity bound, not in the review's list).

**3. Stalled incident repairs.** New `stalledIncidents(w, now)` in `work/incidents.ts`, called from the scheduler pass as a minutely-spaced step (reuse `minutely`; no new service or loop).
- Candidate: open incident task (has `incident-task:<id>` effect, `OPEN_TASK`), assigned to an agent, and not legitimately waiting on something of its own. Use the outgoing-wait predicates of `work/unarmed-sql.ts:35-42` (running attempt, armed pending, `core.wakes`, open `fact_waits` of the assignee, reachable `task_blockers` it waits on, reachable open children), not `blocksAgentWork`, which means other tasks wait ON this one (`blocking.ts:3-8`) and would exempt a repair exactly when it blocks work. A queued-but-never-started pending (owed, not live) is not a wait: that is the stall.
- Progress time = max(task created, newest attempt start/end, newest non-notice comment). Stalled when `now - progress - gapMs(suspends) > STALL_MS` (60 min; also stalls on a queued job, exhausted budget or failing provider, since all show as no progress).
- Escalation state is derived from claim effects, no column: each stage claims `incident-stall:<task>:<assignee agent id>:wake` / `:move`. Stage 1 (assignee stalled): system notice plus wake (`comment(..., wake: true)` or `retry` when parked; confirm in `tasks.ts:883,1299`). Stage 2 (another `STALL_MS` after the stage-1 claim, still no progress): `assign` to the next `responsible()` candidate that has no `incident-stall:<task>:*` claim yet (settler, then chief of staff, then the owner), with a note. The new assignee starts at stage 1 with fresh claims, so Steward -> Chief -> owner advances monotonically and a stalled Chief is moved on too. At the owner the chain stops, and the repair is made visible in Needs You with the simplest existing kind: after `assign` to the owner, append label `needs-response` (as `loop/no-computers.ts:27` does), which `board/reads/needs.ts:43` lists as an `open` need; assignment alone does not qualify. Progress time also counts the newest stall claim, so each deadline restarts from the last escalation.
- Elapsed time excludes `gapMs` over both host suspensions and boot gaps (`kernelHeartbeat().suspends` and `.bootGaps`), so a kernel restart mid-escalation does not fire a stage early.
- If the kernel is down, nothing here runs; the host checks own that (out of scope).

### Files
- **Owned**: `core/src/work/scheduler.ts`, `work/routine-body.ts`, `work/incidents.ts`, `runtime/index.ts` (`computersMaxOf` only), `core/sdk/package.json`, `core/sdk/manifest.schema.json`, `core/sdk/src/manifest.ts` (`MODULE_API`, routine `catch_up` ~816 and agent `max_parallel` 740 only), `core/src/modhost/declarations.ts` (template field, lines 318/487; not in the exclusive list, flag), `settings/kinds.ts:203`, `work/teams.ts:30`, `core/web/src/AgentSettings.tsx` (Board cap), `settings/core-settings.ts` (doc), `code/computers.ts` (comment), new migration, `docs/` routine reference if it lists placeholders.
- **Read only**: `work/subscribe/routines.ts` (standing tasks keep `now`), `runtime/incidents.ts`, `work/heartbeat.ts`, `work/tasks.ts` (`comment`, `assign`, `retry`: lane L1 edits it; this lane only calls them), `subscribe/deliver.ts` (L3).

- **SDK version** ([R:design.module-api]): both changes are additive within the major (new optional `catch_up`; a looser `max_parallel` bound), so bump the SDK minor in `core/sdk/package.json` and `MODULE_API` in `core/sdk/src/manifest.ts` (regenerate `manifest.schema.json`), letting modules declare the minimum release. Per the plan's SDK row, bumps go in merge order L4 → L6 → L8, one minor each: rebase onto the merge head, take the next minor after L4's, and typecheck there.

### Tests
- `core/test/routine-body.test.ts` (new, no DB): `{{date}}` at a slot across a DST day and a zone, `{{timestamp}}`/`{{slot}}`.
- `core/test/flows/computers-max.test.ts` (update): 2/4 -> 2, 1/2 -> 1, 4/8 -> 4, 8/16 -> 8, set value unchanged. `~/.local/bin/tmo 600 bun test test/flows/computers-max.test.ts`.
- `core/test/flows/schedule-catchup.test.ts` (new, flow; in CI): three missed daily slots with `latest` files one task dated at the last slot; `each` files three dated per slot; `none` files nothing when late; held routine still drops all; `skip_if_active` still wins.
- `core/test/flows/incidents.test.ts` (extend): stage 1 at the deadline, once on replay; stage 2 reassigns to chief-of-staff then owner; a suspend gap, a wake or a running attempt suppresses; resolve closes it.
- A max_parallel 12 save passes through the Board API (settings save) and the DB; run `npx tsc -p tsconfig.build.json --noEmit` in web.
- Incidents: two stalled assignees in a row (Steward then Chief) end at the owner with one claim set each; a kernel restart (boot gap) mid-escalation does not advance a stage early; an incident waiting on a fact wait or open child is never escalated while another task that it blocks is; a stalled incident that blocks other tasks is escalated; the owner-assigned repair appears in `needs()`.

### Acceptance
- Three missed days of a default routine produce one task with the latest slot's date; `each` produces three.
- `computersMaxOf(undefined, 4 GiB, 2) === 2` and `(.., 2 GiB, 1) === 1`; a manual setting is unchanged.
- `max_parallel: 12` is accepted end to end (manifest, settings, Board Save, DB).
- An assigned incident with no progress for 60 minutes (excluding host sleep) is woken once, then reassigned once, then stops generating events.

### Risks / open questions
- Default `latest` changes behaviour for any local module that relied on one task per missed slot; shipped ones do not. Acceptable per the breaking-change rule; release note.
- Whether system comments wake the assignee (`comment` `wake` flag) must be confirmed in code before stage 1 is written.
- `STALL_MS` 60 min vs the hourly fleet-check: chosen so one healthy Steward cycle always lands first.

### Out of scope
Per-line schedule identity and zones, reconnect owed runs, a measured memory model for capacity, resolving the Steward handbook's second account of incidents, kernel-down detection.

### Tasks
1. Add `catch_up` to SDK `Routine`, `declarations.ts` and scheduler `Template`; thread the slot into `fileRun`/`renderRoutineBody` and add `{{slot}}`.
2. Implement the lookahead policy in the slot loop; skipped slots emit `schedule.skipped`.
3. Write `routine-body` and catch-up tests.
4. Change `computersMaxOf`, its docs and tests.
5. Add the migration and drop the `max_parallel` ceiling in manifest, kinds, teams.
6. Implement `stalledIncidents` and the scheduler step; extend `incidents.test.ts`.
7. Update routine docs and the authoring guidance for `{{date}}`/`{{slot}}`/`catch_up`.

---

## Lane L7: Updater, pre-upgrade dump generations and Sigstore-signed release metadata

- **Goal**: (a) keep the last 3 pre-upgrade dumps instead of 1; (b) the updater refuses any channel or release manifest that lacks a valid Sigstore keyless signature from the distro's release workflow. Covers action-plan P1 "recovery generations" and "signed release metadata" (no scheduled/off-host backups).
- **Current behaviour**
  - Observed: `publish()` writes `current` then `sweep()` deletes every generation but the current one (`core/src/updater/dumps.ts` publish/sweep). `host.dump` sweeps first, then `newGeneration` (`host.ts:957-961`). `restore-dump` reads `generationIn(paths.dumps)` only (`verbs.ts:82`); `restoreRoles` the same (`host.ts:1015`). The owner's `backup` dir (`dumps/backup`) uses the same functions with `x.into`.
  - Observed: trust root is TLS to raw.githubusercontent.com `main/core/{stable.json,releases/<name>.json}` (`manifest.ts:11-12,219-221`). `fetchPublished` (`manifest.ts:100-113`) and `readChannel` (`:83`) parse bytes with no signature. Manifest pins updater sha256 and image digests, so signing the manifest covers everything downstream. `--build <sha>` dev manifests are made locally (`dev-build.ts`) under the root CLI's owner authority and never fetched from the distro (only `fetchPublished` for base/containment checks, `dev-build.ts:160`).
  - Observed: the distro cuts in `release-core.yml` (cut job commits `core/releases/<name>.json` to main with the releases App); `promote.ts` rewrites `core/stable.json` (graduate-core). Updater is compiled `bun build --compile` (`release-core.yml` updater job).

### Design A: dump generations
- **Order is recorded, not inferred.** `current` stays a single line naming the newest generation (older updaters read it with `readFileSync().trim()` + `GEN.test`, which restore-by-reinstall of an older release depends on). A new file `generations` beside it lists the retained names, one per line, newest first, written atomically (`writeWhole`) BEFORE `current`. `publish` writes `[new, ...previous retained]` truncated to `keep`; `sweep` deletes exactly the `gen-*` folders not in the list (cut-short or evicted); `--list`/`--generation` read it; before every sweep or list the list is reconciled from the committed `current` pointer: entries ahead of `current` are unpublished (a crash between the two writes) and are discarded, their folders eligible for cleanup; `current` is always first and everything older keeps its order; names whose folders are gone are dropped (an older updater may also have published a generation the list does not name, or swept listed ones), so a new publish never sweeps the current folder; a missing file reads as `[current]`. Folder names, mtimes and the clock are never compared. Only new sweep and `--list` read `generations`; an older updater ignores it.
- `dumps.ts`: `KEEP = 3`. `sweep(dir, keep = 1)` keeps the first `keep` names of the pointer list and deletes every other `gen-*` folder. `host.dump` passes `keep = 3` for `paths.dumps` and leaves `backup` at 1 (the owner's backup is unchanged). Sweep before writing prunes to `keep-1` so the peak is `keep` gens.
- Retention is a parameter of publication, not a default: `publish(dir, g, keep)` calls `sweep(dir, keep)`; `host.dump` passes `x.into ? 1 : KEEP` to both its pre-write sweep and `publish` (`host.ts:960,997`), and `adopt()` (`dumps.ts`) takes `keep` too (restore adopts with `KEEP`). `sweep`'s default is removed so no caller can fall back to 1 by omission; test: publish with keep 3 leaves 3.
- Space guard lives in the existing preflight (`run.ts:357-369` calls `decide.preflight` with `host.disk()`/`host.dbBytes()` while the old release still serves; `host.dump` runs after writers stop, so no check there). New Host method `pruneDumps(keep)` (`dumps.ts` sweep, never touches current). One helper `ensureDumpRoom()` in `run.ts` does this (prune to `KEEP-1`, `preflight`, on space failure prune to current and re-run once) and is called at both sites that set dumpDue: the initial preflight (`run.ts:357-361`) and the post-pull check after a module migration makes the dump due (`run.ts:367-369`). In the step when a dump is due: `pruneDumps(KEEP-1)` first, then the existing `preflight(...)`; if it fails on space, `pruneDumps(1)` (current only) and re-run it once; still failing = the existing preflight refusal. No new size heuristic.
- `restore-dump [--generation <name>] [--list]`: default stays `current`; `--list` prints name, release, time. `generationIn(dir, name?)` takes an optional name validated by `GEN`. The verb resolves the generation once and passes it down: `restoreDump({roles, generation})` and `restoreRoles({generation})` take the name and call `generationIn(dir, name)` themselves (`host.ts:1015,1036`), so check, roles file, pg_restore and the recorded release all come from the same generation (a failed pointer/name mismatch throws). The chosen generation's record decides `restart` text (already derived from `rec.from`). Automatic rollback always uses `current` (unchanged). No new state, no migration (existing single `gen-*` folders are generation 1).
- `docs/operations/restore.md`: replace "the previous one is deleted" (line 23-24) with the keep-3 rule, the disk guard, and the `--generation` usage. State plainly that no scheduled or off-host backup exists; `backup` stays manual.

### Design B: Sigstore keyless
- **Library**: `sigstore` (npm, sigstore-js, the Sigstore project's own client; pure JS, no extra host binary) over shelling to cosign (a second pinned binary to ship, hash and update on the host; [R:design.simplest]). Pin an exact version at least 7 days old per [R:safety.supply-chain]. Trust material: do not use the TUF fetch at run time. Embed a Sigstore `trusted_root.json` snapshot in the repo (`core/src/updater/sigstore-trusted-root.json`) and load it through `@sigstore/verify` `toTrustMaterial` (the `sigstore` package depends on it). Fulcio/Rekor roots rotate rarely and every release ships a fresh updater; refreshing the file is a release-time chore (note in ADR). Verify offline: Rekor inclusion proof/SET from the bundle, Fulcio chain, cert validity at the Rekor time. Implementer MUST first prove in a test that `bun build --compile` includes and runs it.
- **New** `core/src/updater/signed.ts`: `verifySigned(bundleBytes, what): Uint8Array` (returns the verified payload bytes): identity SAN regex `^https://github\.com/Aiden-HQ/aidenhq-distro/\.github/workflows/sign-core\.yml@refs/(heads/main|tags/core-[0-9.]+)$`, issuer `https://token.actions.githubusercontent.com`, tlog entry required. Throws `Refused`. Identity constants sit beside `DISTRO` ("frozen into every install").
- The signed payload travels inside the bundle: a DSSE envelope (in-toto statement, predicate type `https://aidenhq.ai/release-manifest/v1`, subject = file name + sha256, payload = the exact manifest/channel bytes), made with `cosign attest-blob --predicate <file> --type custom` or the sigstore-js `attest` equivalent, whichever the spike proves works for both signer and Bun verifier. The updater fetches ONLY the bundle, verifies it, checks the subject name matches the file asked for, and parses the manifest from the verified payload. The plain `stable.json` and `releases/<name>.json` stay for humans, old updaters and the distro's own scripts. `ReleaseSource.channel()`/`manifest(name)` now return the bundle bytes (GitHub: `${MAIN}/stable.json.sigstore.json`, `${MAIN}/releases/<name>.json.sigstore.json`) instead of the plain file. `readChannel` and `fetchPublished` verify before parsing. `installedUpdater()`'s private `from()` (`dev-build.ts:80-101`, raw `source.manifest` + parse) is routed through `fetchPublished` too (a failed verification there is `null`, as a parse failure is today), so no code path reads distro manifest bytes unverified. One fetch per file, so there is no pairing and no retry rule (a mutable `stable.json` cannot be bracketed against a differently cached bundle). Missing bundle, bad signature or wrong identity: `Refused` ("<file> is not signed by the AidenHQ release workflow"), never installed, told once; no unsigned fallback, no override flag. A network error stays the network's (retried), as today.
- Freshness: signatures prove origin, not recency. Version comparison prevents a downgrade, but an attacker serving an old signed channel can hide a newer release (freeze). Accepted: the attacker needs to control the path to GitHub, and the existing overdue/health telemetry already shows a host that stops advancing. Record this in the ADR; no timestamp/expiry added.
- **Dev builds**: unchanged (owner authority at the root CLI, locally built manifest). Base-release containment reads go through `fetchPublished`, so they verify too; a base that predates signing is covered by the backfill below.
- **Migration** (old updaters ignore bundles): distro lands signing first, then product ships the verifying updater in release R. Hosts on the old updater take R through the normal update, and the new updater first reads a channel whose promotion of R is already signed. Bundles are also backfilled for every release the channel lists (newest + stops) and every retained `core/releases/*.json`, so restore-by-reinstall of an older release (restore.md step 1) still verifies. `core/install.sh` (POSIX sh) cannot verify; the first install keeps TLS+pins trust, then the installed updater verifies everything after. Documented residual.

### Cross-repo landing order
1. **Distro PR 1** (lands first, harmless to old updaters): reusable `.github/workflows/sign-core.yml` (`id-token: write`, `contents: read`, cosign keyless `attest-blob` writing the DSSE bundle `<file>.sigstore.json`, payload = the file), called from `release-core.yml` cut (sign the manifest, commit bundle in the same commit) and from `promote.ts`/graduate-core (sign `stable.json`, commit with it); a `workflow_dispatch` backfill job; `.github/core` tests; CLAUDE.md/README note. Run backfill once.
2. **Product PR** (this lane): updater changes, trusted root, ADR, restore.md. CI cannot reach Sigstore: tests use a committed real bundle fixture plus a test trusted root.
3. Cut release R from product main; graduation upgrades from the previous release (old updater to R) and then proves R's updater reads the signed channel.

**Files owned**: `core/src/updater/{dumps.ts,host.ts (pruneDumps/restoreDump/restoreRoles),run.ts (preflight step, Host interface),dev-build.ts (installedUpdater only),verbs.ts (restore-dump),manifest.ts,signed.ts,sigstore-trusted-root.json,wire.ts (source wiring only)}`, `core/test/updater/{dump*.test.ts,manifest.test.ts,signed.test.ts,fixtures/sigstore/*}`, `core/package.json`+lockfile (one dep), `docs/operations/restore.md`, new `docs/adr/00NN-signed-release-metadata.md`. Distro: `.github/workflows/{sign-core,release-core,graduate-core}.yml`, `.github/core/promote.ts`, `.github/core/*.test.ts`. **Read only**: `decide.ts`, `docs/design/core-releases.md` (update its trust-root paragraph if it states "main is the trust root"; flag, outside the exclusive list). **Flag**: `core/package.json` is shared; coordinate with other lanes adding deps.

**Tests** (`~/.local/bin/tmo 600 bun test <file>` from core/): `dump.test.ts` (3 generations kept, 4th evicts oldest, cut-short gen swept, an old-format reader (`readFileSync(current).trim()` + `GEN.test`) accepts a pointer the new code wrote, an old-format publish followed by a new publish keeps current, a crash injected between the `generations` and `current` writes then prune-to-one then default `restore-dump` restores the committed current, two publications with equal and with decreasing clocks keep the right 3 in publication order, current never evicted, backup dir keeps 1, disk guard evicts then throws), `dump-restore.test.ts` (two distinguishable generations with different DB contents, roles and recorded release: `--generation <older>` restores that DB, roles and release record, not current's; bad name refused; rollback uses current), `dump.test.ts` also: preflight prunes to 2 before a due dump, retries after pruning to current on a space failure, never prunes when no dump is due; `dev-build.test`/`dev-deploy.test.ts`: `installedUpdater` ignores an unsigned manifest; `dev-deploy.test.ts`: installedUpdater reads through the bundle, `signed.test.ts` (valid DSSE bundle returns its payload; tampered bytes, wrong SAN, wrong issuer, missing tlog entry each `Refused`), `manifest.test.ts` (missing bundle refused for channel and manifest; network error still retried; payload parsed only from the verified bundle, a plain file served beside it is ignored; subject name mismatch refused), a compile smoke (`bun build --compile` then run the verify on the fixture).

**Acceptance**: (1) after 4 migrating updates `dumps/` holds 3 `gen-*` and `restore-dump --generation <older>` restores it; (2) a due dump whose room is short in preflight evicts only non-current generations, else the preflight refusal, all before writers stop; (3) an unsigned, tampered or wrongly-identified channel or manifest is refused and nothing installs; (4) compiled updater verifies the fixture bundle offline; (5) `--build <sha>` works unchanged.

**Risks**: sigstore-js under Bun compile is unproven (gate task 1); embedded trusted-root staleness (a rotated Fulcio CA would refuse all releases until a new updater ships: mitigate by refreshing at each cut, and the self-update path is itself verified by the old root); reusable-workflow SAN uses the callee's ref, confirm with a real signed test run before the backfill.

**Out of scope**: scheduled/off-host backups, signing images or updater binaries separately (manifest pins them), installer verification, SLSA attestations, release-asset signatures.

## Tasks
1. Spike: add `sigstore`, verify a real bundle offline from an embedded trusted root inside `bun build --compile`; commit fixture.
2. `signed.ts` + `ReleaseSource` bundle methods + `readChannel`/`fetchPublished` verification + tests.
3. `dumps.ts` keep-N through `publish`/`sweep`/`adopt`, `ensureDumpRoom` at both dump-due sites, tests.
4. `restore-dump --generation/--list`, `generationIn(dir, name)`, tests.
5. ADR, restore.md, core-releases.md flag.
6. Distro PR 1 (before step 2 merges), backfill run, then product PR merge and cut R.

---

## Lane L8: Feed demand declared by consumers, and MCP recovery audit

- **Goal.** A module the source has never heard of can ask for a feed (GitHub PR events, Telegram/WhatsApp messages) and get it, with no edit to the source module. Keep only the MCP recovery item that has a citable failure. Covers action-plan P1 "Let new consumers request authorized feeds and recover MCP connections and accounts without replaying uncertain writes".

### Current behaviour
- Observed: `requiredBy` is a list of consumer module names. `required()` (core/src/sources/decide.ts:57-58) is true only if bulk ingest is on, an app declares the source, or a *named* module is loaded. It is applied to scopes at pass.ts:844 and to tables at pass.ts:236-241.
- Observed: GitHub's feed scopes carry `FEED_REQUIRED_BY = [code-review, ship, maintainer, approval-carry, chief-of-staff]` (modules/github/src/source.ts:19-22, 54). Telegram and WhatsApp tables say `requiredBy: ["intake"]` / `["apps-platform"]` (telegram/src/source.ts:8-11, whatsapp/src/source.ts:8-11). A new module that subscribes gets silence while bulk ingest is off.
- Observed: which repos the feed watches comes from `named()`, which reads five hard-coded setting keys (`github_product_repo`, `maintainer_repos`, `code_review`, `ship`, `approval_carry`) in modules/github/src/source-op.ts:35-77. A new consumer's repos are never read.
- Observed: `settings.read` already lets a module read another module's setting that lists it in `read_by` (runtime/settings-host.ts:76). The `repos` pointer is a different thing: `listedRepos()` (code/computers.ts:81) turns it into fleet clone/merge/push reach for official modules, so do not reuse it for feeds.
- Observed: `SourceNeeds.enabled()` (runtime/index.ts:157) returns every loaded module name as a "feature". The module host registry holds each loaded manifest.

### Design (no new service or protocol)
1. **Consumer declares demand in its own manifest.** Two small additive fields in sdk/src/manifest.ts:
   - Module level `feeds: [<connection>.<stream>]`, one entry per stream, using the source's existing names (a table name, or a scope's prefix before `:`), e.g. `github.feed`, `telegram_account.message`, `telegram_account.chat`, `telegram_account.users`. Categories stay separate: Intake declares message and chat, Apps Platform only users, so Apps Platform alone never stores message bodies. Meaning: while this module is loaded and enabled, the source behind that connection ingests what this module needs, even with bulk ingest off.
   - Setting level `feed_repos: "<JSON pointer>"` beside `read_by: [github]`. It names where the setting lists `owner/name` repos (array of strings or `{repo}`, or an object keyed by repo). It has no fleet-reach effect.
2. **Kernel reads it generically.** `SourceNeeds.enabled()` also returns `fed: string[]`, the `<connection>.<stream>` entries named by `feeds` in loaded, enabled modules (any tier), taken from the registry. An entry counts only when the declaring module's agents or subscriptions hold a read grant on that connection, so declaring a feed never turns on storage of private data the module could not read anyway. Add `FEEDS = "feeds"` as a reserved `requiredBy` entry: `required()` takes a new `o.fed` boolean and treats `"feeds"` as satisfied when `<src.connection>.<table or scope prefix>` is in `fed` (call sites at pass.ts:236-241 and 844 pass the stream). Other names keep working. [R:design.one-way]: migrate telegram, whatsapp, github to `requiredBy: ["feeds"]` and delete the name lists.
3. **GitHub repos from declarations.** New host fn `settings.feed_repos` (runtime/settings-host.ts) returns the repos of every loaded module's settings that name the caller in `read_by` and declare `feed_repos`, extracted by a shared pointer helper (new core/src/settings/repo-pointer.ts, also used by `listedRepos` so there is one parser). `named()` and the `FEED_REQUIRED_BY` constant go away; github's own settings (`github_repos`, `ship_fleet`, `github_fleet_org`) stay. Add `feed_repos` and `feeds: [github.feed]` to the manifests of code-review, ship, maintainer (the repos setting in github's manifest), approval-carry. Behaviour preserved exactly: explicit repos pass syntax validation only (`onGitHub`, source.ts:241-248), with no new account-visibility lookup; orgs are still listed as today. The pointer `""` (whole value) covers the scalar `github_product_repo` (add `read_by: [github]`, `feed_repos: ""`). `approval_carry` is NOT migrated: only entries with `enabled === true` count (source-op.ts:39-48) and its `mode:model` is data the fetch reads (`queued`, :77), so github keeps that one read; it is the single named residue, documented in the code as data, not demand. Its module still declares `feeds: [github.feed]`.
4. **Chief of staff.** It is in the old list because `github_wait` ends on the feed. It lists no repos, so it gets `feeds: [github.feed]` and the feed covers the repos already watched. Implementer confirms this reproduces today's scope set (see test).
5. **Notion/Linear/Google/etc.** keep named lists for now: same fix is a one-line manifest change each, done only when a consumer needs it (not in this lane).

### MCP recovery: findings kept and dropped
- **Confirmed and kept, no change.** Lost response: a read retries once on a new session, a write never does (mcp.ts:390-392); a 401 renews and replays only if nothing was sent (mcp.ts:393-406); a dead session is dropped and the next call opens a new one for the same (connection, account) credential (mcp.ts:373-376, key at 266). Pin it with a test (below). SDK 1.32.2: no vendor incompatibility is cited, so no bump.
- **Kept (one fix).** Tool discovery asks the default account only (`listAll`, tools.ts:178 hard-codes `"default"`; used by `listOf` at tools.ts:553). With `accounts: many` and a read-only default plus a write-capable secondary, `hidden` drift (tools.ts:623, text at :144) withholds the writes for every account. Inferred from code, no live case seen. Fix, simplest rules: for a `many` connection list every account; the default account's list is the base and a tool it lacks is added from the first other account that lists it (schema from the account that supplied it; a conflicting schema for a tool the default lists is ignored, default wins). Only accounts with live credentials (`expired_at` null) are listed, so an expired secondary never freezes refresh or drift. If a live account's list fails (undefined), the whole result is undefined and the previous complete list stands (tools.ts:613 uses `before`/stored schema). **Supplying account:** a secondary-only tool records its supplying account in a new nullable `core.tools.account` column (migration `202612220500_tool_account.sql`, written by the same `update core.tools` at tools.ts:~650); in `prepare`, when the call names no account and the row has `account`, that account is used (tools.ts:254-258 binds the default only otherwise). Default-listed tools keep null. Only a complete live listing (`listedNow`) writes `account`; the cached startup path (`tools_seen` reparsed as `Listed`, tool-list.ts:4-9, which has no account; tools.ts:613) leaves the persisted `account` untouched (the update sets it only when `listedNow`). A secondary-only tool whose schema has a vendor-owned `account` property is excluded from the union (the kernel cannot select an account for it, so a call would use the default credential, which lacks the tool: tools.ts:231, 274, 324-327, 634-639). Otherwise the vendor-owned `account` property is handled by the existing rule (tools.ts:634-639) applied after the union, so it never sees mixed schemas. `listAll` takes the account.
- **Dropped.** Per-account vendor-outage health (credentials.ts:274 deliberately limits observation to the default account; a lapsed secondary sign-in already surfaces through `expired_at`/`markAccount`, credentials.ts:250); schema/scope quarantine protocol (schemas already refresh into `core.tools` each pass, tools.ts:626-640, and reduced scope is caught by `hidden`); version-negotiation path (no vendor needs it).

**Owned here too:** the typed `settings.feed_repos` declaration in core/sdk/src/host-fns.ts (beside `settings.read`, :42-44), and a core/sdk/package.json version bump so modules using `feeds`/`feed_repos` can declare the minimum release (one minor, the next after L6's, per the plan's SDK row: L4 → L6 → L8).

### Files owned
core/src/sources/decide.ts, core/src/sources/pass.ts (required call sites only), core/modules/{github,telegram,whatsapp}/src/source.ts, core/modules/github/src/source-op.ts, core/src/modhost/tools.ts (`listAll`/`listOf`, the tools update, account binding in `prepare`), one new migration in core/migrations, consumer manifests (code-review, ship, approval-carry, chief-of-staff, intake, apps-platform `manifest.yaml`; github `manifest.yaml` maintainer setting), new core/src/settings/repo-pointer.ts.
**Shared, minimal edits, flag to coordinator:** core/sdk/src/manifest.ts (two additive fields), core/sdk/src/source.ts (doc of `"feeds"`), core/src/runtime/index.ts (`enabled()`), core/src/runtime/settings-host.ts (new host fn), core/src/code/computers.ts (use shared pointer helper). Not touched: core/src/writes/* (L2), core/src/modhost/declarations.ts (L4); if the new host fn needs an entry in a host-fn declaration list there, L4 adds it.
Read only: core/src/modhost/mcp.ts, credentials.ts, outbound.ts.

### Tests
- `core/test/flows/sources-pass.test.ts` (extend) or new `feed-demand.test.ts`: with bulk off, a fixture module declaring `feeds: [github.feed]` and a `feed_repos` setting gets `feed:<repo>` scopes; removing the module retires them; a module with no declaration gets none; a module that declares `feeds: [telegram_account.message]` but holds no read grant on `telegram_account` turns on nothing. Same for a telegram-shaped table with `requiredBy: ["feeds"]`.
- Per-stream: with bulk off, each of Intake alone, Apps Platform alone: assert the tables actually written (Apps Platform alone writes `users` only, no `message`/`chat`), for telegram and whatsapp.
- New host fn omitted-account discovery test in this lane.
- Unit of `required()` for `fed` true/false and mixed names.
- Negative fixtures, each separate: an explicit repo the account cannot see still gets a scope (no lookup, as today); a disabled approval_carry entry gets none; a product-repo-only install gets its feed scope; a repo no module lists gets none.
- Regression: chief-of-staff + code-review + ship + maintainer + approval-carry produce the same scope set as before this change.
- `test/flows/sweep-mcp.test.ts` or `connection-health.test.ts`: write whose reply is lost makes exactly one wire request and stays unknown; read makes two. Multi-account listing tests, one each: default lacks a write the secondary has (offered); both list a tool with different schemas (default's wins); the secondary's list fails (previous list kept, nothing published); vendor-owned `account` argument (default-listed tool keeps vendor's schema, no kernel mark; a secondary-only tool with one is excluded). Also: execute a secondary-only tool naming no account and assert the secondary's credential is used (proves the column); an expired secondary does not block the default's list or drift refresh; a live secondary's failure keeps the previous list; restart with discovery unavailable (cached list only) keeps the binding, and a call naming no account still uses the secondary's credential.
- Run from core/: `~/.local/bin/tmo 600 bun test <file>` (flows need the DB; run per file).

### Acceptance
1. A test module outside the five names, declaring `feeds` and `feed_repos`, receives PR events for its repo with bulk ingest off, with no edit to github/source*.ts.
2. No consumer module name remains in github, telegram or whatsapp source files (grep clean).
3. Existing first-party scope sets are unchanged (regression test).
4. A write with a lost reply is sent once; a many-account connection exposes a write any account can use.

### Risks / open questions
- Adding `feeds` is a manifest-schema change; third-party modules may use it (intended, same power as official). Repos always come from the owner's own settings.
- `fed` entries are `<connection>.<stream>`; compare against `src.connection` (as `bulkIngest` does).
- Multi-account listing multiplies list calls every 10 minutes; acceptable only for `many` connections.

### Out of scope
Notion/Linear coverage disclosure, product-bugs prompt and Board label inference (other findings in the same chapter), owner MCP, MCP spec 2026-07-28 support, delivery-proof probes (L2).

### Tasks
1. Add `feeds` and `feed_repos` to the manifest schema; extract the pointer helper and use it in `listedRepos`.
2. Add `fed` to `SourceNeeds.enabled()` and `"feeds"` handling to `required()`; unit test.
3. Add `settings.feed_repos` host fn; rewrite github `named()` on it; delete `FEED_REQUIRED_BY`.
4. Switch telegram, whatsapp, github `requiredBy` to `["feeds"]`; add `feeds`/`feed_repos` to the consumer manifests.
5. Regression test for first-party scope sets; new-consumer test.
6. Multi-account `listOf` union plus test; add the lost-write wire-count test.

---

## Lane L9: Context and memory hygiene

- **Goal**: an agent's tool ranking and instructions come only from prompt sections selected for that agent, and the 4,096-char prompt budget stops limiting what an agent can store or silently forgetting facts. Action-plan P2 items kept in scope: "Irrelevant module instructions" and "Memory storage ceiling". The broad recall design (ranking, embeddings, shared vs private knowledge, engines) is deferred.

### Current behaviour (tree 119f9f5421)
- **Ranking scans every prompt (observed).** `core/src/loop/context.ts:184-199` loads every `core.module_prompts` row. It then builds `words` from rules + loop/chat + handbook + rules + **all** `modulePrompts` text and passes `namedIn(words, tools)` to `tailOf`. `core/src/loop/tail.ts:84-95` uses "named in the definition" as the tie-break after the call counts. Selection (`applies`) only happens later, in `render.ts:92-96`. Reproduced by the review probe (`architecture-review/evidence/portability-and-jobs.mjs:40-46`): in an 81-tool tie, the last tool moves from the tail to the direct list when only an unselected prompt names it.
- **Six sections for a notify + task_list agent (observed, selector working as written).** `applies` (`core/src/kinds/index.ts:384-390`) is correct. A `when` with no tests holds everywhere, and the six sections match their own selectors: `chief-of-staff.{how-we-work,replying,asking}` on `core.notify`, `tasks.{chat-writing,secret-links}` on `core.notify`, and `chief-of-staff.privacy` on `fields.profile: crew` **alone** (`core/modules/chief-of-staff/manifest.yaml:385-388`). Every crew agent matches that last selector, so a field-only selector injects into every agent. Privacy is common safety text, but whether it reaches an agent depends on the Chief package. The SDK schema (`core/sdk/src/manifest.ts:701-708`) accepts any `when`, including an empty one. The only guard is the tier rule "prompts that reach other modules' agents" (`manifest.ts:1349-1352, 1373`), and that rule goes away under the owner's third-party parity decision.
- **Memory (observed).** Facts are already rows (`core.memory`, baseline `0001_baseline.sql:3712`), with a 500/300-char check per fact and source. There is no page in storage. The ceiling is enforced at write time:
  - `note` refuses `memory_full` once the rendered lines exceed `MEMORY_MAX` (`core/src/memory/index.ts:11, 229-235`).
  - `rewrite` (`:317-361`) exists to compact under the ceiling. It forgets and tombstones every line the agent leaves out (`:352-357`), so a shorter rewrite erases stored facts for good.
  - `view` (`:146-156`) already renders newest-first, cut at 4,096 chars on a whole line. It gives no hint that anything was cut.
  - `read` reports `max: MEMORY_MAX` (`:135`).

### Design
**A. Select once, rank on the selection.**
1. `kinds/index.ts`: add `selectPrompts(prompts, view)` next to `applies`. It returns the prompts whose selectors hold.
2. `context.ts`: compute `fields` (moved up from `:297`) and an `AgentView` from all offered `tools` (tail included, as render does), `d.modules()` and `fields`. Then `modulePrompts = selectPrompts(...)`. Build `words` from the selected prompts only, and persist only the selected prompts in the context.
3. `render.ts` keeps its own filter unchanged; it becomes a no-op for new contexts. No edit there.
4. Ranking still uses only the agent's own words plus declared grants. Nothing else in `tail.ts` changes. The `namedIn` doc comment there is updated to say "selected".

**B. Prompt selector gate: moved to L4** (it must ship with L4's removal of the cross-agent prompt guard). L4 translates a profile-only or empty selector at load so it applies only to its own module's agents. **Dependency:** `selectPrompts` calls `applies()` on the rows as L4 leaves them; this lane changes neither `applies` nor `PromptApplies`.

**C. Privacy goes with its enforcement. (Implemented by L4 in its PR per the cross-lane decision; L9 does not edit these files.)** Required anyway once L4's translation scopes `chief-of-staff.privacy` to the Chief's own agents. Move the `chief-of-staff/prompts/privacy.md` text into `core/prompts/rules.md`, since every crew agent already got it and the reviewer enforces `private_disclosure` (`prompts/reviewer.md:41-54`). Delete the manifest entry and file. This is a one-time prefix change for all agents, accepted under [R:core.stable-prefix]. Update the `settings-authority.test.ts` fixture that inserts a `privacy` prompt row with `applies '{}'` (`:96-98`), which the new parse would drop.

**D. Memory without a storage ceiling.**
- `memory/index.ts`:
  - Rename `MEMORY_MAX` to `PROMPT_MEMORY = 4096`, used only by `view`.
  - `note`: drop the size check, `fullWhy`, `drop` and `memory_full`. It keeps the per-fact and source limits, the refusal shapes, redaction, dedupe, tombstones, `ends` and the effect claim.
  - **Delete `rewrite`/`rewriteOnce`.** Rewrite existed only to compact under the ceiling, and it is the path that forgets omitted facts. Merging two facts becomes `memory_note` (new) + `memory_forget` (old).
  - **Single-fact correction: `note` takes optional `replaces`.** `replaces` quotes the live fact, matched by `pick` like forget. Note + forget alone can't fix metadata on unchanged text: note-first fails the duplicate check (`:263`), and forget-first tombstones the text (`:262, 286-289`).
    - Under the same `lockMemory` and effect claim, the corrected line passes the normal checks, with the duplicate and tombstone checks ignoring the replaced line itself.
    - It then **updates that row in place**: `fact`, `src`, `ends_at`, `ends_task`, and `at = now()` so it renders as current. It keeps `day`, the original date.
    - When the normalised text changed, the old text is tombstoned, as rewrite did. When only `src` or `ends` changed, nothing is tombstoned.
    - An ambiguous or missing match is refused with `pick`'s existing answers.
    - This is one path for "correct a fact" [R:design.one-way].
  - `read`: drop `max`. Keep `size`, the paging and the digest (the digest still guards a page sequence against a concurrent forget).
- `view`: same deterministic order (newest first, whole lines, within `PROMPT_MEMORY`), plus one closing line when facts were left out: `(N older facts not shown: memory_read lists them all.)`. No pin column: nothing in the data marks owner-sourced facts today, and owner standing decisions already have their own block (`ownerDecisionsBlock`).
- Tools:
  - `tool-rows/core.ts`: remove `memory_rewrite`. On `memory_note`, replace `drop` with `replaces: z.string().min(3).optional()`. The `memory_note` text loses the "when memory is full" sentence and gains one sentence: "To correct a fact (its text, source or end), pass `replaces` quoting it; it keeps its date." The `memory_read` text says "all your facts, oldest first, in pages; your context shows the newest that fit".
  - `loop/tools/memory.ts`: delete the `memory_rewrite` handler; pass `p.replaces` through to `note`.
  - `modules/memory/manifest.yaml`: drop `core.memory_rewrite` from `tools_any`.
  - `modules/intake/manifest.yaml:94`: drop the grant.
  - `modules/agent-anatomy.md:58`: update.
- **Migration**: no SQL. Storage is already per-fact rows, so every existing live fact stays stored and all of them become readable. Facts forgotten by past rewrites stay forgotten: their tombstones can't be told apart from deliberate forgets.
- **Growth**: `live()` loads all live rows per note for the dedupe check. That is fine at thousands of facts. Revisit only if measured [R:design.simplest].

### Files owned
- `core/src/loop/context.ts`, `core/src/loop/tail.ts` (comment), `core/src/kinds/index.ts` (adds `selectPrompts` only; `applies`/`PromptApplies` are L4's).
- `core/src/memory/index.ts`, `core/src/loop/tools/memory.ts`, `core/src/tool-rows/core.ts` (memory rows only).
- `core/modules/memory/manifest.yaml`, `core/modules/intake/manifest.yaml` (one grant line), `core/modules/agent-anatomy.md` (one line), (The chief-of-staff privacy files and `core/prompts/rules.md` belong to L4.)
- Tests listed below.

**Read, not edited**: `core/src/loop/render.ts`, `core/src/loop/tools/fleet.ts` (uses `view`; unchanged API), `core/src/board/routes.ts` (`facts`), `core/src/modhost/declarations.ts:850` (default grants use `applies`; unchanged), `core/src/loop/review.ts`.

### Tests (from `core/`, `~/.local/bin/tmo 600 bun test <file>`; DB flow suites run in CI)
- `test/flows/context.test.ts`, 81 granted connection tools tied at zero calls:
  - (a) a module prompt that does not apply to the agent names the last tool, and the tool stays in the tail;
  - (b) the same text in a selected prompt lists it directly;
  - (c) the persisted context holds only the selected prompts;
  - (d) an agent with only `core.task_list` + `core.notify` gets no section from a module whose selector it fails.
- `test/flows/real-modules-load.test.ts`: all shipped manifests load; remove `memory_rewrite` from its list at `:67`.
- `test/flows/core-tools.test.ts`, `core-tools-3.test.ts`:
  - 30 notes totalling more than 10k chars all succeed and `read` returns them all across pages;
  - the `view` text is at most 4,096 chars plus the "N older" line, newest first;
  - nothing is forgotten when the view cuts;
  - the rewrite cases are replaced by note + forget and by `replaces`;
  - **unchanged text with a corrected expiry**: note `X` ending at `#12`, then note `X` with `replaces: X` ending `never`. The note succeeds, one live row, same `day`, ends `never`, no tombstone for `X`;
  - `replaces` with changed text: the old text is tombstoned, the new text is live and keeps the original `day`;
  - `replaces` with an ambiguous quote is refused as `ambiguous`, and nothing changes.
- `modules/memory/test/memory.test.ts`: `memory_rewrite` absent from `coreTools()`.

### Acceptance (pass/fail)
1. A prompt the agent does not receive cannot change its tool ranking (the 81-tool tie test).
2. An agent can correct the source or expiry of a fact without changing its text; the fact keeps its date and is never tombstoned.
3. An agent can hold more than 4,096 chars of facts; no note is refused for size.
4. No code path marks a fact forgotten except an explicit `memory_forget` (grep: one `forgotten_at = now()` writer); `replaces` updates the row in place.
5. The rendered memory block stays within 4,096 chars and says how many facts it left out.

### Risks / open questions
- Deleting `memory_rewrite` drops a tool agents use for bulk compaction and rewording. With no ceiling its purpose is gone; `replaces` (single-fact correction, keeps date) and note + forget (merge) cover editing. Under "ask before dropping behaviour", this may need an owner nod.
- With newest-first rendering, an old durable lesson can drop out of the prompt as memory grows; it is still in `memory_read`. Smarter selection belongs to the deferred recall brainstorm.
- The Chief's `how-we-work`/`replying`/`asking`/`progress` are core-tool guidance living in the Chief package. Relocating them to `tasks` (same selectors) is right, but `tasks/manifest.yaml` belongs to L5: this is a follow-up, not in this lane.

### Out of scope
Recall ranking, embeddings, shared vs private knowledge, memory engines, export/erase, `render.ts` install-detail leakage (`chat.md:3-9`, `render.ts:226-230`), Designer taste text.

### Tasks
1. Add `selectPrompts` in `kinds/index.ts`; in `context.ts` select before building `words`, and persist only the selection. Add the context.test cases.
2. Add `replaces` to `note`: in-place update under the lock, keep `day`, tombstone only when the text changed. Add its tests.
3. (Privacy move: done by L4, not this lane.)
4. Memory: drop the write ceiling, `drop`, `rewrite`; rename to `PROMPT_MEMORY`; add the "N older facts" line to `view`.
5. Remove the `memory_rewrite` tool row, handler, selector, grant and anatomy line; update the tool texts.
6. Update and replace the memory flow tests; run the touched files; leave the full suite to CI.
