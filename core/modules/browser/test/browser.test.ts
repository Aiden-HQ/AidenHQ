// The browser module on the real module host and Postgres, over a fake browser service that keeps the contract (bridge.ts): agents' steps go
// through the kernel's own write record, the owner's presses through the Board's owner writes, and every race is a real one.
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AgentId, TaskId } from "../../../src/kinds/index.ts";
import { close as closeTask, comment, createTask, type AttemptCtx } from "../../../src/work/index.ts";
import type { ToolResult } from "../../../src/writes/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { moduleWorld, saveSetting } from "../../../test/module-world.ts";
import { until } from "../../../test/until.ts";
import { fakeBridge } from "./bridge.ts";

setDefaultTimeout(60_000);
const AGENT_TOOLS = ["browser_click", "browser_finish", "browser_hand_to_owner", "browser_open", "browser_press", "browser_scroll", "browser_select", "browser_snapshot", "browser_type"];
const VIEWER = "viewer-one-1234";
const OTHER = "viewer-two-1234";

let h: HostWorld;
const bridge = fakeBridge();
beforeAll(async () => {
  // As the owner has it after turning it on: a module that starts off isn't run by a first start.
  h = await moduleWorld({ module: "browser", edit: { "manifest.yaml": (t) => t.replace("opt_in: true\n", "") }, serviceUrl: () => bridge.url, review: async () => ({ decision: "reject", reason: "a browser step is never reviewed" }), attempts: 1 });
  // What the updater makes when the module is switched on: the kernel sends it to the service, the module never sees it.
  h.vault.put("browser_browser_token", bridge.credential);
  // The strictest autonomy: every step here runs on the owner's grant alone.
  await saveSetting(h, "autonomy", "off");
}, 90_000);
afterAll(async () => {
  await h?.close();
  void bridge.close();
}, 30_000);

const rows = async (sql: string, params: unknown[] = []) => (await h.db.owner.pool.query(sql.replaceAll("br.", '"mod_browser".'), params)).rows;
beforeEach(async () => {
  bridge.ran.length = 0;
  Object.assign(bridge, { down: false, loseNext: false, loseControl: false, noEnter: false, hold: undefined });
  await rows("delete from br.handoffs");
  await rows("delete from br.ended_turns");
  await rows("update br.control set holder = 'free', task = null, viewer = null, generation = generation + 1, turn = turn + 1, running = null, uncertain = false");
});

