// linear-sync: the src_linear warehouse writer and Linear's source of events for the kernel's log. It reads Linear through the `linear`
// connection (the kernel's proxy, this module's own token), so it holds no Linear token and needs no second sign-in. Idles until the
// warehouse login exists and Linear is connected (a pass fails with the connector's "not connected" answer and tries again).
import { existsSync, readFileSync } from "node:fs";
import pino from "pino";
import { drainLoop, kernelEvents } from "@aidenhq/sdk/event-send";
import { outbox } from "@aidenhq/sdk/outbox";
import { openDb } from "@aidenhq/sdk/sqlite";
import { SourceStore } from "@aidenhq/sdk/source-store";
import { mcp } from "@aidenhq/sdk/tools-client";
import { CONNECTION } from "./events.js";
import { type ToolResult } from "./map.js";
import { syncLinear } from "./sync.js";

const log = pino({ level: process.env.LOG_LEVEL ?? "info", base: { svc: "linear-sync" } });
const env = process.env;
const token = () => (env.MODULE_TOKEN_FILE && existsSync(env.MODULE_TOKEN_FILE) ? readFileSync(env.MODULE_TOKEN_FILE, "utf8").trim() : "");
const kernelUrl = (env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130").replace(/\/$/, "");

const call = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
  const { message } = await mcp({ url: (c: string) => `${kernelUrl}/c/${encodeURIComponent(c)}/mcp`, headers: { authorization: `Bearer ${token()}` } })
    .request(CONNECTION, "tools/call", { name, arguments: args }, { signal: AbortSignal.timeout(60_000), tool: name });
  if (message.error) throw new Error(`${CONNECTION}.${name}: ${String(message.error.message ?? "").slice(0, 300)}`);
  return message.result as ToolResult;
};

const queue = outbox(openDb(`${env.LINEAR_DATA_DIR ?? "/data"}/linear-sync.sqlite`), "kernel");
const ev = () => kernelEvents(kernelUrl, token(), CONNECTION);
const drain = drainLoop(queue.events((body) => ev().post(body), (r) => log.warn({ id: r.id, why: r.why }, "the kernel refused an event")), { log: (m, f) => log.warn(f, m) });

const store = SourceStore.fromEnv("linear");
if (!store) log.warn("src_linear is off until the warehouse login exists");
else {
  SourceStore.schedule("src_linear sync", async () => {
    // The owner's whole connection is in scope: the kernel limits readers to the resources stated here.
    await ev().scope("*").catch(() => false);
    return store.run("linear", "issues", () => syncLinear(store, call, (e) => { queue.push(e); drain.kick(); }, log));
  }, { everyMs: 5 * 60_000, firstMs: 30_000, log });
}
// The schedule and the drain loop's timers are unref'd: this one keeps the process alive between polls.
const alive = setInterval(() => undefined, 60_000);
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { clearInterval(alive); drain.stop(); process.exit(0); });
