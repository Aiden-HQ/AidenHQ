import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { z } from "zod";
import { pingParent } from "../../src/proc/index.ts";
import { UserId, WorkspaceId } from "../../src/kinds/index.ts";
import { adapterClient } from "../../src/modhost/index.ts";
import { startCore } from "../../src/runtime/index.ts";
import { codeHostFor, localCodeHost, type AgentCalls, type AgentRuns } from "../../src/sandbox/index.ts";
import { SandboxId } from "../../src/kinds/index.ts";
import type { AttemptBody } from "../../src/work/index.ts";
import { createLifecycle, drain, migrationsDir, mountLifecycle } from "../../src/lifecycle/index.ts";
import { createLoop, loadPrompts, PROMPTS_DIR } from "../../src/loop/index.ts";
import { createModels, createOpenRouter } from "../../src/models/index.ts";
import { openStore } from "../../src/store/index.ts";
import type { Executor, ReviewHook, ToolPorts } from "../../src/writes/index.ts";
import { inStep } from "./latch.ts";
import { codePart } from "../../src/code/index.ts";
import { fileVault } from "../file-vault.ts";

// A worker process for the restart gate, started only through `startCore`. The scripted body picks its script from the
// task title; every step bumps a counter, then waits at its latch, so a kill lands inside a step.
const env = z
  .object({
    DATABASE_URL: z.string(),
    VENDOR_URL: z.string(),
    WORKER: z.string().default("w"),
    LEASE_SECONDS: z.coerce.number().default(2),
    DELIVERY_EXPIRY: z.coerce.number().default(2),
    DECISION_EXPIRY: z.coerce.number().default(3600),
    STATUS: z.enum(["", "failed"]).default(""),
    BLOCK_MS: z.coerce.number().default(0),
    ASYNC_MS: z.coerce.number().default(0),
    // Set, connection `t` is a foreign-runtime adapter at this URL, sent to through the kernel's adapter client.
    ADAPTER_URL: z.string().default(""),
    VAULT_DIR: z.string().default(""),
    WS: z.string().default(""),
    OPENROUTER_URL: z.string().default(""),
    // Set, the core starts as a kernel of this release: held until `aidenhq open --release` records its row, with the
    // lifecycle routes and a webhook door on HTTP_PORT.
    AIDENHQ_RELEASE: z.string().default(""),
    HTTP_PORT: z.coerce.number().default(0),
    DRAIN_MS: z.coerce.number().default(20_000),
    // Set, the core runs agent computers on the launcher at this URL (the sandbox gate), its listener on HTTP_PORT; `code
    // <name>` tasks run the sessions listed under that name in public.test_code.
    SANDBOX_LAUNCHER: z.string().default(""),
    SANDBOX_KEY: z.string().default(""),
    SANDBOX_BOX_URL: z.string().default(""),
    SANDBOX_IMAGE: z.string().default(""),
    SANDBOX_REPOS: z.string().default(""),
    SANDBOX_DATA: z.string().default(""),
    SANDBOX_UPSTREAM: z.string().default(""),
    SANDBOX_MODEL: z.string().default(""),
    SANDBOX_BACKSTOP_MS: z.coerce.number().default(300),
    // Set, the owner's notices run beside a module host with two channel modules: t (connection t, tool send) and t2 (tool send_b).
    NOTICES: z.enum(["", "1"]).default(""),
    // Where a notice worker keeps its module host's run and vault folders (the gate removes it).
    NOTICE_DIR: z.string().default(""),
    // The worker's clock runs this far ahead (a restart long after a kill, when every claim it held has run out).
    NOW_OFFSET_MS: z.coerce.number().default(0),
  })
  .parse(process.env);
const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 4 });
const count = async (name: string): Promise<number> =>
  z.number().parse((await pool.query("insert into public.test_counts values ($1, 1) on conflict (name) do update set n = test_counts.n + 1 returning n", [name])).rows[0]?.n);
const at = async (name: string) => {
  await count(name);
  await inStep(pool, `${env.WORKER}:${name}`);
};
const Args = z.object({ step: z.string() });

const adapter = env.ADAPTER_URL
  ? adapterClient({
      store: openStore(env.DATABASE_URL),
      ws: WorkspaceId.parse(env.WS),
      vault: fileVault(env.VAULT_DIR),
      locate: (c) => (c === "t" ? { service: "fake", url: env.ADAPTER_URL } : undefined),
    })
  : undefined;
