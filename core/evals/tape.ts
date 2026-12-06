import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { z } from "zod";
import { loadConfig } from "../src/config/index.ts";
import { AgentId, AttemptId, TaskId, UserId, WorkspaceId, type Actor } from "../src/kinds/index.ts";
import { createLoop, loadPrompts, PROMPTS_DIR, type SkillIndex } from "../src/loop/index.ts";
import { Turn, type Models } from "../src/models/index.ts";
import { startCore } from "../src/runtime/index.ts";
import { migrate, openStore } from "../src/store/index.ts";
import { assign, comment, createAgent, createTask, enqueue, type W } from "../src/work/index.ts";
import type { Executor, ToolPorts } from "../src/writes/index.ts";
import type { EvalCase, TapeCall } from "./cases.ts";
import { action, canonicalJSON, toolMap } from "./tool-map.ts";

// Tape replay: the real loop on a disposable Postgres through `startCore`, with connection reads served from the
// recorded tape and connection writes recorded as outcomes, never sent. Core tools run for real on the replay's tasks.

const migrations = new URL("../migrations/", import.meta.url);
const QUIET_MS = 15 * 60_000;
// A tool name's verb says whether it writes: the eval has no manifest access tags until phase 3a brings them.
const WRITE_VERB = /(^|_)(decide|send|post|reply|create|update|delete|remove|add|set|ack|react|mark|move|archive|label|close|edit|write|upload|publish|invite|schedule|cancel|forward|draft|pin|unpin|share)(_|$)/;
export const writes = (tool: string) => WRITE_VERB.test(tool);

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
      const store = openStore(loadConfig({ DATABASE_URL: urlFor(building) }), { role: "owner" });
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

