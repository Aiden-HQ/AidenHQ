# Library, recipes and plain-English schedules (launch Group 4: Discover and extend)

Status: design, 2026-11-28. Owner decisions are marked (owner); everything else is the builder's call, marked (call).

## Why

Beta testers said "I don't know what I don't know" and had to ask how to make Aiden do something on a schedule.
Competitors win with plain-English schedules ("every weekday 8am, summarise my GitHub") and a skills registry. OpenClaw's
ClawHub listed 341+ malicious skills because publishing needed only an account; Hermes uses trust tiers. The public launch
is next week.

Success: a new user opens the library (on aidenhq.ai or in the board), sees what AidenHQ can do for them, installs a recipe
in one click, and it runs on a schedule they typed in their own words. Aiden tells them about fitting recipes without being
asked once their tools are connected.

## Goals

1. **One library** of modules and recipes, shown on aidenhq.ai and in the board, from one catalog. A recipe is a small
   module (a routine plus its instructions), so one catalog serves both.
2. **Trust tiers:** official / verified / community, with a review step before anything is verified.
3. **One-click install** from the board, with every permission shown and the serious ones highlighted.
4. **About 15 starter recipes** for the launch audience.
5. **Plain-English schedules** wherever a schedule is entered, including more often than daily (#1613), and Aiden can
   create a scheduled job from chat.

## Non-goals

- A hosted registry service, accounts, uploads, ratings, download counts or search ranking.
- Paid listings.
- Setup and install, guided connect, plan sign-in, WhatsApp and the phone app (parallel sessions own them).
- Natural-language dates for one-off reminders ("next Tuesday"): recurrence only.

## Anti-goals

- **ClawHub again:** anything listed without a review of the exact code that installs.
- **A permission card that says "nothing" for a recipe that runs as an agent with full Gmail access.**
- **A second schedule path,** or an LLM guessing a schedule. One parser, deterministic, used everywhere.
- **One click that lands on a paused routine.**

## Owner decisions (2026-11-28)

- **Publishing (owner): PR to one index repo.** Third parties list an entry by pull request to the library index. Each
  entry is a repo plus a pinned sha. Every update is a new PR with a new sha.
- **Community permissions (owner): "if we allow install, we should allow full permission."** No capability cut for
  community entries. Instead, add prominent disclaimers and warnings, and highlight every permission the entry asks for,
  the serious ones most of all.
- **Discovery (owner): Aiden suggests in chat.** There's a library page in the board, and Aiden offers two or three
  fitting recipes once, in chat, after a connection is set up. He answers "what can you do?" from the library. No Home box.
- **Minimum interval (owner): 15 minutes.**
- **Recipe scope (owner): each recipe run gets only the tools its recipe declares** (agent grants ∩ declared).
- **Verified (owner): AI audit plus a member stamp.** A deep AI security audit of the exact sha must pass, then an
  Aiden-HQ member applies the `verified` label on the index PR. That's one human look per entry version, not per install.

## What exists today (main at b4d868e40)

**Modules and marketplaces.**
- Sources: `scripts/compiler/sources.ts`. A third-party marketplace is a git repo pinned to a 40-char sha, and each entry
  is a path, a git URL or a git subdir with its own sha.
- The tier is computed, never claimed: `official` (the `aidenhq` marketplace, our `modules/`), `declared` (anything
  else) or `local` (the instance's own `modules/`).
- Remote modules can't build images or ship apps, but they may run a service image by digest. Their routines start
  paused (`scripts/modules.ts:1394`).
- Modules an instance doesn't install are listed as `browse: true` catalog rows. The board shows them under Fleet →
  Modules → Browse and installs one by `name@marketplace` through a settings change (`services/board/src/marketplace.ts`,
  `Marketplaces.tsx`, `Modules.tsx`).
- The board pins a marketplace at the newest commit at least 7 days old (supply-chain rule).

**Permissions shown today.** `addsOf` lists only what the module itself declares. A routine may run as any enabled agent
(`scripts/modules.ts:1334`), so a text-only module that targets the Researcher shows no grants. That is the gap the
owner's "highlight every permission" closes.

**Schedules.** There are four routine kinds:
1. Module routines (`schedules: [{cron, timezone, label}]`).
2. Local routines: at most one schedule, a literal minute, so at most hourly.
3. Board repeats (`services/board/src/recurring.ts`): cadence kinds weekly / monthly_day / monthly_weekday, which become
   one cron trigger on a `Repeats: <ID>` routine run by the Researcher.
4. Generated heartbeats.

There is no words-to-cron parser. Cron-to-words exists only in the board UI (`web/src/settings-format.ts` `cronText`).

**From chat today:**
- Aiden creates a task, and the owner must reply on it with the schedule. The owner's own words on their own task
  are what make it recurring.
- The Researcher then calls `task_recurring`, which takes weekly or monthly cadences only. That's #1613.

**aidenhq.ai.** `aidenhq-distro/site/modules/index.{html,md}` is a hand-written table of the 42 official modules, built by
`web/build.sh` (static HTML partials, no framework).

## Approaches considered

**Library: where the catalog lives.**
- **A. An index marketplace in aidenhq-distro (chosen; call).**
  - Shape: `library/marketplace.json` in the existing marketplace format, each entry a git source at a pinned sha plus a
    `tier`.
  - Instances read it as a built-in marketplace, so the existing browse and install machinery works unchanged.
  - The site generates `/library` from the same file.
  - The distro repo already owns aidenhq.ai and releases, and its PR flow is the review step.
- B. A separate `Aiden-HQ/library` repo: same as A, with one more repo to maintain. Dropped.
- C. A hosted registry service with accounts (ClawHub/Hermes style): new infrastructure, and the publishing model the
  owner rejected. Dropped.

**Schedules: how English becomes a schedule.**
- **A. One deterministic parser (chosen; call).** It lives in `services/shared/schedule.ts`: English or cron in, a list of
  cron lines plus a canonical English description out. It's used by the board form, the tasks MCP, Aiden's chat path and
  compile.
- B. An LLM translates: non-deterministic, costs a call, can't be previewed offline. Dropped.
- C. A date library (chrono, rrule): chrono parses dates, not recurrence; rrule doesn't map one-to-one onto cron. And it's a
  dependency for about 200 lines of grammar. Dropped.

**Recipe shape.**
- **A. A module with one routine on an existing agent, whose description is the instructions (chosen; call).**
  - The run brief is the "handbook snippet": no new agent and no handbook merge.
  - It works for local, official and third-party recipes alike.
- B. A recipe that adds a skill to an existing agent's handbook: a module can't add a skill to another module's agent
  without instance overrides, and it is permanent prompt weight on every run. Dropped.
- C. One new agent per recipe: 15 more agents in the org chart. Dropped.

## Design

### 1. The library index (aidenhq-distro `library/`)

`library/marketplace.json` uses the existing marketplace format:

```json
{ "name": "library", "owner": { "name": "AidenHQ" }, "description": "The AidenHQ library",
  "plugins": [
    { "name": "standup-notes", "source": { "source": "url", "url": "https://github.com/someone/aidenhq-standup.git", "sha": "<40 hex>" },
      "tier": "community", "author": "someone", "kind": "recipe", "summary": "…", "needs": ["slack"] } ] }
```

**Tiers.** There is one vocabulary for users: `official` / `verified` / `community`.
- `official`: computed by compile from the `aidenhq` marketplace, as today.
- `verified` and `community`: read from the library index at the instance's pinned library sha. Only the library
  marketplace's `tier` field counts, and only when the module that actually runs matches the listing's tuple (URL, path,
  sha). A per-module pin or fork that moves it off that tuple makes it `unlisted` (`scripts/compiler/sources.ts:347`).
  `marketplaceEntries` reads `tier`, `kind` and `needs` from the library marketplace only; it keeps ignoring extra fields
  everywhere else.
- Any other marketplace an owner adds by URL is `unlisted` and shows the same warnings as community. It's the old
  `declared`, renamed for users; the code keeps one internal value per tier.
- The index is ours, so a claimed tier there is ours too. An author's own `module.yaml` cannot claim a tier.

**Getting listed (owner: PR).** An author opens a PR adding or bumping one entry. CI on the distro repo then runs from
trusted workflow code (`pull_request_target`, the base branch's scripts; the candidate tree is fetched as read-only data,
never executed):
1. Checks the entry: the schema, the sha is a commit of the URL, the module compiles as a remote module (same loader,
   `scripts/compiler/sources.ts`), and the name is unique.
2. Runs the AI security audit on the module tree at that sha: code-review's repo audit on the pinned tree, reading for
   exfiltration, credential access, prompt injection in instructions, and outbound sends. Its verdict lands on the PR.
- The audit is a `codex exec` run on GitHub Actions with the distro repo's existing capped `GRADUATE_OPENROUTER_KEY`
  (call: no new key), model Sol, a fixed audit brief in `library/AUDIT.md`. It posts its verdict as a check bound to the
  (URL, path, sha) tuple. A failing audit blocks the merge; an AI false positive is answered on the PR like any finding.
- Merge needs green CI. A merged entry is `community`: "passed the listing audit, not stamped by a member".
- **`verified` (owner):** the audit passes and an Aiden-HQ member applies the `verified` label. The check accepts
  `"tier": "verified"` only when the label was applied after the PR's last push by an org member (read from the PR's
  timeline), so a later push needs a fresh stamp. A bump drops back to `community` until re-stamped.
- **Takedown:** `library/advisories.json` (the existing advisory format, `kernel/src/advisories.ts`). The kernel reads a
  marketplace's advisories from its head, not its pin, once a day, so a bad entry reaches every instance within a day:
  the board shows the advisory, a high/critical one notifies the owner, and the entry is removed from the index in the same
  PR. Advisories notify; they never uninstall.

**How instances see it.**
- The product carries a default library marketplace entry (`modules/library.json`: `{ name: library, url, path: library,
  sha }`, call: its own small file, so `modules/marketplace.json` keeps its plain-string shape). Compile prepends it to the
  instance's `marketplaces:` list unless the instance lists a `library` itself, in which case the instance's entry wins.
- The board's Update on the library writes a `library` entry into `instance.yaml` `marketplaces:` with the new sha (the
  existing marketplace format), which from then on wins over the product default. The resolver still offers only commits
  at least 7 days old, so a new third-party entry appears about a week after merge: the supply-chain rule, kept on purpose.
