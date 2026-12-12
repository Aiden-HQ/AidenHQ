# Product telemetry: the receiver

Installs report allowlisted health, update and usage events to `https://telemetry.aidenhq.ai/v1/batch`. This page is the
team's runbook for the receiver. What an install may send is the contract in `core/src/kinds/telemetry.ts`: strict objects of
enums, numbers, booleans and bounded patterns, so no free text, names, URLs or secrets can be sent. Each kind has one allowed
producer (the updater or the kernel).

## The producers

- **The updater** (`core/src/updater/telemetry.ts`) owns the random install id (`/var/lib/aidenhq/updater/telemetry.json`, re-rolled
  when the machine id changes, so a cloned host is a new install and drops what it copied). It journals `update.outcome` at each
  run's settlement and at the installer's failures, plus one `host.daily`, and sends them itself outside the update lock. It lists
  the `telemetry` capability and `telemetry` (id, opt-out, host facts) on `GET /status`.
- **The kernel** (`core/src/lifecycle/telemetry.ts`) pages the event log (`connection.status` transitions and `upgrade.problem`)
  with one acknowledged cursor (`core.telemetry`) and adds `usage.daily` for each closed UTC day. It sends only while the
  updater's `telemetry` says on and the `telemetry` setting is not `off`; an install with no updater sends nothing.
- **Off**: the setting (Settings › Privacy), or `DO_NOT_TRACK=1` / `AIDENHQ_TELEMETRY=off` on the server. An environment opt-out
  seen by any updater process (the `update` command records it before its unit starts) is recorded in `telemetry.json` and stays
  until `AIDENHQ_TELEMETRY=on`. The setting's value is the owner's latest saved word, whatever became of its host apply (a failed
  apply never rolls it back), pushed with when it was said: the updater takes only a newer word, so a restored database never
  turns it back on. Off drops what is waiting and moves both cursors past it, so nothing from an off period is sent later.
- Each answer's receipt (`{accepted, rejected}`) decides: refused events are counted lost and said in the next gap, never resent.
- Names: an official module's or connection's shipped name only (underscores sent as `-`); a local, third-party or owner-added
  one is `custom` or `local`. The owner email is sent only when the `owner_email` setting is exactly at polygon.technology.
- Settings › Privacy shows the kernel's next batch exactly as it would go ("What we send"); the updater's outcomes are not in it.
- **The Board** (`core/web/src/board-health.ts`) times a fixed catalogue of actions (`BOARD_ACTIONS` in the contract: Home and a
  task loading, search, creating, commenting on and closing a task, sending a chat message, deciding an approval, connecting a
  connection, saving a setting), each as outcome counts (`ok`, `refused`, `failed`, `no_answer`) and latency buckets
  (`LATENCY_MS`), plus the seconds it was visible, the seconds of those it ran on the polling fallback, and live-stream resets
  and drops. A tab posts its counts to its kernel at most once a minute; the kernel (`core/src/lifecycle/telemetry-board.ts`)
  maps any name outside the catalogue to `other`, adds them up per UTC hour in memory while telemetry is on (the setting, and the exporter's last pass found the server's
  opt-out clear; nothing is counted before that first pass), and logs each closed
  hour (and the part hour on stop) as one `board.health` event-log entry, which the kernel exporter sends with `at` = the hour's
  start. Entries for one hour add up. Each post says how long ago its counts began: one begun before the exporter's last consent
  boundary (`core.telemetry.cut_at`), or held over an hour, is dropped, and the exporter drops an entry begun before the
  boundary, so nothing counted while telemetry was off goes out. No page, URL, id or text is counted.
- **Report a problem** (Settings › Privacy, `#/settings/privacy?report`, also in Help and the command palette): the owner's
  optional note, then the exact bundle the kernel built (`core/src/lifecycle/telemetry-report.ts`, the contract's `Report`:
  release, host facts, each connection's status and last reason by official name, the update phase and failed step, a liveness
  snapshot, the install id and the Polygon owner email), then Send. The kernel holds the built bundle for 15 minutes and Send
  sends that one (never one rebuilt or returned by the browser) to `POST /v1/report`. A report is sent by hand, so it goes
  whether or not telemetry is on; an install with no updater can't send one. The note is the only free text and is never
  logged by the kernel.

## The server

