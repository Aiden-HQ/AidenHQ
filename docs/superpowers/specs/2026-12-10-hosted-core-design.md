# Hosted AidenHQ on core (Kubernetes), draft 1

Status: approved by the owner 2026-12-10 (nested app hosts, one disk per person, outreach). Revised after approval, my
call after Codex Astra's gate: sections 1, 3, 5, 5b and 7 (the host is the existing updater in its own pod, not a
sidecar in the kernel pod; first boot reuses the installer's seed; a content-free metrics route). Replaces draft PR #3628's spec (2026-12-09) and the legacy hosted path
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

### 1. Shape: the updater is the host, in its own pod

Core already runs every upgrade through one engine: `runUpgrade`, `resume` and `repair` (`core/src/updater/run.ts`) over a
`Host` interface, with `decide.ts` and the updater API (`createApi`). Hosted reuses that engine unchanged with a
Kubernetes `Host` (`kubeHost`), in a Helm-owned `host` Deployment running the `aidenhq` image. The same pod serves the
launcher protocol with a Kubernetes runtime (Section 6). So hosted and self-hosted share one upgrade path, its phases and
its crash recovery.

Ownership, one owner per object:
- Helm (dry-dock): namespace objects that never change with a release: the two claims, the `host` Deployment, its
  ServiceAccount and Role, NetworkPolicies (tenant service accounts may not write them), the ingress HTTPRoute for the
  board host, the quota.
- `host`: everything a release renders: Postgres, kernel, gate and module-service Deployments and Services, box pods, app
  workloads and their exact-host HTTPRoutes. Each carries `aidenhq.ai/owner=host`.

Kernel changes: the updater client gets a TCP transport with a bearer key (`AIDENHQ_UPDATER_URL`,
`AIDENHQ_UPDATER_KEY_FILE`; the client already takes an injected call function, the launcher already works this way;
a Unix socket across two gVisor pods is unproven); on `exposure: gateway` the kernel's own update loop is off (the
platform picks the release).