- The product's default pin is set by us when we release (first party, no wait). The launch starters are official, so
  they don't wait either. The board shows the library row even when the index is empty (the row comes from the marketplace
  list, not from counting catalog modules).

### 2. Recipes

A recipe is a module with `kind: recipe` in `module.yaml`, one routine, `needs`, settings, and nothing else of its own
(no agents, no services, no apps, no connections). Compile enforces that shape for `kind: recipe`. An example:

```yaml
name: pr-digest
kind: recipe
description: Every weekday morning, a digest of pull requests waiting on you, failing, or stale.
requires: [chief-of-staff] # the module of the agent it runs as (module dependency, as today)
needs: [github]             # connection modules that must be connected; `slack?` = optional, used when connected
settings:
  # Repositories to cover (owner/name); empty = every repo you were active in this week.
  repos: { title: Repositories, default: [] }
routines:
  pr-digest:
    title: PR digest
    agent: assistant        # the Researcher: reads, drafts, notifies the owner
    schedules: [{ schedule: "every weekday at 8:30" }]
    description: |
      <the instructions: what to read, what to leave out, the exact shape of the message, done condition>
```

**Where the official ones live (call, per Codex).** `modules/<name>/` like every module; `kind: recipe` is what the
Library filters on, so no loader change. They are not in the default `bundle`, so a user picks them.

