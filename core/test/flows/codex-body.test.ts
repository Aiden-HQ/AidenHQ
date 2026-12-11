import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { SessionRow } from "../../launcher/protocol.ts";
import { AttemptId, SandboxId, WorkspaceId, type TaskId } from "../../src/kinds/index.ts";
import { codexOutcome, madeNoCall, madeNoChange } from "../../src/loop/index.ts";
import type { ProviderId } from "../../src/models/index.ts";
import { answer } from "../fake-openrouter.ts";
import { codeHostFor, launcherClient, localCodeHost, markUntrusted, mentionedRepos, reclaimVolumes } from "../../src/sandbox/index.ts";
import { comment, createTask, itemOwner, resumeWait, startChat } from "../../src/work/index.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// ADR 0024: an agent's run is a Codex turn in its computer. The attempt launches its box and waits on it; how the box
// ended decides what the run posts (legacy's outcome()). No computer here: a stub launcher, and each box ended by hand.

let w: LoopWorld | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

function stubLauncher() {
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/runs") return Response.json([]);
      if (u.pathname.endsWith("/result")) return Response.json({ result: null, checkpoint: null });
      return req.method === "DELETE" || u.pathname.endsWith("/context") ? Response.json({ ok: true }) : new Response("{}", { status: 503 });
    },
  });
  cleanup.push(() => void server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

async function codexWorld(o: { local?: string[]; sandbox?: Partial<NonNullable<Parameters<typeof loopWorld>[0]>["sandbox"]>; provider?: () => ProviderId; pauseMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "codexrt-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of o.local ?? []) Bun.spawnSync(["git", "init", "-q", "--bare", join(dir, "local", `${name}.git`)]);
  w = await loopWorld({
    manualBoxes: true,
    ...(o.provider ? { provider: o.provider } : {}),
    ...(o.pauseMs ? { pauseMs: o.pauseMs } : {}),
    sandbox: {
      launcher: { url: stubLauncher(), key: () => "launcher-key", boxUrl: "http://10.231.10.1:8200" },
      codeHost: codeHostFor({ local: localCodeHost(join(dir, "local")) }),
      dataDir: dir,
      scope: { listed: () => false, agentsOrgs: () => [] },
      price: () => "unlisted",
      openrouterKey: () => undefined,
      image: () => "aidenhq-computer:test",
      backstopMs: 60_000,
      ...o.sandbox,
    },
  });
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

test("a run is a Codex turn in a box: launched with the legacy prompt, its final words the reply, and the task's thread resumed next time", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  // Its agent holds the web, so Codex's own search is on (legacy's default).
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

test("a thread resumes only under the tool set it began with: a grant that changed between runs starts a fresh thread", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  await l.tool(agent, "web", "search");
  const task = await l.task(agent, { title: "Grade", body: "Grade it." });
  const first = await box(l, task, 1);
  expect(first.spec.toolSet).toMatch(/^[0-9a-f]{64}$/);
  await ends(l, first, { exit: "done", final: "Graded.", harnessSession: "g-1" });
  await l.settled(task);

  // The same tools: the thread resumes.
  await l.tx((x) => comment(x, task, { body: "Again", by: l.owner }));
  const same = await box(l, task, 2);
  expect(same.spec.fresh).toBe(false);
  expect(same.spec.toolSet).toBe(first.spec.toolSet);
  await ends(l, same, { exit: "done", final: "NO_REPLY", harnessSession: "g-1" });
  await l.settled(task, 2);

  // Another tool granted: the model's thread remembers the old set, so the next run starts a thread of its own.
  await l.tool(agent, "gh", "pr_read", { access: "read" });
  await l.tx((x) => comment(x, task, { body: "And again", by: l.owner }));
  const changed = await box(l, task, 3);
  expect(changed.spec.fresh).toBe(true);
  expect(changed.spec.toolSet).not.toBe(first.spec.toolSet);
  await ends(l, changed, { exit: "done", final: "NO_REPLY", harnessSession: "g-2" });
  await l.settled(task, 3);

  // The thread it began is the one the next run resumes.
  await l.tx((x) => comment(x, task, { body: "Last", by: l.owner }));
  expect((await box(l, task, 4)).spec.fresh).toBe(false);
}, 30_000);

test("a thread resumes only under the catalog it registered: a run that would serve another starts fresh", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  await l.tool(agent, "web", "search");
  const task = await l.task(agent, { title: "Grade", body: "Grade it." });
  const first = await box(l, task, 1);
  expect(first.spec.fresh).toBe(true);
  expect(first.spec.toolCatalog).toMatchObject({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), count: expect.any(Number) });
  // The box still speaks for its run once its catalog is recorded: the box listener reads the row's spec with this schema, and
  // a record it can't parse answers every later call (the model gateway too) 401.
  const recorded = (await l.q("select spec from core.sandboxes where id = $1", [first.id]))[0]?.spec;
  expect(recorded).toHaveProperty("toolCatalogGen", 1);
  expect(SessionRow.safeParse(recorded).error?.issues ?? []).toEqual([]);
  await ends(l, first, { exit: "done", final: "Graded.", harnessSession: "g-1" });
  await l.settled(task);

  // The thread's first turn registered a shorter catalog than the run carries (its MCP served one before a tool's grant was read):
  // every later run's tool set is the same, so only the catalog the harness registered can tell the thread is incomplete.
  const registered = { hash: "0".repeat(64), count: 1 };
  await l.q("update core.sandboxes set spec = jsonb_set(spec, '{toolCatalog}', $2::jsonb) where id = $1", [first.id, JSON.stringify(registered)]);
  await l.tx((x) => comment(x, task, { body: "Again", by: l.owner }));
  const second = await box(l, task, 2);
  expect(second.spec.toolSet).toBe(first.spec.toolSet);
  expect(second.spec.fresh).toBe(true);
  expect(second.spec.toolCatalog).not.toEqual(registered);
  await ends(l, second, { exit: "done", final: "NO_REPLY", harnessSession: "g-2" });
  await l.settled(task, 2);

  // The fresh thread's own catalog is the one the next run resumes under.
  await l.tx((x) => comment(x, task, { body: "Last", by: l.owner }));
  expect((await box(l, task, 3)).spec.fresh).toBe(false);
}, 30_000);

test("a replacement thread in the same box records the catalog it registered, not the one the run meant to resume", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  await l.tool(agent, "web", "search");
  const task = await l.task(agent, { title: "Recover", body: "Match it." });
  const first = await box(l, task, 1);
  await ends(l, first, { exit: "done", final: "Started.", harnessSession: "r-1" });
  await l.settled(task);

  // The next run means to resume r-1, but Codex cannot find it: it starts a replacement thread in the same box and
  // registers the shorter catalog its tools/list serves. The box still says `fresh: false`.
  await l.tx((x) => comment(x, task, { body: "And again", by: l.owner }));
  const second = await box(l, task, 2, ["core__task_get"]);
  expect(second.spec.fresh).toBe(false);
  await ends(l, second, { exit: "done", final: "Recovered.", harnessSession: "r-2" });
  await l.settled(task);

  // The replacement's catalog (r-2's) is the thread's, so a run that would list the full catalog starts fresh; the first
  // box's full catalog (r-1's) must not approve a resume of the shorter replacement.
  await l.tx((x) => comment(x, task, { body: "And once more", by: l.owner }));
  expect((await box(l, task, 3)).spec.fresh).toBe(true);
}, 30_000);

