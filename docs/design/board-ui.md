# The board's design guide

The Board (`core/web`) is the owner's daily surface, a React app the kernel serves on its one listener and feeds from its
Board API. It has one kit: tokens in `core/web/src/ui/tokens.css`, components in `core/web/src/ui/` (import from `./ui`),
their styles in `ui.css`, the frame in `Shell.tsx` and `shell.css`. Agent-built apps have their own system (shadcn on Radix palettes): [design-system.md](design-system.md). The two
share the taste below, not tokens; change one without the other.

The Board meets the same floors as every app (`[R:delivery.board-ui]`); its checks are in `review-checklist.md` beside the
design system's guidelines.

**The look:** Stripe's polish and Linear's crispness, with more colour. Moderate radius that shrinks with the element,
never a pill. Dense but calm, little wasted space. Fluid at every size (1512, 1920, 2560 and a phone): clamp() gutters
and type, grids that add columns, never a narrow column in the middle of a big screen.

## The five doors

The top bar (`TopNav`) holds five doors, then Search (⌘K) and Ask Aiden (⌘J, from anywhere). It carries no shortcut hints
and no spend; Help lists the keys and Costs shows the money. Home carries the count of what the agents ask of the owner;
Agents carries a live dot while agents work. A door with several pages has a sidebar on its left
(`sidebarOf` in `Shell.tsx`); on a phone a bottom bar replaces the top bar's doors. The Settings door has its own category nav.

