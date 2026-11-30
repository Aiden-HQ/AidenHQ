// The intake service on :8105: settles every item the log brings in code (rules.ts), keeps the judgment queue (judgment.ts),
// owes the kernel its writes through one outbox (effects.ts), learns rules (learn.ts), serves the `intake` connection
// (tools.ts, Intake's page) and the `intake.rule` executor. GET /status answers the queue's numbers only.
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { kernelJwks, verifyCaller } from "@aidenhq/sdk/caller";
import { kernelClient } from "@aidenhq/sdk/kernel-client";
import { mcp as mcpClient } from "@aidenhq/sdk/tools-client";
import { serveExecutor } from "@aidenhq/sdk/executor";
import { createMcp, pageHtml, serveMcp } from "@aidenhq/sdk/module-mcp";
import { drain } from "./effects.ts";
import { createJudgment } from "./judgment.ts";
import { corrections, proposeLearned, ruleExecutor } from "./learn.ts";
import { createReader, lookback, lookbackRuns } from "./reader.ts";
import { BUILTIN, type Ctx } from "./rules.ts";
import { openStore, type Match } from "./store.ts";
import { intakeTools } from "./tools.ts";

const env = process.env;
const file = (p: string | undefined) => { try { return p ? readFileSync(p, "utf8").trim() : ""; } catch { return ""; } };
const log = (msg: string, f?: Record<string, unknown>) => console.log(new Date().toISOString(), msg, JSON.stringify(f ?? {}));
const kernelUrl = env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130";
// The token file is read on every call: the vault may write it after the service starts.
const kernel = { call: (m: string, p: string, b?: unknown) => kernelClient(kernelUrl, file(env.INTAKE_TOKEN_FILE)).call(m, p, b) };
// A source's replay can take minutes.
/** A tool of another connection, called through the kernel's proxy with Intake's own token (module.yaml `calls:`). */
const tool = async (connection: string, name: string, args: Record<string, unknown>) => {
  const { message } = await mcpClient({ url: (c: string) => `${kernelUrl.replace(/\/$/, "")}/c/${encodeURIComponent(c)}/mcp`, headers: { authorization: `Bearer ${file(env.INTAKE_TOKEN_FILE)}` } })
    .request(connection, "tools/call", { name, arguments: args }, { signal: AbortSignal.timeout(60_000), tool: name });
  // A tool's error may be passing (a rate limit) or for good: the outbox retries it a few times, then drops it (effects.ts).
  if (message.error || message.result?.isError) throw new Error(`${connection}.${name}: ${String(message.error?.message ?? JSON.stringify(message.result?.content ?? "")).slice(0, 200)}`);
  return message.result;
};
const slow = { call: (m: string, p: string, b?: unknown) => kernelClient(kernelUrl, file(env.INTAKE_TOKEN_FILE), { timeoutMs: 20 * 60_000 }).call(m, p, b) };
const now = () => Date.now();
const store = openStore(env.INTAKE_DB ?? "/data/intake.db");
const judgment = createJudgment(store);

// The builtin rules and the other modules' `intake.rules` contributions (config/points/intake.json), restated at every start.
store.tx(() => {
  for (const b of BUILTIN) store.putRule({ origin: "builtin", ...b }, now());
  store.keepRules("builtin", BUILTIN.map((b) => b.source));
  const points = env.INTAKE_POINTS_FILE ?? "/points.json";
  const contributed = (existsSync(points) ? JSON.parse(readFileSync(points, "utf8")).rules ?? [] : []) as { module: string; match: Match; action: string }[];
  const sources = contributed.map((r, i) => { const source = `module:${r.module}:${i}`; store.putRule({ origin: "module", match: r.match, action: r.action, source }, now()); return source; });
  store.keepRules("module", sources);
});

// Intake's own agent (the one holding ROLE) and whom it may hand items to (the kernel's directory: `delegates` by the kernel's one
// rule, and each agent's readable event connections). Routing in code needs both; the task then goes to that agent's id.
const ROLE = "intake-judge";
let team: { self?: string; delegates: Set<string>; ids: Record<string, string>; reads: Record<string, string[]> } = { delegates: new Set(), ids: {}, reads: {} };
async function loadTeam() {
  const agents = (await kernel.call("GET", "/v1/agents")).agents as Record<string, { key?: string; roles?: string[]; delegates?: string[]; connections?: string[] }>;
  const self = Object.entries(agents).find(([, a]) => (a.roles ?? []).includes(ROLE));
  team = {
    self: self?.[0], delegates: new Set(self?.[1].delegates ?? []),
    ids: Object.fromEntries(Object.entries(agents).filter(([, a]) => a.key).map(([id, a]) => [a.key!, id])),
    reads: Object.fromEntries(Object.values(agents).filter((a) => a.key && a.connections).map((a) => [a.key!, a.connections!])),
  };
}
const ctx = (): Ctx => ({ rules: store.rules(), marker: store.marker, canRoute: (agent, connection) => team.delegates.has(team.ids[agent] ?? "") && (team.reads[agent] ?? []).includes(connection) });

