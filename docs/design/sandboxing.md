# Sandboxing agents

What contains an agent's code and secrets, as built. Paperclip runs nothing: the kernel runs every agent job in a gVisor
agent computer (a box). What stops an injected prompt from misusing a granted tool is not a sandbox but grants checked in
code (`kernel/src/proxy.ts`), tiered approvals ([approvals.md](approvals.md)) and per-tool limits. The sandbox protects
against code the agent runs reaching the host, and against secrets sitting next to the agent. Egress from boxes to the
public Internet is open by owner policy, so no tier alone stops exfiltration through tools or web search.

## Tiers

| Tier | What runs there | Box |
|---|---|---|
| Crew job (profile `crew`) | every agent's job that isn't an Engineer: chief of staff, triage, designers, reviewers | the computer image |
| Engineer job (profile `engineer`) | an Engineer turn: the task's repositories cloned by its box (`aidenhq clone`), tests, installs | the computer image |
| Check job (profile `check`) | a repo's checks, the reviewer eval, a module's contract kit, the CI code review | the computer image, credential-free |
| Apps | agent-built services, deployed through apps-mcp | Docker containers under apps-mcp's policy, not boxes |
| Module services | a module's containers (`services:`) | compose, `isolation:` below |
| Build box | one image build of an instance-repo or marketplace module service (`/build`) | `moby/buildkit` rootless, by digest |

Every box runs one image (`services/computer/image`: Chrome and `agent-browser`, the app starter and design system, the
toolchains and code review tools, opencode, tmux and ttyd), tagged by content hash (`scripts/computers.ts`). Its Dockerfile
orders layers stable to volatile, so a change to a recipe, the starter or a wrapper ships as a few small layers. A crew agent
with `computer: true` gets the handbook section about its computer. No repo code runs on the host: a repo's checks are check jobs.

## A box

`services/computer/launcher.ts` (systemd user unit `aidenhq-computers`, on the host) creates each box with
`docker run --runtime=runsc` (gVisor) on the `aidenhq-computers` network, with `--memory`/`--memory-swap` the limit,
`--cpus`, `--shm-size` 1g and `--pids-limit` 1024 (`dockerRunArgs` in `services/computer/lib.ts`).

- **Credentials.** A box's only credential is its job token (`ahqj_`), minted by the kernel (`kernel/src/boxes.ts`),
  authority frozen at admission, revocable; with it an agent job's box (not a check's) asks for a one-hour, repo-narrowed GitHub
  App token per `git` or `gh` call (`docs/design/github-identity.md`). The box's env file is built from an allowlist (`JOB_ENV_NAMES`). The model key
  and every connection's key stay outside: the box reaches the model and connections only through the launcher's
  gateway (`10.231.2.1:8200`), which passes calls to the kernel's model gateway and proxy with the token; the kernel
  checks grants. The OpenRouter key never reaches a box.
- **Network.** `ops/vm/computer-net.sh` isolates the network: no traffic between boxes (`enable_icc=false`), and an
  nft table that drops anything addressed to the host (its LAN, tailnet and bridge addresses) except the launcher's
  gateway port. Boxes keep the public Internet.