Updater changes: a `reconcile` command, the hosted entry: start Postgres, then `runUpgrade` to the release named in the
values (the Kargo promotion stands in for the kernel's review of the manifest), or `resume` an unfinished run; a
ConfigMap-backed `StateStore` and a Lease in place of `flock`; a `/healthz` readiness route that answers 200 only when
`settled`, phase `good` and the running release equals the desired one, so Argo and Kargo see "upgraded", not "pod up".
`kubeHost` no-ops: `prune`, `capBuildCache`, `tidySecrets`, `missingImageBytes` (0), `pull` (checks each image
exists); `selfDigest` returns the manifest's updater digest and `selfReplace` throws (Argo replaces the image).
An older updater image meeting newer state fails loudly (the state format is a literal), never acts on it.

Rejected: a sidecar in the kernel pod (its upgrade would replace the pod it runs in, and it re-implements the sequence);
Docker-in-pod; Kubernetes code in the kernel; a central operator for all tenants (one credential over every namespace);
kubernetes-sigs/agent-sandbox (a cluster-wide controller on a shared prod cluster, API still moving).

### 2. Storage: one disk per person, boxes on the person's node (option A of #3628)

One ReadWriteOnce claim `data` per person (50 GiB start, `balanced-ha-storage`, `resource-policy: keep`). The host,
kernel, gate, module services and every box pod mount subPaths of it in the host's own layout, with required affinity to
the `host` pod's node (the one anchor). Every tenant pod runs on the gVisor `aiden-sandbox` class, so a box and the
kernel can always share a node. Postgres gets its own claim `pg` so it can be replaced alone (#3597's failure mode) - no `fsGroup` anywhere;
a root init with only CHOWN/FOWNER prepares each folder's owner.

Why: one box contract on every host, nothing copied per turn, and the numbers fit: our own heaviest instance holds 15 GiB
of workspaces and 146 of them (a disk per task would pass the 128-per-node attach limit on one person); a turn's box is
~0.1 GiB. Cost: a person's boxes cannot spill to another node (requests stay low, limits high, nodes sized for several
people); a node drain restarts the person's whole install on another node in the same zone (like a VM reboot).
Rejected: B (ship files per turn: seconds to minutes per turn, ~1k lines of transfer code); C (Filestore: a new paid
storage dependency, agent-sandbox's Filestore path is allowlist preview); a disk per task (attach limits, the owner
called it overkill).

### 3. Secrets and first boot

First boot follows the installer's real order (`install.ts`, `host.ts` `bootstrap` and `up`), run by `reconcile`
whenever no release is installed (so a failed first install replays): seed (`auth_secret`, probe key; the Postgres
login and the master key come from Secrets, never generated into the backed-up claim), start Postgres, migrate, then
`aidenhq provision` (kernel keys, adapter bearers, gate key), the named static inputs imported into the vault if absent
(`oidc_client_secret`, `relay_key`, `ops_key`, `metrics_key`, the gateway key as `openrouter_key`, the Slack app's
credentials at the Slack module's own vault names), and the hosted settings seeded once with install authority
(`exposure: gateway`, `login: oidc`, `oidc_issuer`, `oidc_client_id`, `oidc_owner_subject`, `oidc_redirect_uri`,
`owner_email`, `primer_callback: board`, `slack_events: http`; an owner's later edit is never overwritten), then the
held kernel. The master key is `AIDENHQ_MASTER_KEY_FILE`, projected by ESO from Secret Manager
(`aidenhq-u-<handle>-master-key`, made once by the provisioner and kept through the 30-day restore period). Each other
pod's credentials are its own Secret the host writes from the vault (excluded from the backup plan), and the pod restarts
when it changes. Rotation is `aidenhq secret put` of one named key.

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
resolver for sign-in and the board UI; hosted seeds `board`. The Okta relay verifies the `state` core signs (the full
https origin, with the per-instance `relay_key`), checks the origin is an active instance's canonical board, forwards
to core's `/auth/oidc/callback`, and logs no callback query strings; the provisioner's own sign-in keeps its own route.

### 5. Releases and upgrades

- Only graduated core releases reach hosted: Kargo's Warehouse follows distro `core/stable.json`.
- distro `release-core.yml` gains the AR mirror (extend `mirror-ar.yml` to read `core/releases/`; the WIF pool pins that
  workflow, so no infra PR) so every core release's images reach Artifact Registry. dry-dock stops vendoring a tgz.
- Kargo stages us -> canary -> everyone (unchanged); it promotes one bundle (release manifest, mirrored digests, chart
  revision) after checking every artifact exists. The chart is pinned from git at the release tag at first (no OCI
  publishing dependency); every Polygon-specific choice is a value (ingress, storage, runtime, broker, secrets).
- The release reaches the updater as a value (the `host` Deployment's image and a `release` value); Argo rolls the `host`
  pod and `reconcile` runs the updater's own sequence: quiesce writers, one verified dump with roles, migrate, start the
  held kernel, `heldChecks`, open, ready. Kargo marks a stage healthy only after the `host` readiness route reports the
  desired release settled, plus an external smoke check. The manifest is verified as published (canonical registries, sha256); image
  references are rewritten to the Artifact Registry prefix only when the host renders objects, and `pull` fails closed if
  one is missing.
- After open, repair forward by default; rollback means restoring the pre-upgrade dump (`Host.restoreDump`, already in
  the engine). The kernel's in-app update answers "updated by its platform".

### 5b. Pause, node moves, health

- Instance pause and resume live on the host (its private API), because pausing stops the kernel. The kernel's
  `/v1/ops/pause|resume` for the instance forward there; per-agent pause stays in the kernel. The record's `paused`
  sets the same operator hold at the host's start. Holds: independent `operator` and `upgrade` holds, each cleared only by
  its owner with a revision check; while any hold is set the launcher, `/config` and builds refuse new work, and the host
  quiesces through `Host.quiesce` and records what to restart. `offboarded` is kept in the host's store (outside the
  database an upgrade might restore) and checked before any reopen or restart.
- Single writer: `host` is one replica, `Recreate`, holding a Lease; every mutation checks the Lease epoch and the store's
  `resourceVersion`, and migration and restore pods carry the epoch and attempt so a successor observes them before
  retrying. The host checks its own running image against the manifest's `aidenhq` image (a hosted mode, not a faked
  `selfDigest`); the hosted store has its own format version, and an older host stops before any mutation.
- Node move: the host is the anchor. When its node is gone, the provisioner (which needs no volume) scales the
  host-owned Deployments to 0, waits for the claim to detach, and lets the host start on a new node; the host's start
  reconciles the recorded generation onto its node even when the run is already settled.
- Health: the host's Service stays reachable whenever the process answers (readiness = process up), so the kernel can
  reach the launcher and updater during an upgrade. Release health is a separate route, `/release`, reporting the desired
  release settled, every desired object reconciled, and the board's `/ready` matching the release and install id; Kargo
  and the provisioner read that, plus an external smoke.
- Restore after open is the updater's own restore verb under the same lock, with the recovery target pinned so the next
  reconcile does not reapply the failed release until the platform promotes again.

### 6. Module services, boxes and workload ownership

Every object the host creates carries `aidenhq.ai/owner=host` and a generation label; one inventory by label serves
pause, upgrade quiesce, node moves and offboarding. The launcher keeps its HTTP protocol; its Docker calls move behind a
`Runtime` interface (Docker and Kubernetes implementations), and it builds pods from structured launch inputs instead of
`docker run` arguments. Interactive streams (terminals, the Claude box) use the pod exec API's streams. The gate
recognises app and canary callers by pod labels and NetworkPolicy (its 3131 and 3132 listeners accept only those pods)
instead of Docker address ranges. One stable HTTPRoute per app hostname, from one hostname set (defaults, shares, My
Apps). App builds need a broker change: admit the host's identity, an idempotent submission key, lookup after an
uncertain response, and the existing Dockerfile, target and build-arg options. A box pod that stays Pending past a deadline fails as a recoverable
outcome, so one unschedulable box never holds a computer slot. Generation fencing, result retention,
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
| `GET /metrics` on its own internal listener `kernel:9464` (bearer `metrics_key`, never routed publicly) | Prometheus text, content-free: opaque agent key, enumerated state and error codes, runs, spend; core has no metrics listener today; Alloy's scrape and event allowlist move to it |

The instance record's `paused` stays for the durable path: the chart scales its Deployments to 0 and the provisioner
removes host-labelled workloads (the kernel is down then); offboarding is the provisioner's
`offboard`, in this order: revoke-all while adapters still run (new access fenced at once, every user and connection
account revoked, retryable or manual outcomes recorded), then pause, then gateway key, Slack app, secrets; data kept 30
days and restorable. One wire schema for the four routes, shared by the kernel and the provisioner's client and tested at
both ends.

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
| Aiden-HQ/AidenHQ | `core/src/kube/` (`kubeHost`, ConfigMap store, Lease, launcher Kubernetes runtime), updater `reconcile` and readiness route, TCP updater transport, shared placement `plan`, a new core chart `deploy/helm/core` with `values.schema.json`, `__Host-` cookies, Origin checks, Primer callback setting, operator and metrics routes; new `docs/hosting/kubernetes.md` + ADR. The legacy chart, `kernel/src/kube/` and `docs/design/hosted.md` stay while the legacy line still ships from `kernel/` and go with it |
| aidenhq-distro | `mirror-ar.yml` reads core release manifests; `release-core.yml` dispatches it |
| 0xPolygon/primer | trusted callback pattern in config (Daryl offered) |
| dry-dock #1545 | rebase on core's chart and manifest (no paperclip/board images), new hosts, the five review items (provisioner cap, default-deny rewrite, ComputeClass serviceAccount, `requests.storage`, CI renders per cohort) |
| aidenhq-provisioner #3 | new hosts, master key added (ops key kept), `/ready` instead of `/readyz`, reserved handles |
| aidenhq-instances | schema: domain pattern |
| devops #3158 | Okta redirect `https://auth.aidenhq.polygon.tools/callback` |
| Platform doc + #wg_aiden | updated asks (after owner approval) |

Delivery: two AidenHQ PRs (host + chart + session/check/job/claude + kernel changes; apps/builds/runner), then distro, then the Polygon PRs in dependency order. Milestone 1: one instance (ours) on the common cluster.

### 9. Acceptance for milestone 1 (first tenant: us) and before onboarding others

First: bwrap's gvisor form inside GKE Sandbox (the kernel's module workers; if it fails, back to the owner) and tenant
isolation on the real cluster: no Kubernetes API from any pod but `host` (only its Role), no metadata server, no other
tenant or `aiden-system`, checked from a box, an app and a module worker. Then: a worker cannot reach the master key, database or
socket; a live node drain with a running app and boxes; Postgres replaced on its claim; restore into a fresh
namespace from the Platform backup plus the Secret Manager key, with a saved connection decrypting; Platform logs and
metrics carrying no content; Okta sign-in via the relay; Primer connect on the real
host; Total TLS issuing a per-instance wildcard (and how long it takes); a Kargo promotion with a schema change. First tenant: click-to-create
through a successful owner turn, real Okta MFA, Primer connect, a signed Slack event. Before others: pause and
revoke-all hold through a restart; a schema-changing promotion and its recovery; restored workspace opens. GKE node
pools must be on >= 1.36.2-gke.1368000 (they were on 1.35.8).

## Left to the builder

Chart template details, quotas per person (start 24 vCPU / 48 GiB limits per #1545, requests low), test harness (in-memory
Kubernetes API for `kubeHost` and the runtime; `helm template` + `kubeconform` in CI; a real-cluster run is the milestone, not CI).