**Scoped runs (owner, 2026-11-28: "Scope each run").** A recipe declares the tools its run uses, in the agent grant
shape: `uses: { github: read, owner-channel: [notify_owner] }`. Compile writes them into the agent's grants entry under
that routine (`routines.<key>.tools`, beside the per-routine `model` it already carries), and the kernel proxy
(`kernel/src/proxy.ts` `toolsFor`) gives a run of that routine only the agent's grants ∩ the declared tools. A declared
tool the agent lacks fails compile naming it. The permission card shows the declared tools, which are then exactly what
the run can do. Community recipes may declare anything (owner: full permission), shown with the warnings.

**Needs.** "Connected" is the setup page's one completion rule (`flowDone` in `services/board/src/setup-flows.ts`) for the
needed module. The Library shows each need as connected or not. **Install is enabled only when every required need is
connected**; otherwise the button reads "Connect GitHub first" and opens that module's setup flow (call: never an
installed routine that fails every run). `tasks` and web search are always present and need no entry.

**Output.** A recipe run is a routine run on the Researcher (a Paperclip issue per run, as today). Its instructions end
with one `notify_owner` message in the owner's channel; the run's issue is closed by the run. No owner task is created.

**One click means on (per Codex round 2: no manifest exception).** Compile's status rules stay as they are. When the
owner-confirmed install applies, the board resumes exactly that module's routines through the existing live resume
(Paperclip owns a routine's status once it exists), and the dialog shows **Active** only once Paperclip confirms it.
Turning the module off pauses it, as today.

**Installed code stays put.** Install writes a per-module pin (`{ id: name@library, sha }`, the existing pin form), so a
later index bump or takedown never moves or breaks an installed module; an update goes through the same preview dialog.
Trust and advisories key on the canonical index URL and path, not the marketplace name (owner-configurable).
- Spend: recipe runs count against the install-wide AI cap like every run. The install dialog shows runs per day from the
  parser, so the owner sees the cost shape before installing.

**Settings.**
- Every recipe setting has a working default, so install needs no form.
- The owner changes settings and the schedule on the module page, or by telling Aiden.
- The schedule override is `overrides.routines.<key>.schedules`, which already exists, now in English (section 4).

**The starter set: 15 official recipes (call; the builder may swap one that can't be done well with today's
connections).**

| Recipe | Needs | Default schedule |
|---|---|---|
| Standup draft: what you did yesterday (commits, PRs, tickets, threads), ready to paste | github, jira?, slack? | every weekday at 8:45 |
| PR digest: waiting on you, failing, stale | github | every weekday at 8:30 |
| Follow-up chaser: what others owe you, with drafted nudges | open-loops (google/slack) | every weekday at 10:00 |
| Inbox zero: triage unread mail into reply / delegate / archive suggestions | google | every weekday at 9:00 and 16:00 |
| Meeting prep: a one-pager for each meeting in the next 2 hours | google | every 2 hours on weekdays 8-18 |
| End-of-day wrap: what got done, what slipped, tomorrow's top 3 | google, slack? | every weekday at 18:00 |
| Weekly review: wins, open loops, next week's calendar load | google | every Friday at 16:00 |
| Slack catch-up: threads and DMs you haven't answered | slack | every weekday at 12:00 |
| Stale PR nudge: your PRs idle over 2 days, with a suggested next step | github | every Monday and Thursday at 10:00 |
| Release notes draft: merged PRs since the last tag | github | every Friday at 15:00 |
| Calendar guard: double bookings, no-agenda meetings, back-to-back days ahead | google | every weekday at 7:00 |
| Jira sprint pulse: blocked and slipping issues in your projects | jira | every weekday at 9:30 |
| Topic watch: web news on topics you name | (web search) | every weekday at 8:00 |
| 1:1 prep: notes and open items for each 1:1 this week | google | every Monday at 8:00 |
| Overdue tasks nudge: your board tasks past due | tasks | every weekday at 11:00 |

- `?` marks an optional connection: the recipe works without it and uses it when it's there.
- Before merge, the builder checks each recipe against the Researcher's actual tools (`modules/chief-of-staff/module.yaml`
  grants): a recipe that needs a tool the Researcher lacks either gets the read grant added there or is swapped out.
  After deploy, each starter is run once by hand on our instance (manual, not CI).
