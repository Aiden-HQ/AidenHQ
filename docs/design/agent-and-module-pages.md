# Agent and module pages

An owner sees and changes everything about an agent or a module from the board, without editing files: what it is, what it
works on, its settings, its handbook, and a way to talk to it. One page per agent and per module, linked both ways; one place
per thing. Code: `core/web/src` (`AgentPage.tsx`, `AgentSettings.tsx`, `AgentHandbook.tsx`, `AgentGrants.tsx`,
`AgentActivity.tsx`, `Team.tsx`, `Add.tsx`, `ModulePage.tsx`).

## Rules that bind

- **No second editor for a value** (caps are not editable on two pages), no pending value shown as if live, no owner text
  silently rewritten on its way in, and no capped list presented as an agent's complete history.
- **Every edit is a setting saved at once** through the one revision API, with "Saved · Undo" on the receipt
  ([ADR 0005](../adr/0005-settings-live-rows.md)). Board routes need a signed-in admin. Reuse the board's kit
  ([board-ui.md](board-ui.md)): no new visual language.

## Team (`#/agents`)

A card per teammate, then "Behind the scenes": the table (Now / Next / Last) of every agent, whose row expansion is a quick look
with **Open page** and Chat.

## Agent page

`#/agents/all/<key>[/activity|handbook|settings]`. Header: avatar, name, status, what it does, source, model and effort, reports
to; action Chat (a teammate only), and a menu to Pause/Resume (or pause and stop it now).

- **Overview:** needs you, ongoing and past tasks (paged, filterable); each task opens the drawer, where the owner talks to the
  agent about that work.
- **Activity:** its jobs newest first, with what woke them, cost and the writes they filed.
- **Handbook:** Your rules, the handbook it works from, its memory (read-only) and History. Text is saved at once; Reset returns
  it to what its module ships.
- **Settings:** what it can use, by product name, with "Add access" and the exact tools one level down (a drawer); who may ask
  it; routines (schedule, pause, model); model, effort, jobs at once, how it is described, details and recent changes.

Pause is a setting (`enabled`), so Undo resumes; Pause and stop now also stops every running attempt.

## An agent from one sentence

"Make me a bot that tells me every morning which tickets nobody has picked up", said to the chief of staff (or typed on Add, which opens
that chat with it), makes an agent at once: no form, no design. Skill `look-first` (`core/modules/tasks/skills/`) owns the choice of path; the
tool is `code.agent_new` (`core/src/sandbox/simple-agent.ts`), on the same review, landing and pin as `library_change` (`propose.ts`).

- **It only reads.** The tool takes a job, an instruction, the connections it reads, an optional schedule and an optional name; there is no
  field for a write, code, an app or a page. The module it renders says `read_only: true`, and the loader gives such an agent the read tools of
  its connections and nothing else, default grants included (`seedGrants`, `core/src/modhost/declarations.ts`). A write granted to it any other way counts for nothing
  (`toolFacts`, `core/src/policy/authorize.ts`), and saving one on its page is refused with why. It can still write to the owner and keep its memory.
  One that reads a connection has the web off (`web_search: disabled`), so nothing it reads can send the owner's data out, unless the job itself
  needs the web: then `reads` names `web` too, and the introduction says so.
- **Whose word.** Only a run that answers the owner's own message, with nobody else's words in it, makes one (`needs_owner` and
  `askedInRun`); a run a schedule started never does. Their message passed on word for word to another agent's chat (the Architect's) counts as
  the message they wrote, for two hours. One message makes one agent, however often it is delivered.
- **Its name** is picked from the job and free here, unless the owner gave one; nothing that exists is taken over. Its face is drawn from its key.
- **First run:** as soon as what it reads is connected (`after_connect`), so at once when it is. Until then the chief of staff shows the Connect card.
  Results land in its own chat (`report: chat`).
- **When it fails** (the review says no, or the module can't be put on), nobody joins the team and the chief of staff says why.
- **More for it later** is the Agent Architect's change to the same module under the same key, so its chat, memory and history stay.
- **Delete it:** its module is turned off, as any other.

## Add-ons

`#/agents/add?view=installed` lists the installed modules with one search: name, state, what it brings, why it can't be turned
off, and one action; a row opens the module page. Turning a module on or off is live, with Undo; its dialog lists what stops and
what stays, and is refused when another installed module requires it. A module's connections that need the owner (Set up,
Connect, Reconnect) show on its row and are finished on the Connections door. What else can be added is on Browse
(`#/agents/add`): what the owner's marketplaces list that isn't installed; Add installs one, after a confirm step that says it runs the source's code, at the commit the marketplace pins,
turned on. A banner links to a newer version or a security advisory.

### Module page

`#/agents/modules/<name>[/contents|settings|changes]`. Header: name, version, source and tier, the one action, Turn off.
**Overview:** its agents and their ongoing work, what it may do, needs / needed by. **Contents:** agents, connections, routines,
apps, shared prompts. **Settings:** its `settings:` fields with defaults. **Changes:** past changes, with revert.
