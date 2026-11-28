# Library, recipes and plain-English schedules: implementation plan

> **For agentic workers:** built as parallel lanes by subagents (owner's standing rule: lanes side by side, one integration
> review at the end, no per-task review gates). Steps use checkbox (`- [ ]`) syntax.

**Goal:** a public library (aidenhq.ai and the board) of modules and recipes with official/verified/community tiers,
one-click install with honest permissions, 15 starter recipes, and plain-English schedules everywhere (incl. sub-daily,
#1613), creatable from chat.

**Architecture:**
- **Library index:** `aidenhq-distro/library/marketplace.json`, a marketplace every instance gets by default. The board's
  Library page and Aiden's `fleet_catalog` read the compiled catalog.
- **Recipes:** `kind: recipe` modules with one routine on the Researcher, scoped to their declared tools by the kernel
  proxy.
- **Schedules:** one parser in `services/shared/schedule.ts` feeds compile, board repeats, tools and the UI.

**Tech stack:** TypeScript on Node 24, Bun tests, React board (`services/board/web`), Paperclip routines, static site
(`aidenhq-distro/site`, `web/build.sh`).

**Spec:** `docs/superpowers/specs/2026-11-28-library-and-schedules-design.md` (read it first; this plan only adds the
decisions it leaves to the builder).

## Global constraints

- **One way.** Deleted, not kept beside:
  - the cadence kinds `weekly | monthly_day | monthly_weekday`;
  - raw cron inputs in the board;
  - `addsOf`;
  - the `cron:` schedule key;
  - Fleet → Modules → Browse.
- **Minimum interval: 15 minutes,** checked as the smallest gap over the union of a routine's cron lines.
- **Install resumes exactly the installed module's routines** through the live resume. There is no compile exception for
  recipes.
- **The library pin keeps the 7-day rule** for board Update. The product's default pin is first-party.
- **Copy:** chief-of-staff "Writing for the owner" rules; UI taste: Stripe polish, Linear crispness, more colour,
  moderate radius, no pills, little white space.
- **Handbook and skill text says what we want,** never bans (security rules excepted).
- **Stay out of:**
  - `ops/setup.sh`;
  - guided-connect UI;
  - `site/install/*`;
  - plan sign-in;
  - WhatsApp and the phone app.
- **Tests:** a few end-to-end ones per lane. No unit tests for obvious code.
  - Run under a hard timeout: `perl -e 'alarm shift; exec @ARGV' 600 …`.
  - Run `pkill -f "${WT:?}/"` after each run. Never leave vite or mock-api running.
- **Never `git stash`.** Commit WIP on your own branch. Work only in your own worktree.
- **Before each push:** run the local Codex review
  `codex exec review --base origin/main -m gpt-6.2-sol -c model_reasoning_effort=medium -o <scratchpad>/review.md < /dev/null`
  and fix every important finding.

## Review focus

1. **A schedule the owner types that the parser refuses:** the message names the reason and gives two working examples.
   Tests: lane A, task 1.
2. **A recipe installed while its needed connection later disconnects:** the Scheduled row shows the failure with
   "Reconnect <tool>". Test: lane D, task 4.
3. **Existing board repeats on upgrade:** each keeps exactly its current cron and next run. Test: lane B, task 1.
4. **Two parallel installs, or an install retried after a timeout:** one module entry, one routine, no duplicate trigger.
   Test: lane C, task 3.
5. **A chat message that quotes or cancels a schedule** ("don't do this every day at 8"): no repeat is created. Test:
   lane B, task 3.

---

## PR order

| # | Repo | Branch | Contents | Merges |
|---|---|---|---|---|
| P0 | aidenhq-distro | `feat/library-index` | Lane F1 | first |
| P1 | AidenHQ | `feat/plain-english-schedules` | Lanes A, B | after P0 (independent of it) |
| P2 | AidenHQ | `feat/library` | Lanes C, D, E + this spec and plan | after P1 merges (fresh from origin/main) |
| P3 | aidenhq-distro | `feat/library-site` | Lane F2 | after P2 graduates in a release |

Every PR targets `main`, with none stacked on another. P2 is built in parallel with P1 against the parser's interface,
then merges `origin/main` once P1 lands.

---

## Lane A: the schedule parser and compile (P1)

### Task A1: `services/shared/schedule.ts`

**Files:**
- Create: `services/shared/schedule.ts`.
- Move `cronText` from `services/board/web/src/settings-format.ts` and re-export it as `describeCron`. Update its imports.
- Sync copies with `node scripts/sync-shared.ts`.
- Test: `scripts/test/schedule.test.ts`, added to one suite's `run` in `scripts/test/ci-suites.test.ts`.

**Interfaces (produces):**

```ts
export type Parsed = { crons: string[]; words: string; perDay: number; minGapMinutes: number };
export type Refusal = { error: string; examples: [string, string] };
export function parseSchedule(text: string): Parsed | Refusal;              // English or a 5-field cron
export function findSchedule(message: string): { text: string; parsed: Parsed } | null; // for chat; null if absent, negated or quoted
export function describeCron(cron: string): string;
export const MIN_GAP_MINUTES = 15;
```

**Notes:**
- Timezone stays outside the parser. Callers pass it to Paperclip as today.
- `findSchedule` returns null when the phrase sits after a negation ("don't", "stop", "no longer", "cancel") within the
  same clause, or inside quotes or a `>` quote line.

- [ ] **Step 1: write the acceptance test.** It covers every example below plus the refusals.

  | Input | Expected |
  |---|---|
  | `every weekday at 8am` | `["0 8 * * 1-5"]`, words `"Mon–Fri at 8:00 AM"` |
  | `every 2 hours` | `["0 */2 * * *"]` |
  | `every 30 minutes on weekdays between 5:30 and 18:00` | `["30 5 * * 1-5","*/30 6-17 * * 1-5"]` |
  | `weekdays at 5:30, 12:00 and 16:00` | `["30 5 * * 1-5","0 12,16 * * 1-5"]` |
  | `every Monday at 9:00` | `["0 9 * * 1"]` |
  | `every month on the 1st at 9:00` | `["0 9 1 * *"]` |
  | `the first Monday of every month at 9` | `["0 9 1-7 * 1"]`, only if Paperclip's matcher ANDs the day fields (check `server/src/services/routines.ts` at the pinned Paperclip). Otherwise refuse it. |
  | `every 15 minutes` | `["*/15 * * * *"]` |
  | raw `*/30 5-18 * * 1-5` | passes through |

  Refused, each with `examples.length === 2`:
  - `every 10 minutes` (below the floor);
  - `every 90 minutes`;
  - `every other day`;
  - `the last day of the month`;
  - `at 8:00 and 8:05` (gap under 15 minutes);
  - `23:55 and 00:05` (wraps past midnight).

  `findSchedule`:
  - `"please summarise my GitHub every weekday at 8"` → text `every weekday at 8`;
  - `"don't do this every day at 8 anymore"` → null;
  - a quoted line → null.

- [ ] **Step 2:** run `cd scripts && bun test test/schedule.test.ts`. Expect FAIL.
- [ ] **Step 3:** implement. Hand-written tokenizer and grammar, no dependency. Compute `minGapMinutes` exactly over the
  union of `minute × hour` values of all crons (at most 1,440), wrapping past midnight. `perDay` is that union's size.
- [ ] **Step 4:** run until PASS, then commit `feat(shared): plain-English schedule parser`.

### Task A2: compile reads `schedule:`

**Files:**
- `scripts/modules.ts`: schedule normalisation near `:1388`; the local-routine rule at `:1395-1408`.
- `scripts/paperclip-diff.ts:158`: trigger labels.
- Every `modules/*/module.yaml` routine: `cron:` → `schedule:`.
- `modules/agent-anatomy.md`, `docs/configuration.md`.
- `kernel/src/settings-change.ts:209` and `services/board/src/settings-change.ts:23`: the schedule schema becomes
  `{schedule, timezone?, label?}`.

**Interfaces:**
- Produces: a compiled routine's `schedules` stays `[{cron, timezone, label}]`, which Paperclip reads. Each parsed cron
  becomes one entry, labelled `<label>#<n>` when there are several.
- Consumes: `parseSchedule`.

- [ ] **Step 1: test** in `scripts/test/` (whichever compile test file already covers routines):
  - a module routine `schedule: "every weekday at 8am"` compiles to `cron "0 8 * * 1-5"`;
  - an override `overrides.routines.x.schedules: [{schedule: "every 30 minutes on weekdays between 5:30 and 18:00"}]`
    compiles to two labelled triggers;
  - a local routine `every 15 minutes` compiles, but `every 10 minutes` fails, naming the 15-minute floor;
  - a legacy `{cron: "0 9 * * 1"}` in an instance override compiles, with a warning naming `schedule:`.
- [ ] **Step 2:** implement.
  - Drop the local "one schedule, literal minute" rule. The floor check replaces it.
  - Keep the 20-routines-per-agent cap.
  - Migrate every official module's `cron:` to `schedule:` with the same cron text, so no run moves.
- [ ] **Step 3:** run `cd scripts && bun run test && bun run typecheck`. Then commit
  `feat(compile): routine schedules in plain English`.

---

## Lane B: board repeats, tools and chat (P1)

### Task B1: repeats become one schedule text

**Files:**
- `services/board/src/recurring.ts`: the schema at `:22-31`, `cronOf` at `:47`, `describeRule` at `:75`,
  `changeRecurring` at `:125-205`.
- `services/board/src/store.ts:238-262`.
- `services/board/web/src/Drawer.tsx`: `Repeats` at `:1265-1385`.
- `services/board/web/src/api.ts`, `services/board/web/src/types.ts`.
- Test: the board's existing recurring test file.

**Interfaces:**
- Produces: `RecurringSchema` becomes `{action:"set", schedule: string (1..200), repos?: string[]}` or
  `{action: pause|resume|stop|run_now}`.
- Produces: the stored row is `{issue_id, routine_id, schedule, crons JSON, repos JSON}`.
- Produces: `issue.recurring` is `{summary: words, schedule, nextRunAt, paused}`.

- [ ] **Step 1: test.**
  - Setting `"every weekday at 8am"` creates one routine with one trigger `0 8 * * 1-5`.
  - Changing it to `"weekdays at 5:30, 12:00 and 16:00"` leaves two triggers on the same routine (no second routine), with
    labels `repeats#1` and `repeats#2`.
  - A refused text returns 400 with the parser's error and examples.
  - Migration: a stored legacy `{kind:"weekly", weekday:1, interval:1}` row at 07:00, and a `monthly_day` row with an
    anchor, are rewritten to their current cron text with an unchanged `nextRunAt`.
- [ ] **Step 2:** implement. Reconcile triggers by label: create missing, PATCH changed, delete extra. Run one edit per
  task at a time (an in-process lock keyed by issue id). When paused, reconcile and keep the routine paused. Delete the
  cadence code.
- [ ] **Step 3:** build the Drawer form.
  - Replace it with one input, "When should it run?", and three clickable examples: "every weekday at 8am",
    "every Monday at 9:00", "every 2 hours".
  - Show a live preview line: words, time zone, next three runs, runs per day.
  - Use `parseSchedule` client-side for the preview, and the server for the truth.
- [ ] **Step 4:** run the board suite, `bunx tsc -p tsconfig.build.json --noEmit`, lint and build. Commit
  `feat(board): repeats take a plain-English schedule (#1613)`.

### Task B2: tools take `schedule`

**Files:**
- `modules/tasks/connections/tasks-mcp/src/tools.ts`:
  - `task_recurring` at `:1625-1645`: `cadence` and `time` become `schedule: string`;
  - `self_change` `routine_def` at `:2284-2310`: `schedules: [{schedule}]`.
- `services/board/src/mcp.ts:305-350`.
- The routine field in `services/board/web/src/SettingsAgents.tsx` (`:142`) and `ModulePage.tsx` routines: the same
  English field and preview.
- Skills and handbooks: `modules/chief-of-staff/skills/task-replies/SKILL.md:14`,
  `modules/chief-of-staff/skills/recurring-reports/SKILL.md`, `modules/agent-builder/agents/architect/AGENTS.md:73`.

- [ ] **Step 1:** one test in the tasks-mcp suite: `task_recurring {schedule: "every 30 minutes on weekdays"}` reaches
  the board, and a refusal comes back as a tool error carrying the examples.
- [ ] **Step 2:** implement and update the texts (positive wording). Commit `feat(tasks): schedule tools take plain English`.

### Task B3: Aiden schedules from chat

**Files:**
- `services/board/src/mcp.ts`: `task_create` validates `recurring` before creating anything.
- `services/board/src/app.ts:1285`: the original-message check.
- tasks-mcp `task_create`: `recurring: { owner_words: <comment id> }`.
- `modules/chief-of-staff/agents/chief-of-staff/AGENTS.md`: Delegating step 1.
- `modules/chief-of-staff/module.yaml`: grant Aiden `task_create` recurring through the board-writer path.

**Interfaces:**
- Produces: `task_create {title, description, recurring: {owner_words}}` returns `{task, schedule: {words, nextRunAt}}`.

- [ ] **Step 1: test.**
  - The owner's chat comment "every weekday at 8, summarise my GitHub PRs" makes one task with a repeat
    `0 8 * * 1-5`.
  - Retrying with the same comment id returns the same task.
  - The comment "stop the 8am digest every weekday" refuses with "no schedule in the owner's message".
  - A comment not by the owner refuses.
- [ ] **Step 2:** implement.
  - The schedule text comes only from `findSchedule(ownerMessage)`.
  - The comment id is the idempotency marker.
  - Aiden's reply carries `actions: ["Change time", "Pause"]`.
- [ ] **Step 3:** update the handbook.
  - New step 1 wording: "A recurring job the owner asks for in chat: `task_create` with `recurring.owner_words`, their
    message's id, and confirm the schedule in words with its next run."
  - Run `services/computer` and `scripts` tests (handbook text is asserted there).
  - Commit `feat(chief-of-staff): schedule from chat in one step`.

---

## Lane C: recipes, scoped runs, the library marketplace, install (P2)

### Task C1: `kind: recipe` and scoped runs

**Files:**
- `scripts/modules.ts`: the shape check, `grantEntry` at `:210`, and the catalog row fields (`kind`, `needs`, `uses`,
  `sample`).
- `kernel/src/proxy.ts:79` `toolsFor`, and wherever a job's routine key is known (`kernel/src/admission.ts`).
- `docs/configuration.md`.

**Interfaces:**
- Produces: module.yaml `kind: recipe` requires all of:
  - exactly one routine;
  - `needs: string[]` (connection module names, `?` suffix = optional);
  - `uses: Record<connection, "read" | string[]>`;
  - `sample: string` (≤ 400 chars, required on official).

  It must have no `agents`, `services`, `apps` or `connections`.
- Produces: `grantEntry(...).routines[<key>].tools: Record<connection, string[]>`, holding the expanded `uses`.
- Produces: `toolsFor(who, connection, conn, routine?)`. When `who.routines?.[routine]?.tools` exists, `allowed` is the
  intersection with it, and a connection absent from it is empty.

- [ ] **Step 1: test.**
  - Compile: a recipe with `agents:` fails.
  - A recipe whose `uses` names a tool the Researcher lacks fails, naming the tool.
  - Kernel: a job of routine `pr-digest` with `uses {github: read}` gets GitHub reads only, and `gmail_send` is refused.
  - The same agent outside the routine keeps its full grants.
- [ ] **Step 2:** implement, then commit `feat(kernel): recipe modules and scoped routine runs`.

### Task C2: the library marketplace and tiers

**Files:**
- Create `modules/library.json`: `{name:"library", url:"https://github.com/Aiden-HQ/aidenhq-distro.git", path:"library", sha:<P0 merge sha>}`.
- `scripts/compiler/sources.ts`: `marketplacesOf` prepends it unless the instance lists `library`. `marketplaceEntries`
  reads `tier`, `kind`, `needs`, `sample` and `author` only for the canonical URL+path.
- The tier type becomes `official | verified | community | unlisted | local`. `declared` is renamed `unlisted`
  everywhere, including the board.
- Bind to the tuple at `:347`.

- [ ] **Step 1: test** with a fixture marketplace dir:
  - a listed entry at its sha is `community`;
  - one with `tier: verified` is `verified`;
  - a per-module pin to another sha is `unlisted`;
  - an instance-listed `library` overrides the default;
  - an empty index still shows the library row (`marketplacesOf` lists marketplaces, not module counts).
- [ ] **Step 2:** implement, then commit `feat(compile): built-in library marketplace with trust tiers`.

### Task C3: install = kernel plan + pin + resume

**Files:**
- `kernel/src/settings-change.ts`: the plan returns `authority: {lines, agents, services, secrets, writes, routines:
  [{key, agent, tools}]}`, built from `scripts/compiler/authority.ts`, plus `digest`.
- `services/board/src/marketplace.ts`: delete `addsOf`; `browseModules` returns `kind`, `needs` (with `connected` from the
  one readiness predicate in `setup-flows.ts`), `sample`, `tier`, `author`.
- The board install route: it files `{module: "name@library", sha, digest}` and writes the per-module pin. After a
  successful apply it calls the existing live resume for that module's routines.

**Interfaces:**
- Produces: `GET /api/library/plan?entry=<name@mkt>` returns `{authority, digest, tuple, settingsNeeded: [{key, title, help}]}`.
- Produces: `POST /api/library/install {entry, digest, settings?}` returns `{change}`. It refuses with 409 when the digest
  or the tuple moved.
- Produces: the board readiness predicate `connectedOf(module): boolean`, used by Library, chat and suggestions.

- [ ] **Step 1: test.**
  - A plan for a recipe on the Researcher lists exactly its `uses` tools.
  - An install with a stale digest is 409.
  - Two concurrent installs make one change (the second gets the first's change id).
  - After apply, the routine is active even under `quiet_start: on`.
- [ ] **Step 2:** implement, then commit `feat(board): install from the library with the kernel's plan`.

---

## Lane D: board UX (P2)

### Task D1: Library page and install dialog

**Files:**
- Create `services/board/web/src/Library.tsx`.
- Route `#/fleet/library` (`?entry=` opens the dialog).
- Fleet nav (`Shell.tsx`); delete Browse from `Modules.tsx`; styles.

**Contents:**
- **Sections:**
  - "Ready to use": recipes whose required needs are connected.
  - Outcome groups, from a `group` field on recipes, one of: Start your day, Stay on top of code, Never drop a
    follow-up, Prepare for meetings, Keep your week on track.
  - Modules.
  - Filters: tier, Recipes/Modules, search.
- **Card:**
  - outcome title and summary;
  - the sample in a muted quote block;
  - needs chips showing connected or not;
  - the publisher;
  - the tier badge: Official green, Verified blue, Community amber, Unlisted red;
  - the schedule in words.
- **Dialog:**
  - For community and unlisted entries, the top banner: "Not checked by a person at AidenHQ (Community: AI-audited).
    It can do everything listed below with your accounts. Install only if you trust <author>." plus a link to its
    source at the sha.
  - The plan's lines, serious first in red-tinted rows.
  - "Results arrive as a message from Aiden in <channel>"; the first run time; runs per day.
  - Fields from `settingsNeeded`.
  - The "I understand this can <first serious line>" checkbox, for community or unlisted entries with any serious line.
  - Install.
  - "Connect <tool> first" goes to `#/setup/<module>?return=library:<entry>`, and the setup flow's done screen links back.
  - Progress: In review → Applying → Active, kept on the card.

- [ ] **Step 1:** add one board render test, `Library` with fixture catalog rows: a community recipe with a send tool
  shows the banner, the serious row and the disabled Install until the box is ticked. A recipe whose GitHub need isn't
  connected shows "Connect GitHub first".
- [ ] **Step 2:** implement.
- [ ] **Step 3:** do a visual check at 1512, 1920, 2560 and phone width, in light and dark, via a scratchpad
  playwright-core script against the mock API, plus a screenshot of each dialog state.
- [ ] **Step 4:** commit `feat(board): Library page`.

### Task D2: Scheduled page

**Files:**
- Create `services/board/web/src/Scheduled.tsx` (Tasks section).
- Backend `GET /api/scheduled`: installed recipe routines plus owner repeats, from Paperclip routines, runs and kernel
  outcomes.

**Interfaces:**
- Produces: `GET /api/scheduled` returns `[{id, kind: "recipe"|"repeat", title, words, timezone, nextRunAt, paused,
  last: {at, ok, summary, fix?: {label, href}}}]`.
- Run now, Pause and Change time reuse the repeat actions and the routine run/pause endpoints. Change time on a recipe
  writes `overrides.routines.<key>.schedules`.

- [ ] **Step 1: test.**
  - A recipe whose last run failed on an expired Google grant shows `fix {label: "Reconnect Google"}`.
  - A successful run with no findings shows "Nothing needed your attention".
- [ ] **Step 2:** implement, run the visual check as in D1, and commit `feat(board): Scheduled page`.

### Task D3: Aiden suggests and answers

**Files:**
- tasks-mcp `fleet_catalog`: add a `library` section (read-only, fenced).
- Board: in `connected()` at `app.ts:329` and a startup reconciliation, the suggestion sender with durable keys
  `library_suggested:<recipe>` in the board store. It posts as Aiden in the owner chat, with actions that open
  `#/fleet/library?entry=…`.
- Create skill `modules/chief-of-staff/skills/library/SKILL.md` and list it on the chief of staff.
- Empty-chat example asks in `ChatPane.tsx`.

- [ ] **Step 1: test.**
  - Connecting github with 3 fitting recipes posts one message with 3 actions.
  - Reconnecting posts nothing.
  - A restart with a missed completion posts once.
  - Nothing fitting posts nothing.
- [ ] **Step 2:** implement, then commit `feat(board): Aiden suggests recipes after a connection`.

---

## Lane E: 15 starter recipes (P2)

**Files:** `modules/<name>/module.yaml` for each recipe in the spec's starter table, with "Standup draft" in place of
Morning brief. Each gets `kind: recipe`, `requires: [chief-of-staff]`, `needs`, `uses`, `group`, `sample`, settings with
defaults, one routine on `assistant`, and the default schedule from the table.

**The description is the run's instructions:**
- what to read, with exact tool names from the Researcher's grants;
- what to leave out;
- the message shape: at most 5 lines, the decision first;
- end with one `notify_owner`;
- when nothing is found, send "Nothing needed your attention" only for recipes whose sample says so; otherwise skip
  sending.

**Rules:**
- None sends as the owner.
- The follow-up chaser drafts only.

- [ ] **Step 1:** for each recipe, confirm every tool in `uses` exists in `modules/chief-of-staff/module.yaml` grants for
  `assistant`. When one is missing, add the read grant there, or swap the recipe and say which in the PR body.
- [ ] **Step 2:** compile all 15 with the default bundle plus each recipe. Every one must compile, and `bun run test` in
  `scripts` must pass.
- [ ] **Step 3:** commit `feat(recipes): 15 starter recipes`.

---

## Lane F: aidenhq-distro

### Task F1: the index (P0)

**Files:**
- Create in `library/`: `marketplace.json` (empty `plugins`), `advisories.json` (`{"advisories":[]}`),
  `CONTRIBUTING.md` (how to list, what the audit checks, what verified means, takedown) and `AUDIT.md` (the audit brief).
- Create `.github/workflows/library.yml` (`pull_request_target` on `library/**`, trusted base-branch scripts) and
  `.github/library/check.mjs`.

**The check:**
- the schema and a unique name;
- the sha is a commit of the URL (fetched read-only);
- `module.yaml` parses, its name matches, and it has no `apps` or service `build`;
- display fields (`summary`, `needs`, `kind`) equal those derived from the manifest;
- the `verified` tier needs the `verified` label applied after the last push by an org member (PR timeline API).

**The audit:**
- runs `codex exec` with Sol on the fetched tree, using `AUDIT.md`;
- the key is `secrets.GRADUATE_OPENROUTER_KEY`;
- the verdict is a check named `library-audit` and a PR comment.

- [ ] **Step 1:** add `.github/library/check.test.mjs` with fixtures:
  - a good entry passes;
  - a mismatched name fails;
  - `verified` without the label fails;
  - a label older than the last push fails.
- [ ] **Step 2:** implement. Add a CI step that runs the test. Commit `feat(library): public library index and listing checks`.

### Task F2: `/library` on aidenhq.ai (P3)

**Files:**
- Create `web/library.mjs`, called from `web/build.sh` before the partial pass. It writes
  `web/public/library/index.html` and `index.md`.
- Header partial link.
- `site/modules/` becomes a redirect page (meta refresh plus canonical) to `/library/`.
- `sitemap.xml`, `llms.txt`, and the `llms-full.txt` list in `build.sh`.
- `web/check-site.mjs` passes.

**Inputs:**
- `library/marketplace.json`, each entry's `module.yaml` at its sha;
- the official catalog at the latest graduated release's product sha (read via `RELEASE_READ_TOKEN`);
- in CI without the token, a checked-in fixture.

**Page:**
- the same outcome groups, tiers, samples and needs as the board;
- "Install from your board" deep link `/#/fleet/library?entry=<name>@<mkt>`, with a field to enter the board URL,
  remembered in localStorage;
- "Publish your own" linking `library/CONTRIBUTING.md`.

- [ ] **Step 1:** run `sh web/build.sh`. It must succeed, and the output must contain `library/index.html` listing the 15
  official recipes from the fixture.
- [ ] **Step 2:** run the visual check at desktop and phone widths, then commit `feat(site): the library page`.
- [ ] **Step 3:** tell aiden-f6 the header partial changed.

---

## Integration (after all lanes)

- [ ] Rebase-free: merge `origin/main` into each branch. Run every CI suite the changes touch:
  - scripts;
  - board (including tsc build);
  - tasks-mcp;
  - kernel;
  - services/computer.
- [ ] Run one whole-branch Codex review per PR (Sol medium), and fix every important finding.
- [ ] Open the PRs. Add the `ship` label when final, in the P0 → P1 → P2 → P3 order.
- [ ] After P2 deploys, run each starter by hand on our instance (Run now). Write up the results in P2's thread, and fix
  any recipe that produces a bad message.
