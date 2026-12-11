# Conventions: core

How the rebuilt core (`core/`) is written. Read it with [conventions-code.md](conventions-code.md) (rule ids and how to
cite them) for any change under `core/`.

- **[R:core.workspace-scoped]** Every table of the core's own schemas (`core`, `events`, and the sources' `src_*`)
  carries `workspace_id uuid not null references core.workspaces`, and foreign keys between them include it. A module's
  own schema (`mod_<name>`) carries none: an install is one workspace, and the hosted team version runs one install per
  workspace (ADR 0026). Kernel queries run as the non-bypass role `aidenhq_app` (the app
  store); only migrations and test fixtures use the login role (the owner store). Enforced by: `core/test/flows/schema.test.ts`.
- **[R:core.functional-core]** Every branching lifecycle is a pure reducer in its module's `decide.ts`; the module's shell
  loads state, calls the reducer and applies the result. A `decide*.ts` file and `core/src/kinds/` import only `zod`, the
  kinds entry, the SDK's contract files (`core/sdk/src/source.ts`, `module.ts`, `manifest.ts`) and their own module's `decide*.ts`. Enforced by: `.dependency-cruiser.mjs` (`pure-core`).
- **[R:core.state-in-sql]** Stored invariants are SQL constraints (checks, unique and partial unique indexes, foreign
  keys), not code checks before a write. A transition is one conditional `UPDATE` whose `WHERE` is its guard; zero rows
  means it lost and returns a `Refusal`.
- **[R:core.event-positions]** An event's position comes from its workspace's `events.heads` row, locked in the append
  transaction, never from a sequence: positions follow commit order, a duplicate `(source, source_id)` takes none (its receipt in
  `events.keys`, the only dedupe, outlives the log: 30 days), and
  pruning raises `pruned_through` but never lowers the head. Readers checkpoint a position and treat `gap` as missed
  events. Enforced by: `core/test/flows/events.test.ts`.
- **[R:core.step-contract]** Every side effect inside an attempt (model, tool, clock, randomness, network, a local
  write) runs inside a journaled step of `core/src/engine`'s `StepCtx`, the only code that imports the engine. A
  completed step returns its stored result; a model's output is journaled before any tool runs; every run envelope
  carries a contract number, and a run the code does not speak is replaced, never dropped. Enforced by:
  `core/test/flows/engine.test.ts`.
- **[R:core.pending-work]** Pending work is one row per agent and task. It records only independent new input (a
  comment, an event, an assignment, a child's need); owner replies, decisions, deliveries and timers are suspensions of
  the attempt that asked. An attempt acks exactly the snapshot it read, so input that arrives during a run is the next
  work item. A module's news whose subject (module, body, authority, tools) matches news still unclaimed on the row merges
  into it; once a run claims it, later news is owed again. Enforced by: `core/test/flows/work.test.ts`, `core/test/flows/attempt.test.ts`.
- **[R:core.transitions]** Every lifecycle move is a row of the phase-1 transition table, applied under the task lock as
  a conditional update on run, fence, state and current assignee; a move that loses changes nothing else. Authority is
  rechecked at entry, before every local write and at finish, never frozen at admission. Enforced by:
  `core/test/flows/attempt.test.ts`.
- **[R:core.retry-rules]** A step that can rerun states its rule: a local write claims its effect key
  (`effectKey(work item, step)`) in the transaction that makes the change, and an external write goes through the write
  record. Effect keys and wait names come from the work item, never the run, so retries and contract successors find
  the first result.
- **[R:core.policy-one-check]** Every tool call goes through `policy.authorize`, the only caller of `check`, inside the
  transaction that acts on it: fence and assignment, then the grant, then owner authority, then spend, all read fresh from
  the attempt, task, agent, grant, tool and spend rows. A write rechecks at its intent and again at its claim; a read's
  result is released only if authority still holds after it returns. Every paid call reserves spend before it runs,
  against the install's day and month limits (summed over every workspace) and, for an attempt, its task's cap
  (`ModelStep`, `billedCall`, `reserveKeyed`); a call refused before any generation started settles at zero. The day and
  month limits read the kernel's running total (`src/policy/meter.ts`, ADR 0032), with no lock and no database read: a
  kernel may pass a limit by about its concurrent calls times the largest call. Enforced by: `core/test/flows/policy.test.ts`, `core/test/flows/amendments.test.ts`.
- **[R:core.authority-from-sender]** Authority follows the verified sender (`authorityOf`): the owner's own session, or a
  connector that attests the owner; an agent carries the authority of the attempt that acted. An attempt runs with the
  lowest authority among its inputs, a reply only lowers it, and the stored attempt row is never raised by its caller. Enforced by: `core/test/flows/policy.test.ts`.
- **[R:core.destructive-only-review]** Only a destructive tool goes to review; reversible writes run with no review and no
  decision. An escalation opens a decision bound to the write's digest with a deadline, and only the owner (a session or a
  paired device) decides it. Enforced by: `core/test/flows/writes.test.ts`.
