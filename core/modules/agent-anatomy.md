# Agent anatomy

Read this before writing or changing an agent, skill, routine or prompt.

## Writing guidance

Guidance is a few carrots: how we like to work and what we want to happen. The agent makes the decisions. Write short points that say what we want, plainly. Models are smart: a procedure or checklist turns into mandatory work and makes results worse.

A line earns its place when a smart newcomer couldn't know it: our tools, our taste, what done means. A hard limit earns it when the harm is irreversible and code can't stop it.

| True of | Home |
|---|---|
| the system | code: a tool's result, error or description |
| one repository | its `AGENTS.md` |
| one company or person | a local module, instance rules or a setting |
| a kind of work | one skill, in the module that owns the subject |
| one agent | its handbook: mission, what good looks like, done |

## Parts

- `manifest.yaml` declares the agents, routines, connections and grants; `agents/<key>/AGENTS.md` is a handbook; `skills/<name>/SKILL.md` is a skill.
- An agent grants a connection as `connection: read|write|[tools]`. `read_only: true` limits every connection it holds to read tools (the built-in `core` tools stay); naming a writing tool refuses the module.
- **Skills.** Each agent lists what it uses in `skills:`, as `<module>.<skill>`; the owner's every-agent list (Settings, Skills) is added to it. A skill declares the connection tools it calls in its frontmatter (`tools: [ <connection>.<tool> ]`), and an agent listing it without a grant for each refuses the module. The every-agent list is not checked: an agent there without the grant has the calls refused.
- Moving work between agents changes their `skills:` and grants; the skill text stays put.
- A skill, prompt or doc agents must read stays under 10,000 characters; detail goes in a reference file it links.
- `<!-- runs: task routine -->` on a handbook section keeps it to those run types.

## Routines

- **Scheduled work is a declared routine, never a service clock:** `schedules: [{ schedule: "0 8 * * 1-5", timezone: "${settings.timezone}", label }]`, one five-field cron line each (a date no month has is refused). The kernel runs the clock, so it runs while the module's service is down. A service runs its own scheduler only for many dynamic slots a fixed routine can't express.
- An official module's routine declaring `status: paused` starts paused until switched on; a local module's routines start active. `needs: [<connection>]` (`name?` when optional) holds it until that connection is ready. The owner's Resume/Pause is on/off; `overrides.routines.<key>.schedules` changes the time.
- `${settings.<key>}` in a `description` carries the owner's own instructions into the run. `{{date}}` (the slot's day in its zone), `{{timestamp}}` (when filed) and `{{slot}}` are filled too.
- `catch_up` says what happens when several slots are due at once: `each` (default) runs one per slot, `latest` only the newest, `none` only one on time.
- **Events:** `event: <selector>` (`connection`, `resource`, `kind`, `author`, `label`, `contains`, `bot`, `data`, as a module's `subscribes:`). Without a schedule it runs as events arrive; with `schedules` it reads on schedule, or also live with `wake: live`. Events arrive as inputs on the routine's standing task and are acknowledged when the run finishes. A connection adds a kind with `events: { kinds: [...] }` and logs the vendor event from its service.
- `after_connect: <connection>` also runs a routine once when that connection first connects.
- **Recipes** (a `recipe:` block): a module that is one routine on an existing agent. `recipe.uses` lists every tool the run calls, and it gets only those; `recipe.needs` names the connections its slots wait on; `recipe.web_search: true` adds search; `recipe.group` and `recipe.sample` are its Library grouping and a sample of what it sends.

## Output: one path per run type

- An owner's chat or task: the final message is the reply, on the channel they wrote from.
- A summoned task: the final message is posted, signed, in the conversation that summoned it, never to the owner's own channel; a source with no reply tool keeps it on the task.
- A routine or delegated task: a report on its task; the owner hears only through `notify`. A scheduled routine with `report: chat` posts its final message once in its agent's chat with the owner.
- A fast-lane chat: the reply on the agent's chat task, or `core__notify` from a background run.
- A run with nothing to say ends with exactly `NO_REPLY`.

A new run type names its one path here and in code.

## Memory, self-change, sharing

- Memory is the kernel's, one set per agent; neither repo holds memory files. Tools: `memory_note` (`replaces` corrects a fact), `memory_forget`, `memory_read`.
- `self_change` writes only the caller's own rules, with Undo. A module agent's rules are seeded from the instance repository's `agents/<key>.md` (a local pin's own `rules/<key>.md`); a saved change stays live and Reset returns to the seed. Skills, skill lists and routines change through `library_change`, which is reviewed.
- The owner can publish a local module (`github.publish_module`): manifest, handbooks, skills and code go out, memory never.
