# Sandboxing agents

What contains an agent's code and secrets, as built. The kernel runs every agent attempt that needs a shell in an agent
computer (a box): a container under gVisor, started by the launcher (`core/launcher/`). What stops an injected prompt from
misusing a granted tool is not a sandbox but grants checked in code, the write record and tiered review
([ADR 0013](../adr/0013-policy-and-write-record.md)) and per-tool limits. The sandbox protects against code the agent runs
reaching the host, and against secrets sitting next to the agent. Egress from boxes to the public Internet is open by owner
policy, so no tier alone stops exfiltration through tools or web search.

## Kinds of box

The launcher's `LaunchSpec` (`core/launcher/protocol.ts`) names each kind:

| Kind | What runs there |
|---|---|
| `session` | an agent's run: the task's repositories as bundles, tests, installs, the harness (Codex, or Claude Code on the Claude plan; [ADR 0024](../adr/0024-codex-runtime.md)) |
| `check` | a repo's checks, the reviewer eval, a module's contract kit, the CI code review; credential-free |
| `job` | one small program, run as `nobody`, read-only root, no capabilities |
| `app` | an agent-built app's services, on the app's own network |
| `claude` | the standing box that holds the owner's Claude plan login |

Every session and check box runs the one computer image (`core/image/`: Chrome and `agent-browser`, toolchains, code review
tools). No repo code runs on the host: a repo's checks are check boxes.

## A box

The launcher creates each box with `docker run --runtime=runsc` (gVisor, `runc` only where the host has none and the module is
trusted) with `--memory`/`--memory-swap`, `--cpus` and `--pids-limit` set, `--shm-size` 1g where a browser needs it, and
`--init` (`core/launcher/docker.ts`, `core/launcher/kinds.ts`).

- **Credentials.** A session box's only credential is its sandbox token, bound to the sandbox id and generation
  ([R:core.box-no-credentials], [R:core.box-token]). It arrives in a 0600 env file the launcher deletes once the runtime has
  read it. The model key and every connection's key stay in the kernel: the box reaches the model gateway and the tools only
  through the launcher's box listener, with the token, and the kernel checks grants. Repos arrive as kernel-made git bundles
  and pushes go through `code.publish`. Two exceptions, both narrow: a run on the Claude plan gets the plan's login folder
  mounted read-write at `/claude-login` (`PLAN_LOGIN`, `core/launcher/protocol.ts`), which its shell can read; and a trusted
  run's `gh` asks the kernel for a one-hour GitHub read token narrowed to one repo (`core/image/bin/gh`). The owner's own
  tokens never enter a box.
