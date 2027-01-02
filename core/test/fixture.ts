import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentRuns } from "../src/sandbox/index.ts";
import type { createLoop, HostPorts } from "../src/loop/index.ts";
import { AgentId, TaskId, WorkspaceId, type Actor, type Authority, type UserId } from "../src/kinds/index.ts";
import { startCore, type Billing, type FleetHost } from "../src/runtime/index.ts";
import type { BoardOpts } from "../src/board/index.ts";
import type { Store, Tx } from "../src/store/index.ts";
import type { AttemptRef } from "../src/kinds/index.ts";
import type { Limits } from "../src/policy/index.ts";
import type { ModuleHostOpts } from "../src/modhost/index.ts";
import type { SettingsPorts, UpdaterClient } from "../src/settings/index.ts";
import type { Executor, ReviewHook, SendGate, ToolPorts } from "../src/writes/index.ts";
import { createAgent, createTask, type AttemptBody, type ConsumerPorts, type W } from "../src/work/index.ts";
import { dropModuleRoles, withDb } from "./harness.ts";
import { until } from "./until.ts";
import { fileVault } from "./file-vault.ts";

// Module bundles are keyed by content, so every world of this test process shares one private cache: a module is bundled once
// per file, not once per world. Under `bun test` it lives in the run's temporary folder (test/preload.ts), removed with it: the
// test runner fires no `exit`. The exit hook is for other callers (`bun run dev:board`).
// A short name: boardHost's worker sockets sit below it, within macOS's 103-byte socket path.
const BUNDLES = mkdtempSync(join(tmpdir(), "b-"));
process.on("exit", () => rmSync(BUNDLES, { recursive: true, force: true }));

// An event as a module subscriber receives it.
export type Delivered = Parameters<NonNullable<ConsumerPorts["subscribers"]>["handle"]>[2][number];
export const owner = (user: UserId): Actor => ({ kind: "user", user });
export const external: Actor = { kind: "connector", connection: "slack", externalId: "U1", attestedOwner: false };

// A scripted agent that writes. Woken to settle a write its checks could not confirm, it only looks, as an agent is told to: a
// body that made its call again would send a second write, into whichever test runs by then.
export const writing = (f: AttemptBody): AttemptBody => async (a) => (a.inputs.some((i) => (i.body as { kind?: string } | null)?.kind === "write.unresolved") ? {} : f(a));

// A running core on a fresh database: one workspace, an owner, scripted bodies per agent, a movable clock.
export type WorldOpts = {
  attests?: (c: string) => boolean;
  modelWorked?: Parameters<typeof startCore>[1]["modelWorked"];
  replyExpiryMs?: number;
  attempts?: number;
  executor?: Executor;
  accountOf?: (connection: string) => Promise<string | null | undefined>;
  review?: ReviewHook;
  tools?: ToolPorts;
  limits?: Limits;
  gate?: SendGate;
  settings?: SettingsPorts;
  updater?: UpdaterClient;
  fleetHost?: FleetHost;
  hostStartup?: boolean;
  // The scheduler posts the modules' cron ticks (default off: a test sends the ticks it means, so a minute boundary never adds one).
  moduleTicks?: boolean;
  // The reply posted after the last retry, as the loop gives it, over the scripted bodies.
  failedReply?: (tx: Tx, ref: AttemptRef) => Promise<string | undefined>;
  // The agent loop instead of scripted bodies.
  loop?: (x: { store: Store; billing: Billing; attests(connection: string): boolean; runs?: AgentRuns; host?: HostPorts }) => { body: AttemptBody; failedReply?: (tx: Tx, ref: AttemptRef) => Promise<string | undefined>; review?: ReviewHook; agentCalls?: ReturnType<ReturnType<typeof createLoop>["build"]>["agentCalls"] };
  // The upgrade check's re-check of a held notice before the digest sends it.
  upgradeReview?: Parameters<typeof startCore>[1]["upgradeReview"];
  leaseSeconds?: number;
  // The due check's pace: a test that proves the check itself turns the backstop off.
  dueClock?: Parameters<typeof startCore>[1]["dueClock"];
  modules?: Omit<ModuleHostOpts, "ws" | "checkSecret">;
  // The models the kernel's own calls run on (default: none, so it makes none).
  models?: Parameters<typeof startCore>[1]["models"];
  sources?: Omit<NonNullable<Parameters<typeof startCore>[1]["sources"]>, "ws">;
  sourceNeeds?: Parameters<typeof startCore>[1]["sourceNeeds"];
  http?: { port: number };
  probeKey?: string;
  consumer?: Parameters<typeof startCore>[1]["consumer"];
  // Admission in place of the request policy's: a routing test that files a colleague's summons as it did before admission.
  admission?: Parameters<typeof startCore>[1]["admission"];
  // The Board, with stand-ins for what the kernel always gives it (the model catalog, the release proof, plan sign-in) unless the test sets them.
  board?: Omit<BoardOpts, "ws" | "models" | "boxProof" | "provider" | "library"> & Partial<Pick<BoardOpts, "models" | "boxProof" | "provider" | "library">>;
  apps?: Parameters<typeof startCore>[1]["apps"];
  // Task search's models (the approval cards' summaries and the task summaries run on them); absent, none are written.
  search?: Omit<NonNullable<Parameters<typeof startCore>[1]["search"]>, "ws">;
  // A held core: nothing claims, schedules or delivers until `whenOpen` resolves (the cutover's pre-reopen state).
  reopen?: { whenOpen(): Promise<void>; isOpen(): boolean };
  sandbox?: Parameters<typeof startCore>[1]["sandbox"];
  trueUp?: (gen: string) => Promise<number | undefined>;
  // The optional subsystems the test boots, as values it imports (`boardPart`, `appsPart`, `cutoverPart`): a world composes
  // only these, so a test's import graph reaches only what it runs. The `board` and `apps` options need theirs.
  parts?: Parameters<typeof startCore>[1]["parts"];
  // A restart: the core starts again on an earlier world's database and workspace (after that world's `stop()`).
  restart?: { db: Awaited<ReturnType<typeof withDb>>; ws: WorkspaceId; ownerId: UserId };
};
const refusedProvider = async () => ({ kind: "refused" as const, code: "not_set_up", why: "this test world signs in to no model provider" });
// A Board world's library: where fetched modules land and its git cache, in a folder of the world's own (no marketplace is saved, so nothing is fetched).
const boardLibrary = (): BoardOpts["library"] => {
  const dir = mkdtempSync(join(BUNDLES, "library-"));
  return { root: join(dir, "modules"), fetch: { cacheDir: join(dir, "cache") } };
};
const BOARD_PARTS: Pick<BoardOpts, "models" | "boxProof" | "provider"> = {
  models: { catalog: () => "cold" },
  boxProof: { release: "test", ask: async () => ({ notConfigured: true, proofs: [] }), results: async () => [] },
  provider: () => ({ connect: refusedProvider, test: refusedProvider, disconnect: refusedProvider, setKey: refusedProvider, recheck: async () => undefined }),
};
// A module host for a Board world: over `official` (a folder of fixture modules), else over an empty folder.
export function boardHost(official?: string): Omit<ModuleHostOpts, "ws" | "checkSecret"> {
  const dir = mkdtempSync(join(BUNDLES, "host-"));
  for (const d of ["official", "run", "vault"]) mkdirSync(join(dir, d));
  return { bundleDir: BUNDLES, dirs: { official: official ?? join(dir, "official") }, runDir: join(dir, "run"), vault: fileVault(join(dir, "vault")) };
}

