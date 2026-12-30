import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { WorkspaceId, type TaskId } from "../../src/kinds/index.ts";
import { chargeChild, releaseUnstarted } from "../../src/policy/index.ts";
import { comment, createTask, resumeRecovered } from "../../src/work/index.ts";
import { boardCaller } from "../board-world.ts";
import { box, ends, failsOn } from "../box-ends.ts";
import { channelChat } from "../chat-fixture.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// Home's parked work (board/reads/stopped.ts): the owner's own work and the settler's settle tasks never stop unsaid, and work
// stopped for one cause reads as one row.

const worlds: LoopWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

const Row = z.object({ kind: z.string(), title: z.string(), why: z.string(), task: z.object({ id: z.string() }).nullable(), fix: z.string().optional(), tasks: z.array(z.object({ id: z.string(), title: z.string(), agent: z.string(), retry: z.boolean() })).optional() });
const Needs = z.object({ total: z.number(), asks: z.number(), rows: z.array(Row) });

async function start() {
  const l = await loopWorld({ manualBoxes: true, board: true, attests: () => true });
  worlds.push(l);
  const { call } = boardCaller(l);
  // The counts always equal the rows shown.
  const home = async () => {
    const got = z.object({ greeting: z.object({ needs: z.number() }), needs: Needs }).parse((await call("GET", "/api/home")).body);
    expect([got.greeting.needs, got.needs.asks, got.needs.total]).toEqual([got.needs.rows.length, got.needs.rows.length, got.needs.rows.length]);
    return got.needs.rows;
  };
  // Parked work only: a task whose run ended done and left it open is a row of its own.
  const parked = async () => (await home()).filter((r) => r.kind !== "open");
  return { l, call, home: parked };
}

// The task's run ends refused by its provider, its last model call recorded as the gateway records one.
async function refused(l: LoopWorld, task: TaskId, kind: "quota" | "auth", n = 1) {
  const b = await box(l, task, n);
  const limits = { dayUsd: 100, monthUsd: 1000 };
  const c = await chargeChild(l.core.store, { ws: WorkspaceId.parse(l.ws), id: b.envelope }, 0.01, "m", limits);
  if ("kind" in c) throw new Error(c.why);
  await l.tx((x) => releaseUnstarted(x.tx, { ws: x.ws, id: c.id, child: true }, { outcome: kind, httpStatus: kind === "quota" ? 402 : 401 }));
  await failsOn(l, task, n, kind);
}
const succeeds = async (l: LoopWorld, task: TaskId, n = 1) => {
  await ends(l, await box(l, task, n), { exit: "done", final: "Fine.", harnessSession: "s" });
  await l.settled(task, n);
};
const recover = (l: LoopWorld) => resumeRecovered(l.core.store, { engine: l.core.engine, now: () => new Date(), attests: () => false });

test("tasks out of credit are one row with their count, another cause is another row, and the row leaves once they resume", async () => {
  const { l, call, home } = await start();
  const [a, b] = [await l.agent("a"), await l.agent("b")];
  const tasks: TaskId[] = [];
  for (const [agent, title] of [[a, "One"], [a, "Two"], [b, "Three"]] as const) {
    const task = await l.task(agent, { title });
    tasks.push(task);
    await refused(l, task, "quota");
  }
  expect(await home()).toEqual([
    expect.objectContaining({ kind: "stopped", fix: "credit", title: "Your OpenRouter account is out of credit", why: "3 tasks are waiting. Once fixed, try one again and the rest follow." }),
  ]);
  expect((await home())[0]?.tasks?.map((t) => [t.id, t.retry]).sort()).toEqual(tasks.map((t) => [t, true]).sort());
  // An agent's page counts that agent's tasks only.
  const page = z.object({ needs: Needs.omit({ asks: true }) }).parse((await call("GET", "/api/agents/:key", { params: { key: "b" } })).body);
  expect(page.needs).toMatchObject({ total: 1, rows: [{ why: "1 task is waiting. Try it again once fixed." }] });

  const signin = await l.task(a, { title: "Four" });
  await refused(l, signin, "auth");
  expect((await home()).map((r) => [r.fix, r.title, r.tasks?.length]).sort()).toEqual([
    ["credit", "Your OpenRouter account is out of credit", 3],
    ["signin", "OpenRouter refused your sign-in or key", 1],
  ]);

  // Another run working again says nothing about the parked ones until they run.
  await succeeds(l, await l.task(b, { title: "Unrelated" }));
  expect(await home()).toHaveLength(2);
  expect(await recover(l)).toBe(4);
  for (const t of [...tasks, signin]) await succeeds(l, t, 2);
  expect(await home()).toEqual([]);
}, 120_000);

