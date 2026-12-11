# Fast updates: near-zero downtime on a self-hosted install

How a core update (a release, or a dev build through `aidenhq-updater update --build <sha>`) replaces the running kernel with
the Board and the agents barely noticing. It applies to every Docker Compose install, in every exposure mode, with or without
a launcher. The updater's phase machine is `core/src/updater/run.ts` and `decide.ts`. The host steps are in
`core/src/updater/host.ts`.

Out of scope: the `migrated`-phase resume (`resumeAction`'s `migrated` case stays as it is) and the distro's graduation
harness. The Kubernetes host (`core/src/kube/host.ts`) keeps its stop-then-start steps behind the same `Host` interface, and
its own rollout is a later lane.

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

**Room for two kernels.** One kernel uses 0.9 GB RSS. The held boot is about 14 s.

## The design

There are three tiers. Each one ships on its own and is measured on the EX44 before the next starts. The lead can stop
after any tier.

### Tier 0: name the drain, and make pause stop everything

- The kernel logs each `close()` stage that takes over 1 s, and what the drain timer cut short.
- `pause()` stops every loop that claims or consumes: work claims, the consumer, the scheduler, source passes, the Slack and
  other socket listeners, the host-apply poller and the update check. `close()` only waits for what is already running. Today
  the consumer and scheduler keep running until `close()` reaches them, and the listeners keep consuming until then.

Seconds saved: none by itself, unless the log finds a stage that hangs. It is the precondition for tier 2, where a paused
old kernel runs beside an open new one and must not consume anything.

### Tier 1: dump before the stop, while the old release serves

- `dumped` moves before the stop. `pg_dump` reads one MVCC snapshot and needs no stopped writers, so the update takes it
  while the old release still serves.
- `quiesce` leaves the update path. Module services, Caddy and app boxes are no longer stopped for a dump. `up` recreates
  only the services whose definition changed, as it does on a no-dump run, and `settle` has no held services to start.
- **Rollback no longer restores the dump** (a behaviour change). A failure before reopen stops the new release and starts
  the old one on the database as it is. The dump stays on disk for the owner's `restore-dump`.
  - Why this is safe: [R:core.migrations-forward] makes every migration expand-only, and the old release keeps reading the
    old shape. A failed migration is one rolled-back transaction, so nothing changed. A migration that committed only added
    things the old code ignores.
  - The alternative, restoring on rollback, would lose every write the old release made after the snapshot (about 30-60 s
    of live use). It would also need every writer stopped for the restore, which is a full outage just when something has
    already failed.
  - The `rollback` and `restored` phases lose their restore step. The `migrated` resume case stays as it is.
- `dumpDue` keeps its rule (core or official-module migrations). The dump is off the dark path, so its frequency no longer
  matters for downtime.
- `migrate` stays where it is in this tier: after the old kernel stops.

Seconds saved: on a dump run, dark time goes from 65-87 s down to the no-dump 40-42 s, which is about 35-45 s. Module
services and apps go from about 95 s down to the time their own recreate takes. The update itself gets no longer: the dump
moves, it is not added.

Cost: the dump adds Postgres read load while the old release serves (31-45 s on this host). The rollback semantics change
as described above.

### Tier 2: the new kernel starts beside the old one, and Caddy switches

The kernel becomes one of two compose slots, `kernel-a` and `kernel-b`. At rest only one runs. An update starts the release
in the free slot, and the switch happens inside Caddy, which every exposure mode already goes through.

**Sequence** (`*` marks a new or moved step):

1. `verified`, `preflight`, `pulled`. A dev build's images are built in its own step before this, so both kinds of update
   arrive here with their images present.
2. `dumped` (tier 1), when it is due.
3. `migrated`*: `aidenhq migrate` runs while the old kernel serves, with `lock_timeout = 5s`. A lock timeout retries up to 3
   times, then fails the step. The transaction rolls back, nothing changed, and the old release keeps serving.
4. `started`*: the free slot starts with this release. The other services whose definition changed (launcher, gate, module
   services) are recreated, each by itself. The running slot's service block is copied verbatim from the current compose
   file, so `up` never touches it.
5. `prepared`: the new slot reports `prepared`, then the held checks run against that slot.
6. `switching`*: the updater sends SIGTERM to the old slot. It pauses at once (tier 0) and closes its listener, then lets its
   in-flight steps finish (up to `DRAIN_MS`) in the background. The updater waits only until the old slot's `/ready` stops
   answering, which takes well under a second.
7. `reopening`: `open` for the new release, then `/ready` 200 from the new slot. Caddy's health check sees it.
8. `good`: once the old slot has exited, its container is removed and compose is re-rendered with only the new slot. Then
   comes the settle as today.

**The switch point is Caddy.**
- The board sites and the internal `kernel` name proxy to both slots:
  `reverse_proxy kernel-a:3000 kernel-b:3000 { lb_policy first; health_uri /ready; health_interval 1s; lb_try_duration 30s; lb_try_interval 250ms }`.
- A held kernel answers 503 on `/ready`, and a stopped one does not answer, so only the open slot is healthy.
- While no slot is healthy, Caddy holds each request for up to 30 s instead of answering 502. The Caddyfile names both slots
  the same way every time, so an update never changes it and never restarts Caddy.
- Callers inside the install (the gate's `GATE_KERNEL_URL`, module services) keep the name `kernel`. Caddy takes `kernel`
  as a network alias on the internal network and every module network, and serves an internal site on `:3000` that passes
  headers through unchanged. The kernel never trusts a caller's address (no `requestIP` use), so the extra hop changes no
  check.
- The launcher already reaches the kernel through Caddy's loopback site.

**Two kernels against one database for about 20 s.** The old one is paused: it claims nothing, consumes nothing and serves
nothing, and only its in-flight steps write, as they do in today's drain. The new one is held until `open`. These are the
facts to check, each with a test, before this tier merges:
- The new slot's boot writes only idempotent rows: the `install*Tools` transaction, module schema setup, module migrations,
  settings seeds and the pgvector update. None of these may break the old kernel.
- Official-module migrations follow the same expand-only rule as core migrations. Local and third-party modules do not change
  with a core update.
- Work claims respect a running step's lease, so the new kernel never claims a step the old one is finishing.
- The two kernels share no singleton: each slot has its own `/run/kernel` tmpfs and metrics port. They share
  `<data>/kernel` and the updater socket directory. Every file the kernel writes in `<data>/kernel` is written whole or keyed
  by process.
- The old kernel and the new launcher, gate and module services work together for the overlap. The launcher's control API
  follows the same expand-only rule.
- Source-key rewrites, the one exception in [R:core.migrations-forward], refuse the old release's writes to that table until
  the switch. The source passes retry them, which costs one pass's delay and loses no data.

**Rollback before reopen:** stop and remove the new slot. The old one never stopped. **After reopen:** forward only, as
today.

**Where else it holds:**
- All four exposure modes, cloudflared and the front door: all of them reach the kernel through the board Caddy.
- An install with no launcher: nothing in the sequence needs one.
- A release that changes Caddy's or Postgres's image still restarts that container once. Caddy takes about 2 s (grace
  period). Postgres takes a checkpoint and a restart, and is rare.
- Hosts with little RAM run a second 0.9 GB kernel for about 20 s.

Seconds saved: about 40 s of Board dark time becomes about 1-3 s (`open`, plus one health interval), and Caddy holds requests
through it instead of failing them. The drain (up to 20 s), migrate, `up` and the 14 s boot all happen while the old release
serves.

Cost: this is the largest change. Compose rendering of two slots touches `compose.ts`, `caddy.ts`, `host.ts` (every
`compose … kernel` call, the module network joins, the held-apps file), `run.ts`/`decide.ts` (a `switching` phase), and
monitoring labels that name `aidenhq-kernel-1`.

### The Board while updating

- With tier 2, Caddy's `lb_try_duration` holds requests, so a click during the switch is slow, not failed. Event streams
  drop and the browser reopens them.
- `core/web/src/kernel.ts` reads a 502, a 503 or a dropped connection as a restart already. It shows one quiet line, "Updating
  AidenHQ, back in a moment", and retries reads every second for up to 60 s before it shows an error. This also covers
  tiers 0-1 and a Caddy or Postgres restart.

### Not taken

- **`pg_dump -Fd -j8`** would make the dump about 4x faster, but it changes every reader of `pre-upgrade.dump`. Once the dump
  is off the dark path, the speed no longer matters.
- **Shortening `DRAIN_MS`** would give in-flight steps less time, and a killed step only resumes when its lease expires.
  Tier 2 takes the drain off the dark path instead.
- **Dumping only when core migrations are due** would leave official-module migrations without a safety net. Taking the
  dump online makes it cheap enough to keep.
- **Reloading Caddy for the switch** can't be done, because admin is off. Health-checked upstreams need no reload.

## Expected downtime

| | today | after tier 1 | after tier 2 |
| --- | --- | --- | --- |
| Board, dump run | 65-87 s down (502, then connection refused) | ~41 s | ~1-3 s of held requests, no error page |
| Board, no-dump run | 40-42 s | ~41 s | ~1-3 s held |
| Agents (no claims) | 41-74 s; steps longer than 20 s are killed | ~41 s | ~1-3 s; in-flight steps finish |
| Module services, apps | ~95 s on a dump run | their own recreate (1-10 s) when changed | the same |

## Measuring

Each tier ships, the EX44 takes a release, and the "board was down N s" alert plus `last_run` (from the dev-deploy lane) give
the number. Tier 2 also adds `switching` to the phase timings, and its dark time is measured from the old slot's SIGTERM to
the new slot's `/ready`.
