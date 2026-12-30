# Hosting core on Kubernetes

One install per person: one namespace (`aidenhq-<handle>`), one release, one `data` disk. The chart
(`deploy/helm/core`) owns what never changes with a release; the **host** pod renders the rest. Decision: ADR 0033.

## What runs

| Object | Owner | What |
| --- | --- | --- |
| claims `data`, `pg` | chart (kept on uninstall) | `data` is the server layout (`/var/lib/aidenhq`); `pg` is Postgres alone |
| `host` Deployment + Service | chart | `aidenhq host`: the updater's engine (`core/src/updater/run.ts`) with a Kubernetes `Host` (`core/src/kube/host.ts`), its private API, the launcher |
| Role, ServiceAccount `host` | chart | the only Kubernetes token in the namespace; this namespace only |
| NetworkPolicies, board HTTPRoute, quota | chart | `networkPolicies.enabled: false` when the platform brings its own; `networkPolicies.moduleNetworks` lists the modules whose services reach each other (`aidenhq.ai/net`) |
| Postgres, kernel, gate, module services | host | rendered from the same plan compose writes (`core/src/updater/compose.ts`), labelled `aidenhq.ai/owner=host` |
| box pods (session, check, job, claude, runner) | host's launcher (`core/src/kube/launcher.ts`: the launcher's own control and box servers) | `core/src/kube/runtime.ts`; a runner pod runs the release's `ci-runner` image, its start file in a Secret of its own; the launcher's image and host scans are not on this host yet: a scan reports both as not inventoried and still covers its repository; no box starts while the instance is held |
| volumes | host's launcher | `core/src/kube/volumes.ts`: an agent's workspace and the shared package cache are folders under `volumes/` on `data`. A trim, the cache's cap and a file written into or removed from a workspace each run as a one-shot pod of the box's image and user that mounts that one folder (and the file, read-only): no capability, token or network, ten minutes at most (one for a file), none while the instance is held. The host removes a workspace itself once no running pod mounts it |
| apps | host's launcher | `core/src/kube/apps.ts`: each generation one Deployment and one Service `app--<run>-g<gen>` (the gate's table names it); a start stops the serving generation and keeps it at zero replicas for a restore; secrets are the generation's own Secret; `/data` and compose volumes are folders under `apps/<run>/` on `data`, removed with the app. One-service apps only: an app with compose services beside its main one is refused. A `user` given by name (`node`, `app:app`) is read once per image digest by a short pod of the app's own image (`id`, `getent`; gVisor, no token, no volumes, 60 s) and kept in the host's state; the Deployment runs as that uid and gid, and a name the image does not know is refused. A pulled image's tag is resolved at its registry (`core/src/kube/registry.ts`); image VOLUMEs are not kept as volumes. A job rendering an app at its own address is refused (a static policy cannot pair one job with one app): render its shared address |
| app routes | host | `core/src/kube/routes.ts`: one HTTPRoute per hostname the gate serves (each exposed app's door, shared hosts, My apps, the module door), to `gate:3130`, on `gateway.parentRefs`; a name not exactly one label under `<handle>.<domain>`, or with a label over 63 characters, is refused with an alert; PR previews are off |
| builds | the platform's build broker (`builds.brokerUrl`) | `core/src/kube/builds.ts`: app images (`/app-builds`) are uploaded and built by the broker with the host's projected token (audience `aidenhq-builds`); `ready` names the pushed `repo@sha256:…`; a lost answer is asked again |

Every tenant pod runs on the ComputeClass in `placement.computeClass` with `placement.runtimeClass` (gVisor), with
required node affinity to the host's node (the host is the anchor; boxes mount subPaths of the same RWO disk). No pod
but the host mounts a token; no pod has an `fsGroup` (the host's init container sets each folder's owner).

Labels the platform's policies select on: `app.kubernetes.io/component` (`host`, `kernel`, `gate`, `postgres`,
`oneshot`, or a module service's name) and `aidenhq.ai/role` on the host's other pods: `job` (boxes), `app` (apps),
`canary` (a page canary's browser), `runner` (CI runners) and `volume` (a one-shot script on a named volume, which
reaches nothing: a platform rule that opens DNS to every pod must leave out `canary` and `volume`). The gate runs with `GATE_POOL=policy`: the chart's policies are
how its doors tell callers apart (3131 admits pods labelled `aidenhq.ai/app`, 3132 the kernel and `aidenhq.ai/role=canary`: a page render's or canary's browser).

## Ports

| Where | Port | Who may call |
| --- | --- | --- |
| `kernel` | 3000 | the platform Gateway (the board), the host, the gate |
| `kernel` | 9464 | the monitoring namespace (`/metrics`, bearer `metrics_key`) |
| `gate` | 3130 / 3131 / 3132 | the Gateway (visitors) / apps / the kernel and a page render's or canary's browser |
| an app | its port | the gate, the host (the kernel's requests, health), a job rendering an app; an app reaches the gate's 3131, Postgres and the internet |
| `host` | 8300 | the kernel (updater API, bearer: the host's updater key), the platform namespace (`GET /release`, `/hold`, `/resume`, `/offboard`, bearer: the instance's `ops_key`) |
| `host` | 8201, 8200 | the kernel (launcher control), boxes (box listener) |

Release health for the provisioner and Kargo:
`GET http://host.aidenhq-<handle>.svc.cluster.local:8300/release` with `Authorization: Bearer <ops_key>`: 200
`{release, settled: true}` only when the desired release is settled (`good`), every host-rendered Deployment is rolled
out and the board's `/ready` names that release; else 503 with `why`. Process readiness is
`/healthz`.

## Values

`values.schema.json` is the contract. The platform sets: `handle`, `domain`; `release.manifest` (the published core
manifest's exact bytes), `release.sha256` (its hash: the host refuses anything else) and `release.image` (that manifest's
`aidenhq` image at the registry prefix); `registry.prefix`; `placement`; `storage`; the Secret names
(fixed: `aidenhq-postgres` with `POSTGRES_USER/PASSWORD/DB`, `aidenhq-master-key` with `key`; `secrets.inputs` whose every
key is a vault name imported once (a `__` in a key becomes `/`, as a Secret key cannot hold one: `secrets__slack__slack_client_id` is the vault's `secrets/slack/slack_client_id`, where the Slack module reads it): `oidc_client_secret`, `relay_key`, `ops_key`, `metrics_key`, `openrouter_key`, the Slack app's
names); `settings` (core settings saved once with install authority, e.g. `exposure: gateway`, `login: oidc`, `oidc_*`,
`owner_email`, and official modules' own such as `slack_events: http` and `primer_platform_domain` (Primer's callback then returns to the board's own https host); an owner's later edit
is kept; with `login: oidc`, `owner_email` is the owner's account, made with them); `paused`; `gateway` (its `parentRefs` take the board's and every app's route); `builds.brokerUrl`. The host makes its own keys once (`aidenhq-host-keys`). A LimitRange gives every container
the quota's limits when it names none.

## First boot and upgrades

The host's start runs `reconcile` (`aidenhq-updater reconcile` asks the running host for one more pass, `POST /reconcile`,
under its own lock): with no release installed, the installer's order through the engine's own phases:
Postgres (bootstrap), the (empty) dump, `migrate`, then at `started` the provision of the vault files (into the host's
in-memory folder, then each pod's own Secret), the named inputs and `auth_secret` into the vault, the settings seed,
the held kernel, `open`, ready. A failed first install replays from the start at the next host start (each minute
until it settles).

A newer `release` (Argo rolls the host to the release's image) runs the same upgrade every server runs: quiesce, one
verified dump with roles (a one-shot pod on the `data` disk), migrate (in the host, one transaction), start held,
held checks, open, ready. A host killed at any phase resumes from the ConfigMap `aidenhq-updater`. A failed held kernel
rolls back: the dump is restored and the running release starts again (its pods provisioned by the newer host image
against the restored schema). A host whose image is not the desired manifest's `aidenhq` image stops before acting; one that reads a newer state format acts on nothing.
The kernel's own updates are off: `/update` answers "updated by its platform". A desired release older than the running
one is refused (a rollback is a restore of the pre-upgrade dump, by the operator).

## Pause, resume, offboarding

The kernel's instance pause forwards to the host (the kernel is stopped by it), and the platform calls the same routes with
the `ops_key` (the kernel may be down): `POST /hold {owner: "operator", reason}`
answers `{revision}` at once and then stops every Deployment but Postgres and every box; `POST /resume {owner:
"operator", revision?}` starts what runs again (even with the kernel down); `POST /offboard` records offboarding, after
which every workload, Postgres included, is stopped and nothing restarts (the claims are kept). While any hold is set, settings pushes are refused (the kernel pushes again later). `paused:
true` sets the operator hold at the host's start. An upgrade that ends while the operator's hold is set leaves
everything stopped.

## Node moves

When the host's node goes, the provisioner scales the host-owned Deployments to 0, waits for the claim to detach and lets
the host start on a new node: its start applies the recorded release again with affinity to the new node.

## Checks

`deploy/helm/core/tests/render.sh` (CI job `helm-core`) renders the chart with Polygon's values through `kubeconform
-strict` and asserts no `fsGroup`, kept claims, the token only in the host, the board route to `kernel:3000`, the
policies for 3130/3131/3132/9464/8300 (a render's or canary's browser reaching only 3132, a volume script nothing, apps their own edges), the build token and app routes' Gateway, `paused` reaching the host, gVisor and the sandbox class. The host and runtime are
tested against an in-memory Kubernetes API (`core/test/kube/`). A real-cluster run is the milestone, not CI.
