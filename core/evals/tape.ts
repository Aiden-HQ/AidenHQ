import { canonicalJson } from "@aidenhq/core-sdk";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { z } from "zod";
import { Actor as ActorSchema, AgentId, AttemptId, inputValidator, TaskId, UserId, WorkspaceId, type Actor } from "../src/kinds/index.ts";
import { createLoop, loadPrompts, PROMPTS_DIR } from "../src/loop/index.ts";
import type { SkillIndex, Vault } from "../src/modhost/index.ts";
import { EMBEDDING_MODEL, type Models } from "../src/models/index.ts";
import { startCore } from "../src/runtime/index.ts";
import { appsPart } from "../src/apps/index.ts";
import { boardPart } from "../src/board/index.ts";
import { indexTask, search } from "../src/search/index.ts";
import { codePart } from "../src/code/index.ts";
import { migrate, openStore } from "../src/store/index.ts";
import { assign, comment, createAgent, createTask, enqueue, type W } from "../src/work/index.ts";
import type { Executor, ToolPorts, ToolResult } from "../src/writes/index.ts";
import type { AgentCalls } from "../src/sandbox/index.ts";
import { action, changes, ownComment, resultOf, toolName, type Call, type EvalCase, type Tool, type Who } from "./cases.ts";
import type { ShippedAgent } from "./schemas.ts";
import type { CodexEval } from "./codex.ts";

// A recorded run replayed: the real loop on a disposable Postgres through `startCore`, its agent a Codex turn in a box. A
// connection call is answered with what the recorded run was answered for the same tool and arguments, a write is recorded as
// an outcome and never sent, and anything the record lacks is a miss. Core tools run for real on the replay's tasks.

const migrations = new URL("../migrations/", import.meta.url);
// A run boots a box and Codex before its first model call.
const QUIET_MS = 30 * 60_000;

/** One disposable database per replay, copied from a template migrated once per process. */
export function evalDatabases(adminUrl: string) {
  const urlFor = (name: string) => {
    const u = new URL(adminUrl);
    u.pathname = `/${name}`;
    return u.toString();
  };
  const admin = async <T>(fn: (c: pg.Client) => Promise<T>) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      await c.query("select pg_advisory_lock(7204118003)");
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  let template: Promise<string> | undefined;
  const build = () =>
    admin(async (c) => {
      const hash = createHash("sha256");
      for (const f of readdirSync(migrations).sort()) hash.update(f).update(readFileSync(new URL(f, migrations)));
      const name = `core_eval_tpl_${hash.digest("hex").slice(0, 12)}`;
      if ((await c.query("select 1 from pg_database where datname = $1", [name])).rowCount) return name;
      const building = `core_eval_bld_${randomBytes(4).toString("hex")}`;
      await c.query(`create database ${building}`);
      const store = openStore(urlFor(building), { role: "owner" });
      try {
        await migrate(store, migrations);
      } finally {
        await store.close();
      }
      await c.query(`alter database ${building} rename to ${name}`);
      return name;
    });
  return {
    async create(): Promise<{ url: string; drop(): Promise<void> }> {
      template ??= build();
      const tpl = await template;
      const name = `core_eval_${randomBytes(6).toString("hex")}`;
      await admin((c) => c.query(`create database ${name} template ${tpl}`));
      return { url: urlFor(name), drop: () => admin((c) => c.query(`drop database if exists ${name} with (force)`)).then(() => undefined) };
    },
  };
}

// `result`: a live module's answer, which says what of the write it took.
export type Recorded = { connection: string; tool: string; args: unknown; result?: unknown };

/**
 * The recorded answers of a run, by tool and arguments (as the tool's schema reads them): a call gets the recordings of the same
 * call in order, the last again once they are used up; any other call has none.
 */
export function answers(calls: readonly Call[], tools: readonly Tool[]): (connection: string, tool: string, args: unknown) => ToolResult | undefined {
  const byName = new Map(tools.map((t) => [toolName(t), t]));
  const key = (name: string, args: unknown) => {
    const t = byName.get(name);
    const v = t ? inputValidator(t.schema) : undefined;
    const parsed = v && !("unreadable" in v) ? v.safeParse(args) : undefined;
    return `${name}\0${canonicalJson(parsed?.success ? parsed.data : args)}`;
  };
  const recorded = new Map<string, Call[]>();
  for (const c of calls) {
    if (c.connection === null) continue;
    const k = key(`${c.connection}.${c.tool}`, c.args);
    recorded.set(k, [...(recorded.get(k) ?? []), c]);
  }
  const used = new Map<string, number>();
  return (connection, tool, args) => {
    const k = key(`${connection}.${tool}`, args);
    const list = recorded.get(k);
    const t = byName.get(`${connection}.${tool}`);
    if (!list?.length || !t) return undefined;
    const n = used.get(k) ?? 0;
    used.set(k, n + 1);
    const c = list[Math.min(n, list.length - 1)];
    return c && resultOf(c.text, c.is_error, t);
  };
}


// What a module adds to the recorded-task eval of its own agents' runs (registered in `modules.ts`). A module that has one is
// scored on its own terms: its capture reads what the scoring needs beside the run's record (the module's rows the run acted
// on, the owner's corrections since), its code runs for real in the replay's world, and it scores the replays.

export type Q = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