const open: (() => void)[] = [];
afterEach(() => {
  for (const end of open.splice(0)) end();
});
type Run = { a: AttemptCtx; call(tool: string, args?: Record<string, unknown>): Promise<ToolResult>; end(): void };
/** An agent the owner gave the browser to, on a task the owner filed: each of its runs is driven by the test, call by call. */
async function worker(name: string, tools?: string[]) {
  const agent: AgentId = await h.agent(`${name}-${randomUUID().slice(0, 8)}`);
  const saved = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject: { kind: "grant", agent, connection: "browser" }, value: AGENT_TOOLS, base: 0 }], "board");
  if (!("revision" in saved)) throw new Error(JSON.stringify(saved));
  const runs: Run[] = [];
  h.bodies.set(agent, async (a) => {
    const over = Promise.withResolvers<void>();
    open.push(over.resolve);
    let n = 0;
    runs.push({ a, end: () => over.resolve(), call: (tool, args = {}) => a.tool(`${tool}:${++n}`, { connection: "browser", tool, args }) });
    await over.promise;
    return {};
  });
  const task: TaskId = tools ? await h.tx((t) => createTask(t, { title: "t", body: "b", assignee: { agent }, by: h.owner, authority: "owner", tools })) : await h.task(agent);
  const run = (n: number) => until(`${name}'s run ${n}`, async () => runs[n - 1], 20_000);
  // The first run after the first that `words` woke; the runs between end at once.
  const wokenBy = (words: string) =>
    until(`${name} to be woken with "${words}"`, async () => {
      const at = runs.slice(1).find((r) => JSON.stringify(r.a.inputs).includes(words));
      if (!at) for (const r of runs.slice(1)) r.end();
      return at;
    }, 20_000);
  return { agent, task, runs, run, wokenBy };
}
const state = async (viewer?: string) => {
  const r = await h.host.readOwner({ connection: "browser", tool: "browser_state", args: viewer ? { viewer } : {} });
  if (r.kind !== "ok") throw new Error(JSON.stringify(r));
  return r.result as Record<string, unknown> & { generation: number; holder: string };
};
/** One press on the owner's page, as the Board sends it. */
const press = async (tool: string, args: Record<string, unknown>) => {
  const r = await h.core.writes.ownerWrite(h.ws, { connection: "browser", tool, args, user: h.ownerId, key: `page:browser:${tool}:${randomUUID()}` });
  if (r.kind !== "ok") throw new Error(JSON.stringify(r));
  return r.result as { applied: boolean; why?: string; state: Awaited<ReturnType<typeof state>> };
};
/** The module's work pass, as its minute tick runs it. */
const pass = async () => {
  const r = await h.host.workers.invoke("browser", "subscriber:browser.on_due", { events: [] }, 20_000);
  if (!("ok" in r)) throw new Error(r.why);
};
const refusedWhy = (r: ToolResult) => (r.kind === "refused" ? r.why : r.kind === "failed" ? r.error : `not refused: ${JSON.stringify(r)}`);
/** An event of the task's life as delivery hands it to the module. */
const hears = async (kind: string, task: TaskId, at: Date) => {
  const r = await h.host.workers.invoke("browser", "subscriber:browser.on_core", { events: [{ position: "1", kind, taskId: task, at: at.toISOString() }] }, 20_000, { dbOnly: true });
  if (!("ok" in r)) throw new Error(r.why);
};
const waitsForOwner = (task: TaskId) => until("the task to wait on the owner", async () => (await h.q("select 1 from core.tasks where id = $1 and status = 'waiting_owner'", [task]))[0]);

test("an agent reads and acts in the browser on the owner's grant alone, and gives it back", async () => {
  const w = await worker("reader");
  const r = await w.run(1);
  expect(await r.call("browser_open", { url: "https://shop.example/login" })).toMatchObject({ kind: "ok", result: { url: "https://shop.example/login", snapshot: expect.stringContaining("Welcome") } });
  expect(await state()).toMatchObject({ holder: "agent", taskId: w.task, browser: "up", profile: "ok" });
  for (const [tool, args] of [["browser_type", { ref: "@e1", text: "blue shoes", submit: true }], ["browser_select", { ref: "e1", value: "42" }], ["browser_click", { ref: "@e1" }], ["browser_press", { key: "Enter" }], ["browser_scroll", { direction: "down" }]] as const) expect((await r.call(tool, args)).kind).toBe("ok");
  expect(await r.call("browser_snapshot")).toMatchObject({ kind: "ok" });
  expect(refusedWhy(await r.call("browser_click", { ref: "@e99" }))).toContain("take a new one");
  expect(refusedWhy(await r.call("browser_open", { url: "file:///etc/passwd" }))).toContain("url");
  // Only the owner's page has the page's own actions, and nothing it did was ever reviewed or held.
  expect(await r.call("browser_take", { generation: 1, viewer: VIEWER })).toMatchObject({ kind: "refused", code: "not_granted" });
  expect(await h.q("select 1 from core.decisions where task_id = $1", [w.task])).toEqual([]);
  // Each write ran once, under its own effect key.
  const keys = (await h.q("select effect_key from core.writes where task_id = $1 and state = 'delivered'", [w.task])).map((x) => x.effect_key);
  expect(bridge.ran.filter((x) => x.op !== "snapshot").map((x) => x.id).sort()).toEqual(keys.sort());
  expect(await r.call("browser_finish")).toMatchObject({ kind: "ok" });
  expect((await state()).holder).toBe("free");
  expect(bridge.mode()).toBe("none");
  r.end();
});

