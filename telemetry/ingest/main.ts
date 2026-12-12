// The ingest process: env in, Bun.serve out. Run by telemetry/deploy/compose.yaml.
import { MAX_BYTES } from "../../core/src/kinds/telemetry.ts";
import { clickhouse } from "./clickhouse.ts";
import { createIngest } from "./server.ts";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`ingest: ${k} is not set`);
  return v;
};
const ch = clickhouse({ url: process.env.CLICKHOUSE_URL ?? "http://clickhouse:8123/", user: "ingest", password: need("CLICKHOUSE_INGEST_PASSWORD") });
const blocked = new Set((process.env.BLOCKED_INSTALLS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const app = createIngest({ insert: ch.insert, healthy: ch.healthy, now: Date.now, blocked });
const server = Bun.serve({ port: 8080, maxRequestBodySize: MAX_BYTES + 1024, fetch: app.fetch });
console.log(`ingest: listening on ${server.port}`);