/** A window of one agent's cases replayed in one world, in recorded order: each case's run, and the world's tasks and alerts around it. */
export type Window = {
  runs: Replay[];
  // The tasks as they stood before the first case, as each case began (its found tasks in) and after it (by case id), and at the end.
  start: TaskState[];
  before: Record<string, TaskState[]>;
  after: Record<string, TaskState[]>;
  end: TaskState[];
  // The owner alerts each case's run raised, and what the live module observed of its own rows after each case.
  alerts: Record<string, number>;
  own: Record<string, unknown>;
};

/** One blind judgment of an item: today's outcome against the new one, as the pairwise judge reads them. */
type ItemJudge = (x: { id: string; work: string; today: string; now: string }) => Promise<{ winner: "new" | "today" | "tie" } | undefined>;

export type ModuleEval = {
  module: string;
  /**
   * At capture, read only: what the module keeps beside the run for its scoring (`own` on the case), and the tasks the run
   * found through the module's own reads, captured as its core calls' are.
   */
  capture(q: Q, ws: string, run: { attempt: string; started: Date; ended: Date | null; calls: readonly Call[] }): Promise<{ own: unknown; tasks: number[] }>;
  /** The module's connections, served by its own code in the replay (every other connection stays recorded). */
  connections: readonly string[];
  /** Before a case's inputs come: the module's own rows as the run found them, written as the database's owner. */
  seed(q: Q, c: EvalCase): Promise<void>;
  /** True once the module owes nothing for what the run decided (its filings are in the core). */
  idle(q: Q): Promise<boolean>;
  /** After a case: what the module's own rows say it decided, for its scoring. */
  observe(q: Q, c: EvalCase): Promise<unknown>;
  /** The report's score, from two replays of the window (the second for noise), an item judge and the window's coverage. */
  score(x: { cases: readonly EvalCase[]; windows: readonly [Window, Window]; judge: ItemJudge; concurrency: number; coverage: number }): Promise<{ score: Record<string, unknown> & { verdict: string; failed: string[] }; days: number; unscored: number; detail: Record<string, unknown> }>;
};

type CaseRun = {
  id: string;
  final?: string;
  writes: Recorded[];
  // Calls no recording answered, by `<connection>.<tool>`.
  misses: string[];
  attempts: string[];
  ended: { state: string; why: string | null }[];
  // Every call the box made, as the judge names it.
  actions: string[];
  calls: number;
  usd: number;
  input: number;
  cached: number;
  fixed: boolean;
  failed?: string;
  toolMs?: number[];
};
export type Replay = CaseRun & { delegated: string[]; effects: string[] };

/**
 * A task as the replay's world held it after a case: its markers (filings among them), assignee (`owner`, an agent's key, or
 * none), status and comment count. `seeded`: a task the world was seeded with, open or closed then; `run`: the case in which
 * the replay filed it.
 */
export type TaskState = { number: number; status: string; assignee: string; markers: string[]; comments: number; seeded?: "open" | "closed"; run?: string };

/** A module run for real in the replay (`modules.ts`): the folder it loads from (`liveRoot`) and the module's own hooks. */
type LiveModule = Pick<ModuleEval, "module" | "connections" | "seed" | "idle" | "observe"> & { root: string; bundleDir: string };

type ReplayDeps = {
  models: Models;
  databases: ReturnType<typeof evalDatabases>;
  skills: SkillIndex;
  // `{ openrouter: { model, effort } }`: the model under test, or the default role pick when unset.
  model?: { model: string; effort: string };
  // The agent as its module ships it (handbook, instance rules, skills) and every module's prompts: what the replay runs.
  // Unset (an agent no module ships), its recorded handbook and skills run.
  shipped?: ShippedAgent;
  prompts?: readonly { module: string; id: string; text: string; applies: Record<string, unknown>; first: boolean }[];
  modules?: readonly string[];
  // The install's product and instance repositories, named in the facts line.
  repos?: { product?: string; instance?: string };
  // The agent's module, run for real: its connections are served by its code, never by the recording.
  live?: LiveModule;
  codex: CodexEval;
  log(msg: string, fields?: Record<string, unknown>): void;
};

// A failed call's row may carry no token counts.
const SpendRow = z.object({ step: z.string(), cost: z.number().nullable(), tokens: z.looseObject({ input: z.number().optional(), cached: z.number().optional() }).nullable() });

const LiveManifest = z.looseObject({ requires: z.array(z.string()).optional(), agents: z.record(z.string(), z.looseObject({ reports_to: z.string().optional() })).optional(), contributes: z.record(z.string(), z.unknown()).optional() });

/**
 * The folder a live module loads from in a replay: the module as it ships, a stand-in for each module it requires and for each
 * agent its agents report to, and every shipped module's contributions to its points (their source names and rules), with
 * nothing else of those modules: their connections stay the recording's.
 */
