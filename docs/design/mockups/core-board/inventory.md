# Today's Board, mapped to the five doors

Phase 5, Task 12, Step 0. Every action and fact today's Board offers, each mapped to its new door and page or to a named
retirement. The retirements are those in the phase 5 plan's Decision 9 and the R rows under "Proposed roadmap rows". The
mockup is in [frame.html](frame.html) and its captures are in [after/](after/).

**Owner decisions (2026-12-06), applied throughout:**
- **Doors:** layout A. Decisions, Costs and Flow sit together under Agents › How it's going. All model setup (sign-in, key,
  provider and picks) is in Settings › Agents › Model and provider.
- **Home:** today's arrangement is kept: Your day with the New and Upcoming tiles, then Needs you | You're waiting on, then
  Today | Since you last looked, then Your team. Only the details are polished.
- **Retired:** Sessions (the module is retired).
- **Cut:**
  - Flow's Stages, Rework, Queue and Cost tabs;
  - Costs' secondary cards;
  - the handbook fork and diff tools;
  - saved boards.
- **Kept:** Tasks' Mine, Delegated and All views, with one set of keys across all three.
- **Moved:** Settings › Skills goes to Agents › Library.
- **Token fix:** `--border-strong` becomes `light-dark(#80889a, #6a6a78)`, up from `light-dark(#cbd0da, #3a3a44)`. Control borders
  reach 3:1 on every surface in both themes: 3.06 to 3.56 light, 3.29 to 3.95 dark. The mockup's copied tokens carry it,
  and Task 16 carries it into `core/web/src/ui/tokens.css`.
- **New:** a per-connection switch, "Keep a full copy in your warehouse", off by default (see the Connections door).

- **Source:** `services/board/web` at `07acf8270`, run with its mock API (`node web/dev/mock-api.ts` plus `bun run dev:web`,
  with neutral fixtures for Alex at Acme).
- **Today's captures:** [before/](before/). Every page and overlay is captured at 1512x982 and at 390 wide, light and dark,
  named `<page>-<width>-<theme>.png`. Today's Board scrolls inside its own frame, so each shot shows the first screen (982px at 1512). The page content below the fold comes from the source.
- **Door names used below:**
  - **Home**.
  - **Tasks**.
  - **Agents**, with this sidebar: Teammates, All agents, Hire · Modules, Library · Costs, Flow, Decisions · module pages.
  - **Connections**.
  - **Settings**, with three groups: You (General, Notifications, Accounts and devices), Agents (Model and provider, Autonomy, Spend) and
    System (Updates, Board access).
- **Phases:** "→ 3b", "→ 6" and "→ 7" mark rows that keep their home in that door but are ported in that phase, as the
  plan's feature map says.

## Where today's top level goes

| Today (top bar, phone bar) | New home |
| --- | --- |
| Home (Needs-you count) | Home door, the same count on the door |
| Tasks › Tasks, Scheduled | Tasks door › Mine, Delegated, All, Scheduled (saved boards cut) |
| Tasks › Sessions | **Retired** (owner, 2026-12-06: the Sessions module is retired). Old links go to Tasks |
| Apps (a top-level door) | Agents › Apps, a module page in the sidebar (→ 3b, R11) |
| Team (live dot) › Teammates, All agents, Modules, Library, module pages | Agents door (the live dot moves with it) › Teammates, All agents, Modules, Library, then module pages; Hire gets its own sidebar row |
| Insight ($ spend today) › Costs, Flow, Decisions | Agents › How it's going › Costs, Flow, Decisions, kept together. The spend figure moves onto the Agents door |
| Settings (gear) | Settings door. Its Connect group becomes the Connections door, except Accounts (to Settings › You › Accounts and devices). Model provider stays in Settings, as Agents › Model and provider |
| Search ⌘K, Ask Aiden ⌘J | Unchanged, on the right of the top bar |
| Phone bar: Home · Tasks · Ask Aiden · Team · More | Home · Tasks · Ask Aiden · Agents · More. More holds Connections, Settings, the module pages, Today's brief and Search |

## Page by page

Each row is one action or fact today, or a group of them that move together. A row marked **weak** names today's problem,
and the next column says what the new screen does about it. Fixes for pages the mockup doesn't draw (Autonomy labels,
the waiting-on sort, Scheduled copy, the brief title and similar) are **proposals** for Tasks 15 and 16, not decisions.

### Frame: top bar, phone bars, reconnect banner, ⌘K, keys

