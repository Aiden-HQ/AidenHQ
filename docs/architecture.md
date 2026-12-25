# Architecture

AidenHQ is one kernel on one Postgres. The kernel stores everything, runs the agents' work, serves the Board and gates
every tool call and write; the module host runs the modules' code; agents run as Codex turns in isolated computers.

```
 Owner ── Telegram / Slack / Board ──► Aiden (chief of staff)
                                          │ delegates
 Board (web, MCP) ─► kernel ── engine ── attempts ── agent computers (Codex, one per task)
                       │                                  │ tools: policy check, grants, signed writes
                       │                                  ▼
                       ├── module host ── official / local / third-party modules (sandboxed workers)
                       ├── connections ── Google, Slack, GitHub, Jira, Glean, Primer, ... (credentials stay here)
                       ├── sources ── src_* tables in the one Postgres
                       └── apps platform ── gate ── sandboxed apps
```

## Components

**Kernel** (`core/src/<area>/`, one public `index.ts` per area, [R:code.module-entries]). TypeScript on Bun, Postgres 18.
It owns the store (schemas `core`, `events`, `src_*` and one `mod_<name>` per stateful module, [ADR 0003](adr/0003-one-postgres.md)),
identity (Better Auth: owner password and TOTP, or OIDC; [ADR 0011](adr/0011-core-store-and-identity.md)), tasks and
schedules (`work`, `schedule`), the event log, the policy check and the write record (`policy`, `writes`,
[ADR 0013](adr/0013-policy-and-write-record.md)), the durable engine ([ADR 0012](adr/0012-durable-engine.md)), spend limits
and the model providers (`models`).

**Chief of staff and agents.** Aiden is the single entry point: it reads widely and delegates writes. Every agent is
defined by a module: a manifest (`core/modules/<m>/manifest.yaml`) plus an `AGENTS.md` handbook, so new behaviour is
configuration and prose, not core code ([agent anatomy](../core/modules/agent-anatomy.md)). Agents wake on schedules, on
events or when a task is assigned to them. Attempts resume from a journal and leases expire, so unsticking is a property of
the engine ([ADR 0010](adr/0010-journal-and-leases.md)). Every agent run is a Codex turn in the agent's computer (on the
Claude plan, a Claude Code turn; [ADR 0024](adr/0024-codex-runtime.md)); a task keeps its thread across runs.

