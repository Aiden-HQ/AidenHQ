# Hosted AidenHQ on core (Kubernetes), draft 1

Status: approved by the owner 2026-12-10 (after two Codex Sol high passes): nested app hosts, one disk per person. Replaces draft PR #3628's spec (2026-12-09) and the legacy hosted path
(`deploy/helm/aidenhq`, `kernel/src/kube/`, `docs/design/hosted.md`), which still sit on main and carry Paperclip.
Goal (owner, 2026-12-10): the Polygon platform version goes live on core directly; nothing hosted ever runs legacy.

## Sources

- Draft PR Aiden-HQ/AidenHQ#3628 (core-on-Kubernetes spec, one open decision: where a box's workspace lives).
- Daryl Collins (Platform), #wg_aiden 2026-12-10 and DM: instances at `<handle>.aidenhq.polygon.tools`, apps at
  `<app>.<handle>.aidenhq.polygon.tools`, one wildcard cert he creates, Total TLS for the per-instance app wildcard (he is
  testing it; fallback flat app names under a second wildcard), Primer trusts the instance pattern so connecting is two
  clicks; needs AidenHQ to undo `loopback_only` (#4023) for hosted.
- Primer #200 thread (2026-12-09/10): device grant removed, fixed callback list (claude.ai + loopback) plus a scopes screen.
- Open Polygon work: dry-dock #1545 (5 open review items), aidenhq-provisioner #3, aidenhq-instances (no records),
  devops #3158 (Okta), polygon-infrastructure #2703/#2707/#2708. Nothing runs on GKE yet.
- Our instance (EX44, 2026-12-10, the heaviest user we have): 146 task workspaces, median 17 MiB, max 0.8 GiB, 15 GiB in
  all; `/var/lib/aidenhq` 29 GiB; kernel 0.7 GiB RAM, launcher 0.8, Postgres 8.4 (mostly cache), 3 live sessions at
  ~0.1 GiB each, load 2-4 cores of 20.
- Web research: kubernetes-sigs/agent-sandbox, GKE PD attach limits (8-128 per node), Cloudflare Total TLS/ACM, RFC 9700
  exact redirect matching, native sidecars (GA 1.33), Argo ApplicationSet progressive sync (alpha), Kargo.

## Fixed (owner decisions, not reopened)

One install (kernel + Postgres) per person, one namespace per person, on Polygon's existing production common GKE
cluster; gVisor through the `aiden-sandbox` ComputeClass; Okta OIDC sign-in through a fixed relay host (Okta refuses
wildcard redirects); dry-dock (ArgoCD ApplicationSet + Helm + Kargo), Terraform/TFC, Artifact Registry, ESO + Secret
Manager; Cilium default-deny; click-to-create provisioner in 0xPolygon; build broker in the provisioner; personal
OpenRouter gateway key ($500/mo); per-person Slack app; Platform sees health/cost/logs without content and has a kill
switch; Security asks (audit, PAM, no Secrets in Backup for GKE). Superseded since: secrets are now rows in Postgres
sealed by one master key (#3905, 2026-12-09), replacing "KMS Kubernetes Secrets per module".

## Design

### 1. Shape: the chart plays compose, a sidecar plays the host (kept from #3628)

The kernel reaches its host only through two seams: the updater socket (`createApi(ApiDeps)`) and the launcher HTTP
protocol. A new host program `aidenhq kube` (`core/src/kube/`) implements both and runs as a native sidecar of the kernel
pod. It is the only container with a Kubernetes token (projected volume; pod `automountServiceAccountToken: false`),
bound to a Role in its own namespace. One image carries kernel and sidecar, so they are always one release.

Rejected: Docker-in-pod (privileged, refused by the baseline profile); Kubernetes code in the kernel (legacy's mistake);
a central operator for all tenants (one cluster-wide credential holding every person's namespace, against Security's
insider concern); kubernetes-sigs/agent-sandbox CRDs (a cluster-wide controller Platform must install and upgrade on a
shared prod cluster, API still moving v1alpha1 -> v1beta1, and its per-sandbox PVC model is the per-task-disk option
ruled out below; revisit for warm pools later).

### 2. Storage: one disk per person, boxes on the person's node (option A of #3628)

One ReadWriteOnce claim `data` per person (50 GiB start, `balanced-ha-storage`, `resource-policy: keep`). Kernel, gate,
module services and every box pod mount subPaths of it in the host's own layout, with required affinity to the kernel's
node. Postgres gets its own claim `pg` so it can be replaced alone (#3597's failure mode) - no `fsGroup` anywhere;
a root init with only CHOWN/FOWNER prepares each folder's owner.

Why: one box contract on every host, nothing copied per turn, and the numbers fit: our own heaviest instance holds 15 GiB
of workspaces and 146 of them (a disk per task would pass the 128-per-node attach limit on one person); a turn's box is
~0.1 GiB. Cost: a person's boxes cannot spill to another node (requests stay low, limits high, nodes sized for several
people); a node drain restarts the person's whole install on another node in the same zone (like a VM reboot).
Rejected: B (ship files per turn: seconds to minutes per turn, ~1k lines of transfer code); C (Filestore: a new paid
storage dependency, agent-sandbox's Filestore path is allowlist preview); a disk per task (attach limits, the owner
called it overkill).

### 3. Secrets and bootstrap: one master key

The provisioner makes the instance's master key once (`aidenhq-u-<handle>-master-key` in Secret Manager); ESO projects it
as a file at `AIDENHQ_MASTER_KEY_FILE` (32 bytes, base64; the kernel already reads it). Every other secret lives in
Postgres as on every install. This deletes #3628's vault write-through, the runtime Secret and per-module state Secrets.

Bootstrap (an init step after migrate: the existing `aidenhq provision`, extended with seed-if-absent inputs and the
existing settings writer; no new command): import an allowlist of static
inputs from the projected Secret into the vault (`oidc_client_secret`, `relay_key`, `ops_key`, `openrouter_key` = the
gateway key, the Slack app's credentials at their real vault names; `auth_secret` generated if missing), seed the hosted
settings once through the settings writer (`exposure: gateway`, `login: oidc`, `oidc_*`, `owner_email`, Primer callback
`board`, `slack_events: http`), then `provision`. Seeding never overwrites; rotation is an explicit re-import of one
named key. The gate and each module service get only their derived credentials as per-workload Secret projections the sidecar
writes from the vault (excluded from the backup plan), and the workload restarts when its projection changes. No plaintext secret is written to the backed-up volume. Losing the master key loses the connections (as on any
install); Secret Manager keeps its versions.

### 4. Domains (Daryl's layout)

| Host | What |
| --- | --- |
| `<handle>.aidenhq.polygon.tools` | the person's board (kernel:3000 via the platform Gateway) |
| `<app>.<handle>.aidenhq.polygon.tools` | an app, through the gate's visitor door (gate:3130) |
| `aidenhq.polygon.tools` | the provisioner ("Create my AidenHQ"); `go/aiden` points here |
| `auth.aidenhq.polygon.tools/callback` | the fixed Okta relay (exact redirect in Okta) |

Reserved handles: `auth`, `www`, `api`, `admin`, `status`. Certificates (owner picked Daryl's nested layout,
2026-12-10): `*.aidenhq.polygon.tools` made once (Daryl), and a per-instance `*.<handle>.aidenhq.polygon.tools` that
Cloudflare Total TLS issues from the instance's DNS record (Daryl is testing issue time; these do not count against the
100 advanced-certificate limit). The provisioner's create waits for that certificate before it reports the instance
ready. If Total TLS proves slow or fails, Daryl's fallback is flat app names under one more wildcard; that is a values
change in the chart and the provisioner, not a redesign.

Routing: one HTTPRoute per instance host to `kernel:3000`, and exact app hostnames (from the existing `app_hosts` plan)
to that tenant's `gate:3130`; the gate's 3131 (app to kernel) and 3132 (canary) stay namespace-internal by policy. The
provisioner checks each DNS label fits 63 characters. PR previews of apps stay off in v1.

Cookie safety: an app is agent-written code, served under its instance's host, that can set cookies for
`.<handle>.aidenhq.polygon.tools` and `.aidenhq.polygon.tools`. Board session cookies are host-only today but not `__Host-` prefixed (`core/src/board/auth-
routes.ts` `setCookies`), so an app could toss a cookie the board reads. Fix in core for every https install: `__Host-`
prefix on every session cookie (issue, parse, handoff, clear; OIDC's state cookie already is) and an exact-Origin check on
every cookie-authenticated mutation, since apps under `polygon.tools` are same-site with the board (SameSite=Strict does
not stop same-site requests). Industry practice puts untrusted content on a separate
registrable domain; with `__Host-` cookies and Origin checks, nested app hosts are acceptable for apps written by the
person's own agents, and need no new domain.

Primer: Polygon's Primer admits client registration only for redirects matching one strict pattern,
`^https://[a-z0-9-]+\.aidenhq\.polygon\.tools/primer/callback$` (one label, https, fixed path; app hosts sit a level
deeper and never match), then binds and compares that exact URI per client. The pattern only admits registration for an active
instance's canonical board; each client's redirect is then compared exactly, as RFC 9700 requires. In AidenHQ the Primer module's callback
becomes a setting: `loopback` (default, unchanged for self-hosted) or `board` (the board's own https callback), one
resolver for sign-in and the board UI; hosted seeds `board`. The Okta relay verifies `state` with the per-instance
`relay_key` and an active-instance lookup, and logs no callback query strings.

### 5. Releases and upgrades

- Only graduated core releases reach hosted: Kargo's Warehouse follows distro `core/stable.json`.
- distro `release-core.yml` gains the AR mirror (extend `mirror-ar.yml` to read `core/releases/`; the WIF pool pins that
  workflow, so no infra PR) so every core release's images reach Artifact Registry. dry-dock stops vendoring a tgz.
- Kargo stages us -> canary -> everyone (unchanged); it promotes one bundle (release manifest, mirrored digests, chart
  revision) after checking every artifact exists. The chart is pinned from git at the release tag at first (no OCI
  publishing dependency); every Polygon-specific choice is a value (ingress, storage, runtime, broker, secrets).
- Upgrade inside the pod (Recreate, so the old kernel is gone first). The sidecar first quiesces what writes the
  database (module services and apps scaled to 0, boxes stopped), as the compose updater does. One retry-safe init step
  then dumps (one verified `pg_dump` per release transition with data, recorded before migrating, so a retry keeps the
  original; roles included) and migrates core. The kernel starts held; the sidecar waits for `aidenhq-held prepared
  <release>` on loopback, records `reopening` and calls the idempotent `recordOpen` (an already-open restart checks the
  release and install id). The kernel then sends its first module `/config` and the sidecar reconciles. Kargo marks the
  stage healthy only after `/ready`, a reconcile that succeeded and an external smoke check.
- Not an Argo PreSync Job (it would migrate under the running old kernel). After open, repair forward by default;
  rollback means restoring the pre-upgrade dump (module migrations run at kernel start, so a schema count is no safe
  rollback test). The in-app updater answers "updated by its platform".

### 5b. One lifecycle sequence (upgrade, pause, node move)

The compose updater's own sequence, with Kubernetes supplying only fencing, termination checks and reconciliation:
1. persist a hold (a ConfigMap `hold`; the sidecar's admission, `/config` reconciliation and the build broker all refuse
   new work while it is set, across restarts and chart syncs);
2. stop the database writers and verify they are gone (namespace label inventory, no second registry);
3. upgrade only: one verified dump with roles, migrate;
4. start the held candidate, check its launcher and infrastructure, `recordOpen`;
5. clear the hold, reconcile (`/config` replay is idempotent: the desired plan and its result are kept in a ConfigMap).
The sidecar's startup probe answers on its own listeners, not the kernel's. When the sidecar cannot start (the old node
still holds `data`), the provisioner, which needs no volume, runs steps 1-2 for that namespace.

### 6. Module services, boxes and workload ownership

Every object the sidecar creates carries `aidenhq.ai/owner=host` and a generation label; one inventory by label serves
pause, upgrade quiesce, node moves and offboarding. A box pod that stays Pending past a deadline fails as a recoverable
outcome, so one unschedulable box never holds a computer slot. Node move: step 1-2 of 5b before the replacement mounts. Generation fencing, result retention,
termination, exec streams and digest resolution are ported behind the existing launcher schemas and clients. Hosted
support is published per kind (session first; then check, job, claude; then app, build, runner).


Otherwise as #3628: one shared placement plan for compose and Kubernetes (`plan`), a Deployment + Service per module
service named as on compose; each launcher kind becomes a pod on the person's node under gVisor with the same binds as
subPaths; networks become labels + Cilium policies; logs/exec/terminals via the pod APIs; image builds through the
provisioner's broker; `host_mounts` (node-exporter, cadvisor) refused, Platform's Alloy scrapes metrics instead.

### 7. Operator API: pause, kill switch, offboarding (kept, ported to core)

Platform and Security were promised (Platform doc v11, Will's scope, Security doc): pause any agent or a whole instance,
an immediate revoke-all for auto-revoke on alert, and a content-free per-agent list. A git record cannot do these in
seconds, so core keeps a small operator API, generic for any operator (not hosted-only code):

| Route (bearer `ops_key`, audited, the four legacy routes, JSON `{agent?}`) | Does |
| --- | --- |
| `POST /v1/ops/pause`, `/resume` | one agent: the revisioned `enabled` setting plus the existing work-stop; the instance: the 5b hold, all work stopped and verified; operator-owned resume restores what pause recorded |
| `POST /v1/ops/revoke-all` | sets `offboarded` (survives resume and restart; OIDC sign-in refused, so no fresh session), ends board sessions and MCP grants, runs each connection's existing disconnect before adapters stop, and returns which vendor revocations are done, pending or need the operator |
| `GET /v1/ops/agents` | key, owner, state, spend, error code and count (a closed schema; no message text) |

The instance record's `paused` stays for the durable path: the chart scales its Deployments to 0 and the provisioner
removes host-labelled workloads (the kernel is down then); offboarding is the provisioner's
`offboard` (unchanged): revoke-all, then gateway key, Slack app, secrets; data kept 30 days.

### 7b. Commitments whose shape changes (tell Platform and Security)

- Secrets: "KMS-encrypted Kubernetes Secrets per module" becomes one master key in Secret Manager (`aidenhq-u-*`, so the
  ESO exclusion, audit and PAM asks cover it) and ciphertext in Postgres. Backups now hold only ciphertext plus a volume.
- Jobs: legacy said job pods get "no secrets, volumes or service-account token". Boxes now mount subPaths of their
  owner's claim (their own workspace and run folders only), still no secrets and no token.
- Domains: `aiden-<handle>.polygon.tools`, `aiden.polygon.tools`, `aiden-auth.polygon.tools` move under
  `aidenhq.polygon.tools`; Okta redirect in devops #3158 changes; records' `domain` changes.
- Images: no Paperclip, board, apps-mcp or slack-live images; the release is the `aidenhq` image plus gate, postgres,
  computer and module images.

### 8. What changes where

| Repo | Change |
| --- | --- |
| Aiden-HQ/AidenHQ | `core/src/kube/` sidecar (updater `ApiDeps`, launcher kinds), shared placement `plan`, `deploy/helm/aidenhq` rewritten for core with `values.schema.json`, `__Host-` session cookies, Primer callback setting; delete `kernel/src/kube/`, the legacy chart and `docs/design/hosted.md`; new `docs/hosting/kubernetes.md` (operator guide) + ADR |
| aidenhq-distro | `mirror-ar.yml` reads core release manifests; `release-core.yml` dispatches it |
| 0xPolygon/primer | trusted callback pattern in config (Daryl offered) |
| dry-dock #1545 | rebase on core's chart and manifest (no paperclip/board images), new hosts, the five review items (provisioner cap, default-deny rewrite, ComputeClass serviceAccount, `requests.storage`, CI renders per cohort) |
| aidenhq-provisioner #3 | new hosts, master key added (ops key kept), `/ready` instead of `/readyz`, reserved handles |
| aidenhq-instances | schema: domain pattern |
| devops #3158 | Okta redirect `https://auth.aidenhq.polygon.tools/callback` |
| Platform doc + #wg_aiden | updated asks (after owner approval) |

Delivery: three AidenHQ PRs (chart + sidecar + session/check/job/claude; apps/builds/runner; deletions + docs can ride
the first), then distro, then the Polygon PRs in dependency order. Milestone 1: one instance (ours) on the common cluster.

### 9. Acceptance for milestone 1 (first tenant: us) and before onboarding others

First: bwrap's gvisor form inside GKE Sandbox (the kernel's module workers; if it fails, back to the owner) and tenant
isolation on the real cluster (no API, metadata, other tenants or `aiden-system`). Then: a worker cannot reach the master key, database or
socket; a live node drain with a running app and boxes; Postgres replaced on its claim; restore into a fresh
namespace from the Platform backup plus the Secret Manager key, with a saved connection decrypting; Platform logs and
metrics carrying no content; Okta sign-in via the relay; Primer connect on the real
host; Total TLS issuing a per-instance wildcard (and how long it takes); a Kargo promotion with a schema change. First tenant: click-to-create
through a successful owner turn, real Okta MFA, Primer connect, a signed Slack event. Before others: pause and
revoke-all hold through a restart; a schema-changing promotion and its recovery; restored workspace opens. GKE node
pools must be on >= 1.36.2-gke.1368000 (they were on 1.35.8).

## Left to the builder

Chart template details, quotas per person (start 24 vCPU / 48 GiB limits per #1545, requests low), test harness (in-memory
Kubernetes API for the sidecar; `helm template` + `kubeconform` in CI; a real-cluster run is the milestone, not CI).
