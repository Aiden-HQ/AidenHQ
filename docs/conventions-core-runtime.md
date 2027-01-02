# Conventions: core, runtime

The core's rules for tool policy and delivery, the model request and the agent loop. Read it with [conventions-code.md](conventions-code.md) (rule ids and how to
cite them) for any change under `core/` that touches them; the other areas are `conventions-core-*.md`.

- **[R:core.parts-opt-in]** MUST: the Board, the apps and the code part (computers, agent runs, pushes, checks,
  CI runners) are optional parts, handed to the runtime as values (`parts: { board, apps, code }`; the loop comes as
  `loop`); `core/src/runtime/index.ts` and `core/test/fixture.ts` import them, the sandbox and the loop as types only, so a
  flow's import graph reaches only the parts it boots. Enforced by: dependency-cruiser `parts-opt-in`.
- **[R:core.policy-one-check]** MUST: every tool call goes through `policy.authorize`, the only caller of `check`, inside the
  transaction that acts on it: fence and assignment, then the grant, then owner authority, then spend, all read fresh from
  the attempt, task, agent, grant, tool and spend rows. A write rechecks at its intent and again at its claim; a read's
  result is released only if authority still holds after it returns. Every paid call passes the spend limits before it runs:
  the install's day and month limits (summed over every workspace) and, for an attempt, its task's cap (`ModelStep`,
  `billedCall`, `reserveKeyed`, `chargeChild`). A limit counts money spent only and nothing is reserved in advance; a call
  refused before any generation started settles at zero. The day and month limits read the kernel's running total
  (`core/src/policy/meter.ts`, ADR 0032), with no lock: they may be passed by the calls in flight, and by calls started
  before the total is read again. Enforced by: `core/test/flows/policy.test.ts`, `core/test/flows/amendments.test.ts`.
- **[R:core.authority-from-sender]** MUST: authority follows the verified sender (`authorityOf`): the owner's own session, or a
  connector that attests the owner; an agent carries the authority of the attempt that acted. An attempt runs with the
  lowest authority among its inputs, a reply only lowers it, and the stored attempt row is never raised by its caller. Enforced by: `core/test/flows/policy.test.ts`.
- **[R:core.destructive-only-review]** MUST: only a destructive tool goes to review; reversible writes run with no review and no
  decision. An escalation opens a decision bound to the write's digest with a deadline, and only the owner (a session or a
  paired device) decides it. Enforced by: `core/test/flows/writes.test.ts`.
- **[R:core.signed-writes]** MUST: a tool that declares `signs` gets the agent's signature appended in code to that field (every field it lists: a `[]` path such as `comments[].body` signs each list item) before
  the digest is taken, so review, the owner's decision and the vendor see the same text; empty text is refused. The footer is written in the text format the tool declares (`sends.<tool>.sign_as`: `markdown` by default, `plain` for plain-text mail, `mrkdwn` for a vendor field in Slack's own markup), so its link renders in that channel and the module never rewrites signed text. Enforced by: `core/test/flows/writes.test.ts`, `core/test/flows/signature-formats.test.ts`.
- **[R:core.delivery-unknown]** MUST: a write is an intent row under its effect key, then one claim to `sending`, then the vendor
  call. A process that dies after the claim leaves the write `unknown` unless the executor's `status` proves the outcome;
  a claim no run will replay (any origin) is reconciled once it is older than any vendor call, and a retry that is not
  the claim's own run leaves a recent claim alone. Nothing replays a request that may have taken effect, and the same
  call a box makes again while its first is still `sending` is refused (`in_flight`), never sent. `unknown` is settled by
  the owning module's proof (`hook:status`), by the owning agent (`delivered` only) citing a read-back its own run made after the
  write became unknown on the write's connection and account, one result record holding the write's own text, its target and a
  message time at or after the write, or by the owner. Checks follow the write's own backoff from `unknown_at` until proof,
  `unsupported` or 7 days; background checks of an attempt's write only observe. A write sent under a tool declared `visibility: workspace` (its visibility recorded on the write, so a later module revision cannot reclassify it)
  is never escalated to the owner: checks ending or an agent's `unverifiable` leaves it `unknown`, unconfirmed, and out of the
  delivery cards. A write already `unknown` when its install took
  those checks is closed unverified at the upgrade (`closed_at`), asking no agent and no owner. The proof may resume only the approved suffix of the stored plan once it
  identifies the landed prefix and the recorded send shows that suffix had no effect (never sent, or definitely refused), and
  settles delivered only after fresh proof; a resumed suffix that may have taken effect is not sent again. Sending a new attempt is a
  new write. A write that has not settled outlives retention, with the attempt that resolving it reads. An attempt's write
  never stays in `intent`: a review the task's or the install's spend cap refuses leaves it `refused` with the cap's words, and one
  still in `intent` an hour after its run ended, with no decision, no self-task and no live run of its item, is refused by the
  reconciler (`core/test/flows/writes.test.ts`). A write owned by an attempt that ends `failed` at the vendor tells its task's
  requester once per delegated run (one notice per task and attempt; `child.failed`, key `write-failed:<task>:<attempt>`,
  or `write-failed:<write>` when the write has no attempt, naming the tool in the notice title and body, saying the action did
  not happen, with the vendor's reason unless a request policy binds the write), except a conversation reply (its own reply path
  reports it) and a routed send's first leg that failed `unreached` while a fallback write owns the outcome; a refused or absent
  fallback reports that first leg once. A later vendor proof that an `unknown` write failed tells the requester then, unless that
  run was already told; `refused`, `cancelled` and unresolved `unknown` delivery tell no one this way. The owner is notified only for a task they asked
  for (a chat, or one they or a connector filed); where the owner is merely the fallback requester, nobody is paged: the
  write's agent already has the result, or, when its run ended before the result came, gets it as a `write.failed`
  input.
  Enforced by: `core/test/restart/gate-*.test.ts`, `core/test/flows/amendments.test.ts`.