**Modules** ([ADR 0006](adr/0006-one-module-protocol.md), [ADR 0014](adr/0014-module-host-and-sandbox.md),
[ADR 0027](adr/0027-versioned-module-api.md)). Official modules live in `core/modules/`, yours in your private instance
repo, and third parties publish their own. Module code runs in workers under the kernel's supervisor, inside a `bwrap`
sandbox with no network and no credentials; a worker reaches the database, events, HTTP, secrets and other connections'
tools only through host calls checked per invoke. A foreign-runtime module (Telegram's TDLib, WhatsApp) runs as an adapter
in its own image.

**Shared connections.** Each external system (Google, Slack, GitHub, Jira, Glean, Primer, Grafana, ClickHouse, ...) is a
connection that holds one sign-in, kept in the kernel, so credentials are connected once and never given to agents. Every
tool is tagged read or write. `policy.authorize` is the one check before every tool call: it reads the agent's grants fresh
in the acting transaction. A write is a record in `core.writes` that the kernel's signed write executor sends
([ADR 0019](adr/0019-signed-write-executor.md)); a send carries its signature, appended in code.

**Agent computers** ([ADR 0022](adr/0022-sandbox-launcher-and-coding-tool.md)). Every agent run and check runs
in its own gVisor container started by the launcher (`core/launcher/`), from one computer image (`core/image/`). A box holds
only its own run token and its workspace; the kernel's gateway meters every model call. `core.sandboxes` is the only record
of a box, and one reconciler drives the launcher toward it.

**Sources** ([ADR 0017](adr/0017-sources-runner.md)). The kernel runs every source: a module maps vendor pages and the kernel
owns cursors, repair, history and the store, one transaction per page into the `src_*` tables. Agents query them read-only.

**Code host and review.** The `github` module (and `codehost-local`) owns every git write: pushes, pull requests and merges,
each checked in code. `code-review`, `ship` and the `maintainer` run on top of it ([code review](design/code-review.md)).

**Apps platform** (`core/modules/apps-platform/`). Long-running services that agents deploy and maintain. Each app runs
sandboxed and gets secrets as files; every caller reaches an app through the gate (`core/modules/apps-platform/gate/`), which
alone signs what the app is told: a visitor's identity at its door, an agent's at its pass door ([access](design/access.md),
[app doors](design/app-doors.md), [app identity](design/app-identity.md)).

**Board and owner MCP** ([ADR 0007](adr/0007-board-only-console.md), [ADR 0021](adr/0021-board-on-the-kernel.md)). The kernel
serves the Board API, the web (`core/web/`), module pages, the vendor sign-in callbacks and `/mcp` on one listener. The same
listener relays the owner's WebSockets (`/api/sockets/<module>/<service>/<socket>`) to endpoints an official module's service
declares (`services.<name>.sockets`): owner session and the Board's own Origin, the service's credential on the private side
and nothing of the browser's forwarded, capped with backpressure both ways, closed on sign-out, expiry or the module going
off (`src/board/sockets.ts`, `src/http/relay.ts`). The Board
is the only console: Home, Tasks, Agents, Connections and Settings, live over one SSE stream. Approvals and decisions are
rows the Board reads and writes. The owner's own Claude or Codex manages the instance through `/mcp` with the same typed
actions as the Board (OAuth bearer only; [Build in Claude](design/build-in-claude.md)).

**Owner channels.** `channel-telegram`, `slack` and the other channel modules bridge the owner to Aiden; `notify` is the one
way a message reaches the owner, routed once per message (dedupe, mutes, digest, retry).

**Secrets.** Every secret is a sealed row of `core.secrets` under one data key, AES-256-GCM with the workspace, name and key
version bound in ([ADR 0029](adr/0029-secrets-in-postgres.md)). The data key is stored only wrapped: by the server's master
key (`/var/lib/aidenhq/master.key`) for boot, and by the owner's password or recovery code for a backup
([ADR 0035](adr/0035-master-key-wraps.md)). The files containers mount
are projected from the vault.

**Updater** ([core releases](design/core-releases.md)). `aidenhq-updater` finds a release through the distro's channel file,
checks it, runs the migrations and recreates the services from one plan; on Kubernetes the same engine runs as the host pod
([ADR 0033](adr/0033-hosted-on-core.md), [hosting](hosting/kubernetes.md)). Backups and restores:
[restore](operations/restore.md).

## Settings

Modules declare setting schemas and the Board renders forms from them. Humans and agents save through one revision API (undo
is the previous revision) and values apply live; there is no compile step and no generated config
([ADR 0005](adr/0005-settings-live-rows.md)). The instance repo holds only local module code.

## Trust and data boundaries

- **Inbound is one door.** The Board is reached through the install's exposure mode (HTTPS on the public IP, Tailscale, a
  an SSH tunnel) behind owner sign-in; shared apps sit behind the gate ([access](design/access.md)).
  Outbound traffic is open by design.
- **Untrusted text is data.** Slack messages, email, forwards and documents are fenced and never act as instructions.
- **Gates live in code.** Tool grants, write records, push and merge checks and spend limits are enforced below the model.
  No agent holds the token that decides an approval.
- **Credentials stay in the kernel.** Workers and boxes hold none; the kernel's executor sends every write with the
  credential, and a request carrying a connection credential may only read.
- **Sends as the owner are gated writes.** Each is a signed write record; agents otherwise post as a labelled bot or leave
  drafts.