const viaAdapter = (a: NonNullable<typeof adapter>): Executor => ({
  async execute(w) {
    const out = await a.execute(w);
    await inStep(pool, `${env.WORKER}:after-vendor:${w.tool}`);
    return out;
  },
  status: (w) => a.status(w),
});

const direct: Executor = {
  async execute(w) {
    await inStep(pool, `${env.WORKER}:after-claim:${w.tool}`);
    const res = await fetch(env.VENDOR_URL, { method: "POST", headers: { "x-effect-key": w.effectKey }, body: JSON.stringify(w.args) });
    const out = z.object({ result: z.unknown() }).parse(await res.json());
    await inStep(pool, `${env.WORKER}:after-vendor:${w.tool}`);
    return { outcome: "delivered", result: out.result };
  },
  ...(env.STATUS ? { status: async () => "failed" as const } : {}),
};
const executor = adapter ? viaAdapter(adapter) : direct;
const tools: ToolPorts = {
  prepare: async (_ref, c) => ({ args: c.args }),
  async read(_ref, c) {
    await at(Args.parse(c.args).step);
    return { kind: "ok", result: null };
  },
};

// The kernel's agent runs, bound when the core starts; a box's MCP serves no tools here (the gate's runs call none).
let runs: AgentRuns | undefined;
const noTools: AgentCalls = { tools: async () => [], listed: async () => {}, released: async () => {}, unrecorded: async () => {}, offers: async () => false, call: async () => ({ text: "no tools here", isError: true }) };
const Launched = z.union([z.object({ id: SandboxId, deadline: z.string() }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() })]);
const Exited = z.object({ exited: z.literal(true) });