test("two tasks at once: one gets the browser, the other waits its turn and goes on as the owner's work", async () => {
  const [one, two] = [await worker("one"), await worker("two")];
  const [a, b] = [await one.run(1), await two.run(1)];
  const got = await Promise.all([a.call("browser_open", { url: "https://a.example" }), b.call("browser_open", { url: "https://b.example" })]);
  const [won, lost, first, second] = got[0].kind === "ok" ? [a, b, one, two] : [b, a, two, one];
  expect(got.map((r) => r.kind).sort()).toEqual(["failed", "ok"]);
  expect(refusedWhy(got.find((r) => r.kind !== "ok")!)).toContain("in use by another task");
  expect((await state()).taskId).toBe(first.task);
  lost.end();
  expect((await won.call("browser_finish")).kind).toBe("ok");
  const again = await second.wokenBy("the browser is free");
  expect((await again.call("browser_open", { url: "https://b.example" })).kind).toBe("ok");
  won.end();
  again.end();
});

test("the owner takes control during a step: it stops, is never made again, and only that page gives control back", async () => {
  const w = await worker("driver");
  const r = await w.run(1);
  await r.call("browser_open", { url: "https://bank.example" });
  const before = await state();
  const held = bridge.holdNext();
  const step = r.call("browser_click", { ref: "@e1" });
  await held.entered;
  // The service's word that the step has ended is lost: the page keeps saying it is taking control until the service has said so.
  bridge.loseControl = true;
  expect(await press("browser_take", { generation: before.generation, viewer: VIEWER })).toMatchObject({ applied: true, state: { holder: "owner", taking: true } });
  bridge.loseControl = false;
  await pass();
  const took = { state: await state(VIEWER) };
  expect(took.state).toMatchObject({ holder: "owner", controllerId: VIEWER, uncertain: true });
  expect(took.state).not.toHaveProperty("taking");
  expect((await step).kind).toBe("unknown");
  expect([bridge.mode(), bridge.controller()]).toEqual(["owner", VIEWER]);
  expect(await h.q("select state from core.writes where task_id = $1 and tool = 'browser_click'", [w.task])).toEqual([{ state: "unknown" }]);
  expect(bridge.ran.filter((x) => x.op === "click")).toHaveLength(1);

  // A tab that saw the old state changes nothing, nor does a page that is not in control.
  expect(await press("browser_take", { generation: before.generation, viewer: OTHER })).toMatchObject({ applied: false, state: { controllerId: VIEWER } });
  expect(await press("browser_done", { generation: took.state.generation, viewer: OTHER })).toMatchObject({ applied: false, state: { holder: "owner" } });
  expect(refusedWhy(await r.call("browser_snapshot"))).toContain("in use by the owner");
  r.end();
  expect(await press("browser_done", { generation: took.state.generation, viewer: VIEWER })).toMatchObject({ applied: true, state: { holder: "free" } });
  // Both the free browser and the unknown step wake it, still as the owner's work: it looks at the page before going on.
  const again = await w.wokenBy("write.unresolved");
  expect((await again.call("browser_snapshot")).kind).toBe("ok");
  again.end();
});

test("a lost answer is recorded as unknown and the step is not made again", async () => {
  const w = await worker("loser");
  const r = await w.run(1);
  await r.call("browser_open", { url: "https://a.example" });
  bridge.loseNext = true;
  expect((await r.call("browser_click", { ref: "@e1" })).kind).toBe("unknown");
  expect(await state()).toMatchObject({ holder: "agent", uncertain: true });
  // A refused step says nothing about the lost one; a step that ends well does.
  expect((await r.call("browser_click", { ref: "@e99" })).kind).not.toBe("ok");
  expect(await state()).toMatchObject({ uncertain: true });
  expect((await r.call("browser_snapshot")).kind).toBe("ok");
  expect(await state()).not.toHaveProperty("uncertain");
  expect(bridge.ran.map((x) => x.op)).toEqual(["open", "click", "snapshot"]);
  // Half of a step is not nothing: the field was filled.
  bridge.noEnter = true;
  expect((await r.call("browser_type", { ref: "@e1", text: "blue shoes", submit: true })).kind).toBe("unknown");
  r.end();
});

