# Agent anatomy

Read this before changing an agent, skill, routine or memory.

- **Parts.** `manifest.yaml` declares the agents, routines, connections and grants. `agents/<key>/AGENTS.md` is the mission
  only; `skills/<name>/SKILL.md` is the how-to. An agent grants a connection as `connection: read|write|[tools]`.
- **`read_only: true`** on an agent: of every connection it holds the read tools alone, whatever a default or a saved grant would add; naming a
  tool that writes refuses the module. AidenHQ's own tools (`core`) stay.
- **Skills.** Each agent lists the skills it uses in `skills:`. The owner's every-agent list (Settings → Skills,
  `overrides.all.skills.add`) is added to every agent's effective list; a kit there says when it applies.
  A skill declares the connection tools it calls in its SKILL.md frontmatter (`tools: [ <connection>.<tool> ]`). Load
  checks each skill an agent lists in its `skills:` and refuses the module if that agent lacks a grant reaching each tool
  (`checkSkillTools`, `core/src/modhost/declarations.ts`). The every-agent list is not checked at load: a tool-calling skill
  there reaches an agent without the grant, which can read the skill but has its tool calls refused.
- **Moving work between agents** changes both agents' `skills:` lists and grants. The skill text stays where it is.
- **Routines** run on a schedule or on events (and, with `after_connect: <connection>`, once when that connection first connects; `web` and `core` always are): `event: <selector>` (`connection`, `resource`, `kind`, `author`, `label`,
  `contains`, `bot`, `data`; the same selector a module's `subscribes:` uses). A routine with `event` and no schedule is live
  (a run starts as events arrive); `event` with `schedules` reads on its schedule, or also live with `wake: live`. Events
  arrive as task inputs on the routine's standing task, and are acknowledged when the run finishes. A connection adds an event
  kind by listing it in its `events: { kinds: [...] }` (`core/modules/slack/manifest.yaml`) and
  mapping the vendor event to a logged event in its service (slack-live `map.ts` `toSourceEvent`, which sends the owner's
  `reaction_added` and `reaction_removed` for the task emoji); a routine's `kind` then names it.
- **Recipes** (a `recipe:` block in the manifest): a module that is one routine on an existing agent, whose description is
  the run's instructions. `recipe.uses` lists every tool the run calls; the kernel gives the run only those. `recipe.needs`
  names the connections (or connection modules) its slots wait on, `recipe.web_search: true` adds the web search, and
  `recipe.group` and `recipe.sample` are its Library grouping and a sample of what it sends.
- **Scheduled work is a declared routine, never a service clock.** A module that runs something on a schedule declares a
  routine in manifest.yaml: `schedules: [{ schedule: "0 8 * * 1-5", timezone: "${settings.timezone}", label }]`. Each schedule is
  one five-field cron line (a date no month has is refused); a routine that needs several lines lists several schedules.
  The kernel runs the clock, so the run happens even while the module's service is down.
  - A schedule the owner switches on starts `status: paused`. A routine whose work needs a connection declares
    `needs: [<connection>]` (`name?` when the connection is optional): its schedules wait until that connection is ready (docs/design/featureful-start.md). On/off is the routine's live Resume/Pause, and the time is the `overrides.routines.<key>.schedules` field.
  - User-written instructions reach the run through `${settings.<key>}` in the routine's `description`.
  - `catch_up` says what a pass does with several slots due at once (a kernel down across them): `each` (default) files one run
    per slot, for work specific to its period (accounting); `latest` files only the newest (a digest); `none` files a slot only when
    it is on time (a reminder). The description may use `{{date}}` (the slot's day in the schedule's zone), `{{timestamp}}`
    (when the run was filed) and `{{slot}}` (the slot's time).
  - A service runs its own scheduler only for many dynamic slots that one fixed routine can't express: server-manager's
    per-machine windows, design's always-on passes per app.
- **One output path per run type.** A run's words go to one place, and code routes them:
  - an owner's chat or task: the final message is the reply, relayed to the channel the owner wrote from;
  - a summoned task: its final message is its reply in the conversation it was summoned in, posted through the source's signed
    `summon.reply` tool (`core/src/work/attempt.ts` `conversationReply`), and never reaches the owner's own channel; a source with no
    reply tool keeps it on the task; the owner's own summons on a chat source (no entry) are chats answered the same way, from
    their account and signed, only where their words started the run (a chat they continue on the Board answers there), and a
    chat that came in through a bot or an app answers through its entry's notice; an email summons is answered in its thread
    (`gmail_summon_reply`: reply-all recipients frozen from the message answered, from the agent's address or the account).
    A chat source acknowledges the summons in code with 👀 on the summoning message as it is routed (`summon.react`, after
    `summon_check` unless the source declares `check: false`). A run's final message goes out as the run ends, whatever work it handed
    out is still open; the run that work's close starts speaks again only when it has something new; the reply answers that message, or the summoner's line that stands when it
    was deleted (a source posts it without a reply-to when none stands); an answer that still does not go out is noted on the task
    and the owner is told once (`replyMissed`). A deletion or wordless revision is held with the claim and says nothing on the task;
  - a routine or delegated task: a report on its task. The owner hears of it only through `notify`;
  - a scheduled routine with `report: chat`: its agent's own chat with the owner (the run's final message, once);
  - a fast-lane chat: the lane's reply on the agent's chat task, or `core__notify` from a background run.

  A run with nothing to say ends with exactly `NO_REPLY` as its whole final message (`core/src/loop/parse.ts`). A new run
  type names its one path here and in code.
- **Required reading fits under the cut.** A skill, prompt or doc agents are told to read stays under 10,000 characters;
  detail goes in a reference file it links.
- **Designing an agent:** the agent-builder's `agent-design` skill.
- **Memory** is the kernel's: rows in Postgres (`core/src/memory`), one set per agent; the repo and the instance hold
  no memory files. An agent uses `memory_note` (with `replaces` to correct a fact), `memory_forget` and `memory_read`.
- **Self-change.** `self_change` writes only the caller's own rules (`{ kind: "rules" }`: a module agent's instance rules,
  or a hand-made agent's handbook) as a plain settings revision with Undo (`core/src/settings/executor.ts`). A module agent's
  rules seed `core.agents.rules` from the instance repository's `agents/<key>.md` (or, for a local pin, its own
  `rules/<key>.md`); a saved change stays live, and Reset returns to that seed. Skills, skill lists and routines change
  through the reviewed `code.library_change` path (`core/AGENTS.md`).
- **Sharing.** The owner publishes a local module (`github.publish_module`): its `manifest.yaml` (each agent's identity is its
  entry there, in every module), agents' `AGENTS.md`, skills and code go out, memory never (docs/design/sharing.md).

