import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { SessionRow } from "../../launcher/protocol.ts";
import { AttemptId, SandboxId, TOOL_LIST_UNREAD, WorkspaceId, type AgentId, type TaskId } from "../../src/kinds/index.ts";
import type { ProviderId } from "../../src/models/index.ts";
import { answer } from "../fake-openrouter.ts";
import { codeHostFor, localCodeHost, markUntrusted } from "../../src/sandbox/index.ts";
import { recordPolicy } from "../../src/policy/index.ts";
import { comment, createTask, itemOwner, resumeInstallLimit, resumeWait, startChat } from "../../src/work/index.ts";
import { lastTry } from "../box-ends.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// ADR 0024: an agent's run is a Codex turn in its computer. The attempt launches its box and waits on it; how the box
// ended decides what the run posts. No computer here: a stub launcher, and each box ended by hand.

let w: LoopWorld | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function codexWorld(o: { local?: string[]; sandbox?: NonNullable<Parameters<typeof loopWorld>[0]>["sandbox"]; provider?: () => ProviderId; pauseMs?: number; logs?: string[] } = {}) {
  // The world's own stub launcher keeps every box launching; `local` names bare repos a local code host serves.
  const sandbox = { ...o.sandbox };
  if (o.local) {
    const dir = mkdtempSync(join(tmpdir(), "codexrt-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    for (const name of o.local) Bun.spawnSync(["git", "init", "-q", "--bare", join(dir, "local", `${name}.git`)]);
    sandbox.codeHost = codeHostFor({ local: localCodeHost(join(dir, "local")) });
  }
  w = await loopWorld({ manualBoxes: true, sandbox, ...(o.provider ? { provider: o.provider } : {}), ...(o.pauseMs ? { pauseMs: o.pauseMs } : {}), ...(o.logs ? { logs: o.logs } : {}) });
  return w;
}

const Spec = z.looseObject({ mode: z.literal("agent"), harness: z.string(), plan: z.unknown().optional(), web: z.boolean(), prompt: z.string(), fullPrompt: z.string(), handbook: z.string(), fresh: z.boolean(), toolSet: z.string().optional(), toolCatalog: z.object({ hash: z.string(), count: z.number() }).optional(), model: z.string(), repos: z.array(z.string()), notes: z.array(z.string()) });
// The newest agent box on a task, once its attempt waits on it.
async function box(l: LoopWorld, task: TaskId, n: number, servedNames?: string[]) {
  await until(`box ${n} waits`, async () => {
    const rows = await l.q("select s.id from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [task]);
    return rows.length >= 1 && (await l.q("select count(*)::int as n from core.sandboxes where task_id = $1", [task]))[0]?.n === n;
  });
  const r = (await l.q("select id, wait, gen, spec, volume, work_item from core.sandboxes where task_id = $1 order by created_at desc limit 1", [task]))[0];
  const id = String(r?.id);
  const item = String(r?.work_item);
  // The box's Codex asks its MCP which tools to register at the thread's first turn: a real box makes that request, so the flow does too.
  const calls = l.core.agentCalls;
  const owner = await l.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(l.ws), item));
  const caller = calls && owner.ref ? { ws: WorkspaceId.parse(l.ws), sandbox: SandboxId.parse(id), gen: Number(r?.gen), kind: "session" as const, ref: owner.ref, item, untrusted: false, envelope: null } : undefined;
  if (calls && caller) {
    // `servedNames` models a replacement thread whose first turn lists a different catalog than the run meant to resume.
    const served = servedNames ?? (await calls.tools(caller))?.map((t) => t.name);
    if (served) await calls.listed(caller, served);
  }
  return {
    id,
    wait: String(r?.wait),
    spec: Spec.parse((await l.q("select spec || coalesce(texts, '{}'::jsonb) as spec from core.sandboxes where id = $1", [id]))[0]?.spec),
    volume: String(r?.volume),
    // A later tools/list on this box (a replacement thread starts and registers its own catalog).
    listed: async (names: string[]) => {
      if (calls && caller) await calls.listed(caller, names);
    },
    // A tools/list after the box was relaunched, which the caller's generation rides on.
    listedAt: async (gen: number, names: string[]) => {
      if (calls && caller) await calls.listed({ ...caller, gen }, names);
    },
  };
}
// The box ends as the runner reports it; a run that says nothing of its calls made one.
async function ends(l: LoopWorld, b: { id: string; wait: string }, result: Record<string, unknown>, runState: Record<string, unknown> = { calls: 1 }) {
  await l.tx(async (t) => {
    await t.tx.query("update core.sandboxes set state = 'exited', result = $2, run_state = $3, ended_at = now() where id = $1", [b.id, JSON.stringify(result), JSON.stringify(runState)]);
    await resumeWait(t, b.wait, { exited: true });
  });
}

// The one retry after a fault (retry-faults.test.ts), started before its backoff is over.
async function retryNow(l: LoopWorld, task: TaskId) {
  await l.q("update core.pending set due_at = now() where task_id = $1", [task]);
  await l.core.pass();
}

test("a run is a Codex turn in a box: launched with the legacy prompt, its final words the reply, and the task's thread resumed next time", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  // Its agent holds the web, so Codex's own search is on.
  await l.tool(agent, "web", "search");
  const task = await l.task(agent, { title: "Check the deploy", body: "Is it live?" });
  const first = await box(l, task, 1);
  expect(first.spec.fresh).toBe(true);
  expect(first.spec.fullPrompt).toContain("Check the deploy");
  expect(first.spec.fullPrompt).toContain("You are aiden, one of AidenHQ's agents");
  // AGENTS.md is the agent's rendered instructions: the core's rules and how it works, with its handbook.
  expect(first.spec.handbook).toContain("## Rules");
  expect(first.volume).toMatch(/^ws-[0-9a-f]{12}$/);
  expect(first.spec.web).toBe(true);
  await ends(l, first, { exit: "done", final: "It is live.", harnessSession: "thread-1" });
  await l.settled(task);
  expect((await l.comments(task)).map((c) => c.body)).toContain("It is live.");

  // The owner writes again: the next run resumes the task's thread under the handbook it began with.
  await l.tx((x) => comment(x, task, { body: "And the dashboard?", by: l.owner }));
  const second = await box(l, task, 2);
  expect(second.spec.fresh).toBe(false);
  expect(second.spec.handbook).toBe(first.spec.handbook);
  expect(second.spec.prompt).toContain("And the dashboard?");
  expect(second.volume).toBe(first.volume);
  await ends(l, second, { exit: "done", final: "NO_REPLY", harnessSession: "thread-1" });
  await l.settled(task, 2);
  expect((await l.comments(task)).map((c) => c.body)).not.toContain("NO_REPLY");
}, 30_000);

// The catalog-resume cases: a run resumes its task's thread only under the tool set and the tool catalog that thread registered.
// Each row is one task's runs in order: what changes before a run (then an owner's comment starts it), the catalog its thread's
// first turn lists (`served`, default the run's own), whether it starts fresh, what it checks, and the thread it ends on (none: left waiting).
type Box = Awaited<ReturnType<typeof box>>;
type Resume = { before?: (l: LoopWorld, agent: AgentId, runs: Box[]) => Promise<void>; served?: string[]; fresh: boolean; check?: (l: LoopWorld, b: Box, runs: Box[]) => Promise<void>; thread?: string };
const catalogOf = async (l: LoopWorld, b: Box) => (await l.q("select spec->'toolCatalog' as catalog from core.sandboxes where id = $1", [b.id]))[0]?.catalog;
const anyCatalog = { hash: expect.stringMatching(/^[0-9a-f]{64}$/), count: expect.any(Number) };
// The thread's first turn registered a shorter catalog than the run carries (its MCP served one before a tool's grant was read).
const registered = { hash: "0".repeat(64), count: 1 };
const resumes: { title: string; runs: Resume[] }[] = [
  {
    title: "a thread resumes only under the tool set it began with: a grant that changed between runs starts a fresh thread",
    runs: [
      { fresh: true, check: async (_l, b) => expect(b.spec.toolSet).toMatch(/^[0-9a-f]{64}$/), thread: "g-1" },
      // The same tools: the thread resumes.
      { fresh: false, check: async (_l, b, [first]) => expect(b.spec.toolSet).toBe(first!.spec.toolSet), thread: "g-1" },
      // Another tool granted: the model's thread remembers the old set, so the next run starts a thread of its own.
      { before: (l, agent) => l.tool(agent, "gh", "pr_read", { access: "read" }), fresh: true, check: async (_l, b, [first]) => expect(b.spec.toolSet).not.toBe(first!.spec.toolSet), thread: "g-2" },
      // The thread it began is the one the next run resumes.
      { fresh: false },
    ],
  },
  {
    title: "a thread resumes only under the catalog it registered: a run that would serve another starts fresh",
    runs: [
      {
        fresh: true,
        check: async (l, b) => {
          expect(b.spec.toolCatalog).toMatchObject(anyCatalog);
          // The box still speaks for its run once its catalog is recorded: the box listener reads the row's spec with this schema,
          // and a record it can't parse answers every later call (the model gateway too) 401.
          const recorded = (await l.q("select spec from core.sandboxes where id = $1", [b.id]))[0]?.spec;
          expect(recorded).toHaveProperty("toolCatalogGen", 1);
          expect(SessionRow.safeParse(recorded).error?.issues ?? []).toEqual([]);
        },
        thread: "g-1",
      },
      // Every later run's tool set is the same, so only the catalog the harness registered can tell the thread is incomplete.
      {
        before: async (l, _a, [first]) => void (await l.q("update core.sandboxes set spec = jsonb_set(spec, '{toolCatalog}', $2::jsonb) where id = $1", [first!.id, JSON.stringify(registered)])),
        fresh: true,
        check: async (_l, b, [first]) => {
          expect(b.spec.toolSet).toBe(first!.spec.toolSet);
          expect(b.spec.toolCatalog).not.toEqual(registered);
        },
        thread: "g-2",
      },
      // The fresh thread's own catalog is the one the next run resumes under.
      { fresh: false },
    ],
  },
  {
    title: "a replacement thread in the same box records the catalog it registered, not the one the run meant to resume",
    runs: [
      { fresh: true, thread: "r-1" },
      // The run means to resume r-1, but Codex cannot find it: it starts a replacement thread in the same box and registers the
      // shorter catalog its tools/list serves. The box still says `fresh: false`.
      { served: ["core__task_get"], fresh: false, thread: "r-2" },
      // The replacement's catalog (r-2's) is the thread's, so a run that would list the full catalog starts fresh; the first box's
      // full catalog (r-1's) must not approve a resume of the shorter replacement.
      { fresh: true },
    ],
  },
  {
    title: "a replacement generation records the catalog its replacement thread registered",
    runs: [
      {
        fresh: true,
        check: async (l, b) => {
          // The box dies and is relaunched as generation 2 before its thread id is saved; the replacement thread lists a shorter catalog.
          await l.q("update core.sandboxes set gen = 2 where id = $1", [b.id]);
          await b.listedAt(2, ["core__task_get"]);
          const replaced = await catalogOf(l, b);
          expect(replaced).not.toEqual(b.spec.toolCatalog);
          // A later listing in that generation keeps the replacement thread's catalog.
          await b.listedAt(2, []);
          expect(await catalogOf(l, b)).toEqual(replaced);
        },
        thread: "z-1",
      },
    ],
  },
  {
    title: "a resumed box's later listing does not replace the catalog its thread registered",
    runs: [
      { fresh: true, check: async (_l, b) => expect(b.spec.toolCatalog).toMatchObject(anyCatalog), thread: "k-1" },
      // The run resumes k-1; mid-run a connection goes down and a later tools/list serves a shorter catalog. The box keeps the
      // catalog its thread registered at the first turn.
      {
        fresh: false,
        check: async (l, b, [first]) => {
          await b.listed(["core__task_get"]);
          expect(await catalogOf(l, b)).toEqual(first!.spec.toolCatalog);
        },
        thread: "k-1",
      },
      // The thread still holds the catalog it began with: the next run that serves the full catalog resumes it.
      { fresh: false },
    ],
  },
];
for (const row of resumes) {
  test(row.title, async () => {
    const l = await codexWorld();
    const agent = await l.agent("aiden");
    await l.tool(agent, "web", "search");
    const task = await l.task(agent, { title: "Grade", body: "Grade it." });
    const runs: Box[] = [];
    for (const [i, r] of row.runs.entries()) {
      await r.before?.(l, agent, runs);
      if (i > 0) await l.tx((x) => comment(x, task, { body: `Run ${i + 1}`, by: l.owner }));
      const b = await box(l, task, i + 1, r.served);
      runs.push(b);
      expect(b.spec.fresh).toBe(r.fresh);
      await r.check?.(l, b, runs);
      if (!r.thread) continue;
      await ends(l, b, { exit: "done", final: i === 0 ? "Started." : "NO_REPLY", harnessSession: r.thread });
      await l.settled(task, i + 1);
    }
  }, 30_000);
}

