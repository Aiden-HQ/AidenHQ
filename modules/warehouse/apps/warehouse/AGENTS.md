# Warehouse (Postgres 17)

Shared Postgres for curated fleet data. Compose: `compose.yaml`. Roles: `init/01-roles.sql` (first init only) and
apps-mcp's `sql/sources.sql` (idempotent; it runs it from each source module's `warehouse.sources` entry).

## Access
- `readonly` (LOGIN): member of `agents_open`, SELECT on curated views; read-only transactions, 15s statement timeout.
  apps-mcp's `warehouse_query` and `source_new` connect as it. Every source is readable by every agent with these tools,
  Slack DMs and private channels included (owner, 2026-11-11); `channel_type` stays a column so a gate can return.
  A future restricted tier gets its own LOGIN role, never `SET ROLE` (agents send their own SQL; a member of a
  restricted role could switch to it).
- `writers`: parent of per-source writer roles (one per `warehouse.sources` entry: `src_slack`, `src_github`, ...), each
  owning its schema.
- Restricted schemas (e.g. `people_data`) grant only to their own role.

## Schemas
- `src_<source>`: ingested data, owned by its writer role, which creates its tables and views at start. Every source row
  has `first_seen_at`, `ingested_at`, `seq` (from `src_meta.seq`, bumped on any change) and `baseline` (written by a
  first sync: not a recent change). Field changes after the baseline go to `src_<source>.change`. Long text is capped at
  4 KB with a `<field>_truncated` flag and the row's url; meeting notes are kept whole (200 KB cap), other long documents
  only as metadata + a cheap summary + the link.
- `src_meta`: `ingest_run` (one row per ingest pass: source, scope, rows, error, commit for a repo target, the
  `total`/`fetched` counters the pass measured with `finished` saying whether it read the scope from its start to its
  end, and status for a non-error marker such as a retired security target, a gap or a running pass's start), `cursor` (each
  consumer agent's position per view, written by apps-mcp), `seq`, and people: `person`, `person_identity` (source user ids linked to a
  person, proposed by apps-mcp on an exact email match only; the librarian approves) and the view `people_identities`.
- `app_<app>`: data owned by an app.
- Expose data through curated views with a `COMMENT ON VIEW`.

## Backups
- No scheduled dumps. `ops/warehouse-dump.sh` takes a `pg_dump -Fc` from the host: before every apply that moves the product
  (the copy its migrations stand behind: `data/dumps/warehouse*.dump`, only the newest kept) and into every `scripts/backup.sh`
  backup as `warehouse.dump`.
- A warehouse deployed before the scheduled dumps were removed keeps its `backup` container and its old dumps until its
  next approved redeploy. The old sidecar and its volume are retired only on a host that still has
  `app-warehouse_backups`: the one-time cleanup in `docs/operations/migrate-host.md` (section 0) checks the volume first,
  takes a dump in `ops/warehouse-dump.sh`'s non-rotating `take` mode (the default publish deletes every older
  `warehouse*.dump`, which on a host whose volume is gone are the only local recovery point, and would also replace
  the pre-upgrade dump the migration may need), copies the sidecar's nightly dumps aside, keeps the dump in the data
  dir's `dumps/` under a name the rotation does not match, then removes the sidecar and the volume.
- Restore (stateful; needs the owner's "apply"). On a host restored from a backup the warehouse has no container, and apps-mcp's
  reconcile never deploys a stateful app by itself, so deploy it with the host command, then restore the dump:
  1. The vault is not in a backup. Put the old vault's `apps/warehouse/POSTGRES_PASSWORD` and `READONLY_PASSWORD` files back first:
     apps-mcp refuses to invent them for a warehouse its restored records say was deployed before. With the old vault gone, the
     cluster is gone too (the dump is logical), so write both files in place (`cat > file`) with new random values.
  2. `ops/app-deploy.sh deploy warehouse` (init creates the base roles). Let apps-mcp's next tick run, so each source's writer exists
     (a dump carries no cluster roles); each app's login exists once the app is deployed (`ops/app-deploy.sh deploy <app>`). An app
     that cannot deploy yet (no GitHub access) needs a stub `CREATE ROLE <app role> LOGIN` for the owners the dump names, or the
     restore stops at `role ... does not exist` (owners and grantees alike: read `pg_restore -s -f -` for the names). When the old
     vault came back with the app's `DATABASE_URL` file, give the stub that URL's password (`ALTER ROLE <role> PASSWORD '...'`):
     provisioning leaves an existing role's password alone when the URL is already saved. Otherwise the app's later deploy sets it.
  3. `docker run --rm -i --network host -e PGPASSWORD="$(cat <secrets dir>/apps/warehouse/POSTGRES_PASSWORD)" postgres:17@sha256:ff87138949ad9a46f32ff23bd6852b52ce024a13dffe9b4087be98292cdd3b4f pg_restore -h 127.0.0.1 -p 5433 -U warehouse -d warehouse --clean --if-exists --exit-on-error < <dump file>`

## Upgrades
- Patch and digest bumps: normal deploy.
- Major versions (e.g. 17 to 18): The owner's "apply", after a fresh dump.
