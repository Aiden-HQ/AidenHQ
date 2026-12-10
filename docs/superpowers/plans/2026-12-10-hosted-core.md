# Hosted AidenHQ on core: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Polygon's hosted AidenHQ runs core on GKE, one install per person, through the same upgrade engine as every
self-hosted install.

**Architecture:** A Helm-owned `host` pod runs the existing updater (`core/src/updater/run.ts` engine, `createApi`) with a
Kubernetes `Host` (`kubeHost`) and serves the launcher protocol with a Kubernetes `Runtime`. It renders Postgres, kernel,
gate, module services, boxes and apps as Kubernetes objects, as it renders compose on a server. Helm owns only what never
changes with a release (claims, the host Deployment, RBAC, NetworkPolicies, the board route, quota). Polygon specifics
are values.

**Tech Stack:** TypeScript on Bun, `@kubernetes/client-node` (pinned, 7-day age rule), Helm 3, kubeconform, Argo CD
ApplicationSet, Kargo, GKE Sandbox (gVisor ComputeClass), Cilium.

**Spec:** `docs/superpowers/specs/2026-12-10-hosted-core-design.md`

## Global Constraints

- Meet `engineering-standards`. Local Codex review before each push. `core/test/kube/` is added to `core/package.json`'s
  `test` script; Task 1 also runs the existing `test:sandbox` launcher suite.
- One install per person: namespace and release `aidenhq-<handle>`.
- Hosts: board `<handle>.aidenhq.polygon.tools`, apps `<app>.<handle>.aidenhq.polygon.tools`, provisioner
  `aidenhq.polygon.tools`, Okta relay `auth.aidenhq.polygon.tools/callback`. Reserved handles: `auth`, `www`, `api`,
  `admin`, `status`. Each DNS label ≤ 63 characters.
- Only the `host` pod mounts a Kubernetes token (projected); every other pod `automountServiceAccountToken: false`.
  Tenant service accounts never write NetworkPolicies (dry-dock admission); the chart owns them.
- Claims: `data` (RWO, 50Gi default, `helm.sh/resource-policy: keep`) and `pg` (RWO). Every `data` consumer has required
  pod affinity to the host pod's node; every tenant pod on the `aiden-sandbox` (gVisor) class. No `fsGroup` anywhere; folders prepared with explicit owners.
- Every host-created object: labels `aidenhq.ai/owner=host`, `aidenhq.ai/gen=<n>`; images rewritten to the
  `registry.prefix` value and pinned by digest.
- Updater transport: `AIDENHQ_UPDATER_URL` + `AIDENHQ_UPDATER_KEY_FILE` (bearer), beside the launcher's existing
  `AIDENHQ_LAUNCHER_URL` + `AIDENHQ_LAUNCHER_KEY_FILE`.
- Holds: independent `operator` and `upgrade` holds, each cleared only by its owner with a revision check. Instance
  pause/resume live on the host's private API (the kernel forwards); per-agent pause in the kernel.
- `host`: one replica, `Recreate`, a Lease; mutations check the Lease epoch and store `resourceVersion`; readiness =
  process up; release health = `GET /release`.
- Metrics: `GET /metrics` on `kernel:9464`, bearer `metrics_key`, never on a public route.
- Box pod Pending deadline: 5 minutes, then a recoverable failure; its result is written before the pod is deleted.
- Operator routes (bearer `ops_key`), one wire schema in a shared JSON fixture tested in both repos: `POST /v1/ops/pause
  {agent?}`, `POST /v1/ops/resume {agent?}`, `POST /v1/ops/revoke-all` → `{ steps: { [account]: "ok" | "pending" |
  "operator" } }` (empty `steps` = nothing to revoke), `GET /v1/ops/agents` → array.
- Primer callback setting `primer_callback: loopback | board` (default `loopback`).
- GKE node pools ≥ `1.36.2-gke.1368000`.

## Review Focus

- A pause arriving during an upgrade's reopen: the operator hold wins, nothing restarts until resume. (Task 3.)
- The host's node disappears with the gate still mounting `data`: the provisioner clears every consumer and the host
  resumes on the new node without manual action. (Task 3 + Task 10.)