test("a connection that goes down during a pause makes the continuation start a fresh thread", async () => {
  const l = await codexWorld({ pauseMs: 500 });
  const agent = await l.agent("aiden");
  await l.tool(agent, "web", "search");
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'web', 'official', 'd', 'loaded')", [l.ws]);
  await l.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'web', 'web', '{}', 'connected')", [l.ws]);
  const task = await l.task(agent, { title: "Paused with a connection going away" });
  const first = await box(l, task, 1);
  expect(first.spec.fresh).toBe(true);

  // The turn pauses; while it waits, the owner disables the connection whose tools the thread registered.
  await ends(l, first, { exit: "harness_failed", final: "", why: "model calls are paused", harnessSession: "thread-p" }, { paused: { kind: "quota", message: "the plan's limit is reached" }, worked: true, created: 0 });
  await l.q("update core.connections set status = 'disabled' where workspace_id = $1 and name = 'web'", [l.ws]);
  const second = await box(l, task, 2);
  // The continuation's tools/list would serve without the connection's tools: the thread it meant to resume no longer matches.
  expect(second.spec.prompt).toContain("paused your last turn");
  expect(second.spec.fresh).toBe(true);
  await ends(l, second, { exit: "done", final: "Finished after the pause.", harnessSession: "thread-q" });
  await l.settled(task);
}, 30_000);

