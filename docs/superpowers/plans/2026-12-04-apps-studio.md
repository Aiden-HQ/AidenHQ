# Apps page and Studio: implementation plan

**Goal:** the approved Apps page and Studio (spec `docs/superpowers/specs/2026-12-04-apps-studio-design.md`), matching
the mockups in `docs/design/mockups/apps-studio/` (HTML + 1512px screenshots).

**Lanes:** A (apps-mcp build record, agents, build guide) and B (board) build in parallel against the interface below;
A merges first, B is safe on main without A (no builds → no build cards). C (hiring Studio) starts from main after B.

## Global constraints

- Conventions in the product `CLAUDE.md` and `docs/design/conventions-design.md`; one way, no fallbacks; minimal tests.
- UI floors: `modules/apps-platform/design-system/guidelines.md` Clarity (AA in light and dark, one primary, low noise).
- No `window.prompt|alert|confirm` in `services/board/web` (lint rule in lane B).
- Board CSS uses the board tokens (`services/board/web/src/ui/tokens.css`) and existing `ui/` pieces; light and dark.

## Interface (shared by A and B)

`GET /api/apps` (board) returns `{ apps: AppRow[], builds: BuildRow[], error?, node? }`.

```ts
interface AppRow { /* existing fields */ title?: string; does?: string; shot_at?: number }
interface BuildRow {
  name: string;            // the app's name (kebab), stable from the first update
  title: string;           // "Velocity tracker"
  does?: string;           // one line
  task?: string;           // the fleet App builder's request task (e.g. WOR-123); unset for a Claude build
  builder: "fleet" | "claude";
  stage: "plan" | "design" | "build" | "live";
  plan_url?: string;       // the Primer document
  designs?: { name: string; does: string; image: string }[]; // image: a task attachment the board can serve
  design_task?: string;    // the UI designer's task, where the pick is posted
  picked?: string;         // a designs[].name
  pr?: string;             // the build PR url
  checks?: { code: boolean; review: boolean; setup: boolean; live: boolean };
  updated_at: number;      // epoch ms
}
```

- `GET /api/apps/<name>/shot` returns the newest `app_view` screenshot (PNG) or 404.
- `AppRow.title` and `does` come from the app's registry entry (`title`, `description`; add `title` to the app template).

## Lane A: apps-mcp, agents, build guide

- `modules/apps-platform/apps-mcp`: a `builds` store beside the deploy store; tool `app_build_update` (merge-update of the
  fields above; callers: the app's owner, `app-maintainer`, `ui-designer`, and the owner MCP); `app_list` returns
  `builds`; a build whose app's first deploy is healthy stays with `stage: "live"` and drops from `builds` after 7 days.
- Keep the newest screenshot per app from `app_view` called with `screenshot: true` (memory or the store's volume) and serve
  it to the board route above (board server proxies, as it does for logs). Only `app_view` produces a PNG: `app_check`
  returns probe results and no image, so the live check is `app_check` plus `app_view` with `screenshot: true`.
- Owner MCP (`/mcp`): expose `app_build_update` so the owner's Claude reports stages.
- Claude builds: the build guide starts from the board's Build-in-Claude prompt (the owner's request text) and publishes the
  plan, but it runs in the owner's own Claude session and files no App builder task. Such a build records no `task`: the
  Studio shows the owner's request text and the latest stage note in the left pane with no composer, plus Continue in
  Claude; the conversation is the owner's Claude session, and owner comments reach the builder there, not as task comments.
- Grants: `ui-designer` gets `app_build_update`.
- Handbooks: App builder "A new app" (create the record on taking the request; `plan_url` when published; stages as
  children finish; Live after `app_check` passes and the build guide has called `app_view` with `screenshot: true`; no
  waiting on plan approval: the designer starts at once, comments steer);
  UI designer (post options as `designs` with an image each and `design_task`; the owner's pick arrives as their answer
  on that task; set `picked`); `modules/apps-platform/prompts/build-guide.md` (publish the plan to Primer, call
  `app_build_update` per stage, `builder: "claude"`).
- Test: one apps-mcp test that updates a build through its stages and reads it back from `app_list`.

## Lane B: board

- `services/board/web/src/Apps.tsx` rewritten to the mockups: the bar (filter; Build row → `POST /api/chats` to the App
  builder with the text, then `#/apps/<name>` once the record exists, else the task; Claude row → the Build in Claude
  prompt with its 3 steps inline), cards (builds first), Lately (builds + deploys), ideas.
- Studio at `#/apps/<name>`: header (crumb, monogram, title, sub, stepper, primary), left the request task's thread
  (reuse the board's task thread and composer), right the stage pane:
  - Plan: `<iframe>` of `plan_url` when it is the self-hosted Primer door (the board's CSP names that origin in `frame-src`);
    else title + Open in Primer. When `task` is unset (a Claude build) the left pane shows the request text, no composer.
  - Design: `designs` as selectable cards; **Use this design** posts "Use this design: <name>" on `design_task` as the
    owner (existing comment API).
  - Build: the picked design image + `checks` as the 4-row checklist; PR link.
  - Live: the screenshot (`/api/apps/<name>/shot`) + Open app; a Details view keeps today's Health, Deploys, Access,
    Logs, What it can do.
- Gate: the Primer module door sends `frame-ancestors` with the board's origins (as `kernel/src/admin.ts` does for
  `/owner/message`) instead of refusing framing.
- Board CSP: the board page's `SECURITY_HEADERS` in `services/board/src/app.ts` (today `default-src 'self'` with no
  `frame-src`) adds `frame-src` naming the configured Primer door origin, so both policies allow the embed.
- Lint: oxlint `no-restricted-globals`/`no-restricted-properties` for `prompt`, `alert`, `confirm` in board web.
- Remove the old NewApp header buttons and the `window.prompt` in `build-in-claude.tsx` (keep `buildPrompt`).
- Verify: screenshots at 1512, 1920, 2560 and 390, light and dark, compared with the mockup PNGs; attach to the PR.

## Lane C: hiring (after B merges)

The Team page's "+ New agent" becomes the same bar ("Describe a teammate…") and a new teammate opens the Studio with the
Agent Architect: Plan = its design review document in Primer, Live = the agent's page. Build in Claude Code row as on Apps.

## Review focus

1. A build whose `plan_url` is a third-party Primer that refuses framing: the pane shows Open in Primer, not a blank frame.
2. An app with no build record (every app today): opens at Live with Details.
3. Text in the bar that matches an app by title: Enter opens it, never files a build.
4. Two builds with the same name from Claude and the fleet: the update is refused with a clear error.
5. Phone width: the Studio stacks (stage pane first, then the thread) with no horizontal scroll.