- **[R:core.signed-writes]** A tool that declares `signs` gets the agent's signature appended in code to that field before
  the digest is taken, so review, the owner's decision and the vendor see the same text; empty text is refused. Enforced by: `core/test/flows/writes.test.ts`.
- **[R:core.delivery-unknown]** A write is an intent row under its effect key, then one claim to `sending`, then the vendor
  call. A process that dies after the claim leaves the write `unknown` unless the executor's `status` proves the outcome;
  a claim no run will replay (any origin) is reconciled once it is older than any vendor call, and a retry that is not
  the claim's own run leaves a recent claim alone. Nothing re-sends, and only the owner resolves `unknown`, bar a doubt a cutover
  imported that the system of record proves (a pull request or merge on GitHub, a closed task: `core/src/cutover/doubts.ts`). Sending
  again is a new write. A write that has not settled outlives retention, with the attempt that resolving it reads. An attempt's write
  never stays in `intent`: a review the task's or the install's spend cap refuses leaves it `refused` with the cap's words, and one
  still in `intent` an hour after its run ended, with no decision, no self-task and no live run of its item, is refused by the
  reconciler (`core/test/flows/writes.test.ts`).
  Enforced by: `core/test/restart/gate-*.test.ts`, `core/test/flows/amendments.test.ts`, `core/test/flows/cutover-effects.test.ts`.
- **[R:core.side-by-side]** New-core module files live only under `core/modules/<m>/` (`manifest.yaml`, `src/`, `test/`),
  never under `modules/`, and a port never edits a file the old core reads, so `main` stays releasable until phase 9
  deletes the legacy part; new-core code imports nothing outside `core/` (a helper it needs is copied in with its tests).
  See the rebuild roadmap, "Where the code lives". Enforced by: `scripts/test/legacy-unaffected.test.ts`,
  `.dependency-cruiser.mjs` (`core-standalone`).
- **[R:core.modules-through-sdk]** Module code reaches the kernel only through the SDK (`core/sdk`, `@aidenhq/core-sdk`)
  and the host calls it declares, never `core/src` or `core/test`: the host runs it as a separate, sandboxed worker.
  A module's own tests may import the kernel and its fixtures. Enforced by: `.dependency-cruiser.mjs` (`modules-through-sdk`).
- **[R:core.module-capabilities]** Module code holds no ambient credential. Every host call carries the worker's current
  capability token and names a live invoke on that worker, before its deadline and not cancelled; it then acts with
  the kernel's record of that invoke (module, attempt, bound connection and account), never values the worker names,
  and only through a function the module declares. Enforced by: `core/test/flows/modhost.test.ts`,
  `core/test/flows/host-api.test.ts`.
- **[R:core.module-sandbox]** Every module worker, official or third-party, and every third-party build runs only in
  the `bwrap` sandbox, with no network and no vault, kernel data directory or kernel `/proc` in its view; where the
  sandbox can't start on Linux, module code is refused, never run unsandboxed. Enforced by:
  `core/test/flows/modhost.test.ts` (the sandbox tests, which fail on Linux without `bwrap`). See ADR 0014.
- **[R:core.writes-through-executor]** Module code never sends a mutating vendor request with a credential: a
  credentialed host request may use GET or HEAD, a declared read POST or a named GraphQL query document, and every
  mutation is planned and sent by the kernel's write executor. Enforced by: `core/test/flows/host-api.test.ts`.
