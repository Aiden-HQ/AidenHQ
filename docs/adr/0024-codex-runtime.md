# ADR 0024: Every agent runs as Codex (or Claude Code on the Claude plan) in its computer

Status: accepted (2026-12-08)

## Context

The owned loop (ADR 0004, 0016) lost to legacy on the replay eval, and every traced loss came from leaving Codex: the
shell, the session carried across a task's runs, and rules the harness gave for free. Legacy's 17 s wake was 12 s of
queue, which the new kernel removed. Owner, 2026-12-08: "Codex for all agents now." Legacy's Codex job is the reference.

## Decision

- **One runtime.** A new attempt (crew, Engineers, owner chat) on OpenRouter or ChatGPT is a `codex app-server` turn (Codex 0.166.0, legacy's pin)
  in the agent's computer (on the Claude plan, a Claude Code turn: see below): ADR 0022's `session` box in an `agent` mode, where the task's named repos arrive as bundles
  and no repo is needed. The agent's own model pick goes through the box gateway (OpenRouter with ZDR, or the ChatGPT plan's
  Codex backend, as legacy's gateway served both), with one spend envelope per run. A launch that open reservations crowd out
  (a burst of launches) waits for them and tries again, as legacy's held job did; the install's limit itself refuses the
  attempt as it refuses the owned loop's. A provider that refuses for its plan limit or a lost sign-in pauses the run: the
  box is told not to retry, and the attempt sleeps until the reset (or the loop's pause) and goes on, on the same thread.
- **A task keeps its Codex thread.** CODEX_HOME is on the task's workspace volume. A run resumes the thread its task's
  last run left, under the handbook frozen when the thread began. A thread starts fresh after 20 runs or when the
  provider changes, and when the tool set or the MCP catalog the thread registered differs from what the run would offer
  (a grant added or withdrawn, a connection back from down). A run that hits a tool its catalog lacks ends with no thread
  to resume, so the next run starts fresh. A thread Codex can't find reruns the turn once, fresh, on the full prompt. A task's home goes with
  its volume (1 hour after it closes, 3 days idle; at once, closed tasks first then the longest idle, while the disk has less than the updater's reserve free). The branches its computer uploaded for `code.publish` and left
  staged in the kernel's cache go with the volume: legacy's bundles lived in the workspace.
- **A workspace holds the work, not what a reinstall brings back.** Every box mounts one package-cache volume
  (`aidenhq-pkg-cache`: `BUN_INSTALL_CACHE_DIR`, `npm_config_cache`), so no task keeps its own download cache. When a task closes
  and its boxes are done, the launcher trims its volume once: each repo clone's git-ignored `node_modules` and build output and
  the home's caches go; checkouts, uncommitted changes and ignored files like `.env` stay. A later run is told in its kernel note
  to install again. The volume itself goes an hour after the task closed, as above.
- **An Engineer's repos** are the ones its task names that its computer may read, as legacy's clone grant: the agents
  orgs, the product repo, the repos the loaded official modules list (a setting's `repos` pointer: the Maintainer's and
  Ship's) and the instance repo, which is read only. The git token, upload and publish keep legacy's `reach`, which is the
  same without the instance repo.
- **Prompt as legacy.** AGENTS.md is the agent's compiled handbook with the owner's profile and decisions; skills sit in
  CODEX_HOME/skills. The turn input is legacy's job prompt (`buildPrompt`, short form on a resumed thread), built from the
  item's context.
- **The attempt waits on its box,** as `code_session` does: launch, the durable `sandbox` wait, collect. A kernel restart or
  deploy loses nothing and holds no engine slot while Codex works.
- **Web search as legacy.** Codex's own `web_search` is live for an agent that holds `web.search` (its `web_search: disabled`,
  or its recipe, takes that away; the gateway checks the grant on each call), and never on an untrusted task. The box gateway sends Codex's `web_search` tool up unchanged, as legacy's
  did, and reserves an estimate of its searches with the call. The kernel's `web` tools stay offered as well.
- **Tools over the kernel's MCP.** `/sandbox/mcp` lists the tools the loop would offer the item, less
  `code_session`, and runs each call through the loop's own dispatch as the attempt that holds the box's work item now
  (from the box token), one at a time per box. Grants,
  fencing, the write record, AI review and signatures are unchanged.
  - A write never blocks a turn: a held or escalated write returns at once, and its outcome reaches the task.
  - A question never blocks either: `ask` (or `task_handoff` with `questions`) posts it with its one-tap options and
    ends the turn, and the answer wakes the task.
  - What a call leaves for the finish (a close and its note, a report) is written on the box's row before Codex hears it.
  - A comment that arrives mid-run steers the turn (`turn/steer`), as legacy did. The runner long-polls `/input` with the box's
    token for the comments the core filed as input for this agent and task after the run's snapshot (the owner's raw, anyone
    else's fenced), as an unbroken run from the oldest; one that carries a recipe scope, or less authority than the run holds,
    waits for the next run. Once Codex has read one (its user message started) the runner acks it at `/input/ack`, which the
    box's row keeps. When the box ends done the run's work item grows to cover what was read, so the finish counts it answered,
    routes the reply by it, and no second run starts. A box that dies first, or a comment Codex refuses or never reads, stays
    owed: the replacement box or the next run gets it (legacy ran another turn in the same job).
  - Legacy's progress watchdog stops a box that stalls: the reconciler reads each running agent box's progress steps (the
    harness's, in legacy's words: `Running …`, `Editing …`, `<server> · <tool>`) through legacy's judge (`sandbox/stall.ts`: no
    edit, commit or run for 35 minutes, or one identical read 20 times with none between), sets the box's stop reason
    `progress` and the reason's words on its run state. The run comes back as legacy's scheduled retry did, a wake of the
    task 2, 4, 8, 16 and 30 minutes later, and says nothing; the sixth run in a row it stops gets
    `**Stopped:** <reason>. Rethink the approach, or say **continue** to pick up where it stopped.`
  - The reply, close note and `NO_REPLY` follow legacy's `outcome()`.
  - The run's computer asks modules' box ops (legacy's job tools: the UI review's sign-in and evidence) as a coding session
    does, never from an untrusted run. Its named repos count as at their default branch only in the first box on a fresh
    workspace (later runs find what earlier ones checked out).
  - The turn's agent messages stream to the live preview as the owned loop's text does (`/stream`, as the attempt that holds
    the box), ending when the run does.
- **Owner chat** runs the same way, under the lane's rules kept in code: the 8 s acknowledgement (only on a run that answers the owner's own message), the promise check (one
  more turn on the thread), the failure reply after the last retry, the 30-minute check on filed work, no destructive
  tools.
- **No other runtime** (owner, 2026-12-08). Every attempt runs in its computer; the owned loop is deleted, with
  `core.attempts.runtime`. An attempt the loop left suspended resumes as a run in its computer (its loop steps unread). A
  kernel with no launcher runs no agent: every run says "Couldn't start: this install runs no agent computers", as legacy
  refused any job outside a computer (kernel/src/sandbox.ts). Every supported install has computers (the updater always
  runs the launcher and every release carries the computer image). Agent wakes cost box start time again, as in legacy: the
  wake-latency targets measured on the loop no longer apply.
- **Claude Code on the Claude plan** (owner, 2026-12-08: "Claude Code agents should run Claude Code"). As legacy engine-claude
  ran a job: the same box, body, tools, waits, thread and outcome as a Codex run, with Claude Code (`claude -p`, stream-json)
  as the harness. The frozen handbook is its system prompt (`--system-prompt-file`), the kernel's MCP server its tools (600 s
  tool timeout), no setting source is read, its skills come as a plugin, and web search and fetch are its own, on only when
  the agent has the web. The claude box's login folder is mounted read-write at `/claude-login` and is the CLI's config folder,
  so the conversation (`--resume`) lives there across runs. Each run is held to its envelope (`--max-budget-usd`, above what a
  and settled from Claude Code's `total_cost_usd`. A plan limit or a lost sign-in (its own
  error text) pauses the run until the limit resets, as a gateway refusal pauses a Codex run. The gateway serves the run's box
  tools (self-review) on the plan, as legacy's gateway served them through the plan's adapter. As legacy's one-turn engine, a
  comment that arrives mid-run waits for the next run (no steering). A task that holds code from outside its repositories
  gets no run on the plan: the login never goes to such a box (ADR 0022).
- **Early start.** A box starts when its work item is committed, so box start and Codex boot overlap dispatch.

## Consequences

Engineers are plain Codex agents and publish from their run (`code.publish`, under `code.push`'s rules). An untrusted task's
run gets only the core's own tools (ADR 0022). Wake → first model call is measured against legacy's
17.7 s, and Aiden's replay drives Codex's MCP calls through the tape.

The computer's `aidenhq` (core/image/bin/aidenhq) is legacy's CLI cut to what needs the box: `publish` (refused for a head no
`self-review.ts` ran on, as legacy's was), `clone` (a refresh from the kernel's bundle route) and `ship checkout` (a PR's head
fetched with the box's repo-narrowed read token). What legacy filed as cards from the CLI is a tool of the run: `pr_merge`,
`pr_close` and `pr_hold` (the github connection), `advisor_ask`, `task_get`, `task_search`, `change_settings`. Reviewing a change
before publishing is `node /opt/aidenhq/code-review/self-review.ts`, which the image carries and which asks the review gate's
combos over the box's MCP.

## Supersedes

ADR 0004 (an owned loop for every agent) and ADR 0016's loop for agents and owner chat.
