# Core on Kubernetes (hosted AidenHQ after the core cutover)

Status: design, 2026-12-09, waiting on one owner decision (the box shape, below). Replaces the legacy kernel+Paperclip chart
(`deploy/helm/aidenhq`, `kernel/src/kube/`, `docs/design/hosted.md`), which Polygon's platform team deploys on GKE (issues
#3591, #3597). Core has no Kubernetes path, so hosting core is a lost legacy function; this design brings it back.

## How core runs on a host today

| Piece | On a host | What it needs from the host |
| --- | --- | --- |
| Postgres 18 (pgvector image) | compose service `postgres`, `${data}/postgres` | a disk |
| Kernel (`aidenhq kernel`) | compose service `kernel` | bubblewrap for module workers: AppArmor `aidenhq-kernel`, a seccomp file, `systempaths=unconfined` (`src/modhost/sandbox.ts`) |
| Migrate, open | `aidenhq migrate` and `aidenhq open --release` run by the updater around `up` | the database |
| Gate | compose service `gate` (visitor door 3130, app door 3131) | vault files `gate/secret`, `identity/gate.pem` |
| Caddy, cloudflared, front | exposure | ports, TLS |
| Launcher (`aidenhq launcher`) | host network, root, the Docker socket | runs every box: `session` (**every agent run, owner chat included**: `src/loop/loop.ts` "a kernel with no launcher runs nothing"), `check`, `build`, `claude`, `app` (+ compose apps), `job` (page renders, canary), `runner` (CI); app image builds on the daemon's BuildKit; app pulls; terminals; `docker stats` |
| Updater (`aidenhq-updater`) | renders compose, pulls, dumps, migrates, opens, rolls back; `PUT /config` places official module services (`foreign`), adapters and local/third-party `module_services`; `/services`, `/restart`; status for `deploy.settled`; host metrics | systemd, Docker, the socket `/run/aidenhq/updater/updater.sock` |
| Vault | files under `/var/lib/aidenhq/secrets` (`fileVault`), seeded by `seedSecrets` and `aidenhq provision` | a disk |

The kernel reaches the host through exactly two seams: the **updater socket** (`src/lifecycle/updater-client.ts`; the
updater's own server is `createApi(ApiDeps)` in `src/updater/api.ts`, so a second implementation of `ApiDeps` is all a new
host needs) and the **launcher HTTP protocol** (`launcher/protocol.ts`; the kernel needs all four of
`AIDENHQ_LAUNCHER_URL`, `AIDENHQ_LAUNCHER_BOX_URL`, `AIDENHQ_LAUNCHER_KEY_FILE` and `AIDENHQ_COMPUTER_IMAGE`).

## Decision: a Kubernetes host behind the same two seams

The kernel stays unchanged but for its vault's commit path (below). A new host program, `aidenhq kube` (`core/src/kube/`),
runs as a **native sidecar of the kernel pod** (an init container with `restartPolicy: Always`, so it is up before the other
init steps and the kernel):

- it serves the updater protocol (`createApi` with a Kubernetes `ApiDeps`) on a socket in a shared `emptyDir`
  (`/run/aidenhq/updater`, owned by 10001), from its first second, removing a stale socket at start;
- it serves the launcher protocol on loopback (`127.0.0.1:8201`) and the box listener on the pod's address (8200, Service
  `kernel-box`), forwarding box calls to the kernel as `launcher/forward.ts` does, and runs each box as a pod.

Only the sidecar holds a Kubernetes credential (a projected token mounted into it alone; the pod sets
`automountServiceAccountToken: false`). Tokens in one pod are one ServiceAccount, so a narrower kernel-only Role could not be
enforced: the kernel asks the sidecar instead. One `aidenhq` image carries both programs, so the sidecar is always the kernel's
release. Rejected:

- **Docker in a pod** (dind, sysbox): a privileged or SYS_ADMIN pod, refused by Polygon's Pod Security baseline, with every
  box on runc inside it.
- **Kubernetes code in the kernel** (legacy `kernel/src/kube/`): the two seams already isolate the host.

## Owner decision: where a box's workspace lives