| Today: action or fact | New home | Weak today → fix |
| --- | --- | --- |
| Brand link to Home | Top bar brand | — |
| Section links Home, Tasks, Apps, Team, Insight, gear Settings | The five doors (see the table above) | **Weak:** "Team" names one section while its pages say "Teammates" and "All agents", and "Insight" opens Costs. → The doors are named for what they hold, and each opens its own first page |
| Hover or focus prefetches a section | Each door does the same | — |
| Needs-you badge on Home (kept at width 0 when empty), "N need(s) you" tooltip | Home door badge | **Weak:** on the phone the count shows twice (top bar and bottom bar). → It shows once, on the bottom bar only |
| Live dot on Team, "N agent jobs running now" | Agents door dot | — |
| Today's spend ticker on Insight; "over" at the cap; month in a tooltip | Agents door, small, after the dot. The tooltip reads "Spent today: $3.42 of $80" | **Weak:** a bare dollar figure on a page named Insight. → It sits on the door that holds Costs, and its tooltip names the limit |
| Search ⌘K (Ctrl K off a Mac), toggles from anywhere | Unchanged | — |
| Ask Aiden ⌘J (Aiden's face), toggles the side panel | Unchanged | — |
| SubNav: a left list for a section with several pages | Agents and Settings sidebars, with group labels. Tasks keeps its tabs | **Weak:** Team's list mixes its own pages with module pages under no label. → Groups: no label (Teammates, All agents, Hire) · "Add to your team" · "How it's going" · "Features" |
| Apps SubNav: pinned app panels (open in a new tab) | Agents › Apps page (→ 3b) | — |
| Phone top bar: title and a search icon; the board's inline Search and New task | Phone top bar: mark, title, search icon. Tasks keeps its own Search and New task | — |
| Phone More sheet: 13 flat items (Apps, Sessions, Costs, Flow, Decisions, All agents, Modules, Library, Scheduled, Settings, module pages, panels) | More: Connections (with the reconnect line), Settings · Features (the module pages, two columns; Sessions retired) · Pinned apps (today's app panels, such as Roadmap ↗, which open in a new tab) · Today's brief, Search. Agents' own pages (Costs, Flow and Decisions included) are on the Agents tab's page strip; Scheduled is a Tasks tab | **Weak:** no grouping, Settings sits in the middle of the list, Scheduled is listed twice. → Grouped, nothing listed twice, and the two doors that lost a tab come first |
| Reconnect banner: "<Name> needs reconnecting. Agents can't use it until you do." Reconnect, or a link to Connections when there are several; Slack has its own wording | The same banner on every door, inside the content column, with the impact named ("Max and Mia can't review or maintain your repos"). On the Connections door the banner gives way to the GitHub tile at the top of Needs you, which carries the same facts and the screen's primary Reconnect | **Weak:** it sits full-bleed on some pages and inside the content on others; on Settings › Connections it says the same fact three times (banner, tile, sidebar dot); the sidebar dot also breaks the guide's own "no dot on the gear" rule. → One place, one statement |
| Offline banner, new-build banner | Unchanged, in the banner slot | — |
| ⌘K entries: Ask Aiden; New task; theme switches; My tasks; Delegated; saved boards; Save board; every page; module pages; Settings and its categories; teammates; agents; Today's brief; chats; apps; modules (raw id); Keyboard shortcuts | ⌘K, with the same entries under the new door names. Modules are labelled by title, not id. Chats are each agent's chats, active and settled (R13, reversed 2026-12-07) | **Weak:** module entries show the raw id, and the empty list cuts off at 14. → Titles; the order is unchanged |
| Keys: `c`/`n` new task, `b` brief, `?` help, `a` assign or go to the team, `/` search on Tasks, Esc order | Unchanged. `a` outside Tasks opens Agents › Teammates | **Weak:** `a` jumps to Team from any page. → Kept as it is (no lost function); the target is renamed |
| Brief overlay `#/brief`: markdown, Mark read, a raw id as its title | Unchanged route (feature map: Brief unchanged). The title becomes "Today's brief, <date>"; the id moves to the details | **Weak:** the only title is a task id, and Mark read hides that it closes a task. → A dated title; the button reads "Mark read" with a tooltip saying it closes the brief's task |
| Help overlay `#/help`: the key list | Unchanged | — |
| Design kit `#/design` (with DesignTeam) | Unchanged (feature map) | — |
| Old-address rewrites (`redirectOld`, `#/c/…`, `#/fleet/…`, `#/insight/…`, …) | Kept, with today's addresses added to the list (`#/team/…` → `#/agents/…`, `#/settings/connections` → `#/connections`, `#/insight/decisions` → `#/tasks/decisions`) | — |

### Home `#/`

| Today: action or fact | New home | Weak today → fix |
| --- | --- | --- |
| Date line and greeting with the needs sentence | Home, unchanged | **Weak:** the same number appears four times (greeting, door badge, card count, "View all N"). → The badge and the card count stay; the greeting keeps the words, the one deliberate echo |
| Push banner: Set up, Not now | Home (→ 3b for the enrolment page tools) | **Weak:** "Set up" sends you to Settings, not to the enrol control. → It links to Notifications › This device |
| "Not decided" batch-error banner, Dismiss | Home | **Weak:** shows raw ids and errors. → Task titles; the error goes in the details |
| Get started: model step, teammate step (connect, start), reach step (Telegram, Slack, board only; test message), Skip for now, Set it up now, Dismiss | Home (the first-run handler is → 7). The model step links to Settings › Model and provider | **Weak:** the reach step duplicates Settings › Notifications. → The same step; its Save writes the same setting through one entry, so there is one place in code |
| Home Ask box (prefilled question, Ask Aiden) | Home while Get started is open | — |
| First-look line (Try again, Open <Name>'s page) | Home | — |
| Your day: tick to done, task title link, chips, Carried Nd; Open Tasks; New and Upcoming tiles with Review and Plan ahead | Home › Your day, first and full width with the two tiles beside it, as today (owner). Polished: tokens, spacing, and the tiles keep their links. On a phone the tiles sit side by side under the list | **Weak:** three links to Tasks in one block. Kept by the owner's call; not in Decision 9's Home list (plan gap 3) |
| Needs you: rows (face, who · ask, age), hover answers (Approve, Reject…, Later, the first option, Done, Dismiss), J/K/E/S, Select and batch approve or reject, View all N / Fewer, receipts | Home › Needs you, unchanged in behaviour; the key hint reads "S later" | **Weak:** the hint says "snooze" while the button says "Later". → One word, "Later" |
| Row drawer: head, the ask, every action, About (draft, changes, reviewer's note, exact request, Explain), Details (source, arrived, waited, task, part of, project, labels, handled by, reads, cost, who decides, card id), Open task | Home, the same drawer | **Weak:** uppercase section labels ("THE TASK", "DETAILS"), and the waited age is in the head and again in Details. → Sentence case and one age |
| `#/approvals/<id>` opens that card alone | Unchanged | — |
| You're waiting on: rows, hover Done, Later, Dismiss; View all N to Tasks | Home | **Weak:** youngest first, though the quiet ones matter more. → Oldest quiet first |
| Today: meeting rows open the call; Prep ready | Home | — |
| Since you last looked: one row per teammate, +N more, All N / Fewer, Reopen (hover) | Home | — |
| Your team: tiles with news, See the whole team, Hire a teammate tile | Home › Your team; its links go to Agents › Teammates and Agents › Hire | — |
| Tips: six tips, dismiss each, Hide tips | Home | — |

### Ask Aiden panel (from any door)

| Today: action or fact | New home | Weak today → fix |
| --- | --- | --- |
| Panel: header, history toggle, Active / Archived, New chat, chat rows | Ask Aiden on Aiden's chats: New chat, Active and Settled lists, settle and bring back (R13, reversed 2026-12-07: several chats per teammate stay, `POST /api/chats`, `POST /api/chats/:id/settle`) | **Weak:** "Archive" in the panel, "Settle" on the task page, and history behind an icon only. → One word, Settle, in the panel and on the chat |
| Starters, @teammate offers, "@Name …" starts that teammate's chat | Kept; "@Name" hands the message to that agent's chat | — |
| Messages: Not right, Show more, answer buttons, AnswerForm, note folds, step list, run link, Retry, Stop, Try again, jump to latest | Kept (replies from phase 2) | — |
| Composer: attach (button, drop, paste), Enter / Shift+Enter, ⌘↵ | Kept | — |
| Details sheet: state, on you, run, from, delegated, progress, files | Kept | — |
| Lane chat (`lane:` ids, text only) | Retired with the fast lane | — |
| Side chat on a task (lineage `✦ Ask`, never wakes the agent) | The task drawer's side chat, a chat linked to its task (`POST /api/tasks/:id/aside`, `aside` on the task); asking never wakes the task's agent (R13, reversed 2026-12-07) | — |

### Tasks `#/tasks`

| Today: action or fact | New home | Weak today → fix |
| --- | --- | --- |
| Tabs Mine (count), Delegated (count), All | Tasks, unchanged (owner: all three kept) | **Weak:** the keys differ between views (`x` is Dismiss in Mine but Done in All; 1-5 mean different buckets). → One key set for all three views (owner): J/K move, Enter open, E done, X dismiss, A assign, L later; number keys follow each view's own columns left to right, shown in the key hint |
| Mine sections New (cap 5, Show all), Today, Upcoming (by date), Later; rows with id, glyph, source, title, waiting line, project, from, time | Tasks › Mine | **Weak:** a raw task id leads every row. → The id moves to a tooltip and the drawer's details |
| Hover Done, Assign…, Later (Today, Tomorrow, Next week, Someday, Pick a date), Dismiss; `+` assign; keys J/K, Enter, A, 1/2/3, X, E | Tasks › Mine | — |
| Delegated sections Working, Waiting on you, Blocked, Queued, Done today; progress words; assignee chip opens the picker; As of HH:MM | Tasks › Delegated | **Weak:** no row actions on a delegated task; Stop, Retry and Dismiss are three clicks away (drawer, Open task, find the button). Not fixed by the frame; noted for Task 15 |
| List / Board layout per tab; board drag (Mine); phone column tabs | Tasks | — |
| Filters: Project, Source, Agent (Mine and Delegated); chip filters on All and boards; phone filter sheet | Tasks | **Weak:** three filter UIs on one page. Noted for Task 15 |
| Search tasks (`/`), hybrid search notes | Tasks (R6: hybrid search in the kernel) | — |
| New task dialog (title, instructions, crew) | Tasks | — |
| All: five columns, drag, quick add per column, carried-over bar (Keep, → Tomorrow, → This week), card Snooze, Move to, Merge into, Done, Recurring and Done columns | Tasks › All (owner: kept, with the common key set) | — |
| Saved boards: tabs, + Save board, More, Rename…, Save as new…, Delete board, Save / Update board, conflict banner (Reload, Save as new) | **Cut** (owner, 2026-12-06). A filtered view is shared as its URL | — |
| Tasks drawer: section and id, J/K, Done, Later, Merge…, Dismiss, facts (assignee, project, filed by, when, reminder), Source, About, Subtasks, Linked task, Activity, comment box, Open task | Tasks, the same drawer | — |
| Assign picker: search, Suggested, You, agents with N active, confirm note, Stop and reassign, Undo toast | Tasks | — |
| Task page `#/t/<id>`: Snooze, Move to, Merge, Details, Done, Reopen, Settle, title edit, lineage strip and table, feature cost, crew tabs, Add agent, rubric, description edit, files, thread, composer (Not right, Attach, @), agent pane (Try again, Hand to Engineer, Dismiss, Stop, model and effort), Details aside (priority, labels, Bring back, Repeats with Run now, Pause, Stop, Edit), Cancel task | Same route. Settle stays on a chat (`POST /api/chats/:id/settle`); a task is closed as done or reopened. The rubric / grading line is the grading module's read tool (→ 3b) | **Weak:** three scheduling controls (Snooze, Move to, Bring back). Noted for Task 15 |
| Run trace `#/r/<id>`: agent, engine, status, task link, started, duration, rev, tokens, cost, plan, timeline, model calls | Same route; the trace reads the attempt's journal, writes and spend | **Weak:** shas lead the page. → The page leads with the task title; shas move to details |
| Scheduled `#/tasks/scheduled`: Browse the library, Run now, Change time (schedule field with preview), Pause / Resume, the last result's fix link, task link | Tasks › Scheduled; Run now creates the slot's task (feature map) | **Weak:** "Filed (<id>)" in the confirmation. → "Saved"; settings are live rows now, so there is no filing |
| Insight › Decisions: Pending, Done, Failed, All; Tier 0 toggle; rows expand to cards; Explain | Agents › How it's going › Decisions | **Weak:** "Pending" means "the AI is reviewing" only, and "Tier 0" is jargon. → "Being reviewed"; "Quick actions that ran at once" |

### Agents door

| Today: action or fact | New home | Weak today → fix |
| --- | --- | --- |
| Team `#/team`: title and sub; the hire bar ("Describe a teammate to hire…", Open rows, Hire "…", Build it in Claude Code instead) | Agents › Teammates (title and sub); the hire bar moves to Agents › Hire, reached from the header's primary "Hire a teammate" | **Weak:** one input both opens and hires, and Enter does different things. → Teammates opens people; Hire hires (⌘K still opens a teammate by name) |
| Teammate tile: face with state, Name · Job, status line, "Behind the scenes: …" or "Works on its own", Rename on every tile, whole tile opens | Agents › Teammates: a quieter tile (the status word carries the colour; "with Intake" only where there are staff). Rename and Pause move to the tile's ⋯ menu (shown on hover, focus and touch) | **Weak:** nine Rename buttons, nine "Works on its own" lines and an amber border on every needs tile. → Said once, in colour only where it needs Alex. Rename is two clicks instead of one (accepted, rare) |
| Rename dialog (Name, maxLength 24) | ⋯ menu › Rename, the same dialog; it saves at once as an `agent` subject revision with Undo | **Weak:** it filed a change that applied later. → Live (Decision 1) |
| Ghost tile Hire a teammate; in-progress hire cards (stage bar) | The primary "Hire a teammate"; hire cards stay first in the grid ("Security reviewer · being hired", "Plan ready for you") | — |
| Teammate page `#/team/<key>`: chat, Pause / Resume, Advanced: settings link, model card (Change), Recent work (All work), How it's set up (Show all), Team behind (N), reach card (Set up, Edit, Manage) | `#/agents/<key>`; its chats, with New chat, settle and bring back, at `#/agents/<key>/c/<chat>` (R13, reversed 2026-12-07) | **Weak:** two pages per teammate (`#/team/<key>` and `#/team/agents/<key>`). Noted for Task 16 |
| Hire `#/team/hire`: search, marketplace and area filters, On your team / Available to add, Add, Connect, Finish setup, Open, Advanced, side pane with TeammateSetup, Browse raw modules | Agents › Hire | **Weak:** Add, then "Add <Name>", then setup stages: three steps for one intent. Noted for Task 16 |
| Hire Studio `#/team/hire/<name>` | Agents › Hire › Studio (→ 3b) | — |
| All agents: New agent, Build in Claude, Fleet attention (failed, unexplained), org-tree table (agent, status, now, next run, last result), expand row (Open page, Chat, scorecard), Other runs | Agents › All agents | **Weak:** two filled buttons; "Nothing running" and a "Done" tag repeated on every row; raw task ids. → One primary; empty cells stay empty (Task 16) |
| Agent page tabs Overview, Activity, Handbook (Edit, What it reads, Memory, History, fork / update / revert), Settings (model, effort, heartbeat, parallel jobs, routines, What it may touch / grants, recent changes); Chat, Give it a task, Pause, Pause and stop now | Agents › All agents › `<agent>`. Handbook keeps Your rules, Memory and History; fork, update, diff and the compiled view are **cut** (owner). Agent fields are `agent` subjects saved live with Undo (Decision 1; R4 keeps parallel jobs) | **Weak:** every edit was Review change → File change with an instance.yaml diff. → Live save with "Saved · Undo" (the Settings card in the mockup) |
| Modules `#/team/modules` and Settings › Modules (the same panel): search, tiles with one action (switch, Set up, Connect, Review fix), turn on / off dialogs, advisory banner, Review update, Pinned at <sha> | Agents › Modules only; on / off is the `module` subject kind (live, Undo) | **Weak:** the same page twice, and a sha in tile facts. → One page; the pin goes in details |
| Module page tabs Overview, Contents (connections, routines Pause / Resume, README, Share), Settings, Changes | Agents › Modules › `<module>`. Share → module proposals (→ 3b) | — |
| Library `#/fleet/library`: Show, Tier, search, cards (Install, Open, Scheduled, Connect first), install dialog (plan, unchecked banner, settings, consent tick, progress), Sources (Add source, Review, Remove) | Agents › Library (Task 7's pinned marketplace fetch) | **Weak:** an admin feature (Sources) at the foot of a catalogue. Kept |
| Module pages `#/team/m/<id>`: frame, proposal bar (Discard, Save), Try again, Sign-ins panel (Set, Replace, Clear) | Agents sidebar › Features, `#/agents/m/<id>` | **Weak:** the bar prints `key = {json}`. → It shows the setting's title and value (Task 16) |
| Apps launcher, App Studio | Agents › Features › Apps (→ 3b, R11) | — |
| Sessions list, start dialog, open session (terminal, thread, Stop, Copy phone link) | **Retired** (owner, 2026-12-06) | — |
| Insight › Costs: range, by hour / day, Refresh, overview tiles, limits meters, forecast, caching, wasted, chart, model table, by agent, by kind, costliest tasks, by department, wasted card, features, drill-down | Agents › Costs: overview tiles, limits, chart, By agent, Costliest tasks. The secondary cards (by department, wasted card, insight strip, the 11-column model table, features, drill-down) are **cut** (owner). The limits meters also appear on Settings › Spend | **Weak:** the help text names `spend_day_usd` and "Paperclip". → Plain words; Paperclip is retired |
| Insight › Flow: journey, period, Overview, Timeline, Stages, Rework, Queue, Cost tabs, waterfall dialog | Agents › Flow: Overview and Timeline plus phase 4's "why didn't it arrive" search. Stages, Rework, Queue and Cost are **cut** (owner) | — |

### Connections door `#/connections`

| Today: action or fact | New home | Weak today → fix |
| --- | --- | --- |
| Settings › Connections title, sub, Check again, Add connection | Connections door. "Add connection" is a secondary button; it becomes the primary when nothing needs reconnecting. "Check again" stays, as a quiet button | **Weak:** two filled buttons on one screen (Add connection and a tile's Reconnect). → One primary at a time |
| Sections Added by you, Needs you, Connected, Not connected yet, Built in, Warehouse sources | Needs you · Connected (form-added tiles carry an "Added by you" tag) · Not checked yet (state Unknown, kept unknown) · Not connected yet (a compact list with Connect). Built in and Warehouse sources go in a "Built in" fold at the foot | **Weak:** "Added by you" is a group split by origin rather than by state, and a connected Notion sat above a broken GitHub. → Grouped by what needs Alex |
| Tile: name, state word (Connected, Not connected yet, Not connected, Signed out, Error, Unknown), reason, "N agents", "r read, w write tools", module name in the foot, one action | Tile: name, state word only when it isn't fine, one line saying who uses it ("Used by Nora and Aiden") or what is wrong. A broken tile is wider and holds its Reconnect. Tool counts ("22 read, 11 write tools"), transport and module go in the detail dialog | **Weak:** raw module names in the foot ("engineering", "core"); "Unknown" plus "Not checked yet"; "Connected" printed on every healthy tile. → Teammate names, one state phrase, no word on healthy tiles |
| Tile dialog: Test, Disconnect (confirm), See its tools, Make primary, Reconnect, Add a Google account, setup link, Advanced, facts (read and write, granted to, tools, health, module) | Connections, the same facts in a side pane (`after/connection-detail-*`), plus the new switch "Keep a full copy in your warehouse" (off by default). Its help says agents always read the service live through its tools, and that a feature that needs the full copy turns it on by itself and is named there. The module row goes in a details fold | — |
| Accounts on a connection: Reconnect, Change access, Disconnect, Connect it again, Add a Slack workspace | Connections | — |
| Listed (form-added) connection: Connect, Refresh tools, tool editor, Who uses it, guide, Review every call, Save changes, Remove | Connections | — |
| Connect dialog: callback, paste way, scope picker, device code and QR, phone-number code, secret fields | Connections (sign-in from 3a) | — |
| Add connection `#/settings/connections/add` (name, kind, address, sign-in, bring your own client, header, path, Test, tools, what it's for, docs, review every call, who uses it, Save) | `#/connections/add` | — |
| Organisation picker (Change, radio list, Use <Org>, None of these) | A foot line on Connections: "Signing in with Acme's apps · Change organisation" | — |
| Setup flow sheet `#/setup/<module>` (ways, organisation, choose, paste, connect, pair, device, Slack paths) | `#/connections/setup/<module>` (flows from 3a) | **Weak:** the footer says "finish later in Settings → Modules". → "on Connections" |
| Settings › Model provider: provider and state, Change provider (switch to …), Connect a model, Reconnect, quota and sign-in banners | Settings › Agents › Model and provider: sign-in, key, reconnect, provider choice and the three picks on one page (layout A) | **Weak:** this page saved at once while every other page filed a change. → Every save is live now |

### Settings door `#/settings/<page>`

| Today: action or fact | New home | Weak today → fix |
| --- | --- | --- |
| Frame: side nav (phone: a select and Back), load error with Try again, compiled-config banner, Save / Discard bar with "N changes", ChangeProgress (Filed → Approve → Applying → Live), "Saved as <id>" toast, Advanced fold, drift note | Settings: the same card. After Save, a receipt in the card ("Saved. Daily limit $50 → $80. It holds from the next AI call." with Undo). On a stale base: "Changed elsewhere", the new value under the field, the draft kept, and two choices: "Use $120" (primary, the plan's Reload) or "Keep my $80" (saves again on the new base) | **Weak:** a four-stage progress bar and a task id for a number change; nothing said who changed it last. → Live rows: one receipt, one Undo, and a conflict that names who and keeps the draft (Review Focus 1 and 2) |
| General: Theme (this browser), owner name, owner email (read-only, with a shell command in the help), timezone, time format | Settings › You › General | **Weak:** `ops/setup.sh --reset` in UI text. → "Ask Aiden how to change your sign-in email" |
| Notifications: Phone app (install, turn on, remove, test devices), channel order (↑ ↓ ×, Send a test, Add a channel), news later, summon, agent signature | Settings › You › Notifications. Test message and push devices become the channel modules' page tools (→ 3b) | — |
| Accounts: password, sign out, add someone, people (roles, links, enable / disable), app admins, signed-in browsers, connected Claude apps | Settings › You › Accounts and devices. App admins → 3b with the apps platform | — |
| Autonomy: Off, Tier 0, Full; tier explanations | Settings › Agents › Autonomy (R2) | **Weak:** "Tier 0" as a choice label. → "Off · Safe writes only · Full" (Task 16 copy) |
| Spend: per day, per month, per task (USD); a long sub naming the "model gateway" | Settings › Agents › Spend, with usage beside each limit ("$3.42 spent today") | **Weak:** full-width number fields, jargon, and the limit shown without what has been used. → Fixed-width fields, plain words, a meter per limit |
| Model provider picks (agents and chat, reviews and checks, advisor) | Settings › Agents › Model and provider | — |
| Updates: version (name and sha), last change, Update now (twice), Auto update, release notes | Settings › System › Updates (→ 7 actions) | **Weak:** Update now appears twice, and there is a 12-character sha. → Once; the sha in details |
| Board access: exposure, computers limit (Advanced), Connect your Claude | Settings › System › Board access (→ 7 apply) | — |
| Backups: backup repository | **Retired** (R3: no scheduled backups) | — |
| Settings › Modules (embeds the Modules panel) | Agents › Modules (the duplicate goes) | Plan gap: the feature map has no row; it is the same panel as `#/team/modules` |
| Settings › Skills: checkbox per skill (raw id), Save | Agents › Library › "Skills every agent gets" (owner, 2026-12-06); skill names in place of raw ids. Its settings kinds are R9's | — |

## Plan gaps found

1. **Settings › Modules** has no feature-map row. It is the Modules panel embedded a second time, so it maps to Agents › Modules.
2. **Settings › Skills** had no feature-map row. Owner: it moves to Agents › Library.
3. **Home › Your day** is missing from Decision 9's Home list. The owner keeps today's Home arrangement, so it stays first.
4. **Apps** loses its top-level door and becomes the first module page in the Agents sidebar, which costs one extra click on
   desktop (Agents, then Apps). This follows the spec (module pages in the Agents sidebar) and is listed below.

## Clicks: today against the new frame

| Job | Today | New | Note |
| --- | --- | --- | --- |
| Answer something that needs Alex | Home: hover, then a button (1) | Same (1) | — |
| Reconnect GitHub | Banner Reconnect (1) | Same (1), from every door | — |
| Open Connections | Settings, then Connections (2) | Connections door (1) | Better |
| Change the model provider | Settings, then Model provider (2) | Settings, then Model and provider (2) | Same, and sign-in is now on the same page |
| Change a spend limit | Settings, Spend, edit, Save, then wait for Filed → Live (4 and a wait) | Settings, Spend, edit, Save (4, live at once) | Better |
| Undo a setting | Not possible (file a new change) | Undo on the receipt (1) | Better |
| Open Costs | Insight (1) | Agents, then Costs (2) | One more. The spend figure needs no click: it is on the Agents door |
| Open Decisions | Insight, then Decisions (2) | Agents, then Decisions (2) | Same |
| Open Apps | Apps (1) | Agents, then Apps (2) | One more (spec: module pages in the Agents sidebar) |
| Open a module page (Code review) | Team, then Code review (2) | Agents, then Code review (2) | Same |
| Open Scheduled | Tasks, then Scheduled (2) | Same (2) | — |
| Rename a teammate | Team, then the tile's Rename (2) | Agents, ⋯, Rename (3) | One more, rare. It removes nine repeated buttons |
| Phone: open Settings | More, then Settings (2) | Same (2), now at the top of More | — |
| Phone: open Costs | More, then Costs (2) | Agents tab, swipe the page strip, then Costs (2 taps and a swipe) | Slightly worse. The More sheet could list Costs too if the owner prefers |

Placement alternative A (Decisions under Agents › How it's going) gives Decisions back its Insight neighbours but costs the
same two clicks. Alternative B (Library and Modules under Connections) makes adding a capability one door, but splits Hire
from the rest of "add to your team".

## Cut candidates and the owner's rulings

Evidence is code size and overlap from the source. Usage is **not measured**, because the board has no usage telemetry.
"Rarely used" is a judgement from the code, the design guide and fixture data, not a count.

| Feature | Cost | Evidence | Proposal |
| --- | --- | --- | --- |
| Tasks › All (five columns, drag, quick add, carried-over bar, Recurring and Done columns) and saved boards with chip filters | `TaskTools.tsx` 409 lines (about 230 of them board machinery), about 450 lines in `App.tsx` (columns, drag, drafts, keys), `components.tsx` cards and menus, the `views` API with revision conflicts | `docs/design/board-ui.md` already says "Kept for the owner to rule on"; `Tasks.tsx` calls All "the old five-column view". Its keys contradict Mine's (`x` is Done in All and Dismiss in Mine) | **Owner: saved boards cut; All kept, with keys made consistent across Mine, Delegated and All** |
| Flow's Stages, Rework, Queue and Cost tabs | `Flow.tsx` 860 plus `flow-charts.tsx` 356 | Engineering metrics (p85, p95, cumulative flow, rework rounds). The Cost tab repeats Costs | **Owner: cut the four tabs** |
| Costs' secondary cards: by department, wasted card, insight strip, the 11-column model table, features table, drill-down | About 300 of `Costs.tsx`'s 888 lines | Three one-dimensional splits of one total; the wasted figures appear twice; the features table repeats the task page's feature-cost strip | **Owner: cut** |
| Settings › Skills page | 57 lines plus a settings kind (R9) | A raw id per row, no empty state, and it overlaps the agents' own skill lists | **Owner: moved to Agents › Library** |
| Organisation picker | `Organisation.tsx` 161 lines plus about 60 in `SetupFlow` | Shown only when the catalogue lists an organisation; three modes and three labels for one apply | Keep (company installs need it), but as a single line on Connections, as mocked |
| Handbook fork / update / diff / history / "What it reads" | About 160 of `AgentHandbook.tsx`'s 295 lines, plus a hand-rolled line diff and its own dialog | "Your rules" covers lasting preferences; four sub-tabs inside a tab | **Owner: fork and diff tools cut** |
| Approval batch select (Select, Approve N, Reject N) | About 65 lines plus CSS | Only useful with two or more owner-tier cards at once, which full autonomy makes rare | Cut |
| Task page extras: Bring back, Settle, model and effort override, the lineage side chat | Bring back about 45, override about 55, side chat about 110 of `Lineage.tsx`'s 326 | Bring back duplicates Snooze; Settle and the side chat stay (R13, reversed 2026-12-07: the owner keeps several chats, settling and the side chat) | Cut Bring back; keep Settle (on chats) and the side chat |
| App Studio's operations tab (deploys, logs, health) | About 100 lines | Operations inside a build UI, with shas and container log lines | Move to the apps module page when 3b ports it |
| Home Tips block | About 50 lines plus persistence | Pure education; repeats ⌘K, ⌘J and Hire, which the frame already shows | Cut after Get started is done |

## The new screens: one primary each

| Screen | Primary action | Everything else |
| --- | --- | --- |
| Home | None. The work is in the rows, and a hovered or focused row shows its own answer | Quiet |
| Agents › Teammates | Hire a teammate | ⋯ menus appear on hover or focus |
| Connections | Reconnect (on the GitHub tile) while something is broken, otherwise Add connection | Check again is quiet; Connect buttons on the not-yet list are secondary |
| Settings card after Save | None: the receipt's Undo is a text button | — |
| Settings card in conflict | Use $120 | Keep my $80 is secondary |
| Phone More | None (navigation) | — |

## Review against the floors (Step 3)

- **Contrast.** A script measured the computed colour of every text node on the six screens, the phone More sheet and
  the connection detail pane, in light and dark, at 1512 and 390 wide. Every one meets AA. State colours always come with a word, and
  status dots are never the only signal.
- **Viewports.** The mockup was captured at 1512x982, 1920x1080, 2560x1440, 1024, 768 and 390, light and dark. Nothing
  scrolls sideways at any width (the capture script checks `scrollWidth`).
- **Contrast check.** A negative control (light grey text on white) is flagged at 1.92:1, so the check does catch failures.
- **Non-text contrast.** Today's `--border-strong` gave control borders 1.55:1 (light) and 1.66:1 (dark). The owner had
  it fixed: the mockup's tokens now use `light-dark(#80889a, #6a6a78)`, 3:1 or better on the page, the column and every
  surface in both themes. Task 16 carries the value into `core/web` tokens.css. The focus ring passes (5.29:1 light, 7.92:1 dark).
- **Primaries.** One primary per screen; see the table above.
- **Fresh-eyes critique.** A separate reviewer saw only the before and after pairs and the guidelines. Fixed:
  - the New and Upcoming links on Your day, and Select on Needs you, which had been dropped;
  - equal-height paired cards;
  - Rename visible on the teammate tile's ⋯ menu, and "Behind the scenes: …" restored;
  - the active hiring stage marked;
  - GitHub kept as a tile with its facts on Connections;
  - Tasks bridge and Check again restored;
  - the AI model line no longer truncated;
  - limits shown as "$3.42 of $80";
  - the per-task copy;
  - the conflict state's choices, which no longer lose the draft;
  - key hints hidden on the phone, and two-line rows on the phone;
  - a lighter More sheet.
- **Design decisions the mockup keeps, with the reason:**
  - *Row answers only on hover.* This is today's rule (`board-ui.md` Home). The mockup shows a J/K-picked row. At phone
    widths the mockup hides the row actions and does not draw the drawer; on touch the intended behaviour is that tapping a
    row opens the task, where every action lives.
  - *Keep Apps top-level, and spend beside Settings.* Decision 9 and spec 11.6 put module pages in the Agents sidebar and
    the spend figure on Agents. The owner then picked layout A.
  - *A Hire sidebar item beside the Hire button.* The sidebar is navigation and the button is the page's next step. Hire
    needs a sidebar row for its own page.
  - *Skills, Modules and Backups missing from the Settings sidebar.* They are mapped above: Backups is retired (R3), Modules
    moves to Agents › Modules, and Skills moves to Agents › Library.
  - *Phone More lost the Agents pages.* They are on the Agents tab's page strip, and Scheduled is a Tasks tab and Decisions is an Agents page.
    More lists only what has no tab.

### Second pass (layout A, today's Home)

The owner picked layout A and kept today's Home arrangement. After that change a second fresh-eyes critique ran on the
changed screens.

- **Fixed:**
  - Reject is quiet on a hovered row, so Approve is the only filled button.
  - The phone banner is one line (name and Reconnect); the impact sentence shows from tablet width up.
  - "Last scan failed" wording.
  - The warehouse switch has shorter copy and an "Off" label beside it.
  - The conflict state says the new value once (in the receipt) and no longer shows two limits.
- **Judged wrong, with the reason:**
  - *Apps and Insight need a top-level link.* This is the owner's layout A. Apps is in the Agents sidebar, and Costs, Flow
    and Decisions are together under How it's going.
  - *Hire has three entry points.* The sidebar row is Hire's page, the header button is the Teammates page's next step,
    and Home's tile is today's, which the owner kept. The free-text "describe a teammate" box lives on the Hire page.
  - *Make "Keep my $80" primary.* The plan's conflict path is to reload to the newer value; keeping the draft is the
    deliberate second choice.
  - *Lighter button borders.* The owner asked for every control border at 3:1, and buttons are controls.
  - *Phone More lost items.* Costs, Flow, Decisions, Modules and Library are on the Agents tab, Scheduled is a Tasks tab,
    and Sessions is retired.

## Walked at PR 5 (phase 5 gate)

Checked on the built web over a kernel from `dev:board --state full`:
- **Every mapped destination loads** at the six sizes, light and dark (Home, Tasks, Scheduled, the Agents pages, an agent's page, a module frame, Connections with its banner and Add, every Settings page, a setup flow with a paste step, sign-in, consent and first run's four screens), with no sideways scroll at 390.
- **Every retired address still lands.** `#/team…`, `#/insight/…`, `#/fleet/library`, `#/reviews[/…]`, `#/settings/(connections|skills|modules)`, `#/setup/<module>`, `#/tasks/(decisions|costs|flow)` and `#/agents/<key>` redirect to their new home. Three bare forms (`#/team/`, `#/insight/`, `#/fleet/`) and `#/team/hire/<name>` land on Home.
- **The actions behind the gate and the flow tests:** a spend save with its receipt, Undo, a second page's "Changed elsewhere", Autonomy gating the next write, and a paste step stored and reaching its connection. The other rows' actions are covered by the web's own tests (`core/web/test`, 224 cases); no click-count regression was found, and none was measured row by row.