export function liveRoot(modulesDir: string, module: string): string {
  const dir = mkdtempSync(join(tmpdir(), `eval-live-${module}-`));
  cpSync(join(modulesDir, module), join(dir, module), { recursive: true, filter: (p) => !p.includes("/test") });
  const read = (m: string) => LiveManifest.parse(Bun.YAML.parse(readFileSync(join(modulesDir, m, "manifest.yaml"), "utf8")) ?? {});
  const own = read(module);
  const stubs = new Map<string, Record<string, unknown>>();
  for (const r of own.requires ?? []) stubs.set(r, {});
  const leads = [...new Set(Object.values(own.agents ?? {}).flatMap((a) => (a.reports_to ? [a.reports_to] : [])))].filter((k) => !own.agents?.[k]);
  if (leads.length) stubs.set("eval-team", { agents: Object.fromEntries(leads.map((k) => [k, { name: k }])) });
  for (const m of readdirSync(modulesDir)) {
    if (m === module || !existsSync(join(modulesDir, m, "manifest.yaml"))) continue;
    const mine = Object.entries(read(m).contributes ?? {}).filter(([k]) => k.replace(/\?$/, "").startsWith(`${module}.`));
    // Under a name of its own: a stand-in named as the module would stand for all of it (the points it declares, its connections).
    if (mine.length) stubs.set(`eval-${m}`, { contributes: Object.fromEntries(mine) });
  }
  for (const [name, body] of stubs) {
    mkdirSync(join(dir, name), { recursive: true });
    // JSON is YAML: the manifest as one object.
    writeFileSync(join(dir, name, "manifest.yaml"), JSON.stringify({ protocol: 2, version: "1.0.0", core: "^2.0.0", name, title: name, description: `A stand-in for the ${name} module in a replay.`, ...body }));
    const agents = z.record(z.string(), z.unknown()).catch({}).parse(body.agents);
    for (const a of Object.keys(agents)) {
      mkdirSync(join(dir, name, "agents", a), { recursive: true });
      writeFileSync(join(dir, name, "agents", a, "AGENTS.md"), "A stand-in agent.\n");
    }
  }
  return dir;
}

/** A vault in memory: the replay's module host reads its own keys from it and holds no credentials. */
function memVault(): Vault {
  const m = new Map([
    ["agent_token_key", randomBytes(24).toString("hex")],
    ["send_auth_key", randomBytes(24).toString("hex")],
  ]);
  return { get: (n) => m.get(n), put: async (n, v) => void m.set(n, v), remove: async (n) => void m.delete(n), list: () => [...m.keys()] };
}

/**
 * One replay world for a window of cases: a fresh database seeded with the tasks they found as they stood (a task one of
 * them filed during the window only as the replay files it), the team, and, when the agent's module runs live, that module.
 * `run` replays one case's inputs on it; cases run in recorded order on the state the earlier ones left.
 */
