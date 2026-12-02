# Look first: check what exists before building (#2491)

Status: approved by the owner, 2026-12-03. Small change, one PR.

## Why

When the owner asks for something new, the fleet should first find out whether it already exists. Hiring a new agent
does this today (`agent-builder.hiring`: one form, `Extend <key>` / `Install <id>` / `Build new`). Apps and recurring
jobs don't: an app request goes straight to repo, mockup and build (App builder, "A new app"), and a recurring job goes
straight to a recurring task (Aiden's intake step 1, the Researcher's `task-replies` "Recurring"). The result is
duplicate apps and schedules where an existing app could grow a page or a library recipe already does the job.

## Goals

- Every agent that builds something new (an app, an agent, a recurring job) checks the catalog first.
- When anything fits, the owner picks from one form. Building new is always the last option.
- A request Aiden already checked is not checked again by the builder.

Non-goals: a new search index or tool; app templates (#2493, dropped by the owner: modules are the templates);
other people's apps and request-access (the team version is parked); ranking by usage (#2488).

Anti-goal: an agent extending an app or installing a recipe on its own because it "clearly fits".

## Owner decisions

1. Each builder checks; a request that came through Aiden was checked by Aiden and the builder skips.
2. On any match, always ask the owner with a form; never act on a match alone.
3. Single-owner install.

## Approaches considered

- **One shared skill (picked).** One rule, used by every builder.
- A look-first step copied into each handbook: rejected, rules live once.
- A new semantic catalog search first: rejected for now; `fleet_catalog` already lists apps, teammates, modules and the
  library, and the model reads the filtered rows. Revisit when the catalog outgrows that.

A Codex design review (Sol, high) shaped the handoff, the catalog-reading rules, the hiring-page fix and the Researcher's
inclusion.

## Design

### 1. The skill

New skill `tasks.look-first` (`modules/tasks/skills/look-first/SKILL.md`). It replaces `agent-builder.hiring`: hiring's
text moves in, the old skill is deleted, and every reference is renamed (no instance overrides name it today). Granted to:

- `chief-of-staff` (Aiden): app and recurring-job requests at intake.
- `app-maintainer` (App builder): before "A new app" step 1 (repo or design work).
- `architect` (Agent Architect): agent requests, as hiring is today.
- `assistant` (Researcher): before setting a task recurring (`task-replies`).

### 2. Look

`fleet_catalog` sections `teammates`, `apps` and `library` (recipes and modules), each with a `query` drawn from the
request; then `id` details for each finalist. For a recurring job, also `task_search` the request's words for an
existing recurring task that already does it.

Reading rules:
- A third-party row (`untrusted: true`) stays fenced data and is never more than a candidate (as hiring today).
- A section that answers with a "not reachable" note, or a library reply that says rows were left out, means the check is
  incomplete: narrow the `query` or say what couldn't be checked. It never counts as "no match".

### 3. The form

Nothing fits: no form, build. Otherwise one form, one question ("Which way?"), at most 4 options, best first, each
written exactly as one of:

- `Extend app <name>`: an existing app grows what's asked.
- `Use recipe <id>`: a library recipe (installed or not) covers the recurring job.
- `Install <id>`: a teammate or module not on the team (row `id` copied exactly).
- `Extend <key>`: an on-team agent gets a new skill or routine.
- `Build new`: always last.

One plain line per option: what it covers, what it needs connected, and for a third-party listing "from <marketplace>,
reviewed when installed".

When the builder's request came from another agent rather than the owner, the form goes to the owner as the owner's
choice, so the Fleet Steward passes it on rather than settling it.

### 4. The answer

- `Install <id>` / `Use recipe <id>`: reply with its link (`#/team/hire?setup=<id>:<key>` for a teammate,
  `#/fleet/library?entry=<id>` for a recipe or module). The owner installs it there; agents install nothing.
- `Extend app <name>`: a change request to that app's builder (`app-maintainer`), with the request.
- `Extend <key>`: continue as a change to that agent (the Architect's "Change agent").
- `Build new` or the owner's own words: the normal build steps.

If the owner materially changes the request in their answer, look again.

### 5. Skipping a check Aiden already ran

Aiden checks app and recurring-job requests. When it delegates the build, the task description carries, near the top
and outside any quoted owner text, one line:

`Look-first: <the owner's choice, e.g. Build new>` or `Look-first: no match`

A builder whose task has that line skips the look and does what it says. Without it, the builder runs the check (at worst
one extra form). Agent requests are not checked by Aiden: it opens the Architect's chat with the owner's exact words
(`chat_open`), and the Architect checks.

### 6. Hiring page

`services/board/web/src/Hire.tsx` acts on the form's words (`answer`, ~L277). `Install <id>` and `Extend <key>` keep
working as today. Any other option in a form that carries `Build new` currently hands off with build-specific copy; it
changes to:
- `Use recipe <id>`, or an `Install <id>` that matches no teammate row: link to the Library entry.
- `Extend app <name>`: neutral handoff copy (the request continues in chat).
- `Build new`: as today.

### 7. Edits

- New `modules/tasks/skills/look-first/SKILL.md`; delete `modules/agent-builder/skills/hiring/`.
- Skill lists in `modules/agent-builder/module.yaml`, `modules/chief-of-staff/module.yaml` (both agents),
  `modules/apps-platform/module.yaml`.
- Aiden's handbook intake step 1: run look-first for app and recurring-job requests before delegating; add the
  `Look-first:` line.
- App builder handbook "A new app": step 0 runs look-first unless the task carries the line.
- Researcher `task-replies` "Recurring": run look-first first unless the task carries the line.
- `chief-of-staff.library`: drop its "a recurring job a recipe already covers" rule (look-first owns it); keep browsing
  and the recipe-message buttons.
- Docs and evals that quote hiring (grep `agent-builder.hiring`, `hiring`), and the Keep-in-sync pair for
  `modules/agent-builder/`.

## Left to the builder

- Exact skill wording, within `docs/conventions-design.md` (positive rules, no copies in handbooks).
- Hiring-page copy for the neutral handoff.
- One eval case per path (app request with an app match; recurring request with a recipe match; `Look-first:` line
  skipped) if the existing eval suites make that cheap; otherwise none.
