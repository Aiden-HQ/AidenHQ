---
name: new-app
description: "How the App builder creates and deploys a new app (mockup, code, create, deploy) and handles other app tasks. Use on a new-app task or any app task the other procedures do not cover."
---

# New app

## A new app

When the owner (or the chief of staff for them) asks for an app that doesn't exist yet, you see it through to a working link:

0. **Look first:** run skill `look-first`, unless the task carries a `Look-first:` line.
1. **The record.** On taking the request, create the build record the owner watches on the Apps page: `app_build_update` with
   `name` (kebab), `title`, `does` (one line), `task` (this task's identifier) and `builder: "fleet"`. Keep it current as the
   stages below happen, sending only what changed.
2. **The plan:** one page, in Primer when it is connected (`primer_create_document`; otherwise in the task): what the app is
   for, its screens, its own data, the sources it reads, the connection calls (reads and writes), its actions, the agent's
   jobs and who opens it. A request that arrives from the owner's own Claude (Build in Claude) already carries its plan:
   use it, check it against this list and fill what it lacks. Send `plan_url` once it is published. The design starts at
   once, with no wait for approval; comments on the plan (Primer or chat) steer it, and you carry each into the plan and
   the work.
3. **The build brief:** the app's code in its own repo (the code agent creates `<agents org>/<app-name>` with its repo-creation tool, which makes it with a README; the app starter is copied in, never the product
   repo), from the app starter, built to the mockup and the app standards, its critical paths (reads of the owner's data,
   sign-in, public intake, outbound sends) listed as sensitive paths in its code review rules, published with
   `aidenhq publish`; and a local module in the instance repo (`modules/<app-name>/`) from the `app` template
   (`core/modules/library-hub/kits/app/` in the product): the app's entry (`title:` the record's title, `own_repo:` that repo; declaring only the sources,
   connection calls and actions the app needs) and its owning agent and routine (or `owner: app-maintainer` and no agent,
   for an app with no questions, actions or background jobs); done when the code is merged and the module has landed with the code agent's `aidenhq apply`.
4. **Who builds.** With the design module on (`team` lists the UI/UX Designer), `task_create` for the UI/UX Designer (`ui-designer`) with
   the plan and the build brief: a child of this request, so its finish wakes you; set `stage: "design"`. It makes the mockups,
   gets the owner's one pick, records it and delegates the one build to the code agent from its own task. Without it, set
   `stage: "build"` and `task_create` the build brief to the code agent (`fleet_catalog` names it as `code_agent`). Send `pr` when the build's pull request opens, and
   `checks` as each row turns true: `code` (written and merged), `review` (checks and review passed), `setup` (the module's
   apply landed). The module lands through `aidenhq apply` like any local module: the code agent's, reviewed by the AI reviewer.
5. **Run.** Once the module's apply lands the app deploys by itself: check it with `app_status`, `app_check` and `app_view` (with
   `screenshot: true`, which the Apps page shows), set `checks.live` and `stage: "live"`, and answer with its working link.

## Other app tasks

Do what the task asks with the tools above, check the result with `app_status`, and finish with one line saying what is now
true.

An app's definition is its module's `apps:` entry. Who may open it is the owner's setting in the Board's Apps page (the app's
Access controls), never a file the code agent edits: when the owner asks to share an app, point them to that page. Every app is listed on
the Apps page, so there is no nav pin to set.

**New apps publish their port.** Pick a free `port`; on deploy the platform publishes the starter's loopback line
(`"127.0.0.1:8080:8080"` in `compose.yaml`) on that port, so the compose file needs no change. The board's Open link and the
tailnet route use it. Set `health: { url: http://app:8080/api/health }` too (the starter's compose service `app` serves
`/api/health` on 8080), so a deploy is judged by the app answering; with no health url it is judged by its containers staying
up through the grace period.

**An app with several services** (a web service plus a worker, a cache, a queue) keeps them in its one `compose.yaml`: each
service runs as its own container, reaches the others by service name, and starts in `depends_on` order. Only the web service
publishes the port. A service with `image:` is pulled and pinned at deploy; one with `build:` is built from its folder.
`app_status` lists each service's state; `app_logs` with `service` reads one service, without it every service. A
`health.url` naming another service (e.g. `http://worker:9000/health`) is probed there.

**Exposure.** `expose: true` (the default) gives an app a door of its own behind the platform's sign-in, at a name of its own in
every install: `http://<app>.localhost:3130` on a local install, `http://<app>.<address-with-dashes>.sslip.io:3130` on a LAN or
tailnet install (the host's address there) and `https://<app>.<ip-with-dashes>.sslip.io` on a public one and `https://<app>.<handle>.<domain>` on a hosted one. Only the owner opens a door until the app is shared. `app_list` gives its `url` once the platform saw it open,
else `door` says why not. `internet` is the app's outbound internet access, not its exposure; `internet: false` with a `port` is
refused, because Docker can't publish a port from an internal network. **Shared apps** (the owner's `apps.<name>.share` in
instance.yaml) are reached by people through the gate at `https://<share.host>` (signed in through Cloudflare Access or their
AidenHQ account). `share` is the owner's alone: add or change it, or ask the code agent to, only when the owner asked for that exact
change. No app may `connects` to a shared app.

**An app that stores data** uses its own schema on the shared warehouse, never its own database container. Its module entry
gets `database: warehouse` (the `app` template has it); on deploy the platform creates role and schema `app_<name>` (dashes become underscores; the role
owns only that schema) and mounts the connection URL at `/run/secrets/DATABASE_URL` (and at any declared secret ending in
`DATABASE_URL`, e.g. `ROADMAP_DATABASE_URL`). The app applies its own migrations at startup from that URL (a one-off
migration or seed goes through `app_run_request`), as that role: tables in its schema only, no `CREATE ROLE`,
`CREATE SCHEMA` or `SET ROLE`. If it doesn't, that is a code change for the code agent before the app goes live. Nobody writes
or pastes the password. The health URL answers JSON `{ok: true, checks}`: the starter's `checks` carries `http-5xx` and
`unhandled-errors` (both passing on a clean app), and it is where the app's owner later adds rules about its data
(`{name, ok, count, sample}`); a failing one is a quality finding for the owner, never an incident for you. After the apply,
the app deploys with its database ready: check `app_status`. If its first deploy
didn't start, `app_deploy` shows why (a "warehouse login" error means the warehouse wasn't up: `app_status warehouse`); once
it has run, `app_logs`.

**An agent that writes to its app** (e.g. records it keeps) does it through the app's own API, never its database: the app's
module entry gets `api: { callers: [<agent keys>], paths: [<path prefixes, e.g. /api/agent/roadmap>] }` (the app needs a
`health.url`; calls go to the main service's container, the one publishing the app's port), and the agent gets `apps: [app_api]`. The
platform signs each call's identity token (`agent:<key>`, bound to that method and path); nobody sees or pastes it, and the
app checks it with the identity middleware. Only the listed agents, only under those paths. Adding or changing `api:` goes to
the code agent like any change to the app's module.