| Door | Routes | Holds |
| --- | --- | --- |
| Home | `#/`, `#/approvals/<id>` | What the agents ask, the owner's to-dos and day, and the team ([Home](#home)). `#/approvals/<id>` opens that card in Home's drawer. |
| Tasks | `#/tasks[?view=mine\|delegated\|planning\|all]`, `#/tasks/scheduled`, `#/t/<id>`, `#/r/<id>` | Mine, Delegated and All; Planning (the owner's five columns) opens from "Plan my week". All is Planning plus Needs attention, with the agents' working and queued work in Today and their done today in Done. Then Repeats; a task's page and a run's trace open over the page beneath. |
| Agents | `#/agents`, `#/agents/t/<key>[/c/<chat>]`, `#/agents/all/<key>[/<tab>]`, `#/agents/add[?view=installed]`, `#/agents/modules/<name>[/<tab>]`, `#/agents/costs`, `#/agents/flow`, `#/agents/decisions`, `#/agents/m/<id>[/<sub>]` | Team and Add; "Manage" (Costs, Flow, Decisions); under "Apps" the set-up pages you work in, then "More apps". A page about one agent opens from that agent. |
| Connections | `#/connections`, `#/connections/add`, `#/connections/setup/<module>` | Outside systems only: what needs the owner, what is connected, services to add (with their saved copy in each one's details), adding in two steps, Organisation, setup flows. No AI-model sign-in lives here. |
| Settings | `#/settings[/<page>]` | You (General, Notifications, Accounts and devices), Agents (Model and provider, Autonomy, Spend), System (System parts, Updates, Board access). |

Also `#/help`, `#/sign-in` and `#/consent` (no door).

- **Teammates** live in their own namespace, `#/agents/t/<key>`, so no agent key can collide with a page name; `#/agents/all/<key>`
  is the agent's page (Overview, Activity, Handbook, Settings tabs, and Chat for a teammate).
- **Redirects:** `MOVED` in `pages.tsx` rewrites, once with `replaceState`, the moved addresses that stored links still carry
  (`#/agents/hire`, `#/agents/library`, `#/agents/modules`, `#/agents/all`, `#/fleet/library`, `#/settings/connections[/add]`, `#/setup/<module>` and `#/c/<task>`: a source's reconnect link, a chat link in a
  message). Nothing builds them any more; the rows stay, because a link already sent cannot be rewritten. `#/t/`, `#/approvals/` and `#/r/` never move. A
  change that moves an address repoints everything that builds it and adds a row for the links already stored; the older board's addresses are retired.
- Settings › Skills is the list of skills every agent gets (the setting `agent_skills_all`; the Library adds more); agents, repeating tasks and apps are added under the Agents door, on Add.
- **Words.** A person reads four nouns: agent, task (once or repeating), app and connection. Code, developer docs, the CLI
  and the manifest say "module". The board's lint rule `board/no-retired-noun` keeps the old nouns out. The names of a state (Ready, Working,
  Not set up, Needs you, Waiting on someone and the rest) are defined once, in `core/sdk/src/state-names.ts`.

## Talking to the kernel

- **One typed client:** `core/web/src/kernel.ts` (`api(key, { params, input })`, `SignInRequired`, `HttpStatusError`) and
  one `kernel-<area>.ts` per area (`-agents`, `-chat`, `-connections`, `-home`, `-modules`, `-settings`, `-tasks`, …). A call
  names its route by the contract's key (`api("POST /api/tasks/:id/plan", …)`), and its input and answer take the route's
  types. The web imports the contract as types only (`core/src/board/contract.ts`; dependency-cruiser `web-contract-only`),
  so a shape lives once, in the contract. A component calls a client function, never `fetch`.
- **Cache:** `queries.ts` names the reads (`QUERIES` and factories such as `taskQuery(id)` or `settingsQuery(scope)`), each
  with the live events that change it (`on`); `cache.ts` holds them and `useQuery(query)` reads one. A view shows its last
  answer while it refetches.
- **Live updates:** `events.ts` keeps one `EventSource` on `GET /api/events`, opened by the signed-in frame. An event names
  what changed, ids only: `approvals`, `tasks`, `chat`, `fleet`, `connections`, `setup`, `home`, `settings`, `updates` or
  `apps`, with the task (and for `connections`, the connection and module) it is about. It refetches the active queries
  that list it, after their `settleMs` of quiet (a burst refetches once, at least every 6 s); a `scoped` query (a task, a
  chat) ignores an event naming another task. A refetch that finds a read still running waits for it, then reads once
  more. A view that needs the event itself (a sign-in waiting on its own connection) uses `subscribe`. On `reset` (the
  server's log moved past what the stream can replay) every active query refetches. While nothing has been heard for
  60 s (refused, signed out, buffered by a proxy) one shared backstop refetches them on a visible page. Live chat text is
  a second stream per task (`GET /api/tasks/:id/stream`).
- **Sign-out:** a 401 `signed_out` from any read (`kernel.ts` `onSignedOut`) makes App show Sign in in place of the whole
  frame, so nothing is left to ask the kernel again; the cache is cleared. A sign-in reloads the page. A form's wrong
  password answers 401 with its own code and stays the form's answer.
- **Frame services:** `go` (route.ts), `useMobile()` (util.ts) and `toast` (toast.ts, drawn by the frame) are imports,
  not props.
- **Saves:** every setting, agent field, grant, schedule and module toggle saves through `POST /api/settings`, carrying the
  `base` revision of each subject the page showed. A card keeps one local draft and one Save/Discard bar; after Save the
  bar is a receipt ("Saved", with Undo for 30 s and in the page's History row; `POST /api/settings/undo`). A stale `base`
  is refused as `stale_base`: the card shows "Changed elsewhere: <value>" with "Use <theirs>" (drop the draft, take the
  current value) and "Keep mine" (re-save the draft on the new base), and keeps the draft until one is chosen. An agent's
  text fields (rules, handbook, title, description) keep each edited field's text with the revision it was read at
  (`useFieldDrafts`): an untouched field follows the page, an edited one stays and offers the same two choices alone. A map
  or list setting edited as JSON holds Save while its text does not parse. A setting
  the host applies shows "Applying…", or "Saved. Applies when the updater is running." when no updater is connected.
  Forms render from the setting's declaration (`SettingDecl`): a segmented choice for two to four values, a number with its
  bounds checked before Save, a URL, a list.
- **Tasks' one key map** (`task-keys.ts`): Mine, Delegated and All bind every key to the same action. J/K (or arrows) move,
  Enter opens, E done, X dismiss (close as cancelled), A assign, L later, and a number key moves the row to that column of
  the view (Delegated's columns are the kernel's lanes, so it has none). Keys are off while typing, with a modifier, or
  with another layer (a dialog, menu, palette, picker, task page) open.
- **Sign-in** (`SignIn.tsx`, `FirstRun.tsx`, `#/consent`): board routes on the same origin as the API. `#/sign-in?next=<url>`
  continues only to a Board page (`#/…`) or one of two kernel routes on this origin, `/auth/app-handoff` and
  `/oauth2/authorize`; `nextOf` parses the value the way the browser will and refuses other origins, control characters,
  spaces and backslashes, so `next` is never an open redirect.

## Connections: proving a sign-in

Each provider has a flow test against a recorded or fake provider, covering redirect, token exchange, refresh and revoke
(`core/test/flows/phase5-signin.test.ts`). Real-provider proof happens at our instance's cutover, on the new core, with
real accounts. A provider our instance doesn't use stays listed as blocked, with its reason (in the PR body, not here).

## Working on the UI

`bun run dev:board [--state fresh|empty|full] [--slow <ms>]` (in `core/`) runs the Board web against a real kernel: it
starts the core with the Board on its one listener over its own fresh database (Postgres at `DATABASE_URL`, else the one
`bun run db` starts), seeds neutral fixtures (`core/scripts/seed-board.ts`: Alex at Acme, a small team, work in every
state), signs the owner in, and serves Vite on :5173 (printed). Agents run scripted bodies, so nothing calls a model.
`fresh` is a new install (Home's Get started), `empty` is set up with no work, `full` has everything on every door;
`--slow` delays each answer to show loading states. Ctrl-C stops everything and drops the database. There is no mock API:
one API, one set of shapes. Check a change at 1512, 1920, 2560 and 390 wide, in both themes.

## A page

```tsx
<Page>
  <PageHeader title="Apps" sub="What runs on your server." actions={<Button variant="primary">…</Button>} />
  <Section title="Running" count={n}>…</Section>
</Page>
```

Build only from `core/web/src/ui`: pages compose the kit, never restyle it (extend the kit when something is missing). Add
only the page's own layout, in its own small CSS file. An item's page (agent, module, app) adds `crumb`, `face`
and `status` to its `PageHeader`, puts `hueClass(name)` on the `Page`, `Tabs` under the header (each tab its own URL),
and `.ui-split` for the work on the left and a rail of `Card`s with `Facts` on the right.

| Need | Use |
| --- | --- |
| A state (working, connected, failed, waiting on you) | `StatusDot`: `working`, `ok`, `needs`, `failed`, `idle`, `done`, `info`, `busy`, `hue` |
| A fact (a count, a kind, a version) | `Tag` (`neutral`, `accent`, `ok`, `needs`, `failed`) |
| The parts of one page | `Tabs` |
| A filter or a choice of two to four values | `Segmented` |
| An action | `Button` / `LinkButton`: one `primary` per view (solid brand gradient `--brand-grad`, white text, 600, 40px; never restyle it per page), `quiet` for the least important, `danger` for removal |
| A list of tasks | `DigestRow` (`cols`: the same row as Home's, in columns), one card of sections as on Tasks |
| A collection (modules, apps, connections) | `TileGrid` + `Tile` (one target per tile, its action raised above it) |
| A number and its trend | `StatBlock` (with `bars`); a count or cost that changes: `Ticker` (`ui/Ticker`) |
| A few label/value facts | `Card` + `Facts`; a usage bar: `Meter` |
| A form | `Field`, `Input`, `Select`, `Switch`, `Checks`; a setting: `FieldRow`; a model: `ModelPicker` (the one model picker, fed by `useModelCatalog`) |
| Something new or wrong above the content | `Banner` (`info`, `warn`, `danger`) with one action |
| Nothing to show | `EmptyState`, which says what to do |
| Loading | a skeleton shaped like the content (`Skeleton.tsx`), never a spinner |
| A short decision | `Dialog`; extra actions: `Menu`; an icon: `Icon` (`ui/icons.tsx`) |
| A teammate (an agent the owner talks to) | `TeammateChip` (face, "Name · Job"; `faceStateOf` for its state); a face alone: `Face` |
| A block of Home | `SectionCard` (title, amber `count` of what needs the owner, `meta`, one `action`; `flush` for rows) |
| What happened while the owner was away | `DigestList` (top three, "All N →") |
| A conversation beside the page (Ask Aiden, off Home) | `SidePanel` (header face and actions, composer in `footer`) |
| Progress through a short flow | `Stepper` ("Step 1 of 3 · label") |
| A choice shown as cards | `OptionCard` (`radio` or `checkbox`, a real input) |
| Detail most people skip | `Disclosure` |
| A keyboard shortcut | `Kbd` |

**Layout:** a page's content caps at `--page-max` (1920px) and centres beyond it (the frame's padding, so the scrollbar
stays at the edge). Grids are fluid: `repeat(auto-fill | auto-fit, minmax(min(100%, X), 1fr))`; never a narrow column.


## Tokens

- **Colour**: every colour is a token, `light-dark(light, dark)`. Light is a cool near-white page (`#f6f7f9`) with white
  surfaces, blue-grey borders and ink, and an indigo accent; muted and faint text stay at 4.5:1 or better on every surface.
  **Dark is OLED black** (page `#000`): cards and panels lift on dark-grey surfaces with hairline borders and a faint top
  highlight (`--lift`), since shadows can't show on black. One hue per item (`hueClass`) colours its face, tab underline
  and charts.
- **Type**: one family (Inter, else the system face). Fixed small steps for dense UI (`--text-3xs`…`--text-body`), fluid steps above
  (`--text-row`…`--text-3xl`). Sentence case everywhere; no uppercase labels.
- **Space**: a 4px grid (`--sp-*`); page gutters `--gutter`, `--page-top`, `--stack`.
- **Radius**: tags 5px, controls 8px, cards 10px, dialogs and columns 14px; never a pill.
- **Elevation**: `--shadow` at rest, `--shadow-hover` lifted, `--shadow-lg` for overlays.
- **Layout**: `--page-max` (1920px) caps a page's content; `--pane-w` is a side pane's width.
- **Faces**: the face palette (`--face-*`: ten background and shirt pairs, ten skins, nine hair and brow colours, one look
  per accessory) is the only illustration colour, the same in both themes, and lives only in `tokens.css`. A module picks
  a teammate's face as a kit spec (`teammate.face: {hair, accessory, body, skin, hair_color, palette}`,
  `core/web/src/ui/face-kit.ts`) or ships an image; with neither, `Face` draws one from the agent's key (`kitFromSeed`).

## Motion

Fast and in answer to an action: `--instant` 90ms (presses), `--fast` 160ms (hovers, exits), `--medium` 220ms (things
arriving), `--slow` 320ms (meters); `--ease-out` in, `--ease-in` out, `--ease-spring` for a small settle. Pages
cross-fade (View Transitions, `App.tsx` `setView`); counts tick. Working states breathe in a small dot, never a large
animated area (OLED smear). `prefers-reduced-motion` makes every transition instant (`ui.css`), so a page needs no rule
of its own.

The motion classes, on tokens: `.enter` arrives rising `--enter-y` over `--medium` (stagger siblings with `style={{"--i": n}}`,
`--stagger` apart); `.lift` rises `--lift-y` with `--shadow-hover` on hover; `.press` shrinks to `--press-scale` while pressed.
Panes slide in over `--medium` and leave over `--fast`; a `Disclosure` and a receipt collapse over `--medium`. A Home row leaves over `--instant`; a dismissed or ticked-off one goes at the click with no collapse, and the next to-do takes its place in the same paint, so the list keeps its height (Home reads more rows than it shows). The kernel's refusal brings it back. That is the
whole vocabulary: enter, lift, press, pane slide, collapse, with one `prefers-reduced-motion` block in `ui.css`. A face's own motion (a working bob and glance, a needs-you ring,
a blink) is CSS too, so reduced motion stills it on its resting frame.

## Accessibility

Every control is a real button or link, reachable by keyboard, with `--ring` on focus; text meets AA on every surface in
both themes; state is never colour alone (a `StatusDot` has a word); dialogs trap focus and close on Escape; phone
inputs are 16px (no zoom).

## Rules the lint enforces

`bun run lint` in `core/web` (Oxlint with the Board's plugin `oxlint-plugin.mjs`, and stylelint; CI runs it): no raw colours
or px font sizes outside `tokens.css`, and no class the kit replaced (`legacy-classes.json`, each with what to use instead).

## Home

`Home.tsx`, one read (`GET /api/home`). Under the greeting, always, is the chat box ([Chats](#chats)). While setup is left: the greeting with what is next, **Get started**, and the roster
(every teammate's face, opening that teammate). After it: a warning banner while no channel can reach the owner (one line,
**Set up** opens Settings › Notifications; see [work](work.md#owner-notices)), the greeting, then two columns
from 1180 px (one below it): the list card, what needs the owner, and a rail of what to know, **Today** over **You're waiting on**,
one line a row. The rail ends about where the list does: You're waiting on shows as many rows as fit, the rest behind "Show more".
Today folds finished meetings behind "Show N earlier". A column with nothing in it is not drawn. Then the team, a tile each with their name, job and state (`HomeTeam.tsx`; hidden staff never appear; two per row on a
phone). A teammate who can't work says "Not set up": everyone with no model, else one whose connections are missing. A block
with no data is left out, never shown empty. A source that was never connected shows no error; a lost one does.

- **The list card** (`HomeRows.tsx`) has two groups, classified in one query (`NeedRow.group`, `board/reads/needs.ts`):
  - **Your agents are asking**: module questions, agent questions, approvals, unconfirmed sends, failed and stopped work, and
    a problem raised to the owner (an incident, or no agent can run). Live module questions first,
    then questions and approvals newest first, then the rest. The badge, the greeting's count and a tile's "Needs you" are
    this group's size (`Needs.asks`), and it is never paged.
  - **Your to-dos**: the owner's own tasks: first those a blocked agent task waits on ("An agent is waiting"), then any an agent
    filed under its own task, `needs-response` and, after setup, the tasks of Today, once each; put-off rows and `waiting-on`
    tasks are out. The first ten show, "Show more" reads on. A tick closes the task as done and × dismisses it, each with
    Undo; on a touch screen "⋯" opens the drawer, which has Later. Here and in Tasks' Mine, tasks the owner has not ranked go newest first by
    number, which no edit changes, so a list never reorders by itself.
  - **Dismiss** closes a row's task as cancelled, with Undo (Reopen on an agent's task), on every row whose task can close (`NeedRow.closes`): the owner's
    tasks, questions, failed and stopped work. A chat never closes, so its rows have no Dismiss.
- **Parked work** (`board/reads/stopped.ts`) is the owner's own (filed by them on the Board or from a connected app, or
  started by their words, whoever opened its chat) and the settler's `settle:` tasks, which nothing else tells them of.
  Work stopped for one cause they can fix (a provider's credit or sign-in, the spend limit, a connection) is one row per
  cause and account: the cause, how many tasks wait, its one button and a link to each. Each has Try again,
  except under the spend limit, where work continues by itself (`work/capped.ts`); after a provider's fix one that works starts
  the rest (`work/retries.ts`), and the row says so. Settle work with no such cause is one
  row, "Some work stopped and needs another try."; the owner's is a row per task. A row stays while its work is parked,
  whatever else runs, and has no Later.
- **A row is answered on the row** where the row shows all of it: an approval whose card is complete and short, up to three
  options of a question whose whole text shows on the row, a module question (beside its quote, off at its deadline), Try again, Carry on (posted as a comment).
  Otherwise its button or title opens the right-hand drawer (`HomeDrawer.tsx`) with every action. A row links to its source
  where the task carries an address. One button on the page is filled: the first ask's.
  Each row's words come from the kernel (`NeedRow.title` and `why`; failed and stopped work use `reads/failure.ts`); a task
  whose runs failed is counted once however many wait for a retry, and asks and cards are never merged.
- **A card shows the content first** (`board/reads/write-card.ts`): To, From, Subject and text for a send, the event's
  fields, else every argument by name. A settings change shows what it changes in words (`settings/say.ts` binds them into
  the request when it is filed, so a phone's notice and the AI reviewer read the same), a fleet operation its sentence, and
  nested data reads as labelled lines. **Approve is one tap only when the kernel marks the card `complete`**: every argument
  is on it, unshortened and readable. An argument the layout does not know, an id that points at content held elsewhere,
  nested data, attachments, a cut value, hidden characters or a plan with more than one changing request make it
  incomplete, and Approve stays off until "Show full
  request" is opened. The decision is bound to the digest of the whole request either way. While Approve is blocked the
  primary button is "Show full request", which opens and scrolls to it. The reviewer's line is amber only when it objected
  (`review.concern`).
- **A chat** says which tool runs now (the stream's `step` event: names only, never arguments), why a failed run stopped with
  one action for that cause (`board/reads/failure.ts`; the raw reason under "Technical details"), and shows the files a run
  attached inside its reply (`core.attachments.attempt_id`), from the signed-in attachment route. Answers have Copy.
- **On a phone** an install sheet shows once after setup (`InstallSheet.tsx`); a tapped notification opens its card, else its
  task. An answer cannot be taken back: Home's row sends on the tap of an option, the drawer picks first and sends with a second tap, and neither has an Undo.
- **Keys** (`needs.ts`): J/K move, Enter opens, E does the row's main action, X dismisses, S is Later. Off while typing or with another
  layer open. Later hides a row until 08:00 next day, per account, with Undo.

## Chats

A chat never needs finishing: there is no Done or Archive. Every chat started on the Board is a new one (`POST /api/chats`);
follow-ups are typed where it is open. An agent's standing chat, where its Slack, Telegram and WhatsApp DMs continue, is
listed as "Messages and updates".

- **Files on a send** go before the words reach the agent: a new chat's first message sends its files in the chat POST
  (a retry resends the same request id, so neither chat nor files duplicate), and a follow-up uploads its files before
  its comment. The agent reads them from its task context.
- **One open chat** per page load (the store in `AskAiden.tsx`), shared by Home's box and Ask Aiden; a reload starts at a new
  chat. "@Name words" starts a new chat with that teammate and shows it; "@Name" alone opens their empty composer.
- **Home's box** (`HomeChat.tsx`) rests as the composer in one row with "Recent chats" (a dialog). A send grows it once to
  `clamp(360px, 60dvh, 560px)`, and its height never follows what is in it: the conversation scrolls inside. Its head has the
  title, New chat, Open full page and Close (back to a new chat). Sending never scrolls the page. While Home is in front,
  Ask Aiden (⌘J, the palette, a button on the page) focuses the box. On a phone the box stays a composer, a send opens the
  chat's page, and Ask Aiden is the full-screen sheet with the recent chats.
- **Ask Aiden** off Home is the same chat in a side panel; on a new chat the recent ones are listed under the composer.
- **The list** (`ChatList.tsx`) is flat, newest first: ten at a time (five under the panel's composer), then "Show older
  chats". A row links to Slack where the chat has a thread there.

## Tasks

`Tasks.tsx` (`#/tasks`): a tool row (tabs, Project | Source | Agent filters, List | Board) over one card of sections.

- **Mine** is what is assigned to the owner (`own-tasks.ts`): New, Today, Upcoming, Later. **Delegated** is the kernel's lanes:
  Working, Waiting on you, Blocked, Queued, Done today. **All** is the full board. **Repeats** (`#/tasks/scheduled`) is the one
  list of repeating tasks, a line each under column names: agent, time, next run and last run (its words are the link to the
  run). The time is the button that changes it, with a picker (how often, which days, at what time; Custom for any other
  schedule); Run now and Pause sit on the row, and Stop repeating, for a task the owner
  made, is in its "…" menu. One an official module declares says "Comes with AidenHQ" behind the name; those it declares
  `maintenance: true` are folded away at the end. Planning links to it (key R). Saved boards do not exist.
- A row is Home's `DigestRow` in columns; the assignee chip opens `AssignPicker` (one component for every trigger: a
  suggested agent, You, then every agent; handing a Working task to another agent confirms first; every assign ends in a toast
  with Undo).
- The drawer (`tasks-drawer`) shows the task's facts, Source, About, Subtasks and Activity, with the comment box as the one
  way to write on a task; "Open task" is `#/t/<id>`.
- A fresh install's empty Mine says "Nothing here."; an empty Delegated says nothing is delegated yet.

## Agents

A teammate is an agent with a `teammate:` block (its module's: `job`, `does`, the plain line its card shows, and a `sample`
shown only marked as an example); the rest are hidden staff behind one. The owner meets
teammates as "Name · Role" everywhere (`TeammateChip`: Home, Team, Add, chat headers, the "@" list, the palette and the assign picker); hidden staff appear only under Team's "Behind the scenes" and in a teammate's "behind" list. A module identity that takes no task (`calls.as`) is `internal: true`.

- **Team** (`#/agents`) is one page: a card per teammate with its state and at most one problem, then "Behind the scenes" with
  every helper. A teammate's chat is the **Chat tab** of its agent page (`#/agents/t/<key>`, with the other tabs under
  `#/agents/all/<key>`). The tab is a new chat's composer beside the agent's [chats](#chats);
  `/c/<chat>` is one of them. On a phone a chat is the whole screen under one header (back, face, name and job, search, "…"):
  the menu holds the agent's other tabs, its chats and reach, New chat, the chat's Details and Last run, and Pause.
  Pause pauses only the teammate; "Pause every agent" is one save, with Undo.
- **Add** (`#/agents/add`) is one page. **Browse** describes a new agent or finds agents, repeating tasks and apps across
  sources; **Installed** (`?view=installed`) turns them on and off and sets them up, each opening its page. A module's kind is
  what it brings (`brings`, from its manifest). A package that only brings a connection is listed under Connections, and
  system parts under Settings › System parts. Add and Get
  started run one setup sequence (`TeammateSetup`).
- **Costs**, **Flow** (journeys) and **Decisions** (the write record) say how it is going.
- **Module pages** (`#/agents/m/<id>`): a module's `board.pages` views, in the sandboxed frame (`ModuleView.tsx`), listed in the
  Agents sidebar under Apps once the module is set up (`PageRow.ready`, from what the module declares); "More apps"
  lists the rest. A page whose module has one agent opens from that agent's page instead (`agentOfPage`). A page's proposed settings change shows in the bar outside the frame
  and saves only on the owner's click, through the same revision API. How a module is built:
  [core/AGENTS.md](../../core/AGENTS.md).
  Two pages the Board draws itself (`nativePage` in the SDK): **Your apps** and **Browser** (`modules/browser/`). Browser is the
  screen of the browser the owner and agents share (noVNC over the module's socket), who drives it with a link to the task,
  one primary button (Take control, then Done; Skip while an agent waits) and "Forget all sign-ins". It reads
  `browser_state` while open (every 2 s, 20 s when hidden: the module frees a lost viewer's control). A tab is one viewer.
  On a touch device a hidden input raises the keyboard; paste is typed as keys, so it stays in no remote clipboard.
  A module with a `turn_on_note` (what it uses, what it lets agents do) asks with it before it is turned on.
- **Turning on an add-on takes what it `requires` with it**, in one save (one Undo), on every path: a save that would leave
  one off is refused (`needs_on`) naming each with what it gets and the change to add, so the Board sends them together and an
  agent tells the owner first. The confirmation says what each is (description and note), folds
  everything they get under one "What they can do" (open when one is third-party), and links what still has to be connected
  (turning on connects nothing). One that isn't installed or can't run is named with the fix, and nothing is turned on
  (`needs_unavailable`). The words come from `core.modules.about`, kept from each manifest so an off module has them.
  Turning one off does not turn off what needs it: the dialog names those.
- **The model picker** (`ui/ModelPicker.tsx`) is the one picker everywhere; Settings › Model and provider holds the provider
  choice, its sign-in, reconnect and key, and the role picks.

## Connections and Settings

- **Connections** ([connections-simple.md](connections-simple.md)): a connection that worked and stopped shows its reconnect
  state under Needs you (no second banner on this door; elsewhere `ReconnectBanner.tsx` sits above every page). Each detail
  has "Keep a saved copy" (`bulk_ingest`) and that copy's sources.
- **Settings** pages are listed in the table above; Autonomy is a three-way choice (`off`, `tier0`, `full`) and Spend holds
  the day, month and per-task limits.