test("a replacement generation records the catalog its replacement thread registered", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  await l.tool(agent, "web", "search");
  const task = await l.task(agent, { title: "Replace", body: "Match it." });
  const first = await box(l, task, 1);
  const full = first.spec.toolCatalog;
  // The box dies and is relaunched as generation 2 before its thread id is saved; the replacement thread lists a shorter catalog.
  await l.q("update core.sandboxes set gen = 2 where id = $1", [first.id]);
  await first.listedAt(2, ["core__task_get"]);
  const replaced = (await l.q("select spec->'toolCatalog' as catalog from core.sandboxes where id = $1", [first.id]))[0]?.catalog;
  expect(replaced).not.toEqual(full);
  // A later listing in that generation keeps the replacement thread's catalog.
  await first.listedAt(2, []);
  expect((await l.q("select spec->'toolCatalog' as catalog from core.sandboxes where id = $1", [first.id]))[0]?.catalog).toEqual(replaced);
  await ends(l, first, { exit: "done", final: "NO_REPLY", harnessSession: "z-1" });
  await l.settled(task);
}, 30_000);

test("a resumed box's later listing does not replace the catalog its thread registered", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  await l.tool(agent, "web", "search");
  const task = await l.task(agent, { title: "Keep it", body: "Keep the thread." });
  const first = await box(l, task, 1);
  expect(first.spec.toolCatalog).toMatchObject({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), count: expect.any(Number) });
  await ends(l, first, { exit: "done", final: "Started.", harnessSession: "k-1" });
  await l.settled(task);

  // The next run resumes k-1; mid-run a connection goes down and a later tools/list serves a shorter catalog. The box keeps
  // the catalog its thread registered at the first turn.
  await l.tx((x) => comment(x, task, { body: "Again", by: l.owner }));
  const second = await box(l, task, 2);
  expect(second.spec.fresh).toBe(false);
  await second.listed(["core__task_get"]);
  expect((await l.q("select spec->'toolCatalog' as catalog from core.sandboxes where id = $1", [second.id]))[0]?.catalog).toEqual(first.spec.toolCatalog);
  await ends(l, second, { exit: "done", final: "NO_REPLY", harnessSession: "k-1" });
  await l.settled(task, 2);

  // The thread still holds the catalog it began with: the next run that serves the full catalog resumes it.
  await l.tx((x) => comment(x, task, { body: "Last", by: l.owner }));
  expect((await box(l, task, 3)).spec.fresh).toBe(false);
}, 30_000);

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
  const b2 = await box(l, t2, 1);
  await ends(l, b2, { exit: "timeout", final: "", harnessSession: "t2" });
  await l.settled(t2);
  expect((await l.comments(t2)).map((c) => c.body).join("\n")).toContain("**Timed out.**");
  // A run that did not finish is no `done` run: its attempt is recorded failed, with why.
  expect(await l.q("select state, why, outcome from core.attempts where task_id = $1", [t2])).toEqual([{ state: "failed", why: "timed out", outcome: { kind: "failed", why: "timed out" } }]);
  // Its notice asks for "continue": its item parks, still owed, and the owner's next word runs it again.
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
  expect(await l.q("select state, why from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: `stopped for making no progress: ${stalled}` }]);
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

test("a chat whose run fails is told so in the chat, and an untrusted task's computer asks for no hosted search", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const made = await l.tx((x) => startChat(x, agent, l.owner, "what changed today?"));
  if ("code" in made) throw new Error(made.why);
  const b = await box(l, made.task, 1);
  await ends(l, b, { exit: "harness_failed", final: "", why: "codex app-server exited (1)", harnessSession: null });
  await l.settled(made.task);
  const said = (await l.comments(made.task)).filter((c) => c.author.kind === "agent").map((c) => c.body);
  expect(said).toEqual(["**Failed**: codex app-server exited (1) Say **continue** to pick up where it stopped."]);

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

test("a final that wrote a tool call as DSML markup goes back once saying the call wasn't run, and its markup is never posted", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const leak = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="mcp__aidenhq__core__task_comment">\n<｜DSML｜ parameter name="body" string="true">Reopened</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';
  const task = await l.task(agent, { title: "Nudge the fix" });
  const first = await box(l, task, 1);
  // The leaking turn had closed its task: the close stands through the turn sent back.
  await ends(l, first, { exit: "done", final: `Posting the nudge.\n\n${leak}`, harnessSession: "t" }, { close: "done", closeNote: "Nudged.", worked: true, created: 0 });
  const second = await box(l, task, 2);
  expect(second.spec.prompt).toStartWith("Your last answer held tool-call markup as text, so that call was not run.");
  await ends(l, second, { exit: "done", final: "Nudged the fix on its task.", harnessSession: "t", steps: 1 });
  await l.settled(task);
  expect((await l.comments(task)).map((c) => c.body)).toEqual(["Nudged the fix on its task."]);
  expect((await l.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("done");

  // A second leak ends the run with a notice that says so; the markup is never posted.
  const t2 = await l.task(agent, { title: "Again" });
  await ends(l, await box(l, t2, 1), { exit: "done", final: leak, harnessSession: "t2" });
  await ends(l, await box(l, t2, 2), { exit: "done", final: leak, harnessSession: "t2" });
  await l.settled(t2);
  const said = (await l.comments(t2)).map((c) => c.body).join("\n");
  expect(said).toContain("wrote a tool call as text instead of making it");
  expect(said).not.toContain("DSML");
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
  expect(await l.q("select state, why from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: "its tool calls looped: the same tool call got the same answer 4 times in a row and was made again" }]);
  expect((await l.comments(task)).map((c) => c.body).join("\n")).toContain("The agent said: Blocked: my arguments never arrive.");
}, 30_000);

test("legacy's outcome: NO_REPLY posts nothing, a trailing NO_REPLY line is a note, and a run that stopped says how", () => {
  const s = { worked: false, created: 0, advice: 0, calls: 0, failing: 0 };
  const end = (exit: "done" | "timeout" | "stopped" | "harness_failed" | "lost", final = "", why: string | null = null, stopReason: string | null = null) => ({ exit, final, why, stopReason });
  expect(codexOutcome(end("done", "NO_REPLY"), s)).toEqual({});
  expect(codexOutcome(end("done", "Noted the deploy.\nNO_REPLY"), s)).toEqual({ notice: "Noted the deploy." });
  expect(codexOutcome(end("done", "Here it is."), s)).toEqual({ reply: "Here it is." });
  expect(codexOutcome(end("done", "NO_REPLY"), { ...s, close: "done", closeNote: "Closed: merged." })).toEqual({ reply: "Closed: merged.", close: "done" });
  // A scheduled run that changed nothing: its close note lists the reads behind it; one that changed something keeps its note.
  const quiet = { ...s, close: "done" as const, closeNote: "Nothing to catch up.", reads: ["task_list (mine)", "server_manager_status"] };
  expect(codexOutcome(end("done", "NO_REPLY"), quiet, true)).toEqual({ reply: "Nothing to catch up.\n\nChecked: task_list (mine), server_manager_status.", close: "done" });
  expect(codexOutcome(end("done", "NO_REPLY"), { ...quiet, wrote: true }, true)).toEqual({ reply: "Nothing to catch up.", close: "done" });
  expect(codexOutcome(end("done", "NO_REPLY"), quiet)).toEqual({ reply: "Nothing to catch up.", close: "done" });
  // A silent end's note, or a parentless report, is the record that carries them.
  expect(codexOutcome(end("done", "Nothing moved.\nNO_REPLY"), quiet, true)).toEqual({ notice: "Nothing moved.\n\nChecked: task_list (mine), server_manager_status.", close: "done" });
  expect(codexOutcome(end("done", "NO_REPLY"), { ...quiet, reported: "All quiet." }, true)).toEqual({ reply: "All quiet.\n\nChecked: task_list (mine), server_manager_status.", close: "done" });
  // Its final words, when it says them, are the record that carries the reads.
  expect(codexOutcome(end("done", "Checked in: nothing moved."), quiet, true)).toEqual({ reply: "Checked in: nothing moved.\n\nChecked: task_list (mine), server_manager_status.", close: "done" });
  expect(codexOutcome(end("done", "", null), s).notice).toStartWith("**Stopped before finishing:**");
  expect(codexOutcome(end("harness_failed", "", "codex app-server exited (1)\nmore"), s).notice).toBe("**Failed**: codex app-server exited (1) Say **continue** to pick up where it stopped.");
  // A tool's note (a `task_block` comment) is not lost when the run stops before its reply.
  expect(codexOutcome(end("timeout", "", null), { ...s, reported: "needs both" }).notice).toContain("The agent said: needs both");
  // A long tool note is kept whole: the tool does not post it itself.
  const longNote = "x".repeat(2_000);
  expect(codexOutcome(end("timeout", "", null), { ...s, reported: longNote }).notice).toContain(longNote);
  // A quiet stop posts no notice, but still keeps the note the tool already made.
  expect(codexOutcome(end("stopped", "", null, "stopped"), { ...s, reported: "needs both" })).toEqual({ notice: "needs both" });
  // A stop another actor made (the owner's Stop, a reassignment) is said where it happened.
  expect(codexOutcome(end("stopped", "", null, "stopped"), s)).toEqual({});
  // Which ends the machinery owns (they resume by themselves, unsaid) and which park: a proven fault parks, never loops.
  expect(codexOutcome(end("stopped", "", null, "progress"), s)).toMatchObject({ failed: "stopped for making no progress", cause: "interrupted" });
  expect(codexOutcome(end("lost", "", "unobserved"), s)).toMatchObject({ cause: "interrupted" });
  expect(codexOutcome(end("lost", "", "no_computer"), s).cause).toBeUndefined();
  expect(codexOutcome(end("stopped", "", "the session record no longer parses", "fault"), s).cause).toBeUndefined();
  expect(codexOutcome(end("stopped", "", "the session record no longer parses", "fault"), s).failed).toBeDefined();
  // A run that ended on failing tool calls, or looped on one, failed whatever its words say; one that closed its task stands.
  const blocked = codexOutcome(end("done", "Blocked: the tool drops my arguments."), { ...s, calls: 9, failing: 3 });
  expect(blocked.failed).toBe("its last 3 tool calls failed");
  expect(blocked.notice).toStartWith("**Failed:** its last 3 tool calls failed. The agent said: Blocked: the tool drops my arguments.");
  expect(codexOutcome(end("done", "Done."), { ...s, calls: 9, failing: 2 })).toEqual({ reply: "Done." });
  expect(codexOutcome(end("done", "Stuck."), { ...s, calls: 62, looped: "the same tool call got the same answer 5 times in a row" }).failed).toStartWith("its tool calls looped:");
  expect(codexOutcome(end("done", "NO_REPLY"), { ...s, calls: 4, failing: 4, close: "done", closeNote: "Closed." })).toEqual({ reply: "Closed.", close: "done" });
});

test("an Engineer's run brings the repos its task names in scope with the push policy", async () => {
  const l = await codexWorld({
    local: ["demo", "two", "inst"],
    sandbox: {
      // local/inst stands for the instance repo: an Engineer may read it (legacy's clone grant) but it is in no write scope.
      scope: { listed: (repo) => repo.startsWith("local/") && repo !== "local/inst", clone: (repo) => repo.startsWith("local/"), agentsOrgs: () => ["local"] },
      // Security fixes open no PRs on local/demo; local/two is an agents-org repo, where they do.
      publish: { instanceRepo: () => undefined, productRepo: () => undefined, platform: () => false, securityPrs: (repo) => (repo === "local/demo" ? false : undefined), holderTools: () => ["security.finding_verdict"] },
    },
  });
  const eng = await l.agent("eng");
  await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', 'publish')", [l.ws, eng]);
  // Its work is security work: it holds the security module's holder tool.
  await l.tool(eng, "security", "finding_verdict");
  const text = "Fix https://github.com/local/demo/pull/3 and local/two and local/inst (see #12, acme/2, local/missing and .github/x).";
  const task = await l.task(eng, { title: "Patch the scanner finding", body: text });
  const first = await box(l, task, 1);
  // Named, in scope and reachable, first mention first: no issue number, no repo the code host lacks, no dot-folder.
  expect(first.spec.repos).toEqual(["local/demo", "local/two", "local/inst"]);
  expect(first.spec.notes).toHaveLength(1);
  expect(first.spec.notes[0]).toStartWith("Before you build: Security fix PRs are off for local/demo (");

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
  // A third-party module's agent gets no repo either, as its runs get no GitHub token.
  const thirdParty = await l.agent("third", false, "strange");
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'strange', 'third-party', 'd', 'loaded')", [l.ws]);
  const thirdTask = await l.task(thirdParty, { title: "Read local/demo" });
  expect((await box(l, thirdTask, 1)).spec.repos).toEqual([]);
  // Nor does a third-party module's Engineer, though it holds the publish tool.
  await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', 'publish')", [l.ws, thirdParty]);
  const thirdEngineer = await l.tx((t) => createTask(t, { title: "Fix local/demo", assignee: { agent: thirdParty }, by: l.owner, authority: "owner", tools: ["code.publish"] }));
  expect((await box(l, thirdEngineer, 1)).spec.repos).toEqual([]);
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
  await ends(l, second, { exit: "done", final: "Reading them now.", harnessSession: "t", steps: 0 }, { calls: 0 });
  await l.settled(task);
  const said = (await l.comments(task)).map((c) => c.body).join("\n");
  expect(said).toContain("without using a tool");
  expect(said).not.toContain("Reading them now.");
  expect(await l.q("select state, why from core.attempts where task_id = $1", [task])).toEqual([{ state: "failed", why: "only wrote a message, with no tool call" }]);
}, 30_000);

test("legacy's no-work rule: only an Engineer's words with no work, no close and no silence", () => {
  const s = { worked: false, created: 0, advice: 0, calls: 0, failing: 0 };
  const end = (final: string, steps = 0) => ({ exit: "done" as const, final, steps });
  expect(madeNoChange(end("I'll do it."), s)).toBe(true);
  expect(madeNoChange(end("Done.", 2), s)).toBe(false);
  expect(madeNoChange(end("Done."), { ...s, worked: true })).toBe(false);
  expect(madeNoChange(end("Done."), { ...s, close: "done" })).toBe(false);
  expect(madeNoChange(end("NO_REPLY"), s)).toBe(false);
  expect(madeNoChange(end("Noted.\nNO_REPLY"), s)).toBe(false);
  expect(madeNoChange(end(""), s)).toBe(false);
  expect(madeNoChange({ ...end("I'll do it."), exit: "timeout" }, s)).toBe(false);
  // Any other agent: words with not a single tool call ("I'll read…", then nothing).
  expect(madeNoCall(end("I'll read them."), s)).toBe(true);
  expect(madeNoCall(end("Read them."), { ...s, calls: 1 })).toBe(false);
  expect(madeNoCall(end("Here."), { ...s, reported: "Report." })).toBe(false);
  expect(madeNoCall(end("NO_REPLY"), s)).toBe(false);
  expect(mentionedRepos("see git@github.com:acme/app.git, https://github.com/Acme/App/pull/1 and acme/lib. Also 2/3 and #4")).toEqual(["acme/app", "acme/lib"]);
});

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
  await reclaimVolumes(l.core.store, launcherClient({ url: stubLauncher(), key: () => "k" }), new Date());
  expect((await l.q("select volume from core.sandboxes where task_id = $1", [task]))[0]?.volume).toBeNull();
  await l.tx((x) => comment(x, task, { body: "Again", by: l.owner }));
  const second = await box(l, task, 2);
  expect(second.spec.fresh).toBe(true);
  expect(second.volume).toBe(first.volume);
}, 30_000);

test("on the Claude plan a run is Claude Code in its box on the plan, a ChatGPT one is a Codex box, and a suspended box is collected after a switch", async () => {
  let provider: ProviderId = "claude";
  const l = await codexWorld({ provider: () => provider });
  const agent = await l.agent("aiden");
  // On the Claude plan the run is Claude Code on the plan login, held to the run's budget (legacy engine-claude).
  const onPlan = await l.task(agent, { title: "On the plan" });
  const p1 = await box(l, onPlan, 1);
  expect(p1.spec).toMatchObject({ harness: "claude", plan: { budgetUsd: 5 } });
  expect((await l.q("select provider from core.sandboxes where id = $1", [p1.id]))[0]?.provider).toBe("claude");
  await ends(l, p1, { exit: "done", final: "Answered on the plan.", harnessSession: "s1", costUsd: 0.7 });
  await l.settled(onPlan);
  expect((await l.comments(onPlan)).map((c) => c.body)).toContain("Answered on the plan.");
  // The next run resumes the thread, its budget counted above what the thread already reported.
  await l.tx((x) => comment(x, onPlan, { body: "And then?", by: l.owner }));
  const p2 = await box(l, onPlan, 2);
  expect(p2.spec).toMatchObject({ harness: "claude", fresh: false, plan: { budgetUsd: 5, billedUsd: 0.7 } });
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

test("a launch that open reservations crowd out waits for them and tries again", async () => {
  const l = await codexWorld({ pauseMs: 300 });
  const agent = await l.agent("aiden");
  // Today's limit is all held by an open reservation (a burst of launches), none of it spent.
  const hold = (await l.q(
    "insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, component) values ($1, 'burst', 'burst', 1, 'reserved', 1000000, 'sandbox') returning id",
    [l.ws],
  ))[0]?.id;
  const task = await l.task(agent, { title: "Crowded out" });
  await until("the launch waits", async () => (await l.q("select 1 from core.attempts where task_id = $1 and state = 'running' and waiting is not null", [task])).length > 0);
  expect(await l.q("select 1 from core.sandboxes where task_id = $1", [task])).toEqual([]);
  // The reservation settles at nothing: the next try launches the box.
  await l.q("update core.spend set status = 'settled', cost_usd = 0 where id = $1", [hold]);
  const b = await box(l, task, 1);
  await ends(l, b, { exit: "done", final: "Ran once there was room.", harnessSession: "t" });
  await l.settled(task);
}, 30_000);

test("a delegated task refused at the install's spend limit still pages the owner", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  const steward = await l.agent("steward");
  // A delegated child under an open parent: the failure goes to the parent agent, so the owner must hear from the core.
  const parent = await l.tx((t) => createTask(t, { title: "Fleet work", assignee: { agent: steward }, by: { kind: "system" }, authority: "owner", hold: true }));
  await l.q("insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, cost_usd, component) values ($1, 'spent', 'spent', 1, 'settled', 0, 1000000, 'sandbox')", [l.ws]);
  const child = await l.tx((t) => createTask(t, { title: "Over the limit", assignee: { agent }, parent, by: { kind: "agent", agent: steward, attempt: AttemptId.parse(randomUUID()) }, authority: "owner" }));
  await until("refused", async () => (await l.q("select 1 from core.attempts where task_id = $1 and state = 'refused' and why = 'spend_limit'", [child])).length > 0);
  const told = await l.events("notice.owner");
  expect(told.length).toBe(1);
  expect(told[0]?.task_id).toBe(child);
  expect(z.object({ text: z.string() }).parse(told[0]?.body).text).toContain("the install's spend limit is reached");
}, 30_000);

test("a launch refused at the task's cap fails the attempt with its item kept, so the task runs again once there is room", async () => {
  const l = await codexWorld();
  const agent = await l.agent("aiden");
  await l.q("insert into core.settings (workspace_id, key, value) values ($1, 'task_usd', '0.001'::jsonb)", [l.ws]);
  const task = await l.task(agent, { title: "Capped" });
  await until("failed at the cap", async () => (await l.q("select 1 from core.attempts where task_id = $1 and state = 'failed' and why like 'Task spend cap reached%'", [task])).length > 0);
  expect(await l.q("select 1 from core.sandboxes where task_id = $1", [task])).toEqual([]);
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
  l.stream.subscribe(l.ws, task, (e) => void seen.push("done" in e ? "<done>" : e.delta));
  const b = await box(l, task, 1);
  expect(seen).toEqual([]);
  await ends(l, b, { exit: "done", final: "Streamed.", harnessSession: "t" });
  await l.settled(task);
  await until("the preview ends", async () => seen.includes("<done>"));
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
