# Apps platform: gate, health, pages, data, previews

How the apps platform module (`core/modules/apps-platform/`) serves, watches and previews apps. Paths are relative to `core/` unless they start with `core/`, `docs/` or `scripts/`; a bare `src/...` or file name inside a section about a module is that module's own (`core/modules/<module>/`). The index is `core/AGENTS.md`.

## The apps gate

- `core/modules/apps-platform/gate/` is the apps gate: its own package and image (like an adapter: `bun run test` and
  `bun run typecheck` in its folder; `docker buildx build --file core/modules/apps-platform/gate/Dockerfile core`), the compose
  service `gate`. Its visitor door (:3130) is Caddy's target for app hosts (and for a front door: setting `app_front`
  publishes `<tailnet IP>:<port>` in every exposure mode through its own host-network Caddy, the compose service `front`); its app door (:3131) is the only way an app reaches
  the kernel (`/apps/v1/*`, with the gate secret). It holds no state: the route table, who a visitor is, handoffs and app
  sessions are the kernel's (`src/modhost/gate.ts`, every route behind the vault's `gate/secret`). Its pass door (:3132,
  `gate/src/pass-door.ts`) is the one way every non-browser caller reaches an app, and the gate is the only signer of what an
  app is told (people with `identity/gate.pem`, agents with `identity/apps.pem`; the kernel signs neither): the kernel's own
  requests (`POST /v1/request` behind the gate secret: `app_api`, `app_query`, app_check's agent probe), passes in
  `X-AidenHQ-App-Session` (the owner's app sessions and a box's, relayed by the kernel; a page render's, from its job), and the
  canary. The canary is `app_page_canary`'s browser: the owner's test user (setting `test_user { email, apps }`),
  minted by the kernel's `apps.canary` (`src/apps/apps.ts`, its own renderer in `src/apps/canary/`) for the calling
  agent's own open task, checked on every request and revoked after the run (`src/modhost/test-sessions.ts`,
  `core.test_sessions` is also the audit). The browser runs on a per-run Docker internal network from the app pool's top /20
  whose one other member is the gate (`launcher/appnet.ts` `ensureCanaryNetwork`); the visitor and app doors refuse that range.
  A page render (`apps.render` with an app target) runs on the same kind of network and opens `http://gate:3132` with a pass
  (`ahqr_`) for one generation's address, as the calling agent, a member that only reads; so it renders hosted too, where the
  chart's NetworkPolicy admits the kernel and these browsers to :3132.

## Health tick, reconcile pass, rollback and alerts

- The module's `on_previews` work pass (`src/worker.ts`) runs its sub-passes inside the kernel's 30 s work deadline: each stops
  at the SDK's reserve with the deadline checked between items, catches a pass cut as more work, and returns an
  `apps-platform.due` emit for the rest. A due body `{}` runs reconcile and previews; `{ health: true }` and `{ people: true }`
  continue those sub-passes from their durable state (the health app cursor, the staged people scan). Build reconciliation
  looks up tasks outside every transaction, re-checks each deleted task and puts its builds back if it was reopened, and
  records removed builds as durable `app.changed` changes independently of the preview commit.
- The apps platform's health tick (`core/modules/apps-platform/src/health.ts`, tick `health`, once a minute): the kernel's `apps.health` reads
  every app's launcher status for no agent; an app past its grace and not mid-deploy that is down or not answering opens one incident (one open
  per app, migration `0005_incidents.sql`; the outage joins an open one) through the module's own `app_incident` write, which wakes the app-incident routine; a
  healthy look or a healthy deploy closes it. A launcher that cannot answer at all (Docker down) is the platform's fault: the app reads unknown, no incident
  opens and an open one is left as it is. The look processes a bounded slice of apps from its durable cursor (`health_cursor`),
  continuing the rest on the next pass instead of restarting from the top.
  The same tick carries three more passes:
  - The reconcile pass (`src/reconcile.ts`). A code host's `push` event leaves an ask for each app built from that repo and branch
    (`apps.auto_deploying`: `auto_deploy`, default on unless stateful). The events come from the local code host when a change merges, and from the
    github module, which reads every auto-deploying app's branch on a scope of its own (`codehost.deploy_branches`, no setting needed) besides the
    change feed's default branches. A stateless app never deployed asks for its first deploy (whatever its `auto_deploy`). The tick files each ask as the module's own `app_deploy`
    through `apps.file` (the kernel files it in the background, once per key, so no subscriber pass waits on a build); the deploy takes the branch's
    head as it is then. The reconcile pass claims only the asks it files within the pass's remaining room; asks it does not reach stay
    unclaimed for the `apps-platform.due` continuation. A started deploy of the ask settles it; each that failed before getting running counts against the ask and is filed again at the next tick, and after 3 (the cap per commit) the ask is raised once as `build_failed` and not tried again; a new commit is a new ask. A branch reset to a commit that ever got running deploys nothing and ends the ask a
    newer head made. An auto ask a newer push replaced, or whose app stopped auto-deploying, never goes live.
  - A stateful app's deploy by an agent is `app_deploy_stateful` (destructive: the AI reviewer reads the change since the running commit, a migration
    labelled; `hook:args` in `stateful.ts` pins the commit and the diff through `apps.change`); `app_deploy` and `app_rollback` refuse a stateful app for an
    agent's attempt (the Board's owner and the module's own filings are not attempts).
  - The post-deploy watch (`health.ts` `watch`). A healthy auto-deploy that fails 3 looks over 5 minutes, within 30 minutes of deploying, gets the
    module's own `app_rollback` (through `apps.file`, filed again while that generation still serves, 3 times at most), which marks it `rolled_back`
    (never a target again) and opens a `rolled_back` incident. It is skipped for a stateful
    app and for a commit with a `No-Auto-Rollback:` trailer (`apps.no_auto_rollback`, read at deploy).
  - The chief of staff's tasks (`health.ts` `alerts`): "App incident" for an incident open 30 minutes or an app's third in 24 hours, and "App resources"
    for memory over 90% of the limit, from the launcher's one `docker stats` read per look (`GET /apps/stats`; `app_status` shows it too).
  The launcher adds an app's declared `caps` after `--cap-drop ALL` and runs an `isolation: untrusted` app (every third-party module's) only under runsc.