export async function openReplay(d: ReplayDeps, cases: readonly EvalCase[]) {
  const first = cases[0];
  if (!first) throw new Error("replay: no case");
  const db = await d.databases.create();
  const ws = WorkspaceId.parse(randomUUID());
  const owner = openStore(db.url, { role: "owner" });
  const user = await (async () => {
    await owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
    const id = UserId.parse((await owner.pool.query("insert into core.users (workspace_id, email, name, role) values ($1, 'owner@eval.test', $2, 'owner') returning id", [ws, first.ownerName])).rows[0].id);
    // A timed wake the agent sets is an outcome, never run: the render clock is the recorded moment while the engine's is
    // now, so a wake "in 30 minutes" would fire at once and the agent would loop on its own reminders.
    await owner.pool.query(`
      create table public.eval_wakes (like core.wakes);
      grant select on public.eval_wakes to aidenhq_app;
      create function public.eval_hold_wake() returns trigger language plpgsql security definer set search_path = pg_catalog as $$
        begin insert into public.eval_wakes select (new).*; return null; end $$;
      create trigger eval_hold_wake before insert on core.wakes for each row execute function public.eval_hold_wake();`);
    return id;
  })().catch(async (e: unknown) => {
    await owner.close();
    await db.drop();
    throw e;
  });
  // The case being replayed: its record answers the connection calls, its moment is the render's clock.
  let cur = first;
  let answer = answers(cur.calls, cur.tools);
  let tools = new Map(cur.tools.map((t) => [toolName(t), t]));
  let run: { writes: Recorded[]; misses: string[]; actions: string[]; done: string[] } = { writes: [], misses: [], actions: [], done: [] };
  const live = new Set(d.live?.connections ?? []);
  const host = () => {
    if (!core.modules) throw new Error("replay: the live module's host is not up");
    return core.modules;
  };
  const serve = (x: { connection: string; tool: string; args: unknown }): ToolResult => {
    const r = answer(x.connection, x.tool, x.args);
    if (r) return r;
    run.misses.push(`${x.connection}.${x.tool}`);
    return { kind: "failed", error: "not_recorded" };
  };
  const ports: ToolPorts = {
    prepare: async (ref, x) => (live.has(x.connection) ? host().tools.prepare(ref, x) : { args: x.args }),
    read: async (ref, x) => (live.has(x.connection) ? host().tools.read(ref, x) : serve(x)),
  };
  // A write a module's own code asked for (no attempt made it: the live module's dispatcher) is the module's, not the run's.
  const byRun = async (writeId: string) => (await owner.pool.query("select attempt_id from core.writes where workspace_id = $1 and id = $2", [ws, writeId])).rows[0]?.attempt_id != null;
  const executor: Executor = {
    async execute(w) {
      const mine = await byRun(w.writeId);
      // The live module's own write runs its code; the run's counts as what it did once delivered.
      if (live.has(w.connection)) {
        const out = await host().executor.execute(w);
        if (mine && out.outcome === "delivered") run.writes.push({ connection: w.connection, tool: w.tool, args: w.args, result: out.result });
        return out;
      }
      if (!mine) return { outcome: "delivered", result: { delivered: true } };
      if (!changes(tools, `${w.connection}.${w.tool}`, w.args)) {
        const r = serve(w);
        return r.kind === "ok" ? { outcome: "delivered", result: r.result } : { outcome: "failed", error: "error" in r ? r.error : r.kind === "refused" ? r.why : "not_recorded" };
      }
      // The recorded run's outcome of the same write, else only that it was delivered (the vendor's answer is not known). Only a
      // delivered write is something the replay did.
      const r = answer(w.connection, w.tool, w.args);
      if (r?.kind === "failed") return { outcome: "failed", error: r.error };
      if (r?.kind === "refused") return { outcome: "failed", error: r.why };
      if (r?.kind === "unknown") return { outcome: "unknown", why: "the recorded run's delivery was unknown" };
      run.writes.push({ connection: w.connection, tool: w.tool, args: w.args });
      // A write the record lacks is a miss (strict coverage leaves the case out); it is still answered delivered, as a write's
      // arguments are the model's own words and seldom match the recorded run's to the letter.
      if (!r) run.misses.push(`${w.connection}.${w.tool}`);
      return { outcome: "delivered", result: r?.kind === "ok" ? r.result : { delivered: true } };
    },
    ...(live.size ? { status: async (w: { ws: WorkspaceId; connection: string; effectKey: string }) => (live.has(w.connection) ? ((await host().executor.status?.(w)) ?? "unsupported") : "unsupported") } : {}),
  };
  // A world that fails to start leaves nothing behind: its database, then its launcher and boxes.
  const drop = async () => {
    await owner.close();
    await db.drop();
  };
  const box = await d.codex.world(d.models).catch(async (e: unknown) => Promise.reject(await drop().then(() => e)));
  // Every call the box made, named as the judge reads it (a tail call as the tool it names).
  const recording = (inner: AgentCalls): AgentCalls => ({
    ...inner,
    async call(caller, name, args, id) {
      const via = z.object({ connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()).optional() }).safeParse(args);
      const named = name === "core__tool_call" && via.success ? { tool: `${via.data.connection}.${via.data.tool}`, args: via.data.args ?? {} } : { tool: name.replace("__", "."), args };
      const a = action(named.tool, named.args);
      run.actions.push(a);
      const out = await inner.call(caller, name, args, id);
      // A core call that changed something and went through is what the replay did, as the record's are on the other side.
      if (named.tool.startsWith("core.") && !out.isError && changes(tools, named.tool, named.args) && !ownComment(cur, named.tool, named.args)) run.done.push(a);
      return out;
    },
  });
  // Only the replayed agent runs, only on the case's task and only once its inputs are delivered: a teammate handed work, the
  // live module's own work, or a wake while the world is set up ends at once, so nothing outside the case spends or acts.
  const replayed: { id: string; task: string; armed: boolean } = { id: "", task: "", armed: false };
  const loop = createLoop({
    models: d.models,
    prompts: loadPrompts(PROMPTS_DIR),
    skills: () => d.skills,
    guides: () => new Map(),
    facts: () => ({ ownerName: cur.ownerName, timezone: cur.timezone, timeFormat: cur.timeFormat, agentsOrgs: [], ...(d.repos?.product ? { productRepo: d.repos.product } : {}), ...(d.repos?.instance ? { instanceRepo: d.repos.instance } : {}) }),
    modules: () => [...(d.modules ?? [])],
    // The render's clock is the recorded run's, so "now" in the context is the moment the case happened.
    now: () => new Date(cur.at),
    log: d.log,
    ackAfterMs: 3_600_000,
    // Task search by words as the kernel wires it, on the replay's tasks: each search first indexes them as they stand.
    searchTasks: async (tx, w, query, o) => {
      await core.store.tx(async (t) => {
        for (const r of (await t.query("select id from core.tasks where workspace_id = $1", [w])).rows) await indexTask(t, WorkspaceId.parse(w), TaskId.parse(r.id));
      });
      return (await search(tx, WorkspaceId.parse(w), query, { ...o, vector: null, model: EMBEDDING_MODEL })).rows;
    },
    // No recording holds a web page or the live deploy: a read of either is a miss.
    fetchPage: async () => {
      run.misses.push("web.fetch");
      throw new Error("not_recorded");
    },
  });
  const core = await startCore(db.url, {
    parts: { board: boardPart, apps: appsPart, code: codePart },
    loop: (x) => {
      const built = loop.build({
        ...x,
        // A captured sender kept whether its connection attested the owner: the replay trusts that record.
        attests: () => true,
        host: { modules: () => [...(d.modules ?? [])], skills: () => d.skills, guides: () => new Map(), declared: () => new Map() },
        deploy: async () => {
          run.misses.push("core.fleet_status.deploy");
          throw new Error("not_recorded");
        },
      });
      return { ...built, body: (a) => (a.agent === replayed.id && a.task === replayed.task && replayed.armed ? built.body(a) : Promise.resolve({})), agentCalls: (attempt) => recording(built.agentCalls(attempt)) };
    },
    secret: () => randomBytes(24).toString("hex"),
    limits: () => ({ dayUsd: 1_000, monthUsd: 10_000, taskUsd: 1_000 }),
    executor,
    tools: ports,
    trueUp: (gen) => d.models.trueUp(gen),
    leaseSeconds: 60,
    http: box.http,
    sandbox: box.sandbox(d.skills),
    // The live module, alone with its stand-ins, posting no ticks of its own: its work comes from the run's decisions.
    ...(d.live ? { moduleTicks: false, modules: { ws, dirs: { official: d.live.root }, runDir: mkdtempSync(join(tmpdir(), "eval-run-")), bundleDir: d.live.bundleDir, vault: memVault(), livenessMs: 30_000, credentials: { headers: async () => undefined } } } : {}),
  }).catch(async (e: unknown) => {
    await box.close([]);
    await drop();
    throw e;
  });
  // A live module that did not load would leave its connections unserved: the replay stops here, with why.
  const refused = d.live && !core.modules?.registry.modules.has(d.live.module) ? JSON.stringify([...(core.modules?.registry.refused ?? [])]).slice(0, 500) : undefined;
  if (refused !== undefined) {
    await core.close();
    await box.close([]);
    await drop();
    throw new Error(`replay: the live module ${d.live?.module} did not load: ${refused}`);
  }
  const q = async (sql: string, params: unknown[] = []) => (await core.store.pool.query(sql, params)).rows;
  const ownerQ = async (sql: string, params: unknown[] = []) => (await owner.pool.query(sql, params)).rows;
  const tx = <T>(fn: (w: W) => Promise<T>) => core.store.tx((t) => fn({ tx: t, ws, engine: core.engine, now: () => new Date(), attests: () => true }));
  const close = async () => {
    const boxes = z.array(z.object({ id: z.string(), volume: z.string().nullable() })).parse(await q("select id, volume from core.sandboxes").catch(() => []));
    await core.close();
    await box.close(boxes);
    await drop();
  };

  // `settled`: nothing owed or running. `failed`: the last attempt failed and core parked its input. `unsettled`: still running after QUIET_MS.
  async function quiet(task: TaskId): Promise<"settled" | "failed" | "unsettled"> {
    const deadline = Date.now() + QUIET_MS;
    for (;;) {
      const rows = z
        .array(z.object({ live: z.boolean(), owed: z.boolean(), parked: z.boolean() }))
        .parse(await q("select live_run is not null as live, acked < revision as owed, coalesce(failed_rev >= revision, false) as parked from core.pending where task_id = $1", [task]));
      if (!rows.some((r) => r.live || (r.owed && !r.parked))) return rows.some((r) => r.owed) ? "failed" : "settled";
      if (Date.now() > deadline) return "unsettled";
      await Bun.sleep(100);
    }
  }
  // The live module has done what the run decided: it owes nothing, its subscriptions have read every event, and the engine is idle.
  async function moduleQuiet(): Promise<boolean> {
    const m = d.live;
    if (!m) return true;
    const deadline = Date.now() + QUIET_MS;
    while (Date.now() < deadline) {
      const behind = await q("select 1 from core.subscriptions s where s.workspace_id = $1 and s.owner_kind = 'module' and s.module = $2 and s.state = 'active' and s.position < (select coalesce(max(position), 0) from events.log where workspace_id = $1) limit 1", [ws, m.module]);
      const busy = await q("select 1 from core.engine_runs where holds_slot limit 1");
      if (!behind.length && !busy.length && (await m.idle(ownerQ))) return true;
      await Bun.sleep(100);
    }
    return false;
  }

  try {
    // The team as it was (an agent the live module made is the same one), the tasks the window's cases found, and the prompts.
    const agents = new Map<string, AgentId>();
    for (const key of new Set(cases.flatMap((c) => [...c.team.map((t) => t.key), c.agent]))) {
      const made = (await q("select id from core.agents where workspace_id = $1 and key = $2", [ws, key]))[0]?.id;
      agents.set(key, made ? AgentId.parse(made) : await tx((w) => createAgent(w, { key, name: key, model: "eval" })));
    }
    for (const p of d.prompts ?? [])
      await q("insert into core.module_prompts (workspace_id, module, id, text, rev, applies, first) values ($1, $2, $3, $4, $5, $6, $7)", [ws, p.module, p.id, p.text, createHash("sha256").update(p.text).digest("hex"), JSON.stringify(p.applies), p.first]);
    // Who said something, as the replay's actors: an agent's words come from a finished attempt of its own on the task.
    const ownerActor: Actor = { kind: "user", user };
    const histories = new Map<string, AttemptId>();
    const actorOf = async (who: Who, task: TaskId, self: AgentId): Promise<Actor> => {
      if (who.kind === "owner") return ownerActor;
      if (who.kind === "agent" && "key" in who && typeof who.key === "string") {
        const id = agents.get(who.key) ?? self;
        let h = histories.get(`${id}:${task}`);
        if (!h) {
          h = AttemptId.parse(`history:${randomUUID()}`);
          await q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, -1, 0, $2, 'done')", [ws, h, id, task]);
          await q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state) values ($1, $2, $3, $4, $2, $2, 'owner', 'done')", [ws, h, id, task]);
          histories.set(`${id}:${task}`, h);
        }
        return { kind: "agent", agent: id, attempt: h };
      }
      const parsed = ActorSchema.safeParse(who);
      return parsed.success ? parsed.data : { kind: "system" };
    };
    // Each task under its number, seeded on the owner so nothing wakes, filed as long before the replay as it was before the
    // window (the windows modules read by age, such as Intake's related tasks, see it so); the runs' own tasks first. A task a
    // case found that was filed during the window is left for the replay to file, or not.
    const ids = new Map<number, TaskId>();
    // The task that holds the highest found number until its own task is seeded (it then moves aside, above them all).
    let reserve: TaskId | undefined;
    const seeded = new Map<string, "open" | "closed">();
    const runTasks = new Set(cases.map((c) => c.task.number));
    const seed = async (t: { number: number; title: string; body: string; created?: number | undefined }) => {
      const id = await tx((x) => createTask(x, { title: t.title || `Task ${t.number}`, body: t.body, assignee: { user }, by: ownerActor, authority: "owner" }));
      // A task the world made itself under that number (a live module's standing task) moves aside.
      await q("update core.tasks set number = (select max(number) + 1 from core.tasks where workspace_id = $1) where workspace_id = $1 and number = $2", [ws, t.number]);
      await q("update core.tasks set number = $2 where id = $1", [id, t.number]);
      if (t.created !== undefined) await ownerQ("update core.tasks set created_at = $2 where id = $1", [id, new Date(Date.now() - (first.at - t.created))]);
      ids.set(t.number, id);
      return id;
    };
    // Every number a case found is the recorded task's, even before it is seeded: the replay files its own above them all, so
    // a task seeded as a later case begins never meets a number the replay took meanwhile.
    const highest = Math.max(0, ...cases.flatMap((c) => [c.task.number, ...c.tasks.map((t) => t.number)]));
    for (const c of cases) {
      const self = agents.get(c.agent) ?? AgentId.parse(randomUUID());
      if (!ids.has(c.task.number)) {
        const id = await seed(c.task);
        for (const m of c.task.comments) await tx(async (x) => comment(x, id, { body: m.text || "(empty)", by: await actorOf(m.by, id, self) }));
      }
    }
    if (highest > 0 && !ids.has(highest)) {
      const id = await tx((x) => createTask(x, { title: "Reserved by the replay", body: "", assignee: { user }, by: ownerActor, authority: "owner" }));
      await q("update core.tasks set number = (select max(number) + 1 from core.tasks where workspace_id = $1) where workspace_id = $1 and number = $2", [ws, highest]);
      await q("update core.tasks set number = $2, status = 'cancelled' where id = $1", [id, highest]);
      reserve = id;
    }
    /** The world's tasks as they stand (the runs' own tasks aside), each the replay filed named by the case it was filed in. */
    const filedIn = new Map<string, string>();
    // The tasks a case found come in as that case begins, as it found them, so an earlier case never reads a later snapshot.
    // One under a number the replay's own filing took meanwhile is not seeded: that number is the replay's now.
    const prepare = async (c: EvalCase) => {
      const self = agents.get(c.agent) ?? AgentId.parse(randomUUID());
      for (const t of c.tasks) {
        if (ids.has(t.number) || (t.created !== undefined && t.created >= first.at)) continue;
        const holder = (await q("select id from core.tasks where workspace_id = $1 and number = $2", [ws, t.number]))[0];
        if (holder && filedIn.has(String(holder.id))) continue;
        const id = await seed(t);
        for (const m of t.markers) await q("insert into core.task_markers (workspace_id, marker, task_id) values ($1, $2, $3) on conflict do nothing", [ws, m, id]);
        for (const f of t.filings) await q("insert into core.task_markers (workspace_id, marker, task_id, filer, role, evidence) values ($1, $2, $3, $4, $5, $6) on conflict do nothing", [ws, f.marker, id, f.filer, f.role, f.evidence === undefined ? null : JSON.stringify(f.evidence)]);
        for (const m of t.comments) await tx(async (x) => comment(x, id, { body: m.text || "(empty)", by: await actorOf(m.by, id, self) }));
        const to = t.assignee && t.assignee !== "owner" ? agents.get(t.assignee) : undefined;
        if (to) await q("update core.tasks set assignee_agent_id = $2, assignee_user_id = null where id = $1", [id, to]);
        // A closed task is seeded closed; any other state (a wait on the owner) needs its own record, so it starts open.
        const closed = t.status === "done" || t.status === "cancelled";
        if (closed) await q("update core.tasks set status = $2 where id = $1", [id, t.status]);
        seeded.set(id, closed ? "closed" : "open");
      }
    };
    const state = async (): Promise<TaskState[]> =>
      (
        await q(
          `select t.id, t.number, t.status, coalesce(g.key, case when t.assignee_user_id is not null then 'owner' end) as assignee,
                  array(select m.marker from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id order by m.marker) as markers,
                  (select count(*)::int from core.comments c where c.workspace_id = t.workspace_id and c.task_id = t.id) as comments
           from core.tasks t left join core.agents g on g.id = t.assignee_agent_id where t.workspace_id = $1 and not (t.number = any($2)) and t.id::text <> $3 order by t.number`,
          [ws, [...runTasks], reserve ?? ""],
        )
      ).map((r) => {
        const id = String(r.id);
        const s = seeded.get(id);
        const by = filedIn.get(id);
        return { number: Number(r.number), status: String(r.status), assignee: String(r.assignee ?? ""), markers: z.array(z.string()).parse(r.markers), comments: Number(r.comments), ...(s ? { seeded: s } : {}), ...(by ? { run: by } : {}) };
      });
    const alerts = async () => Number((await q("select count(*)::int as n from events.log where workspace_id = $1 and kind = 'notice.owner' and body->>'kind' = 'alert'", [ws]))[0]?.n ?? 0);
    // A volume a run task's boxes share holds every earlier run's tool timings: each case keeps only its own.
    const timed = new Map<string, number>();

    /** Replays one case's inputs on the world as the earlier cases left it. */
    const runCase = async (c: EvalCase): Promise<Replay & { alerts: number }> => {
      cur = c;
      answer = answers(c.calls, c.tools);
      tools = new Map(c.tools.map((t) => [toolName(t), t]));
      run = { writes: [], misses: [], actions: [], done: [] };
      const failedRun = (failed: string) => ({ id: c.id, writes: [], misses: [], attempts: [], ended: [], actions: [], calls: 0, usd: 0, input: 0, cached: 0, fixed: false, failed, delegated: [], effects: [], alerts: 0 });
      try {
        await prepare(c);
        const before = new Set((await q("select id from core.tasks where workspace_id = $1", [ws])).map((r) => String(r.id)));
        for (const t of c.team) {
          const lead = agents.get(t.reportsTo ?? "");
          if (lead && lead !== agents.get(t.key)) await q("update core.agents set reports_to = $2 where id = $1", [agents.get(t.key), lead]);
          if (t.settler) await q("update core.agents set settler = true where id = $1", [agents.get(t.key)]);
        }
        const agent = agents.get(c.agent);
        if (!agent) throw new Error(`replay: no agent ${c.agent}`);
        // The agent as its module ships it, else as the install ran it; its memory, the owner's profile and the install's tools as
        // the run held them.
        const shipped = d.shipped;
        const skills = (shipped ? shipped.skills : c.self.skills).filter((id) => d.skills.has(id));
        await q("update core.agents set handbook = $2, skills = $3, models = $4, module = $5 where id = $1", [agent, shipped ? shipped.handbook : c.self.handbook, skills, d.model ? { openrouter: d.model } : {}, shipped?.module ?? c.self.module]);
        await q("delete from core.memory where agent_id = $1", [agent]);
        for (const f of c.memory) await q("insert into core.memory (workspace_id, agent_id, fact, src, day) values ($1, $2, $3, $4, $5)", [ws, agent, f.fact, f.src, f.day]);
        if (c.profile !== undefined) await q("insert into core.settings (workspace_id, key, value) values ($1, 'owner_profile', $2) on conflict (workspace_id, key) do update set value = excluded.value", [ws, JSON.stringify(c.profile)]);
        for (const t of c.tools) {
          if (t.connection !== "core" && !live.has(t.connection)) {
            await q("insert into core.tools (workspace_id, connection, tool, access, description, input_schema, fenced) values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing", [ws, t.connection, t.tool, t.access, t.description, t.schema, t.fenced]);
          }
          await q("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, $3, $4 where exists (select 1 from core.tools where workspace_id = $1 and connection = $3 and tool = $4) on conflict do nothing", [ws, agent, t.connection, t.tool]);
        }
        for (const u of c.usage) await q("insert into core.tool_use (workspace_id, agent_id, connection, tool, day, calls) values ($1, $2, $3, $4, $5, $6) on conflict do nothing", [ws, agent, u.connection, u.tool, u.day, u.calls]);
        const task = ids.get(c.task.number);
        if (!task) throw new Error(`replay: no task ${c.task.number}`);
        // The agent holds its task before its inputs come: the hand-over runs unarmed and ends at once, so the inputs are the run's only wake.
        if (!(await q("select 1 from core.tasks where id = $1 and assignee_agent_id = $2", [task, agent])).length) {
          await tx((x) => assign(x, task, { to: { agent }, by: ownerActor, authority: "owner" }));
          await quiet(task);
        }
        await d.live?.seed(ownerQ, c);
        const earlier = new Set((await q("select id from core.attempts where task_id = $1", [task])).map((r) => String(r.id)));
        const alerted = await alerts();
        replayed.id = agent;
        replayed.task = task;
        replayed.armed = true;
        // The work item's inputs as one batch, as the run met them: each with its recorded sender, authority and tool scope (a
        // comment shown on the task too), held until the last so one attempt takes them all.
        const senders: Actor[] = [];
        for (const n of c.inputs) senders.push(await actorOf(n.by, task, agent));
        await tx(async (x) => {
          for (const [i, n] of c.inputs.entries()) {
            const sender: Actor = senders[i] ?? { kind: "system" };
            const said = n.comment === undefined ? undefined : await x.tx.query("insert into core.comments (workspace_id, task_id, author, authority, body) values ($1, $2, $3, $4, $5) returning id", [ws, task, JSON.stringify(sender), n.authority, n.comment]);
            await enqueue(x, { agent, task, key: `input:${c.id}:${i}`, input: { sender, authority: n.authority, body: n.body }, ...(said ? { comment: String(said.rows[0]?.id) } : {}), ...(n.tools ? { tools: n.tools } : {}), ...(i < c.inputs.length - 1 ? { hold: true } : {}) });
          }
        });
        const settled = await quiet(task);
        replayed.armed = false;
        // What the live module owes for the run's decisions is done before the case's outcome is read.
        const moduleDone = settled === "settled" ? await moduleQuiet() : true;
        for (const r of await q("select id from core.tasks where workspace_id = $1", [ws])) if (!before.has(String(r.id)) && !seeded.has(String(r.id))) filedIn.set(String(r.id), c.id);
        const attempts = (await q("select id, state, why from core.attempts where task_id = $1 order by started_at", [task])).filter((r) => !earlier.has(String(r.id)));
        const aids = attempts.map((r) => String(r.id));
        // The run's spend is its model calls under the box's envelope, never the envelope itself.
        const spend = z.array(SpendRow).parse(await q("select step, cost_usd::float8 as cost, tokens from core.spend where attempt_id = any($1) and (component is distinct from 'sandbox' or parent_id is not null)", [aids]));
        const reply = (await q("select body from core.comments where task_id = $1 and author->>'attempt' = any($2) and kind = 'comment' order by at desc limit 1", [task, aids]))[0];
        const failed = attempts.find((r) => r.state === "failed");
        // A box that did not finish its turn left a notice, not an answer: the case failed, never judged as having said nothing.
        const boxes = z.array(z.object({ id: z.string(), exit: z.string().nullable(), volume: z.string().nullable() })).parse(await q("select id, result->>'exit' as exit, volume from core.sandboxes where task_id = $1 and work_item in (select work_item from core.attempts where id = any($2)) order by created_at", [task, aids]));
        const boxFailed = boxes.find((b) => b.exit !== "done") ?? (boxes.length ? undefined : { exit: "none" });
        const delegated = (await q("select g.key from core.tasks t join core.agents g on g.id = t.assignee_agent_id where (t.parent_id = $1 or (t.id <> $1 and t.created_by->>'agent' = $2)) and t.created_by->>'attempt' = any($3)", [task, agent, aids])).map((r) => String(r.key));
        const toolMs = [...new Set(boxes.flatMap((b) => (b.volume ? [b.volume] : [])))].flatMap((v) => {
          const all = box.toolTimes(v);
          const mine = all.slice(timed.get(v) ?? 0);
          timed.set(v, all.length);
          return mine;
        });
        return {
          id: c.id,
          ...(reply ? { final: String(reply.body) } : {}),
          writes: run.writes,
          misses: run.misses,
          attempts: aids,
          ended: attempts.map((r) => ({ state: String(r.state), why: r.why ? String(r.why) : null })),
          actions: run.actions,
          calls: spend.length,
          usd: spend.reduce((n, s) => n + (s.cost ?? 0), 0),
          input: spend.reduce((n, s) => n + (s.tokens?.input ?? 0), 0),
          cached: spend.reduce((n, s) => n + (s.tokens?.cached ?? 0), 0),
          fixed: spend.some((s) => s.step.startsWith("fix")),
          toolMs,
          delegated,
          effects: run.done,
          alerts: (await alerts()) - alerted,
          ...(failed ? { failed: String(failed.why ?? "failed").slice(0, 60) } : settled !== "settled" ? { failed: settled } : boxFailed ? { failed: `box_${boxFailed.exit ?? "unended"}` } : !moduleDone ? { failed: "module_unsettled" } : {}),
        };
      } catch (e) {
        // A replay that breaks (a harness fault, not the agent's) is that case's failure, never the whole run's.
        replayed.armed = false;
        d.log("replay: the case broke", { case: c.id, err: String(e instanceof Error ? e.message : e).slice(0, 200) });
        return failedRun("replay_error");
      }
    };
    return { core, ws, ownerQ, state, prepare, run: runCase, observe: (c: EvalCase) => d.live?.observe(ownerQ, c), close };
  } catch (e) {
    await close();
    throw e;
  }
}

