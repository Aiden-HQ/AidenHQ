# Updater, release image, module services and upgrade problems

The release image, the updater, how module services are placed, and what the kernel watches after an upgrade. Paths are relative to `core/` unless they start with `core/`, `docs/` or `scripts/`. The index is `core/AGENTS.md`.

## Release image and kernel lifecycle

- The release image and the kernel's lifecycle (phase 7): `Dockerfile` (build context: the repository root; `bun run build:image`) holds the
  kernel, the module host, the Board web and the launcher entry behind `ENTRYPOINT aidenhq` (`bin/aidenhq.ts`: `kernel`, `migrate`,
  `schema --packaged`, `prepared`, `open --release <r>`, `ready`, `sandbox-args`, `launcher`). `src/lifecycle/` is the reopen gate (a kernel
  starts held and opens only when `core_meta.reopened` has a row for its release), the SIGTERM drain and the update review.
  The updater takes the releases the distro's stable channel lists (or one the owner names) and trusts the distro's main (`src/updater/manifest.ts`, `docs/design/core-releases.md`).
  `release-pins.json` pins the upstream and official-module images a release names (`release-core.yml` adds the aidenhq image and the
  ones it builds: the adapters, the gate, the computer, monitoring's Prometheus and Grafana, the server manager's SSH service, Primer's server and the CI runner). `src/updater/` also renders the
  compose file (`compose.ts`) and runs the host (`host.ts`: dump, restore, pull, up, prune; `run.ts` `Host` is what every adapter does, and
  `ServerSteps` what only a server's does: its own binary, packages, route check and the prune; the kernel's AppArmor and seccomp profiles are
  in `src/updater/profiles/`). `bun run test:image` builds the image and proves the worker boundary (Linux, AppArmor; CI job `core-image`).
  The updater also writes monitoring's host metrics (`src/updater/host-metrics.ts`): `units.prom` and
  `containers.prom` into the monitoring textfile volume every 30 s while the monitoring module is on, the series `modules/monitoring/prometheus/rules.yml` and the Containers dashboard join on
  (`test/updater/host-metrics.test.ts` reads the rules and the dashboard for what must be written).

## Upgrade and deploy reporting, diagnosis, AppArmor

- A release the updater reports running, settled and healthy reaches the kernel's update loop poll as the `deploy.settled` event (`{ release, product, previous, at, repo }`; source id `deploy.settled:<release>`, so a repeat is a no-op; `PRODUCT_REPO` names the repository). The github module subscribes to it: `github_wait` with `until: "deployed"` (`modules/github/src/waits.ts`) answers at arming whether the live product already carries a commit or a merged PR, and otherwise a settled deploy wakes the wait once so the agent asks again. A subscriber has no credentialed read, which is why the carry check runs at arming.
- Diagnosis on a host: every compose service logs to journald, so a recreated kernel's log stays (`journalctl CONTAINER_NAME=aidenhq-kernel-1`; `docker logs` reads the current container). The updater sets Postgres's memory from the host's RAM (`postgresArgs` in `src/updater/compose.ts`, pgtune's mixed profile), its WAL and checkpoint limits from the size of the data disk (never free space), turns JIT off, compresses WAL with lz4, times I/O and preloads `pg_stat_statements`. The pre-upgrade dump is zstd level 1 and verified by one full `pg_restore` decode. Model outputs go 30 days after their work item ends (the rest of its record at 62); the engine's cleanup logs when finished runs outlive their TTL by hours (rank slow queries with `select query, calls, mean_exec_time from pg_stat_statements order by total_exec_time desc`). `core.wake_overhead` gives each attempt's wake (`input_at`: the newest input it answers, `core.attempts.woke_at`), start and first model call; filter it by `input_at`. A fired wake's `wake.fired` event carries its `due` time. Only `src/engine` names the engine's `absurd.*` schema (lint `aidenhq/no-engine-sql`, ADR 0025).
- A stop (an update's quiesce, `stop`, the secrets tidy) reloads the kernel's AppArmor profile into the running kernel first, then stops the kernel alone so it drains its in-flight steps (`DRAIN_MS`) while the launcher and gate still run, then everything else. The profile must let runc signal the container (`signal (receive) peer=runc`): without it Docker's SIGTERM is denied and the kernel is SIGKILLed 22 s later (seen 2026-12-10, core-2026.12.10.22). Caddy's `grace_period` is 2 s: its default waits forever for the board's event streams, and Docker killed it after 10 s (the Caddy of the release before this setting still takes the 10 s once). The kernel closes its HTTP listener when the drain starts, so the board is down for the whole drain.

## Upgrade problems

- Upgrade problems (`src/lifecycle/problems.ts`): for a day after a release opens, the update loop runs the kernel's own check every
  10 minutes, beside the loop and never failing it. Each problem its tables show (an enabled official module refused at load, a connection
  connected under the release before and not after, half an hour in and on two passes in a row so a one-pass blip is not filed
  (`core.upgrade_baseline`, kept by every pass; on the first release with the check, the last status events), a schedule that should
  run two hours past its slot, five or more failed or refused runs of one kind in one module (a refusal for changed authority, a
  run stopped by its task's spend cap, or one whose last model call failed at the provider or on the network is not one; the
  line counts the rest by cause)) is one
  `upgrade.problem` event, kept once per fingerprint (`product-bug:upgrade-<kind>-<subject>`) per release in
  `core.upgrade_problems`. Its words are built from a closed vocabulary: official modules, connections, settings and routines
  by name, and an official module's load error with quoted text taken out. An enabled
  official module refused at load is filed; a local or third-party one (or one using an official name) is the install's own
  code, so the owner is told (one info notice naming it and its Modules page, where its loader text stays), never filed. A
  local or third-party agent or routine is counted, never named. The github module files it on the repository the release came from
  (`github_product_issue` with `upstream`, whatever `github_product_repo` names) as its `calls.as` identity (`src/upgrade.ts`: dedupe by fingerprint, so a known issue gets a
  comment, or one linked successor when a completed closure cannot be reopened). A retryable `spend_limit` or `plan_unavailable` refusal (including a pre-code spend-limit refusal that named the cap in its text) or `unknown` delivery
  clears the pass claim: the first retry is due on the next minute tick, and repeated failures back off to an hour in
  `mod_github.upgrade_problems`. A migration clears claims a pre-code spend-limit refusal left set, unless a later delivery
  already filed the fingerprint; it fails rather than skipping when the migrating role cannot update the module table, since
  the same `DATABASE_URL` owner login provisions the module schema (`create schema ... authorization` needs superuser), so a
  denied update is a misconfigured install and must not be recorded as applied. A problem whose latest outcome is
  terminal or absent after 5 minutes is confirmed with GitHub before the owner is offered anything: the check reads the
  product repo's issues (`github_product_issue_status` with `upstream`, so the repository the release came from as
  `live_deploy` records it, never `github_product_repo`) for every fingerprint it would link. An issue already carrying the
  fingerprint (open or closed) suppresses the link, marks the problem reported upstream, and logs the original filing
  failure with that issue's number and state; a confirmed absence reaches the owner once, as an info notice holding a
  prefilled new-issue link and the actual cause from that outcome or the missing GitHub/module/repository precondition.
  When that cause is a documented precondition (no product repo, the GitHub module off, or the GitHub connection not
  connected: missing, with a problem or disabled) the lookup is skipped and the link stands. An unconfirmed lookup (refused, failed, timed
  out, no settled release, or only part of a batch resolved) never counts as absent: no link is offered, an error is
  logged on the upgrade check component, and the problem is left for a later pass. A held notice's rebuild at the digest
  runs the same check under its 10-second probe deadline, dropping an existing issue and offering no link for an
  unconfirmed one (dropping the notice when nothing else stands). Retry-pending problems stay out of that fallback and
  out of a held notice's rebuild while the GitHub module can still retry them within its seven-day window. A connection connected before and
  `needs_connect` after is also the owner's alone to fix: they are paged once per sign-in (a borrower is told as its lender), an
  alert on the `connection:<name>` subject an agent's `access` page uses, unless a page on it is already queued or delivered.