- **[R:core.zdr-one-builder]** MUST: one provider-neutral builder, `models` `buildRequest`, makes every model request body,
  for every caller; a provider's `send` only finishes that body for its vendor. The routing every OpenRouter body carries
  is one value, `models` `ZDR_ROUTING` (`{ zdr: true }`), to which a private call (`TurnRequest.private`, and speech) adds the
  hosts that keep nothing at all (`pinnedRouting`): the OpenRouter provider writes it last, and the sandbox gateway,
  which passes a box's harness requests through unbuilt, overwrites any `provider` the box sent with it (adding only the
  upstreams its run learned to avoid). Enforced by: `core/test/flows/models.test.ts`, `core/test/flows/providers.test.ts`,
  `core/test/flows/gateway-model.test.ts`.
- **[R:core.stable-prefix]** SHOULD: a model request's prefix is byte-stable per agent: the rules and loop (or chat) prompt, the
  `first` module prompts, the handbook, the other module prompts that apply, the skills index and the tools sorted by
  name, each sorted in byte order. Everything that varies (the time, memory, the task, the thread, the inputs) follows as
  input items. Enforced by: `core/test/flows/context.test.ts`.
- **[R:core.context-per-item]** MUST: a work item's context is written by its first attempt (`core.contexts`: the time it
  was rendered at, its prefix stored once per distinct text in `core.context_prefixes`), and every later attempt of the item
  sends that prefix and renders its input as of that time while the tools it is offered are unchanged: a changed handbook,
  prompt or memory never alters a retried item. When a new attempt finds the tools `loadContext` would offer differ from
  the persisted set (after grant, scope, read-only, core-tool and drift filtering), the item's context is rendered again;
  a still-running agent box keeps the context its thread started with. Grants are rechecked when a tool runs, and the
  tools offered are the persisted list less those of a connection that needs connecting or is disabled at that read, so a reconnect brings them back.
  Enforced by: `core/test/flows/context.test.ts`.
- **[R:core.fence-untrusted]** MUST: only the owner principal's words reach the model as user turns. Everything else goes in
  a labelled `fence` block: an agent's comment (whatever authority it carries), a notice, connector input, a fenced
  tool's result, and the task and parent text (hidden comments stripped, at most 12,000 characters). Enforced by:
  `core/test/flows/context.test.ts`.
- **[R:core.loop-steps]** MUST: the agent loop is the attempt body. Every effect sits in a durable step or behind an effect-key
  claim. The reply and the own-task close are committed by `finish`. A child wakes its requester when it really closes,
  whoever closes it (`child.done`, once per close, from `close`; a requester still blocked on other open tasks keeps it owed
  until its last blocker closes), when its work parks (`child.failed`, once per parked item) or when it asks something
  (`child.needs`). A reply (or silent note) from a child that stays open wakes no one: a later close or failure carries what
  it said before (`earlier`; `child.done` also carries the answer that closed it). Streamed text is an in-memory preview,
  never a record.
  Enforced by: `core/test/flows/loop.test.ts`, `core/test/flows/amendments.test.ts`, `core/test/flows/work.test.ts`.
- **[R:core.strict-output]** MUST: model output is parsed strictly and never repaired. A call's arguments go through its
  tool's `input_schema`; a bad call gets a typed `error:` result, and a bad final gets one corrective user turn. After a
  tool turn, the history holds the model's own output items, then one `function_call_output` per `call_id`, in the same
  order. Three malformed turns in a row fail the attempt, and the receipt still settles. Enforced by:
  `core/test/flows/loop.test.ts`.
- **[R:core.no-chat-suspension]** MUST: a chat task never waits on a timer, a decision or a delivery. A reminder is a timed
  wake (`core.wakes`) that runs the agent again on its task, and one set in the chat follows the chat across a rollover; each wake's
  life is in the event log (`wake.set`, `wake.fired`, `wake.dropped` with why: the task closed, was reassigned or is gone);
  checks are self-tasks with `due`, and destructive tools are not offered there, but for one that takes only the owner's own request
  (`needs_owner`: making an agent), whose review is seconds. Each such call and each send detaches an unknown delivery, or an
  escalated one, to a self-task. The chat waits only on the owner's own reply to `ask` and on a plan-limit pause.
  Enforced by: `core/test/flows/chat.test.ts`.
- **[R:core.evals-on-recorded-tasks]** SHOULD: a change to a prompt file, a model pick or the loop's render cites an eval
  report on recorded tasks (`core/evals`, `bun run eval`): runs the core recorded (`core.tool_calls`), captured into the
  private fixture store and replayed on the owner's Mac with the capped eval key and OpenRouter ZDR. It matches or beats the
  recorded runs on the pass rules fixed in `core/evals/score.ts` (an agent whose module has an eval of its own, as Intake's
  items do, on that module's rules in `core/evals/modules.ts`), at 80% coverage or more; the report informs and does not
  block, and is re-run as new runs are captured. Reports hold counts only; no case text enters a repo, a log or CI. See ADR
  0020. Enforced by: `core/test/flows/evals.test.ts`, `core/test/flows/evals-intake.test.ts`.
- **[R:core.one-due-check]** MUST: kernel work that comes due with time is a step of a lane on the kernel's one due clock
  (`core/src/proc/due.ts`), its `due` select naming exactly the rows a pass would act on, never a loop that polls the database
  on its own timer. Enforced by: `core/test/flows/due-check.test.ts` (each kind runs on the check alone; an idle kernel's statements a second).