- **Network.** `core/launcher/computer-net.sh` makes the computers network: no traffic between boxes (`enable_icc=false`), and
  an nft table that drops anything addressed to the host (its LAN, tailnet and bridge addresses) except the launcher's one
  listener port. Boxes keep the public Internet. The launcher reaches the kernel's box routes over a direct loopback port
  (`127.0.0.1:3122`, published from the kernel's listener), not through the board's Caddy proxy, so a stopped or restarting
  Caddy does not stall agent runs or the fleet's `restart_service` calls. When the kernel dies mid-request, the launcher sends a
  read again and answers a write with a 503, so the box's own retry decides.
- **Mounts.** A session gets its task workspace volume, an out folder per generation, a read-only in folder and, when it
  runs on the owner's Claude plan, the plan login folder. A check gets its snapshot at `/workspace` (read-only when the recipe
  says so) and its out folder, plus the shared check cache (`aidenhq-check-cache`) at `/aidenhq-cache` only when its manifest
  declares `cache: true`. Sessions share one package-cache volume (`aidenhq-pkg-cache`) at `/aidenhq-cache`, except one marked
  `ownCache` (the owner's login, or untrusted code), which neither reads nor writes it.
- **Installs.** A box installs what it needs under its HOME, no root. npm, pnpm and bun take only versions published 7 or more
  days ago, through defaults the image copies into HOME (`core/image/home`); uv and pip through `core/image/uv.toml` and
  `core/image/pip.conf`.
- **Harness inside.** The box is the boundary, so Codex's own sandbox is off (`danger-full-access`, approval `never`:
  `core/image/runner/harness-codex.ts`). Each Codex run gets a catalog cut to the models its session may call
  (`spec.models`), so `spawn_agent` offers no override the gateway would refuse, and only the run's own thread's
  app-server notifications drive its turn (a subagent thread's completion, error or message never ends the parent).
- **Toolless.** The run of a task that can only read ([work](work.md)) starts its harness with no tools of its own
  (`toolless` in the spec), since a shell reaches the public Internet: Codex with its command, file, image and subagent tools
  off and a catalog in which no model has a shell or a patch tool, Claude Code with `--tools ""`. The model then has only the
  run's MCP tools, and the gateway refuses a request that lists any other.
- **Limits.** A session gets 8 GB, 4 CPUs and 4096 pids; a check 6 GB, 2 CPUs and 1024 pids. They are ceilings, not
  reservations.
- **Lifecycle.** `core.sandboxes` is the one record of a box and the launcher keeps no state ([ADR 0022](../adr/0022-sandbox-launcher-and-coding-tool.md)):
  one reconciler drives the launcher toward the row, a relaunch commits `gen + 1` before it spawns, and a box is found by its
  id and generation. A kernel restart or deploy loses no session. The launcher sweeps (a check or job past its limit killed,
  an app network's members rejoined) on the starts and ends of boxes and network members, at the next box's deadline and at least every
  60 s; the kernel reads its containers only while a sandbox row is live, and for CI runners while some are asked for or left
  (then once a minute).
- **Recorded calls.** Every MCP call a session box makes is recorded with what the box was answered (`core.tool_calls`: the
  tool, its arguments, the answer's text and digest), in the transaction that counts the call on the box's run state and
  journals its answer. A box answered anything the record lacks (a refusal for a lost task, a result withheld after the call
  ran, a retry answered anew, a row the database refused) is marked `unrecorded`, so a record is whole only when its rows match
  the run's count and it carries no mark. The recorded-task eval (`core/evals`) replays from these rows. They go with the run's
  model outputs, 30 days after its work item ends.

## Build box

A service image is built in a `build` box, never by the host's Docker daemon. The launcher runs `buildctl-daemonless.sh` from
a digest-pinned rootless BuildKit image as the container's command, on the computers network, with `--cap-drop ALL` plus
`SETUID` and `SETGID` (rootless BuildKit's `newuidmap`), and three mounts: the public resolvers, the context read-only and an
out folder. No socket, token, login, secret or host credential.

An app's image built from source is not a module build: the launcher builds the app folder on the host daemon's BuildKit
(`core/launcher/appbuild.ts`: fixed flags, no entitlement, secret, ssh or build arg), so that Dockerfile runs under the host
daemon's default build network, not in a gVisor box. Only trusted repos reach it (an app's `own_repo`/`repo`).

## Modules and apps

A module's code runs in a worker that is a child of the kernel, inside a `bwrap` sandbox: no network, a cleared environment,
read-only bundles, no vault. Workers hold no credentials and reach the database, events, HTTP, secrets and connections only
through host calls checked against a capability token ([ADR 0014](../adr/0014-module-host-and-sandbox.md)). A module that
declares sources runs in its own `src:<module>` worker, apart from the shared `official` worker, so a source call that blocks
its event loop restarts only that module's worker. A module service
or third-party code that needs a container runs under gVisor, and stays off where the host has none. A third-party module
otherwise holds an official module's powers as the owner grants them at install; what keeps it apart is isolation (its own
worker, a sandboxed build, kernel-made credentialed calls, digest-pinned app images, a check cache volume of its own,
`aidenhq-check-cache-<module>`) and owner identity (it never attests or speaks to the owner as a kernel notice).

An app's compose file is read at the deployed commit by `core/src/apps/app-compose.ts`, which refuses privileged, host
namespaces, devices and sockets, host binds, a second published port, `edge-` service names and the platform's or an app's own
image names. The launcher runs every service as its own container on the app's network with `--cap-drop ALL`,
`no-new-privileges`, the app's limits and its secrets as files ([access.md](access.md), [app-identity.md](app-identity.md)).