/** A JSON Schema that accepts every argument shape the agent was seen to send, for a tool the tape names. */
function inferSchema(examples: readonly unknown[]): Record<string, unknown> {
  const props: Record<string, { type: string }> = {};
  for (const e of examples) {
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    for (const [k, v] of Object.entries(e)) {
      if (props[k]) continue;
      props[k] = { type: Array.isArray(v) ? "array" : v === null ? "string" : typeof v === "object" ? "object" : typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string" };
    }
  }
  return { type: "object", properties: props };
}

export type Recorded = { connection: string; tool: string; args: unknown };
export type CaseRun = {
  id: string;
  final?: string;
  writes: Recorded[];
  misses: string[];
  attempts: string[];
  actions: string[];
  calls: number;
  usd: number;
  input: number;
  cached: number;
  fixed: boolean;
  failed?: string;
};

type ReplayDeps = {
  models: Models;
  databases: ReturnType<typeof evalDatabases>;
  skills: SkillIndex;
  // Agent keys seeded as the team (`core.team`).
  team: readonly string[];
  // The tools offered to the replayed agent: legacy name → argument examples.
  tools: ReadonlyMap<string, readonly unknown[]>;
  // `{ openrouter: { model, effort } }`: the model under test, or the default role pick when unset.
  model?: { model: string; effort: string };
  log(msg: string, fields?: Record<string, unknown>): void;
};

const SpendRow = z.object({ step: z.string(), cost: z.number().nullable(), tokens: z.looseObject({ input: z.number().optional(), cached: z.number().optional() }) });

/** A running replay world: one database, one core, one replayed agent, its standing or case tasks. */
async function world(d: ReplayDeps, agentKey: string, o: { ownerName: string; clock: { at: number } }) {
  const db = await d.databases.create();
  const ws = WorkspaceId.parse(randomUUID());
  const owner = openStore(loadConfig({ DATABASE_URL: db.url }), { role: "owner" });
  await owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  const user = UserId.parse((await owner.pool.query("insert into core.users (workspace_id, email, name, role) values ($1, 'owner@eval.test', $2, 'owner') returning id", [ws, o.ownerName])).rows[0].id);
  await owner.close();
  // The case being replayed: its tape serves reads, and its writes are recorded against it.
  // A recorded call serves once, in tape order: a repeated read gets the next recording, then is a miss.
  const current: { tape: TapeCall[]; used: Set<number>; writes: Recorded[]; misses: string[] } = { tape: [], used: new Set(), writes: [], misses: [] };
  const served = (connection: string, tool: string, args: unknown) => {
    const want = canonicalJSON(args);
    const at = current.tape.findIndex((c, i) => {
      if (current.used.has(i)) return false;
      const m = toolMap(c.tool, c.args);
      return m.kind === "connection" && m.connection === connection && m.tool === tool && canonicalJSON(c.args) === want;
    });
    if (at < 0) return undefined;
    current.used.add(at);
    return current.tape[at];
  };
  const ports: ToolPorts = {
    prepare: async (_ref, c) => ({ args: c.args }),
    async read(_ref, c) {
      const hit = served(c.connection, c.tool, c.args);
      if (!hit) {
        current.misses.push(`${c.connection}.${c.tool}`);
        return { kind: "failed", error: "not_recorded" };
      }
      return hit.error ? { kind: "failed", error: hit.error } : { kind: "ok", result: hit.result ?? "" };
    },
  };
  const executor: Executor = {
    async execute(w) {
      current.writes.push({ connection: w.connection, tool: w.tool, args: w.args });
      const hit = served(w.connection, w.tool, w.args);
      return { outcome: "delivered", result: hit?.result ?? "recorded" };
    },
  };
  const loop = createLoop({
    models: d.models,
    prompts: loadPrompts(PROMPTS_DIR),
    skills: () => d.skills,
    facts: () => ({ ownerName: o.ownerName, timezone: "Asia/Dubai", timeFormat: "12h", agentsOrgs: [] }),
    modules: () => [],
    attests: () => false,
    // The render's clock is the recorded run's, so "now" in the context is the moment the case happened.
    now: () => new Date(o.clock.at),
    log: d.log,
    heartbeatMs: 20_000,
    ackAfterMs: 3_600_000,
  });
  // Only the replayed agent runs the loop, and only inside a case: a teammate handed work, or a wake while the world is
  // set up, ends at once, so nothing outside a case spends or acts.
  const replayed = { id: "", armed: false };
  const core = await startCore(loadConfig({ DATABASE_URL: db.url }), {
    loop: (x) => {
      const built = loop.build(x);
      return { ...built, body: (a) => (a.agent === replayed.id && replayed.armed ? built.body(a) : Promise.resolve({})) };
    },
    secret: () => randomBytes(24).toString("hex"),
    limits: () => ({ dayUsd: 1_000, monthUsd: 10_000, taskUsd: 1_000 }),
    executor,
    tools: ports,
    trueUp: (gen) => d.models.trueUp(gen),
    leaseSeconds: 60,
  });
  const tx = <T>(fn: (w: W) => Promise<T>) => core.store.tx((t) => fn({ tx: t, ws, engine: core.engine, now: () => new Date(), attests: () => false }));
  const q = async (sql: string, params: unknown[] = []) => (await core.store.pool.query(sql, params)).rows;
  const agents = new Map<string, AgentId>();
  for (const key of new Set([...d.team, agentKey])) agents.set(key, await tx((w) => createAgent(w, { key, name: key, model: "eval" })));
  const agent = agents.get(agentKey);
  if (!agent) throw new Error(`replay: no agent ${agentKey}`);
  replayed.id = agent;
  for (const [name, examples] of d.tools) {
    const m = toolMap(name, examples[0]);
    if (m.kind !== "connection") continue;
    await q(
      "insert into core.tools (workspace_id, connection, tool, access, description, input_schema, fenced) values ($1, $2, $3, $4, $5, $6, true) on conflict do nothing",
      [ws, m.connection, m.tool, writes(m.tool) ? "write" : "read", `${m.connection} ${m.tool}`, inferSchema(examples)],
    );
    await q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4) on conflict do nothing", [ws, agent, m.connection, m.tool]);
  }
  const quiet = (task: TaskId) =>
    (async () => {
      const deadline = Date.now() + QUIET_MS;
      for (;;) {
        const rows = await q("select 1 from core.pending where task_id = $1 and (live_run is not null or acked < revision)", [task]);
        if (!rows.length) return;
        if (Date.now() > deadline) throw new Error("replay: the agent did not settle in time");
        await Bun.sleep(100);
      }
    })();
  return {
    ws,
    user,
    agent,
    core,
    tx,
    q,
    quiet,
    current,
    // Settles one case: its tape in force while `fn` delivers its input, then what its attempts spent and said.
    async run(c: EvalCase, task: TaskId, fn: () => Promise<void>): Promise<CaseRun> {
      current.tape = c.tape;
      current.used = new Set();
      current.writes = [];
      current.misses = [];
      o.clock.at = c.at;
      replayed.armed = true;
      const before = new Set((await q("select id from core.attempts where task_id = $1", [task])).map((r) => String(r.id)));
      await fn();
      await quiet(task);
      const attempts = (await q("select id, state, why from core.attempts where task_id = $1 order by started_at", [task])).filter((r) => !before.has(String(r.id)));
      const ids = attempts.map((r) => String(r.id));
      const spend = z.array(SpendRow).parse(await q("select step, cost_usd::float8 as cost, tokens from core.spend where attempt_id = any($1)", [ids]));
      const reply = (await q("select body from core.comments where task_id = $1 and author->>'attempt' = any($2) and kind = 'comment' order by at desc limit 1", [task, ids]))[0];
      const failed = attempts.find((r) => r.state === "failed");
      // What the model asked for, from its stored turns: the judge compares like with like.
      const turns = await q("select m.output from core.model_outputs m join core.attempts a on a.work_item = m.work_item where a.id = any($1) order by m.at", [ids]);
      const actions = turns.flatMap((t) => {
        const turn = Turn.safeParse(t.output);
        return turn.success && turn.data.kind === "calls" ? turn.data.calls.map((k) => action(k.name.replace("__", "."), k.arguments)) : [];
      });
      return {
        id: c.id,
        ...(reply ? { final: String(reply.body) } : {}),
        writes: current.writes,
        misses: current.misses,
        attempts: ids,
        actions,
        calls: spend.length,
        usd: spend.reduce((n, s) => n + (s.cost ?? 0), 0),
        input: spend.reduce((n, s) => n + (s.tokens.input ?? 0), 0),
        cached: spend.reduce((n, s) => n + (s.tokens.cached ?? 0), 0),
        fixed: spend.some((s) => s.step.startsWith("fix")),
        ...(failed ? { failed: String(failed.why ?? "failed").slice(0, 60) } : {}),
      };
    },
    async close() {
      await core.close();
      await db.drop();
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;

async function seedAgent(w: World, c: Pick<EvalCase, "handbook" | "memory">, skills: SkillIndex, model?: { model: string; effort: string }) {
  // Legacy skill names map to the module-qualified ids the index holds (`<module>.<name>`).
  const ids = (c.handbook?.skills ?? []).flatMap((n) => [...skills.keys()].filter((id) => id.endsWith(`.${n}`)).slice(0, 1));
  await w.q("update core.agents set handbook = $2, skills = $3, models = $4 where id = $1", [w.agent, c.handbook?.text ?? "", ids, model ? { openrouter: model } : {}]);
  await w.q("delete from core.memory where agent_id = $1", [w.agent]);
  for (const f of c.memory) await w.q("insert into core.memory (workspace_id, agent_id, fact, src, day) values ($1, $2, $3, $4, $5)", [w.ws, w.agent, f.fact.slice(0, 500), f.src.slice(0, 300), f.date.slice(0, 10)]);
}

// ---- Intake: one window, every batch in recorded order, on one shared task state -----------------------------------

export type OpenTask = { task: string; markers: string[]; assignee: "owner" | string; status: "open" };
// `run`: the case whose attempt filed it (unset for seeded tasks and tasks filed outside a case).
export type TaskState = { number: number; status: string; assignee: string; markers: string[]; comments: number; seeded: boolean; run?: string };
// `after`: the task state right after each run, so a decision is checked against what its own run left.
export type IntakeReplay = { runs: CaseRun[]; tasks: TaskState[]; after: Record<string, TaskState[]>; alerts: { run: string; n: number }[] };

/** Replays an Intake window: batches in recorded order (refused otherwise), core task mutations applied for real. */
export async function replayIntake(d: ReplayDeps, cases: readonly EvalCase[], seed: readonly OpenTask[]): Promise<IntakeReplay> {
  for (let i = 1; i < cases.length; i++) if ((cases[i]?.at ?? 0) < (cases[i - 1]?.at ?? 0)) throw new Error("replay: Intake batches must be delivered in their recorded order");
  const first = cases[0];
  if (!first) return { runs: [], tasks: [], after: {}, alerts: [] };
  const clock = { at: first.at };
  const w = await world(d, first.agent, { ownerName: first.ownerName, clock });
  try {
    const ownerActor: Actor = { kind: "user", user: w.user };
    // The feed is the agent's from the start; its creation wake runs unarmed and ends at once.
    const standing = await w.tx((x) => createTask(x, { title: "Intake feed", assignee: { agent: w.agent }, by: ownerActor, authority: "owner" }));
    await w.quiet(standing);
    await w.q("insert into core.subscriptions (workspace_id, agent_id, task_id, kinds) values ($1, $2, $3, '{intake.*}')", [w.ws, w.agent, standing]);
    for (const t of seed) {
      const to = t.assignee === "owner" ? { user: w.user } : { agent: AgentId.parse((await w.q("select id from core.agents where key = $1", [t.assignee]))[0]?.id) };
      await w.tx((x) => createTask(x, { title: `Open task ${t.task}`, assignee: to, by: ownerActor, authority: "owner", markers: t.markers }));
    }
    const seeded = new Set((await w.q("select id from core.tasks where id <> $1", [standing])).map((r) => String(r.id)));
    const runs: CaseRun[] = [];
    const snapshot = async (): Promise<TaskState[]> => {
      const runOf = new Map(runs.flatMap((r) => r.attempts.map((a) => [a, r.id] as const)));
      return (
      await w.q(
        `select t.id, t.number, t.status, t.created_by->>'attempt' as attempt, coalesce(g.key, case when t.assignee_user_id is not null then 'owner' end) as assignee,
                coalesce((select array_agg(m.marker) from core.task_markers m where m.task_id = t.id), '{}') as markers,
                (select count(*)::int from core.comments c where c.task_id = t.id and c.author->>'kind' = 'agent') as comments
         from core.tasks t left join core.agents g on g.id = t.assignee_agent_id where t.id <> $1`,
        [standing],
      )
    ).map((r) => {
      const run = runOf.get(String(r.attempt ?? ""));
      return { number: Number(r.number), status: String(r.status), assignee: String(r.assignee ?? ""), markers: z.array(z.string()).parse(r.markers), comments: Number(r.comments), seeded: seeded.has(String(r.id)), ...(run ? { run } : {}) };
    });
    };
    const after: Record<string, TaskState[]> = {};
    const alerts: { run: string; n: number }[] = [];
    for (const c of cases) {
      // Each batch runs on its own day's handbook, skills and memory.
      await seedAgent(w, c, d.skills, d.model);
      const alerted = async () => Number((await w.q("select count(*)::int as n from events.log where kind = 'notice.owner' and body->>'kind' = 'alert'"))[0]?.n ?? 0);
      const before = await alerted();
      runs.push(
        await w.run(c, standing, () =>
          w.tx(async (x) => {
            await enqueue(x, {
              agent: w.agent,
              task: standing,
              key: `batch:${c.id}`,
              input: { sender: { kind: "connector", connection: "intake", externalId: "batch", attestedOwner: false }, authority: "external", body: { kind: "intake.batch", items: c.inputs[0]?.items ?? [] } },
            });
          }),
        ),
      );
      after[c.id] = await snapshot();
      alerts.push({ run: c.id, n: (await alerted()) - before });
    }
    return { runs, tasks: await snapshot(), after, alerts };
  } finally {
    await w.close();
  }
}

// ---- Aiden: one case per database --------------------------------------------------------------------------------

// `effects`: what took effect in the core (tasks filed, comments, closes, owner notices), for the judge.
export type AidenReplay = CaseRun & { delegated: string[]; effects: string[] };

/** Replays one chief-of-staff job: its task and conversation as recorded, then its new input, on a fresh database. */
export async function replayAiden(d: ReplayDeps, c: EvalCase): Promise<AidenReplay> {
  const w = await world(d, c.agent, { ownerName: c.ownerName, clock: { at: c.at } });
  try {
    await seedAgent(w, c, d.skills, d.model);
    const ownerActor: Actor = { kind: "user", user: w.user };
    // Seeded on the owner, so the history wakes no one; the agent's earlier replies are its own (a finished attempt).
    const task = await w.tx((x) => createTask(x, { title: c.task.title || "Task", body: c.task.body, assignee: { user: w.user }, by: ownerActor, authority: "owner" }));
    const history = AttemptId.parse(`history:${randomUUID()}`);
    await w.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, -1, 0, $2, 'done')", [w.ws, history, w.agent, task]);
    await w.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state) values ($1, $2, $3, $4, $2, $2, 'owner', 'done')", [w.ws, history, w.agent, task]);
    const other: Actor = { kind: "connector", connection: "history", externalId: "history", attestedOwner: false };
    for (const l of c.task.comments) {
      const by: Actor = l.who === "owner" ? ownerActor : l.who === "self" ? { kind: "agent", agent: w.agent, attempt: history } : other;
      await w.tx((x) => comment(x, task, { body: l.text || "(empty)", by }));
    }
    for (const n of c.inputs) await w.tx((x) => comment(x, task, { body: n.text ?? "", by: n.kind === "owner" ? ownerActor : other }));
    const run = await w.run(c, task, () => w.tx((x) => assign(x, task, { to: { agent: w.agent }, by: ownerActor, authority: "owner" })).then(() => undefined));
    const delegated = (await w.q("select g.key from core.tasks t join core.agents g on g.id = t.assignee_agent_id where t.parent_id = $1 or (t.id <> $1 and t.created_by->>'agent' = $2)", [task, w.agent])).map((r) =>
      String(r.key),
    );
    const filed = await w.q(
      `select t.title, t.status, coalesce(g.key, 'owner') as assignee from core.tasks t left join core.agents g on g.id = t.assignee_agent_id
       where t.id <> $1 and t.created_by->>'agent' = $2 order by t.number`,
      [task, w.agent],
    );
    const told = await w.q("select body->>'kind' as kind, body->>'text' as text from events.log where kind = 'notice.owner' and actor->>'agent' = $1 order by position", [w.agent]);
    const closed = (await w.q("select status from core.tasks where id = $1", [task]))[0]?.status;
    const effects = [
      ...filed.map((r) => action(`filed a task for ${String(r.assignee)} (${String(r.status)})`, String(r.title))),
      ...told.map((r) => action(`told the owner (${String(r.kind)})`, String(r.text ?? ""))),
      ...(closed === "done" || closed === "cancelled" ? [`closed this task as ${String(closed)}`] : []),
    ];
    return { ...run, delegated, effects };
  } finally {
    await w.close();
  }
}

