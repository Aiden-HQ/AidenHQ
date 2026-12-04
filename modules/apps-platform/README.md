# apps-platform

## What it does

Where the apps your agents build live and run. The DevOps Engineer (`app-maintainer`) deploys, restarts, rolls back
and watches them. It also holds the app starter, the design system and the gate that shares an app with other people
(their sign-in is set by `app_login`).

## Connect

Nothing to connect. Sharing apps beyond the owner needs the instance's edge and a login mode (setting `app_login`, below).

## Apps

An app is part of a module: its `apps:` entry in that module's `module.yaml` (official or local; a new one starts from
`modules/agent-builder/templates/app`), with the owner's settings for it (`share`, `panel`) in `instance.yaml` `apps.<name>`.
Compile merges both into the one registry apps-mcp reads (`config/apps.modules.yaml`; fields: `apps-mcp/src/registry.ts`;
details: [docs/configuration.md](../../docs/configuration.md#apps)). Besides how it runs, an app declares what it reaches,
each an authority line on its module's apply card (declarations only: the platform doesn't grant them to the app yet):

- `sources: [<source>]`: warehouse sources it reads, by their `warehouse.sources` name (e.g. `github`), read-only.
- `calls: { <connection>: [<tool>] }`: connection tools its own code calls as the app.
- `actions: [{ name, inputs, does }]`: named requests people send its owning agent (`name` 2-41 of a-z, 0-9, `_`; `does` one
  line, at most 200 characters).
- `api.reads: [<path prefix>]`: GET paths of its own API any agent may read.

## What agents get

The `apps` connection (apps-mcp). Which agents get which tools is set on each agent.

- Read: `app_list`, `app_status`, `app_logs`, `app_view`, `app_page_canary`, `app_check`, `web_view`,
  `warehouse_query`, `source_new`, `app_requests`, `app_roles`, `app_query` (an app's declared read API, `api.reads`: GET
  only, as a read-only agent identity, paged).
- Write (kernel records the kernel executes): `app_deploy`, `app_restart`, `app_rollback`, `app_run_request`, `app_api`,
  `source_ack`, `person_identity_decide`, `finding_verdict`, `app_request_reply`, `app_role_set`. Apps come and go with
  their module.
- The `app-maintainer` agent carries a rubric on its deliverables and runs on app incidents and in-app access requests (two event routines on the apps connection:
  `app.incident` from apps-mcp, `app.request` from the kernel; each wakes it live and it acks what it read).
- In an app, people ask its owning agent and press its declared actions (`POST /.aidenhq/ask`, the starter's
  `src/lib/agent.ts`); its fast lane answers each person in a thread of their own on the app's task. A feedback signal
  sends `app.feedback`, which the app's module subscribes its owning agent's routine to
  ([access](../../docs/design/access.md#in-app-requests-and-roles)).

An app reads warehouse sources it declares: `sources: [github]` (a source's name without `src_`; the app also needs
`database: warehouse`). Its own login then gets USAGE on `src_github` and SELECT on the views agents read there, and nothing
else (its own tables stay its own; the sources' raw tables and `src_meta` stay closed). Any app may declare any readable
source, shared or not. apps-mcp reconciles the exact grants on every loop tick (`src/app-sources.ts`, `sql/app-sources.sql`: a
`read_<schema>` role per source), so a dropped declaration, a removed app, a recreated view and a repo app's previews all
follow within a tick. A name that isn't a readable source (no such source, or one without views) fails the compile. The
starter's `src/server/sources.ts` reads the views on the app's own pool.

Setting `app_login`: `access` (Cloudflare Access on every gate host), `password` (the gate signs people in with their
AidenHQ account) or `header-jwt` (a front door's signed identity header).

## New installs

In the default bundle. No apps exist yet. Nothing fires until an app exists. Until then apps-mcp's `/healthz` says
`state: "empty"`, so routines that need apps (`needs: [apps]`) wait.
