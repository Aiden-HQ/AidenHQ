# What the platform expects of an app

For an app whose `AGENTS.md` doesn't carry these yet: bring the part you touch up to them and add them there. The files
named are in `/opt/aidenhq/app-starter/`.

## Signed identity

- `aidenhq-identity.mjs`, copied unchanged, wraps the whole request handler in `server.mjs`, upgrades included. Only `GET`
  on the health path is open.
- It gives `req.user` (`sub`, `email`, `name`, `role`, `kind`: person or agent) from the signed `X-AidenHQ-Identity`
  header. Per-user data and rules key on `sub` and `role`.
- An app with no sign-in of its own still carries it.

## Safe retries of writes

- Connections are called with `call()` from `src/server/tools.ts`, listed under `calls:` in the app's module entry; the
  platform holds the vendor's token.
- Each write's idempotency key comes from what it does, so the same click retried sends the same key.
- `{ pending, record }` shows as waiting and is read later with `status(record)`. `unknown` means it may have run: check
  before writing again.
- The app's own database records who clicked.

## Migrations that can roll back

- `migrations/*.sql`, applied once each by `ready()` (`src/server/db.ts`) before the server listens; a change is a new file.
- Migrations add: tables, nullable or defaulted columns, indexes. A replaced column or table is dropped by a later
  release, once the deployed one runs without it.
- The app's database role owns its own schema only: tables there, no `CREATE ROLE`, `CREATE SCHEMA` or `SET ROLE`.

## Agent API

- Agents write through `app_api` to the paths the module's `api:` lists. `GET <path>/schema` lists every operation (reads
  with query parameters, writes with payload shapes), generated from the types the parser uses.
- Read prefixes (`api.reads`, `GET` only, `app_query`) serve their `schema` the same way.
- A page reaches its owning agent through `src/lib/agent.ts`: `ask`, `act` (an action the module declares), `reply`,
  `feedback`.

## Health and releases

- `/api/health` answers `{ok: true, checks: [{name, ok, count, sample}]}`; the app's owner adds checks about its data there.
- A security fix's commit carries the trailer `No-Auto-Rollback: security fix`.