async function holder(): Promise<string> {
  const had = store.get("holder");
  if (had) return had;
  const t = await kernel.call("POST", "/v1/tasks", { title: "Intake: learned rules", description: "Holds Intake's learned-rule proposals. Each is checked by the AI reviewer before it applies; the owner sees and can undo every rule on Intake's page. It is filed quiet on purpose and wakes nobody.", role: ROLE, source: "intake:rules", quiet: true });
  store.set("holder", String(t.id));
  return String(t.id);
}

type ReaderRow = { reader?: string; routine?: string; after?: number; paused?: boolean; replays?: string[] };
const readerRows = async (): Promise<ReaderRow[]> => ((await kernel.call("GET", "/v1/events/readers").catch(() => ({ readers: [] }))) as { readers?: ReaderRow[] }).readers ?? [];
/** The judgment routine's reader row: where its cursor is, and whether the routine is paused (the digest never runs then). */
async function judgeReader(): Promise<{ after?: number; paused?: boolean }> {
  const r = (await readerRows()).find((x) => x.routine === "intake-judgment");
  return { after: r?.after, paused: r?.paused };
}
/** The sources Intake's own reader reads that can replay a gap (the kernel's reader row). */
const replayable = async () => (await readerRows()).find((x) => x.reader === "module:intake:*")?.replays ?? [];

/**
 * The open tasks the agent filed before (today's markers: gmail:, slack:, telegram:, whatsapp:) become the conversations'
 * open tasks, so they carry over: a later message is noted on them, a removed label closes them. Read at every start.
 */
async function rebuildMarkers() {
  for (const family of ["gmail:", "slack:", "telegram:", "whatsapp:"]) {
    const { tasks } = (await kernel.call("GET", `/v1/tasks?source=${encodeURIComponent(family)}`)) as { tasks: { id: string; source: string }[] };
    store.tx(() => {
      for (const t of tasks) {
        const convs = [t.source.replace(/^gmail:label:/, "gmail:"), ...(t.source.startsWith("slack:pin:") ? [t.source.replace(/^slack:pin:/, "slack:")] : [])];
        for (const conv of new Set(convs)) if (!store.marker(conv)?.open) store.putMarker({ conv, task: t.id }, now());
      }
    });
  }
}

const status = () => ({ ...judgment.status(now()), lookback: lookbackRuns(store), rules: store.rules().length, today: store.counts(new Date().toISOString().slice(0, 10)) });
const reader = createReader({ kernel, store, ctx, now, log });
const kick = async () => { await drain(kernel, store, { now, log, logged: judgment.logged, agentId: (key) => team.ids[key], tool }); };

void (async () => {
  let last = 0, rebuilt = false;
  for (;;) {
    try {
      if (!team.self) await loadTeam().catch((e) => log("directory not read yet", { err: String(e.message).slice(0, 200) }));
      // Before the first page where it can: a failure here never holds the log back.
      if (!rebuilt) rebuilt = await rebuildMarkers().then(() => true, (e) => (log("open tasks not read yet; retried", { err: String(e.message).slice(0, 200) }), false));
      await reader.tick();
      judgment.cut(now());
      await kick();
      if (now() - last > 60_000) {
        last = now();
        const r = await judgeReader();
        judgment.sweep(now(), r.after);
        judgment.digest(now(), r.paused);
        await corrections(kernel, store, now(), log).catch((e) => log("facts not read", { err: String(e.message).slice(0, 200) }));
        await proposeLearned(kernel, store, now(), holder, log);
        await loadTeam().catch(() => {});
        store.prune(now());
        await kick();
      }
    } catch (e) { log("intake pass failed; retried", { err: String((e as Error)?.message ?? e).slice(0, 200) }); }
    await new Promise((r) => setTimeout(r, 5000));
  }
})();

const jwks = kernelJwks(`${kernelUrl}/v1/jwks`);
const mcp = serveMcp(createMcp("intake", intakeTools({ store, judgment, now, status, lookback: async (days) => lookback(slow, store, days, now(), log, await replayable()) }), [{ uri: "ui://intake/page", html: pageHtml(new URL("./", import.meta.url)) }]),
  () => file(env.INTAKE_SERVICE_KEY_FILE), (req) => verifyCaller(req, jwks, "intake"));
const executor = serveExecutor(ruleExecutor(store, now), { key: file(env.INTAKE_SERVICE_KEY_FILE), kernelUrl, log });

createServer(async (req, res) => {
  if (await mcp(req, res) || await executor(req, res)) return;
  // Unauthenticated: numbers only. Who wrote what (senders, links) is served only through the authenticated tools.
  if (req.method === "GET" && req.url === "/status") { const { pending, offered, oldest_at, digested_today } = status() as Record<string, unknown>; return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pending, offered, oldest_at, digested_today })); }
  res.writeHead(req.url === "/healthz" ? 200 : 404).end();
}).listen(8105, "0.0.0.0", () => log("intake listening", { port: 8105 }));