- Each recipe's instructions follow the chief of staff's "Writing for the owner" rules: a phone, at most 5 lines, the
  decision first.
- Each reports through notify_owner or as a task comment, as the Researcher already does for recurring reports.
- None sends anything as the owner. The follow-up chaser drafts only; sending stays the Open Loops flow.

### 3. Permissions, warnings and install (board)

This is the owner's "highlight every permission, especially the serious ones".

**What the card shows (per Codex: one plan, from the kernel).**
- Opening the dialog asks the kernel's settings-change planner (`kernel/src/settings-change.ts`) for the plan of the
  install change, extended to return structured authority changes (`scripts/compiler/authority.ts`, the same lines the
  apply card shows). The board renders it; it computes nothing itself. It lists new agents, services and images, secrets, write kinds, grants, routines, and
  **for each routine the resulting grants of the agent it runs as**, so a recipe on the Researcher shows what the
  Researcher can read and send. `addsOf` is deleted; this is the one permission source.
- The install change carries the previewed tuple and a digest of the plan; the apply refuses if either changed, and the
  dialog re-previews. The install goes through the existing settings-change review as every module change does; no new
  review stage.
- The dialog says in plain words what it reads, what it can send, where results arrive ("a message from Aiden in
  Telegram") and when it first runs; Community reads "AI-audited, not checked by a person".
- A recipe setting with no sensible default (Topic watch's topics) is asked in the dialog; every other setting has a
  default.
- **Connect, then back:** "Connect GitHub first" opens the setup flow with a return to the same recipe's dialog.
- Progress (In review → Applying → Active) and an actionable error stay on the Library card if the dialog is closed.
- Every line is classed:
  - **serious:** sends or posts as you, write/destructive tools, a service container image, secrets, code-host writes,
    money;
  - **notable:** reads private data (mail, chat, docs, calendar);
  - **plain:** notify you, schedule.

**The install dialog** (Fleet → Library, below) has:
- the tier badge: `Official` (green), `Verified` (blue), `Community` (amber), `Unlisted` (red);
- for community and unlisted, a top banner: "Not reviewed by AidenHQ. It can do everything listed below with your
  accounts. Install only if you trust <author>." plus a link to its source at the sha;
- the permission list with serious lines first, each in a red-tinted row with an icon;
- the schedule in words and the next run;
- one **Install** button. A community or unlisted entry with any serious permission needs a ticked checkbox first: "I
  understand this can <first serious line>".

**After Install.** Install files the existing settings change, which goes through the AI review card like any module
change. Then:
- the routine is active on apply;
- the dialog's state follows the existing "In review → Applying → Installed" chip.

**Library page.**
- Leads with **Ready to use** (recipes whose needs are connected), then outcome groups ("Start your day", "Stay on top
  of code", "Never drop a follow-up", "Prepare for meetings"). Each card shows the outcome, a **sample of what you'll
  receive** (`sample:` in the recipe's module.yaml, a few lines, required for official recipes), the apps it needs,
  the publisher and tier, and the default schedule in words.
- A new top-level entry in the Fleet section, **Library**, replaces Fleet → Modules → Browse.
- Browse moves here, so there's one list.
- Fleet → Modules keeps installed modules.
- Filters: All / Recipes / Modules, a tier filter, and "Fits my connections" (an entry whose `requires` are all
  connected).
- Settings → Modules (#1306) is out of scope beyond linking to the Library. Installing from the Library is the
  one-click part of #1306's intent.

### 3b. Scheduled: one place for everything that runs on its own

A **Scheduled** page (in the Tasks section) lists every installed recipe and every repeating task the owner made, in one
list: name, schedule in words and time zone, next run, **last result** ("Sent you 4 PRs to review", "Nothing needed your
attention", or the failure), and **Run now** (doesn't shift the schedule), **Change time** (the one English field) and
**Pause**. A failed run shows what happened and the next action (Reconnect Google, Retry). It is a projection of existing
Paperclip routine runs and kernel outcomes; no new store. The chat confirmation and each recipe message carry
**Change time** and **Pause** actions that land on the same controls. Agent and module pages keep their routine rows for
the fleet view.

**First run.** The empty Aiden chat shows two example asks ("Every weekday at 9, list my overdue tasks", "What can you
do?"), and Overdue tasks nudge works with no connection at all.

### 4. Plain-English schedules

**`services/shared/schedule.ts`** (call: hand-written, no dependency, about 200 lines):
- `parseSchedule(text, tz) → { crons: string[], words: string, perDay: number } | { error, examples }`;
- `describeCron(cron) → words`. `cronText` moves here from `web/src/settings-format.ts`, so there's one describer.

**Accepted input** (the 15-minute floor is checked exactly, not by sampling: the times of day a routine's cron lines can
fire are the union of their minute × hour fields, at most 1,440 values, and the smallest gap between consecutive ones,
wrapping past midnight, must be at least 15 minutes; day fields never bring two runs closer within a day. The parser
emits only cron Paperclip's pinned scheduler reads the same way, and its tests check the acceptance cases against that
matcher), case-insensitive, `at`, `on` and `,` optional:
- `every day | weekday | weekend | <weekday list> [at <times>]`;
- `every <N> minutes|hours [on weekdays] [between <h> and <h>]`;
- `every hour`, `hourly`, `daily`, `weekly on <day>`;
- `every month on the <Nth>` (1-28), `the first Monday of every month`;
- times like `8am`, `8:30`, `17:00`, `noon`, `midnight`; several times like `at 5:30, 12:00 and 16:00`;
- a raw five-field cron, which passes through validated.

**Acceptance cases**, all must parse to the given crons:
- `every weekday at 8am` → `0 8 * * 1-5`
- `every 2 hours` → `0 */2 * * *`
- `every 30 minutes on weekdays between 5:30 and 18:00` (end exclusive) → `30 5 * * 1-5`, `*/30 6-17 * * 1-5`
  (#1613 case 1)
- `weekdays at 5:30, 12:00 and 16:00` → `30 5 * * 1-5`, `0 12,16 * * 1-5` (#1613 case 2)
- `every Monday at 9:00`, `every month on the 1st at 9:00`, `every 15 minutes`

**Refusals:**
- anything more often than every 15 minutes (owner) is refused, with the reason;
- anything cron can't say exactly is refused with an example of what works: "every 90 minutes", "every other day",
  alternate weeks, the last day of the month (Paperclip's scheduler matches day fields together and can't say it across
  leap years).

**Multiple crons.** One schedule may need several cron lines.
- Module and local routines: `schedules` already takes a list.
- Board repeats: they get one trigger per cron line.
- Local routines: the "one schedule, literal minute" rule becomes "the parsed schedule runs at most every 15 minutes",
  checked by `perDay` from the same parser.

**Where it's used.** There is one path per surface, and each replaces the old input:
- **module.yaml / overrides / local modules:** a schedule entry is `{ schedule: "<English or cron>", timezone?, label? }`;
  compile parses it into triggers. `cron:` as a key is removed: official modules move to `schedule:` in the same PR, and
  compile normalises a legacy `{cron}` in an instance's overrides or local modules once with a warning naming the new key
  (a raw cron is valid `schedule` text, so the value carries over unchanged). Each expanded trigger gets a stable label
  (`<label>#<n>`); reconciliation is the one in `scripts/paperclip-diff.ts:158`.
- **Board repeats** (`recurring.ts`, `Drawer.tsx` Repeats):
  - the three cadence kinds and their form are replaced by one text field, "When should it run?", with a live preview
    ("Mon-Fri at 8:00 AM · next: Mon 1 Dec, 8:00 · 1 run a day");
  - the stored row keeps `{schedule text, crons}`; next run is the earliest enabled trigger's `nextRunAt`;
  - existing rows are rewritten once to their current cron as text (so month anchors don't shift), and the old cadence
    code is deleted;
  - trigger edits reuse the paperclip-diff reconciliation, one edit per task at a time, and reconcile while paused, so a
    retry never leaves half a schedule or a second routine.
- **Agent page routine field** (`SettingsAgents.tsx`) and the **module page**: the same text field and preview, replacing
  the raw cron input.
- **Tools:**
  - `task_recurring` takes `schedule: string` in place of `cadence` and `time`. Errors return the parser's message and
    examples, so the agent can rephrase.
  - The same goes for `self_change` `routine_def` and the board MCP's `task_create{recurring}`.

**Aiden from chat.** "Every weekday at 8, summarise my GitHub":
- Today Aiden makes a task and waits for the owner to reply on it with the schedule.
- New: Aiden's `task_create` takes `recurring: { owner_words: <chat comment id> }`. The board verifies the comment is the
  owner's (the original-message check at `services/board/src/app.ts:1285`), **parses the schedule out of that message
  itself** (the parser's find mode), and uses the message as the task's brief source and the idempotency key, so a retry
  finishes the same task. The schedule is validated before the task is created. It's the same board repeat path as the
  form: one path.
- Aiden replies with the schedule in words and the next run, plus a "Change time" action.
- Handbook text: chief-of-staff Delegating step 1, in positive wording.

### 5. Aiden suggests recipes (owner)

- **A Library section in `fleet_catalog`** (per Codex; tasks MCP, read-only, its existing untrusted-text handling). It
  lists catalog entries (recipes first) with tier, summary, needs and whether each is connected, and whether it's
  installed. The board's Library page and Aiden read the same projection.
- **Trigger: the existing "connection set up" state** (per aiden-f6, the connect flows only mark the setup flow done).
  - The board's existing `connected(module)` hook (`services/board/src/app.ts:329`) fires the suggestion at once; a
    startup reconciliation over the one readiness predicate catches completions missed while the board was down. Each is
    recorded under a durable key per recipe (`library_suggested:<recipe>`), so a recipe is suggested once, ever, across
    connections.
  - For a new one with 2-3 fitting, not-installed recipes, it posts one message to Aiden's owner chat (as Aiden, not as
    the owner) listing them, each with a structured **Install** action that opens the Library's install dialog for that
    entry (`#/fleet/library?entry=<name>@<marketplace>`), plus "Not now". Nothing fits: no message.
  - Not a routine, so quiet start doesn't silence it and it costs no model call.
- **"What can you do?" / "what else?":** Aiden answers from `library`, in a skill `library` (positive wording), listed on
  the chief of staff.

### 6. aidenhq.ai `/library` (aidenhq-distro)

**Generation (per Codex).**
- `web/library.mjs` runs from `web/build.sh` and writes `web/public/library/index.html` and `index.md` (also fed into
  `llms-full.txt`) from:
  - `library/marketplace.json` (community and verified), each entry's `module.yaml` read at its sha;
  - the official modules at the **latest graduated release's** product sha (`releases/` plus `RELEASE_READ_TOKEN`, which
    the site job already can use), so the site lists only what installs today. Nothing generated is committed.

**The page.**
- Tier filter, Recipes/Modules tabs, each entry's needs and default schedule in words.
- "Install from your board": a link to `<your board>/#/fleet/library?entry=<name>@<marketplace>`. A generic
  instructions block covers people who don't have a board yet.
- A "Publish your own" section linking `library/CONTRIBUTING.md`: how to list, what the audit checks, what verified
  means.

**Site-wide.**
- The `/modules` hand-written table is replaced by `/library`, and `/modules` redirects.
- One link is added in `site/_partials/header.html`. aiden-f6 is told so they can rebase.
- `llms.txt`, `sitemap.xml` and `llms-full.txt` include it.

## Constraints

- Stay out of: plan sign-in, WhatsApp and the phone app, setup and install (`ops/setup.sh`, guided connect,
  `site/install/*`).
- **Supply chain:** the 7-day minimum age for the library pin stays.
- One way: one parser, one install path, one browse list, one schedule field. The cadence kinds and the raw cron inputs
  are deleted, not kept beside.
- Every feature works on any instance (no Polygon or owner assumptions). Recipes use the generic connection modules.

## PRs (call)

0. **aidenhq-distro first:** an empty, validated `library/marketplace.json`, `advisories.json`, `CONTRIBUTING.md`,
   `AUDIT.md` and the listing CI. Its merge sha is the product's first library pin.
1. **AidenHQ:** parser plus every schedule surface, recipe kind plus loader `source` plus permissions plus the Library
   page, the `library` tool, Aiden's suggestion routine and chat path, and the 15 recipes. This is one PR (about 2-3k
   lines), split by area if it grows past that: schedules, then library and recipes.
2. **aidenhq-distro:** `/library` page generator, header link, `/modules` redirect. It merges after (1) graduates, since
   the page reads the official recipes from the graduated release. (0) and (2) may be one PR if (1) lands first; the
   order is index → product → site.

## Review outcomes, round 2 (Codex: simplest architecture, mass-market UX)

Taken: one kernel plan for permissions (board computes nothing); no `kind: recipe` auto-start exception, resume the exact
routines on install; install pins the exact sha; reuse `connected()` plus a startup reconciliation; dedupe suggestions
per recipe; a Scheduled page with last result, Run now, Change time, Pause and failure next steps; outcome-first Library
with samples; connect-and-return; first-run example asks; Morning brief dropped (the existing daily brief covers it),
Standup draft in its place; Topic watch asks its topics at install; parser checked analytically against the scheduler.

Not taken: a CI-published catalog snapshot for the board (the board already reads the catalog compile builds; the site
reads the index plus the graduated release, which is the snapshot). Dropping the AI review of install changes (the
owner's standing rule: every module change goes through AI review).

## Review outcomes (builder check + Codex, 2026-11-28)

Taken: recipes in `modules/<name>/`; Library in `fleet_catalog`; site built from the graduated release; install preview
from a real compile with tuple binding; tier bound to the exact tuple and a post-push member stamp; schedule fixes (end
exclusive, union floor, no last-day or alternate weeks); legacy migration without shifted runs; chat schedule parsed from
the owner's message server-side; a durable once-per-connection observer instead of an event routine; index-first order;
per-recipe tool check and a manual run of each starter.

Not taken: Codex's "land the product once the index pin is 7 days old". The 7-day rule protects instances from
third-party commits the board offers; the product's default pin is our own first-party release choice, like the product
pin itself.

## Left to the builder

- Exact parser grammar edge cases beyond the acceptance list.
- The event name for "connection set up".
- Copy, within the chief of staff's writing rules and the owner's UI taste (Stripe polish, Linear crispness, more
  colour, moderate radius, no pills).
- Each recipe's exact instructions.
