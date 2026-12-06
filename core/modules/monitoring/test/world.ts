// Loads the real monitoring module beside a stand-in chief of staff, with fakes for the services it reaches
// (Alertmanager and Prometheus over real HTTP) and the kernel's card counts.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-monitoring-"));
  cpSync(here, join(dir, "monitoring"), { recursive: true, filter: (p) => !p.includes("/test") });
  mkdirSync(join(dir, "chief-of-staff", "agents", "chief-of-staff"), { recursive: true });
  writeFileSync(join(dir, "chief-of-staff", "manifest.yaml"), "protocol: 2\nname: chief-of-staff\ntitle: Chief of staff\ndescription: A stand-in for the chief of staff.\nagents:\n  chief-of-staff: { name: Aiden }\n");
  writeFileSync(join(dir, "chief-of-staff", "agents", "chief-of-staff", "AGENTS.md"), "A stand-in agent.\n");
  return dir;
}

export type Fakes = { alerts: unknown[]; asked: string[] };
export type MonitoringWorld = HostWorld & { fakes: Fakes; stop(): void };

export async function monitoringWorld(): Promise<MonitoringWorld> {
  const fakes: Fakes = { alerts: [], asked: [] };
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      fakes.asked.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/api/v2/alerts") return Response.json(fakes.alerts);
      if (url.pathname === "/api/v1/query") return Response.json({ status: "success", data: { resultType: "vector", result: [] } });
      return new Response("no", { status: 404 });
    },
  });
  const h = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000, serviceUrl: () => `http://127.0.0.1:${server.port}` });
  const refused = h.host.registry.refused.get("monitoring");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("monitoring")) {
    server.stop(true);
    throw new Error(`monitoring did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  }
  h.host.registerOpNamespace("subscriber", z.string().min(1));
  h.host.registerOpNamespace("source", z.string().min(1));
  h.host.registerHostFn("decisions.counts", z.strictObject({}), async () => ({ pending: 2, created_today: 5, decided_today: 3 }), () => true);
  return Object.assign(h, { fakes, stop: () => void server.stop(true) });
}
