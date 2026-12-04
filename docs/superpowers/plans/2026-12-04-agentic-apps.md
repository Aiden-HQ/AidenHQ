# Agentic apps Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
> Each lane below is one PR built by one builder in its own worktree; the builder breaks its lane into commits.

**Goal:** Apps become full web apps defined in modules that read declared warehouse sources, call Aiden's connections
as the app through the normal gates, talk to their owning agent (Ask and actions), and serve their read API to agents;
users start them with New app or Build in Claude.

**Architecture:** One compiled registry (module `apps:` plus instance `apps.<name>` owner settings). Four declared
layers on each app entry (`sources`, `calls`, `actions`, `api.reads`), each enforced by an existing authority: warehouse
grants (apps-mcp), the kernel tool proxy and write records (kernel), the chat lane (chat-lane), apps-mcp tools. The
owner MCP gains build tools that land modules through the existing `kernel.apply` card.

**Tech Stack:** TypeScript on Node 24 / Bun tests, Postgres (warehouse), Paperclip, React board, MCP.

**Spec:** `docs/superpowers/specs/2026-12-04-agentic-apps-design.md` (approved 2026-12-04). Read it whole first.

## Global Constraints

- Conventions: `docs/conventions-design.md` and `docs/conventions-safety-delivery.md`, read whole with `cat`.
- One way: each lane deletes the path it replaces in the same PR; no fallbacks, no shims; conversions of stored data go
  through a checkpoint (`kernel/checkpoint.json`).
- Trust agents and users: no restriction beyond real security boundaries (owner, 2026-12-04). App writes are tiered by
  `computeTier` unchanged; no extra floors.
- Any app may declare any source (shared or not); `source_sample` returns capped real rows of any source.
- No model calls inside apps; no per-call person tagging; no viewer-delegated access.
- Tool replies under ~8k characters with a cursor; tool descriptions under ~600 characters.
- Dependencies pinned exactly and at least 7 days old.
- Every new path gets a security review and one end-to-end test before it switches on.
- Generic: nothing names Polygon, our instance, its repos, agents or people.
- Builders: own worktree from `origin/main` in the scratchpad; never the main checkout; never `git stash`; run every test
  as `~/.local/bin/tmo 600 <cmd>`; local Codex review before each push
  (`codex exec review --base origin/main -m gpt-6.2-sol -c model_reasoning_effort=medium -o <scratchpad>/review.md < /dev/null`);
  PR against `main`, squash, Conventional Commit title; never stack PRs.

## Shared interface (Lane A defines it; every later lane consumes it)

App entry fields added to `modules/apps-platform/apps-mcp/src/registry.ts` (zod, strict), all optional:

```ts
sources: string[]                                   // source names as in warehouse.sources (e.g. "github")
calls: Record<string /*connection*/, string[] /*tool*/>
actions: { name: string /*^[a-z][a-z0-9_]{1,40}$*/; inputs: string[]; does: string /*≤200*/ }[]
api: { ...existing, reads?: string[] }               // GET path prefixes agents may query
```

Compiled registry = module `apps:` entries + instance `instance.yaml` `apps.<name>: { share?, access?, panel? }` merged
by name. `isSensitive` keeps its meaning for authority diffs only.

## Review Focus

- An app removed or with a source dropped keeps reading that source → revocation test in Lane B (grant gone within one
  loop tick).
- An upgraded install with apps in `apps.yaml` loses an app's data, URL or access rows → conversion test in Lane A with a
  fixture `apps.yaml` holding a stateful shared app with `database: warehouse`.
- Two viewers asking the same app see each other's replies → Lane D test: viewer B's reply route never returns A's.
- A viewer's Ask is taken as the owner's words → Lane D test: an app thread line renders as the viewer, not `owner`.
- An app write whose outcome is lost reports success → Lane C test: unknown outcome reads `unknown`.

---

### Lane A: One registry (apps in modules) — PR 1, first, alone

**Files:**
- Modify: `modules/apps-platform/apps-mcp/src/registry.ts` (new fields above; read the compiled registry only),
  `scripts/modules.ts` (~1107 module apps: allow owner settings merge, keep path rules), `scripts/edge.ts` (share from
  instance `apps.<name>`), `scripts/compile.ts` (~133), `scripts/compiler/authority.ts` (~374: app sources, calls,
  actions, reads and effective sharing as authority lines), `modules/apps-platform/apps-mcp/src/mcp.ts` (delete
  `app_create`, `app_remove`), `modules/apps-platform/module.yaml` (drop the `apps.yaml` commit grant and tools),
  `modules/apps-platform/agents/app-maintainer/AGENTS.md` ("A new app": delegate the module to the Engineer),
  `modules/agent-builder/templates/` (add `app/`, remove `app-owner/`), docs (`docs/concepts.md`,
  `docs/configuration.md`, `modules/apps-platform/README.md`), `kernel/checkpoint.json`.
