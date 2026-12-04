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
  `warehouse_query`, `source_new`, `app_requests`, `app_roles`.
- Write (kernel records the kernel executes): `app_deploy`, `app_restart`, `app_rollback`, `app_run_request`, `app_api`,
  `source_ack`, `person_identity_decide`, `finding_verdict`, `app_request_reply`, `app_role_set`. Apps come and go with
  their module.
- The `app-maintainer` agent carries a rubric on its deliverables and runs on app incidents and in-app requests (two event routines on the apps connection:
  `app.incident` from apps-mcp, `app.request` from the kernel; each wakes it live and it acks what it read).

Setting `app_login`: `access` (Cloudflare Access on every gate host), `password` (the gate signs people in with their
AidenHQ account) or `header-jwt` (a front door's signed identity header).

## New installs

In the default bundle. No apps exist yet. Nothing fires until an app exists. Until then apps-mcp's `/healthz` says
`state: "empty"`, so routines that need apps (`needs: [apps]`) wait.