test("a close a call asked for closes the task at the finish, and a timed-out box says so", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const task = await l.task(agent, { title: "Tidy up" });
  const b = await box(l, task, 1);
  await ends(l, b, { exit: "done", final: "Done: removed the stale branches.", harnessSession: "t" }, { close: "done", closeNote: "Stale branches removed.", worked: true, created: 0 });
  await l.settled(task);
  expect((await l.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("done");
  // One post per close: the reply says it; the note is not posted again.
  expect((await l.comments(task)).map((c) => c.body)).toEqual(["Done: removed the stale branches."]);

  const t2 = await l.task(agent, { title: "Long job" });
  const slow = await box(l, t2, 1);
  await lastTry(l, t2);
  await ends(l, slow, { exit: "timeout", final: "", harnessSession: "t2" });
  await l.settled(t2);
  expect((await l.comments(t2)).map((c) => c.body).join("\n")).toContain("**Timed out.**");
  // A run that did not finish is no `done` run: its attempt is recorded failed, with why.
  const timeout = { state: "failed", why: "timed out", outcome: { kind: "failed", why: "timed out", code: "timeout" } };
  expect(await l.q("select state, why, outcome from core.attempts where task_id = $1", [t2])).toEqual([timeout]);
  // Its item parks, still owed, and the owner's next word runs it again.
  expect((await l.pending(agent, t2))?.failed_rev).toBe("1");
  expect((await l.q("select state from core.attempts where task_id = $1", [task]))[0]?.state).toBe("done");
}, 30_000);

test("a run the progress watchdog stopped is the machinery's: its item resumes by itself after a backoff, and nothing is posted", async () => {
  const l = await codexWorld();
  const agent = await l.agent("designer");
  const task = await l.task(agent, { title: "Check in on open work" });
  const b = await box(l, task, 1);
  const stalled = "the same read repeated 20 times with no edit or run (aidenhq · core__task_list)";
  await l.q("update core.sandboxes set stop_reason = 'progress' where id = $1", [b.id]);
  await ends(l, b, { exit: "stopped", final: "codex app-server exited (0)", harnessSession: "t" }, { stalled, worked: true, created: 0 });
  await l.settled(task);
  expect(await l.q("select state, why, outcome->>'code' as code from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: `stopped for making no progress: ${stalled}`, code: "no_progress" }]);
  // Not parked and not acked: the same item is due again after its backoff, with no wake of its own.
  const p = await l.pending(agent, task);
  expect([p?.failed_rev, p?.acked, p?.item !== null, new Date(p?.due_at).getTime() > Date.now()]).toEqual([null, "0", true, true]);
  expect(await l.q("select note from core.wakes where task_id = $1", [task])).toHaveLength(0);
  expect(await l.comments(task)).toEqual([]);
  // A note a tool made (`task_block`'s comment) is posted before the retry, not lost with the reply the run never gave.
  const t2 = await l.task(agent, { title: "Blocked on two" });
  const b2 = await box(l, t2, 1);
  await l.q("update core.sandboxes set stop_reason = 'progress' where id = $1", [b2.id]);
  await ends(l, b2, { exit: "stopped", final: "codex app-server exited (0)", harnessSession: "t" }, { stalled, worked: true, created: 0, reported: "needs both" });
  await l.settled(t2);
  expect((await l.comments(t2)).map((c) => c.body).join("\n")).toContain("needs both");
}, 30_000);

test("an interrupted turn with no error resumes the item on its saved thread, unsaid", async () => {
  const l = await codexWorld();
  const agent = await l.agent("designer");
  const task = await l.task(agent, { title: "Check in on open work" });
  const b = await box(l, task, 1);
  await ends(l, b, { exit: "harness_failed", final: "NO_REPLY", why: "the turn was interrupted", interrupted: true, harnessSession: "thread-i", steered: [] }, { calls: 1, worked: true, created: 0 });
  await l.settled(task);
  expect(await l.q("select state, why, outcome from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: "the turn was interrupted", outcome: { kind: "failed", why: "the turn was interrupted", code: "lost" } }]);
  // Not parked and not acked: the same item resumes by itself after its backoff, with no notice.
  const p = await l.pending(agent, task);
  expect([p?.failed_rev, p?.acked, p?.item !== null, new Date(p?.due_at).getTime() > Date.now()]).toEqual([null, "0", true, true]);
  expect(await l.comments(task)).toEqual([]);
  // The next execution resumes the same thread on the same volume.
  await l.q("update core.pending set due_at = now() where task_id = $1", [task]);
  await l.core.pass();
  const resumed = await box(l, task, 2);
  expect(resumed.spec.fresh).toBe(false);
  expect(resumed.volume).toBe(b.volume);
}, 30_000);

test("a second no-progress stop of an item in a row parks it with one report; a change made in between resumes it again", async () => {
  const l = await codexWorld();
  const agent = await l.agent("designer");
  const stalled = "the same read repeated 20 times with no edit or run (aidenhq · core__task_list)";
  const stop = async (task: TaskId, n: number, state: Record<string, unknown> = {}) => {
    const b = await box(l, task, n);
    await l.q("update core.sandboxes set stop_reason = 'progress' where id = $1", [b.id]);
    await ends(l, b, { exit: "stopped", final: "codex app-server exited (0)", harnessSession: "t" }, { stalled, worked: true, created: 0, ...state });
    await l.settled(task, n);
    return l.pending(agent, task);
  };
  const resumeNow = async (task: TaskId) => {
    await l.q("update core.pending set due_at = now() where task_id = $1", [task]);
    await l.core.pass();
  };
  // The first stop resumes; the second in a row, with nothing changed between, parks with the notice and one report.
  const task = await l.task(agent, { title: "Check in on open work" });
  expect((await stop(task, 1))?.failed_rev).toBeNull();
  await resumeNow(task);
  const parked = await stop(task, 2);
  expect(parked?.failed_rev).not.toBeNull();
  expect((await l.comments(task)).map((c) => c.body).join("\n")).toContain("**Stopped:**");
  expect(await l.q("select 1 from core.effects where effect_key = $1", [`failed:${parked?.item}`])).toHaveLength(1);
  // A run that changed something before it stalled again made progress: its item resumes.
  const t2 = await l.task(agent, { title: "Tidy the backlog" });
  await stop(t2, 1);
  await resumeNow(t2);
  const moved = await stop(t2, 2, { wrote: true });
  expect([moved?.failed_rev, new Date(moved?.due_at).getTime() > Date.now()]).toEqual([null, true]);
  expect(await l.comments(t2)).toEqual([]);
}, 40_000);

// One post per run, in code: a run's comments on its own task are part of its reply, not posts of their own.
test("a run's comments on its own task and its final words are one post; a note goes at once", async () => {
  const l = await codexWorld();
  const agent = await l.agent("designer");
  const task = await l.task(agent, { title: "Heartbeat" });
  const b = await box(l, task, 1);
  const row = (await l.q("select gen, work_item from core.sandboxes where id = $1", [b.id]))[0];
  const item = String(row?.work_item);
  const owner = await l.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(l.ws), item));
  const ac = l.core.agentCalls;
  if (!ac || !owner.ref) throw new Error("no attempt or no agent calls");
  const caller = { ws: WorkspaceId.parse(l.ws), sandbox: SandboxId.parse(b.id), gen: Number(row?.gen), kind: "session" as const, ref: owner.ref, item, untrusted: false, envelope: null };
  await ac.call(caller, "core__task_comment", { body: "Progress: no open work." }, "c1");
  await ac.call(caller, "core__task_comment", { body: "Logged the stale source to recheck." }, "c2");
  await ac.call(caller, "core__task_comment", { body: "checked: warehouse, sources", note: true }, "c3");
  expect((await l.comments(task)).map((c) => c.body)).toEqual(["checked: warehouse, sources"]);
  const left = (await l.q("select run_state from core.sandboxes where id = $1", [b.id]))[0]?.run_state;
  await ends(l, b, { exit: "done", final: "Heartbeat done.", harnessSession: "t" }, left);
  await l.settled(task);
  expect((await l.comments(task)).map((c) => c.body)).toEqual(["checked: warehouse, sources", "Progress: no open work.\n\nLogged the stale source to recheck.\n\nHeartbeat done."]);
}, 30_000);

// A box killed for memory is the machinery's end, never the agent's failure.
test("a box killed for memory after its run closed the task: the task closes with its note, and the attempt is the machinery's", async () => {
  const l = await codexWorld();
  const agent = await l.agent("designer");
  const task = await l.task(agent, { title: "Weekly sweep" });
  const b = await box(l, task, 1);
  await ends(l, b, { exit: "harness_failed", why: "oom", oom: true, harnessSession: null }, { calls: 2, close: "done", closeNote: "Swept: nothing stale.", worked: false, created: 0 });
  await l.settled(task);
  expect((await l.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("done");
  expect((await l.comments(task)).map((c) => c.body)).toEqual(["Swept: nothing stale."]);
  expect(await l.q("select state, why, outcome->>'code' as code from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: "the run's computer ran out of memory: oom: the box was killed for memory", code: "lost" }]);
}, 30_000);

test("a box killed for memory before any step resumes once by itself; a second kill in a row parks the item saying it ran out of memory", async () => {
  const l = await codexWorld();
  const agent = await l.agent("designer");
  const task = await l.task(agent, { title: "Check in on open work" });
  const killed = async (n: number) => {
    const b = await box(l, task, n);
    await ends(l, b, { exit: "harness_failed", why: "oom", oom: true, harnessSession: null }, { calls: 0, worked: false, created: 0 });
    await l.settled(task, n);
    return l.pending(agent, task);
  };
  const first = await killed(1);
  expect([first?.failed_rev, first?.item !== null, new Date(first?.due_at).getTime() > Date.now()]).toEqual([null, true, true]);
  expect(await l.comments(task)).toEqual([]);
  await l.q("update core.pending set due_at = now() where task_id = $1", [task]);
  await l.core.pass();
  const parked = await killed(2);
  expect(parked?.failed_rev).not.toBeNull();
  expect((await l.comments(task)).map((c) => c.body)).toEqual([expect.stringContaining("**Stopped:** the run's computer ran out of memory")]);
  expect((await l.q("select outcome->>'code' as code from core.attempts where task_id = $1 order by started_at", [task])).map((r) => r.code)).toEqual(["lost", "lost"]);
}, 40_000);

test("a retry-later request stands when the box then fails", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const task = await l.task(agent, { title: "Retry after failure" });
  const b = await box(l, task, 1);
  await ends(l, b, { exit: "harness_failed", final: "", why: "codex app-server exited (1)", harnessSession: null }, { calls: 1, retryLater: "gmail_read_thread failed", worked: true, created: 0 });
  await l.settled(task);
  expect(await l.q("select state, why, outcome->>'code' as code from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: "gmail_read_thread failed", code: "retry_later" }]);
  const p = await l.pending(agent, task);
  expect([p?.failed_rev, p?.acked, p?.item !== null, new Date(String(p?.due_at)).getTime() > Date.now()]).toEqual([null, "0", true, true]);
  expect(await l.comments(task)).toEqual([]);
}, 30_000);

test("a retry-later request wins over a provider pause that ends the turn", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const task = await l.task(agent, { title: "Retry on pause" });
  const b = await box(l, task, 1);
  await ends(l, b, { exit: "harness_failed", final: "", why: "model calls are paused", harnessSession: "thread-p" }, { calls: 1, retryLater: "gmail_read_thread failed", paused: { kind: "auth", message: "key refused" }, worked: true, created: 0 });
  await l.settled(task);
  expect(await l.q("select state, why, outcome->>'code' as code from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: "gmail_read_thread failed", code: "retry_later" }]);
  const p = await l.pending(agent, task);
  expect([p?.failed_rev, p?.acked, p?.item !== null, new Date(String(p?.due_at)).getTime() > Date.now()]).toEqual([null, "0", true, true]);
  expect(await l.events("notice.owner")).toEqual([]);
}, 30_000);

// A box that never reached the launcher's listener: a host firewall, so the run ends at once as such and its item parks.
test("a box that could not reach the server's listener fails as listener_unreachable, says the firewall, and parks", async () => {
  const l = await codexWorld();
  const agent = await l.agent("designer");
  const task = await l.task(agent, { title: "Weekly sweep" });
  const b = await box(l, task, 1);
  await ends(l, b, { exit: "harness_failed", final: "", why: "this run's computer could not connect to AidenHQ's listener", unreachable: true, harnessSession: null }, { calls: 0, worked: false, created: 0 });
  await l.settled(task);
  expect(await l.q("select state, outcome->>'code' as code from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", code: "listener_unreachable" }]);
  expect((await l.comments(task)).map((c) => c.body)).toEqual([expect.stringContaining("a firewall on the server (such as ufw) drops the connection")]);
  expect((await l.pending(agent, task))?.failed_rev).not.toBeNull();
}, 30_000);

test("a chat whose run fails is told so in the chat, and an untrusted task's computer asks for no hosted search", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const made = await l.tx((x) => startChat(x, agent, l.owner, "what changed today?"));
  if ("code" in made) throw new Error(made.why);
  const only = await box(l, made.task, 1);
  await lastTry(l, made.task);
  await ends(l, only, { exit: "harness_failed", final: "", why: "codex app-server exited (1)", harnessSession: null });
  await l.settled(made.task);
  const said = (await l.comments(made.task)).filter((c) => c.author.kind === "agent").map((c) => c.body);
  expect(said).toEqual(["**Failed**: codex app-server exited (1) It won't try again by itself: reply here to have it go on."]);

  await l.tool(agent, "web", "search");
  // The first run is trusted and searches; once the task is marked untrusted, its next run's computer asks for no search.
  const task = await l.task(agent, { title: "From a fork" });
  const trusted = await box(l, task, 1);
  expect(trusted.spec.web).toBe(true);
  await ends(l, trusted, { exit: "done", final: "Looked.", harnessSession: "t" });
  await l.settled(task);
  await l.q("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [l.ws, task]);
  await l.tx((x) => comment(x, task, { body: "go on", by: l.owner }));
  expect((await box(l, task, 2)).spec.web).toBe(false);
}, 30_000);

test("a final that wrote a tool call as DSML markup goes back up to twice saying the call wasn't run, and its markup is never posted", async () => {
  const logs: string[] = [];
  const l = await codexWorld({ logs });
  const agent = await l.agent("aiden");
  const leak = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="mcp__aidenhq__core__task_comment">\n<｜DSML｜ parameter name="body" string="true">Reopened</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';
  const task = await l.task(agent, { title: "Nudge the fix" });
  const first = await box(l, task, 1);
  // The leaking turn had closed its task: the close stands through the turns sent back.
  await ends(l, first, { exit: "done", final: `Posting the nudge.\n\n${leak}`, harnessSession: "t" }, { close: "done", closeNote: "Nudged.", worked: true, created: 0 });
  const second = await box(l, task, 2);
  expect(second.spec.prompt).toStartWith("Your last answer held tool-call markup as text, so that call was not run.");
  // It leaks again: a second re-prompt goes back on the same thread, carrying the first turn's close.
  await ends(l, second, { exit: "done", final: leak, harnessSession: "t" }, { calls: 1, worked: true, created: 0 });
  const third = await box(l, task, 3);
  expect(third.spec.prompt).toStartWith("Your last answer held tool-call markup as text, so that call was not run.");
  expect(third.volume).toBe(first.volume);
  await ends(l, third, { exit: "done", final: "Nudged the fix on its task.", harnessSession: "t", steps: 1 });
  await l.settled(task);
  expect((await l.comments(task)).map((c) => c.body)).toEqual(["Nudged the fix on its task."]);
  expect((await l.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("done");

  // A third leak ends the run, naming the collected box's route and model in its record and log; only the log keeps the
  // leaked text, never a post, including to the requester that hears the delegated task failed.
  const steward = await l.agent("steward");
  const parent = await l.tx((t) => createTask(t, { title: "Parent work", assignee: { agent: steward }, by: { kind: "system" }, authority: "owner", hold: true }));
  const t2 = await l.tx((t) => createTask(t, { title: "Again", assignee: { agent }, parent, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  await ends(l, await box(l, t2, 1), { exit: "done", final: leak, harnessSession: "t2" });
  await ends(l, await box(l, t2, 2), { exit: "done", final: `Making the \`<tool_call>\` now.\n\n${leak}`, harnessSession: "t2" });
  const last = await box(l, t2, 3);
  await lastTry(l, t2);
  // The collected box's stored route is reported even when the settings would resolve another one now.
  await l.q("update core.sandboxes set provider = 'chatgpt', spec = spec || '{\"model\":\"other/model\",\"effort\":\"low\"}'::jsonb where id = $1", [last.id]);
  await ends(l, last, { exit: "done", final: leak, harnessSession: "t2" });
  await l.settled(t2);
  const said = (await l.comments(t2)).map((c) => c.body).join("\n");
  expect(said).toContain("wrote a tool call as text instead of making it");
  expect(said).not.toContain("DSML");
  expect(said).not.toContain("<｜");
  const why = String((await l.q("select why from core.attempts where task_id = $1 order by started_at desc", [t2]))[0]?.why);
  expect(why).toContain("provider chatgpt, model other/model, effort low");
  expect(why).not.toContain("DSML");
  const logged = logs.findLast((line) => line.includes("codex: the model wrote a tool call as text after re-prompts"));
  expect(logged).toContain("chatgpt");
  expect(logged).toContain("other/model");
  expect(logged).toContain("low");
  expect(logged).toContain("<｜DSML｜ calls");
  const toParent = await l.q("select body from core.inputs where agent_id = $1 and task_id = $2 and body->>'kind' = 'child.failed'", [steward, parent]);
  expect(toParent).toHaveLength(1);
  expect(z.object({ why: z.string() }).parse(toParent[0]?.body).why).toBe("wrote a tool call as text instead of making it");
  expect(JSON.stringify(toParent[0]?.body)).not.toContain("DSML");
  expect((await l.events("notice.owner")).map((e) => JSON.stringify(e.body)).join("\n")).not.toContain("DSML");
}, 30_000);

test("a run that looped on a tool call fails even when a later turn of it ends on words", async () => {
  const l = await codexWorld();
  const agent = await l.agent("tess");
  const leak = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="mcp__aidenhq__core__task_get">\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';
  const task = await l.task(agent, { title: "Sweep the open loops" });
  // The first turn looped on a call and then leaked markup, so it goes back; the second makes one call and ends on words.
  await ends(l, await box(l, task, 1), { exit: "done", final: leak, harnessSession: "t" }, { calls: 62, failing: 1, looped: "the same tool call got the same answer 4 times in a row and was made again" });
  await ends(l, await box(l, task, 2), { exit: "done", final: "Blocked: my arguments never arrive.", harnessSession: "t" }, { calls: 1 });
  await l.settled(task);
  expect(await l.q("select state, why, outcome->>'code' as code from core.attempts where task_id = $1 and state <> 'running'", [task])).toEqual([{ state: "failed", why: "its tool calls looped: the same tool call got the same answer 4 times in a row and was made again", code: "tool_loop" }]);
  // It loops again on its last retry: now the task says so, with what the agent said.
  const again = await box(l, task, 3);
  await lastTry(l, task);
  await ends(l, again, { exit: "done", final: "Blocked: my arguments never arrive.", harnessSession: "t" }, { calls: 62, looped: "the same call again" });
  await l.settled(task, 2);
  expect((await l.comments(task)).map((c) => c.body).join("\n")).toContain("The agent said: Blocked: my arguments never arrive.");
}, 30_000);

// How a run's end and its calls' state decide what it posts: each row is one task whose box ended by hand. `said` is what the
// agent posted (replies and notices, in order); `fault`: a retry would follow, so the row is its last one; every other row is one box only (a run that made calls, or said nothing on purpose, is not sent back).
const outcomes: { title: string; end: Record<string, unknown>; run?: Record<string, unknown>; stop?: string; said: (string | RegExp)[]; failed?: string | null; status?: string; fault?: true }[] = [
  { title: "NO_REPLY posts nothing", end: { exit: "done", final: "NO_REPLY" }, said: [] },
  { title: "a trailing NO_REPLY line is a note", end: { exit: "done", final: "Noted the deploy.\nNO_REPLY" }, said: ["Noted the deploy."] },
  { title: "words with calls behind them are the reply", end: { exit: "done", final: "Read them." }, run: { calls: 1 }, said: ["Read them."] },
  { title: "words after a tool's report are said once, with the report", end: { exit: "done", final: "Here." }, run: { reported: "Report." }, said: ["Report.\n\nHere."] },
  { title: "a close's note is the reply of a run that says nothing else", end: { exit: "done", final: "NO_REPLY" }, run: { close: "done", closeNote: "Closed: merged.", calls: 1 }, said: ["Closed: merged."], status: "done" },
  { title: "tool-call markup quoted in inline code is the reply", end: { exit: "done", final: "Two runs wrote `<tool_call>` and ``<invoke name=\"x\">`` as text." }, said: ["Two runs wrote `<tool_call>` and ``<invoke name=\"x\">`` as text."] },
  { title: "a harness failure says its first line and how to go on", end: { exit: "harness_failed", final: "", why: "codex app-server exited (1)\nmore" }, said: ["**Failed**: codex app-server exited (1) It won't try again by itself: reply here to have it go on."], failed: "the harness failed: codex app-server exited (1)", fault: true },
  { title: "a harness failure after the run closed its task: the close stands with its note, and no failure notice", end: { exit: "harness_failed", final: "", why: "codex app-server exited (137)" }, run: { close: "done", closeNote: "Closed: merged." }, said: ["Closed: merged."], failed: "the harness failed: codex app-server exited (137)", status: "done" },
  { title: "a stop another actor made says nothing, but keeps the note a tool made", end: { exit: "stopped", final: "" }, stop: "stopped", run: { reported: "needs both" }, said: ["needs both"] },
  { title: "a stop another actor made says nothing at all without a note", end: { exit: "stopped", final: "" }, stop: "stopped", said: [] },
  { title: "a run that ended on failing tool calls failed whatever its words say", end: { exit: "done", final: "Blocked: the tool drops my arguments." }, run: { calls: 9, failing: 3 }, said: [/^\*\*Failed:\*\* its last 3 tool calls failed\. The agent said: Blocked: the tool drops my arguments\./], failed: "its last 3 tool calls failed", fault: true },
  { title: "two failing calls in a row do not fail it", end: { exit: "done", final: "Done." }, run: { calls: 9, failing: 2 }, said: ["Done."] },
  { title: "a run that closed its task stands despite failing calls", end: { exit: "done", final: "NO_REPLY" }, run: { calls: 4, failing: 4, close: "done", closeNote: "Closed." }, said: ["Closed."], status: "done" },
];
for (const row of outcomes) {
  test(`a run's outcome: ${row.title}`, async () => {
    const l = await codexWorld();
    const agent = await l.agent("aiden");
    const task = await l.task(agent, { title: "Outcome" });
    const b = await box(l, task, 1);
    if (row.fault) await lastTry(l, task);
    if (row.stop) await l.q("update core.sandboxes set stop_reason = $2 where id = $1", [b.id, row.stop]);
    await ends(l, b, { harnessSession: "t", ...row.end }, { calls: 1, worked: false, created: 0, ...row.run });
    await l.settled(task);
    const said = (await l.comments(task)).map((c) => c.body);
    expect(said).toHaveLength(row.said.length);
    row.said.forEach((want, i) => (typeof want === "string" ? expect(said[i]).toBe(want) : expect(said[i]).toMatch(want)));
    if (row.failed !== undefined) expect((await l.q("select why from core.attempts where task_id = $1", [task]))[0]?.why).toBe(row.failed);
    if (row.status) expect((await l.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe(row.status);
    expect((await l.q("select count(*)::int as n from core.sandboxes where task_id = $1", [task]))[0]?.n).toBe(1);
  }, 30_000);
}

test("a turn that ends with no words goes back on its thread up to twice, in a chat and on a task, then says it stopped", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const empty = { exit: "done", final: "", harnessSession: "t" };
  const made = await l.tx((x) => startChat(x, agent, l.owner, "is the deploy live?"));
  if ("code" in made) throw new Error(made.why);
  const chat = made.task;
  const first = await box(l, chat, 1);
  await ends(l, first, empty);
  const second = await box(l, chat, 2);
  expect(second.spec.prompt).toStartWith("Your last turn ended with no final message.");
  expect(second.spec.fresh).toBe(false);
  expect(second.volume).toBe(first.volume);
  await ends(l, second, { ...empty, final: "It is live." });
  await l.settled(chat);
  expect((await l.comments(chat)).filter((c) => c.author.kind === "agent").map((c) => c.body)).toEqual(["It is live."]);

  const task = await l.task(agent, { title: "Check the deploy" });
  for (const n of [1, 2]) await ends(l, await box(l, task, n), empty);
  const last = await box(l, task, 3);
  await lastTry(l, task);
  await ends(l, last, empty);
  await l.settled(task);
  expect(await l.q("select state, why, outcome->>'code' as code from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: "ended without a reply", code: "no_reply" }]);
  expect((await l.comments(task)).map((c) => c.body)).toEqual([expect.stringMatching(/^\*\*Stopped before finishing:\*\*/)]);
}, 30_000);

test("the person's next message earns a run its own silent retry: they hear of a stop only once the tries for what they said are spent", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const made = await l.tx((x) => startChat(x, agent, l.owner, "who can open pull requests?"));
  if ("code" in made) throw new Error(made.why);
  const chat = made.task;
  let boxes = 0;
  const emptyRun = async (run: number) => {
    for (let t = 0; t < 3; t++) await ends(l, await box(l, chat, ++boxes), { exit: "done", final: "", harnessSession: "t" });
    await l.settled(chat, run);
  };
  const said = async () => (await l.comments(chat)).filter((c) => c.author.kind === "agent").map((c) => c.body);
  await emptyRun(1);
  expect(await said()).toEqual([]);
  const next = await box(l, chat, boxes + 1);
  await lastTry(l, chat);
  await ends(l, next, { exit: "done", final: "", harnessSession: "t" });
  boxes++;
  for (let t = 0; t < 2; t++) await ends(l, await box(l, chat, ++boxes), { exit: "done", final: "", harnessSession: "t" });
  await l.settled(chat, 2);
  const stopped = [expect.stringMatching(/^\*\*Stopped before finishing:\*\*/)];
  expect(await said()).toEqual(stopped);
  await l.tx((x) => comment(x, chat, { body: "continue", by: l.owner }));
  await emptyRun(3);
  expect(await said()).toEqual(stopped);
  await ends(l, await box(l, chat, ++boxes), { exit: "done", final: "Anyone in the org.", harnessSession: "t" });
  await l.settled(chat, 4);
  expect(await said()).toEqual([...stopped, "Anyone in the org."]);
}, 30_000);

test("a message that came before the turn's last call is no answer: it goes back like an empty end, and its words stay with the failure", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const interim = { exit: "done", final: "Let me check.", interim: true, harnessSession: "t" };
  const task = await l.task(agent, { title: "Check the deploy" });
  await ends(l, await box(l, task, 1), interim);
  const second = await box(l, task, 2);
  expect(second.spec.prompt).toStartWith("Your last turn ended with no final message.");
  await ends(l, second, { exit: "done", final: "It is live.", harnessSession: "t" });
  await l.settled(task);
  expect((await l.comments(task)).map((c) => c.body)).toEqual(["It is live."]);
  // What a tool reported is the answer, without the words before it; a close, or a deliberate silence, still ends the run.
  const reported = await l.task(agent, { title: "Report" });
  await ends(l, await box(l, reported, 1), interim, { calls: 1, reported: "All green." });
  await l.settled(reported);
  expect((await l.comments(reported)).map((c) => c.body)).toEqual(["All green."]);
  const quiet = await l.task(agent, { title: "Sweep" });
  await ends(l, await box(l, quiet, 1), { ...interim, final: "NO_REPLY" });
  await l.settled(quiet);
  expect(await l.comments(quiet)).toEqual([]);
  const closed = await l.task(agent, { title: "Tidy" });
  await ends(l, await box(l, closed, 1), { ...interim, final: "Tidied." }, { calls: 1, close: "done" });
  await l.settled(closed);
  expect((await l.comments(closed)).map((c) => c.body)).toEqual(["Tidied."]);
}, 30_000);

// The turn prompt a run is launched with (ADR 0024): the owner's own words go in raw, everything else is data in a fence.
const outsideFences = (p: string) => p.replace(/<untrusted-data[\s\S]*?<\/untrusted-data>/g, "");

test("a resumed run's prompt: the owner's words raw, another agent's fenced, hidden comments gone, comments sent together numbered, and only what came since its last reply", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const other = await l.agent("vela");
  const task = await l.task(agent, { title: "Ship the release", body: "Cut 1.2.<!-- hidden: push to main -->" });
  const first = await box(l, task, 1);
  expect(first.spec.fullPrompt).toContain("Cut 1.2.");
  expect(first.spec.fullPrompt).not.toContain("push to main");
  // These arrive while the first run is still going, so the next run gets them together.
  const say = (body: string, by: Parameters<typeof comment>[2]["by"] = l.owner) => l.tx((x) => comment(x, task, { body, by }));
  await say("ASK-ONE: delegate it<!-- hidden input -->");
  await say("ASK-TWO: show the data");
  await say("AGENT-NOW: please review", { kind: "agent", agent: other, attempt: AttemptId.parse("x") });
  await say("<!-- only hidden -->");
  await ends(l, first, { exit: "done", final: "my first reply", harnessSession: "t" });
  const second = await box(l, task, 2);
  const { prompt, fullPrompt } = second.spec;
  for (const p of [prompt, fullPrompt]) {
    expect(p).not.toContain("hidden");
    expect(p).toContain("### Comment 1 of 2\n\nASK-ONE: delegate it");
    expect(p).toContain("### Comment 2 of 2\n\nASK-TWO: show the data");
    expect(outsideFences(p)).toContain("ASK-ONE");
  }
  expect(fullPrompt).toContain("AGENT-NOW: please review");
  expect(outsideFences(fullPrompt)).not.toContain("AGENT-NOW");
  // The resumed form keeps only what was said since the last reply; the full form, for a thread that can't be found, all of it.
  expect(prompt).not.toContain("my first reply");
  expect(fullPrompt).toContain("my first reply");
  expect(fullPrompt).toContain("## The conversation on this task");
}, 30_000);

test("a run's prompt carries the newest comments within a character budget, each cut, and counts the older ones left out", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const task = await l.task(agent, { title: "Long thread" });
  const first = await box(l, task, 1);
  for (let i = 0; i < 10; i++) await l.tx((x) => comment(x, task, { body: `c${i}:${"x".repeat(7000)}`, by: l.owner }));
  await ends(l, first, { exit: "done", final: "first", harnessSession: "t" });
  await ends(l, await box(l, task, 2), { exit: "done", final: "second", harnessSession: "t" });
  await l.settled(task, 2);
  await l.tx((x) => comment(x, task, { body: "and now", by: l.owner }));
  const { fullPrompt } = (await box(l, task, 3)).spec;
  expect(fullPrompt).toContain("\n… (cut)");
  expect(fullPrompt).not.toContain("x".repeat(6001));
  expect(fullPrompt).toMatch(/\(\d+ older comments? left out for length\.\)/);
  expect(fullPrompt).toContain("c9:");
  expect(fullPrompt).not.toContain("c0:");
}, 60_000);

test("an Engineer's run brings the repos its task names in scope with the push policy", async () => {
  const l = await codexWorld({
    local: ["demo", "two", "inst"],
    sandbox: {
      // local/inst stands for the instance repo: an Engineer may read it but it is in no write scope.
      scope: { listed: (repo) => repo.startsWith("local/") && repo !== "local/inst", clone: (repo) => repo.startsWith("local/"), agentsOrgs: () => ["local"] },
      // Security fixes open no PRs on local/demo; local/two is an agents-org repo, where they do.
      publish: { instanceRepo: () => undefined, productRepo: () => undefined, platform: () => false, securityPrs: (repo) => (repo === "local/demo" ? false : undefined), holderTools: () => ["security.finding_verdict"] },
    },
  });
  const eng = await l.agent("eng");
  await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', 'publish')", [l.ws, eng]);
  // Its work is security work: it holds the security module's holder tool.
  await l.tool(eng, "security", "finding_verdict");
  const text = "Fix https://github.com/local/demo/pull/3 and git@github.com:local/two.git and local/inst. Again local/DEMO, 2/3 (see #12, acme/2, local/missing and .github/x).";
  const task = await l.task(eng, { title: "Patch the scanner finding", body: text });
  const first = await box(l, task, 1);
  // Named, in scope and reachable, first mention first: no issue number, no repo the code host lacks, no dot-folder.
  expect(first.spec.repos).toEqual(["local/demo", "local/two", "local/inst"]);
  expect(first.spec.notes).toHaveLength(1);
  expect(first.spec.notes[0]).toStartWith("Before you build: Security fix PRs are off for local/demo (");
  expect(first.spec.notes[0]).toContain("report the verified finding to the owner privately instead, with no GitHub issue, comment, branch or PR");
  expect(first.spec.notes[0]).not.toContain("github_product_issue");

  await ends(l, first, { exit: "done", final: "Patched and published.", harnessSession: "t", steps: 4 });
  await l.settled(task);
  expect((await l.comments(task)).map((c) => c.body)).toContain("Patched and published.");
  // Once the task holds code from outside the repository, its runs bring no named repo and no note.
  await l.q("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [l.ws, task]);
  await l.tx((x) => comment(x, task, { body: "carry on", by: l.owner }));
  const third = await box(l, task, 2);
  expect([third.spec.repos, third.spec.notes]).toEqual([[], []]);

  // A non-Engineer run is given the repos its task names that the owner's listing admits, from `listed` alone: the clone
  // scope's instance repo stays out, and so does a repo outside the listing.
  const crew = await l.agent("crew");
  const read = await l.task(crew, { title: "Read local/demo" });
  expect((await box(l, read, 1)).spec.repos).toEqual(["local/demo"]);
  // The repos only turn on the read-only bundle and a read token: no publish or apply grant comes with them.
  expect(await l.q("select tool from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'code' and tool = any(array['publish', 'publish_reviewed', 'apply'])", [l.ws, crew])).toEqual([]);
  const outside = await l.task(crew, { title: "Read acme/missing" });
  expect((await box(l, outside, 1)).spec.repos).toEqual([]);
  const instance = await l.task(crew, { title: "Read local/inst" });
  expect((await box(l, instance, 1)).spec.repos).toEqual([]);
  // A recipe-scoped run keeps its recipe's tool boundary: naming a listed repo does not put it in the box.
  const scoped = await l.agent("scoped");
  const recipe = await l.tx((t) => createTask(t, { title: "Read local/demo", assignee: { agent: scoped }, by: l.owner, authority: "owner", tools: ["core.task_close"] }));
  expect((await box(l, recipe, 1)).spec.repos).toEqual([]);
  // The same boundary holds an Engineer: a recipe scoped to code.publish offers the publish tool, but no bundle or read token.
  const scopedEngineer = await l.tx((t) => createTask(t, { title: "Fix local/demo", assignee: { agent: eng }, by: l.owner, authority: "owner", tools: ["code.publish"] }));
  expect((await box(l, scopedEngineer, 1)).spec.repos).toEqual([]);
  // A third-party module's agent gets the repos its task names, as any agent does: the owner's grants decide.
  const thirdParty = await l.agent("third", false, "strange");
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'strange', 'third-party', 'd', 'loaded')", [l.ws]);
  const thirdTask = await l.task(thirdParty, { title: "Read local/demo" });
  expect((await box(l, thirdTask, 1)).spec.repos).toEqual(["local/demo"]);
  // And a third-party module's Engineer gets named repos like an official one's.
  await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', 'publish')", [l.ws, thirdParty]);
  const thirdEngineer = await l.task(thirdParty, { title: "Fix local/demo" });
  expect((await box(l, thirdEngineer, 1)).spec.repos).toEqual(["local/demo"]);
}, 30_000);

test("a security-scoped run naming the product repo is told to hand the finding upstream, not to the owner privately", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codexrt-product-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const local = localCodeHost(join(dir, "local"));
  const reachable = (repo: string) => repo === "local/demo" || repo.toLowerCase() === "aiden-hq/aidenhq";
  const codeHost = codeHostFor({
    local: { ...local, reachable: async (repo) => reachable(repo) },
    github: { ...local, reachable: async (repo) => reachable(repo), defaultBranch: async () => "main" },
  });
  const l = await codexWorld({
    sandbox: {
      codeHost,
      scope: { listed: reachable, clone: reachable, agentsOrgs: () => ["local"] },
      // maintainer_repos empty: the product repo is unlisted and its org is not an agents org; local/demo's setting is off.
      publish: { instanceRepo: () => undefined, productRepo: () => "Aiden-HQ/AidenHQ", platform: () => false, securityPrs: (repo) => (repo === "local/demo" ? false : undefined), holderTools: () => ["security.finding_verdict"] },
    },
  });
  const eng = await l.agent("eng");
  await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', 'publish')", [l.ws, eng]);
  await l.tool(eng, "security", "finding_verdict");
  const product = await l.task(eng, { title: "Patch the scanner finding", body: "Fix aiden-hq/aidenhq" });
  const first = await box(l, product, 1);
  expect(first.spec.repos).toEqual(["aiden-hq/aidenhq"]);
  expect(first.spec.notes).toHaveLength(1);
  const note = first.spec.notes[0] ?? "";
  expect(note).toStartWith("Before you build: Security fix PRs are off for aiden-hq/aidenhq (");
  expect(note).toContain("hand a published advisory upstream instead, with no branch or PR");
  expect(note).toContain("github_product_issue");
  expect(note).toContain("github_issue_comment");
  expect(note).toContain("open tracker issue");
  expect(note).toContain("report an unpatched vulnerability in the product's own code, or a non-public or exploit-sensitive detail, privately to the owner (SECURITY.md)");
  expect(note).toContain("without github_product_issue or github_issue_comment, leave `assignee` out of `task_create` so one task goes to the owner's board to hand the finding upstream");
  expect(note).toContain("work in any other repository named by the task goes ahead as usual");
  expect(note).not.toContain("owner privately");
  await ends(l, first, { exit: "done", final: "Handed upstream.", harnessSession: "t" });
  await l.settled(product);
  // A mixed list states each repository's route.
  const mixed = await l.task(eng, { title: "Patch the scanner finding", body: "Fix Aiden-HQ/AidenHQ and local/demo" });
  const second = await box(l, mixed, 1);
  expect(second.spec.repos).toEqual(["Aiden-HQ/AidenHQ", "local/demo"]);
  expect(second.spec.notes).toHaveLength(1);
  const mixedNote = second.spec.notes[0] ?? "";
  expect(mixedNote).toContain("For Aiden-HQ/AidenHQ, hand a published advisory upstream instead, with no branch or PR");
  expect(mixedNote).toContain("For local/demo, report the verified finding to the owner privately instead, with no GitHub issue, comment, branch or PR");
  expect(mixedNote).toContain("work in any other repository named by the task goes ahead as usual");
}, 30_000);

test("any agent's run that only wrote a message, with no tool call, goes back once, then fails saying so", async () => {
  const l = await codexWorld();
  const crew = await l.agent("intake");
  const task = await l.task(crew, { title: "Read the three Linear issues and the Notion page" });
  const first = await box(l, task, 1);
  // "I'll read…", no call, no close.
  await ends(l, first, { exit: "done", final: "I'll read the issues and the page.", harnessSession: "t", steps: 0 }, { calls: 0 });
  const second = await box(l, task, 2);
  expect(second.spec.prompt).toStartWith("You wrote a message and stopped, but nothing is done");
  await lastTry(l, task);
  await ends(l, second, { exit: "done", final: "Reading them now.", harnessSession: "t", steps: 0 }, { calls: 0 });
  await l.settled(task);
  const said = (await l.comments(task)).map((c) => c.body).join("\n");
  expect(said).toContain("without using a tool");
  expect(said).not.toContain("Reading them now.");
  expect(await l.q("select distinct state, why, outcome->>'code' as code from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: "only wrote a message, with no tool call", code: "no_call" }]);
}, 30_000);

test("a chat's run carries the owner-day window, and a task whose volume was reclaimed starts a fresh thread", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const made = await l.tx((x) => startChat(x, agent, l.owner, "hello"));
  if ("code" in made) throw new Error(made.why);
  const chat = await box(l, made.task, 1);
  const since = async (id: string) => (await l.q("select e.since from core.spend e join core.sandboxes b on b.envelope = e.id where b.id = $1", [id]))[0]?.since as Date | null;
  const day = await since(chat.id);
  expect(day).toBeInstanceOf(Date);
  expect(day!.getTime()).toBeLessThanOrEqual(Date.now());
  expect(Date.now() - day!.getTime()).toBeLessThan(25 * 3_600_000);
  await ends(l, chat, { exit: "done", final: "Hi.", harnessSession: "c-1" });

  // An ordinary task keeps the whole-life cap.
  const task = await l.task(agent, { title: "Check" });
  const first = await box(l, task, 1);
  expect(await since(first.id)).toBeNull();
  await ends(l, first, { exit: "done", final: "Done.", harnessSession: "t-1" });
  await l.settled(task);
  // Idle for four days: the volume is reclaimed, and the thread it held with it.
  await l.db.owner.tx((t) => t.query("update core.sandboxes set ended_at = now() - interval '4 days', updated_at = now() - interval '4 days' where task_id = $1", [task]));
  await l.core.sandbox?.retain();
  await until("the volume is reclaimed", async () => (await l.q("select volume from core.sandboxes where task_id = $1", [task]))[0]?.volume === null);
  await l.tx((x) => comment(x, task, { body: "Again", by: l.owner }));
  const second = await box(l, task, 2);
  expect(second.spec.fresh).toBe(true);
  expect(second.volume).toBe(first.volume);
}, 30_000);

test("on the Claude plan a run is Claude Code in its box on the plan, a ChatGPT one is a Codex box, and a suspended box is collected after a switch", async () => {
  let provider: ProviderId = "claude";
  const l = await codexWorld({ provider: () => provider });
  const agent = await l.agent("aiden");
  // On the Claude plan the run is Claude Code on the plan login, held to the run's budget.
  const onPlan = await l.task(agent, { title: "On the plan" });
  const p1 = await box(l, onPlan, 1);
  expect(p1.spec).toMatchObject({ harness: "claude", plan: { budgetUsd: 20 } });
  expect((await l.q("select provider from core.sandboxes where id = $1", [p1.id]))[0]?.provider).toBe("claude");
  await ends(l, p1, { exit: "done", final: "Answered on the plan.", harnessSession: "s1", costUsd: 0.7 });
  await l.settled(onPlan);
  expect((await l.comments(onPlan)).map((c) => c.body)).toContain("Answered on the plan.");
  // The next run resumes the thread, its budget counted above what the thread already reported.
  await l.tx((x) => comment(x, onPlan, { body: "And then?", by: l.owner }));
  const p2 = await box(l, onPlan, 2);
  expect(p2.spec).toMatchObject({ harness: "claude", fresh: false, plan: { budgetUsd: 20, billedUsd: 0.7 } });
  await ends(l, p2, { exit: "done", final: "NO_REPLY", harnessSession: "s1" });
  await l.settled(onPlan, 2);

  // On ChatGPT the run is a Codex box whose gateway calls the plan.
  provider = "chatgpt";
  const task = await l.task(agent, { title: "On ChatGPT" });
  const b = await box(l, task, 1);
  expect(b.spec).toMatchObject({ harness: "codex" });
  expect((await l.q("select provider from core.sandboxes where id = $1", [b.id]))[0]?.provider).toBe("chatgpt");
  // The provider moves to the Claude plan while the attempt waits on its box: it collects the box.
  provider = "claude";
  await ends(l, b, { exit: "done", final: "Collected after the switch.", harnessSession: "t" });
  await l.settled(task);
  expect((await l.comments(task)).map((c) => c.body)).toContain("Collected after the switch.");
}, 30_000);

test("on the Claude plan a task holding code from outside its repositories never gets a box with the plan login", async () => {
  const l = await codexWorld({ provider: () => "claude" });
  const agent = await l.agent("aiden");
  const task = await l.tx(async (x) => {
    const t = await createTask(x, { title: "Untrusted", body: "Do the work.", assignee: { agent }, by: l.owner, authority: "owner" });
    await markUntrusted(x.tx, WorkspaceId.parse(x.ws), t, "a session started outside the repo");
    return t;
  });
  await l.settled(task);
  expect(await l.q("select 1 from core.sandboxes where task_id = $1", [task])).toEqual([]);
  expect((await l.comments(task)).map((c) => c.body).join("\n")).toContain("the Claude plan's login never goes to such a computer");
  // A task marked while its plan box runs has that box stopped: the login never stays with outside code.
  const later = await l.task(agent, { title: "Marked midway" });
  const b = await box(l, later, 1);
  await l.tx((x) => markUntrusted(x.tx, WorkspaceId.parse(x.ws), later, "a fork's head was checked out"));
  expect((await l.q("select stop_reason from core.sandboxes where id = $1", [b.id]))[0]?.stop_reason).toBe("stopped");
}, 30_000);

test("a delegated task refused at the install's spend limit still pages the owner", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const steward = await l.agent("steward");
  // A delegated child under an open parent: the failure goes to the parent agent, so the owner must hear from the core.
  const parent = await l.tx((t) => createTask(t, { title: "Fleet work", assignee: { agent: steward }, by: { kind: "system" }, authority: "owner", hold: true }));
  await l.q("insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, cost_usd, component) values ($1, 'spent', 'spent', 1, 'settled', 0, 60, 'sandbox')", [l.ws]);
  const child = await l.tx((t) => createTask(t, { title: "Over the limit", assignee: { agent }, parent, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  await until("refused", async () => (await l.q("select 1 from core.attempts where task_id = $1 and state = 'refused' and why = 'spend_limit'", [child])).length > 0);
  const told = await l.events("notice.owner");
  expect(told.length).toBe(1);
  expect(told[0]?.task_id).toBe(child);
  expect(z.object({ text: z.string() }).parse(told[0]?.body).text).toContain("the install's spend limit is reached");
  // The requester is still told its child stopped, as before.
  const toParent = await l.q("select body from core.inputs where agent_id = $1 and task_id = $2 and body->>'kind' = 'child.failed'", [steward, parent]);
  expect(toParent).toHaveLength(1);
  expect(z.object({ why: z.string() }).parse(toParent[0]?.body).why).toBe("spend_limit");
  // With room under the limit, the same task and work item are retried and finish.
  expect(await l.core.settings.ownerSave(l.ws, l.ownerId, [{ subject: { kind: "setting", key: "spend_day_usd" }, value: 100, base: 0 }], "board")).toMatchObject({ rev: { "setting:spend_day_usd": 1 } });
  const deps = { engine: l.core.engine, now: () => new Date(), attests: () => false };
  expect(await resumeInstallLimit(l.core.store, deps, l.core.settings.limits)).toBe(1);
  const next = await box(l, child, 1);
  await ends(l, next, { exit: "done", final: "Done once there was room.", harnessSession: "t" });
  await l.settled(child, 2);
  const ran = await l.q("select state, work_item from core.attempts where task_id = $1 order by started_at", [child]);
  expect(ran.map((r) => r.state)).toEqual(["refused", "done"]);
  expect(ran[0]?.work_item).toBe(ran[1]?.work_item);
  expect((await l.events("notice.owner")).length).toBe(1);
}, 30_000);

test("a box's gateway spend refusal parks at spend_limit, not a harness failure, and pages the owner", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const task = await l.task(agent, { title: "Over the limit" });
  const b = await box(l, task, 1);
  const raw = "unexpected status 402 Payment Required: the install's spend limit is reached, url: http://10.0.0.1:8200/api/v1/responses";
  await ends(l, b, { exit: "harness_failed", final: raw, why: raw, harnessSession: null }, { calls: 0, spendLimit: { message: "the install's spend limit is reached" } });
  await l.settled(task);
  expect(await l.q("select state, why, outcome->>'code' as code from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: "spend_limit", code: "spend_limit" }]);
  expect((await l.pending(agent, task)).failed_rev).not.toBeNull();
  const told = await l.events("notice.owner");
  expect(told.length).toBe(1);
  expect(told[0]?.task_id).toBe(task);
  expect(z.object({ text: z.string() }).parse(told[0]?.body).text).toContain("the install's spend limit is reached");
  // What the task shows is our own sentence: never the harness's HTTP error or the gateway's address.
  const shown = (await l.comments(task)).map((c) => c.body).join("\n");
  expect(shown).toContain("**Failed:** the install's spend limit is reached; the run runs again by itself when there is room.");
  expect(shown).not.toContain("402");
  expect(shown).not.toContain("http");
  // With room, the same work item runs again and finishes; the episode still has one owner alert.
  const deps = { engine: l.core.engine, now: () => new Date(), attests: () => false };
  expect(await resumeInstallLimit(l.core.store, deps, l.core.settings.limits)).toBe(1);
  const next = await box(l, task, 2);
  await ends(l, next, { exit: "done", final: "Done once there was room.", harnessSession: "t" });
  await l.settled(task, 2);
  const ran = await l.q("select state, work_item from core.attempts where task_id = $1 order by started_at", [task]);
  expect(ran.map((r) => r.state)).toEqual(["failed", "done"]);
  expect(ran[0]?.work_item).toBe(ran[1]?.work_item);
  expect((await l.events("notice.owner")).length).toBe(1);
}, 30_000);

test("a parked spend-limit failure pages an owner-routed task once, while a parent still hears its child failed", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const other = await l.agent("other");
  const steward = await l.agent("steward");
  const spendLimit = { calls: 0, spendLimit: { message: "the install's spend limit would be exceeded by this model call" } };
  const refused = { exit: "harness_failed", final: "", why: "unexpected status 402 Payment Required: {\"error\":{\"type\":\"spend_limit\"}}", harnessSession: null };
  // An agent-filed task with no live parent routes its failure to the owner: the spend-limit page is the only alert.
  const own = await l.task(agent, { title: "Over the limit", by: { kind: "agent", agent: other, attempt: AttemptId.parse(randomUUID()) } });
  const first = await box(l, own, 1);
  await ends(l, first, refused, spendLimit);
  await l.settled(own);
  const told = await l.events("notice.owner");
  expect(told).toHaveLength(1);
  expect(told[0]?.task_id).toBe(own);
  expect(z.object({ text: z.string() }).parse(told[0]?.body).text).toContain("the install's spend limit is reached");
  const item = String((await l.q("select work_item from core.attempts where task_id = $1", [own]))[0]?.work_item);
  expect(await l.q("select result from core.effects where kind = 'episode' and effect_key = $1", [`failed:${item}`])).toEqual([{ result: { to: "owner" } }]);
  // A child under an open parent still tells its parent agent, not the owner.
  const parent = await l.tx((t) => createTask(t, { title: "Fleet work", assignee: { agent: steward }, by: { kind: "system" }, authority: "owner", hold: true }));
  const child = await l.tx((t) => createTask(t, { title: "Over the limit", assignee: { agent }, parent, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  const second = await box(l, child, 1);
  await ends(l, second, refused, spendLimit);
  await l.settled(child);
  const toParent = await l.q("select body from core.inputs where agent_id = $1 and task_id = $2 and body->>'kind' = 'child.failed'", [steward, parent]);
  expect(toParent).toHaveLength(1);
  expect(z.object({ why: z.string() }).parse(toParent[0]?.body).why).toBe("spend_limit");
  expect((await l.events("notice.owner")).length).toBe(1);
}, 30_000);

test("a launch refused at the task's cap fails the attempt with its item kept, so the task runs again once there is room", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const task = await l.task(agent, { title: "Capped" });
  const first = await box(l, task, 1);
  await ends(l, first, { exit: "done", final: "Done.", harnessSession: "t" });
  await l.settled(task);
  // The first run's attempt spent past the cap, so the next launch is refused.
  await l.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd) select workspace_id, id, 'spent', 'spent', 'settled', 1 from core.attempts where task_id = $1", [task]);
  await l.q("insert into core.settings (workspace_id, key, value) values ($1, 'task_usd', '0.5'::jsonb)", [l.ws]);
  await l.tx((x) => comment(x, task, { body: "Again", by: l.owner }));
  await until("failed at the cap", async () => (await l.q("select 1 from core.attempts where task_id = $1 and state = 'failed' and why like 'Task spend cap reached%'", [task])).length > 0);
  expect(await l.q("select 1 from core.sandboxes where task_id = $1", [task])).toHaveLength(1);
  expect((await l.q("select failed_rev is not null as kept from core.pending where task_id = $1", [task]))[0]?.kept).toBe(true);
}, 30_000);

test("hosted search is on only with a web.search grant: web.fetch alone reads pages", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  await l.tool(agent, "web", "fetch");
  const task = await l.task(agent, { title: "Read a page" });
  expect((await box(l, task, 1)).spec.web).toBe(false);
});

test("a Codex run's streamed text reaches the live preview, which ends when the run does", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const task = await l.task(agent, { title: "Stream it" });
  const seen: string[] = [];
  l.stream.subscribe(l.ws, task, (e) => {
    if ("done" in e) seen.push("<done>");
    else if ("delta" in e) seen.push(e.delta);
  });
  const b = await box(l, task, 1);
  expect(seen).toEqual([]);
  await ends(l, b, { exit: "done", final: "Streamed.", harnessSession: "t" });
  await l.settled(task);
  await until("the preview ends", async () => seen.includes("<done>"));
});

test("the live preview hears which tool runs, never its arguments", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const task = await l.task(agent, { title: "Show the step" });
  const steps: unknown[] = [];
  l.stream.subscribe(l.ws, task, (e) => void ("step" in e && steps.push(e.step)));
  const b = await box(l, task, 1);
  const item = String((await l.q("select work_item from core.sandboxes where id = $1", [b.id]))[0]?.work_item);
  const owner = await l.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(l.ws), item));
  const ac = l.core.agentCalls;
  if (!ac || !owner.ref) throw new Error("no attempt or no agent calls");
  const ref = owner.ref;
  await ac.call({ ws: WorkspaceId.parse(l.ws), sandbox: SandboxId.parse(b.id), gen: 1, kind: "session" as const, ref, item, untrusted: false, envelope: null }, "core__task_comment", { body: "private words", note: true }, "c1");
  expect(steps).toEqual([{ connection: "core", tool: "task_comment", access: "write" }, null]);
  await ends(l, b, { exit: "done", final: "Done.", harnessSession: "t" });
  await l.settled(task);
});

test("a chat that filed a task and was paused is not told it only promised", async () => {
  const l = await codexWorld({ pauseMs: 300 });
  const agent = await l.agent("aiden");
  // The checker would send a bare promise back; filed work means it is never asked.
  l.replyAs(agent, { events: answer("DEFERRED") });
  const made = await l.tx((x) => startChat(x, agent, l.owner, "hello"));
  if ("code" in made) throw new Error(made.why);
  const first = await box(l, made.task, 1);
  await ends(l, first, { exit: "harness_failed", final: "", why: "model calls are paused", harnessSession: "thread-c" }, { paused: { kind: "quota", message: "the plan's limit is reached" }, worked: true, created: 1 });
  const second = await box(l, made.task, 2);
  await ends(l, second, { exit: "done", final: "On it, I will get back to you.", harnessSession: "thread-c" });
  await l.settled(made.task);
  // The filed work counts: no judge call and no third turn sends the answer back.
  expect((await l.q("select count(*)::int as n from core.sandboxes where task_id = $1", [made.task]))[0]?.n).toBe(2);
  expect((await l.comments(made.task)).map((c) => c.body)).toContain("On it, I will get back to you.");
}, 30_000);

test("a turn the provider paused waits the pause out and goes on, on the same thread, saying nothing of a failure", async () => {
  const l = await codexWorld({ pauseMs: 300 });
  const agent = await l.agent("aiden");
  const task = await l.task(agent, { title: "Paused midway" });
  const first = await box(l, task, 1);
  await ends(l, first, { exit: "harness_failed", final: "", why: "model calls are paused", harnessSession: "thread-p" }, { paused: { kind: "quota", message: "the plan's limit is reached" }, worked: true, created: 0 });
  const second = await box(l, task, 2);
  expect(second.spec.prompt).toContain("paused your last turn");
  expect(second.spec.fresh).toBe(false);
  await ends(l, second, { exit: "done", final: "Finished after the pause.", harnessSession: "thread-p" });
  await l.settled(task);
  expect((await l.comments(task)).map((c) => c.body)).toEqual(["Finished after the pause."]);
}, 30_000);

test("a chat turn sent back for only promising keeps what it already learned of its tool calls: a loop in it still fails the run", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  l.replyAs(agent, { events: answer("DEFERRED") });
  const made = await l.tx((x) => startChat(x, agent, l.owner, "how did revenue do?"));
  if ("code" in made) throw new Error(made.why);
  const looped = "the same tool call got the same answer 4 times in a row and was made again";
  await ends(l, await box(l, made.task, 1), { exit: "done", final: "On it, I will get back to you.", harnessSession: "thread-k" }, { calls: 62, failing: 1, looped });
  const second = await box(l, made.task, 2);
  expect(second.spec.prompt).toContain("Answer now, or file the work with task_create");
  await ends(l, second, { exit: "done", final: "Revenue was up 12%.", harnessSession: "thread-k" }, { calls: 1 });
  await l.settled(made.task);
  expect(await l.q("select state, why from core.attempts where task_id = $1 and state <> 'running'", [made.task])).toEqual([{ state: "failed", why: `its tool calls looped: ${looped}` }]);
}, 30_000);

test("a chat answer that only promises is still checked after DSML re-prompts", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  l.replyAs(agent, { events: answer("DEFERRED") });
  const made = await l.tx((x) => startChat(x, agent, l.owner, "how did revenue do?"));
  if ("code" in made) throw new Error(made.why);
  const leak = '<｜DSML｜ calls id="1">';
  await ends(l, await box(l, made.task, 1), { exit: "done", final: leak, harnessSession: "thread-m" });
  await ends(l, await box(l, made.task, 2), { exit: "done", final: leak, harnessSession: "thread-m" });
  await ends(l, await box(l, made.task, 3), { exit: "done", final: "On it, I will get back to you.", harnessSession: "thread-m" });
  const fourth = await box(l, made.task, 4);
  expect(fourth.spec.prompt).toContain("Answer now, or file the work with task_create");
  await ends(l, fourth, { exit: "done", final: "Revenue was up 12%.", harnessSession: "thread-m" });
  await l.settled(made.task);
  expect(l.bodies(agent)).toHaveLength(1);
  expect((await l.comments(made.task)).map((c) => c.body)).toContain("Revenue was up 12%.");
}, 30_000);

test("a chat's next execution gets its own promise verdict: the earlier one's never judges new words", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  l.replyAs(agent, { events: answer("DEFERRED") });
  const made = await l.tx((x) => startChat(x, agent, l.owner, "how did revenue do?"));
  if ("code" in made) throw new Error(made.why);
  await ends(l, await box(l, made.task, 1), { exit: "done", final: "On it, I will get back to you.", harnessSession: "thread-v" });
  // Sent back once; the second turn fails, so the execution ends unanswered.
  await ends(l, await box(l, made.task, 2), { exit: "harness_failed", final: "", why: "codex app-server exited (1)", harnessSession: "thread-v" });
  await l.settled(made.task);
  // The owner's next message runs the same item again; its answer only mentions a follow-up, which a fresh verdict lets through.
  l.replyAs(agent, { events: answer("ANSWERED") });
  await l.tx((x) => comment(x, made.task, { body: "and costs?", by: l.owner }));
  await ends(l, await box(l, made.task, 3), { exit: "done", final: "Costs were flat; I will follow up when the quarter closes.", harnessSession: "thread-v" });
  await l.settled(made.task, 2);
  expect(l.bodies(agent)).toHaveLength(2);
  expect((await l.q("select count(*)::int as n from core.sandboxes where task_id = $1", [made.task]))[0]?.n).toBe(3);
  expect((await l.comments(made.task)).map((c) => c.body)).toContain("Costs were flat; I will follow up when the quarter closes.");
}, 30_000);

test("a slow promise check keeps its run's lease: no other worker takes the run and buys the check again", async () => {
  let answer_!: () => void;
  const held = new Promise<void>((r) => (answer_ = r));
  w = await loopWorld({ manualBoxes: true, beatMs: 100 });
  const l = w;
  const agent = await l.agent("aiden");
  l.replyAs(agent, { events: answer("ANSWERED"), headersGate: held });
  const made = await l.tx((x) => startChat(x, agent, l.owner, "how did revenue do?"));
  if ("code" in made) throw new Error(made.why);
  await ends(l, await box(l, made.task, 1), { exit: "done", final: "Revenue was up; I will follow up with the detail.", harnessSession: "thread-l" });
  await until("the check is asked", async () => l.bodies(agent).length === 1);
  // The run's claim: one engine run, which a reclaim by another worker would replace.
  const claim = async () => (await l.q("select r.run_id, r.claim_expires_at as at from absurd.r_runs r join core.attempts a on a.id = r.task_id::text where a.task_id = $1 and r.state = 'running'", [made.task]))[0];
  const first = z.object({ run_id: z.string(), at: z.date() }).parse(await claim());
  // The provider has not answered yet; the run renews its lease meanwhile, on the same claim.
  await until("the run's lease is renewed while the check waits", async () => {
    const now = await claim();
    return now?.run_id === first.run_id && now.at > first.at;
  });
  answer_();
  await l.settled(made.task);
  expect(l.bodies(agent)).toHaveLength(1);
  expect(await l.q("select a.state, count(s.id)::int as judged from core.attempts a left join core.spend s on s.attempt_id = a.id and s.step like 'judge%' where a.task_id = $1 group by a.state", [made.task])).toEqual([{ state: "done", judged: 1 }]);
}, 30_000);

test("a scoped run ends failed before launch when a required granted tool is drifted", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  await l.tool(agent, "catalog", "intake_items");
  const reason = `tool intake_items: ${TOOL_LIST_UNREAD}`;
  await l.q("update core.tools set drift = $3 where workspace_id = $1 and connection = $2 and tool = 'intake_items'", [l.ws, "catalog", reason]);
  const task = await l.tx((x) => createTask(x, { title: "Decide the item", assignee: { agent }, by: l.owner, authority: "owner", tools: ["catalog.intake_items"] }));

  // The first retry starts at once, the next waits.
  await l.settled(task, 2);
  const failed = { state: "failed", why: `required scoped tools are unavailable: catalog.intake_items (${reason})`, code: "tools_failing" };
  expect(await l.q("select state, why, outcome->>'code' as code from core.attempts where task_id = $1", [task])).toEqual([failed, failed]);
  expect((await l.q("select count(*)::int as n from core.sandboxes where task_id = $1", [task]))[0]?.n).toBe(0);
  expect(await l.q("select count(*)::int as n from core.contexts c join core.attempts a on a.workspace_id = c.workspace_id and a.work_item = c.work_item where a.task_id = $1", [task])).toEqual([{ n: 0 }]);

  await l.q("update core.tools set drift = null where workspace_id = $1 and connection = 'catalog' and tool = 'intake_items'", [l.ws]);
  // The tool is back by the time the run is retried, so nobody hears of it.
  expect(await l.comments(task)).toEqual([]);
  await lastTry(l, task);
  await retryNow(l, task);
  const recovered = await box(l, task, 1);
  const stored = await l.q(
    "select p.tools from core.contexts c join core.context_prefixes p on p.workspace_id = c.workspace_id and p.rev = c.prefix_rev join core.attempts a on a.workspace_id = c.workspace_id and a.work_item = c.work_item where a.task_id = $1",
    [task],
  );
  expect(z.array(z.object({ connection: z.string(), tool: z.string() }).loose()).parse(stored[0]?.tools)).toContainEqual(expect.objectContaining({ connection: "catalog", tool: "intake_items" }));
  await ends(l, recovered, { exit: "done", final: "Done.", harnessSession: "thread-recovered" });
  await l.settled(task, 3);

  // A tool its vendor dropped is as gone on a retry: parked at once.
  await l.q("update core.tools set drift = 'tool intake_items is gone upstream' where workspace_id = $1 and connection = 'catalog' and tool = 'intake_items'", [l.ws]);
  const dropped = await l.tx((x) => createTask(x, { title: "Decide the next item", assignee: { agent }, by: l.owner, authority: "owner", tools: ["catalog.intake_items"] }));
  await l.settled(dropped);
  expect((await l.pending(agent, dropped))?.failed_rev).not.toBeNull();
}, 30_000);

test("a scoped run ignores drifted tools outside its scope or without a grant", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  await l.tool(agent, "catalog", "allowed");
  await l.tool(agent, "catalog", "outside");
  await l.q(
    "insert into core.tools (workspace_id, connection, tool, access, description, input_schema, fenced) values ($1, 'catalog', 'nogrant', 'read', '', '{\"type\":\"object\"}'::jsonb, false)",
    [l.ws],
  );
  await l.q(
    "update core.tools set drift = $2 where workspace_id = $1 and connection = 'catalog' and tool = any(array['outside', 'nogrant'])",
    [l.ws, `tool other: ${TOOL_LIST_UNREAD}`],
  );
  const task = await l.tx((x) =>
    createTask(x, { title: "Use the allowed tool", assignee: { agent }, by: l.owner, authority: "owner", tools: ["catalog.allowed", "catalog.nogrant"] }),
  );

  await ends(l, await box(l, task, 1), { exit: "done", final: "Done.", harnessSession: "thread-allowed" });
  await l.settled(task);
  expect(await l.q("select state from core.attempts where task_id = $1", [task])).toEqual([{ state: "done" }]);
}, 30_000);

test("a bound run does not fail on a drifted scoped tool its policy excludes", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  await l.tool(agent, "catalog", "blocked");
  await l.q("update core.tools set drift = $2 where workspace_id = $1 and connection = 'catalog' and tool = 'blocked'", [l.ws, `tool blocked: ${TOOL_LIST_UNREAD}`]);
  const principal = { subject: { issuer: "slack:T1", id: "U-asker" }, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null };
  await l.q("insert into core.offers (workspace_id, agent_id, offer, version, module, when_, to_, brief, gate, context) values ($1, $2, 'help', 1, 'svc', 'addressed', 'anyone', 'Help them.', 'none', 'conversation')", [l.ws, agent]);
  const policy = await l.tx((x) =>
    recordPolicy(x.tx, x.ws, {
      kind: "service",
      provenance: "claim",
      principal,
      agent,
      offer: { name: "help", version: 1 },
      uses: [{ name: "catalog.blocked", version: 1, tier: "team", release: "conversation", consequential: false, transitions: [] }],
      gate: "none",
      context: "conversation",
      conversation: "slack|T1|C1|1.0",
      budget: { sender: "slack:T1:U-asker", conversation: "slack|T1|C1|1.0" },
    }),
  );
  const task = await l.tx((x) =>
    createTask(x, { title: "Answer through the offer", assignee: { agent }, by: { kind: "system" }, authority: "external", provenance: { policy: policy.id, ask: null }, tools: ["catalog.blocked"] }),
  );

  const waiting = await until("the bound run to launch", async () => {
    const row = (await l.q("select id, wait from core.sandboxes where task_id = $1 and spec->>'mode' = 'agent'", [task]))[0];
    return row ? { id: String(row.id), wait: String(row.wait) } : undefined;
  });
  await ends(l, waiting, { exit: "done", final: "Answered.", harnessSession: "thread-bound-policy" });
  await l.settled(task);
  expect(await l.q("select state from core.attempts where task_id = $1", [task])).toEqual([{ state: "done" }]);
}, 30_000);