- **[R:core.module-powers]** Every module power is a declaration the core loads generically: agents, grants, routines,
  recipes, skills, prompts, labels and points become rows in the module revision's own transaction, and no module's
  name appears in kernel code. A local module has exactly an official module's powers apart from `PRODUCT_ONLY`; a
  third-party module's agents keep writes only on their own module's connections. Enforced by:
  `core/test/flows/declarations.test.ts`.
- **[R:core.module-retention]** A module's log-like table (event receipts, run history) declares its age limit in its
  manifest: `retention: [{ table, time_column, days }]`, up to 10 entries, with `migrations: true`. `table` is in the
  module's own schema and `time_column` a `timestamptz` column of it (a module that lacks one adds it in a migration, with
  an index); a module refused at load when it is not. The kernel's hourly retention pass deletes rows older than `days`
  in batches of 2,000 (at most 50 batches per table per pass) on the module's own login, so a module writes no pruning
  of its own. Choose `days` past the longest reader of the table: an event receipt (the position of a delivered event)
  is read only while the event log still holds the event (`LOG_DAYS`, 14), so receipts declare 21. Domain state
  (findings, adoptions, runs a page shows) is not retention. Enforced by: `core/test/flows/worklist.test.ts`.
- **[R:core.adapter-signed-sends]** A foreign-runtime adapter (a process holding a vendor session that can write as the
  user) runs a write only with the kernel's Ed25519 `SendAuth` for exactly that call: its connection, tool, effect key
  and arguments' digest, unexpired, and for a signed tool the agent signature its signed field must close with. Every
  write handler goes through the SDK's `adapterGuard`, which claims the effect key in the adapter's own ledger before
  the vendor call, so a replay, a duplicate or a restart never calls the vendor twice and a send cut off mid-call stays
  `unknown`. A write approved for one account is refused once the adapter is signed in as another (`SendAuth.account`), and an
  adapter that sends as the owner's own account paces its actions (`sendPacer`: 30 an hour, one per chat per 10 s). Adapters hold
  only the public key and their own session; every call carries the adapter's own bearer. An adapter whose vendor pushes
  (a chat account) keeps a durable queue of normalized updates (`updateFeed`) that its module's source reads as a token
  cursor through a `named` tool; the read with `after` is the acknowledgement, so rows go only after the kernel committed.
  Enforced by: `core/test/restart/signed-send.test.ts`, and each adapter's `test/signed.test.ts` (over its real server).
- **[R:core.one-executor]** Every vendor write, whatever its origin, is sent by the module host's one executor. It
  re-reads the write row, recomputes its digest, checks a signing tool's field against the signature recorded at
  intent (`core.writes.signed`), then sends exactly the stored request with the row's own connection and account. Once a
  request may have left, only a documented no-effect rejection (a 401 or 403, a JSON-RPC parameter error, the
  connection's `no_effect`, or a plan request's `expect` read-back that proves the write left nothing) is `failed`; anything else is `unknown`, and a re-created MCP session never replays a write.
  A module's own write tool is recorded with a kernel receipt (`core.module_receipts`), which proves it after a restart.
  Enforced by: `core/test/flows/executor.test.ts`, `core/test/flows/executor-http.test.ts`, `core/test/restart/hung-worker.test.ts`.
- **[R:core.sends-declared]** Every write and destructive tool declares exactly one send: `signs` (the field the kernel
  signs), `none` or `refuse`, each with its reason. A vendor tool whose signed field, existence or read hint changes
  upstream is held off (`core.tools.drift`: never offered, refused by `authorize`) with the connection's problem naming
  it, and is never called unsigned. Enforced by: `core/sdk/test/manifest.test.ts`, `core/test/flows/executor.test.ts`.
- **[R:core.zdr-one-builder]** One provider-neutral builder, `models` `buildRequest`, makes every model request body,
  for every caller; a provider's `send` only finishes that body for its vendor. The routing every OpenRouter body carries
  is one value, `models` `ZDR_ROUTING` (`{ zdr: true }`): the OpenRouter provider writes it last, and the sandbox gateway,
  which passes a box's harness requests through unbuilt, overwrites any `provider` the box sent with it (adding only the
  upstreams its run learned to avoid). Enforced by: `core/test/flows/models.test.ts`, `core/test/flows/providers.test.ts`,
  `core/test/flows/sandbox-gateway.test.ts`.
