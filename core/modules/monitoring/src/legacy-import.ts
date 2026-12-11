// Monitoring's cutover import (phase 8 Task 7): everything under the legacy `data/modules/monitoring/` is the runtime state of
// the three services (Prometheus's series, Alertmanager's silences and notification log (the old release's), Grafana's database). The new module
// keeps none of it: alerts are read live from Prometheus and each firing one is raised as the fleet's incident by its
// fingerprint, so nothing is carried and the services start from the release's own provisioning.
import { legacyImport } from "@aidenhq/core-sdk";

export const MONITORING_DIR = "data/modules/monitoring/";

export default legacyImport("monitoring", async () => ({
  counts: {},
  dropped: [
    { table: "prometheus", why: "time series of the host and the fleet; the new Prometheus scrapes them again from the cutover on" },
    { table: "alertmanager", why: "silences and the notification log of the old routing; an alert still firing is raised again as an incident by its fingerprint, one task while it fires" },
    { table: "grafana", why: "dashboards, datasources and alert rules are provisioned from the release's module folder; a new Grafana starts with no service-account token, and the updater makes a Viewer token through Grafana's API as soon as it is up, so MCP reads work again with nothing for the owner to do" },
  ],
}));