- **Mounts.** The task workspace, an out folder, the per-task Codex home, read-only guard hooks, the engine module
  (read-only) and the npm cache every job box shares (`npm_config_cache`: npm's content-addressed store, each package
  checked against its integrity hash on read; a job's own `node_modules`, build output and Bun cache stay in its task folder). The
  shared cache is writable by every job box, so one task's box could plant metadata another task's lockfile-less
  `npm install` reads: the same trust as the agents themselves (own agents are trusted; the box is the boundary). `repo-checkout` is mounted only for a job whose roles include `kernel.repo-checkout`. A check box gets only its snapshot (no
  `.git`, no credentials; read-only when the recipe says so) and its out folder.
- **Tools and installs.** Each image names its shell tools in an `aidenhq.tools` label (its build fails if one is missing);
  the launcher returns it with the box and the kernel leads every job prompt with it (not a check job's). A job installs what
  else it needs under its HOME, no root: npm, pnpm, bun, uv/pip and Go, their bin folders on PATH. npm, pnpm and bun take
  only versions published 7+ days ago through defaults the box copies into HOME (`image/home`), uv and pip through
  `/etc/uv/uv.toml` and `/etc/pip.conf`; Go modules have no age gate (the checksum database verifies them).
- **Codex inside.** The box is the boundary, so Codex's own sandbox is off (`danger-full-access`, approval `never`;
  [codex-openrouter-engine.md](codex-openrouter-engine.md)). A job whose agent sets `web_search: disabled` gets no web search.
- **Lifecycle.** The kernel owns the box: it asks the launcher (`POST /job`, bearer `launcher_kernel_key`), renews the
  lease every 5 minutes (the launcher's lease is 15), and releases it when the job ends; a kernel restart re-adopts from
  the job rows. A box with a lapsed lease is destroyed. One box per task, leased to one job at a time (the lease is the job
  id and a generation, kept in the launcher's `jobs.json` and the job row, so a late renew or release of an earlier job
  never touches the next one's). A released box is parked for the task's next job: its token is revoked, it is restarted
  (nothing the job started runs on; files and mounts stay) and its env file and out folder are cleared. The task's next job
  leases it only when its exact `docker run` line (the image by ID) and every mount's source (device, inode, birth) are the
  same (`compatKey`), else it goes and a new box starts. Parking also clears what the job's user left in `/tmp` and
  `/var/tmp`. A job that never ran, or asked for its workspace to
  go (`aidenhq cleanup`), destroys its box. A parked box goes after 30 minutes idle (`WARM_MS`). Check jobs use
  `POST /check`, one box per run, always destroyed.
- **Pool.** `settings.computers_max` (1 to 64; unset, the smaller of the host's RAM in GB divided by 1.5 and one computer per usable vCPU, within 4 to 64, worked out at compile
  time: boxes mostly wait on model calls and use 0.3 to 0.45 GB each) is how many agent jobs run at once, and
  a fixed 32 computers how many check jobs (code review, CI checks) do: a check's box mostly
  waits on remote model calls (about 250 MB, no CPU). Compile writes both to `config/computers.json` (`max`, `checks`); the
  launcher's pool is their sum and the kernel admits each kind against its own (`kernel/src/pool.ts`), so neither kind takes
  a box from the other. New work of a kind at its number waits, queued and never failed, until something of its own kind
  ends. A check waiting for a box reads `waiting: true` on `GET /v1/checks/:id`, and code review shows its run as `waiting`,
  not `running`. Past the launcher's pool the least recently used idle box is evicted; none idle, a job waits for the next
  tick. Limits per box are 6g memory (`AIDENHQ_COMPUTERS_MEMORY`; gVisor counts in-box tmpfs and `/dev/shm` against it) and
  2 CPUs (`AIDENHQ_COMPUTERS_CPUS`), ceilings rather than reservations. Size the pool to the host's memory with no swap, and
  `computers_max` at least the sum of box agents' `max_parallel`.
- **Why a run died.** When a job ends non-zero, the kernel inspects its box once (`docker inspect` of `HostConfig.Memory` and
  `.State`) and its failure message names the cause instead of the `docker exec` `WaitPID … EOF`: an OOM kill, the container's
  own `State.Error`, or a 128/137 kill (also when the box can't be inspected, and when a warm box still running carries a stale
  OOM flag). The container's `HostConfig.Memory` is named as its configured limit only: a tighter cgroup above it can be what
  killed the run. A memory kill also quotes the run's last two steps and the in-box sampler's top processes at the kill. A box
  that reports nothing useful leaves the run's log's first error as the quote, and a stop (exit 143) is still not a failure.
  A machinery kill is not the agent's failure either: the kernel records the kill on the ended row (`why.machinery`: a sandbox
  SIGKILL, exit 137, or the box's `OOMKilled`), keeps the failed state and exit for a run the kill cut before its own `task_finish`,
  and ends a run that had already finished itself `done` with the kill said after its reply. Every "did the agent fail" read (the
  Steward's last-three check, the board's failing agents, both scorecards) leaves a kill out, and dispatch already retries it.


## Build box

An instance repo's module services are built in a box, never by the host's Docker daemon (official modules still build on
the host: their code is the pinned product's). The kernel's `kernel/src/local-images.ts` (run by the apply's validation)
stages the context from `git archive` of the instance commit into `<work_dir>/builds/<id>/ctx` and asks the launcher for
`POST /build` (bearer `launcher_kernel_key`). The launcher runs `buildctl-daemonless.sh` from a digest-pinned rootless
BuildKit image (`BUILDER_IMAGE` in `services/computer/builder.ts`) as the container's command: runsc, the computers network
(public Internet only, `ops/vm/computer-net.sh`), the box limits, uid 1000, `--cap-drop ALL` plus `SETUID` and `SETGID`
(rootless BuildKit's `newuidmap`; `no-new-privileges` would break it, so it is off), and three mounts: the public
resolvers (Docker's embedded DNS does not work under runsc), the context read-only and an out folder. No socket, job
token, login, secret or host credential. BuildKit writes a Docker archive named `aidenhq-local/<service>:<input>` and its
metadata. The kernel waits on the box, destroys it (`/job/release`), reads the archive's own headers (one image, named
exactly that tag; anything else refuses it), loads it and checks the loaded digest against BuildKit's report. A `RUN`
that upgrades libc6 kills the box (gVisor): such a build fails with a hint to start from a base image that already has it.

A marketplace module's services build in the same box, staged from its pinned commit in the sources cache, and only from
the source its owner saved (`modules: - { inputs }`: each build folder's content hash; compile refuses any other). Any
build of that source may run, so a new builder or a new host rebuilds it with no owner tap ([sharing.md](sharing.md)).

## Module isolation

A module or agent declares `isolation: trusted` (default), `code-exec` or `untrusted` (`scripts/modules.ts`). An
untrusted module may not declare connections, and its only services are ones built in a build box from the source its
owner saved; its agents may have no roles and no write tools on any
connection (compile fails otherwise); an agent can't opt out of its module's `untrusted`. `scripts/compiler/authority.ts`
ranks `untrusted` < `code-exec` < `trusted` when judging authority changes. `engineering` is `code-exec`.

## Apps

`modules/apps-platform/apps-mcp/src/policy.ts` runs on the resolved compose and refuses host-level options (privileged,
host network, docker and tailscaled sockets, devices, extra capabilities and the like), injects `no-new-privileges` and
`cap_drop: ALL`, and rewrites networks and ports. An app joins only the shared networks its registry entry names with
`connects`, and gets secrets as files. See [access.md](access.md) and [app-identity.md](app-identity.md).

On the new core, `core/src/apps/app-compose.ts` reads the compose file at the deployed commit with the same refusals per
service (an allowlist of keys, so privileged, host namespaces, devices and sockets are refused; host binds, a second published
port, `edge-` service names and the platform's or an app's own image names too), and the launcher runs every service as its
own container on the app's network with `--cap-drop ALL`, `no-new-privileges`, the app's limits and secrets as files
(`core/AGENTS.md`, compose apps).

## Verification

`scripts/verify-security.sh` on the host after exposure changes checks module containers, published ports and shared apps.