- **[R:core.stable-prefix]** A model request's prefix is byte-stable per agent: the rules and loop (or chat) prompt, the
  `first` module prompts, the handbook, the other module prompts that apply, the skills index and the tools sorted by
  name, each sorted in byte order. Everything that varies (the time, memory, the task, the thread, the inputs) follows as
  input items. Enforced by: `core/test/flows/context.test.ts`.
- **[R:core.context-per-item]** A work item's context is written once, by its first attempt (`core.contexts`: the time it
  was rendered at, its prefix stored once per distinct text in `core.context_prefixes`), and every later attempt of the item
  sends that prefix and renders its input as of that time: a changed handbook, prompt, grant or memory never alters a retried item. Grants are rechecked when a tool runs, and the
  tools offered are the persisted list less those of a connection that needs connecting or is disabled at that read, so a reconnect brings them back.
  Enforced by: `core/test/flows/context.test.ts`.
- **[R:core.fence-untrusted]** Only the owner principal's words reach the model as user turns. Everything else goes in
  a labelled `fence` block: an agent's comment (whatever authority it carries), a notice, connector input, a fenced
  tool's result, and the task and parent text (hidden comments stripped, at most 12,000 characters). Enforced by:
  `core/test/flows/context.test.ts`.
- **[R:core.loop-steps]** The agent loop is phase 1's attempt body. Its step names are positional: `context`, `m<i>`
  for a model call, `fix<k>` for a corrective one, `t<i>.<j>` for a tool call, and `pause:<call>:<n>` for a plan-limit
  timer. Every effect sits in a step or behind an effect-key claim. The reply and the own-task close are committed by
  `finish`. A child wakes its requester when it really closes, whoever closes it (`child.done`, once per close, from `close`;
  a requester still blocked on other open tasks keeps it owed until its last blocker closes), when its work parks
  (`child.failed`, once per parked item) or when it asks something (`child.needs`). A reply (or silent note) from a child
  that stays open wakes no one: a later close or failure carries what it said before (`earlier`; `child.done` also carries
  the answer that closed it). Streamed text is an in-memory preview, never a record.
  Enforced by: `core/test/flows/loop.test.ts`, `core/test/flows/amendments.test.ts`, `core/test/flows/work-lifecycle.test.ts`.
- **[R:core.strict-output]** Model output is parsed strictly and never repaired. A call's arguments go through its
  tool's `input_schema`; a bad call gets a typed `error:` result, and a bad final gets one corrective user turn. After a
  tool turn, the history holds the model's own output items, then one `function_call_output` per `call_id`, in the same
  order. Three malformed turns in a row fail the attempt, and the receipt still settles. Enforced by:
  `core/test/flows/loop.test.ts`.
- **[R:core.no-chat-suspension]** A chat task never waits on a timer, a decision or a delivery. A reminder is a timed
  wake (`core.wakes`) that runs the agent again on its task, and one set in the chat follows the chat across a rollover; each wake's
  life is in the event log (`wake.set`, `wake.fired`, `wake.dropped` with why: the task closed, was reassigned or is gone);
  checks are self-tasks with `due`, and destructive tools are not offered there. Each send detaches an unknown delivery, or an
  escalated one, to a self-task. The chat waits only on the owner's own reply to `ask` and on a plan-limit pause.
  Enforced by: `core/test/flows/chat.test.ts`.
- **[R:core.evals-on-recorded-tasks]** A change to a prompt file, a model pick or the loop's render cites an eval
  report on recorded tasks (`core/evals`, `bun run eval`), run on the owner's Mac from the private fixture store with the
  capped eval key and OpenRouter ZDR: it matches or beats today on the pass rules fixed in `core/evals/score.ts`, at 80%
  coverage or more; the report informs and does not block, and is re-run as tape days arrive; each task is scored against its recorded outcome, an owner correction in the capture overriding it. Reports hold counts only; no case text enters a repo, a log or CI. See ADR 0020. Enforced by:
  `core/test/flows/evals.test.ts`.