## Module services

- A module's `services:` are placed by the updater: the host-apply body carries official modules in `foreign_enabled` (with the
  values of the settings their services read, `foreign_settings`: their own, `when` keys, and the owner's name and email) and
  local and third-party ones as `module_services` (`ModuleServiceSpec` and `placement` in `src/kinds`, derived by
  `moduleServices` in `src/modhost/services.ts`); a worker reaches only its own module's service through `services.call` (a request may carry `body_secret`: the kernel builds the body from the module's own secret declared `service: <name>` for that very service, as `{ <key>: <field> }`, so the worker never reads it: the Servers page's SSH keys), and an
  MCP connection may name one of its own module's services at the kernel's address for it (`ownServiceUrl`: the one plain-http,
  private address allowed). The updater places the `module_services` specs (`placeModuleServices` in `src/updater/module-services.ts`, called by
  `renderCompose`): `PUT /config` takes the kernel's closed `ModuleServiceSpec`s whole (checked again, repeats refused) and keeps them in
  `config.json`, so every render carries them; the container is `serviceName` on its own network `aidenhq-mod-<module>`, runtime `runsc` when
  docker has it (required for a third-party service, otherwise told to the owner as an updater alert with the fix, the rest of the push
  applying), else `runc` for a local one; read-only root, no capability, socket, vault or secret, the owner's limits, its one folder
  `<data>/modules/<module>/<service>` at `/data` when `volume`, outbound open (the plan's placement: its own network "with outbound internet allowed"; no egress rule, so private ranges are reachable too, a trade-off the
  owner has not ruled on). A runsc service resolves public names only (docker's resolver fails under gVisor), so it reaches no sibling service by name; a runc one
  does, at the derived `serviceName`. The kernel is
  never attached to a placed network in compose (that would recreate it mid-push): `joinModuleNetworks` (`src/updater/host.ts`) runs
  `docker network connect --gw-priority -1` (a plain join moves the kernel's default route onto the module's bridge) after every `up` and on each health tick. An official module's services are the release's `foreign.<module>.services` in `release-pins.json`
  (`src/updater/module-services.ts`: images, vault files, read-only host mounts, loopback ports and volume owners); `test/updater/module-services.test.ts` keeps them in step with the manifests.
- **Services run when used** (module API 3.32): a service declaring `on_demand: {connection}` or `{setting}`, and an adapter whose
  transport says `on_demand: true` (WhatsApp, the Telegram account, Server manager's SSH service), runs only while in use: the setting
  lists something, or the connection is connected, was ever connected (a lapsed link keeps its service) or had Connect pressed within
  the hour. The kernel names what is not in use (`foreign_env.<module>["@idle"]`; a local or third-party service is left out of
  `module_services`), so a config with no such list runs everything: an upgrade renders the previous kernel's push and stops
  nothing. Its image is still pulled and its vault keys made while the module is on. Connect stamps `setup_started_at` and answers
  `starting`; the Board follows with the pairing step, and a failed apply records `setup_problem` and offers Try again. Disconnect,
  Cancel before a first link and an emptied setting stop the service; its volume stays.
- A release service with `isolated: {bridge, subnet}` in `release-pins.json` (the browser) runs only under gVisor, on a named bridge of
  its own with a fixed address. `core/launcher/computer-net.sh` puts its nft rule in place (`PEER`): the Internet is open; the host, LAN,
  tailnet, metadata and every bridge member are not, and only a connection to the service itself is let in. Fixed addresses take the
  lower half of the subnet, so Docker never hands one to the kernel joining first after a boot. Docker never starts it (`restart: "no"`):
  `superviseIsolated` loads the rule, then starts it, after every apply and on each health tick, and `beforeRestart` refuses a restart
  without the rule. Without runsc or the rule it stays off and the owner is told why. It keeps `cap_drop: ALL` and `no-new-privileges`
  and runs with `seccomp=unconfined`: gVisor releases since 20261130 apply Docker's profile inside the sandbox, which refuses the
  namespaces Chromium's own sandbox needs. Its image is pulled only while the module is on. On Kubernetes it needs
  `placement.runtimeClass` and the chart's `aidenhq-isolated` network policy.
- A service with `credential: true` (official modules) gets a bearer the updater makes per install, mounted at
  `/run/secrets/credential`; `services.call` sends it and `serviceCredential(module, service)` (`src/modhost/services.ts`) reads it for
  kernel code. Module code never sees it.