- The host restarts mid-apply of module services: the replay gives the same objects and result. (Task 4.)
- A cookie an app sets for `.<handle>.aidenhq.polygon.tools` named like the board session: ignored. (Task 5.)
- An app hostname with a label over 63 characters: refused at publish with a reason. (Task 7.)

---

## Lane A, AidenHQ PR 1: the Kubernetes host

### Task 1: Launcher `Runtime` seam and structured launch inputs (no behaviour change)

**Files:** Create `core/launcher/runtime.ts`. Modify `core/launcher/api.ts` (`controlServer(cfg: Config, runtime: string)`
becomes `controlServer(cfg: Config, rt: Runtime)`), `core/launcher/main.ts`, `core/launcher/docker.ts`,
`core/launcher/kinds.ts` (`runArgs` split into `launchInputs(id, gen, spec, c): LaunchInputs` and `dockerArgs(inputs)`).
Test: the existing launcher flows stay green; `core/test/flows/launcher-runtime.test.ts`.

**Interfaces — Produces:** `type LaunchInputs = { name; image; env; binds: { source: string; target: string; readOnly:
boolean }[]; volumes; tmpfs; network; labels; user; readOnly; command; entrypoint; resources; runtimeClass }`;
`interface Runtime { start(i: LaunchInputs): Promise<void>; list(sandbox?: string): Promise<Box[]>; remove(name: string):
Promise<void>; exec(name: string, cmd: string[], o: { stdin?: boolean; tty?: boolean }): Promise<ExecStream>;
logs(name: string, o: { follow: boolean; since?: number }): AsyncIterable<string>; stats(): Promise<AppStats>;
resolveDigest(ref: string): Promise<string>; ended(): AsyncIterable<{ name: string; gen: number; exitCode: number | null }>;
disk(): Promise<{ free: number; total: number }>; stop(name: string, graceMs: number): Promise<void>; images():
Promise<string[]> }`; `LaunchInputs` also carries `workdir`, `securityOpts`, run-scoped credential files; `dockerRuntime:
Runtime`; `podName(runId): string` (valid DNS name, original id kept in an annotation). `Placement` (class, runtime
class, tolerations, node) is defined here.

- [ ] Test: a fake `Runtime` sees one `start` per `session` launch with the binds and labels `runArgs` gives today; an
  interactive exec streams both ways; a stale generation is refused.
- [ ] Move every `docker`/`boxes`/`removeBox`/`docker events` use behind `Runtime`; `dockerRuntime` wraps today's code.
- [ ] `bun test ./test/flows/ ./test/updater/` in `core/`: all pass. Commit `refactor(launcher): one Runtime seam`.

### Task 2: Kubernetes runtime for `session`, `check`, `job`, `claude`

**Files:** Create `core/src/kube/client.ts` (namespace-scoped wrapper), `core/src/kube/runtime.ts`,
`core/src/kube/pods.ts`. Test: `core/test/kube/fake-api.ts` (in-memory pods, configmaps, secrets, deployments, services,
leases, httproutes, exec/log streams), `core/test/kube/runtime.test.ts`.

**Interfaces — Produces:** `kubeRuntime(k: KubeClient, o: { node: string; runtimeClass: string; placement: Placement;
registry: string }): Runtime`; `podFor(i: LaunchInputs, o): V1Pod`.

- [ ] Tests: a `session` pod has required affinity to `o.node`, the values' runtime class and placement, `data` mounted
  only at its binds' subPaths, no token, no secret volume, the owner/gen labels; Pending past 5 minutes → deleted, run
  reported failed and recoverable; `ended()` carries gen and exit code; exec streams are interactive; `build`, `app`,
  `runner` refuse with "not on this host yet".
- [ ] Implement until green. Commit `feat(kube): session, check, job and claude boxes as pods`.

### Task 3: `kubeHost`, store, lease, `reconcile`, hold