const scripts: Record<string, AttemptBody> = {
  async steps5(a) {
    for (const [i, name] of ["model#1", "read#1", "model#2", "read#2", "model#3"].entries()) {
      if (name.startsWith("read")) await a.tool(name, { connection: "t", tool: "read", args: { step: name } });
      else await a.model(name, { schema: z.number(), estimateUsd: 0.01, call: async () => (await at(name), { value: i, receipt: { model: "fake", costUsd: 0.01, tokens: {} } }) });
    }
    return {};
  },
  async send(a) {
    const r = await a.tool("send", { connection: "t", tool: "send", args: { text: "hello" } });
    await a.step("after-send", () => at("after-send"));
    return { reply: JSON.stringify(r) };
  },
  async tgsend(a) {
    const r = await a.tool("send", { connection: "t", tool: "telegram_send", args: { chat_id: "42", text: "hello from the gate" } });
    return { reply: JSON.stringify(r) };
  },
  async reply(a) {
    if (!a.inputs.some((n) => z.object({ kind: z.literal("comment") }).safeParse(n.body).success)) return {};
    return { reply: JSON.stringify(await a.tool("send", { connection: "t", tool: "send", args: { text: "as asked" } })) };
  },
  async vet(a) {
    const r = await a.tool("vet", { connection: "t", tool: "vet", args: { text: "vet it" } });
    return { reply: JSON.stringify(r) };
  },
  async judge(a) {
    const r = await a.tool("judge", { connection: "t", tool: "judge", args: { text: "judge it" } });
    return { reply: JSON.stringify(r) };
  },
  async drop(a) {
    const r = await a.tool("drop", { connection: "t", tool: "drop", args: { text: "drop it" } });
    await a.step("after-send", () => at("after-send"));
    return { reply: JSON.stringify(r) };
  },
  async sendask(a) {
    await a.tool("send", { connection: "t", tool: "send", args: { text: "hello" } });
    const answer = await a.ask("q", "which one?");
    await a.step("after-ask", () => at("after-ask"));
    return { reply: JSON.stringify(answer) };
  },
  async last(a) {
    await a.step("work", () => at("work"));
    return { reply: "finished" };
  },
  async block(a) {
    await a.step("before-block", () => count("before-block"));
    await a.step("block", async () => {
      // Only the first entry blocks: the restarted worker must get through.
      if ((await count("block")) === 1 && env.BLOCK_MS) {
        await pool.query("insert into public.test_markers (name) values ('in:block')");
        Bun.sleepSync(env.BLOCK_MS);
      }
      if (env.ASYNC_MS) {
        // A heartbeat several times per lease, so a loaded machine's late timer never lets the claim lapse.
        for (let t = 0; t < env.ASYNC_MS; t += 250) {
          await Bun.sleep(250);
          await a.heartbeat();
        }
      }
    });
    await a.createTask("after", { title: "after the block", assignee: { user: UserId.parse(process.env.OWNER) } });
    return {};
  },
  // An agent run (ADR 0024) in a real computer: the prompt kept under the task's second word, launched, waited on and collected
  // as the loop's Codex body does it (codex-body.ts); how it ended is kept under that name.
  async box(a) {
    const r = runs;
    if (!r) throw new Error("no sandbox wired");
    const { rows } = await pool.query("select c.name, c.prompt, c.repos from core.tasks t join public.test_boxes c on c.name = split_part(t.title, ' ', 2) where t.id = $1", [a.task]);
    const { name, prompt, repos } = z.object({ name: z.string(), prompt: z.string(), repos: z.array(z.string()) }).parse(rows[0]);
    const ask = { prompt, fullPrompt: prompt, handbook: "# Gate\n", prefixRev: "test", model: env.SANDBOX_MODEL, effort: "high", skills: [], repos, notes: [], tools: [], catalog: { all: [], core: [] }, web: false, agentName: "Gate", provider: "openrouter" as const };
    const keep = (result: unknown) => pool.query("insert into public.test_results (task, name, result) values ($1, $2, $3) on conflict (task, name) do update set result = $3", [a.task, name, JSON.stringify(result)]);
    const step = a.gen ? `box@${a.gen}` : "box";
    const launched = Launched.parse(await a.step(`${step}:launch`, () => r.launch(a, ask, step)));
    if ("kind" in launched) return (await keep(launched), {});
    const deadline = Date.parse(launched.deadline);
    const first = await a.waitOn(launched.id, { kind: "sandbox", expiresAt: new Date(deadline + r.lateMs), schema: Exited });
    if (first === "expired" && z.boolean().parse(await a.step(`${step}:deadline`, () => r.late(a, launched.id)))) {
      await a.waitOn(`${launched.id}:late`, { kind: "sandbox", expiresAt: new Date(deadline + r.lateMs + r.stopWaitMs), schema: Exited });
    }
    await keep(await a.step(`${step}:collect`, () => r.collect(a, launched.id)));
    return {};
  },
  async intake(a) {
    for (const n of a.inputs) {
      const e = z.object({ kind: z.literal("event"), body: z.object({ text: z.string() }) }).safeParse(n.body);
      if (e.success) await a.createTask("dispatch", { title: e.data.body.text, assignee: { user: UserId.parse(process.env.OWNER) } });
    }
    return {};
  },
};

const body: AttemptBody = async (a) => {
  // A run woken to settle a write its checks could not confirm only looks: no script runs again.
  if (a.inputs.some((n) => z.object({ kind: z.literal("write.unresolved") }).safeParse(n.body).success)) return {};
  const { rows } = await pool.query("select title from core.tasks where id = $1", [a.task]);
  const script = scripts[z.string().parse(rows[0]?.title).split(" ")[0] ?? ""];
  return script ? script(a) : {};
};

// Only a test that serves a fake OpenRouter gets models: no worker reaches the real one.
const models = env.OPENROUTER_URL ? createModels({ providers: [createOpenRouter({ secret: { secret: () => "k" }, upstream: env.OPENROUTER_URL })], active: () => undefined, log: () => undefined }) : undefined;
await models?.refresh();
const reviewer: ReviewHook = (r) => {
  if (!models) throw new Error("the vet tool needs OPENROUTER_URL");
  return createLoop({ models, prompts: loadPrompts(PROMPTS_DIR), skills: () => new Map(), guides: () => new Map(), facts: () => ({ ownerName: "Owner", timezone: "UTC", timeFormat: "12h", agentsOrgs: [] }), modules: () => [], now: () => new Date(), log: () => undefined }).build({ store: core.store, billing: core.billing, attests: () => false }).review(r);
};

