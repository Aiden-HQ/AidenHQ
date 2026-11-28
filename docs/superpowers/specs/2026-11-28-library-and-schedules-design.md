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
  marketplace's `tier` field counts.
- Any other marketplace an owner adds by URL is `unlisted` and shows the same warnings as community. It's the old
  `declared`, renamed for users; the code keeps one internal value per tier.
- The index is ours, so a claimed tier there is ours too. An author's own `module.yaml` cannot claim a tier.

**Getting listed (owner: PR).** An author opens a PR adding or bumping one entry. CI on the distro repo then:
1. Checks the entry: the schema, the sha is a commit of the URL, the module compiles as a remote module (same loader,
   `scripts/compiler/sources.ts`), and the name is unique.
2. Runs the AI security audit on the module tree at that sha: code-review's repo audit on the pinned tree, reading for
   exfiltration, credential access, prompt injection in instructions, and outbound sends. Its verdict lands on the PR.
- Merge needs green CI. A merged entry is `community`.
- **`verified` (owner):** the audit passes and an Aiden-HQ member applies the `verified` label. That label is what lets
  the PR set `"tier": "verified"`; a CI check refuses `verified` without it.
- The member stamp is per sha: a bump drops back to `community` until re-stamped.

**How instances see it.**
- The product's `modules/marketplace.json` gains `"library": { "url": "https://github.com/Aiden-HQ/aidenhq-distro.git",
  "path": "library", "sha": "<pin>" }`. Compile adds it as the built-in `library` marketplace on every instance: browse
  rows for everything, installs by `name@library`.
- The pin follows the existing marketplace rules: the board's Marketplaces page shows **Update** when a newer commit at
  least 7 days old exists, writing `marketplaces.library.sha` in `instance.yaml`.
- A new index entry is therefore visible about 7 days after merge. This is the supply-chain rule, kept on purpose.
- The launch starters are official, so they don't wait.

### 2. Recipes

A recipe is a module with `kind: recipe` in `module.yaml`, one routine, and nothing else of its own (no agents, no
services, no apps). Compile enforces that shape for `kind: recipe`. An example:

```yaml
name: pr-digest
kind: recipe
description: Every weekday morning, a digest of pull requests waiting on you, failing, or stale.
requires: [github]          # what it needs connected; the board shows "Needs: GitHub"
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

**Where the official ones live (call).**
- Official recipes go in `modules/recipes/<name>/`, listed in `modules/marketplace.json` with `source: ./recipes/<name>`.
  The official loader reads `source` instead of assuming `modules/<name>`.
- They are not in the default `bundle`, so a user picks them.

**One click means on.**
- A `kind: recipe` routine starts **active** when its module is installed, whatever its tier and whatever `quiet_start`
  says. Installing it is the owner's explicit consent.
- This is the one exception to `scripts/modules.ts:1394`, written there with this reason.
- Turning the module off pauses it, as today.

**Settings.**
- Every recipe setting has a working default, so install needs no form.
- The owner changes settings and the schedule on the module page, or by telling Aiden.
- The schedule override is `overrides.routines.<key>.schedules`, which already exists, now in English (section 4).

**The starter set: 15 official recipes (call; the builder may swap one that can't be done well with today's
connections).**

| Recipe | Needs | Default schedule |
|---|---|---|
| Morning brief: today's calendar, what needs you, overnight mentions | google, slack? | every weekday at 7:30 |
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
- Each recipe's instructions follow the chief of staff's "Writing for the owner" rules: a phone, at most 5 lines, the
  decision first.
- Each reports through notify_owner or as a task comment, as the Researcher already does for recurring reports.
- None sends anything as the owner. The follow-up chaser drafts only; sending stays the Open Loops flow.

### 3. Permissions, warnings and install (board)

This is the owner's "highlight every permission, especially the serious ones".