**Files:** Create `core/src/kube/host.ts` (`Host`), `core/src/kube/store.ts` (`StateStore` on ConfigMap
`aidenhq-updater`), `core/src/kube/lease.ts`, `core/src/kube/hold.ts`, `core/src/kube/main.ts` (`aidenhq host`:
private updater API on `:8300` with bearer (incl. instance pause/resume), launcher on `:8201`, box listener
`:8200`, `/release`). Modify `core/bin/updater.ts`
(`reconcile` verb), `core/bin/aidenhq.ts` (`host` case), `core/src/updater/install.ts` and `seed.ts` (the real order: seed → Postgres → migrate →
provision → import named inputs if absent → seed hosted settings once with install authority → held kernel; replayed
whenever no release is installed; master key and Postgres login read from Secrets, never generated). Test: `core/test/kube/host.test.ts`, `core/test/kube/reconcile.test.ts`.

**Interfaces:** Consumes `runUpgrade`, `resume`, `repair`, `unfinished` (`core/src/updater/run.ts`), `createApi`
(`api.ts`). Produces `kubeHost(k, o): Host` (no-ops: `prune`, `capBuildCache`, `tidySecrets` → null,
`missingImageBytes` → 0; `pull` checks each image exists; a hosted mode checks the running host image against the manifest's `aidenhq` image instead of
`selfDigest`/`selfReplace`; the store carries its own format version; `migrate`, `dump`, `restoreDump` run as pods on the right claims and `migrationEnded`/`restoreEnded`
watch them); `hold.set(owner, reason): Promise<number>`, `hold.clear(owner, revision)`; `reconcile(desired:
CoreManifest)`.

- [ ] Tests: fresh namespace → seed, bootstrap Postgres, `runUpgrade` origin `install`, kernel held then opened, ready;
  desired release ahead → the upgrade runs quiesce → verified dump with roles → migrate → `heldChecks` → open; a crash
  after each phase resumes to the same end; an older image meeting a newer state file exits non-zero without acting;
  `/release` is 200 only when settled, phase `good`, running = desired,
  every object reconciled and the board's `/ready` matches release and install id; an operator hold set during reopen survives the
  upgrade's clear; resume after a full instance pause works with the kernel down; a settled tenant whose host moved
  node reconciles its recorded generation onto the new node; a Lease taken over mid-mutation stops the old host's
  writes; a restore after open pins the target and is not reapplied by the next reconcile; `lastConfig` survives a host
  restart and the kernel reads it from `/status`; `/release` stays non-200 after a failed module rollout; while held, launches, `/config` and builds are refused; `/update` refuses before `202`
  ("updated by its platform"); an owner's edited setting is not re-seeded.
- [ ] Implement until green. Commit `feat(kube): the updater as the Kubernetes host`.

### Task 4: Module services through one placement plan

**Files:** Create `core/src/updater/plan.ts` (the checks and derivations in `renderCompose`, `renderModuleServices`,
adapters, `placeModuleServices` and `vaultFiles`, including `foreign_hold`), `core/src/kube/services.ts`. Modify
`compose.ts`, `module-services.ts` to call `plan`. Test: `core/test/updater/*` green; `core/test/kube/services.test.ts`.

- [ ] Tests: the same `Config` gives the same services on both hosts (names, ports, aliases, vault files, holds);
  replay after a restart mid-apply converges to the same objects and result; a failed apply restores the last good
  revision's objects; the plan ConfigMap holds no secret value; service credentials come from the host's in-memory
  volume; `host_mounts` refused by name.
- [ ] Implement until green. Commit `feat(kube): module services on Kubernetes`.

### Task 5: Kernel changes

**Files:** Modify `core/src/lifecycle/updater-client.ts` (`httpCall(url, keyFile)`), `core/src/lifecycle/kernel.ts` (pick the
HTTP or socket client at the `socketClient(...)` call site), `core/src/lifecycle/updates.ts` (platform-managed releases:
no discovery or filing; status, alerts and incident polling kept), `core/src/modhost/credentials.ts` (a disconnect keeps
encrypted retry material until the vendor revocation is terminal), Better Auth cookie config and `core/src/board/auth-routes.ts` (`__Host-` names
over https at issue, read, handoff, clear), `core/src/board/http.ts` (exact Origin on cookie-authenticated mutations),
`core/src/modhost/signin.ts` + `core/src/board/start.ts` (one setting-aware Primer redirect resolver),
`core/modules/primer/manifest.yaml`. Create `core/src/ops/routes.ts`, `core/src/ops/metrics.ts`. Test:
`core/test/flows/board-auth.test.ts`, `core/modules/primer/test/signin-route.test.ts`, `core/test/flows/ops.test.ts`.