const sandbox = env.SANDBOX_LAUNCHER
  ? {
      launcher: { url: env.SANDBOX_LAUNCHER, key: () => env.SANDBOX_KEY, boxUrl: env.SANDBOX_BOX_URL },
      codeHost: codeHostFor({ local: localCodeHost(env.SANDBOX_REPOS) }),
      dataDir: env.SANDBOX_DATA,
      scope: { listed: (repo: string) => repo.startsWith("local/"), agentsOrgs: () => [] },
      publish: { instanceRepo: () => undefined, productRepo: () => undefined, platform: () => false, securityPrs: () => undefined },
      price: (m: string) => (m === env.SANDBOX_MODEL ? { id: m, in: 1, cachedIn: 0.1, out: 2, output: 8192 } : ("unlisted" as const)),
      openrouterKey: () => "or-key",
      ...(env.SANDBOX_UPSTREAM ? { upstream: env.SANDBOX_UPSTREAM } : {}),
      image: () => env.SANDBOX_IMAGE,
      backstopMs: env.SANDBOX_BACKSTOP_MS,
    }
  : undefined;

const stopPing = pingParent();
const lifecycle = env.AIDENHQ_RELEASE ? createLifecycle(openStore(env.DATABASE_URL), env.AIDENHQ_RELEASE, { backstopMs: 200 }) : undefined;
const core = await startCore(env.DATABASE_URL, {
  // A kernel restart resumes carried (imported) work, as the kernel does.
  parts: { ...(sandbox ? { code: codePart } : {}) },
  loop: (x) => ((runs = x.runs), { body, agentCalls: () => noTools }),
  ...(models ? { trueUp: (gen: string) => models.trueUp(gen) } : {}),
  secret: () => "test-secret-0123456789-0123456789-0123456789",
  leaseSeconds: env.LEASE_SECONDS,
  retry: { attempts: 20, baseSeconds: 0 },
  limits: () => ({ dayUsd: 100, monthUsd: 1000 }),
  executor,
  ...(env.NOTICES ? { modules: { ws: WorkspaceId.parse(env.WS), dirs: { official: new URL("../fixtures/modules/notices/", import.meta.url).pathname }, runDir: mkdtempSync(join(env.NOTICE_DIR, "run-")), vault: fileVault(mkdtempSync(join(env.NOTICE_DIR, "vault-"))) } } : {}),
  ...(env.NOW_OFFSET_MS ? { now: () => new Date(Date.now() + env.NOW_OFFSET_MS) } : {}),
  // The `judge` tool's reviewer pays for its own call through `billedCall`, then waits at a latch before its step ends;
  // the `vet` tool gets the real reviewer against OPENROUTER_URL, with the same latch after it settles.
  async review(r) {
    if (r.write.tool === "vet") {
      const v = await reviewer(r);
      await at("after-settle");
      return v;
    }
    if (r.write.tool !== "judge") return { decision: "escalate", reason: "destructive" };
    const said = await core.billing.billedCall(r.ref, "judge:review", {
      schema: z.string(),
      estimateUsd: 0.01,
      call: async () => (await count("judge-call"), { value: "fine", receipt: { model: "fake", costUsd: 0.01, tokens: {} } }),
    });
    await at("after-settle");
    return { decision: "approve", reason: said };
  },
  tools,
  decisionExpiry: env.DECISION_EXPIRY,
  deliveryExpiry: env.DELIVERY_EXPIRY,
  ...(lifecycle ? { reopen: lifecycle, http: { port: env.HTTP_PORT }, migrations: migrationsDir(process.env) } : {}),
  ...(sandbox ? { sandbox, http: { port: env.HTTP_PORT } } : {}),
});
if (lifecycle && core.http) {
  mountLifecycle(core.http, lifecycle);
  core.http.route("POST", "/webhook", () => Response.json({ ok: true }));
  lifecycle.markPrepared();
}
process.on("SIGTERM", () => {
  stopPing();
  models?.close();
  // A drain leaves a step held at a latch where it is: it resumes from the journal, so the pool is not awaited.
  if (lifecycle) void drain(core, env.DRAIN_MS).then(() => lifecycle.close()).then(() => process.exit(0));
  else void core.close().then(() => pool.end()).then(() => process.exit(0));
});
if (core.http) await pool.query("insert into public.test_markers (name) values ($1)", [`port:${env.WORKER}:${process.pid}:${core.http.port}`]);
await pool.query("insert into public.test_markers (name) values ($1)", [`ready:${env.WORKER}:${process.pid}`]);