export async function world(o: WorldOpts = {}) {
  const db = o.restart?.db ?? (await withDb());
  const ws = o.restart?.ws ?? WorkspaceId.parse(randomUUID());
  // `frozenAt`, when set, stops the clock there (a tape replay's requests carry the time they were recorded at).
  const clock: { offsetMs: number; frozenAt?: number } = { offsetMs: 0 };
  const now = () => new Date(clock.frozenAt ?? Date.now() + clock.offsetMs);
  const calls = new Map<string, number>();
  // A task's first run starts the moment it is created, so a body set after its agent's work began loses the race: the default
  // body answers that run. The registry refuses a set once the default body has answered a run for the agent; install the body
  // before creating the agent's tasks. (A body replaced between scripted runs is fine.)
  const unscripted = new Set<string>();
  const bodies = new (class extends Map<string, AttemptBody> {
    override set(agent: string, b: AttemptBody) {
      if (unscripted.has(agent)) throw new Error(`bodies.set for agent ${agent} after its work started: the default body already answered a run. Install the body before creating its tasks, as family({ childBody }) does`);
      return super.set(agent, b);
    }
    // A shared world's reset starts the next test clean.
    override clear() {
      unscripted.clear();
      super.clear();
    }
  })();
  const body: AttemptBody = async (a) => {
    calls.set(a.agent, (calls.get(a.agent) ?? 0) + 1);
    const b = bodies.get(a.agent);
    if (!b) {
      unscripted.add(a.agent);
      return {};
    }
    return b(a);
  };
  if (!o.restart) {
    await db.owner.tx(async (tx) => {
      await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
      await tx.query("create table public.marks (name text primary key, n int not null); grant all on public.marks to aidenhq_app");
    });
  }
  const failedReply = o.failedReply;
  const core = await startCore(db.url, {
    parts: o.parts ?? {},
    body,
    secret: () => "test-secret-0123456789-0123456789-0123456789",
    now,
    attests: o.attests ?? ((c) => c === "attesting"),
    ...(o.modelWorked ? { modelWorked: o.modelWorked } : {}),
    leaseSeconds: o.leaseSeconds ?? 30,
    ...(o.dueClock ? { dueClock: o.dueClock } : {}),
    ...(o.loop ? { loop: o.loop } : failedReply ? { loop: () => ({ body, failedReply }) } : {}),
    retry: { attempts: o.attempts ?? 2, baseSeconds: 0 },
    ...(o.replyExpiryMs ? { replyExpiryMs: o.replyExpiryMs } : {}),
    // Absent, the settings rows decide (their declared defaults until a save).
    ...(o.limits ? { limits: () => o.limits ?? { dayUsd: 100, monthUsd: 1000 } } : {}),
    ...(o.settings ? { settings: o.settings } : {}),
    moduleTicks: o.moduleTicks ?? false,
    ...(o.updater ? { updater: o.updater, hostStartup: o.hostStartup ?? false } : {}),
    ...(o.upgradeReview ? { upgradeReview: o.upgradeReview } : {}),
    ...(o.fleetHost ? { fleetHost: o.fleetHost } : {}),
    ...(o.gate ? { gate: o.gate } : {}),
    ...(o.executor ? { executor: o.executor } : {}),
    ...(o.accountOf ? { accountOf: o.accountOf } : {}),
    ...(o.review ? { review: o.review } : {}),
    ...(o.tools ? { tools: o.tools } : {}),
    // The Board runs beside a module host: a world with a Board and no modules gets one over an empty official folder.
    ...(o.modules ? { modules: { bundleDir: BUNDLES, ...o.modules, ws } } : o.board ? { modules: { ...boardHost(), ws } } : {}),
    ...(o.models ? { models: o.models } : {}),
    ...(o.sources ? { sources: { ...o.sources, ws } } : {}),
    ...(o.sourceNeeds ? { sourceNeeds: o.sourceNeeds } : {}),
    ...(o.http ? { http: o.http } : {}),
    ...(o.probeKey ? { probeKey: o.probeKey } : {}),
    ...(o.consumer ? { consumer: o.consumer } : {}),
    ...(o.admission ? { admission: o.admission } : {}),
    ...(o.board ? { board: { ...BOARD_PARTS, library: boardLibrary(), ...o.board, ws } } : {}),
    ...(o.search ? { search: { ...o.search, ws } } : {}),
    ...(o.apps ? { apps: o.apps } : {}),
    ...(o.reopen ? { reopen: o.reopen } : {}),
    ...(o.sandbox ? { sandbox: o.sandbox } : {}),
    ...(o.trueUp ? { trueUp: o.trueUp } : {}),
  });
  // The kernel's first pass reconciles every source account (then hourly): over before the test adds accounts, so it never lists,
  // locks or retires their scopes beside the test.
  if (o.sources && !o.reopen) await core.pass();
  const tx = <T>(fn: (w: W) => Promise<T>) =>
    core.store.tx((t: Tx) => fn({ tx: t, ws, engine: core.engine, now, attests: o.attests ?? ((c) => c === "attesting"), ...(o.modelWorked ? { modelWorked: o.modelWorked } : {}) }));
  const q = async (sql: string, params: unknown[] = []) => (await core.store.pool.query(sql, params)).rows;
  const user: UserId = o.restart?.ownerId ?? (await db.owner.tx((t) => t.query("insert into core.users (workspace_id, email, name, role) values ($1, 'o@x.test', 'Owner', 'owner') returning id", [ws]))).rows[0].id;
  return {
    ws,
    db,
    core,
    clock,
    bodies,
    calls,
    tx,
    q,
    owner: owner(user),
    ownerId: user,
    agent: (key: string, settler = false, module?: string) => tx((w) => createAgent(w, { key, name: key, model: "test", settler, ...(module ? { module } : {}) })),
    task: (agent: AgentId, b: { title?: string; body?: string; by?: Actor; authority?: Authority; parent?: TaskId } = {}) =>
      tx((w) => createTask(w, { title: b.title ?? "t", body: b.body ?? "Do the work.", assignee: { agent }, by: b.by ?? owner(user), authority: b.authority ?? "owner", ...(b.parent ? { parent: b.parent } : {}) })),
    mark: (name: string) => core.store.pool.query("insert into public.marks values ($1, 1) on conflict (name) do update set n = marks.n + 1", [name]),
    marks: async (name: string): Promise<number> => (await q("select n from public.marks where name = $1", [name]))[0]?.n ?? 0,
    attempts: (task: TaskId) => q("select id, agent_id, state, spawn_key, handled, authority, why from core.attempts where task_id = $1 order by started_at", [task]),
    pending: async (agent: AgentId, task: TaskId) => (await q("select * from core.pending where agent_id = $1 and task_id = $2", [agent, task]))[0],
    events: (kind: string) => q("select * from events.log where kind = $1 order by position", [kind]),
    steps: async (run: string): Promise<string[]> => {
      await until("the engine run completes", async () => (await q("select state from absurd.t_runs where task_id = $1", [run]))[0]?.state === "completed");
      return (await q("select checkpoint_name from absurd.c_runs where task_id = $1 order by updated_at", [run])).map((r) => r.checkpoint_name);
    },
    settled: (task: TaskId, n = 1) => until(`${n} finished attempt(s)`, async () => (await q("select 1 from core.attempts where task_id = $1 and state <> 'running'", [task])).length >= n && true),
    // Stops the core and keeps the database, for a `restart`.
    stop: () => core.close(),
    async close() {
      await core.close();
      await db.drop();
      await dropModuleRoles(db.url);
    },
  };
}
export type World = Awaited<ReturnType<typeof world>>;
