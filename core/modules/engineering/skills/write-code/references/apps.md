# App code standards

What every AidenHQ app holds. A change that touches an app brings the part it touches up to these; a task can also ask
for one on its own.

- **Built on the app starter and the design system.** shadcn/ui + Tailwind from the product's app starter
  (`core/modules/apps-platform/starter/`; `/opt/aidenhq/app-starter` in an agent computer), with its `tokens.css` and `shadcn.css` kept unchanged (the design system's rules:
  `core/modules/apps-platform/design-system/`; `/opt/aidenhq/design-system`). A new repository the Engineer's repo-creation tool makes holds only a README; the app's own work (the starter, and the CI template while the ci module is on, as its first change) is committed on it; an existing app repo copies the starter in. An app still on the old plain-CSS kit or server-rendered pages
  moves to the starter when its UI is next changed (the design-system README's migration guide). How to build the UI:
  skill `design-system`.
- **Data through the starter's helpers.** An app's own tables live in `migrations/*.sql` (applied once each by `ready()` in
  `src/server/db.ts`, which the app's `server.mjs` awaits before it listens), queried with its `sql` tag, never with strings joined into SQL. Shared data comes only from the
  warehouse sources the app declares (`sources:` in its module entry, which also needs `database: warehouse`), read with
  `src/server/sources.ts`; rows reach the page through `useRows(path)` and the data-bound blocks. The starter's README,
  "Data", has the details.
- **An `AGENTS.md` map.** Which file owns each screen and route, and the run, test, lint and local-preview commands (the
  app starter's `AGENTS.md` is the model). A change that adds, moves or removes a screen or route updates it; a repo
  without one, or whose map no longer matches its screens, gets it written.
- **A replaced pattern leaves in the same change.** When a change replaces a pattern, component or page, the same PR
  deletes the old one with its imports, styles and tests, so the code shows only the current way and the next change
  copies it.
- **The shared identity middleware.** The starter's `aidenhq-identity.mjs`, copied unchanged, wraps the app's whole
  request handler in `server.mjs` (upgrades too; only `GET` on its health path is open) and gives it `req.user` (`sub`,
  `email`, `name`, `role`, `kind` person or agent) from the signed `X-AidenHQ-Identity` header the gate and the platform
  add (the product's `docs/design/app-identity.md`). The app keys its own rules and per-user data on `sub` and `role` only. It stays in an app with no login of its
  own: "no app login" means no sign-in of the app's own, with this check in place.
- **An agent API that describes itself.** An app agents write to through `app_api` serves `GET <path>/schema`, listing
  every operation (reads with their query parameters, writes with their payload shapes), generated from the types its
  parser uses. Agents read it instead of guessing, and call a write path only with a real payload.
- **Ask, actions and feedback through the agent.** A page talks to the app's owning agent only through the starter's `src/lib/agent.ts` (same-origin `POST /.aidenhq/ask`): `ask(text)`, `act(name, inputs)` for a shortcut the registry's `actions` declares (`name`, `inputs`, `does`), `reply(id)` for the answer, `feedback()` once the server stored what people sent into the app's own intake (the agent wakes and reads it through the app). An app's read API is its `api.reads` prefixes (GET only, any agent through `app_query`), served with `GET <path>/schema`.
- **Its own CI files.** `REVIEW.md` and the data-app migration and security-fix rules in the skill's "App repositories" section. All jobs run on `[self-hosted, aidenhq]`; never add a GitHub-hosted runner to a private app repo (the app CI template's runner rule).
- **Connections through `src/server/tools.ts`.** An app that reads or writes GitHub, Slack, Jira or Google lists the tools
  in its registry entry's `calls:` and calls them with the starter's `call()` (never a vendor token or SDK in the app). Each
  write passes an idempotency key derived from what it does (the same click retried sends the same key), handles
  `{ pending, record }` by showing it as waiting and reading `status(record)` later, and treats `unknown` as "may have run":
  it never retries that write blindly. Who clicked is stored in the app's own database.

## App repositories

- The repo's `code_review` entry in the instance settings holds its risk tier `rules`: a path rule naming `sensitive` makes
  `code-review` look harder. Ask for the paths of a new app, and of code that reads owner data, handles sign-in or identity,
  takes public input or payments, or sends messages out, to be added there. `REVIEW.md` holds the repo's house rules for the reviewer.
- A data app (`database: warehouse`) migrates by adding: tables, nullable or defaulted columns, indexes. A replaced
  column or table is dropped only by a later release, once the deployed one already runs without it, so a deploy can
  roll back.
- A security fix carries the trailer `No-Auto-Rollback: security fix`.