test("failed work whose newer input is for later stays on Home until that input is due", async () => {
  const { l, home } = await start();
  const task = await l.task(await l.agent("a"), { title: "Digest" });
  await failsOn(l, task, 1, "request");
  await l.q("update core.pending set revision = failed_rev + 1, due_at = now() + interval '1 day' where task_id = $1", [task]);
  expect(await home()).toEqual([expect.objectContaining({ kind: "failed", task: { id: task } })]);
  await l.q("update core.pending set due_at = now() - interval '1 second' where task_id = $1", [task]);
  expect(await home()).toEqual([]);
}, 60_000);

test("a task filed from a connected app shows when it fails, and an agent's own task does not", async () => {
  const { l, home } = await start();
  const a = await l.agent("a");
  const mine = await l.tx((x) => createTask(x, { title: "From my editor", assignee: { agent: a }, by: { kind: "connector", connection: "aidenhq", externalId: "owner", attestedOwner: true }, authority: "owner" }));
  await failsOn(l, mine, 1, "request");
  await failsOn(l, await l.tx((x) => createTask(x, { title: "Housekeeping", assignee: { agent: a }, by: { kind: "system" }, authority: "external" })), 1, "request");
  expect(await home()).toEqual([expect.objectContaining({ kind: "failed", title: "From my editor failed", task: { id: mine } })]);
}, 60_000);

test("a request in a chat an agent opened is answered where it was asked and shows on Home", async () => {
  const { l, home } = await start();
  const a = await l.agent("a");
  const chat = await l.tx((x) => createTask(x, { title: "Chat", assignee: { agent: a }, by: { kind: "system" }, authority: "external", hold: true }));
  await channelChat(l.q, a, chat);
  await l.tx((x) => comment(x, chat, { body: "Book the room", by: { kind: "connector", connection: "slack", externalId: "owner", attestedOwner: true } }));
  await failsOn(l, chat, 1, "request");
  const sent = await l.q("select body from events.log where kind = 'notice.owner' and body->>'kind' = 'reply'");
  expect(sent.map((r) => z.object({ via: z.string() }).parse(r.body).via)).toEqual(["slack"]);
  // Home was once empty here on CI (30 December 2026), cause unknown: what it reads is shown if that lasts.
  const shown = await until("the failed chat on Home", async () => {
    const rows = await home();
    return rows.length > 0 && rows;
  }).catch(async (e: unknown) => {
    const [state] = await l.q("select to_jsonb(t) as task, (select jsonb_agg(p) from core.pending p where p.task_id = t.id) as pending, (select jsonb_agg(wi) from core.work_items wi where wi.task_id = t.id) as items, (select jsonb_agg(n) from core.inputs n where n.task_id = t.id) as inputs from core.tasks t where t.id = $1", [chat]);
    throw new Error(`${String(e)}: ${JSON.stringify(state)}`);
  });
  expect(shown).toEqual([expect.objectContaining({ kind: "failed", task: { id: chat } })]);
}, 60_000);

test("the settler's parked settle tasks show as one row that names no one, through other runs that succeed", async () => {
  const { l, home } = await start();
  const [steward, b] = [await l.agent("steward", true), await l.agent("b")];
  const settle = (n: number) => l.tx((x) => createTask(x, { title: "A delegated task failed", body: "Settle it.", assignee: { agent: steward }, by: { kind: "system" }, authority: "external", effect: { key: `settle:x:failed:${n}`, item: `${n}` } }));
  const parked = [await settle(1), await settle(2)];
  for (const t of parked) await failsOn(l, t, 1, "request");
  await succeeds(l, await l.task(b, { title: "Unrelated" }));
  await succeeds(l, await l.task(steward, { title: "Its own check" }));
  const rows = await home();
  expect(rows).toEqual([expect.objectContaining({ kind: "stopped", fix: "retry", title: "Some work stopped and needs another try.", why: "2 tasks are waiting." })]);
  expect(rows[0]?.tasks?.map((t) => [t.id, t.retry]).sort()).toEqual(parked.map((t) => [t, true]).sort());
  expect(new Set(rows[0]?.tasks?.map((t) => t.title))).toEqual(new Set(["Check on work that stopped"]));
}, 90_000);
