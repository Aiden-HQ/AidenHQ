import { canonicalJson } from "@aidenhq/core-sdk";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { z } from "zod";
import { Actor as ActorSchema, AgentId, AttemptId, inputValidator, TaskId, UserId, WorkspaceId, type Actor } from "../src/kinds/index.ts";
import { createLoop, loadPrompts, PROMPTS_DIR } from "../src/loop/index.ts";
import type { SkillIndex } from "../src/modhost/index.ts";
import { EMBEDDING_MODEL, type Models } from "../src/models/index.ts";
import { startCore } from "../src/runtime/index.ts";
import { appsPart } from "../src/apps/index.ts";
import { boardPart, indexTask, search } from "../src/board/index.ts";
import { codePart } from "../src/code/index.ts";
import { migrate, openStore } from "../src/store/index.ts";
import { assign, comment, createAgent, createTask, enqueue, type W } from "../src/work/index.ts";
import type { Executor, ToolPorts, ToolResult } from "../src/writes/index.ts";
import type { AgentCalls } from "../src/sandbox/index.ts";
import { action, changes, resultOf, toolName, type Call, type EvalCase, type Tool, type Who } from "./cases.ts";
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

export type Recorded = { connection: string; tool: string; args: unknown };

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
  codex: CodexEval;
  log(msg: string, fields?: Record<string, unknown>): void;
};

// A failed call's row may carry no token counts.
const SpendRow = z.object({ step: z.string(), cost: z.number().nullable(), tokens: z.looseObject({ input: z.number().optional(), cached: z.number().optional() }).nullable() });

