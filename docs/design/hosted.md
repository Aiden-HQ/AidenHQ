# Hosted AidenHQ on Kubernetes

One person's instance on a Kubernetes cluster (GKE, with GKE Sandbox for jobs), from the same product as a self-hosted
install. `AIDENHQ_RUNTIME=kubernetes`, set by the chart, is the one switch; with it unset nothing below runs and self-hosted
behaves exactly as before. Code: `kernel/src/kube/`, `scripts/kube-render.ts`, `scripts/hosted-apply.ts`,
`deploy/helm/aidenhq/`, `services/computer/images/agent-base/bin/aidenhq-pod`.

## Shape

- **The chart** (`deploy/helm/aidenhq`) makes the core: the kernel, Paperclip and the board as Deployments, the kernel's
  ServiceAccount and Roles, the runtime Secret, NetworkPolicies between them, and **one volume claim per instance** (`data`).
- **The kernel applies everything else.** Its apply (`scripts/hosted-apply.ts`, the hosted `ApplyHost` in
  `kernel/src/kube/apply.ts`) compiles the instance as self-hosted does, renders compile's module services
  (`compose.modules.yaml`) into Deployments, headless Services and NetworkPolicies (`scripts/kube-render.ts`), applies them
  server-side, prunes what it no longer renders (label `aidenhq.ai/managed: modules`), waits for them and runs Paperclip
  setup. Generations are written to `generations.jsonl` like self-hosted's; an apply is a no-op only when the running (newest
  good) generation has the same product, instance and images. A failed one restores the last good one's config and objects
  (at 0 replicas while the instance is paused; an apply during a pause adds its services to the pause's record) and the same
  triple stays held until one of them moves. A rollback to a named generation is refused for now. A pod that reads mounted
  config only at start carries a hash of it, so it rolls when the config changes; a rollout counts only once every pod is
  the new template's and available.
- **One volume.** Every stateful pod mounts the claim at a subPath in a self-hosted host's layout: `data/…` (the data dir),
  `state/modules/<module>` (a module's writable state folder), `config/…`, `instance/`, `instance.git`, `work/` (job
  workspaces), `runner-state/` (engine homes and job logs). The claim is ReadWriteOnce, so every pod that mounts it has a
  required pod affinity to the kernel's node and rolls by Recreate. A node loss moves the whole instance together, as losing a
  self-hosted host does; one claim per person instead of one per service is ~300 volumes at 300 people instead of ~3,000.
- **Secrets.** The kernel, compile and setup read and write the vault folder as on a host (`AIDENHQ_SECRETS_DIR`, here a
  memory volume). At start it is filled from the two mounted Secrets: the runtime one (the kernel's writes) and the static one
  (made outside the chart, e.g. by External Secrets; it wins). After bootstrap, each apply and a module's saved secret
  (before its restart), every non-static file is copied into the runtime Secret (`kernel/src/kube/secrets.ts`), awaited. A
  path's `/` is `__` in a key. Module pods mount their secret files as projected items of those Secrets.
- **Paperclip sign-up** is open only until the owner's account exists: bootstrap writes `bootstrap_done` after the first apply
  and rolls Paperclip, whose start then closes sign-up.
- **First start** (`kernel/src/kube/bootstrap.ts`): the starting secrets (`scripts/bootstrap.sh`'s list), Paperclip's owner
  password, the instance repo seeded on the volume from `bootstrap.settings` (the default bundle without `sessions`,
  `monitoring`, `ci`, `server-manager`), then the first apply. Each later kernel start runs one apply, a no-op when its
  generation already runs, so a new product or release image map reaches the module services.
- **`GET /readyz`** on the kernel's admin port: 200 once bootstrap is done and a generation was good, 503 before.

## Builds

Every image the instance builds (its modules' `build:` services, the marketplace modules', each app's) is built by Cloud Build
and deployed by digest; no docker daemon or build box exists here. `kernel/src/kube/cloudbuild.ts` is the `remote` builder of
`kernel/src/local-images.ts`: the staged context (checked against its content hash as on a host) goes to the bucket, one step
builds its Dockerfile as the build identity, and the pushed `<repo>/<instance>/<service>@<digest>` is kept in the artifact
record (`data/kernel/local-images`) and rendered into the Deployment. The apply builds before it renders. Apps' contexts arrive
as `PUT /v1/builds/context` (a gzip tar, unpacked with the box files' checks) and are cached the same way. A missing `builds.*`
fails the apply, or the request, by name.

## Jobs and checks

Each attempt of an agent job or a check is a Kubernetes **Job** in the jobs namespace (`kernel/src/kube/job.ts`): name
`aj-<job>-<n>` / `ac-<check>-<n>`, `backoffLimit: 0`, the deadline from `timeout_minutes`, `ttlSecondsAfterFinished: 3600`,
the chart's runtime class (gVisor), `linkerd.io/inject: disabled`, no service-account token, no Secret, claim or host path,
only empty folders.

- **The launcher in the kernel** (`kernel/src/kube/computers.ts`) answers the same routes boxes.ts and checkbox.ts call on
  the self-hosted launcher. A box is a folder on the kernel's volume (its env file, out folder and record) and a Job-name
  prefix.
- **follow.ts** runs each attempt as the detached process jobs.ts and checkbox.ts already follow: it creates the Job and
  records its UID, copies the pod's log to the job's log and the engine's events (`\x1eEV <n> <json>` lines) to the
  kernel's `events.jsonl`, each number once (lines a log rotation lost are filled with `{"t":"gap"}`). After a kernel restart
  it is started again and attaches **only to the Job with its recorded UID**; another Job under the name, or none, ends the
  run `lost` (dispatch retries it). A stop (SIGTERM) deletes this attempt's Job by its UID; a release deletes the box's Jobs
  by their UIDs.
- **Files** (`kernel/src/kube/files.ts`, the box listener on port 8200): the pod's bootstrap (`aidenhq-pod`) fetches the
  attempt's index (roots and env file) and each root as a tar.gz with the attempt's files token (kind `files`, refused
  everywhere else), runs the Engineer's clones, then the engine. Afterwards it sends back each root the kernel takes (a job's
  workspace and engine home; a check's out folder), only once tar exited 0: each is unpacked into a private folder, checked (a
  link that leaves it as the filesystem resolves it, through other links: 400; over 2 GiB unpacked: 413) and staged, and the
  commit swaps them all in and writes the attempt's marker, putting every previous root back if any step fails. follow.ts
  reads the pod's whole log (read again when the API cut it off) before it reports an end. A box's release ends every
  attempt's files access, whether or not its Job is still there. follow.ts reports the container's exit
  only with that marker; without it the run fails and the kernel's folders are as they were.
- **Publishing.** `aidenhq publish` in a pod sends its bundle to the kernel (`PUT /v1/jobtools/bundle/<sha>`) before it files
  the write; the GitHub code host, which mounts no workspaces here, reads it from `GET /v1/bundles/<ident>/<sha>` on the
  backplane with its own token (`TASKS_URL`).
- **The box listener** admits the jobs namespace (NetworkPolicy) and passes on only what the self-hosted launcher's gateway
  did: the model gateway, the tool proxy, write records and job tools on the job's token, plus the files routes.

- **Exec** (`kernel/src/kube/exec.ts`): `docker exec` for a hosted kernel, as a small tool over the pod exec API
  (`Kube.exec`, a WebSocket; the Role's `pods` get/list and `pods/exec` create). `node exec.ts [-i] [-e K=V]… <component> <argv…>`
  picks a Ready pod of this instance by its component label and exits with the command's code; `kubeRun` is `spawn("docker",
  ["exec", …])` with it swapped in, so callers keep a real ChildProcess. Retention's Paperclip prune and the sign-in's box
  commands use it (`AIDENHQ_PAPERCLIP_CONTAINER=paperclip`).
- **The owner's Claude login** is opt-in. The chart's `claude-box` Deployment (image `images.computer-agent-base`) is at 0
  replicas until the kernel's launcher answers `/claude/start` (the adapter asks it on loopback, `AIDENHQ_LAUNCHER_URL`) by
  scaling it to 1 and waiting for Ready; it stays up after that (no stop yet), and a chart upgrade puts it back to 0, which the
  adapter's next `claude` call starts again. Its login folder (`state/claude/login` on the volume, `CLAUDE_CONFIG_DIR`) goes to an
  engine-claude job as one more root at `/claude-login` and comes back with the commit like the engine home; a check never
  gets it. A run that doesn't commit leaves the login as it was, so a refresh it made (Claude rotates the refresh token) is
  lost with it, and two jobs refreshing at once keep the last commit's.

Not hosted yet: a session's standing box, `repo-checkout` (`POST /repo` answers 501),
live input into a running job (comments wait for the next turn), and a clone refusal as a prompt note
(the pod logs it instead).

## The chart's contract

| Key / route | Meaning |
| --- | --- |
| `image.repository`, `image.tag` | The kernel image (`kernel/Dockerfile`); a `sha256:` tag is used as a digest. |
| `images` | `name → repository@sha256:…` for every other image (`board`, `<module>-<service>`, `remote-mcp`, `computer-*`, `paperclip`). |
| `domain`, `owner.email`, `owner.oidc.{issuer,subject}`, `oidc.clientId` | The instance's host and its one owner (sign-in is a later step). |
| `secrets.static`, `secrets.staticKeys` | The externally made Secret and the vault names it holds. |
| `secrets.runtime`, `secrets.stateModules` | The kernel's Secret (made empty, kept across upgrades) and the per-module state Secrets made for a later step. |
| `paused` | `AIDENHQ_PAUSED` for the kernel. |
| `builds.{project,bucket,repo,serviceAccount}` | Cloud Build for instance-built images (`AIDENHQ_BUILDS`): the project, the context bucket, the Artifact Registry repository (`<region>-docker.pkg.dev/<project>/<repository>`) and the build identity that writes only to it. |
| `jobs.{namespace,runtimeClassName,nodeSelector,tolerations,image}` | Where and how job pods run; `image` is the crew image to preload. |
| `bootstrap.settings` | The first instance.yaml's settings (owner, provider, `quiet_start`, `exposure`…). |
| `extraLabels` | Extra labels on every object; `{service}` is the component. |
| `ingress.namespaceSelector` | The namespace that reaches the kernel's admin and sign-in ports and the board. |
| `storage.{className,size}`, `resources`, `reserved` | The volume, the core's sizes, module services with reserved memory. |
| Service `kernel` | `admin 3120` (`/healthz`, `/readyz`), `signin 3129`, `backplane 3130`, `box 8200`, `gateway 8201`, `metrics 9464` (`AIDENHQ_METRICS_LISTEN`). |
| Services `paperclip:3100`, `board:3121/3122` | The control plane and the board. |

## Running it

`ops/hosted/check.sh` (`engineer`, `restart`, `burst`) checks an instance on a real cluster. Self-hosted tests never need a
cluster; `kernel/test/kube-jobs.test.ts` covers reattach by UID, commit before success, a stop and the files boundary
against an in-memory API.

## New installs

A new hosted instance starts from the chart's values alone: bootstrap seeds its instance from the default bundle minus the
host-only modules, with quiet start on, so nothing is scheduled until the owner turns it on. Optional modules (GitHub, the
model providers) start unconnected, exactly as on a fresh self-hosted install, and are connected from the board. Another
owner's own modules plug in through their instance repo as on any install; a module that needs the host (`host_mounts`, the
Docker socket) is refused by name at render.
