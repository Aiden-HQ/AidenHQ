# apps-platform

## What it does

Where the apps your agents build live and run. The DevOps Engineer (`app-maintainer`) deploys, restarts, rolls back
and watches them. It also holds the app starter, the design system and the gate that shares an app with other people
(their sign-in is set by `app_login`).

## Connect

Nothing to connect. Sharing apps beyond the owner needs the instance's edge and a login mode (setting `app_login`, below).

## What agents get

The `apps` connection (apps-mcp). Which agents get which tools is set on each agent.

- Read: `app_list`, `app_status`, `app_logs`, `app_view`, `app_page_canary`, `app_check`, `web_view`,
  `warehouse_query`, `source_new`, `app_requests`, `app_roles`, `app_query` (an app's declared read API, `api.reads`: GET
  only, as a read-only agent identity, paged).
- Write (kernel records the kernel executes): `app_deploy`, `app_restart`, `app_rollback`, `app_create`,
  `app_run_request`, `app_api`, `source_ack`, `person_identity_decide`, `finding_verdict`, `app_request_reply`,
  `app_role_set`. Destructive: `app_remove`.
- The `app-maintainer` agent carries a rubric on its deliverables and runs on app incidents and in-app access requests (two event routines on the apps connection:
  `app.incident` from apps-mcp, `app.request` from the kernel; each wakes it live and it acks what it read).
- In an app, people ask its owning agent and press its declared actions (`POST /.aidenhq/ask`, the starter's
  `src/lib/agent.ts`); its fast lane answers each person in a thread of their own on the app's task. A feedback signal
  sends `app.feedback`, which the app's module subscribes its owning agent's routine to
  ([access](../../docs/design/access.md#in-app-requests-and-roles)).

Setting `app_login`: `access` (Cloudflare Access on every gate host), `password` (the gate signs people in with their
AidenHQ account) or `header-jwt` (a front door's signed identity header).

## New installs

In the default bundle. No apps exist yet. Nothing fires until an app exists. Until then apps-mcp's `/healthz` says
`state: "empty"`, so routines that need apps (`needs: [apps]`) wait.
