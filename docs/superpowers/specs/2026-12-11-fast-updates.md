# Fast updates: less downtime on a self-hosted install

Status: design in flight (2026-12-11). Once built, each tier's behaviour goes into `docs/design/core-releases.md` and
`docs/operations/updates.md`.

This is how a core update replaces the running kernel with the shortest possible break for the Board and the agents.
Today the updater takes `update <release> [--force]`. The dev-deploy lane proposes `update --build <sha>`, which runs a dev
build through the same steps, so this design covers both. It applies to every Docker Compose install, in every exposure
mode, with or without a launcher. The updater's phase machine is `core/src/updater/run.ts` and `decide.ts`. The host steps are in
`core/src/updater/host.ts`.

Out of scope: the `migrated`-phase resume (`resumeAction`'s `migrated` case stays as it is) and the distro's graduation
harness. The Kubernetes host (`core/src/kube/host.ts`) implements the same `Host` interface. Each step below either applies
to it as written or is marked Compose-only.

## What an update costs today (EX44, 2026-12-10/11)

The sources are `state.json` phases, `alerts.json` ("the board was down N s", which is the updater's `stopped` to `good`),
`core_meta.reopened`, `core_meta.migrations`, and the Docker journal (dockerd and container logs). The host has 20 cores,
62 GB of RAM, and a 12 GB database whose dump is 1.8 GB zstd.

**Board dark time over the 21 updates since the phase timer landed:**

| kind | updates | dark (s) |
| --- | --- | --- |
| with the pre-update dump, before #4247 | 9 | 71-87 |
| with the pre-update dump, after #4247 | 6 | 65-85 |
| no dump, after #4247 | 5 | 40-42 (53 once, when an adapter was recreated) |
| no dump, before #4247 | 1 | 32 |

15 of 21 updates took the dump. 6 of those 15 packaged no core migration: a changed official-module migration made the dump
due (`moduleMigrationsChanged`).

**core-2026.12.11.10 (no dump), from state.json and dockerd (UTC+1):**

| step | s | board |
| --- | --- | --- |
| preflight + pull | 6.8 + 9.6 | up (old release serving) |
| stop: the kernel drains, then exits on the 20 s timer | 20.1 | dark |
| launcher stop, no-op migrate | 1.2 | dark |
| `up` (render, profiles, create containers) | 3.8 | dark |
| new kernel boots to `prepared` (about 7 s of it is per-module schema setup and grants in `modhost/moddb.ts`) | 14.3 | dark |
| `open` (a one-off container) and `/ready` | 1.8 | dark |
| **dark** | **42** | |

**core-2026.12.11.6 (dump, no core migration), from dockerd:**

| step | s | board |
| --- | --- | --- |
| pull | ~110 | up |
| kernel drain | 12.6 | dark (502) |
| quiesce: every service, Caddy included; one messaging adapter (Telegram or WhatsApp) does not exit on SIGTERM and is killed at 10 s | 10.9 | dark (connection refused) |
| `pg_dump` | 31.7 | dark (connection refused) |
| migrate, `up` of core services only | 4.3 | dark |
| new kernel boot to `prepared` | 13.4 | dark |
| open + ready | ~2 | dark |
| **dark** | **75** | |
| module services and app boxes started again in `settle`, after `good` | +10 to +22 | Board up; Telegram, WhatsApp, Primer and Grafana still down |

**Agents.** The last scheduler step of the old kernel came 41 s before the first pass of the new one on the no-dump run, and
74 s before it on the dump run. On a dump run, module services and app boxes are down for about 95 s.

**The 20 s stop is the drain timer, not a hang we can see.** The kernel exits at exactly 20.1 s on 9 of the 12 kernel stops
since #4247 landed, and the other 3 take 10-15 s. It logs nothing while it drains. `http.stop()` closes at once
(`server.stop(true)`), so the wait comes from later `close()` steps: in-flight work steps, the consumer, the scheduler and
source passes. The first thing `close()` does is close the listener, so the Board is dark for the whole drain. This is why
no-dump updates went from 32 s to 40 s after #4247: the drain now actually runs, where before it was killed at 10 s.

**Failures.** No update in this window failed or rolled back (`alerts.json` has no `update:failed*` entry).

**What the dump reads.** The largest table is 0.9 GB (`mod_security.findings`), and the next seven are 0.4-0.9 GB each. The
data is spread over many tables, which is the shape a parallel dump speeds up.

## The design

The update keeps its one kernel and its order (stop, migrate, start held, open). Every second that can happen while the old
release still serves moves there, and every second that remains gets shorter. There are four tiers. Each one ships on its
own and is measured on the EX44 before the next starts, so the lead can stop after any tier.

### Tier 0: drain while the Board still serves

- After `pulled`, a new `draining` phase starts. It applies only when a release is already running, so a fresh install
  skips it.
  - The phase first persists one deadline (`DRAIN_MS`, 20 s from now), then asks the kernel to stop taking work
    (`POST /v1/drain`, the pause the idle-reboot path already uses). The Board keeps answering.
  - The updater waits until `GET /v1/busy` reads 0 or the deadline passes, then moves to `stopped`.
  - If the probe is not there, does not answer, or its reply is lost, the update goes on to the normal stop. The phase
    never fails the update.
- A resumed updater reuses the persisted deadline and sends the drain again, which is idempotent. It always goes forward
  to the stop, so a kernel is never left paused with no update to finish. A rollback after the stop starts a fresh kernel,
  which is not paused.
- **The pause stops every producer.** Today `pause()` stops work claims and source passes only. The consumer and the
  scheduler keep starting passes until `close()` reaches them (`core/src/runtime/index.ts`). The pause stops them too, so
  nothing new starts after the drain begins, and the grace is spent only on work that was already running.
- **A kernel that took the pre-drain gives SIGTERM only the grace that is left.** `/v1/drain` records when the pause
  began, and the SIGTERM drain waits `max(0, DRAIN_MS - elapsed)`. Today SIGTERM starts a fresh 20 s timer. `/v1/busy`
  reading 0 counts attempts and sandboxes only, so it does not prove `close()` will be quick.
- The kernel logs each `close()` stage that takes longer than 1 s. Today it logs nothing during its 20 s, and that log
  names the stage if the stop is still slow.

Seconds saved, a hypothesis until measured: up to 20 s of Board dark time on every update. On the no-dump run that is
42 s down to about 22 s. Agents stop claiming when the drain starts, so their gap should stay about what it is today (drain
plus dark).

Cost: a new phase in `run.ts`/`decide.ts`, and `Host.drain`/`Host.busy` calls (`wire.ts` has both for the reboot). It
applies to every host. Kubernetes reaches the same endpoints.

### Tier 1: a shorter dump with fewer services stopped

The dump stays where it is: taken with every database writer stopped, so a rollback that restores it loses nothing. An
online dump was weighed and rejected (see Not taken). Two changes make it cheaper:

- **Quiesce keeps the known non-writers up.** The kernel stops first, then the launcher, the app boxes, and every service
  that could write the database. Only the release's own front services keep running: Caddy, cloudflared and the front
  door. They are reserved services with no database login. Anything not known to be a non-writer is stopped, as today.
  - Caddy keeps answering (with 502), so the Board can show that it is updating (tier 3). Today the browser gets a
    connection-refused page.
  - The restore before a rollback keeps its full quiesce (`all`).
  - App boxes stay down through `good`. Settle reconciles the services that changed, as today.
  - Compose-only. Kubernetes stops what its own host stops.
- **The adapter that ignores SIGTERM exits on it.** One messaging adapter (Telegram or WhatsApp) is killed at 10 s on every
  stop. The lane first names which one, then makes it exit when it gets SIGTERM. This saves up to 10 s of the quiesce, once
  measured.
- **Parallel dump and restore.** `pg_dump -Fd -j <min(8, cores)>` writes a directory, compressed per table, and
  `pg_restore -j` reads it back.
  - Each dump is a new generation: the directory, the roles file and the release record. It is fully decoded and checked,
    with its contents, roles and key fingerprint bound to the record, then a pointer is switched atomically to it.
  - A restore verifies the generation the pointer names before it drops the database.
  - Durability comes before publication. Every generation file and its directory are fsynced first, then the pointer
    is renamed into place and its parent directory fsynced, as `writeWhole()` does. The previous generation is deleted
    only after that.
  - `pg_restore` reads both formats, so an existing `-Fc` dump on a host stays restorable until the first new dump replaces
    it.
  - **A restore onto a new server uses the newest updater.** The first dump in the new format belongs to the release
    before it, and that release's updater reads only one file. `docs/operations/restore.md` installs the dump's release,
    then runs `restore` with an updater that reads the directory format. The restore then starts the dump's release.
    The lane tests that exact path on a clean server, with the first new-format dump.
  - Every reader of `pre-upgrade.dump` follows the pointer: `restoreDump`, `backup`, `restore`, `tidySecrets` and the docs.
    Today they hash, copy and stream one file.

Seconds saved on a dump run (an estimate the lane measures on the EX44 before it merges): the dump goes from 31-45 s to
about 6-12 s, and the adapter fix takes up to 10 s off the quiesce.

Cost: one change to the dump format, which every reader follows. Rollback semantics do not change.

### Tier 2: a faster restart

The remaining dark time is stop, migrate, `up`, the 14 s held boot, and open. The migrator stays on every run, a no-op one
included: it refuses missing or edited migration files and makes sure the workspace row exists. Two cuts:

- **Boot stages logged, then the biggest one cut.** About 7 s of the boot is per-module schema setup in `modhost/moddb.ts`,
  repeated for every module on every start.
  - The first cut is batching the reads: one ledger read for all modules, where today each module reads its own. Each
    migration still appends its authoritative ledger row in its own transaction. Only the copy into
    `core.module_migrations` may be batched, so a crash never leaves committed SQL unrecorded.
  - Every boot still runs workspace ownership, credential and grant reconciliation, worklist and retention validation, and
    runtime pool creation. A file hash cannot prove live privileges or credentials, so none of those is skipped.
  - The lane logs every boot stage first and cuts what the log shows.
- **Polls at 250 ms.** The `prepared` and `ready` waits poll at 250 ms (0.5 s today).

Seconds saved: an estimate of 3-6 s per update, set by the boot log.

### Tier 3: the Board says it is updating

- **A Board that is already open.** `core/web/src/kernel.ts` throws on a 502, a 503 or a dropped connection, and the query
  cache does not retry. The proposal:
  - Those three results show one quiet line, "Reconnecting…", where the page would show an error.
  - Safe reads (GET) are retried every 2 s for up to 90 s.
  - A write whose answer never came is never retried automatically, because it may have committed. It shows "Couldn't
    confirm. Check before sending again." and keeps the draft.
  - The event stream reconnects as it does today.
- **A fresh page load.** Caddy also serves the Board's assets from the kernel, so a page loaded mid-update would get a
  bare error.
  - Caddy's `handle_errors` for its own 502 serves a small static page: "AidenHQ is not answering right now. It may be
    updating." Caddy can't tell an update from a crash, so the page doesn't claim one. It reloads every 3 s for up to
    90 s, then stops and shows a Reload button.
  - The held kernel's 503 (`core/src/http/index.ts`) is a real update signal. It serves "AidenHQ is updating" to a
    navigation (`Accept: text/html`), with the same bounded reload, and JSON to API calls.
  - Caddy itself can still be recreated when its image or file changes, which is rare, and then the browser shows its own
    error.
- Test an open tab and a fresh navigation separately.

Seconds saved: none. Board errors during the window become a calm state that clears itself.

## Not taken

- **The new kernel started beside the old one, with Caddy switching between two slots.** This is the only way to near-zero,
  and it is not safe on today's code:
  - The held boot writes live state while the old kernel serves. It writes registry grants and tools, review policy and
    subscription deletions (`modhost/registry.ts`, `runtime/routing.ts`), and runs official-module migrations, which commit
    per file and can `DROP TABLE`. Removing a failed candidate cannot undo those writes.
  - A safe handover needs persisted slot ownership, activation by generation rather than by release, and a candidate that
    stays held on a same-release repair.
  - Caddy's internal listener would also collide with port 3000, which an install may publish.

  It becomes worth designing only if the 17-30 s left after these tiers is still too much. Its precondition is a held boot
  that writes nothing until `open`.
- **An online dump** (taken before the stop while the old release serves, with rollback no longer restoring):
  - A restore would erase writes acknowledged after the snapshot.
  - Starting the old release again without a restore can fail. A release may contract a column, the source-key rewrite
    refuses old writes, updates can skip releases, and module migrations commit per file.
- **Shortening `DRAIN_MS`.** That gives in-flight steps less time. Tier 0 takes the drain off the Board's path instead.
- **Dumping only for core migrations.** Official-module migrations can drop tables. The dump keeps covering them.

## Expected downtime

Every figure after "today" is a hypothesis built from the EX44's measured phases. Each tier's lane replaces its estimate with a measured update.

| | today | tier 0 | + tier 1 | + tier 2 |
| --- | --- | --- | --- | --- |
| Board dark, no-dump run | 40-42 s | ~22 s | ~22 s | ~17-19 s |
| Board dark, dump run | 65-87 s | ~50-65 s | ~25-35 s | ~22-30 s |
| What the Board shows | error, or connection refused during a dump | the same | 502, so "updating" after tier 3 | the same |
| Agents claiming nothing | 41-74 s | drain (≤20 s) + dark | the same | the same |
| Module services and apps, dump run | ~95 s | the same | only what is recreated | the same |

## Measuring

Each tier lands, then the EX44 takes a release. The number comes from the "board was down N s" alert, from `last_run`
(dev-deploy lane), and for tier 1 from the dump's own log line. The alert measures `stopped` to `good`. Tier 0 adds
`draining` before it. Tier 3 is checked by loading the Board during an update.