/** Replays one recorded run on a fresh database: its task and conversation as the run met them, then its inputs. */
export async function replayCase(d: ReplayDeps, c: EvalCase): Promise<Replay> {
  const db = await d.databases.create();
  const ws = WorkspaceId.parse(randomUUID());
  const owner = openStore(db.url, { role: "owner" });
  await owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  const user = UserId.parse((await owner.pool.query("insert into core.users (workspace_id, email, name, role) values ($1, 'owner@eval.test', $2, 'owner') returning id", [ws, c.ownerName])).rows[0].id);
  // A timed wake the agent sets is an outcome, never run: the render clock is the recorded moment while the engine's is
  // now, so a wake "in 30 minutes" would fire at once and the agent would loop on its own reminders.
  await owner.pool.query(`
    create table public.eval_wakes (like core.wakes);
    grant select on public.eval_wakes to aidenhq_app;
    create function public.eval_hold_wake() returns trigger language plpgsql security definer set search_path = pg_catalog as $$
      begin insert into public.eval_wakes select (new).*; return null; end $$;
    create trigger eval_hold_wake before insert on core.wakes for each row execute function public.eval_hold_wake();`);
  await owner.close();
  const answer = answers(c.calls, c.tools);
  const tools = new Map(c.tools.map((t) => [toolName(t), t]));
  const run: { writes: Recorded[]; misses: string[]; actions: string[] } = { writes: [], misses: [], actions: [] };
  const serve = (x: { connection: string; tool: string; args: unknown }): ToolResult => {
    const r = answer(x.connection, x.tool, x.args);
    if (r) return r;
    run.misses.push(`${x.connection}.${x.tool}`);
    return { kind: "failed", error: "not_recorded" };
  };
  const ports: ToolPorts = { prepare: async (_ref, x) => ({ args: x.args }), read: async (_ref, x) => serve(x) };
  const executor: Executor = {
    async execute(w) {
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
      return { outcome: "delivered", result: r?.kind === "ok" ? r.result : { delivered: true } };
    },
  };
  // A world that fails to start leaves nothing behind: its database, then its launcher and boxes.
  const box = await d.codex.world(d.models).catch(async (e: unknown) => Promise.reject(await db.drop().then(() => e)));
  // Every call the box made, named as the judge reads it (a tail call as the tool it names).
  const recording = (inner: AgentCalls): AgentCalls => ({
    ...inner,
    async call(caller, name, args, id) {
      const via = z.object({ connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()).optional() }).safeParse(args);
      const named = name === "core__tool_call" && via.success ? { tool: `${via.data.connection}.${via.data.tool}`, args: via.data.args ?? {} } : { tool: name.replace("__", "."), args };
      run.actions.push(action(named.tool, named.args));
      return inner.call(caller, name, args, id);
    },
  });
  const replayed = { id: "", armed: false };
  const loop = createLoop({
    models: d.models,
    prompts: loadPrompts(PROMPTS_DIR),
    skills: () => d.skills,
    guides: () => new Map(),
    facts: () => ({ ownerName: c.ownerName, timezone: "Asia/Dubai", timeFormat: "12h", agentsOrgs: [], ...(d.repos?.product ? { productRepo: d.repos.product } : {}), ...(d.repos?.instance ? { instanceRepo: d.repos.instance } : {}) }),
    modules: () => [...(d.modules ?? [])],
    attests: () => false,
    // The render's clock is the recorded run's, so "now" in the context is the moment the case happened.
    now: () => new Date(c.at),
    log: d.log,
    ackAfterMs: 3_600_000,
    // Task search by words as the kernel wires it, on the replay's tasks: each search first indexes them as they stand.
    searchTasks: async (tx, w, query, o) => {
      await core.store.tx(async (t) => {
        for (const r of (await t.query("select id from core.tasks where workspace_id = $1", [w])).rows) await indexTask(t, WorkspaceId.parse(w), TaskId.parse(r.id), EMBEDDING_MODEL);
      });
      return (await search(tx, WorkspaceId.parse(w), query, { ...o, vector: null, model: EMBEDDING_MODEL })).rows;
    },
    // No recording holds a web page or the live deploy: a read of either is a miss.
    fetchPage: async () => {
      run.misses.push("web.fetch");
      throw new Error("not_recorded");
    },
  });
  // Only the replayed agent runs, and only once its inputs are delivered: a teammate handed work, or a wake while the world is
  // set up, ends at once, so nothing outside the case spends or acts.
  const core = await startCore(db.url, {
    parts: { board: boardPart, apps: appsPart, code: codePart },
    loop: (x) => {
      const built = loop.build({
        ...x,
        host: { modules: () => [...(d.modules ?? [])], skills: () => d.skills, guides: () => new Map(), declared: () => new Map() },
        deploy: async () => {
          run.misses.push("core.fleet_status.deploy");
          throw new Error("not_recorded");
        },
      });
      return { ...built, body: (a) => (a.agent === replayed.id && replayed.armed ? built.body(a) : Promise.resolve({})), agentCalls: (attempt) => recording(built.agentCalls(attempt)) };
    },
    secret: () => randomBytes(24).toString("hex"),
    limits: () => ({ dayUsd: 1_000, monthUsd: 10_000, taskUsd: 1_000 }),
    executor,
    tools: ports,
    trueUp: (gen) => d.models.trueUp(gen),
    leaseSeconds: 60,
    http: box.http,
    sandbox: box.sandbox(d.skills),
  }).catch(async (e: unknown) => {
    await box.close([]);
    await db.drop();
    throw e;
  });
  const q = async (sql: string, params: unknown[] = []) => (await core.store.pool.query(sql, params)).rows;
  const tx = <T>(fn: (w: W) => Promise<T>) => core.store.tx((t) => fn({ tx: t, ws, engine: core.engine, now: () => new Date(), attests: () => false }));
  try {
    const agents = new Map<string, AgentId>();
    for (const m of new Set([...c.team.map((t) => t.key), c.agent])) agents.set(m, await tx((w) => createAgent(w, { key: m, name: m, model: "eval" })));
    for (const t of c.team) {
      const lead = agents.get(t.reportsTo ?? "");
      if (lead && lead !== agents.get(t.key)) await q("update core.agents set reports_to = $2 where id = $1", [agents.get(t.key), lead]);
      if (t.settler) await q("update core.agents set settler = true where id = $1", [agents.get(t.key)]);
    }
    const agent = agents.get(c.agent);
    if (!agent) throw new Error(`replay: no agent ${c.agent}`);
    replayed.id = agent;
    // The agent as its module ships it, else as the install ran it; its memory and the install's tools as the run held them.
    const shipped = d.shipped;
    const skills = (shipped ? shipped.skills : c.self.skills).filter((id) => d.skills.has(id));
    await q("update core.agents set handbook = $2, skills = $3, models = $4, module = $5 where id = $1", [agent, shipped ? shipped.handbook : c.self.handbook, skills, d.model ? { openrouter: d.model } : {}, shipped?.module ?? c.self.module]);
    for (const f of c.memory) await q("insert into core.memory (workspace_id, agent_id, fact, src, day) values ($1, $2, $3, $4, $5)", [ws, agent, f.fact, f.src, f.day]);
    if (c.profile !== undefined) await q("insert into core.settings (workspace_id, key, value) values ($1, 'owner_profile', $2) on conflict (workspace_id, key) do update set value = excluded.value", [ws, JSON.stringify(c.profile)]);
    for (const t of c.tools) {
      if (t.connection !== "core") {
        await q("insert into core.tools (workspace_id, connection, tool, access, description, input_schema, fenced) values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing", [ws, t.connection, t.tool, t.access, t.description, t.schema, t.fenced]);
      }
      await q("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, $3, $4 where exists (select 1 from core.tools where workspace_id = $1 and connection = $3 and tool = $4) on conflict do nothing", [ws, agent, t.connection, t.tool]);
    }
    for (const u of c.usage) await q("insert into core.tool_use (workspace_id, agent_id, connection, tool, day, calls) values ($1, $2, $3, $4, $5, $6) on conflict do nothing", [ws, agent, u.connection, u.tool, u.day, u.calls]);
    for (const p of d.prompts ?? [])
      await q("insert into core.module_prompts (workspace_id, module, id, text, rev, applies, first) values ($1, $2, $3, $4, $5, $6, $7)", [ws, p.module, p.id, p.text, createHash("sha256").update(p.text).digest("hex"), JSON.stringify(p.applies), p.first]);

    // Who said something, as the replay's actors: an agent's words come from a finished attempt of its own on the task.
    const ownerActor: Actor = { kind: "user", user };
    const histories = new Map<AgentId, AttemptId>();
    const actorOf = async (who: Who, task: TaskId): Promise<Actor> => {
      if (who.kind === "owner") return ownerActor;
      if (who.kind === "agent" && "key" in who && typeof who.key === "string") {
        const id = agents.get(who.key) ?? agent;
        let h = histories.get(id);
        if (!h) {
          h = AttemptId.parse(`history:${randomUUID()}`);
          await q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, -1, 0, $2, 'done')", [ws, h, id, task]);
          await q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state) values ($1, $2, $3, $4, $2, $2, 'owner', 'done')", [ws, h, id, task]);
          histories.set(id, h);
        }
        return { kind: "agent", agent: id, attempt: h };
      }
      const parsed = ActorSchema.safeParse(who);
      return parsed.success ? parsed.data : { kind: "system" };
    };
    // The tasks the run's calls named, as they stood, under their numbers; seeded on the owner so nothing wakes.
    const seed = async (t: { number: number; title: string; body: string }) => {
      const id = await tx((x) => createTask(x, { title: t.title || `Task ${t.number}`, body: t.body, assignee: { user }, by: ownerActor, authority: "owner" }));
      await q("update core.tasks set number = $2 where id = $1", [id, t.number]);
      return id;
    };
    const task = await seed(c.task);
    for (const t of c.tasks) {
      const id = await seed(t);
      for (const m of t.comments) await tx(async (x) => comment(x, id, { body: m.text || "(empty)", by: await actorOf(m.by, id) }));
      const to = t.assignee && t.assignee !== "owner" ? agents.get(t.assignee) : undefined;
      if (to) await q("update core.tasks set assignee_agent_id = $2, assignee_user_id = null where id = $1", [id, to]);
      // A closed task is seeded closed; any other state (a wait on the owner) needs its own record, so it starts open.
      if (t.status === "done" || t.status === "cancelled") await q("update core.tasks set status = $2 where id = $1", [id, t.status]);
    }
    for (const m of c.task.comments) await tx(async (x) => comment(x, task, { body: m.text || "(empty)", by: await actorOf(m.by, task) }));
    // The agent holds its task before its inputs come: the hand-over runs unarmed and ends at once, so the inputs are the run's only wake.
    await tx((x) => assign(x, task, { to: { agent }, by: ownerActor, authority: "owner" }));
    await quiet(task);
    const knew = new Set((await q("select id from core.memory where agent_id = $1", [agent])).map((r) => String(r.id)));
    const wasClosed = new Set((await q("select id from core.tasks where status in ('done', 'cancelled')")).map((r) => String(r.id)));
    const before = new Set((await q("select id from core.attempts where task_id = $1", [task])).map((r) => String(r.id)));
    replayed.armed = true;
    // The work item's inputs as one batch, as the run met them: each with its recorded sender, authority and tool scope (a
    // comment shown on the task too), held until the last so one attempt takes them all.
    const senders: Actor[] = [];
    for (const n of c.inputs) senders.push(await actorOf(n.by, task));
    await tx(async (x) => {
      for (const [i, n] of c.inputs.entries()) {
        const sender: Actor = senders[i] ?? { kind: "system" };
        const said = n.comment === undefined ? undefined : await x.tx.query("insert into core.comments (workspace_id, task_id, author, authority, body) values ($1, $2, $3, $4, $5) returning id", [ws, task, JSON.stringify(sender), n.authority, n.comment]);
        await enqueue(x, { agent, task, key: `input:${c.id}:${i}`, input: { sender, authority: n.authority, body: n.body }, ...(said ? { comment: String(said.rows[0]?.id) } : {}), ...(n.tools ? { tools: n.tools } : {}), ...(i < c.inputs.length - 1 ? { hold: true } : {}) });
      }
    });
    const settled = await quiet(task);
    replayed.armed = false;
    const attempts = (await q("select id, state, why from core.attempts where task_id = $1 order by started_at", [task])).filter((r) => !before.has(String(r.id)));
    const ids = attempts.map((r) => String(r.id));
    // The run's spend is its model calls under the box's envelope, never the envelope itself.
    const spend = z.array(SpendRow).parse(await q("select step, cost_usd::float8 as cost, tokens from core.spend where attempt_id = any($1) and (component is distinct from 'sandbox' or parent_id is not null)", [ids]));
    const reply = (await q("select body from core.comments where task_id = $1 and author->>'attempt' = any($2) and kind = 'comment' order by at desc limit 1", [task, ids]))[0];
    const failed = attempts.find((r) => r.state === "failed");
    // A box that did not finish its turn left a notice, not an answer: the case failed, never judged as having said nothing.
    const boxes = z.array(z.object({ id: z.string(), exit: z.string().nullable(), volume: z.string().nullable() })).parse(await q("select id, result->>'exit' as exit, volume from core.sandboxes where task_id = $1 and work_item in (select work_item from core.attempts where id = any($2)) order by created_at", [task, ids]));
    const boxFailed = boxes.find((b) => b.exit !== "done") ?? (boxes.length ? undefined : { exit: "none" });
    const delegated = (await q("select g.key from core.tasks t join core.agents g on g.id = t.assignee_agent_id where t.parent_id = $1 or (t.id <> $1 and t.created_by->>'agent' = $2)", [task, agent])).map((r) => String(r.key));
    const filed = await q("select t.title, coalesce(g.key, 'owner') as assignee from core.tasks t left join core.agents g on g.id = t.assignee_agent_id where t.id <> $1 and t.created_by->>'agent' = $2 order by t.number", [task, agent]);
    const closed = (await q("select id, number, status from core.tasks where status in ('done', 'cancelled')")).filter((r) => !wasClosed.has(String(r.id)));
    const told = await q("select body->>'kind' as kind, body->>'text' as text from events.log where kind = 'notice.owner' and actor->>'agent' = $1 order by position", [agent]);
    const blocked = z.array(z.object({ blockers: z.array(z.number()) })).parse(await q("select coalesce(body->'blockers', '[]'::jsonb) as blockers from events.log where kind = 'task.blocked' and actor->>'agent' = $1 order by position", [agent]));
    const reminders = z.array(z.object({ due_at: z.date(), note: z.string() })).parse(await q("select due_at, note from public.eval_wakes order by due_at"));
    const noted = (await q("select id, fact, src from core.memory where agent_id = $1 order by at", [agent])).filter((r) => !knew.has(String(r.id)));
    const forgot = await q("select fact from core.memory where agent_id = $1 and forgotten_at is not null order by at", [agent]);
    const said = await q("select t.number, c.body from core.comments c join core.tasks t on t.id = c.task_id where c.task_id <> $1 and c.kind = 'comment' and c.author->>'attempt' = any($2) order by c.at", [task, ids]);
    // What took effect in the core, each named by the core tool that does it.
    const effects = [
      ...filed.map((r) => action("core.task_create", { title: String(r.title), assignee: String(r.assignee) === "owner" ? "owner" : { agent: String(r.assignee) } })),
      ...told.map((r) => action("core.notify", { kind: String(r.kind), text: String(r.text ?? "") })),
      ...reminders.map((r) => action("core.remind_at", { at: r.due_at.toISOString(), note: r.note })),
      ...blocked.map((b) => action("core.task_block", { blocked_by: b.blockers })),
      ...said.map((r) => action("core.task_comment", { task: Number(r.number), body: String(r.body) })),
      ...closed.map((r) => action("core.task_close", { task: Number(r.number), status: String(r.status) })),
      ...noted.map((r) => action("core.memory_note", { fact: String(r.fact), src: String(r.src) })),
      ...forgot.map((r) => action("core.memory_forget", { fact: String(r.fact) })),
    ];
    const volumes = [...new Set(boxes.flatMap((b) => (b.volume ? [b.volume] : [])))];
    return {
      id: c.id,
      ...(reply ? { final: String(reply.body) } : {}),
      writes: run.writes,
      misses: run.misses,
      attempts: ids,
      ended: attempts.map((r) => ({ state: String(r.state), why: r.why ? String(r.why) : null })),
      actions: run.actions,
      calls: spend.length,
      usd: spend.reduce((n, s) => n + (s.cost ?? 0), 0),
      input: spend.reduce((n, s) => n + (s.tokens?.input ?? 0), 0),
      cached: spend.reduce((n, s) => n + (s.tokens?.cached ?? 0), 0),
      fixed: spend.some((s) => s.step.startsWith("fix")),
      toolMs: volumes.flatMap((v) => box.toolTimes(v)),
      delegated,
      effects,
      ...(failed ? { failed: String(failed.why ?? "failed").slice(0, 60) } : settled !== "settled" ? { failed: settled } : boxFailed ? { failed: `box_${boxFailed.exit ?? "unended"}` } : {}),
    };
  } catch (e) {
    // A replay that breaks (a harness fault, not the agent's) is that case's failure, never the whole run's.
    d.log("replay: the case broke", { case: c.id, err: String(e instanceof Error ? e.message : e).slice(0, 200) });
    return { id: c.id, writes: [], misses: [], attempts: [], ended: [], actions: [], calls: 0, usd: 0, input: 0, cached: 0, fixed: false, failed: "replay_error", delegated: [], effects: [] };
  } finally {
    const boxes = z.array(z.object({ id: z.string(), volume: z.string().nullable() })).parse(await q("select id, volume from core.sandboxes").catch(() => []));
    await core.close();
    await box.close(boxes);
    await db.drop();
  }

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
}
