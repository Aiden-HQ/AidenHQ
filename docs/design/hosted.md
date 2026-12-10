# Hosted AidenHQ on Kubernetes

One person's instance on a Kubernetes cluster (GKE, with GKE Sandbox for jobs), from the same product as a self-hosted
install. `AIDENHQ_RUNTIME=kubernetes`, set by the chart, is the one switch; with it unset nothing below runs and self-hosted
behaves exactly as before. Code: `kernel/src/kube/`, `scripts/kube-render.ts`, `scripts/hosted-apply.ts`,
`deploy/helm/aidenhq/`, `services/computer/image/bin/aidenhq-pod`.

## Shape

- **One namespace per instance** holds its services, its agent-built apps and its agent and check Jobs.
- **The chart** (`deploy/helm/aidenhq`) makes the core: the kernel, Paperclip, the board, the gate and apps-mcp as
  Deployments, the kernel's and apps-mcp's ServiceAccounts and Roles, the runtime Secret, the network policies (below) and
  **one volume claim per instance** (`data`).
- **The kernel applies everything else.** Its apply (`scripts/hosted-apply.ts`, the hosted `ApplyHost` in
  `kernel/src/kube/apply.ts`) compiles the instance as self-hosted does, renders compile's module services
  (`compose.modules.yaml`) into Deployments, headless Services (declaring the module service's `port`, which an HTTPRoute backendRef needs) and the policies of their compose networks (`scripts/kube-render.ts`), applies them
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
  path's `/` is `__` in a key. Module pods mount their secret files as projected items of those Secrets. A board paste is
  written through: the runtime Secret is patched (awaited) and its `resourceVersion` is the save's version, which the module
  restart stamps on the pod template. The vault view takes the value first (so a sync can't put the old one back) and is put back if the API refuses.
- **Runtime state.** A connector's saved tokens (`POST /v1/state/<name>`, the SDK's `saveState`) are KMS-encrypted Kubernetes
  Secrets: the kernel patches the key in the module's `aidenhq-state-<module>` Secret (awaited; a module the chart made no
  Secret for fails the save) and answers its `resourceVersion`. The module's `/state` is its volume folder (its non-secret
  files), with that Secret mounted inside at `.secret`; the kernel leaves a relative link `<name>` -> `.secret/<name>` on the
  folder, so the module reads the name it always did and sees a change as the kubelet projects it. The mountpoint is made by
  the apply, since a read-only parent (slack-live's `/state`) can't have the runtime make it.
- **Paperclip sign-up** is open only until the owner's account exists: bootstrap writes `bootstrap_done` after the first apply
  and rolls Paperclip, whose start then closes sign-up.
- **First start** (`kernel/src/kube/bootstrap.ts`): the starting secrets (`scripts/bootstrap.sh`'s list), Paperclip's owner
  password, the instance repo seeded on the volume from `bootstrap.settings` (the default bundle without `sessions`,
  `monitoring`, `ci`, `server-manager`), then the first apply. Each later kernel start runs one apply, a no-op when its
  generation already runs, so a new product or release image map reaches the module services.
- **`GET /readyz`** on the kernel's admin port: 200 once bootstrap is done and a generation was good, 503 before.

## The way in: the gate

`settings.exposure: gateway` (the chart's seed) makes the gate (`modules/apps-platform/gate`, `gate:http` on 8080) the
instance's one ingress target; the platform's route sends the instance's host there, and `/slack/events` to
`slack-live:http`. Compile (`scripts/edge.ts` `gatewayConfig`) writes its config from `AIDENHQ_ADMIN_URL` and
`AIDENHQ_APPS_HOST` (the chart's `domain` and `apps.host`):

- **The instance's host** passes through unchanged: the kernel admin listener's paths (`KERNEL_PATHS`: sign-in and OIDC, the
  owner pages, OAuth, `/healthz`, `/readyz`, `/v1/ops/*`, and `/auth/handoff` with `to`, the kernel's half of the board
  handoff) go to `kernel:3120`, everything else to `board:3121`. Both keep their own sign-in, as behind any front door.
- **Each app's host** (`apps.host` with `{app}`; empty, `aidenapp-<handle>--{app}.<rest>` for a domain `aiden-<handle>.<rest>`)
  is its door: signed-in admins only, as a local install's doors (docs/design/app-doors.md), proxied to the app's Service. A
  module service shared with no host gets one the same way. With `apps.gateway` set, apps-mcp creates each app's
  `HTTPRoute` `app-<app>` (label `aidenhq.ai/app`) on that Gateway: its host, `PathPrefix /` to `gate:8080`, a one-hour
  request timeout; removed with the app. `--` parts the handle from the app name, so neither may contain one (both refused).

## Apps

apps-mcp keeps its app spec, health, rollback, roles, previews and warehouse logic; only where containers run changes
(`modules/apps-platform/apps-mcp/src/runtime.ts`: compose on a host, `kube-runtime.ts` here):

- **One pod per app** (Deployment `app-<name>`, Recreate), one container per long-running service (`restart: always` or
  `unless-stopped`). They share the pod's network, so every compose service name resolves to 127.0.0.1 there, as on the app's
  own compose network, with no port list. A one-shot service (any other `restart`) runs as a Job beside it, its service names
  pointed at the app pod. A Service named like the compose container (`app-<name>-<service>-1`) carries each service's
  published and exposed ports: the gate's door, and the warehouse's address for its readers.
- **Volumes** are subPaths of the instance volume (`data/apps/.volumes/app-<name>_<volume>`, made writable for any uid), the
  read-only binds inside the checkout too; secret files are the app's own folder on the volume (`state/apps/<name>`), the
  identity keys a projected item of the runtime Secret. So the pod runs on the kernel's node.
- **Images**: every built service goes to the kernel as its context folder (`PUT /v1/builds/context`, Cloud Build, below);
  a hosted build takes only a context and its Dockerfile. A compose `user` must be numeric, and a service can't
  `depends_on` a one-shot with `service_completed_successfully` (one-shots start after the app pod): both refused by name.
- **`app_run`** execs `npm run <script>` in the running container of the approved revision (`pods/exec`). Logs are the pod
  log API, the health probe and `app_api` reach the pod's address from apps-mcp, and the warehouse's psql is an exec in its
  pod. The identity gate reads the pod's TCP listeners from the platform's own container in it (an ephemeral container of
  apps-mcp's image, `pods/ephemeralcontainers`), never the app's binaries, and probes each on the pod's address; a loopback-only listener is unreachable from outside the pod, so it
  isn't probed. Resource stats aren't read.
- **The page renderer** (`app_view`, `web_view`, the deploy's render checks): each render is a one-shot Job of the release's
  computer image (`images.computer`), as a host runs a `docker run --rm` per render, and the same view and check
  scripts run in it. apps-mcp creates it (`render-<id>`, labels `aidenhq.ai/renders-of: <instance>`, `aidenhq.ai/render: app|web`,
  for an app's page `aidenhq.ai/render-app: <app>`, and for an app without Internet `aidenhq.ai/render-no-internet: "1"`), waits
  for it to run, execs the script with its input on stdin and deletes the Job. It runs under the untrusted runtime class
  (gVisor), on the same nodes the kernel's job pods are pinned to (`jobs.computeClass`, `jobs.nodeSelector`,
  `jobs.tolerations`), non-root, read-only with a disk-backed `/tmp`, with a small request and a 1.5 GiB limit. An app's page
  loads at the app pod's address with the signed read-only identity header, as `app_api` does, signed once the browser starts
  so a render that queued behind slow pods still carries a live token.
- **Not hosted:** the test-user canary (it needs a shared app and `settings.edge.test_user`, which exposure gateway refuses),
  and the apps' tailnet node.

## Network isolation

Cilium is the dataplane. With `networkPolicies.enabled` (the default) the chart denies every pod of the namespace all traffic
in and out except DNS, then allows compose's edges back (`templates/ciliumnetworkpolicy.yaml`):

- the namespace's own default-deny (`aidenhq-default`) selects every endpoint with an ingress rule that matches no endpoint,
  so every pod starts denied in both directions (its egress rule admits only DNS) and only the policies below let anything in.
  An empty rule (`- {}`) would allow all inbound traffic instead: a rule's members are ANDed, so an absent member constrains
  nothing. kubelet's probes from the node (`reserved:host`) stay allowed by Cilium's allow-localhost, as on any default-deny pod;
- every service (label `app.kubernetes.io/instance`) reaches the core (kernel, Paperclip, board, apps-mcp); the kernel and
  the gate reach every service; module services share their compose networks (kube-render) and apps theirs (apps-mcp), each
  with a policy of its own;
- apps-mcp always reaches the gate (8080), for the deploy's door check (`ops/hosted/check.sh apps`): no pod else in this
  namespace reaches it otherwise;
- the platform's ingress namespace (`ingress.namespaceSelector`) reaches only the gate (8080) and slack-live (8089). With
  `networkPolicies.enabled` it is required: the render fails, naming the setting, when it is empty, because the default-deny leaves nothing outside the
  namespace reaching the gate (a platform that owns isolation sets `networkPolicies.enabled: false` instead);
- the platform's Alloy namespace (`monitoring.namespaceSelector`, default `kubernetes.io/metadata.name: alloy`) reaches only
  the kernel's metrics port (9464): `GET /metrics`, no token (`AIDENHQ_METRICS_NO_AUTH`; a listener set outside this chart keeps the bearer `metrics_token`), content-free (the kernel pod's `prometheus.io/scrape`, `port`
  and `path` annotations are what Alloy discovers it by). Nothing else is admitted to it: not the ingress, jobs or renders, and
  an `ingressDeny` keeps the instance's own services (which `aidenhq-core` otherwise admits to every kernel port) off it. With `networkPolicies.enabled=false` the port and annotations are off unless `metrics.enabled: true`, and then the platform's own policies must restrict 9464 to its scraper (Polygon: shared CiliumClusterwideNetworkPolicies);
- a job pod (labels `aidenhq.ai/role: job`, `aidenhq.ai/jobs-of: <instance>`) reaches only the kernel's box port (8200), DNS
  and the public Internet: no other pod here, no other namespace, no private, cluster or link-local address;
- an app reaches its own pods and the pods sharing one of its networks, and with `internet` the public Internet; its policy
  also admits that app's own page renders. An app with `calls:` also reaches the kernel's apps listener (3133,
  `AIDENHQ_APPS_TOOLS_LISTEN`), which admits app pods on that port alone (`aidenhq-kernel-apps`);
- a page render (label `aidenhq.ai/renders-of`) reaches the public Internet, and an app's render also the app pods (each
  app's policy admits only its own renders); nothing reaches a render. An app with `internet: false` gets no public Internet
  in its render either: that render pod carries `aidenhq.ai/render-no-internet`, which the public-Internet policy leaves out;
  likewise every pod of such an app (its Deployment and one-shot Jobs) carries `aidenhq.ai/app-no-internet: "1"`; a platform that
  disables the chart's policies (`networkPolicies.enabled: false`) and supplies its own must deny public egress to pods with
  that label, as it must for `aidenhq.ai/render-no-internet`. Pods already running from an earlier release lack the label until
  their app is redeployed at a new commit (a restart doesn't relabel): redeploy them before relying on the selector;
- services reach pods here and the public Internet; the kernel and apps-mcp also the Kubernetes API, the kernel the
  platform's build broker (`builds.brokerNamespace`, the port in `builds.brokerUrl`).

`networkPolicies.enabled: false` leaves isolation to the platform (a clusterwide policy keyed on those labels and the kernel's
named ports); neither the chart, the kernel nor apps-mcp then writes a Cilium policy. On the handover, both roles keep
`get, list, delete` on `ciliumnetworkpolicies` (rbac.yaml) and nothing more: the apply prunes the module policies by label (a
generation records the flag, so a release that only flips it still applies) and apps-mcp sweeps the app ones at start, so a
policy made while the chart owned them cannot outlive the flag and keep admitting traffic the platform's own rules deny.
Back on, apps-mcp restores the policy of an app that still runs: the chart's default-deny would otherwise close what a
reconcile skips as already settled.

## Builds

Every image the instance builds (its modules' `build:` services, the marketplace modules', each app's) is built by the
platform's **build broker** and deployed by digest; no docker daemon or build box exists here. `kernel/src/kube/cloudbuild.ts`
is the `remote` builder of `kernel/src/local-images.ts`: the staged context (checked against its content hash as on a host)
is uploaded to the URL the broker signs, the broker builds its Dockerfile, and the pushed `<repo>/<tenant>/<service>@<digest>`
is kept in the artifact record (`data/kernel/local-images`) and rendered into the Deployment. The apply builds before it
renders. Apps' contexts arrive as `PUT /v1/builds/context` (a gzip tar, unpacked with the box files' checks) and are cached
the same way.

Who holds what: the kernel holds **no cloud credential**. It presents its projected service account token (the chart's
`builds-token` volume, audience `aidenhq-builds`, read per request because kubelet rotates it) to the broker at
`builds.brokerUrl`. The broker (a platform service outside the instance) verifies it with a TokenReview, takes
the tenant from the token's namespace, and alone holds the Google rights: it signs the upload URL for `<tenant>/<random>.tgz`,
submits Cloud Build with fixed steps as the build identity, and answers status only for that tenant's builds. Its API:

| Call | Answer |
| --- | --- |
| `POST /v1/builds/uploads` | `{ object, url, headers }`: PUT the gzip tar to `url` with exactly `headers`. |
| `POST /v1/builds` `{ object, service }` | `{ id }` |
| `GET /v1/builds/<id>` | `{ status, detail, image?, digest? }`: Cloud Build's status; `image` is `repo@digest` on `SUCCESS`. |

The kernel's deadline (30 minutes plus 5) starts when the build leaves `QUEUED`, not at submission: a queued build waits for
a worker and Cloud Build expires it itself. A broker that stops answering (a redeploy) is waited out for 5 minutes. An empty
`builds.brokerUrl` means the cluster builds nothing: the build that needs one fails, or the request, saying so.

## Jobs and checks

Each attempt of an agent job or a check is a Kubernetes **Job** in the instance's namespace (`kernel/src/kube/job.ts`), under
labels of its own (`aidenhq.ai/role: job`, never the instance's): name
`aj-<job>-<n>` / `ac-<check>-<n>`, `backoffLimit: 0`, the deadline from `timeout_minutes`, `ttlSecondsAfterFinished: 3600`,
the chart's runtime class (gVisor) on its sandboxed ComputeClass (`jobs.computeClass`), `linkerd.io/inject: disabled`, no service-account token, no Secret, claim or host path,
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
- **The box listener** admits job pods (the network policy) and passes on only what the self-hosted launcher's gateway
  did: the model gateway, the tool proxy, write records and job tools on the job's token, plus the files routes.

- **Exec** (`kernel/src/kube/exec.ts`): `docker exec` for a hosted kernel, as a small tool over the pod exec API
  (`Kube.exec`, a WebSocket; the Role's `pods` get/list and `pods/exec` create). `node exec.ts [-i] [-e K=V]… <component> <argv…>`
  picks a Ready pod of this instance by its component label and exits with the command's code; `kubeRun` is `spawn("docker",
  ["exec", …])` with it swapped in, so callers keep a real ChildProcess. Retention's Paperclip prune and the sign-in's box
  commands use it (`AIDENHQ_PAPERCLIP_CONTAINER=paperclip`).
- **The owner's Claude login** is opt-in. The chart's `claude-box` Deployment (image `images.computer`) is at 0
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
| `images` | `name → repository@sha256:…` for every other image (`board`, `gate`, `apps-mcp`, `<module>-<service>`, `remote-mcp` (the connections module's connector), `computer-*`, `paperclip`). |
| `domain`, `owner.email`, `owner.oidc.{issuer,subject}`, `oidc.clientId` | The instance's host and its one owner. |
| `apps.host`, `apps.gateway.{name,namespace}` | Each app's door host, with `{app}` in it (`AIDENHQ_APPS_HOST`; default `aidenapp-<handle>--{app}.<rest>` for a domain `aiden-<handle>.<rest>`), and the Gateway apps-mcp attaches each app's `HTTPRoute` to (empty name: the platform routes them). |
| `secrets.static`, `secrets.staticKeys` | The externally made Secret and the vault names it holds (`oidc_client_secret`, `relay_key`, `gateway_key`, `ops_key`, the Slack app's, `primer_token`). |
| `secrets.runtime` | The kernel's Secret (made empty, kept across upgrades). Module state Secrets (`aidenhq-state-<module>`) are not the chart's: the apply makes one, empty and never pruned, for every installed module (official or local) that compile says declares `secrets.state` (an OAuth `upstream` implies it), before the pods that mount it, and refuses a module that mounts state without one. The kernel's Role gets, creates and patches Secrets in its namespace without a name list (it can mount any of them through a Deployment anyway). |
| `paused` | `AIDENHQ_PAUSED` for the kernel. |
| `openrouterBaseUrl` | `AIDENHQ_GATEWAY_UPSTREAM` for the kernel: models-openrouter's base URL, so a gateway that speaks OpenRouter's API can stand in for it. Unset: OpenRouter's own. |
| `builds.{brokerUrl,brokerNamespace}` | The build broker (`AIDENHQ_BUILDS_BROKER`, e.g. `http://<service>.<namespace>.svc:<port>`; empty: no image builds) and its namespace, which the kernel's egress policy admits on that port. |
| `jobs.{namespace,runtimeClassName,computeClass,nodeSelector,tolerations,image}` | How job pods run: in the release's namespace (`namespace` empty or that one), gVisor, the sandboxed ComputeClass (node selector `cloud.google.com/compute-class`); `image` is the crew image to preload. Job pods carry `aidenhq.ai/role: job` and `linkerd.io/inject: disabled`. |
| `networkPolicies.enabled` | The chart's, the kernel's and apps-mcp's Cilium policies (default true); false: the platform owns isolation, and the roles keep delete alone to remove the policies made before. |
| `bootstrap.settings` | The first instance.yaml's settings (owner, provider, `exposure`…). |
| `extraLabels` | Extra labels on every object; `{service}` is the component. |
| `ingress.namespaceSelector` | The platform ingress's namespace: it alone reaches `gate:http`, `slack-live:http` and `kernel:metrics` from outside. Required with `networkPolicies.enabled` (the render fails when empty). |
| `storage.{className,size}`, `resources`, `reserved` | The volume, the core's sizes, module services with reserved memory. |
| `monitoring.namespaceSelector` | The scraper's namespace labels (empty: the namespace named `alloy`): it alone reaches `kernel:metrics`. |
| `core.computeClass`, `core.nodeSelector`, `core.tolerations` | Where the core and trusted pods run (kernel, Paperclip, board, gate, apps-mcp, claude-box, module services incl. Postgres via kube-render, trusted apps via kube-runtime), as `jobs.*` does for agent jobs; untrusted apps use the `jobs` placement, and one that needs the data volume (a named volume, bind mount or file-backed secret) is refused at deploy, since the volume pins it to the core node. A refusal applies only where the job and core placements differ. Changing core placement on a live instance first needs every pod that mounts the data volume stopped (pause scales module services only: Paperclip, board, gate, apps-mcp, claude-box and volume-backed apps too), the volume detached from the old node, then everything restored on the new placement. Empty: the cluster's own scheduling. |
| PVC `data` | `helm.sh/resource-policy: keep` and `argocd.argoproj.io/sync-options: Delete=false,Prune=false`: neither Helm nor Argo CD deletes the instance's data. |
| Service `kernel` | `admin 3120` (`/healthz`, `/readyz`), `signin 3129`, `backplane 3130`, `box 8200`, `apps-tools 3133` (an app's own calls, `AIDENHQ_APPS_TOOLS_LISTEN`), `gateway 8201`, `metrics 9464` (`AIDENHQ_METRICS_LISTEN`). |
| Services `paperclip:3100`, `board:3121/3122`, `gate:8080` (`http`), `apps-mcp:8090` | The control plane, the board, the one ingress target and the apps connection. The kernel's pod is labelled `app.kubernetes.io/component: kernel`. |

## Running it

`ops/hosted/check.sh` (`engineer`, `restart`, `burst`, `isolation`, `apps`) checks an instance on a real cluster;
`isolation` (from a pod with a job's labels and runtime class: its own box port and the Internet answer, another instance, the
platform's shared namespace and a private address don't) runs before anyone is onboarded. Self-hosted tests never need a
cluster; `kernel/test/kube-jobs.test.ts` covers reattach by UID, commit before success, a stop and the files boundary, and
`modules/apps-platform/apps-mcp/test/kube-runtime.test.ts` a deploy, a run on the live revision and a rollback, against
in-memory APIs.

## New installs

A new hosted instance starts from the chart's values alone: bootstrap seeds its instance from the default bundle minus the
host-only modules; its routines run as declared, each that needs a connection once it is connected (featureful-start.md). Optional modules (GitHub, the
model providers) start unconnected, exactly as on a fresh self-hosted install, and are connected from the board. Where the organization's Primer
reserves the instances' parent domain (its `OAUTH_PLATFORM_DOMAIN`, e.g. `<rest>` for a domain `aiden-<handle>.<rest>`), set
`primer_platform_domain` to it in `bootstrap.settings`: Primer's Connect then returns to the instance's own callback with one
consent page and no paste. Another
owner's own modules plug in through their instance repo as on any install; a module that needs the host (`host_mounts`, the
Docker socket) is refused by name at render. Agent-built apps open at `apps.host` once the platform routes it; with it empty
an app runs but has no door.
