import { canonicalJson } from "@aidenhq/core-sdk";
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
import type { ModuleTool } from "./schemas.ts";
import { action, toolMap, writes } from "./tool-map.ts";

// Tape replay: the real loop on a disposable Postgres through `startCore`, with connection reads served from the
// recorded tape and connection writes recorded as outcomes, never sent. Core tools run for real on the replay's tasks.

const migrations = new URL("../migrations/", import.meta.url);
const QUIET_MS = 15 * 60_000;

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

/**
 * A JSON Schema for a tool the tape names but no module declares, from the argument shapes the agent was seen to send: a
 * key rarely sent (under a fifth of five or more calls, such as a misnamed one) is left out, so the shape most calls used is offered.
 */
function inferSchema(examples: readonly unknown[]): Record<string, unknown> {
  const objects = examples.filter((e): e is Record<string, unknown> => !!e && typeof e === "object" && !Array.isArray(e));
  const seen = new Map<string, { n: number; type: string }>();
  for (const e of objects)
    for (const [k, v] of Object.entries(e)) {
      const type = Array.isArray(v) ? "array" : v === null ? "string" : typeof v === "object" ? "object" : typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string";
      seen.set(k, { n: (seen.get(k)?.n ?? 0) + 1, type: seen.get(k)?.type ?? type });
    }
  const props = Object.fromEntries([...seen].filter(([, s]) => objects.length < 5 || s.n * 5 >= objects.length).map(([k, s]) => [k, { type: s.type }]));
  // A read the legacy run made as shell has no recorded arguments to infer from: any are accepted.
  return { type: "object", properties: props, additionalProperties: true };
}

export type Recorded = { connection: string; tool: string; args: unknown };
export type CaseRun = {
  id: string;
  final?: string;
  writes: Recorded[];
  misses: string[];
  attempts: string[];
  // Each attempt's end, and every model output it made (a failed attempt's too): what a `malformed_output` is diagnosed from.
  ended: { state: string; why: string | null }[];
  outputs: unknown[];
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
  // Every read the store recorded, with its time: a read the case's own tape lacks is served the same read as recorded last
  // at or before the case (a chat's info, Intake's rules, a thread another batch read).
  reads?: ReadonlyMap<string, readonly StoreRead[]>;
  // The tools offered to the replayed agent: legacy name → argument examples.
  tools: ReadonlyMap<string, readonly unknown[]>;
  // The modules' real tool declarations by `<connection>.<tool>`: a tool the tape names that is declared here is offered with them; any other with a schema inferred from the tape.
  declared?: ReadonlyMap<string, ModuleTool>;
  // The core tools the agent's module grants it (`fleet_status`, `change_settings`, …): granted in the replay as in the core.
  core?: readonly string[];
  // `{ openrouter: { model, effort } }`: the model under test, or the default role pick when unset.
  model?: { model: string; effort: string };
  log(msg: string, fields?: Record<string, unknown>): void;
};

// A failed call's row may carry no token counts.
const SpendRow = z.object({ step: z.string(), cost: z.number().nullable(), tokens: z.looseObject({ input: z.number().optional(), cached: z.number().optional() }).nullable() });

const Legacy = z.looseObject({
  identifier: z.string().optional(),
  title: z.string().optional(),
  assignee: z.string().optional(),
  description: z.string().optional(),
  state: z.union([z.string(), z.looseObject({ kind: z.string().optional() })]).optional(),
  comments: z.array(z.looseObject({ body: z.string().optional() })).optional(),
  tasks: z.array(z.looseObject({ identifier: z.string().optional(), title: z.string().optional(), assignee: z.string().optional(), state: z.unknown().optional() })).optional(),
});
const legacyNumber = (id: unknown) => {
  const n = typeof id === "string" ? /^[A-Z]+-(\d+)$/.exec(id.trim())?.[1] : undefined;
  return n ? Number(n) : undefined;
};
/** A legacy tool result's JSON, inside its untrusted-data fence when it has one. */
const legacyJson = (result: string): unknown => {
  try {
    return JSON.parse(/<untrusted-data[^>]*>\s*([\s\S]*?)\s*<\/untrusted-data>/.exec(result)?.[1] ?? result);
  } catch {
    return undefined;
  }
};
const doneState = (s: unknown) => (typeof s === "string" ? s : z.looseObject({ kind: z.string().optional() }).safeParse(s).data?.kind) === "done";