// The scope of the run that asked is the scope of the work its answer starts.
const SCOPE = [...AGENT_TOOLS.map((t) => `browser.${t}`), "core.task_close"];
/** A run that opened a page and handed it to the owner. */
async function handedOver(name: string, tools?: string[]) {
  const w = await worker(name, tools);
  const r = await w.run(1);
  await r.call("browser_open", { url: "https://mail.example" });
  expect(await r.call("browser_hand_to_owner", { kind: "sign_in", reason: "Sign in to mail.example." })).toMatchObject({ kind: "ok", result: { handed_over: true } });
  await waitsForOwner(w.task);
  const s = await state();
  expect(s).toMatchObject({ holder: "free", taskId: w.task, reason: { kind: "sign_in", text: "Sign in to mail.example." } });
  expect(bridge.mode()).toBe("none");
  return { ...w, r, s };
}

test("a hand-over asks the owner with a link, keeps the browser for them, and a double Done ends it once", async () => {
  const w = await handedOver("asker");
  const [asked] = await h.q("select body from core.comments where task_id = $1 order by at desc limit 1", [w.task]);
  expect(String(asked?.body)).toMatch(/Sign in to mail\.example\.[\s\S]*\[Open the browser\]\(#\/agents\/m\/browser\)$/);
  // Its own run and any other task are held off meanwhile.
  expect(refusedWhy(await w.r.call("browser_snapshot"))).toContain("the answer wakes you");
  w.r.end();
  const other = await worker("waiting");
  const o = await other.run(1);
  expect(refusedWhy(await o.call("browser_open", { url: "https://b.example" }))).toContain("in use by the owner");
  o.end();

  const took = await press("browser_take", { generation: w.s.generation, viewer: VIEWER });
  expect(took).toMatchObject({ applied: true, state: { holder: "owner", handoffId: w.s.handoffId } });
  const done = { generation: took.state.generation, viewer: VIEWER, handoffId: w.s.handoffId };
  const both = await Promise.all([press("browser_done", done), press("browser_done", done)]);
  expect(both.map((x) => x.applied).sort()).toEqual([false, true]);
  const again = await w.wokenBy("The owner finished in the browser");
  (await other.wokenBy("the browser is free")).end();
  expect((await again.call("browser_snapshot")).kind === "ok" || (await state()).taskId === other.task).toBe(true);
  again.end();
  expect(await h.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'wait.ended' and body->>'label' like 'what you asked%'", [w.task])).toHaveLength(1);
});

test("a hand-over ends once however it ends: skipped, out of time, answered in words, or its task closed", async () => {
  const skipped = await handedOver("skipped");
  skipped.r.end();
  expect(await press("browser_skip", { generation: skipped.s.generation, viewer: VIEWER, handoffId: skipped.s.handoffId })).toMatchObject({ applied: true, state: { holder: "free" } });
  (await skipped.wokenBy("The owner skipped this step")).end();

  // Its hour is up while the owner is at work on it: they are not cut off, and it ends when they leave.
  const late = await handedOver("late");
  late.r.end();
  const took = await press("browser_take", { generation: late.s.generation, viewer: VIEWER });
  await rows("update br.handoffs set expires_at = now() - interval '1 minute'");
  await pass();
  expect(await state(VIEWER)).toMatchObject({ holder: "owner", generation: took.state.generation });
  await rows("update br.control set seen_at = now() - interval '11 minutes'");
  await pass();
  expect(await state()).not.toHaveProperty("handoffId");
  (await late.wokenBy("did not get to it in an hour")).end();

  const said = await handedOver("said");
  said.r.end();
  await h.tx((w) => comment(w, said.task, { body: "I signed in, go ahead.", by: h.owner }));
  const w2 = await said.wokenBy("I signed in, go ahead.");
  // It goes on at once, whether or not the module has heard of the reply yet.
  expect((await w2.call("browser_snapshot")).kind).toBe("ok");
  await w2.call("browser_finish");
  w2.end();

  // Answered by a run that needs the browser no more: it is free all the same.
  const words = await handedOver("words", SCOPE);
  words.r.end();
  await h.tx((w) => comment(w, words.task, { body: "Leave it for today.", by: h.owner }));
  (await words.wokenBy("Leave it for today.")).end();
  await until("the hand-over to end", async () => !("handoffId" in (await state())));
  expect(await h.q("select tools from core.inputs where task_id = $1 and comment_id is not null", [words.task])).toEqual([{ tools: SCOPE }]);

  const closed = await handedOver("closed");
  closed.r.end();
  await h.tx((w) => closeTask(w, closed.task, "cancelled", h.owner));
  await until("the browser to be free", async () => !("handoffId" in (await state())));
  expect(await press("browser_done", { generation: closed.s.generation, viewer: VIEWER, handoffId: closed.s.handoffId })).toMatchObject({ applied: false });
  expect(closed.runs).toHaveLength(1);
});

test("the browser starts again during a step: the step is unknown, nothing is repeated, and what the owner was asked ends as interrupted", async () => {
  const w = await worker("restarted");
  const r = await w.run(1);
  await r.call("browser_open", { url: "https://a.example" });
  const held = bridge.holdNext();
  bridge.loseNext = true;
  const step = r.call("browser_click", { ref: "@e1" });
  await held.entered;
  bridge.restart();
  expect((await step).kind).toBe("unknown");
  expect((await state()).holder).toBe("free");
  expect((await r.call("browser_open", { url: "https://a.example" })).kind).toBe("ok");
  expect(bridge.ran.map((x) => x.op)).toEqual(["open", "click", "open"]);

  await r.call("browser_hand_to_owner", { kind: "code", reason: "Enter the code sent to you." });
  await waitsForOwner(w.task);
  r.end();
  bridge.restart();
  await pass();
  (await w.wokenBy("The browser started again while the owner was being asked")).end();
});

test("AidenHQ starts again: control is asked for anew, a waiting task is woken, and what the owner was asked stays open", async () => {
  const [one, two] = [await worker("kept"), await worker("queued")];
  const a = await one.run(1);
  await a.call("browser_open", { url: "https://a.example" });
  const b = await two.run(1);
  expect(refusedWhy(await b.call("browser_snapshot"))).toContain("in use by another task");
  b.end();
  const before = await state();
  // Another kernel process reads the row this one left, with a step it never saw the end of.
  await rows("update br.control set boot = 'the last process', running = 'a step'");
  await pass();
  expect(await state()).toMatchObject({ holder: "free", generation: before.generation + 1, uncertain: true });
  (await two.wokenBy("interrupted: AidenHQ restarted")).end();
  expect((await a.call("browser_snapshot")).kind).toBe("ok");
  await a.call("browser_hand_to_owner", { kind: "challenge", reason: "Show a.example that you are a person." });
  a.end();
  await waitsForOwner(one.task);
  const asked = await state();
  await rows("update br.control set boot = 'the last process'");
  await pass();
  expect((await state()).handoffId).toBe(asked.handoffId);

  // The call that asked was lost before it was heard to reach the owner, and then the browser started again: the task still hears.
  await rows("update br.handoffs set asked = false, created_at = now() - interval '3 minutes'");
  bridge.restart();
  await pass();
  (await one.wokenBy("The browser started again while the owner was being asked")).end();
});

test("an idle agent and an owner whose page is gone give the browser back; one still looking keeps it", async () => {
  const w = await worker("idle");
  const r = await w.run(1);
  await r.call("browser_open", { url: "https://a.example" });
  // Late news of what the task was before it took the browser ends nothing.
  await hears("task.assigned", w.task, new Date(Date.now() - 60_000));
  await rows("update br.control set seen_at = now() - interval '4 minutes'");
  await pass();
  expect((await state()).holder).toBe("agent");
  await rows("update br.control set seen_at = now() - interval '6 minutes'");
  await pass();
  const free = await state();
  expect(free.holder).toBe("free");
  r.end();

  await press("browser_take", { generation: free.generation, viewer: VIEWER });
  await rows("update br.control set seen_at = now() - interval '11 minutes'");
  await state(VIEWER);
  await pass();
  expect((await state()).holder).toBe("owner");
  await rows("update br.control set seen_at = now() - interval '11 minutes'");
  await state(OTHER);
  await pass();
  expect((await state()).holder).toBe("free");
});

test("a question not yet with the owner cannot be answered, and one that ends on its way still reaches its task", async () => {
  const w = await worker("early", SCOPE);
  const r = await w.run(1);
  await r.call("browser_open", { url: "https://a.example" });
  const db = await h.db.owner.pool.connect();
  let asking: Promise<ToolResult>;
  try {
    // The question's comment waits here, so all of this happens before it is asked.
    await db.query("create function public.hold_comment() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(7); return new; end $$; create trigger hold_comment before insert on core.comments for each row execute function public.hold_comment()");
    await db.query("select pg_advisory_lock(7)");
    asking = r.call("browser_hand_to_owner", { kind: "sign_in", reason: "Sign in to a.example." });
    await until("the hand-over to be on its way", async () => (await rows("select 1 from br.handoffs"))[0]);
    const s = await state();
    expect(s).not.toHaveProperty("handoffId");
    expect(await press("browser_done", { generation: s.generation, viewer: VIEWER })).toMatchObject({ applied: false });
    bridge.restart();
    await state();
  } finally {
    await db.query("select pg_advisory_unlock(7)");
    db.release();
  }
  expect((await asking).kind).toBe("ok");
  await rows("drop trigger hold_comment on core.comments; drop function public.hold_comment()");
  r.end();
  (await w.wokenBy("The browser started again while the owner was being asked")).end();
  expect(await h.q("select tools from core.inputs where task_id = $1 and body->>'kind' = 'wait.ended'", [w.task])).toEqual([{ tools: SCOPE }]);
});

test("a long page is read whole, in parts", async () => {
  const w = await worker("long");
  const r = await w.run(1);
  const was = bridge.snapshot;
  bridge.snapshot = '"\n'.repeat(9_000);
  try {
    let read = "";
    for (let from: number | undefined = 0; from !== undefined; ) {
      const got = await r.call("browser_snapshot", { from });
      if (got.kind !== "ok") throw new Error(JSON.stringify(got));
      expect(JSON.stringify(got.result).length).toBeLessThan(16_000);
      const page = got.result as { snapshot: string; more?: string };
      read += page.snapshot;
      const next = /from (\d+)/.exec(page.more ?? "");
      from = next ? Number(next[1]) : undefined;
    }
    expect(read).toBe(bridge.snapshot);
  } finally {
    bridge.snapshot = was;
  }
  r.end();
});

test("forgetting the sign-ins is checked against what the page showed; a browser that is down refuses steps and says so", async () => {
  const s = await state();
  const was = bridge.instance();
  expect(await press("browser_reset", { generation: s.generation - 1 })).toMatchObject({ applied: false });
  expect(bridge.instance()).toBe(was);
  expect(await press("browser_reset", { generation: s.generation })).toMatchObject({ applied: true });
  expect(bridge.instance()).not.toBe(was);
  // A page that saw the browser before it started again forgets nothing in the new one.
  const seen = await state();
  bridge.restart();
  const now = bridge.instance();
  expect(await press("browser_reset", { generation: seen.generation })).toMatchObject({ applied: false });
  expect(bridge.instance()).toBe(now);

  bridge.down = true;
  expect(await state()).toMatchObject({ browser: "down" });
  const w = await worker("unreachable");
  const r = await w.run(1);
  expect(refusedWhy(await r.call("browser_open", { url: "https://a.example" }))).toContain("nothing was done");
  expect(await h.q("select state from core.writes where task_id = $1", [w.task])).toEqual([{ state: "failed" }]);
  r.end();
});