- **[R:core.page-transaction]** A source page's `src_*` rows, change log, events, module state and cursor commit in one
  transaction (a page over 200 items in chunks, the cursor with the last). A page that can write a row or an event takes the workspace's
  `events.heads` lock first, so warehouse `seq` and event positions follow commit order, and so does any scope transition that appends an event;
  a page that can write neither (an empty live poll) leaves the head alone; a vendor call never runs inside a transaction, and a page from a superseded pass writes nothing. Enforced by:
  `core/test/flows/sources-commit.test.ts`.
- **[R:core.history-silent]** An item older than its scope's `live_since` (its account's, when pushed) is written as
  baseline with no change row and no event, and a resync walk is silent whatever its items' times; the live cursor is
  taken before any history page is read. Enforced by: `core/test/flows/sources-commit.test.ts`,
  `core/test/flows/sources-pass.test.ts`.
- **[R:core.one-live-consumer]** Each source account has one live consumer, owned by its module, and nothing reads it
  while its `source_accounts.live` flag is false; reconcile never writes that flag. A pushed envelope is acknowledged
  only after its page commits. Enforced by: `core/test/flows/sources-pass.test.ts`, `core/test/flows/sources-push.test.ts`.
- **[R:core.routed-before-delivered]** Subscribers read only up to the router's position: no router row means nothing is
  delivered. Owner fields (`from_owner`, `to_agent`, `entry`) count only from a connection that attests, and readers never
  see them otherwise; a summoned conversation's lines reach its task, never triage, until a host-marked release hands
  them back once. A source's events reach module code only through the module that owns the connection or its `calls.as`
  agent's designated read grant. A module subscriber's effects act with the authority of the logged event they name,
  never their own; a `reply` speaks as the owner only for an attested owner's event. Enforced by:
  `core/test/flows/sources-route.test.ts`, `core/test/flows/subscribe.test.ts`.
- **[R:core.settings-revisions]** A setting, agent field, grant, schedule or module switch changes only through
  `settings` (`save`, `undo`, the owner's save, a module writer tool's `settings.save`, and the `core.change_settings`,
  `core.change_authority` and `core.record_decision` tools for agents). Every save locks each subject's counter in sorted
  order and checks its base before its first write; undo is a new revision, and undoing a change to an inherited value
  makes it inherit again. Defaults are never stored, and the loader writes manifest values only through `seedDefault`.
  An agent's change names the revision it read (`base`): a stale one is refused at intent, before the reviewer reads it, naming each
  stale subject's current revision and value (or that it already holds what was asked), and a save that loses a race during review
  fails the write with the same words. An agent's change is rated from the effective change read under those locks, the rating is bound into the write's
  digest and rechecked at execute; no agent tool refuses a request for its sender, except `record_decision`, which records only the owner's own words from a message in the run's input. Reads that gate money or authority (spend limits, autonomy) read the row in their own
  transaction, never the in-memory view. Enforced by: `core/test/flows/settings-revisions.test.ts`,
  `core/test/flows/settings-authority.test.ts`, `core/test/flows/settings-live.test.ts`, `core/test/flows/autonomy.test.ts`.
- **[R:core.sandbox-one-record]** A sandbox's state lives only in `core.sandboxes`. The launcher keeps none: container
  names and labels (sandbox id and generation) are its only memory, and its run folders hold runner output, an app's
  secrets, a check's image SBOMs and a build's base only. After any restart a sandbox is found by its id, never by a remembered process. The committed row is the
  launch intent: only the reconciler starts, stops and removes boxes. A self-hosted CI runner is no sandbox: its plan is the
  `ci_runners` settings and its live set the launcher's `ci-` containers, which only the runner reconciler (`core/src/sandbox/runners.ts`) starts and removes. Enforced by: `core/test/flows/sandbox-decide.test.ts`,
  `core/test/sandbox/code-session.test.ts`, `.dependency-cruiser.mjs` (`launcher-standalone`, `sandbox-launcher-protocol-only`).