/** The legacy tasks a tape read, from its own recorded results: number, title, body, assignee (an agent key), whether done, comment texts. */
function* tapeTasks(tape: readonly TapeCall[]): Generator<{ number: number; fields: { title: string; body: string; done: boolean; assignee?: string; markers?: string[]; lines?: string[] } }> {
  for (const c of tape) {
    if (c.error || !c.result || !c.tool.startsWith("paperclip_tasks.task_")) continue;
    const r = Legacy.safeParse(legacyJson(c.result));
    if (!r.success) continue;
    const arg = z.looseObject({ issue: z.unknown().optional(), task: z.unknown().optional() }).safeParse(c.args).data;
    const tool = c.tool.slice("paperclip_tasks.".length);
    if (tool === "task_get") {
      const n = legacyNumber(r.data.identifier ?? arg?.issue ?? arg?.task);
      if (n !== undefined) yield { number: n, fields: { title: r.data.title ?? "", body: r.data.description ?? "", done: doneState(r.data.state), ...(r.data.assignee ? { assignee: r.data.assignee } : {}) } };
    } else if (tool === "task_comments") {
      const n = legacyNumber(arg?.issue);
      if (n !== undefined) yield { number: n, fields: { title: "", body: "", done: false, lines: (r.data.comments ?? []).flatMap((m) => (m.body ? [m.body] : [])) } };
    } else if (tool === "task_list" || tool === "task_search") {
      // A search by a source marker found these tasks under it.
      const marker = z.looseObject({ query: z.string().optional(), marker: z.string().optional() }).safeParse(c.args).data;
      const sought = [marker?.marker, marker?.query].find((m) => m?.startsWith("source:"));
      for (const t of r.data.tasks ?? []) {
        const n = legacyNumber(t.identifier);
        if (n !== undefined) yield { number: n, fields: { ...(sought ? { markers: [sought] } : {}), title: t.title ?? "", body: "", done: doneState(t.state), ...(t.assignee ? { assignee: t.assignee } : {}) } };
      }
    }
  }
}

// Reads the legacy agent made by a batch id the new core never hands out: served from the case's inline batch, never a tape miss.
type Batch = NonNullable<EvalCase["inputs"][number]["items"]>;
type Query = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
// The tool's own answer shape: the item, its conversation and its conversation's open task in the replay (`open_task`),
// then the source's fields.
const INLINE_READS: Record<string, (batch: Batch, q: Query) => Promise<string>> = {
  "intake.intake_items": async (batch, q) => {
    const open = new Map(
      (await q("select m.marker, t.number from core.task_markers m join core.tasks t on t.id = m.task_id where t.status not in ('done', 'cancelled') and m.marker = any($1)", [batch.map((b) => `source:${b.conv}`)])).map(
        (r) => [String(r["marker"]), String(r["number"])] as const,
      ),
    );
    const items = batch.map((b) => {
      const task = open.get(`source:${b.conv}`);
      return { item: b.item, conversation: b.conv, ...z.record(z.string(), z.unknown()).catch({}).parse(b.refs), ...(task ? { open_task: task } : {}) };
    });
    return JSON.stringify({ items, done: true });
  },
};

// Arguments that size or format an answer, not what it is about: a read that differs only in them is the same read.
const SIZING = new Set(["limit", "max_results", "num_results", "response_format", "format", "full"]);
const sized = (args: unknown): unknown =>
  args && typeof args === "object" && !Array.isArray(args) ? Object.fromEntries(Object.entries(args).filter(([k]) => !SIZING.has(k))) : (args ?? null);