/** Replays one recorded run on a fresh database: its task and conversation as the run met them, then its inputs. */
export async function replayCase(d: ReplayDeps, c: EvalCase): Promise<Replay> {
  const w = await openReplay(d, [c]).catch((e: unknown) => {
    d.log("replay: the world did not start", { case: c.id, err: String(e instanceof Error ? e.message : e).slice(0, 200) });
    return undefined;
  });
  if (!w) return { id: c.id, writes: [], misses: [], attempts: [], ended: [], actions: [], calls: 0, usd: 0, input: 0, cached: 0, fixed: false, failed: "replay_error", delegated: [], effects: [] };
  try {
    const { alerts: _alerts, ...r } = await w.run(c);
    return r;
  } finally {
    await w.close();
  }
}

/**
 * Replays a window of one agent's cases in one world, in recorded order, each on the state the earlier ones left (a live
 * module's tasks, notes and alerts among it). A case still running past the quiet limit would leave its work to the next: the
 * rest of the window is not run.
 */
export async function replayWindow(d: ReplayDeps, cases: readonly EvalCase[]): Promise<Window> {
  for (let i = 1; i < cases.length; i++) if ((cases[i]?.at ?? 0) < (cases[i - 1]?.at ?? 0)) throw new Error("replay: a window's cases run in their recorded order");
  // No whole case (every one captured before its module kept its rows): nothing to replay, and the report says so.
  if (!cases.length) return { runs: [], start: [], before: {}, after: {}, end: [], alerts: {}, own: {} };
  const w = await openReplay(d, cases);
  try {
    return await runWindow(w, cases);
  } finally {
    await w.close();
  }
}

/** The window's cases on an open world, in order, with the world's tasks and the module's own state after each. */
export async function runWindow(w: Pick<Awaited<ReturnType<typeof openReplay>>, "prepare" | "run" | "state" | "observe">, cases: readonly EvalCase[]): Promise<Window> {
  const out: Window = { runs: [], start: await w.state(), before: {}, after: {}, end: [], alerts: {}, own: {} };
  let stopped = false;
  for (const c of cases) {
    if (stopped) {
      out.runs.push({ id: c.id, writes: [], misses: [], attempts: [], ended: [], actions: [], calls: 0, usd: 0, input: 0, cached: 0, fixed: false, failed: "not_run", delegated: [], effects: [] });
      out.before[c.id] = [];
      out.after[c.id] = [];
      out.alerts[c.id] = 0;
      continue;
    }
    await w.prepare(c);
    out.before[c.id] = await w.state();
    const { alerts, ...r } = await w.run(c);
    out.runs.push(r);
    out.after[c.id] = await w.state();
    out.alerts[c.id] = alerts;
    out.own[c.id] = await w.observe(c);
    stopped = r.failed === "unsettled" || r.failed === "module_unsettled";
  }
  out.end = await w.state();
  return out;
}
