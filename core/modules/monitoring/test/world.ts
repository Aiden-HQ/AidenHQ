// Loads the real monitoring module beside a stand-in chief of staff, with fakes for the services it reaches
// (Prometheus over real HTTP) and the kernel's card counts.
import { CHIEF_OF_STAFF, moduleWorld } from "../../../test/module-world.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";

// `healthy`: Prometheus scrapes every target, evaluates every rule group and reads fresh textfiles; false, a target is down.
// `alerts`: what Prometheus's `/api/v1/alerts` lists, as it writes them.
// `failNext`: how many service calls reach a closed port first, as on a restart before the service resolves.
// `evalAgeMs`: how long ago the rule groups last evaluated. `laterEvalAgeMs`: a second rule group, evaluated that long ago. `staleFromMs`/`freshSinceMs`: the textfiles' mtime series read stale in between (an evaluation then saw them stale).
// `promStartedAt`: Prometheus's own process start (its runtimeinfo), which anchors the monitoring worker's startup window.
export type Fakes = { alerts: unknown[]; asked: string[]; healthy: boolean; alertsDown: boolean; failNext: number; evalAgeMs: number; laterEvalAgeMs?: number; staleFromMs: number; freshSinceMs: number; promStartedAt: number; runtimeInfoDown: boolean };
export type MonitoringWorld = HostWorld & { fakes: Fakes; stop(): void };

/** `initial`: Prometheus's state before the kernel's start-up poll, for a test of the worker's own startup. */
export async function monitoringWorld(initial: Partial<Pick<Fakes, "healthy" | "alerts" | "alertsDown" | "promStartedAt" | "runtimeInfoDown">> = {}): Promise<MonitoringWorld> {
  const fakes: Fakes = { alerts: initial.alerts ?? [], asked: [], healthy: initial.healthy ?? true, alertsDown: initial.alertsDown ?? false, failNext: 0, evalAgeMs: 0, staleFromMs: 0, freshSinceMs: 0, promStartedAt: initial.promStartedAt ?? Date.now() - 10 * 60_000, runtimeInfoDown: initial.runtimeInfoDown ?? false };
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      fakes.asked.push(`${url.pathname}${url.search}`);
      const now = new Date().toISOString();
      if (url.pathname === "/api/v1/targets") return Response.json({ status: "success", data: { activeTargets: [{ labels: { job: "node" }, health: fakes.healthy ? "up" : "down", lastScrape: now }, { labels: { job: "cadvisor" }, health: "up", lastScrape: now }] } });
      if (url.pathname === "/api/v1/alerts") return fakes.alertsDown ? new Response("down", { status: 500 }) :  Response.json({ status: "success", data: { alerts: fakes.alerts } });
      if (url.pathname === "/api/v1/status/runtimeinfo") return fakes.runtimeInfoDown ? new Response("down", { status: 500 }) : Response.json({ status: "success", data: { startTime: new Date(fakes.promStartedAt).toISOString() } });
      if (url.pathname === "/api/v1/rules") return Response.json({ status: "success", data: { groups: [{ name: "host", lastEvaluation: new Date(Date.now() - fakes.evalAgeMs).toISOString(), rules: [{ health: "ok" }] }, ...(fakes.laterEvalAgeMs === undefined ? [] : [{ name: "services", lastEvaluation: new Date(Date.now() - fakes.laterEvalAgeMs).toISOString(), rules: [{ health: "ok" }] }])] } });
      if (url.pathname === "/api/v1/query") {
        const q = url.searchParams.get("query") ?? "";
        // The updater's two textfiles 20 s old; any other query has no series.
        const at = Number(url.searchParams.get("time") ?? Date.now() / 1000) * 1000;
        const value = q.startsWith("time() - max(node_textfile_mtime_seconds") ? (at >= fakes.staleFromMs && at < fakes.freshSinceMs ? "400" : "20") : undefined;
        return Response.json({ status: "success", data: { resultType: "vector", result: value === undefined ? [] : [{ metric: {}, value: [Date.now() / 1000, value] }] } });
      }
      return new Response("no", { status: 404 });
    },
  });
  let h: HostWorld;
  try {
    h = await moduleWorld({
      module: "monitoring",
      stubs: { "chief-of-staff": CHIEF_OF_STAFF },
      // As an owner has it after turning it on: a module that starts off isn't run by a first start.
      edit: { "manifest.yaml": (t) => t.replace("opt_in: true\n", "") },
      serviceUrl: () => {
        if (fakes.failNext > 0) {
          fakes.failNext -= 1;
          return "http://127.0.0.1:9/";
        }
        return `http://127.0.0.1:${server.port}`;
      },
    });
  } catch (e) {
    server.stop(true);
    throw e;
  }
  // The kernel's own start-up poll of the alerts source runs once the account sync has: a test that moves the module's state by hand waits for it to end.
  try {
    await until("the start-up poll of the alerts source has run", async () => {
      const r = await h.q("select count(*) filter (where runs > 0)::int as polled, count(*) filter (where live_run is not null)::int as running from core.source_scopes");
      return r[0]?.polled >= 1 && r[0]?.running === 0;
    }, 20_000);
  } catch (e) {
    server.stop(true);
    await h.close();
    throw e;
  }
  return Object.assign(h, { fakes, stop: () => void server.stop(true) });
}
