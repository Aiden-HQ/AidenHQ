import { timingSafeEqual } from "node:crypto";
import { STATES, type AgentRow } from "./agents.ts";
import { log } from "../kinds/index.ts";

/** Prometheus text of the agents: the opaque key, an enumerated state and error code, run counts and spend, nothing a person wrote. */
function metricsText(agents: AgentRow[]): string {
  const out: string[] = [];
  const family = (name: string, help: string, lines: string[]) => out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...lines);
  family("aidenhq_agent_state", "1 for the state an agent is in.", agents.flatMap((a) => STATES.map((s) => `aidenhq_agent_state{agent="${a.key}",state="${s}"} ${a.state === s ? 1 : 0}`)));
  family("aidenhq_agent_runs", "Runs started in the last 24 hours.", agents.map((a) => `aidenhq_agent_runs{agent="${a.key}"} ${a.runs}`));
  family("aidenhq_agent_errors", "Failed or refused runs in the last 24 hours, by the last one's code.", agents.map((a) => `aidenhq_agent_errors{agent="${a.key}",code="${a.error_code}"} ${a.error_count}`));
  family("aidenhq_agent_spend_usd", "Spend today.", agents.map((a) => `aidenhq_agent_spend_usd{agent="${a.key}"} ${a.spend_usd}`));
  return `${out.join("\n")}\n`;
}

/** Whether a request carries `Authorization: Bearer <key>`; a missing key authorizes nothing. */
export function bearerIs(req: Request, key: string | undefined): boolean {
  if (!key) return false;
  const given = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * `GET /metrics` on its own listener (default 9464), never the board's: a platform's scraper reaches it inside the cluster and no
 * route publishes it. It opens only while the vault holds a `metrics_key`; the key is read on each request, so a rotation needs no restart.
 */
export function startMetrics(o: { port: number; hostname?: string; key: () => string | undefined; read: () => Promise<AgentRow[]> }): { port: number; stop(): Promise<void> } | undefined {
  if (!o.key()) return undefined;
  const server = Bun.serve({
    port: o.port,
    hostname: o.hostname ?? "0.0.0.0",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "GET" || url.pathname !== "/metrics") return new Response("not found", { status: 404 });
      if (!bearerIs(req, o.key())) return new Response("the metrics key is required", { status: 401 });
      try {
        return new Response(metricsText(await o.read()), { headers: { "content-type": "text/plain; version=0.0.4", "cache-control": "no-store" } });
      } catch (err) {
        log("error", "metrics", "reading the agents failed", err);
        return new Response("unavailable", { status: 503 });
      }
    },
  });
  return { port: server.port ?? o.port, stop: async () => void (await server.stop(true)) };
}