- Create: the conversion step (where the repo's other apply-time conversions live; grep `checkpoint` users) that turns
  each instance `apps.yaml` entry into `modules/<name>/module.yaml` + `instance.yaml` `apps.<name>` settings, keeping
  name, volumes, schema, vault path, URL and access rows; then deletes `apps.yaml`.
- Test: `scripts/test/` (compile + authority), `modules/apps-platform/apps-mcp/test/registry.test.ts`.

**Interfaces:** Produces the shared interface above and `templates/app/` (app folder from the starter, owning agent with
a `chat:` block, one routine).

- [ ] Test: compiling a local module whose app sets `share` via instance `apps.<name>` yields a gate host; a module
      trying to set `share` itself fails with a message naming `instance.yaml`.
- [ ] Test: authority diff lists `sources`, `calls`, `actions`, `api.reads` and sharing changes of an app.
- [ ] Test: conversion of a fixture `apps.yaml` (stateful, shared, `database: warehouse`, `api` callers) produces a
      module + settings whose compiled registry entry equals the original (same name, port, secrets, schema, share).
- [ ] Implement; delete `app_create`/`app_remove` and every caller (grep), the registry commit grant, `templates/app-owner`.
- [ ] Run the suites CI runs for scripts, apps-mcp, board and services/computer (handbook text asserted there).
- [ ] Codex review, fix, PR. Our instance: after merge and deploy, verify Roadmap Keeper still serves at its URL.

### Lane B: Data — PR 2 (after A merges; parallel with C and E)

**Files:**
- Modify: `modules/apps-platform/apps-mcp/src/database.ts` (grant reconcile), `modules/apps-platform/apps-mcp/src/loops.ts`
  (run it every tick), `modules/apps-platform/apps-mcp/sql/sources.sql` (a per-source read role, e.g. `<schema>_read`,
  holding `SELECT` on its views, granted to `agents_open` and to app logins that declare it),
  `modules/github/connections/github-mcp/src/sources.ts` (+ tables), `modules/github/service/src/feed.ts` consumers,
  `modules/github/module.yaml` (coverage setting: repos/orgs the warehouse covers), starter `server` helpers.
- Create: starter `src/server/db.ts` (pool from `/run/secrets/DATABASE_URL`, migrations dir run at start, `sql` tag),
  `src/server/sources.ts`.
- Modify: starter blocks `src/components/blocks/{kpi,charts,data-table}` to take rows from the app's own API (one
  `useRows(path)` hook replacing the sample `use-projects.ts` fetch).
- Test: apps-mcp `database.test.ts`, github-mcp sources tests, one end-to-end in a throwaway container (never the EX44).