Every agent run keeps a workspace per agent and task across its runs (`src/sandbox/agent-run.ts` `agentVolume`: its Codex
thread and clones, mounted at `/workspace`), plus the run's `in` (read-only) and `out` folders (`launcher/kinds.ts`). On a host
these are Docker volumes and folders on one disk. The recorded hosted picks (2026-12-01) say both "one ReadWriteOnce volume
per person, pods pinned to one node" and "agent jobs on shared on-demand capacity, files via the launcher"; with core's
standing workspaces those pull apart:

| Option | How | Cost | Speed | Code |
| --- | --- | --- | --- | --- |
| **A. Pin boxes to the person's node** (recommended) | Every box pod has required pod affinity to the kernel's node and mounts subPaths of the person's claim where Docker binds folders and volumes. The claim's zone and the sandbox pool's taint bind every claim user (Postgres too) to that pool's nodes in one zone. | Stranded capacity: a person's boxes cannot spill to another node, so a full node leaves a new box Pending (the kernel counts it against `computers_max` while it waits) and nodes are sized for one person's peak; one disk's IOPS is shared by the person's core and boxes. A node drain stops every claim user, detaches the disk and starts them on one new node. | Same as a host: nothing copied. | Smallest: a pod spec per `docker run`; the box contract unchanged. |
| B. Ship files per run (legacy hosted) | Boxes float on the sandboxed pool with only empty folders; an init step pulls the workspace, `in` and engine home as tar from the box listener, and the run's end sends them back (legacy `files.ts`, `follow.ts`: checked unpack, swap-in commit). | Best bin-packing on shared on-demand capacity, as recorded 2026-12-01. | Every turn copies the task workspace both ways (estimate: seconds for a chat turn, minutes for an Engineer's clones); a workspace over 2 GiB is refused. | ~1k more lines and a second transfer path: interrupted uploads, two runs writing one workspace or login, a login refresh lost unless committed. |
| C. Shared file storage (Filestore) | Workspaces, `in`/`out` and logins on an RWX share mounted by floating box pods. | A share per person (Enterprise multishares, or Basic from 100 GiB on recent GKE); to be priced for the region. | No copy, network-disk speed. | Small, but a new storage dependency for Platform. |

Recommendation **A**: the simplest code that lasts (one box contract on every host) and no per-turn copy; the price is
stranded node capacity and a shared disk per person, against B's transfer time and code. It reverses "files via the
launcher" and "shared on-demand capacity" from 2026-12-01, so it is the owner's call.

## Shape (option A)

One namespace per person, one Helm release in it. The chart plays the compose file; the sidecar plays the updater and the
launcher.

- **The volume**: one ReadWriteOnce claim `data` (`helm.sh/resource-policy: keep`, Argo `Delete=false,Prune=false`), subPaths
  in the host's layout. No pod sets `fsGroup`: each pod's own folders are made by a root init container with only `CHOWN`
  and `FOWNER` (allowed by the baseline profile) with explicit owners and modes, so no kubelet ever re-permissions another
  pod's tree (the cause of #3597). Every pod that mounts the claim has required affinity to the kernel's node and rolls by
  Recreate; a node drain is tested.
- **Postgres**: its own Deployment, image `images.postgres`, subPath `postgres` prepared `999:999 0700`, password from the
  platform's static Secret (`postgres_password`, ESO-generated; never a Helm random, which Argo re-renders), readiness
  `pg_isready`. Runs under the default runtime (not gVisor).