- [ ] Tests: the kernel reaches the updater over HTTP with the key and is refused without it; over https the session
  cookie is `__Host-…`, a planted unprefixed cookie is ignored, handoff and logout work, http loopback still signs in;
  a cross-origin cookie POST is refused; `primer_callback: board` registers `https://<board>/primer/callback` from both
  call sites; pause `{agent}` stops that agent and resume restores only what pause recorded; revoke-all fences new access
  (OIDC sign-in refused), revokes every user and connection account while adapters run, returns per connection `done |
  pending | operator`, survives resume and restart; a vendor timeout then restart retries the revocation; `/v1/ops/agents` and `/metrics` contain no free text and
  `/metrics` answers only on 9464 with the key.
- [ ] Implement until green. Commit `feat(core): hosted transport, sign-in hardening, Primer callback, operator and metrics routes`.

### Task 6: Chart and docs

**Files:** Create `deploy/helm/core/` (Chart.yaml, `values.schema.json` as the contract, values.yaml, templates: claims,
host Deployment + Service + ServiceAccount + Role + RoleBinding, NetworkPolicies for every edge, board HTTPRoute, quota, NOTES.txt),
`deploy/helm/core/tests/render.sh`, `docs/hosting/kubernetes.md`, `docs/adr/00NN-hosted-on-core.md`. Modify
`docs/operations.md`, `.github/workflows/ci.yml` (job `helm-core`). The legacy chart and `kernel/src/kube/` stay while
the legacy line ships.

- [ ] `render.sh`: `helm template` with `tests/values-polygon.yaml` through `kubeconform -strict`; asserts no `fsGroup`,
  claims kept, the token only in `host`, the board route to `kernel:3000`, policies for 3130 (ingress only), 3131 (apps
  to the gate), 3132 (canary), 9464 reachable from the monitoring namespace only, `paused: true`
  sets an operator hold at start.
- [ ] Write the chart and docs; run `render.sh` and `bun test`. Commit `feat(hosted): core chart and operator guide`.

## Lane B, AidenHQ PR 2 (after PR 1): apps, builds, runners

### Task 7: `app`, app builds, `build`, `runner`

