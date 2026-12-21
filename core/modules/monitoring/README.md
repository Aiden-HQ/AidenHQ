# Monitoring

## What it does

Watches this server and the fleet's agents through Prometheus and Grafana. Prometheus scrapes the module's own services — itself,
node-exporter and cAdvisor — every 30 s. node-exporter and cAdvisor read host and per-container metrics through read-only host
mounts of `/`, `/proc` and `/sys`; node-exporter also reads the updater's `units.prom` and `containers.prom` textfiles.

Prometheus evaluates the rules in `prometheus/rules.yml` every 30 s: `MemoryPressure`, `OomKill`, `HostMetricsStale`,
`ContainerRestarting`, `UnitFailed` and `AppsCpuStarved`, plus recording rules that split host CPU by source.

Each firing alert opens one fleet incident: a task for the Fleet Steward, or Aiden when the Fleet Steward is off. It closes only
when Prometheus vouches that the alert has cleared — every scrape target up and recently scraped, every rule group healthy and
evaluated, and both host textfiles fresh. A critical alert also sends the owner a one-line notice. When Prometheus cannot vouch,
the module raises its own pipeline incident and holds alerts open until it can. After Prometheus starts, a failing poll defers
that pipeline incident until the checks pass or a deadline (the 120 s freshness window plus a minute for Prometheus to start)
passes; the window lives in the scope's state and is anchored to Prometheus's own start (or the first failing poll when it
cannot answer), so a replaced worker keeps the deadline, an open window is never renewed, and a Prometheus restart after the
checks pass opens a new one.

## Connections

- `monitoring` — the module's worker: `alerts` returns the firing alerts and `prometheus_query` runs one PromQL instant query.
- `mcp_grafana` — read-only Grafana MCP, started with `--disable-write`: Prometheus queries and the Grafana dashboards.

No owner credential is needed for either.

## Settings

- `mcp_grafana_url` — Local Grafana MCP address; defaults to the kernel's address for the `mcp-grafana` service on the module
  network.
- `grafana_root_url` — Grafana address for its links; the updater sets it from the exposure, and in local mode empty means
  `http://localhost:3131`.

## Services

The release places five containers:

- `prometheus` — scrapes itself, node-exporter and cAdvisor, evaluates the rules, and keeps a 30-day TSDB at `/prometheus`.
- `node-exporter` — host metrics through its read-only host mounts and the updater's textfiles.
- `cadvisor` — per-container cgroup CPU, memory, disk I/O and pressure, through read-only `/proc` and `/sys` mounts.
- `grafana` — provisioned with the Prometheus datasource and the host and container dashboards.
- `mcp-grafana` — the MCP server behind `mcp_grafana`.

Grafana's published loopback port and admin password file are set by the release/updater, not in the manifest.

## How it runs

The module worker's `alerts` source (`src/worker.ts`) polls Prometheus's `/api/v1/alerts` every 60 s. It keys each incident on
the alert's label-set fingerprint (Prometheus's own), raises one incident per firing alert, resolves an open incident only on
positive evidence, and keeps delivery receipts for 21 days.
