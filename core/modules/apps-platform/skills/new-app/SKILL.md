---
name: new-app
description: "Takes a new app from the request to a live link: record, plan, build brief, design, code, deploy. Use on a new-app task, or an app task the other app skills don't cover."
---

# New app

## A new app

The owner (or the chief of staff for them) asked for an app. You own it until there is a working link.

1. **Look first** (skill `look-first`), unless the task carries a `Look-first:` line.
2. **The record** the owner watches on the Apps page: `app_build_update` with `name` (kebab), `title`, `does`, `task`
   (this task) and `builder: "fleet"`. Keep it current as things happen.
3. **The plan**, one page, in Primer when connected, else in the task: what it is for, screens, its own data, sources it
   reads, connection calls (reads and writes), actions, the agent's jobs, who opens it. A plan that came with the request
   is yours to check and complete. Send `plan_url`, and start the design at once; comments steer it as it goes.
4. **The build brief** for the code agent (`fleet_catalog` names it `code_agent`):
   - The app's code in its own new repo `<agents org>/<app-name>`, from the app starter, published with `aidenhq publish`.
   - Its critical paths (owner data, sign-in, public intake, outbound sends) listed as sensitive in the repo's code review
     rules.
   - A local module `modules/<app-name>/` in the instance repo, from the `app` kit (Library Hub's `kits/app/` in the AidenHQ repository), declaring only the
     sources, calls and actions the plan names, with its owning agent and routine (or `owner: app-maintainer` and no agent
     for an app with no questions, actions or jobs).
   - Done: code merged, and the module landed with `aidenhq apply`.
5. **Who builds.** With the design module on (`team` lists the UI/UX Designer), `task_create` for `ui-designer` with the
   plan and brief, as a child of this task; stage `design`. It gets the owner's pick and delegates the one build itself.
   Otherwise `task_create` the brief to the code agent; stage `build`. Send `pr` when it opens, and `checks` as they turn
   true: `code` (merged), `review` (checks and review passed), `setup` (apply landed).
6. **Run.** The app deploys once the apply lands (`app_deploy` shows why if it didn't start). Check `app_status`,
   `app_check` and `app_view` (`screenshot: true`, which the Apps page shows), set `checks.live` and stage `live`, and
   answer with the link.

## Other app tasks

Do what the task asks, check it with `app_status`, and finish with one line saying what is now true. Who may open an app is
the owner's setting on the Apps page: point them there.