- **[R:core.box-token]** A box's one credential is its sandbox token, bound to its sandbox id and generation and
  verified against the `core.sandboxes` row on every call: valid only while the row is at that generation and launching
  or running, and, for a session, while its work item is live. It never names an attempt, so it survives lease
  reclaims, retries and contract successors and dies with a relaunch. No vendor credential ever enters a box. A token that
  does not verify is a 401. A verified token whose session is over (an old generation, a stopped box, a record the box would
  refuse) is a terminal 410 `sandbox_ended`; one whose work item has no live run now is a 503 (the reconciler decides). A record the box would refuse also stops the current generation as a `fault`,
  fenced by the token's id and generation. Enforced by: `core/test/flows/identity.test.ts`, `core/test/flows/sandbox-gateway.test.ts`,
  `core/test/flows/codex-steer.test.ts`.
- **[R:core.box-no-credentials]** No vendor credential ever enters a box: repos arrive as kernel-made bundles, reads go
  through granted read tools, and writes go through write tools (`code.push`; `code.publish` for a branch an agent run
  uploaded as a bundle), where the kernel pushes what the session left. The exceptions. A box's `gh` (legacy parity): per call it is handed the code
  host's token narrowed to one repo in the legacy scope (never the instance repo) and to contents and pull requests
  read, one hour at most, only into the real gh process's environment and only while the session is trusted
  (`/sandbox/git-token`); it is never a write token. An untrusted session (its task's code came from outside the
  repository) gets no read tools and is never pushed.
  A login the owner supplied for a site never enters a box: a module's box op (`/v1/jobtools/module/<m>/<op>`,
  `core/src/runtime/box-ops.ts`) may name one entry of its own `box: true` map secret, and the kernel signs in with it in a
  one-shot job of the computer image and hands the trusted session on the app's own repo only the signed-in browser state,
  cut to the login's site (refused whole if it holds a hidden field). An AidenHQ app's session is a cookie the kernel's relay checks per request
  (`core/src/code/app-sessions.ts`: GET/HEAD only, the read-only member identity added kernel-side). Both are decided by
  the module from the kernel's record of the attempt, its task (filed by that module's subscriber) and its session (repo,
  default-branch base), each op authorized as that attempt's `code.code_session` call (Design's pass sign-in, owner
  2026-12-07); no login is logged, stored or a tool result.
  The owner's Claude plan login lives in the launcher's tool-less claude box; a Claude-harness session on OpenRouter calls
  the gateway with its sandbox token. The last exception (owner, 2026-12-07; legacy engine-claude parity): a session on the
  owner's Claude plan, opt-in by choosing Claude as the model provider, gets that login folder mounted read-write at
  `/claude-login`, so the unmodified CLI calls Anthropic and refreshes the login itself; so does an agent's run on the plan
  (Claude Code in its computer, legacy engine-claude). Its shell can read the login. AidenHQ code never reads, relays or
  refreshes it; no other box mounts it, nor a session or agent run whose task holds code from outside the repository.
  A CI runner (the launcher's `runner` kind) is handed one org's one-hour runner registration token, minted by the kernel as the
  owner, as a file copied into the fresh container before it starts and deleted by its entrypoint before it registers: never in
  argv, env, a label or a mount, and never to a box (legacy ci-runner parity).
  Enforced by: `core/test/flows/sandbox-gateway.test.ts`, `core/test/flows/code-push.test.ts`, `core/test/sandbox/runner.test.ts`, `core/test/sandbox/launcher-runner.test.ts`,
  `core/test/flows/claude-argv.test.ts`, `core/test/flows/plan-session.test.ts`, `core/test/sandbox/launcher.test.ts`,
  `core/image/claude-check.ts`, `core/modules/design/test/design.test.ts`. See ADR 0022.
- **[R:core.repo-declares-computer]** A repo's coding environment and evidence are declared in its own
  `.aidenhq/computer.yaml`, read at launch from the default-branch head; the core assumes no repo, toolchain or host.
  Enforced by: `core/test/flows/sandbox-decide.test.ts`, `core/test/sandbox/code-session.test.ts`.
- **[R:core.evidence-bound]** A coding session is `done` only when every check its repo declares ran at the final head
  on a clean tree and passed; missing evidence never passes, and the caller cannot narrow the declared set. Enforced by:
  `core/test/flows/sandbox-decide.test.ts`.
- **[R:core.board-contract]** Every Board API route is one `Route` in `core/src/board`, with a Zod input and output in
  `core/src/board/contract.ts`; the gate parses both and returns a refusal whole (`{ code, why, subject?, value?, rev? }`)
  at its status. Each credential keeps its own check: the session cookie (plus the JSON and same-origin check on
  mutations), the owner MCP's bearer for `/mcp` only, the paired device key, or a route's own single-use state. Reads are
  SQL over the core tables; every write goes through its owning entry (`work`, `writes`, `settings`, `identity`). The
  owner MCP's tools are adapters over those routes (`via: "mcp"`), and every string they return that the kernel can't
  prove its own is fenced. The web imports only the contract, type-only (dependency-cruiser `web-contract-only`).
  Enforced by: `core/test/flows/board-auth.test.ts`, `core/test/flows/board-api.test.ts`,
  `core/test/flows/owner-mcp.test.ts`.
- **[R:core.live-updates]** The Board's live view is one SSE stream per tab relaying `events.log` positions as view
  names (ids only), from one `LISTEN events` per process. A reconnect resumes from `Last-Event-ID`; a pruned gap or an id
  past the head sends `reset` and the client refetches. A stream ends when its session does. Live chat text is a second,
  per-task stream; the journaled reply is the final rendering. Enforced by: `core/test/flows/board-sse.test.ts`.
- **[R:core.page-sandbox]** A module page is served only in the sandboxed frame with the exact CSP in
  `core/src/board/pages.ts`, and calls only the tools its page declares; a page's write or destructive tool is
  an owner write with a receipt, and a page's settings proposal is inert until the owner saves it, limited to the page's
  own keys. Enforced by: `core/test/flows/board-pages.test.ts`.
- **[R:core.connection-status]** A connection's status lives in one row of `core.connections`, written only by
  `reportStatus` (which appends `connection.status`), and "what to do" is derived once by the pure `connectionView`. Every
  surface (Connections, the banner, Get started, the owner MCP) reads that row. Enforced by:
  `core/test/flows/connection-status.test.ts`.
- **[R:core.migration-order]** The migrator applies every unapplied migration in file-name order, even one that sorts below the
  newest applied (lanes merge in parallel), and refuses one whose applied file was edited. New migrations are named
  `core/migrations/YYYYMMDDHHMM_name.sql` (UTC, when you create the file), so two lanes never take the same name;
  `0000_baseline.sql`, the squash of every file up to core-2026.12.10.1 (ADR 0031), sorts first. A migration that needs
  another of yours takes a later minute than it. The ledger is keyed by file name. Enforced by:
  `core/test/flows/store.test.ts`, `core/test/flows/migrations.test.ts`, `core/test/updater/baseline.test.ts`.
- **[R:core.migrations-forward]** Migrations are forward-only and expand then contract. A release adds what the new code
  needs and keeps reading the old shape; dropping or rewriting a column, table or value lands only in a later release, after
  a release that no longer reads it. The one exception is a source table's key, which cannot be widened beside the old one
  (the source loader refuses a changed key): its migration rewrites it before the new declaration loads, guarded with
  `to_regclass` and run per `core.source_schemas` row, so a release before it cannot write that table again
  (`202612101930_google_docs_account.sql`, `src_docs.doc` by account). No migration edits or deletes an applied file. A squash into a baseline lands only in
  a required stop release ([R:core.release-stops]), so every host runs the squashed files before it.
- **[R:core.release-stops]** A required stop is a core release that a promoted release names as `min_from`. Every release the
  stable channel (`core/stable.json` in the distro) lists, its `newest` and each stop, keeps its GitHub release, assets and
  images; a stop keeps them forever. No prune, retention job or registry policy may delete them. Other cuts may be pruned.
- **[R:core.parts-opt-in]** The Board, the apps, the cutover and the code part (computers, code sessions, pushes, checks,
  CI runners) are optional parts, handed to the runtime as values (`parts: { board, apps, cutover, code }`; the loop comes as
  `loop`); `core/src/runtime/index.ts` and `core/test/fixture.ts` import them, the sandbox and the loop as types only, so a
  flow's import graph reaches only the parts it boots. Enforced by: dependency-cruiser `parts-opt-in`.
