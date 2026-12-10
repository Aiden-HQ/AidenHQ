# ADR 0033: Hosted installs run core through the updater's own engine

Status: accepted (2026-12-10)

## Context

Polygon's hosted AidenHQ (one install per person on a shared GKE cluster) ran the legacy line (`deploy/helm/aidenhq`,
`kernel/src/kube/`, Paperclip). The owner (2026-12-10) wants it live on core directly. Core already upgrades every server
through one engine (`runUpgrade`, `resume`, `repair` over a `Host`), with its crash recovery and state machine.

## Decision

- **The updater is the host, in its own pod.** `aidenhq host` runs the engine unchanged with a Kubernetes `Host`
  (`core/src/kube/host.ts`) and serves the launcher with a Kubernetes `Runtime`. One replica with `Recreate` is the
  single writer (no leases); its state is a ConfigMap written with `resourceVersion`.
- **One plan for both hosts.** Compose and Kubernetes render the same `planCompose` output (`core/src/updater/plan.ts`);
  Kubernetes maps each service to a Deployment and Service, vault files to the pod's own Secret, paths to subPaths.
- **One disk per person** (`data`, RWO) and `pg` for Postgres; every tenant pod is pinned to the host's node under gVisor.
- **Steps that need the release image run in the host** (it runs that image): migrate, provision, open, the vault's
  inputs and the settings seed. Dump and restore run as one-shot pods with Postgres's image.
- **The chart owns only what never changes with a release**; Polygon specifics are values.

## Rejected

A sidecar in the kernel pod (its upgrade replaces the pod it runs in); Docker in a pod; Kubernetes code in the kernel; a
central operator over every tenant; kubernetes-sigs/agent-sandbox (a cluster-wide controller on a shared cluster);
`@kubernetes/client-node` (a large dependency for seven kinds in one namespace: `core/src/kube/client.ts` is a
namespace-scoped REST client behind an interface the tests fake).

## Consequences

A person's boxes cannot spill to another node; a node drain restarts the whole install on another node. The legacy chart
and `kernel/src/kube/` stay while the legacy line still ships.
