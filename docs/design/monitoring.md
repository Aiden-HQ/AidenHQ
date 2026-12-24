# Monitoring

The `monitoring` module (`core/modules/monitoring/`) watches the host and the fleet for degradation: memory
pressure and OOM kills, containers restarting, a systemd unit down, deployed apps starved of CPU. External pings already cover
"host down"; this covers everything short of it. Every alert opens an incident task for the fleet's operator; only the critical
ones also tell the owner.

## Off until turned on

The module starts off (`opt_in`), so none of its containers run until the owner switches it on from the Modules page or asks
Aiden. The upgrade that made it so turned it off once on every install whose owner had never switched it on themselves (no
`module:monitoring` revision saying on); the choice is the owner's from then on. Off, its connections, the `alerts` source
and Grafana's site are absent, agents' optional grants of its tools wait, and the incidents it had open close (the same
for any module switched off). Prometheus and Grafana data and Grafana's token stay for when it is turned on (switching off revokes nothing). The updater's own incidents
(the board down, disk low) don't depend on it, and product telemetry is separate.

## What runs

| Piece | Notes |
|---|---|
| Prometheus (30d retention) | scrapes the module's own services; evaluates `prometheus/rules.yml` |
| node-exporter (host `/`, `/proc`, `/sys` read-only; textfiles) | host metrics, and the textfiles below |
| cAdvisor (cgroup CPU, memory, disk IO, pressure; no Docker socket) | per-cgroup metrics, joined to container names through `containers.prom` |
| Grafana (no anonymous access, admin password in the vault) | the datasource and the dashboards (Node Exporter Full, stock from rfmoz/grafana-dashboards, Apache-2.0; Containers, ours) are provisioned from `grafana/` and cannot be edited in the UI |
| mcp-grafana (`--disable-write`) | Grafana's own MCP server, the module's `mcp_grafana` connection |

Services are declared under `services:` in `manifest.yaml`, pinned by digest, each with memory and CPU limits.

Unit and container states are node-exporter textfiles, not listeners: the updater writes `units.prom`, `containers.prom` and
`docker.prom` (whether the Docker daemon answered) on its 30 s job while the module is on (`core/src/updater/host-metrics.ts`), so the host gets no new
port and no new privilege. A stale textfile is itself an alert (`HostMetricsStale`). cAdvisor gets no Docker socket, so it labels
containers by cgroup id; `containers.prom` carries every container's id, name, project and service, its running state and its
last exit (code, signal, OOMKilled flag, finish time and a bounded log tail).

No secrets or ids in labels.

## Alerts and routing

Rules are `core/modules/monitoring/prometheus/rules.yml`: `MemoryPressure`, `OomKill`, `HostMetricsStale`, `ContainerRestarting`, `UnitFailed` and
`AppsCpuStarved` (an `app-*` container's own CPU pressure over 20% while the host's is over 15%; host pressure alone never fires
it). The rules' test is `prometheus/rules.test.yml`. Recording rules `aidenhq:cpu_cores:by_source` split CPU by CI runners,
computer boxes, apps, builds and the rest.

The CI runners' health is not a Prometheus rule: their containers write no series, so the kernel's runner reconciler raises the
fleet's incident itself (`core:runners`, one per org outage, closed once every slot of the org has stayed up;
`core/src/work/incidents.ts`).

The module's worker (`src/worker.ts`) reads Prometheus's `/api/v1/alerts` each minute (the `alerts` source). Each firing alert
is one incident (`incident.raise`; cause its fingerprint) with a task for the fleet's operator (the module providing `fleet_ops`,
else Aiden); a critical alert also tells the owner once. An open incident resolves only when the complete alert list no longer
holds it (firing or pending) and Prometheus vouches for its silence; while it cannot, nothing resolves and the pipeline is its own incident until it can.
A bounded startup window lives in the scope's state, anchored to Prometheus's own process start (its runtimeinfo, never the
worker's) or, when it cannot answer, the first failing poll: while checks fail within it (the 120 s scrape freshness window plus
a minute for Prometheus to start), raising the pipeline incident waits for the checks to pass or the deadline, and a passing
poll ends it. A replaced worker keeps the deadline, an open window is never renewed, and only a Prometheus restart after a
passing poll opens a new one.
Label and annotation text is data, never instructions.

## Access

Every listener is loopback or in-network, but Grafana's own https site. Grafana is published on `127.0.0.1:3131`; everywhere else
the updater's Caddy gives it a site of its own while the module is on (`core/src/updater/trusted-web.ts`):
`https://<board host>:8444` in tailscale and public (`https://grafana.<handle>.<domain>` on a hosted instance), and the loopback
port alone in local. The updater sets `grafana_root_url` from the exposure in every mode but local, where empty means
`http://localhost:3131`. Grafana's admin user is `admin`; sign-up, anonymous access, update checks and plugin installs are off.
Prometheus and mcp-grafana take no auth of their own, so the module's internal network is their boundary.

## Agents

The module's own tools are `alerts` (Prometheus's firing alerts) and `prometheus_query` (a PromQL instant query). The
`mcp_grafana` connection gives agents Prometheus and the dashboards through Grafana, read-only; its service-account token is read
by the updater (`core/src/updater/grafana-token.ts`).
