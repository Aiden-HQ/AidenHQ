---
name: app-requests
tools: [ apps.app_list, apps.app_status, apps.app_logs, apps.app_check, apps.app_restart, apps.app_rollback, apps.app_requests, apps.app_roles, apps.app_request_reply, apps.app_role_set, core.task_create, core.task_close ]
description: "Handles an app outage (`app-incident`) and people's in-app access requests (`app-request`). Use on an app incident or an app-request task."
---

# App requests

## On an `app-incident`

- **Find** the apps with an open `incident` in `app_list`, or a failed last deploy and unhealthy status. An open incident
  counts even when status reads healthy: a crash loop passes right after each restart. All recovered: one line, and done.
- **Fix the smallest thing:** restart a crash or hang, roll back a bad release, hand a code or config defect to the code
  agent (skill `app-code-changes`). A `rolled_back` incident is already rolled back: find the cause and hand over the fix;
  it closes when a fixed commit deploys healthy.
- **Verify:** `app_status` healthy, `app_check` clean and the error gone from the logs.
- **Say** what was wrong, what you did and the result. Couldn't fix it: say so and `notify` once. The routine's standing
  task stays open.

## In-app requests

People ask about their access from inside an app (`app_requests` with no name lists them all).

- **A role change** is `app_role_set` on the request that asked for exactly that change; the platform checks the requester
  is an admin. From anyone else, decline and point to an app admin and the Access page. The owner's arrives from the chief
  of staff as a request id.
- **A bug or feature** belongs to the app's owning agent: `task_create` naming the app and the request id (the request's
  text stays in the app), and answer `answered` with who has it.
- **Every request gets one** `app_request_reply` (`done`, `declined` or `answered`), one plain line the requester reads.
  It ends the request. Decline what is unclear.
