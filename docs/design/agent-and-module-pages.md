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

## Add-ons

`#/agents/add?view=installed` lists the installed modules with one search: name, state, what it brings, why it can't be turned
off, and one action; a row opens the module page. Turning a module on or off is live, with Undo; its dialog lists what stops and
what stays, and is refused when another installed module requires it. A module's connections that need the owner (Set up,
Connect, Reconnect) show on its row and are finished on the Connections door. What else can be added is on Browse
(`#/agents/add`): what the owner's marketplaces list that isn't installed; Install adds one at the commit the marketplace pins,
turned on. A banner links to a newer version or a security advisory.

### Module page

`#/agents/modules/<name>[/contents|settings|changes]`. Header: name, version, source and tier, the one action, Turn off.
**Overview:** its agents and their ongoing work, what it may do, needs / needed by. **Contents:** agents, connections, routines,
apps, shared prompts. **Settings:** its `settings:` fields with defaults. **Changes:** past changes, with revert.