// A read of who someone is (a person's profile, the owner's account) changes rarely and carries no messages: any recording
// answers it. A chat's info is not one (its unread count and mute state change).
const STATIC_READ = /(_profile|_owner|whoami)$/;
// Any other read is served only from a recording this close to the case: an older state (a deploy generation, a PR's
// checks) would mislead the agent rather than inform it.
const FRESH_MS = 60 * 60_000;
// A read with no arguments at all: a source's state (Intake's rules, who the owner is), not a page of anything.
const noArgs = (args: unknown) => args === null || args === undefined || canonicalJson(args) === "{}";

/**
 * The same read (same tool, same arguments but sizing) as the store recorded it last in the hour before `at`; a read with
 * no arguments (a source's state, such as Intake's rules) falls back to the first in the hour after it. A read of who
 * someone is takes any recording, nearest first before. Never a later answer otherwise.
 */
function latest(list: readonly StoreRead[] | undefined, at: number, tool: string, args: unknown): string | undefined {
  const want = canonicalJson(sized(args));
  const same = (list ?? []).filter((s) => s.args === want);
  const before = same.filter((s) => s.at <= at && (s.at >= at - FRESH_MS || STATIC_READ.test(tool)));
  if (before.length) return before.reduce((a, b) => (b.at > a.at ? b : a)).result;
  const after = same.filter((s) => s.at > at && (s.at <= at + FRESH_MS || STATIC_READ.test(tool)));
  return after.length && (noArgs(args) || STATIC_READ.test(tool)) ? after.reduce((a, b) => (b.at < a.at ? b : a)).result : undefined;
}

type StoreRead = { at: number; args: string; result: string };
/** Every connection read in the store's tapes, by tool, with its record's time and its arguments but sizing. */
export function storeReads(jobs: readonly { rec: { at: number; expected: { tape?: readonly TapeCall[] | undefined } } }[]): Map<string, StoreRead[]> {
  const out = new Map<string, StoreRead[]>();
  for (const { rec } of jobs)
    for (const c of rec.expected.tape ?? []) {
      const m = toolMap(c.tool, c.args);
      if (m.kind !== "connection" || writes(m.tool) || c.error || c.result === undefined) continue;
      const name = `${m.connection}.${m.tool}`;
      out.set(name, [...(out.get(name) ?? []), { at: rec.at, args: canonicalJson(sized(c.args)), result: c.result }]);
    }
  return out;
}

