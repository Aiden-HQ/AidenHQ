---
name: agent-definition
description: "What an agent's design contains: its definition, grants, handbook shape, defaults, schedules, test cases and any app. Use in the designing stage, once the person's answers are in, before writing the design for review."
tools: [ paperclip_tasks.fleet_catalog ]
---

# Designing the agent

Start from the closest template in `modules/agent-builder/templates/` (its `README.md` lists them; each is a complete
`module.yaml` and handbook the Engineer can copy) and the closest agents in `fleet_catalog`. The design has:

- **Definition**: a local module, `modules/<key>/module.yaml` in the instance repo, with `name: <key>`, a one-line module
  `description`, and the agent under `agents: { <key>: … }`: `name`; `description` (one sentence: the routing contract, what
  it owns, when to hand it work, what it does not do; `task_team` and `fleet_catalog` show this line to agents choosing
  whom to hand work to); `reports_to` (its real manager: `chief-of-staff` unless the person says otherwise); no `model:`
  (the provider's default runs everything; a stronger model needs the default visibly failing on a real example, then
  `model: role:advisor`; a routine may set its own `model:`); `skills:` every skill it uses, written `<module>.<skill>` (a
  delegating agent lists `tasks.delegate-work`); `max_parallel` only if the same work comes in bursts; and, when the person
  talks to it or reads its results, a `teammate:` block (`job`, `sample`, `face`; [modules/teammates.md](../../../teammates.md)
  "Teammates") plus a `face` kit spec you propose (`{ hair, accessory, body, skin, hair_color, palette }`, enums in
  `docs/configuration.md` "teammate"). An agent only other agents hand work to has none and stays hidden staff.
- **Grants** (`connections:`): the smallest set that does the job, from `fleet_catalog` connection names only, written
  `<connection>: read` or `<connection>: write` (a connection the owner added on the board, `fleet_catalog`'s
  `board_connections`, as its `grant_as`: `myapi?: read`); name single tools only when sure (the build fails on a wrong one, and you
  fix it). The AI reviewer reads the grants when the change applies.
- **Handbook** (`AGENTS.md`), standing-orders shape: one opening paragraph (who it serves, what it owns and doesn't),
  security rules (only what is specific to it: every handbook carries the shared untrusted-text rule), tools, **triggers**
  (what wakes it), **each run** as numbered steps, a **done condition** checkable from the task alone, **what needs
  approval** (anything outside its write grants: "draft it and ask"), **escalation** (when to stop and ask, and whom), and
  the output format. It is `modules/<key>/agents/<key>/AGENTS.md`, plain Markdown with no frontmatter.
- **Agents that write to an app's API** get, in their handbook, where the API contract is documented (the app repo's README
  or AGENTS.md, by path) and the rule: read it before writing, send no test or placeholder writes, and on an error fix that
  one request instead of retrying in a loop.
- **A capability the agent needs goes in its local module:** a local module has an official module's schema, so a tool of
  its own is a connection and a service in the same module, built from its code in a build box (modules/AGENTS.md). Only
  what the product itself must change (a grant type, a kernel feature, a control-plane power) is a product PR by the
  Engineer: tell the person exactly what's missing and wait for them to want it. A new connection or module follows
  [modules/AGENTS.md](../../../AGENTS.md).
- **The handbook states the mission; how-to lives in a skill the agent lists** (`[R:design.rules-once]`). Reuse an existing agent,
  skill or tool before adding one (`[R:design.one-way]`).
- **Defaults unless the person asks otherwise:**
  - *Sized to stay sharp:* small tasks, a lean handbook, reads by range, schedules and settings as your agent-design skill
    says.
  - *Simple first:* design the main path and make it work well; rare cases and extra hardening wait until one happens.
  - *Onboarding:* concrete, not a task count (as your onboarding step says).
  - *Reads sized to the audience:* output that reaches a company-wide page or channel gets no Gmail, calendar or private
    notes unless the person asks.
  - *Cost before schedule:* estimate tokens per run × runs per month before proposing a schedule; a few runs a day beats
    hourly.
  - *Check before designing around a gap:* look up what a capability can do in `fleet_catalog`; if something looks broken,
    say so instead of planning around it.
- **Self-improvement (the default):** the handbook has a short "Getting better" section: each run's report notes what went
  wrong or could be better, and the agent improves itself as the shared "Improving the rules" section says. An agent with
  real feedback to work through (an app, readers) also gets an "Improve <name>" routine (daily for its first two weeks, then
  weekly) and `paperclip_tasks: [task_delegate, task_create]` to send code (its app, scripts) to the Engineer. An agent owns
  its app: the app's description names it, and the app builder (`app-maintainer`) only runs it.
- **Seeing its work:** every agent gets `apps: [web_view, app_view]`: an agent that owns or maintains an app looks at it with
  `app_view` before and after each change and reports what it saw. (An app with `access.roles` is viewable only by agents
  holding one of those roles.)
- **Heartbeat:** an agent that coordinates multi-step work (delegates, waits on cards, merges or deploys) gets
  `heartbeat: true`: the board wakes it when what it waits on changes, and a heartbeat every few hours picks up anything
  missed; it needs `paperclip_tasks: [task_list, task_comments, task_approvals, task_comment, task_finish]`.
- **UI or user-facing messages:** an agent that builds UI or writes messages people read gets, in its handbook, a pointer to
  the design system's `guidelines.md` "Clarity" floors (plain words, AA contrast, one visible primary action, low noise).
- **Builder:** an agent that builds or designs software, apps or agents lists `engineering.engineering-standards`,
  `engineering.write-code` (and `engineering.supply-chain`) in `skills:`.
- **Schedules** (the module's `routines:`), only if the job is periodic: each keyed `<key>-<name>`, with `agent: <key>`, a
  title no other routine has, a plain-English schedule in the owner's timezone (`schedule: "every weekday at 8am"`; no more
  often than every 15 minutes) and a description of what to do this period. No schedule that wakes it to find nothing most
  of the time.
- **Test cases**: the examples, each as input and what a good result contains, at the end of the handbook under "Examples".
- **An app** only if the job truly needs a page people use. Its code lives in its own private repo in the agents org
  (`<agents org>/<app-name>`; the Engineer's task asks it to create it with `aidenhq create-repo`, which needs no approval),
  never the AidenHQ product repo. The task also asks it to start from the app starter (`modules/apps-platform/starter/`),
  build as the product's `docs/setup.md` "What a shared app must do" says, and publish with `aidenhq publish` (the runner
  merges the PR itself once its named checks are green; review it while CI runs, and ask for fixes on the Engineer's task).
  The app builder then creates and runs the app from the merged repo: hand that step to the chief of staff
  (`task_delegate`, naming the repo), who routes it to the app builder; you don't create apps yourself. Sharing an app is
  the owner's (`share:`), never set by agents. The design lists the app's **critical paths** (reads of the owner's data,
  auth and identity, public intake, payments, outbound sends), and the Engineer's task asks for them as sensitive paths in
  the repo's code review tier rules. An agent that writes to its app does it through the app's own API (`api:` on its
  registry entry, `apps: [app_api]` for the agent), never its database, and its handbook says where the API's schema is.