**Interfaces:** Consumes `sources` from Lane A. Produces read roles named `<source schema>_read`; github views
`reviews`, `checks`, `releases`, `deployments`, `pushes` (exact names the builder's, documented in the module README)
with GitHub's own timestamps.

- [ ] Test: app declaring `github` can `SELECT` from `src_github.issues`; without it, permission denied.
- [ ] Test: dropping the declaration revokes within one tick; a recreated view stays readable.
- [ ] Test: review / check-run / release / deployment events from the feed land as rows (idempotent on replay, overlap
      re-read safe); baseline backfill 90 days for covered repos, within the background rate reserve.
- [ ] Implement; fix the `docs/concepts.md` claim. Codex review, PR.

### Lane C: Connections as the app — PR 3 (after A; parallel with B and E). Opus: security boundary.

**Files:**
- Modify: `kernel/src/identity.ts` (`whoami`: `kind: "app"` from a per-app credential), `kernel/src/proxy.ts` (`toolsFor`
  with app tools from compiled `calls:`; app identity in the signed assertion), `kernel/src/writes.ts` (records with
  the app as requester on its app task; idempotency key; `unknown` outcome), `kernel/src/backplane.ts` or a new small
  listener file (app-facing listener: proxy + own record status only), `modules/apps-platform/apps-mcp/src/policy.ts`
  (join the apps-tools network instead of the backplane), `database.ts`-style vault write of the credential (rotate on
  replace, revoke on disable/remove), Paperclip app task provisioning (one durable task per app, assigned to its owner
  agent), connection manifests (mark tools that need an agent id as app-compatible or not), `scripts/modules.ts`
  (`callsOf` validation reused for app `calls:`).
- Create: starter `src/server/tools.ts` (`call(connection, tool, args)` → result | `{pending, record}`; `status(record)`).
- Test: kernel identity/proxy/writes tests; one end-to-end: an app reads a GitHub tool and files a write.

**Interfaces:** Consumes `calls` (Lane A). Produces: app credential at `/run/secrets/AIDENHQ_APP_TOKEN`; env
`AIDENHQ_TOOLS_URL`; the app task id per app (readable by Lane D via apps-mcp); `POST <tools>/c/:connection/mcp` and
`GET <tools>/records/:id` for apps.

- [ ] Test: app with `calls: {github_official:[pull_request_read]}` lists exactly that tool; other tools `no-grant`.
- [ ] Test: removing the app or the call revokes the credential/grant on the next tick.
- [ ] Test: app write files a record on its app task, tiered by `computeTier` unchanged; approved replay re-checks grants.
- [ ] Test: retried write with the same idempotency key files once; lost outcome reads `unknown`.
- [ ] Test: an app container cannot reach the board, Paperclip or apps-mcp; it keeps internet egress.
- [ ] Security review of the credential, network and replay; Codex review; PR.

### Lane D: Agent layers — PR 4 (after C merges)

**Files:**
- Modify: `modules/apps-platform/src/app-access.ts` (`app_requests` gains `kind: ask|action|access|feedback`, works for
  every gate-fronted app), `modules/apps-platform/gate/gate.ts` (`POST /.aidenhq/ask`, JSON replies route per viewer;
  delete `/.aidenhq/notify`), `kernel/src/main.ts` (~1102 event), `kernel/src/lane.ts` + `kernel/src/identity.ts`
  (`laneCaller` on an app thread: the agent's lane tools, task = app task), `modules/chat-lane/connections/lane/src/lane/chat.ts`
  (`lineOf`: app viewer speaker, fenced), `serve.ts` (scan app threads; one thread per viewer),
  `modules/apps-platform/apps-mcp/src/mcp.ts` (+ `app_query`), `scripts/modules.ts` (~2231: delete
  `appFeedbackRoutines`, `feedback_to`), `modules/apps-platform/module.yaml` (delete `app-request` routine;
  `access` items still answered by the App builder role), starter `src/lib/notify-owner.ts` → `src/lib/agent.ts`
  (`ask(text)`, `act(name, inputs)`, `reply(id)`), `fleet_catalog` (list `api.reads`).
- Test: app-access, gate, lane chat, apps-mcp tests; one end-to-end Ask round trip.

**Interfaces:** Consumes the app task (C), `actions` and `api.reads` (A). Produces `app_query(app, path)` (read tool,
GET within `api.reads`, signed read-only agent identity, paged ~8k).

- [ ] Test: Ask from viewer A gets a reply on A's thread; viewer B's reply route never returns A's.
- [ ] Test: an app thread line renders as the viewer, fenced, never `owner`.
- [ ] Test: an action click with inputs reaches the agent as a structured request; the agent's write lands as a record
      on the app task.
- [ ] Test: `access` items still require a current app admin; `feedback` signals coalesce.
- [ ] Test: `app_query` refuses paths outside `api.reads` and non-GET.
- [ ] Migrate open `app_requests` and Roadmap Keeper's feedback producer; delete notify/feedback_to/app-request paths.
- [ ] Security review (viewer fencing, thread scoping); Codex review; PR.

### Lane E: Asking for apps and teammates — PR 5 (after A; parallel with B and C)

**Files:**
- Modify: `services/board/web/src/Apps.tsx` (New app and Build in Claude buttons; per app: sources, calls, actions,
  agent, recent logs), `services/board/web/src/Agents.tsx` (Build in Claude beside + New agent),
  `services/board/src/mcp-tools.ts` + `services/board/src/mcp.ts` (owner MCP: `build_guide`, `build_kit`,
  `source_sample`, `propose_module`), `modules/apps-platform/module.yaml` (App builder: `primer` grant),
  App builder handbook ("A new app": plan in Primer, one wireframe pick).
- Create: `modules/apps-platform/prompts/build-in-claude.md` (the copied prompt, spec §7b draft, filled by the board),
  the guide's assembly (from existing skill files: look-first, App builder "A new app", agent-builder design-doc and
  agent anatomy, write-code `references/apps.md`, design-system guidelines and checklist; no copied rules).
- Test: board tests for the buttons/prompt text; MCP tool tests; one end-to-end: `propose_module` of a tiny module lands
  through `kernel.apply` on a test instance.

**Interfaces:** Consumes `templates/app/` (A). Produces `propose_module(name, base, files, plan)` → `{ card, status }`
(bounded canonical files under `modules/<name>/`, secret scan, base commit, dedupe by content hash, re-proposal closes
the pending card as stale); `source_sample(source, view, limit)` (capped real rows, fenced, via the agents' read pool).

- [ ] Test: the copied prompt contains the user's text fenced, the instance's connect command and `build_guide` kind.
- [ ] Test: `propose_module` refuses a path outside `modules/<name>/` and a file holding a secret; a retry with the same
      content returns the same card; a changed re-proposal closes the old card as stale.
- [ ] Test: `build_guide(kind: teammate)` serves the agent-builder material; `kind: app` the apps material, plus this
      instance's sources, tools, apps and teammates.
- [ ] Render the Apps and hiring pages at 1512/1920/2560 and phone, light and dark; check against the design-system
      guidelines (one primary action per screen).
- [ ] Codex review; PR.

### Lane F: Dogfood — after A–E are live

- [ ] Owner asks for the tracker through New app or Build in Claude; the fleet (or his Claude) builds `eng-metrics` as a
      local module per spec §10. I watch only for platform defects and fix them at the source.
- [ ] Once it works, promote `modules/eng-metrics` to an official opt-in module (one PR moving the folder, generic).