| | |
| --- | --- |
| Server | Hetzner Cloud `aidenhq-telemetry` (CX33, nbg1, Ubuntu 24.04, daily backups, 7 kept). Its address: `hcloud server ip aidenhq-telemetry` |
| Public names | `telemetry.aidenhq.ai` (ingest) and `telemetry-grafana.aidenhq.ai` (Grafana), proxied by Cloudflare. Grafana uses a one-level name because the zone's edge certificates cover `*.aidenhq.ai` only. |
| Firewall | Hetzner firewall `aidenhq-telemetry`: tcp 80 and 443 from Cloudflare's ranges, tcp 22 from the operator's IP. `up.sh` rewrites it. |
| Origin TLS | One Cloudflare Origin CA certificate for both names. Caddy serves only clients that present the zone's Authenticated Origin Pulls certificate. That certificate is issued by our own CA (`aop-ca.pem`), and its key is uploaded to Cloudflare, so only this zone's proxy can reach the origin. That is why the ingest trusts `CF-Connecting-IP`. Zone-level pulls apply to every proxied origin in `aidenhq.ai`; origins that don't ask for a client certificate (the site's Workers) are unaffected. |
| Services | `/opt/aidenhq-telemetry/compose.yaml`: Caddy, ingest, ClickHouse and Grafana. Only Caddy listens publicly. ClickHouse (8123) and Grafana (3000) listen on the host's loopback. |
| Data | `/var/lib/aidenhq-telemetry/{clickhouse,grafana}` on the VM's own disk, so the server backups include it. |
| Secrets | The operator's `~/.config/aidenhq-ops/telemetry.env` (ClickHouse and Grafana passwords) and `~/.config/aidenhq-ops/telemetry-tls/` (the origin key and certificate, and the origin-pull CA and client keys). On the VM they are in `/etc/aidenhq-telemetry/`. They are never in git. |

## Deploy

From the repo root on the operator's machine, with `hcloud`, `cf`, Docker and `jq`:

```sh
sh telemetry/deploy/up.sh       # idempotent: SSH key, firewall (your current IP), server, backups, DNS
sh telemetry/deploy/smoke.sh    # the stack on local Docker: schema twice, ingest, e2e fixture, every dashboard query
sh telemetry/deploy/deploy.sh   # from a clean tree: image aidenhq-telemetry-ingest:<commit>, files, secrets, schema, /healthz
```

`deploy.sh` builds the ingest image for amd64, then loads it on the VM by commit (`docker save | ssh docker load`). It copies the
stack's files and writes the secrets over SSH stdin. Then it applies `telemetry/clickhouse/schema.sql`, which is idempotent:
tables are kept, and views and rollup views are recreated. Finally it re-applies the deletions list.

A change that adds an event kind to the contract must be deployed here before the release that sends it graduates. Until
then the receiver counts those events as rejected, never stores them, and keeps the rest of each batch. Watch the Fleet
dashboard's rejected table.

## What the receiver stores

Database `telemetry`:

- `events`: one row per event, as a JSON string in `data`. It is a ReplacingMergeTree keyed `(install_id, id)` and
  partitioned by the event's month, so a resent event collapses to one row. Read it through `events_v` (FINAL). Kept 90 days.
- `receipts`: one row per batch, keyed by its events' ids, so a retry is the same receipt. It holds the host environment the
  batch reported and the rejected counts by cause: unknown kind, wrong producer, bad shape, or a time outside the window of
  30 days back to 1 day ahead. Kept 90 days.
- `contacts`: the Polygon owner email, when sent. It expires 90 days after an install was last seen, and the reader users
  can't read it.
- `daily_events` and `daily_active`: per-install rollups of closed days, recomputed hourly from deduped raw rows for the last
  31 days (the whole window the ingest accepts), so late, backlog or resent events count once. Kept 13 months.
- `first_seen`: each install's first day. It has no expiry and feeds growth.
- `installs_v`: each install's latest release and host, and its first and last seen.

Users: `ingest` can insert into the raw tables only. `grafana` and `agent` are read-only and can't read contacts.
`default` (the admin) is loopback-only inside the container.

The ingest answers 200 `{accepted, rejected}` for a valid envelope, judging each event on its own. It answers 400 for a bad
envelope (the client drops it) and 413 over 256 KiB. It answers 429 over 120 batches an hour per install or 600 per IP;
the limit state is bounded. It answers 503 when ClickHouse fails (the client retries, and ids dedupe) and 204 for an install
in `BLOCKED_INSTALLS`. It logs no IPs and no bodies.

## Dashboards

