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
  `warehouse_query`, `source_new`, `app_requests`, `app_roles`.
- Write (kernel records the kernel executes): `app_deploy`, `app_restart`, `app_rollback`, `app_create`,
  `app_run_request`, `app_api`, `source_ack`, `person_identity_decide`, `finding_verdict`, `app_request_reply`,
  `app_role_set`. Destructive: `app_remove`.
- The `app-maintainer` agent carries a rubric on its deliverables and runs on app incidents and in-app requests (two event routines on the apps connection:
  `app.incident` from apps-mcp, `app.request` from the kernel; each wakes it live and it acks what it read).

Setting `app_login`: `access` (Cloudflare Access on every gate host), `password` (the gate signs people in with their
AidenHQ account) or `header-jwt` (a front door's signed identity header).

## Apps call connections

An app's own code can call Aiden's connections (GitHub, Slack, Jira, Google) as the app, with no vendor credential of its
own. Its registry entry lists the tools: `calls: { github_official: [pull_request_read] }`. Compile checks each one is a tool
its connection lets apps call (the connection's `tools.app`; absent, its read tools; connections whose tools act for the
calling agent list none), and that the app's `owner` is an enabled agent.

- **Its credential.** Each deploy of the app gets a new one from the kernel (`POST /v1/app-principal/issue`, role
  `kernel.app-principal`), written into its vault dir and mounted at `/run/secrets/AIDENHQ_APP_TOKEN`; the one before stops
  working. An app removed, its module off or its `calls:` gone is refused at once and its credential dropped within a minute.
  A pull request's preview gets none.
- **Its reach.** The app joins the `aidenhq-apps-tools` network (`ops/units/aidenhq-apps-tools-net.service`), whose only
  address is the kernel's apps listener (`AIDENHQ_TOOLS_URL`, default `http://10.231.7.1:3133`): `POST /c/<connection>/mcp`
  and `GET /records/<id>`, nothing else. The credential works only there, never on the backplane. Apps never join the
  backplane (`connects: paperclip` is refused). The app's own network keeps its internet access.
- **Its writes.** Every app has one app task in Paperclip ("App: <name>", held by its owning agent). A write the app calls
  files a kernel record on it with the app as requester, tiered exactly like an agent's (reversible writes run; a connected
  system's and destructive ones go to the AI reviewer); an approved one re-checks the app's `calls:` before it runs. Each write
  carries an idempotency key: a retry with the same key answers that write's record and never runs it twice. A write whose
  answer was lost reads `unknown`, never done. A sending tool's text carries the agent signature in the app's name.
- **In code.** The starter's `src/server/tools.ts`: `call(connection, tool, args, { idempotencyKey })` answers the tool's
  result, `{ pending: true, record }`, or `{ repeat: true, status }` for a retry of a write that already finished; `status(record)` answers `pending`, `done`, `failed`, `unknown` or `refused`.
- **Hosted (Kubernetes): not wired yet.** The tools network gives an app no peer label (apps never reach each other), and
  the credential and `AIDENHQ_TOOLS_URL` reach the pod as on a host. Still needed: the kernel's apps listener bound in the
  kernel pod (`AIDENHQ_APPS_TOOLS_LISTEN`), a Service for it, apps-mcp's `AIDENHQ_APPS_TOOLS_URL` naming that Service, and an
  egress rule to it in the app's CiliumNetworkPolicy for apps with `calls:`.

## New installs

In the default bundle. No apps exist yet. Nothing fires until an app exists. Until then apps-mcp's `/healthz` says
`state: "empty"`, so routines that need apps (`needs: [apps]`) wait.