**What the card shows.**
- `addsOf` (in `services/board/src/marketplace.ts`) becomes `permissionsOf`. It covers what the module declares, and for
  each routine **the effective grants of the agent it runs as** (from compile's paperclip config), so a recipe on the
  Researcher shows what the Researcher can read and send.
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
- A new top-level entry in the Fleet section, **Library**, replaces Fleet → Modules → Browse.
- Browse moves here, so there's one list.
- Fleet → Modules keeps installed modules.
- Filters: All / Recipes / Modules, a tier filter, and "Fits my connections" (an entry whose `requires` are all
  connected).
- Settings → Modules (#1306) is out of scope beyond linking to the Library. Installing from the Library is the
  one-click part of #1306's intent.

### 4. Plain-English schedules

**`services/shared/schedule.ts`** (call: hand-written, no dependency, about 200 lines):
- `parseSchedule(text, tz) → { crons: string[], words: string, perDay: number } | { error, examples }`;
- `describeCron(cron) → words`. `cronText` moves here from `web/src/settings-format.ts`, so there's one describer.

**Accepted input**, case-insensitive, `at`, `on` and `,` optional:
- `every day | weekday | weekend | <weekday list> [at <times>]`;
- `every <N> minutes|hours [on weekdays] [between <h> and <h>]`;
- `every hour`, `hourly`, `daily`, `weekly on <day>`;
- `every month on the <Nth>|last day`, `the first Monday of every month`, `every other <weekday>`;
- times like `8am`, `8:30`, `17:00`, `noon`, `midnight`; several times like `at 5:30, 12:00 and 16:00`;
- a raw five-field cron, which passes through validated.

**Acceptance cases**, all must parse to the given crons:
- `every weekday at 8am` → `0 8 * * 1-5`
- `every 2 hours` → `0 */2 * * *`
- `every 30 minutes on weekdays between 5:30 and 18:00` → `*/30 5-17 * * 1-5` plus `30 5 * * 1-5`, folded to the minimal
  list (#1613 case 1)
- `weekdays at 5:30, 12:00 and 16:00` → `30 5 * * 1-5`, `0 12,16 * * 1-5` (#1613 case 2)
- `every Monday at 9:00`, `the last day of every month at 17:00`, `every 15 minutes`

**Refusals:**
- anything more often than every 15 minutes (owner) is refused, with the reason;
- anything cron can't say exactly (e.g. "every 90 minutes", "every other day") is refused with an example of what works.

**Multiple crons.** One schedule may need several cron lines.
- Module and local routines: `schedules` already takes a list.
- Board repeats: they get one trigger per cron line.
- Local routines: the "one schedule, literal minute" rule becomes "the parsed schedule runs at most every 15 minutes",
  checked by `perDay` from the same parser.

**Where it's used.** There is one path per surface, and each replaces the old input:
- **module.yaml / overrides:** a schedule entry is `{ schedule: "<English or cron>", timezone?, label? }`; compile parses
  it. The old `{cron}` form keeps working only because a cron is valid input to `schedule`. Official modules are migrated
  to `schedule:` in the same PR (call: one field, not two).
- **Board repeats** (`recurring.ts`, `Drawer.tsx` Repeats):
  - the three cadence kinds and their form are replaced by one text field, "When should it run?", with a live preview
    ("Mon-Fri at 8:00 AM · next: Mon 1 Dec, 8:00 · 1 run a day");
  - the stored row keeps `{schedule text, crons}`;
  - existing rows are rewritten once into text, and the old cadence code is deleted.
- **Agent page routine field** (`SettingsAgents.tsx`) and the **module page**: the same text field and preview, replacing
  the raw cron input.
- **Tools:**
  - `task_recurring` takes `schedule: string` in place of `cadence` and `time`. Errors return the parser's message and
    examples, so the agent can rephrase.
  - The same goes for `self_change` `routine_def` and the board MCP's `task_create{recurring}`.

**Aiden from chat.** "Every weekday at 8, summarise my GitHub":
- Today Aiden makes a task and waits for the owner to reply on it with the schedule.
- New: Aiden's `task_create` takes `recurring: { schedule, owner_words: <chat comment id> }`. The owner's own chat message
  is the authority, the same mechanism as `task_relay_owner_words`.
- The tool refuses unless that comment is the owner's and the schedule text came from it.
- Aiden replies with the schedule in words and the next run, plus a "Change time" action.
- Handbook text: chief-of-staff Delegating step 1, in positive wording.

### 5. Aiden suggests recipes (owner)

- **A `library` tool on the aidenhq MCP surface Aiden already uses** (tasks MCP, read-only). It lists catalog entries
  (recipes first) with tier, summary, needs, whether each fits the instance's connections, and whether it's installed.
  It reads `config/modules.json`.
- **Trigger: the existing "connection set up" state.** Per aiden-f6, the connect flows end by marking the setup flow
  done, with no chat message.
  - The kernel already emits an event for that change. The builder confirms which one.
  - An event routine on Aiden, "New connection: suggest recipes", runs once per newly connected module.
  - It sends one chat message with 2-3 fitting, not-installed recipes as `actions` buttons ("Install PR digest", "Not
    now").
  - An install button files the install change through the existing path.
  - No message when nothing fits.
- **"What can you do?" / "what else?":** Aiden answers from `library`, in a skill `library` (positive wording), listed on
  the chief of staff.

### 6. aidenhq.ai `/library` (aidenhq-distro)

**Generation.**
- `web/library.mjs` runs from `web/build.sh`. It writes `site/library/index.html` and `index.md` (its markdown twin, as
  every page has) from:
  - `library/marketplace.json` (community and verified);
  - `library/official.json`, a snapshot of the official catalog's modules and recipes (name, description, kind, needs,
    schedule words).
- `official.json` is regenerated by the release job from the product at the release's pinned sha (it already checks out
  the product). It's committed with the release manifest, so the site never drifts from what installs.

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

1. **AidenHQ:** parser plus every schedule surface, recipe kind plus loader `source` plus permissions plus the Library
   page, the `library` tool, Aiden's suggestion routine and chat path, and the 15 recipes. This is one PR (about 2-3k
   lines), split by area if it grows past that: schedules, then library and recipes.
2. **aidenhq-distro:** `library/` (index, CONTRIBUTING, CI checks plus the audit job), `/library` page generator, header
   link, `/modules` redirect, `official.json` in the release job. This merges after (1), because its pin comes from (1).

## Left to the builder

- Exact parser grammar edge cases beyond the acceptance list.
- The event name for "connection set up".
- Copy, within the chief of staff's writing rules and the owner's UI taste (Stripe polish, Linear crispness, more
  colour, moderate radius, no pills).
- Each recipe's exact instructions.