`https://telemetry-grafana.aidenhq.ai`: sign in as `admin` with `GRAFANA_ADMIN_PASSWORD` from the operator's
`telemetry.env`. Anonymous access is off. The dashboards (folder "AidenHQ telemetry") are provisioned from
`telemetry/grafana/dashboards/*.json` and are read-only in the UI:

- Fleet: installs sending, releases, hosts, installs that went dark, and rejected events.
- Release health: update outcomes, failed steps and error classes, run failure rate, and updates per day.
- Connections: breaks by connection and reason, and time to recover.
- Errors: upgrade problems by check and module.
- Adoption: daily active installs, new installs per week, modules and connections in use, runs per day, and spend bands.

To change a dashboard, edit its JSON (export from the UI, and keep the datasource uid `clickhouse`), run `smoke.sh`, then deploy.

## Querying from Claude Code (ClickHouse MCP over an SSH tunnel)

```sh
ssh -i ~/.ssh/aidenhq-telemetry -N -L 18123:127.0.0.1:8123 root@$(hcloud server ip aidenhq-telemetry)
```

Then add the official ClickHouse MCP server (`mcp-clickhouse`) to Claude Code, as user `agent`:

```sh
claude mcp add clickhouse-telemetry -e CLICKHOUSE_HOST=127.0.0.1 -e CLICKHOUSE_PORT=18123 -e CLICKHOUSE_SECURE=false \
  -e CLICKHOUSE_USER=agent -e CLICKHOUSE_PASSWORD="$(sed -n 's/^CLICKHOUSE_AGENT_PASSWORD=//p' ~/.config/aidenhq-ops/telemetry.env)" \
  -- uvx mcp-clickhouse
```

Plain SQL over the tunnel works too:
`curl -s localhost:18123 -H 'x-clickhouse-user: agent' -H "x-clickhouse-key: …" --data-binary 'SELECT kind, count() FROM telemetry.events_v GROUP BY kind'`.

There is no authenticated HTTPS MCP for the fleet yet: agents in an instance can't open the SSH tunnel. That is a follow-up.

## Verify end to end

```sh
install=$(bun telemetry/deploy/e2e.ts post https://telemetry.aidenhq.ai)    # fixture batches, retried batch, rejected events
ssh -i ~/.ssh/aidenhq-telemetry root@$(hcloud server ip aidenhq-telemetry) 'cd /opt/aidenhq-telemetry && docker compose --env-file /etc/aidenhq-telemetry/env exec -T clickhouse sh -c "clickhouse-client --password \"\$CLICKHOUSE_ADMIN_PASSWORD\" --multiquery"' <<'SQL'
SYSTEM REFRESH VIEW telemetry.first_seen_refresh; SYSTEM REFRESH VIEW telemetry.daily_events_refresh; SYSTEM REFRESH VIEW telemetry.daily_active_refresh;
SYSTEM WAIT VIEW telemetry.first_seen_refresh; SYSTEM WAIT VIEW telemetry.daily_events_refresh; SYSTEM WAIT VIEW telemetry.daily_active_refresh;
SQL
CLICKHOUSE_AGENT_PASSWORD=… bun telemetry/deploy/e2e.ts check http://127.0.0.1:18123 "$install"   # over the tunnel
sh telemetry/deploy/forget.sh "$install"                                    # the fixture leaves no trace
```

## Delete one install's data

`sh telemetry/deploy/forget.sh <install_id>` deletes the install's rows from every table, including the per-install rollups,
synchronously, with the rollup refreshes stopped meanwhile. First it adds the id to the operator's `~/.config/aidenhq-ops/telemetry-deletions.txt` and blocks it at the ingest (`BLOCKED_INSTALLS`), so nothing of that install lands afterwards. Every `deploy.sh` re-applies the list. After restoring a backup, run `deploy.sh` once so that deleted installs stay deleted. Server
backups age out after 7 days.

## Restore

The VM is backed up daily by Hetzner (7 kept), and a backup holds the whole disk, ClickHouse included. To restore, create a
server from the backup image and point DNS at it:

```sh
hcloud image list --type backup
hcloud server create --name aidenhq-telemetry-restore --type cx33 --location nbg1 --image <backup id> --ssh-key aidenhq-telemetry --firewall aidenhq-telemetry
```

Check the row counts over SSH, then either swap the names (rename the servers, then run `up.sh` to repoint DNS) or delete the
scratch server. Run `deploy.sh` after a swap. The drill was run once before launch.