**Files:** `core/src/kube/apps.ts` (Deployment + Service + exact-host HTTPRoute per app generation, hosts from the one
derivation in `core/src/settings/host-apply.ts` and `gateTable()`), `core/src/kube/builds.ts` (broker client
`POST /v1/builds/uploads`, `POST /v1/builds`, `GET /v1/builds/<id>`, projected token audience `aidenhq-builds` bound to
the host's ServiceAccount; job id and image reference persisted across retries), `core/launcher/appbuild.ts`
(`/app-builds/:id` through the broker; `AppBuildView.ready` carries the pullable reference), the gate's 3131/3132 callers recognised by pod
label + policy instead of Docker ranges, one stable HTTPRoute per hostname from one hostname set (defaults, shares, My
Apps). Tests: `core/test/kube/apps.test.ts`, `builds.test.ts`.

- [ ] Tests: all three gate doors across an app generation change; source commit → broker build → running app at `<app>.<handle>.<domain>` via `gate:3130`; a lost submission
  response resumes the same job; a label over 63 characters is refused; previews stay off; a host outside the tenant is
  refused; runner pods use the release's runner image.
- [ ] Implement until green. Commit `feat(kube): apps, builds and runners`.

### Task 7b: Build broker change (provisioner, alongside Lane B)

- [ ] Admit the host ServiceAccount (and its Cilium edges both ways); an idempotent submission key bound to tenant and
  inputs; lookup after an uncertain response; carry Dockerfile, target and build-arg options. Test a lost response
  across broker and host restarts.

## Lane C, aidenhq-distro (parallel to Lane A)

### Task 8: Core releases reach Artifact Registry

**Files:** `.github/workflows/mirror-ar.yml` (read `core/releases/core-<name>.json`, mirror ghcr images and the pinned
upstream images by digest), `.github/workflows/release-core.yml` (dispatch it at publication).
- [ ] With repo vars unset: succeeds and skips. On a test release: every manifest digest exists in AR. Commit
  `feat(release): mirror core releases to Artifact Registry`.

## Lane D, Polygon repos (after Lane A merges; live apps need Lane B in a graduated, mirrored release)

### Task 9: dry-dock #1545 on core

**Files:** `source/devtools/aidenhq/` (every tenant pod on `aiden-sandbox`; Alloy scrape on `kernel:9464` with the
metrics key and its event allowlist; chart from the product repo at the release manifest's `kernel` commit,
`deploy/helm/core`; values: `release`, `registry.prefix`, hosts, placement), `kargo/projects/devtools/aidenhq.yaml`
(Warehouse follows distro `core/stable.json`; honours required stops; promotes manifest + verified AR digests + chart
commit together; a stage is healthy on the host's `/healthz` plus an external smoke), ApplicationSet, policies (board
route to `kernel:3000`, app routes from the host to `gate:3130`, `/slack/events` to `kernel:3000`; admission allows the
host ServiceAccount to create Deployments, Services and the tenant's own HTTPRoutes).
- [ ] The five review items: provisioner cap 400 vCPU / 1,600 GB; default-deny isolating both directions; no
  `nodePoolConfig.serviceAccount`; `requests.storage: 100Gi`; CI renders `us`, `canary`, `everyone`.
- [ ] Claude + Codex review against dry-dock conventions; push; mark ready only after the Platform correction is posted.

### Task 10: Provisioner, instances, Okta

**Files:** provisioner `src/handle.ts` (hosts, reserved handles, label lengths), master key create-if-absent, `/healthz`
wait for ready + the per-instance certificate; relay: verify core's signed `state` (full https origin, `relay_key`),
active canonical board, forward to `/auth/oidc/callback`, no query strings in logs; the shared ops wire schema; offboard
order revoke-all → pause → gateway key → Slack app → secrets; node-move rescue (scale host-owned Deployments to 0, wait for
the claim to detach); `__Host-` cookies and an exact-Origin check on `POST /create`; wildcard DNS record created at
create, removed at offboard; create waits for a TLS handshake on a real nested app host. `aidenhq-instances` `scripts/validate.sh` (domain pattern). devops #3158 (redirect
`https://auth.aidenhq.polygon.tools/callback`, sign-in `https://aidenhq.polygon.tools/auth/callback`).
- [ ] Tests per changed step, including relay state produced by core itself; Claude + Codex review; push.

### Task 11: Primer trusted callback

- [ ] Daryl's change if he confirms; else a PR to `0xPolygon/primer`: registration admitted only for
  `^https://[a-z0-9-]+\.aidenhq\.polygon\.tools/primer/callback$` and an active instance; exact comparison per client.

## Milestone 1 (our instance on the common cluster)

- [ ] Before rollout is committed: node pools ≥ 1.36.2-gke.1368000; bwrap's gvisor form under the real ComputeClass; a
  module worker cannot reach the master key, database or updater; isolation from a box, an app and a worker (no
  Kubernetes API, metadata, other tenants or `aiden-system`); any failure goes back to the owner.
- [ ] Wildcard DNS for the instance created; TLS checked on a real app host before create reports ready.
- [ ] Click-to-create → owner turn → Okta MFA → Primer connect → a signed Slack event.
- [ ] Before canary: a live node drain with an app and boxes; Postgres replaced; a schema-changing promotion and a failed
  one recovered; restore into a fresh namespace with the master key, a workspace opening and a saved connection
  decrypting; pause and revoke-all through a restart; `/v1/metrics` and Platform logs content-free.