- **Kernel pod** (Deployment, Recreate, `runtimeClassName` gVisor: core's `bwrap` has a `gvisor` form,
  `src/modhost/sandbox.ts`, which needs no AppArmor, seccomp file or unmasked `/proc`, none of which GKE grants a runc pod):
  - native sidecar `host` first (below), then init `prepare` (folders), init `dump` (`pg_dump -Fc`, written beside and renamed over `dumps/pre-upgrade.dump`, only when
    the image's packaged schema count is ahead of the database's), init `migrate`, init `provision` (`seedSecrets`, then
    `aidenhq provision --gate --identity-keys`, committed through the sidecar);
  - `kernel`: compose's kernel environment made explicit (`DATABASE_URL`, `AIDENHQ_RELEASE`, the HTTPS Board origin, the run,
    data and vault folders, the four launcher variables); startup probe on `/live`, readiness `/ready` (no Host check, so the
    kubelet's pod-IP Host is answered: #3591);
  - `host` (`aidenhq kube`): serves the socket and the launcher at once, polls loopback `/ready` and runs `recordOpen` when it
    answers `aidenhq-held prepared` (the updater's own `prepared`/`reopening` phases). Module services are reconciled by the
    kernel's own startup `PUT /config`, the one trigger; the last config result and the last good plan are kept on the claim,
    so a kernel that lost a reply reads it and a failed apply restores the objects of the last good plan.
- **Vault**: kept as the owner picked (2026-12-01, re-confirmed): KMS-encrypted Kubernetes Secrets. The vault folder is a
  memory volume filled at start from the static Secret (ESO; wins everywhere, service mounts included) and the runtime Secret.
  Every vault mutation commits through the sidecar (`PUT`/`DELETE /vault/<name>` on the socket, awaited) before the file
  changes: the kernel's puts and removes (a disconnected credential stays removed after a pod replacement), and the init
  steps' `seedSecrets` and `provision` keys, so they persist before the first open. Core's vault mutations return `void` today;
  they become awaited at their callers. Legacy's per-module state Secrets carry over; Secrets' 1 MiB cap is checked per value.
- **Gate**: Deployment, its two vault files projected from the runtime Secret, `GATE_KERNEL_URL`, `GATE_SECRET_FILE`,
  `GATE_KEY_FILE` as compose sets them.
- **Ingress**: exposure `gateway` (already a core setting). The platform's HTTPRoute sends the instance host to `kernel:3000`
  and app hosts to `gate:3130`; origins from values. Contract change: legacy's one target was `gate:8080`.
- **First start**: the host seeds the hosted settings once before the first open, through the settings revision writer (`via:
  "updater"`, the writer's `effectKey` makes it once): `exposure: gateway`, `login: oidc`, `oidc_issuer`, `oidc_owner_subject`, `oidc_client_id`, `oidc_redirect_uri`,
  `owner_email`, and `bootstrap.settings`. `oidc_client_secret` and `relay_key` are required static keys.
- **Releases**: Kargo promotes the release manifest (release, kernel sha, image digests, `foreign`) as one ConfigMap the
  chart renders and the pod template hashes, so the sidecar has all three together and bound to the pod revision. The `dump`
  step verifies the dump (`pg_restore --list`) before `migrate` runs. `/status` reports it (phase `good`, `settled` once open and the first
  module reconcile succeeded, `running_kernel` set, so `deploy.settled` fires); `/check` answers that status with `available:
  null`; `/update` refuses ("updated by its platform"). Rollback is the platform's and only to a release with the same schema
  count (an older image could otherwise reopen on a newer schema).

## Module services (`PUT /config`)

The host and the compose renderer share one placement plan: the checks and derivations now inside `renderCompose`,
`placeModuleServices` and `vaultFiles` (aliases, ports, dependencies, volume owners, vault files to provision, the module
door's origin) move into a neutral `plan` both hosts call, so a module is placed and refused the same way everywhere. The
Kubernetes side turns the plan into a Deployment (Recreate) and Service per service, named as on compose so every
`http://<name>:<port>` still resolves; volumes as claim subPaths, vault files as projected Secret items; third-party
services under gVisor; each module network as a label plus one CiliumNetworkPolicy. `host_mounts` (monitoring's
node-exporter, cadvisor) are refused by name (Platform's Alloy scrapes nodes). An apply waits for each Deployment's new
generation, prunes by label only after success, and keeps the last good plan when one fails or its reply is lost.
`/services` lists them; `/restart` is a rollout restart under the same lock.

## Boxes (the launcher protocol)

Each `docker run` of `launcher/kinds.ts` becomes a pod under the gVisor RuntimeClass on the person's node, with the same
binds as claim subPaths (`launcher/runs/<id>/in`, `out/g<n>`, workspaces `launcher/volumes/ws-<hex>`), `restartPolicy:
Never` (an app's generation is a Deployment). Networks become labels and policies: `boxes` reach the box listener and the
public Internet only; an app its own pods, the gate's app door and, with `internet`, the public Internet; canary needs the
gate's test door to admit the pod range instead of the Docker CIDR it checks (`gate/src/test-door.ts`). Logs, exec and
terminals use the pod log and `pods/exec` APIs; `/apps/stats` reads `metrics.k8s.io`. Images the install builds (apps, a
module's `build:`) go through the platform's build broker (legacy contract, projected token, digest back); `app-pulls`
resolve a digest without a daemon; CI runners are pods of the release's runner image.

## Network policy

With `networkPolicies.enabled` (default) the chart denies the namespace all traffic but DNS, then allows compose's edges:
kernel and Postgres, gate and kernel, kernel and gate to module services, the host sidecar and the API server, boxes and the
box listener (terminals included), the public Internet
for kernel, services and boxes, the platform ingress namespace to `kernel:3000` and `gate:3130` (required value), the scraper
namespace to `kernel:9464` when metrics are on. `false`: the platform owns isolation.

## The chart's contract

Kept: `image.{repository,tag}`, `images`, `domain`, `owner.{email,oidc.{issuer,subject}}`, `oidc.clientId`, `secrets.static`,
`secrets.staticKeys` (now also `postgres_password`), `secrets.runtime`, `paused`, `openrouterBaseUrl`,
`builds.{brokerUrl,brokerNamespace}`, `networkPolicies.enabled`, `ingress.namespaceSelector`, `monitoring.namespaceSelector`,
`metrics.enabled`, `apps.host`, `storage.{className,size}`, `bootstrap.settings`, `extraLabels`.
Changed: `core.*` and `jobs.*` merge into one `placement.{computeClass,nodeSelector,tolerations}` (the kernel needs the
gVisor class and every claim user its node), `jobs.runtimeClassName` becomes `runtimeClassName`; `resources` keys become
`postgres`, `kernel`, `gate`. Removed: `resources.{paperclip,board}`, `reserved`, `apps.gateway` (the platform routes app
hosts), `jobs.{namespace,image}`. Services: `kernel:3000` (Board and API), `kernel-box:8200`, `gate:3130`/`3131`,
`postgres:5432`. Each change goes to dry-dock #1545 and the provisioner with the PR.

## Delivery

Nothing useful runs without boxes, so the first PR carries the chart, the host sidecar (updater protocol, open, module
services, settings seed), the vault write-through and the `session` kind, proven by one agent turn against an in-memory
Kubernetes API. The second carries `check`, `job` and `claude`; the third `app` (compose apps, builds through the broker,
previews, canary) and `runner`. Estimated 3.5 to 4.5k lines across the three. Until the third lands, `docs/design/hosted.md`
and the chart's NOTES list the kinds not yet ported.

Not yet assigned beyond the three PRs, each to be placed before the legacy chart is retired: the repo prebuild (`build`
kind) through the broker; `paused`; the OpenRouter base-URL override; monitoring's host and container series (Alloy scrapes
nodes, but the shipped rules read `units.prom` and cadvisor's series); the module door's route; the gate's app-pool check,
which names the Docker pool for every app target, not only the canary; and a rehearsed import of a legacy hosted instance's
data. The legacy chart stays in the repo until then.

Gates before anyone deploys (milestone 1, on Polygon's cluster): the `bwrap` gvisor form inside GKE Sandbox (unit-tested
with a stubbed probe only, `test/flows/modhost.test.ts`; no runsc run covers the kernel's workers), a worker that cannot reach
the vault, socket, database or network; a Postgres pod replaced on the same claim; a fresh OIDC sign-in on the real route; a
Kargo promotion. If GKE Sandbox refuses the `gvisor` form, the fallbacks are both owner calls: a runc kernel pod with
Localhost seccomp and AppArmor profiles that Platform installs on the nodes (an unmasked `/proc` still needs user namespaces,
`hostUsers: false`), or module workers without bwrap, which puts them inside the kernel's own boundary with its vault and
sockets (a real weakening).

## Tests

- `core/test/kube/`: the shared placement plan against compose's existing tests; the Kubernetes rendering; the host's
  `ApiDeps` (config apply and prune, a failed apply keeping the last plan, restart, status, open) and each box kind against an
  in-memory API; the settings seed's marker; the vault write-through.
- CI job `helm-core`: `helm template` with test values, `kubeconform -strict` (Cilium CRDs skipped), and assertions for #3591
  and #3597 (probe paths, no `fsGroup`, prepared folders, Recreate, kept claim).