## Board pages

- The apps platform's Board pages are React, in `core/web/src/modules/apps-platform/` (`pages: apps`, drawn by the Board itself in
  place of a frame: `NATIVE_PAGES`). They read and run apps through the module's page tools (`app_list`, `app_status`, `app_logs`,
  `app_deploy`, `app_restart`, `app_rollback`; a Board-owner call acts as `OWNER_CALL`, never as an agent) and write who may open an
  app through the Board's own `/api/apps/:app/access` and `/roles` routes (`src/board/app-access.ts`: the gate's rows, owner session
  only). `apps` and `build_guide` are owner tools (`src/board/apps-tools.ts`); the guide is assembled from the product's files. The
  app starter and design system are kits copied from `modules/apps-platform/` (`starter/` has its own package, tests and CI area,
  outside core's `bun test`).

## Data tools, in-app requests and people

- The apps platform's data tools (`core/modules/apps-platform/src/data.ts`): `app_query` and `app_api` (the kernel checks the caller and
  paths against the app's `api`, `src/apps/app-api.ts`, sends it through the gate's pass door to the routed generation's address, `POST /v1/request`: the gate signs the agent's token for that one method and path, sends the request, and answers with the launcher's request envelope, the token scrubbed from it; an address that takes no connection, a stopped generation's, is refused as not sent), app_check's agent probe (`apps.agent_probe`: the declaration's `checks.agent` or `<first api path>/schema`, GET as the platform's `deploy-check`, only the status and whether it was JSON come back),
  `warehouse_query`, `source_new`, `source_export` and `source_ack` (the kernel's `warehouse.read` runs one statement as the `agents_open` reader login,
  `warehouseReader` in `src/sources/schema.ts`; cursors are the module's own table; a `warehouse_query` that names a source view or column that is not there is answered with the views of that schema, or the columns of the views it names), in-app requests (the gate's `/.aidenhq/ask` and `/.aidenhq/requests` forward each, with the visitor it verified, to
  `/v1/gate/app-request/{new,one,mine}`, `src/apps/app-requests.ts`: one child task per viewer under the app's durable task; an ask's, action's or access request's optional `key` makes a resend the same request ([access.md](access.md#in-app-requests-and-roles)), so the starter's `ask()`/`act()` resend on a 5xx or a dropped connection; the owner's own request is the chief of staff's `app_request_from_owner` tool),
  people roles (`core.app_roles`), `app_run_request` (`AppPort.run`, the launcher's `/runs/<id>/exec`), build records and the people
  tables (`src/people.ts`: the hourly `people` tick proposes a link where every source's open `users` table gives the same email,
  the people tick's rules; `person_identity_decide` settles one). The scan stages its source user and link pages with a durable
  cursor, plans the exact-email groups in bounded batches, and writes proposals in batches before cleaning up, so a pass cut
  by the deadline resumes where the next `apps-platform.due` left it; a staged source whose `users` read fails is logged and
  skipped so the scan finishes instead of retrying that source every hour. The apps connection opens no tool to apps (`tools.app: []`): an app reads sources through its own login only.

## Pull request previews

- Pull request previews (setting `app_previews`): the apps platform's subscriber (`core/modules/apps-platform/src/previews.ts`) keeps the
  open PRs from the change feed's events and, on each event and its minute tick, asks the kernel to run the newest 3 same-repository PRs
  into each eligible app's deploy branch (a shared app whose `own_repo`/`repo` is in an agents org and in `github_repos`) and to remove the rest. The kernel
  reads and updates its note rows in short transactions, makes its `apps.preview_put`/`apps.preview_remove` host calls outside
  them, and commits the preview state with the delivery's effects, stopping before the deadline and continuing through
  `apps-platform.due` when previews remain. A durable preview cursor skips repeating `preview_put` for earlier entries in a
  continued sweep while still updating their notes, and retries an entry whose put was deadline-cut once before settling it
  so a stuck prefix cannot starve later previews. The kernel
  (`src/apps/app-previews.ts`, table `core.app_previews`) builds and runs each in the background as `<app>-pr-<n>`, never a
  `core.apps` row (so `retireApps` and the deploy path never see one): the parent's spec with its own empty login and schema reading the
  parent's sources (`apps.previewDb`), placeholder secrets, no calls or API, never stateful. The gate routes `pr-<n>.<host>` with the
  parent's audience and role, answering for the preview (`whoIs`); it 404s the preview's intake and My apps never lists one; each shared host's
  `*.<host>` must reach the gate too. Each PR gets one note (`github.pr_note_put`, the module's own call as the app builder),
  rewritten in place. Previews need app images built from source (`AppsHost.images`); an install without them reports each as failed.