/** A running replay world: one database, one core, one replayed agent, its standing or case tasks. */
async function world(d: ReplayDeps, agentKey: string, o: { ownerName: string; clock: { at: number } }) {
  const db = await d.databases.create();
  const ws = WorkspaceId.parse(randomUUID());
  const owner = openStore(loadConfig({ DATABASE_URL: db.url }), { role: "owner" });
  await owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  const user = UserId.parse((await owner.pool.query("insert into core.users (workspace_id, email, name, role) values ($1, 'owner@eval.test', $2, 'owner') returning id", [ws, o.ownerName])).rows[0].id);
  // A timed wake the agent sets is an outcome, never run: the render clock is the recorded moment while the engine's is
  // now, so a wake "in 30 minutes" would fire at once and the agent would loop on its own reminders.
  await owner.pool.query(`
    create table public.eval_wakes (like core.wakes);
    grant select on public.eval_wakes to aidenhq_app;
    create function public.eval_hold_wake() returns trigger language plpgsql security definer set search_path = pg_catalog as $$
      begin insert into public.eval_wakes select (new).*; return null; end $$;
    create trigger eval_hold_wake before insert on core.wakes for each row execute function public.eval_hold_wake();`);
  await owner.close();
  // The case being replayed: its tape serves reads, and its writes are recorded against it.
  // A recorded call serves once, in tape order: a repeated read gets the next recording, then is a miss.
  const current: { tape: TapeCall[]; uses: Map<string, number>; writes: Recorded[]; misses: string[]; batch: Batch } = { tape: [], uses: new Map(), writes: [], misses: [], batch: [] };
  const served = (connection: string, tool: string, args: unknown, sizes: boolean) => {
    const want = canonicalJson(sized(args));
    const exactly = canonicalJson(args ?? null);
    const unused = (match: "exact" | "sized" | "shell") =>
      current.tape.findIndex((c, i) => {
        const m = toolMap(c.tool, c.args);
        if (match === "shell") return m.kind === "shell_read" && m.reads.filter((r) => r.connection === connection && r.tool === tool).length > (current.uses.get(`${i}:${connection}.${tool}`) ?? 0);
        const same = match === "exact" ? canonicalJson(c.args ?? null) === exactly : canonicalJson(sized(c.args)) === want;
        return m.kind === "connection" && m.connection === connection && m.tool === tool && !current.uses.has(`${i}`) && same;
      });
    // The same call first, then one that differs only in sizing (a read); else a shell read of that tool (`gh`), whose
    // output answers it whatever the arguments (once per read it made).
    const exact = (() => {
      const e = unused("exact");
      return e >= 0 || !sizes ? e : unused("sized");
    })();
    const at = exact >= 0 ? exact : unused("shell");
    if (at < 0) return undefined;
    const key = exact >= 0 ? `${at}` : `${at}:${connection}.${tool}`;
    current.uses.set(key, (current.uses.get(key) ?? 0) + 1);
    return current.tape[at];
  };
  const ports: ToolPorts = {
    prepare: async (_ref, c) => ({ args: c.args }),
    async read(_ref, c) {
      const hit = served(c.connection, c.tool, c.args, true);
      // The legacy agent read its batch by id; the new core delivers it inline, and these reads return that delivery.
      const inline = await INLINE_READS[`${c.connection}.${c.tool}`]?.(current.batch, q);
      if (inline !== undefined) return { kind: "ok", result: inline };
      const stored = hit ? undefined : latest(d.reads?.get(`${c.connection}.${c.tool}`), o.clock.at, c.tool, c.args);
      if (stored !== undefined) return { kind: "ok", result: stored };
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
      const hit = served(w.connection, w.tool, w.args, false);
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
  // The tools' names are `<connection>.<tool>`, as `vocabulary` makes them.
  for (const [name, examples] of d.tools) {
    const dot = name.indexOf(".");
    const connection = name.slice(0, dot);
    const tool = name.slice(dot + 1);
    const real = d.declared?.get(name);
    await q(
      "insert into core.tools (workspace_id, connection, tool, access, description, input_schema, fenced) values ($1, $2, $3, $4, $5, $6, true) on conflict do nothing",
      [ws, connection, tool, writes(tool) ? "write" : "read", real?.description || `${connection} ${tool}`, real?.schema ?? inferSchema(examples)],
    );
    await q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4) on conflict do nothing", [ws, agent, connection, tool]);
  }
  if (d.core?.length) await q("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, 'core', tool from core.tools where workspace_id = $1 and connection = 'core' and tool = any($3) on conflict do nothing", [ws, agent, d.core]);
  // `settled`: nothing owed or running. `failed`: the last attempt failed and core parked its input (owed, never retried by
  // itself: the board shows it failed). `unsettled`: still running after QUIET_MS.
  const quiet = async (task: TaskId): Promise<"settled" | "failed" | "unsettled"> => {
    const deadline = Date.now() + QUIET_MS;
    for (;;) {
      const rows = z
        .array(z.object({ live: z.boolean(), owed: z.boolean(), parked: z.boolean() }))
        .parse(await q("select live_run is not null as live, acked < revision as owed, coalesce(failed_rev >= revision, false) as parked from core.pending where task_id = $1", [task]));
      if (!rows.some((r) => r.live || (r.owed && !r.parked))) return rows.some((r) => r.owed) ? "failed" : "settled";
      if (Date.now() > deadline) return "unsettled";
      await Bun.sleep(100);
    }
  };
  // The tasks a tape read (`WOR-n` in `task_get`, `task_comments`, `task_list`, `task_search`), made from its own recorded
  // answers under their legacy numbers, so the new run sees the world the legacy run saw. Assigned to the owner: seeding wakes no one.
  // Legacy numbers already given to a task the tape read (or to the case's own task).
  const legacy = new Set<number>();
  const seed = async (tape: readonly TapeCall[]) => {
    const found = new Map<number, { title: string; body: string; done: boolean; assignee?: string; markers: string[]; lines: string[] }>();
    for (const t of tapeTasks(tape)) {
      const old = found.get(t.number);
      const assignee = t.fields.assignee ?? old?.assignee;
      found.set(t.number, { title: t.fields.title || old?.title || "", body: t.fields.body || old?.body || "", done: t.fields.done || old?.done === true, ...(assignee ? { assignee } : {}), markers: [...new Set([...(old?.markers ?? []), ...(t.fields.markers ?? [])])], lines: [...(old?.lines ?? []), ...(t.fields.lines ?? [])] });
    }
    const by: Actor = { kind: "user", user };
    const history: Actor = { kind: "connector", connection: "history", externalId: "history", attestedOwner: false };
    for (const [number, f] of found) {
      if (legacy.has(number)) {
        // Seeded by an earlier case: only what it lacked is filled in, never what the replay changed since.
        await q("update core.tasks set title = $3 where workspace_id = $1 and number = $2 and title = 'Task ' || $2 and $3 <> ''", [ws, number, f.title]);
        await q("update core.tasks set body = $3 where workspace_id = $1 and number = $2 and body = '' and $3 <> ''", [ws, number, f.body]);
        continue;
      }
      legacy.add(number);
      // A replay-made task holding the number steps aside: the number means the legacy task.
      await q("update core.tasks set number = (select max(number) + 1 from core.tasks where workspace_id = $1) where workspace_id = $1 and number = $2", [ws, number]);
      const id = await tx((x) => createTask(x, { title: f.title || `Task ${number}`, body: f.body, assignee: { user }, by, authority: "owner", ...(f.markers.length ? { markers: f.markers } : {}) }));
      await q("update core.tasks set number = $2, status = $3 where id = $1", [id, number, f.done ? "done" : "open"]);
      // The history goes in while the owner holds the task, so it wakes no one; then it is handed to its legacy assignee, again with no event.
      for (const line of f.lines) await tx((x) => comment(x, id, { body: line, by: history }));
      const to = f.assignee ? (await q("select id from core.agents where key = $1", [f.assignee]))[0]?.id : undefined;
      if (to) await q("update core.tasks set assignee_agent_id = $2, assignee_user_id = null where id = $1", [id, to]);
    }
  };
  return {
    ws,
    user,
    agent,
    core,
    tx,
    q,
    quiet,
    seed,
    legacy,
    current,
    // Settles one case: its tape in force while `fn` delivers its input, then what its attempts spent and said.
    // A replay that breaks (a harness fault, not the agent's) is that case's failure, never the whole run's.
    async run(c: EvalCase, task: TaskId, fn: () => Promise<void>): Promise<CaseRun> {
      try {
        return await runCase(c, task, fn);
      } catch (e) {
        d.log("replay: the case broke", { case: c.id, err: String(e instanceof Error ? e.message : e).slice(0, 200) });
        replayed.armed = false;
        return { id: c.id, writes: [], misses: [], attempts: [], ended: [], outputs: [], actions: [], calls: 0, usd: 0, input: 0, cached: 0, fixed: false, failed: "replay_error" };
      }
    },
    async close() {
      await core.close();
      await db.drop();
    },
  };
  async function runCase(c: EvalCase, task: TaskId, fn: () => Promise<void>): Promise<CaseRun> {
    current.tape = c.tape;
    current.uses = new Map();
    current.writes = [];
    current.misses = [];
    current.batch = c.inputs[0]?.items ?? [];
    o.clock.at = c.at;
    await seed(c.tape);
    replayed.armed = true;
    const before = new Set((await q("select id from core.attempts where task_id = $1", [task])).map((r) => String(r.id)));
    await fn();
    const settled = await quiet(task);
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
      ended: attempts.map((r) => ({ state: String(r.state), why: r.why ? String(r.why) : null })),
      outputs: turns.map((t) => t.output),
      actions,
      calls: spend.length,
      usd: spend.reduce((n, s) => n + (s.cost ?? 0), 0),
      input: spend.reduce((n, s) => n + (s.tokens?.input ?? 0), 0),
      cached: spend.reduce((n, s) => n + (s.tokens?.cached ?? 0), 0),
      fixed: spend.some((s) => s.step.startsWith("fix")),
      ...(failed ? { failed: String(failed.why ?? "failed").slice(0, 60) } : settled !== "settled" ? { failed: "unsettled" } : {}),
    };
  }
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
export type IntakeReplay = { runs: CaseRun[]; tasks: TaskState[]; start: TaskState[]; after: Record<string, TaskState[]>; alerts: { run: string; n: number }[] };

/** Replays an Intake window: batches in recorded order (refused otherwise), core task mutations applied for real. */
export async function replayIntake(d: ReplayDeps, cases: readonly EvalCase[], seed: readonly OpenTask[]): Promise<IntakeReplay> {
  for (let i = 1; i < cases.length; i++) if ((cases[i]?.at ?? 0) < (cases[i - 1]?.at ?? 0)) throw new Error("replay: Intake batches must be delivered in their recorded order");
  const first = cases[0];
  if (!first) return { runs: [], tasks: [], start: [], after: {}, alerts: [] };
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
      const id = await w.tx((x) => createTask(x, { title: `Open task ${t.task}`, assignee: to, by: ownerActor, authority: "owner", markers: t.markers }));
      // Under its legacy number, so a later tape's reads of it (and the agent's comments on it) name this task.
      const n = legacyNumber(t.task) ?? (/^\d+$/.test(t.task) ? Number(t.task) : undefined);
      if (n !== undefined && !w.legacy.has(n)) {
        await w.q("update core.tasks set number = (select max(number) + 1 from core.tasks where workspace_id = $1) where workspace_id = $1 and number = $2", [w.ws, n]);
        // Titled as a tape-seeded task is, so a tape that reads it later fills in its title.
        await w.q("update core.tasks set number = $2, title = $3 where id = $1", [id, n, `Task ${n}`]);
        w.legacy.add(n);
      }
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
    // The state before the first batch: what the first run's effects are measured against.
    const start = await snapshot();
    const alerts: { run: string; n: number }[] = [];
    let stopped = false;
    for (const c of cases) {
      // A batch still running after the quiet limit would read the next batch's tape: the rest of the window is not run.
      stopped ||= runs.at(-1)?.failed === "unsettled";
      if (stopped) {
        runs.push({ id: c.id, writes: [], misses: [], attempts: [], ended: [], outputs: [], actions: [], calls: 0, usd: 0, input: 0, cached: 0, fixed: false, failed: "not_run" });
        after[c.id] = [];
        alerts.push({ run: c.id, n: 0 });
        continue;
      }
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
    return { runs, tasks: await snapshot(), start, after, alerts };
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
    // Under the number the legacy run knew it by, so the tape's own references to it resolve.
    if (c.number !== undefined) {
      await w.q("update core.tasks set number = $2 where id = $1", [task, c.number]);
      w.legacy.add(c.number);
    }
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
    const blocked = z.array(z.object({ blockers: z.array(z.number()) })).parse(await w.q("select coalesce(body->'blockers', '[]'::jsonb) as blockers from events.log where kind = 'task.blocked' and actor->>'agent' = $1 order by position", [w.agent]));
    const reminders = z.array(z.object({ due_at: z.date(), note: z.string() })).parse(await w.q("select due_at, note from public.eval_wakes order by due_at"));
    const closed = (await w.q("select status from core.tasks where id = $1", [task]))[0]?.status;
    const effects = [
      ...filed.map((r) => action(`filed a task for ${String(r.assignee)} (${String(r.status)})`, String(r.title))),
      ...told.map((r) => action(`told the owner (${String(r.kind)})`, String(r.text ?? ""))),
      ...reminders.map((r) => action("core.remind_at", { at: r.due_at.toISOString(), note: r.note })),
      ...blocked.map((b) => action("core.task_block", { blocked_by: b.blockers })),
      ...(closed === "done" || closed === "cancelled" ? [`closed this task as ${String(closed)}`] : []),
    ];
    return { ...run, delegated, effects };
  } finally {
    await w.close();
  }
}

