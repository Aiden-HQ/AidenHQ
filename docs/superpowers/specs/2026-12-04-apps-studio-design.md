# Apps page and Studio

Status: draft for owner approval, 2026-12-04. Replaces the board half of the agentic apps spec §7 ("New app" opening the
App builder's chat, "Build in Claude" as a header button), which shipped in #2748 as browser prompt boxes and was rejected.

Mockups (the build matches these): canvas "AidenHQ Apps page redesign", page "Apps + Studio", boards 1-6
(https://claude.ai/artifact/2Proi6tCFdQC96GRSmWV26). Attach their HTML and screenshots to every builder brief.

## Why

Asking for an app should feel like one sentence, and the owner should see where it is and what is needed from them
without opening tasks. Today: two header buttons, browser prompt boxes, an agent chat as the landing page, and tiles full of
commit ids, agent keys and memory numbers.

## Owner decisions (2026-12-04)

- The Apps page is a launcher: one bar to open an app or describe a new one, app cards, a "Lately" list, idea chips.
- Every app opens into its **Studio**: stages Plan, Design, Build, Live across the top; the conversation with the App builder
  on the left; the stage's artifact on the right; one primary action per stage.
- **Plan** embeds the live Primer document. Comments are made in place and wake the App builder (Primer's existing loop).
- **Build it in Claude Code** fills the same stages: Claude publishes its plan to Primer and reports stages through the
  AidenHQ connection; the Studio marks the build "Building in Claude Code".
- **Hire a teammate** uses the same Studio with the Agent Architect.
- No sample-data preview before the app exists (agentic apps spec). Design shows the UI designer's mockups; Live shows the
  app's latest screenshot with Open app.

## Anti-goals

- A second conversation or approval channel beside the task thread and the existing decisions.
- Browser dialogs (`prompt`, `alert`, `confirm`) anywhere in the board.
- Commit ids, agent keys, MB or raw addresses on the Apps page; they live on the Live stage's Details.

## How it works

### The build record (one source of truth for stages)

apps-mcp keeps one record per app being built or changed: `{ name, title, does, task, builder: "fleet" | "claude",
stage: "plan" | "design" | "build" | "live", plan_url?, designs?: { name, does, image }[], picked?, pr?, updated_at }`.
Agents write it with one tool, `app_build_update` (App builder, UI designer, and the owner's Claude through the owner
MCP). `app_list` returns builds beside apps, so the board reads both from the call it already makes. A build turns into
the app's row once its first deploy is healthy, and its stage stays `live`.

### Apps page (`#/apps`)

- **The bar.** Typing filters the apps by name. Text that matches no app offers two rows: **Build "<text>"** (Enter) files
  the App builder request through the existing `POST /api/chats` path and opens the new build's Studio; **Build it in
  Claude Code instead** copies the Build in Claude prompt and shows its three steps inline under the bar (connect once,
  paste, it lands here).
- **Cards:** builds first (title, the stage as a 4-step bar, "Plan ready for you" when the owner is needed), then apps
  (monogram, title, one line on what it does from the module's `description`, "Live · who can open it"). Unhealthy apps
  say so in words and sort first.
- **Lately:** build stage changes and healthy deploys, newest first, from the build records and each app's deploys.
- **Ideas:** a few chips that fill the bar.

### Studio (`#/apps/<name>`)

| Stage | Right pane | Primary |
|---|---|---|
| Plan | The Primer document, embedded | Approve plan (see open question) |
| Design | The designer's options (`designs`), one selectable | Use this design |
| Build | The picked design + checklist: code written, checks and review, set up on your server, checked live | none |
| Live | The latest `app_view` screenshot, and Details (health, deploys, access, logs, what it can do) | Open app |

- Left pane: the App builder task's thread with the board's existing thread and composer. The owner's words there are the
  owner's words on the task, as today.
- **Use this design** posts the owner's pick on the designer's task (the pick the designer already waits for).
- An app built before this has no record: it opens at Live.
- Plan embedding: the self-hosted Primer door allows the board's origin as a frame ancestor. A connected (third-party)
  Primer usually refuses framing; the pane then shows the plan's title and **Open in Primer**.

### Hiring

The Team page gets the same bar ("Describe a teammate…") and a new teammate opens the same Studio, with the Agent
Architect in the left pane, its design review document (Primer) in Plan, and Live as the agent's page. Design and Build
show only when the Architect uses them.

### Agents

- App builder: creates the record when it takes a new app request, sets `plan_url` when the plan is published, moves the
  stage as children finish; Live after `app_check` passes, with the screenshot.
- UI designer: posts its options as `designs` (an image each) instead of only a task comment.
- Build guide (Claude): publish the plan to Primer, call `app_build_update` at each stage; `propose_module` ends Build.

### Code rules

- A lint rule in the board rejects `window.prompt`, `window.alert` and `window.confirm`.
- The board's existing `ui/` pieces (Page, Button, Tile, StatusDot, Monogram) are reused; new pieces only where the mockup
  needs one (the bar, the stage stepper).

## Open question for the owner

Plan approval: the mockup has **Approve plan**. Today the App builder does not wait on the plan; the owner's one tap is the
design pick. Either the plan waits for approval (two owner taps per app), or Plan has no button and comments steer it
while the designer starts at once (one tap: the design pick).

## Build order

1. apps-mcp build record + `app_build_update`; handbooks (App builder, UI designer) and the build guide.
2. Board: Apps page and Studio; Primer door framing; lint rule; remove the old New app / Build in Claude buttons.
3. Hiring with the same Studio.
