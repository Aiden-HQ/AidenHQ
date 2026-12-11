# Agent anatomy

Part of the modules' `AGENTS.md` (building a module). Read this before changing an agent, skill, routine or memory.

- **Parts.** `manifest.yaml` declares the agents, routines, connections and grants. `agents/<key>/AGENTS.md` is the mission
  only; `skills/<name>/SKILL.md` is the how-to. An agent grants a connection as `connection: read|write|[tools]`.
- **Skills.** Each agent lists every skill it uses in `skills:`; the effective list is
  `(skills ∪ overrides.all.skills.add ∪ overrides.agents.<key>.skills.add) − overrides.agents.<key>.skills.remove`.
  `overrides.all.skills.add` is the owner's every-agent list (Settings → Skills): a kit every agent gets, its own
  description saying when it applies; a per-agent `remove` wins. One that calls connection tools fails compile naming it
  unless every agent holds them.
  A skill that calls connection tools declares them in its SKILL.md frontmatter (`tools: [ <connection>.<tool> ]`); compile
  fails for an agent that lists the skill without a grant reaching each.
- **Teammates.** See "Teammates" below.
- **Moving work between agents** changes both agents' `skills:` lists and grants. The skill text stays where it is.
- **Routines** run on a schedule or on events (and, with `after_connect: <connection>`, once when that connection first connects): `event: <selector>` (`connection`, `resource`, `kind`, `author`, `label`,
  `contains`, `bot`, `data`; the same selector a module's `subscribes:` uses). A routine with `event` and no schedule is live
  (a run starts as events arrive); `event` with `schedules` reads on its schedule, or also live with `wake: live`. The run reads
  its events with `routine_events`, page by page, and acknowledges each page it finished with `ack` (the kernel's `events.ts` cuts
  the range). A connection adds an event kind by listing it in its `events: { kinds: [...] }` (`core/modules/slack/manifest.yaml`) and
  mapping the vendor event to a logged event in its service (slack-live `map.ts` `toSourceEvent`, which sends the owner's
  `reaction_added` and `reaction_removed` for the task emoji); a routine's `kind` then names it.
- **Recipes** (`kind: recipe`, core/AGENTS.md): a module that is one routine on an existing agent, whose
  description is the run's instructions. Its `uses` lists every tool the run calls; the kernel gives the run only those.
- **Scheduled work is a declared routine, never a service clock.** A module that runs something on a schedule declares a
  routine in manifest.yaml: `schedules: [{ schedule: "0 8 * * 1-5", timezone: "${settings.timezone}", label }]`. Each schedule is
  one five-field cron line (a date no month has is refused); a routine that needs several lines lists several schedules.
  The kernel runs the clock, so the run happens even while the module's service is down.
  - A schedule the owner switches on starts `status: paused`. A routine whose work needs a connection declares
    `needs: [<connection>]` (`name?` when the connection is optional): its schedules wait until that connection is ready (docs/design/featureful-start.md). On/off is the routine's live Resume/Pause, and the time is the `overrides.routines.<key>.schedules` field.
  - User-written instructions reach the run through `${settings.<key>}` in the routine's `description`.
  - Limits such as "at most N a night" go in that prompt or the skill, not in a code counter.
  - A service runs its own scheduler only for many dynamic slots that one fixed routine can't express: server-manager's
    per-machine windows, design's always-on passes per app.
- **One output path per run type.** A run's words go to one place, and code routes them:
  - an owner's chat or task: the final message is the reply, relayed to the channel the owner wrote from
    (`kernel/src/relay.ts`);
  - a summoned task: its final message is its reply in the conversation it was summoned in, posted through the source's signed
    `summon.reply` tool (`src/work/attempt.ts` `conversationReply`), and never reaches the owner's own channel; a source with no
    reply tool keeps it on the task; the owner's own summons on a chat source (no entry) are chats answered the same way, from
    their account and signed, only where their words started the run (a chat they continue on the Board answers there), and a
    chat that came in through a bot or an app answers through its entry's notice; an email summons is answered in its thread
    (`gmail_summon_reply`: reply-all recipients frozen from the message answered, from the agent's address or the account).
    A chat source acknowledges the summons in code with 👀 on the summoning message as it is routed (`summon.react`, after
    `summon_check` unless the source declares `check: false`); the reply answers that message, or the summoner's line that stands when it
    was deleted (a source posts it without a reply-to when none stands); an answer that still does not go out is noted on the task
    and the owner is told once (`replyMissed`). A deletion or wordless revision is held with the claim and says nothing on the task;
  - a routine or delegated task: a report on its task. The owner hears of it only through `notify`;
  - a fast-lane chat: the lane's reply on the agent's chat task, or `core__notify` from a background run.

  A run with nothing to say ends with exactly `NO_REPLY` as its whole final message. Empty messages are never sent
  (`kernel/src/notify.ts`). A new run type names its one path here and in code.
- **Required reading fits under the cut.** A skill, prompt or doc agents are told to read stays under 10,000 characters;
  detail goes in a reference file it links. Compile fails for an official module's longer SKILL.md or prompt, and warns for a local or marketplace module's.
- **Designing an agent:** the agent-builder's `agent-design` skill.
- **Memory** is the kernel's, one file per agent at `data/kernel/memory/agents/<key>.json`; the repo and the instance hold
  no memory files. An agent uses `memory_note`, `memory_forget`, `memory_read` and `memory_rewrite`.
- **Self-change.** An agent edits its own handbook, skill list, `library` skills and `library` routines with `self_change`;
  each change is a Tier 1 card.
- **Sharing.** The owner publishes a local module (`github.publish_module`): its `manifest.yaml` (each agent's identity is its
  entry there, in every module), agents' `AGENTS.md`, skills and code go out, memory never (docs/design/sharing.md).

