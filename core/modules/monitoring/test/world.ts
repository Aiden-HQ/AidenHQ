// Loads the real monitoring module beside a stand-in chief of staff, with fakes for the services it reaches
// (Alertmanager and Prometheus over real HTTP) and the kernel's card counts.
import { CHIEF_OF_STAFF, moduleWorld } from "../../../test/module-world.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";

// `healthy`: Prometheus scrapes every target, evaluates every rule group and reads fresh textfiles; false, a target is down.
// `firing`: the label sets Prometheus itself fires now (`/api/v1/alerts`), whatever Alertmanager holds.
export type Fakes = { alerts: unknown[]; asked: string[]; healthy: boolean; firing: Record<string, string>[] };
export type MonitoringWorld = HostWorld & { fakes: Fakes; stop(): void };

export async function monitoringWorld(): Promise<MonitoringWorld> {
  const fakes: Fakes = { alerts: [], asked: [], healthy: true, firing: [] };
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      fakes.asked.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/api/v2/alerts") return Response.json(fakes.alerts);
      const now = new Date().toISOString();
      if (url.pathname === "/api/v1/targets") return Response.json({ status: "success", data: { activeTargets: [{ labels: { job: "node" }, health: fakes.healthy ? "up" : "down", lastScrape: now }, { labels: { job: "cadvisor" }, health: "up", lastScrape: now }] } });
      if (url.pathname === "/api/v1/alerts") return Response.json({ status: "success", data: { alerts: fakes.firing.map((labels) => ({ labels, state: "firing" })) } });
      if (url.pathname === "/api/v1/rules") return Response.json({ status: "success", data: { groups: [{ name: "host", lastEvaluation: now, rules: [{ health: "ok" }] }] } });
      if (url.pathname === "/api/v1/query") {
        const q = url.searchParams.get("query") ?? "";
        // One Alertmanager, no send errors, and the updater's two textfiles 20 s old; any other query has no series.
        const value = q === "prometheus_notifications_alertmanagers_discovered" ? "1" : q.startsWith("sum(increase(prometheus_notifications_errors_total") ? "0" : q.startsWith("time() - max(node_textfile_mtime_seconds") ? "20" : undefined;
        return Response.json({ status: "success", data: { resultType: "vector", result: value === undefined ? [] : [{ metric: {}, value: [Date.now() / 1000, value] }] } });
      }
      return new Response("no", { status: 404 });
    },
  });
  let h: HostWorld;
  try {
    h = await moduleWorld({ module: "monitoring", stubs: { "chief-of-staff": CHIEF_OF_STAFF }, serviceUrl: () => `http://127.0.0.1:${server.port}` });
  } catch (e) {
    server.stop(true);
    throw e;
  }
  // The kernel's own start-up poll of the alerts source runs once the account sync has: a test that moves the module's state by hand waits for it to end.
  try {
    await until("the start-up poll of the alerts source has run", async () => {
      const r = await h.q("select count(*) filter (where state not in ('completed', 'failed', 'cancelled'))::int as open, count(*) filter (where task_name = 'source')::int as polls from absurd.t_runs");
      return r[0]?.polls >= 1 && r[0]?.open === 0;
    }, 20_000);
  } catch (e) {
    server.stop(true);
    await h.close();
    throw e;
  }
  return Object.assign(h, { fakes, stop: () => void server.stop(true) });
}
