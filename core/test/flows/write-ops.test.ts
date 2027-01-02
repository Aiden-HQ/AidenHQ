import { expect, test } from "bun:test";
import type { Executor, ToolPorts, ToolResult } from "../../src/writes/index.ts";
import { sharedWorld } from "../shared-world.ts";
import { world } from "../fixture.ts";
import { until } from "../until.ts";
import { seedKernelModule } from "../../src/modhost/index.ts";

// A box's write is one operation of its work item. A box that lost a reply, or a recovered execution, makes the same call again under
// a new step key (its step names carry the box generation); it is the write already recorded, never a second send.
type Answer = Awaited<ReturnType<Executor["execute"]>>;
const vendor: { calls: unknown[]; answer: () => Answer | Promise<Answer> } = { calls: [], answer: () => ({ outcome: "delivered", result: { id: "m1" } }) };
// `route.pick`: a test's own answer by connection (a routed send's legs answer differently).
const route: { pick?: ((c: { connection: string }) => Answer | Promise<Answer>) | undefined } = {};
const executor: Executor = { execute: async (c) => (vendor.calls.push(c.args), route.pick ? route.pick(c) : vendor.answer()) };
// `account.now`: the owner leg's default sign-in as the router pins it (absent: it signs nobody in).
const account: { now?: string | null | undefined } = {};
// The vendor's prepare binds the account a call names, as a signed-in connection's does.
// `signedOut.now`: a connection that lost its sign-in, refused before anything is recorded as the module host refuses it.
const signedOut: { now?: string | undefined } = {};
// `preparing.hold`: what the next prepare waits for, so another call overtakes it.
const preparing: { hold?: (() => Promise<unknown>) | undefined } = {};
const tools: ToolPorts = { prepare: async (_ref, c) => {
  const hold = preparing.hold;
  preparing.hold = undefined;
  await hold?.();
  return c.connection === signedOut.now ? { kind: "refused", code: "not_connected", why: `${c.connection} is not connected` } : { args: c.args, ...(c.account ? { account: c.account } : {}) };
}, read: async () => ({ kind: "refused", code: "not_wired", why: "no reads here" }) };
const fresh = sharedWorld(() => world({ executor, tools, accountOf: async (c) => (c === "owner" ? account.now : undefined) }));

async function rig(name: string, calls: { step: string; epoch: string; text: string }[]) {
  const w = await fresh();
  vendor.calls = [];
  const agent = await w.agent(name);
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write') on conflict do nothing", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  const results: ToolResult[] = [];
  w.bodies.set(agent, async (a) => {
    // Once: the turn it gets next about a write whose result is unknown makes no new ones.
    for (const c of calls.splice(0)) results.push(await a.tool(c.step, { connection: "chat", tool: "send", args: { text: c.text }, detachDecision: true, epoch: c.epoch }));
    return {};
  });
  const task = await w.task(agent);
  await w.settled(task);
  return { w, task, results };
}
const rows = (w: Awaited<ReturnType<typeof fresh>>, task: string) => w.q("select state from core.writes where task_id = $1 order by created_at", [task]);

const delivered: Answer = { outcome: "delivered", result: { id: "m1" } };
const hello = (n: number) => ({ step: `mcp:box:${n}:r1`, epoch: `box:${n}`, text: "hello" });
const again = (box: number, r: number) => ({ step: `mcp:box:${box}:r${r}`, epoch: `box:${box}`, text: "again" });

// Each row is one story told to `rig`: the vendor's answers in order (the last repeats), the calls the box makes, and what must come out.
const stories: [string, Answer[], { step: string; epoch: string; text: string }[], ToolResult[], number, string[]][] = [
  ["a write whose reply was lost is not sent again by a recovery in a fresh generation", [delivered], [hello(1), hello(2)], [{ kind: "ok", result: { id: "m1" } }, { kind: "ok", result: { id: "m1" } }], 1, ["delivered"]],
  ["an ambiguous earlier write is parked, not resent, when the call comes again", [{ outcome: "unknown", why: "timed out after sending" }], [hello(1), hello(2)], [{ kind: "unknown" }, { kind: "unknown" }], 1, ["unknown"]],
  // Two sent in the first generation, none by the replay of both, one more for the genuinely third call.
  ["identical calls in one generation are separate writes, and a replay in the next maps each to its own", [delivered], [again(1, 1), again(1, 2), again(2, 1), again(2, 2), again(2, 3)], Array(5).fill({ kind: "ok", result: { id: "m1" } }), 3, ["delivered", "delivered", "delivered"]],
  [
    "a write that failed sent nothing, so the same call in a later generation is a new write",
    [{ outcome: "failed", error: "rejected" }, { outcome: "delivered", result: { id: "m2" } }],
    [hello(1), hello(2)],
    [{ kind: "failed", error: "rejected" }, { kind: "ok", result: { id: "m2" } }],
    2,
    ["failed", "delivered"],
  ],
];
test.each(stories)("%s", async (title, answers, calls, expected, sent, states) => {
  vendor.answer = () => (answers.length > 1 ? (answers.shift() as Answer) : (answers[0] as Answer));
  const { w, task, results } = await rig(`ops-${crypto.randomUUID().slice(0, 8)}`, calls);
  expect(results).toEqual(expected);
  expect(vendor.calls).toHaveLength(sent);
  expect((await rows(w, task)).map((r) => r.state)).toEqual(states);
});

test("a call asked again in the same generation while its first send never answered is not sent a second time", async () => {
  // The kernel died (or the box gave up waiting) mid-send: the box goes on in its own generation and asks again under a new request.
  const w = await fresh();
  vendor.calls = [];
  const agent = await w.agent("ops-cut");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write') on conflict do nothing", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  const results: ToolResult[] = [];
  const answer = Promise.withResolvers<Answer>();
  vendor.answer = () => (vendor.calls.length === 1 ? answer.promise : delivered);
  const call = { connection: "chat", tool: "send", args: { text: "hello" }, detachDecision: true, epoch: "box:1" };
  w.bodies.set(agent, async (a) => {
    const first = a.tool("mcp:box:1:r1", call);
    await until("the first send to reach the vendor", async () => vendor.calls.length);
    results.push(await a.tool("mcp:box:1:r2", call));
    answer.resolve(delivered);
    results.push(await first);
    // Once the first one answered, the same call is a second one, meant.
    results.push(await a.tool("mcp:box:1:r3", call));
    return {};
  });
  const task = await w.task(agent);
  await w.settled(task);
  expect(results).toMatchObject([{ kind: "refused", code: "in_flight" }, { kind: "ok" }, { kind: "ok" }]);
  expect(vendor.calls).toHaveLength(2);
  expect(await rows(w, task)).toEqual([{ state: "delivered" }, { state: "delivered" }]);
});

test("two requests of one call that overlap are one send: the later to be recorded finds the other at the vendor", async () => {
  const w = await fresh();
  vendor.calls = [];
  const agent = await w.agent("ops-overlap");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write') on conflict do nothing", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  const results: ToolResult[] = [];
  const held = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Answer>();
  vendor.answer = () => answer.promise;
  const call = { connection: "chat", tool: "send", args: { text: "hello" }, detachDecision: true, epoch: "box:1" };
  w.bodies.set(agent, async (a) => {
    const overtaken = Promise.withResolvers<void>();
    preparing.hold = () => (held.resolve(), overtaken.promise);
    const later = a.tool("mcp:box:1:r1", call);
    await held.promise;
    const sending = a.tool("mcp:box:1:r2", call);
    await until("the overtaking send to reach the vendor", async () => vendor.calls.length);
    overtaken.resolve();
    // Sent too, it would answer with this; refused, it answers without the vendor.
    setTimeout(() => answer.resolve(delivered), 300);
    results.push(await later, await sending);
    return {};
  });
  await w.settled(await w.task(agent));
  expect(results).toMatchObject([{ kind: "refused", code: "in_flight" }, { kind: "ok" }]);
  expect(vendor.calls).toHaveLength(1);
});

test("a recovered execution of the item (its execution generation advanced) re-issuing a call is the write already made", async () => {
  vendor.answer = () => ({ outcome: "delivered", result: { id: "m1" } });
  const w = await fresh();
  vendor.calls = [];
  const agent = await w.agent("ops-recovered");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write') on conflict do nothing", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  const results: ToolResult[] = [];
  w.bodies.set(agent, async (a) => {
    results.push(await a.tool("mcp:box:1:r1", { connection: "chat", tool: "send", args: { text: "hello" }, detachDecision: true, epoch: "box:1" }));
    await w.q("update core.work_items set exec_gen = exec_gen + 1 where workspace_id = $1 and id = $2", [w.ws, a.item]);
    // The same box label after the recovery: only the item's execution generation tells the two apart.
    results.push(await a.tool("mcp:box:1:r2", { connection: "chat", tool: "send", args: { text: "hello" }, detachDecision: true, epoch: "box:1" }));
    return {};
  });
  const task = await w.task(agent);
  await w.settled(task);
  expect(results).toEqual([{ kind: "ok", result: { id: "m1" } }, { kind: "ok", result: { id: "m1" } }]);
  expect(vendor.calls).toHaveLength(1);
  expect(await rows(w, task)).toEqual([{ state: "delivered" }]);
});

test("a live write recorded before the operation table is carried across the upgrade by its prepared digest", async () => {
  vendor.answer = () => ({ outcome: "delivered", result: { id: "m1" } });
  const w = await fresh();
  vendor.calls = [];
  const agent = await w.agent("ops-upgrade");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write') on conflict do nothing", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, agent]);
  const results: ToolResult[] = [];
  w.bodies.set(agent, async (a) => {
    results.push(await a.tool("mcp:box:1:r1", { connection: "chat", tool: "send", args: { text: "hello" }, detachDecision: true, epoch: "box:1" }));
    const [write] = await w.q("select id, effect_key, digest from core.writes where workspace_id = $1 and task_id = $2", [w.ws, a.task]);
    // As the migration carries a write made before it existed: raw-call digest unknown, prepared digest preserved.
    await w.q("delete from core.write_ops where workspace_id = $1 and write_id = $2", [w.ws, write.id]);
    await w.q(
      `insert into core.write_ops (workspace_id, item, epoch, digest, ordinal, step_key, prepared, write_id, legacy)
       values ($1, $2, 'pre-upgrade', $3, 1, $4, $3, $5, true)`,
      [w.ws, a.item, write.digest, write.effect_key, write.id],
    );
    results.push(await a.tool("mcp:box:2:r1", { connection: "chat", tool: "send", args: { text: "hello" }, detachDecision: true, epoch: "box:2" }));
    return {};
  });
  const task = await w.task(agent);
  await w.settled(task);
  expect(results).toEqual([{ kind: "ok", result: { id: "m1" } }, { kind: "ok", result: { id: "m1" } }]);
  expect(vendor.calls).toHaveLength(1);
  expect(await rows(w, task)).toEqual([{ state: "delivered" }]);
  const item = (await w.q("select work_item from core.attempts where task_id = $1", [task]))[0].work_item;
  expect(await w.q("select legacy, epoch from core.write_ops where workspace_id = $1 and item = $2 order by epoch", [w.ws, item])).toEqual([
    { legacy: false, epoch: "0:box:2" },
    { legacy: true, epoch: "pre-upgrade" },
  ]);
});

test("a routed call made again in a later generation is answered by the second leg an earlier one sent, and the first never posts it", async () => {
  const w = await fresh();
  vendor.calls = [];
  const agent = await w.agent(`route-${crypto.randomUUID().slice(0, 8)}`);
  for (const [c, sends] of [["bot", { signs: null }], ["owner", { signs: null }], ["routed", { route: { first: "bot.send", then: "owner.send" } }]] as const) {
    await w.q("insert into core.tools (workspace_id, connection, tool, access, sends) values ($1, $2, 'send', 'write', $3) on conflict (workspace_id, connection, tool) do update set sends = excluded.sends", [w.ws, c, JSON.stringify(sends)]);
  }
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'routed', 'send')", [w.ws, agent]);
  // The bot can't reach the channel in the first generation, and can in the second.
  let bot = 0;
  vendor.answer = () => ({ outcome: "delivered", result: { id: "m1" } });
  const routedExecutor = (c: { connection: string }) => (c.connection === "bot" && bot++ === 0 ? { outcome: "failed" as const, error: "not_in_channel", unreached: true as const } : vendor.answer());
  const results: ToolResult[] = [];
  w.bodies.set(agent, async (a) => {
    for (const n of [1, 2, 3]) {
      // The owner turns the second leg's connection off before the third generation: its earlier post still answers, and the bot stays quiet.
      if (n === 3) {
        await seedKernelModule(w.core.store, w.ws, "legs", ["owner"]);
        await w.q("update core.connections set status = 'disabled' where workspace_id = $1 and name = 'owner'", [w.ws]);
      }
      results.push(await a.tool(`mcp:box:${n}:r1`, { connection: "routed", tool: "send", args: { text: "hello" }, detachDecision: true, epoch: `box:${n}` }));
    }
    return {};
  });
  route.pick = routedExecutor;
  const task = await w.task(agent);
  await w.settled(task);
  route.pick = undefined;
  await w.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'owner'", [w.ws]);
  expect(results.slice(0, 2)).toEqual([{ kind: "ok", result: { id: "m1" } }, { kind: "ok", result: { id: "m1" } }]);
  expect(results[2]).toMatchObject({ kind: "refused", code: "not_granted" });
  expect((await w.q("select connection, state from core.writes where task_id = $1 order by created_at", [task])).map((r) => `${String(r.connection)}:${String(r.state)}`)).toEqual(["bot:failed", "owner:delivered"]);
});

// Two stub legs and the routed tool over them; the agent holds only the routed tool. `bot(n)`: the first leg's nth answer.
// `cut`: the box lost this generation's answer, so its call is still at the vendor (its nth) while the next ones are made.
async function routedRig(bot: (n: number) => Answer | Promise<Answer>, gens: { epoch: string; steps: string[]; cut?: number; before?: (w: Awaited<ReturnType<typeof fresh>>) => unknown; args?: Record<string, unknown> }[], owner: () => Answer | Promise<Answer> = () => delivered, release?: () => void) {
  const w = await fresh();
  vendor.calls = [];
  const agent = await w.agent(`route-${crypto.randomUUID().slice(0, 8)}`);
  for (const [c, sends] of [["bot", { signs: null }], ["owner", { signs: null }], ["routed", { route: { first: "bot.send", then: "owner.send" } }]] as const) {
    await w.q("insert into core.tools (workspace_id, connection, tool, access, sends) values ($1, $2, 'send', 'write', $3) on conflict (workspace_id, connection, tool) do update set sends = excluded.sends", [w.ws, c, JSON.stringify(sends)]);
  }
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'routed', 'send')", [w.ws, agent]);
  let n = 0;
  const cut: Promise<ToolResult>[] = [];
  const results: ToolResult[] = [];
  w.bodies.set(agent, async (a) => {
    for (const g of gens) {
      await g.before?.(w);
      for (const step of g.steps) {
        const answer = a.tool(step, { connection: "routed", tool: "send", args: g.args ?? { text: "hello" }, detachDecision: true, epoch: g.epoch });
        if (g.cut) cut.push(answer), await until("the cut call to reach the vendor", async () => vendor.calls.length >= (g.cut ?? 0));
        else results.push(await answer);
      }
    }
    release?.();
    await Promise.all(cut);
    return {};
  });
  route.pick = (c) => (c.connection === "bot" ? bot(n++) : owner());
  const task = await w.task(agent);
  await w.settled(task);
  route.pick = undefined;
  account.now = undefined;
  signedOut.now = undefined;
  await w.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'bot'", [w.ws]);
  const made = (await w.q("select connection, state, account from core.writes where task_id = $1 order by created_at", [task])).map((r) => `${String(r.connection)}:${String(r.state)}${r.account ? `:${String(r.account)}` : ""}`);
  return { results, made, sent: vendor.calls.length };
}
const unreachedBot: Answer = { outcome: "failed", error: "not_in_channel", unreached: true };

test("a routed call made again after its account was signed out is answered by its earlier post, and the first leg never posts it again", async () => {
  account.now = "acct-x";
  // The bot could not reach the channel in the first generation and can in the second; the owner signed out in between.
  const { results, made, sent } = await routedRig((n) => (n === 0 ? unreachedBot : delivered), [
    { epoch: "box:1", steps: ["mcp:box:1:r1"] },
    { epoch: "box:2", steps: ["mcp:box:2:r1"], before: () => (account.now = null) },
  ]);
  expect(made).toEqual(["bot:failed", "owner:delivered:acct-x"]);
  expect(sent).toBe(2);
  expect(results).toEqual([{ kind: "ok", result: { id: "m1" } }, { kind: "ok", result: { id: "m1" } }]);
});

for (const [title, first, expected] of [
  ["the first through the owner's account, the second through the bot", (n: number) => (n === 0 ? unreachedBot : delivered), ["bot:failed", "owner:delivered", "bot:delivered"]],
  ["the first through the bot, the second through the owner's account", (n: number) => (n === 1 ? unreachedBot : delivered), ["bot:delivered", "bot:failed", "owner:delivered"]],
] as const) {
  test(`two identical routed calls made again in a later generation post nothing new (${title})`, async () => {
    const { results, made, sent } = await routedRig(first, [
      { epoch: "box:1", steps: ["mcp:box:1:r1", "mcp:box:1:r2"] },
      { epoch: "box:2", steps: ["mcp:box:2:r1", "mcp:box:2:r2"] },
    ]);
    expect(made).toEqual([...expected]);
    expect(sent).toBe(3);
    expect(results.every((r) => r.kind === "ok")).toBe(true);
  });
}

test("a request retried after its recovery is the write the recovery found, never a new post", async () => {
  // The box's second generation recovers the call, loses that answer and asks again under the same request.
  const { results, made, sent } = await routedRig(() => delivered, [
    { epoch: "box:1", steps: ["mcp:box:1:r1"] },
    { epoch: "box:2", steps: ["mcp:box:2:r1", "mcp:box:2:r1"] },
  ]);
  expect(made).toEqual(["bot:delivered"]);
  expect(sent).toBe(1);
  expect(results.every((r) => r.kind === "ok")).toBe(true);
});

test("a routed call made again after the first leg's connection was turned off is answered by the owner's earlier post", async () => {
  const { results, made, sent } = await routedRig((n) => (n === 0 ? unreachedBot : delivered), [
    { epoch: "box:1", steps: ["mcp:box:1:r1"] },
    {
      epoch: "box:2",
      steps: ["mcp:box:2:r1"],
      before: async (w) => {
        await seedKernelModule(w.core.store, w.ws, "legs-bot", ["bot"]);
        await w.q("update core.connections set status = 'disabled' where workspace_id = $1 and name = 'bot'", [w.ws]);
      },
    },
  ]);
  expect(made).toEqual(["bot:failed", "owner:delivered"]);
  expect(sent).toBe(2);
  expect(results).toEqual([{ kind: "ok", result: { id: "m1" } }, { kind: "ok", result: { id: "m1" } }]);
});

test("a routed call made again naming another account is refused as a conflict, never answered by the earlier account's post", async () => {
  account.now = "acct-x";
  const { results, made, sent } = await routedRig((n) => (n === 0 ? unreachedBot : delivered), [
    { epoch: "box:1", steps: ["mcp:box:1:r1"] },
    { epoch: "box:2", steps: ["mcp:box:2:r1"], args: { text: "hello", account: "acct-y" } },
  ]);
  expect(made).toEqual(["bot:failed", "owner:delivered:acct-x"]);
  expect(sent).toBe(2);
  expect(results[0]).toEqual({ kind: "ok", result: { id: "m1" } });
  expect(results[1]).toMatchObject({ kind: "refused", code: "conflict" });
});

test("a routed call asked again in the same generation while its first leg is unanswered never goes out by the second, its connection signed out since", async () => {
  const first = Promise.withResolvers<Answer>();
  const { results, made, sent } = await routedRig(() => first.promise, [
    { epoch: "box:1", steps: ["mcp:box:1:r1"], cut: 1 },
    { epoch: "box:1", steps: ["mcp:box:1:r2"], before: () => (signedOut.now = "bot") },
  ], undefined, () => first.resolve(delivered));
  expect(results).toMatchObject([{ kind: "refused", code: "in_flight" }]);
  expect(made).toEqual(["bot:delivered"]);
  expect(sent).toBe(1);
});

test("a routed call asked again in the same generation while its second leg is unanswered never goes out by the first, reachable since", async () => {
  const second = Promise.withResolvers<Answer>();
  const { results, made, sent } = await routedRig((n) => (n === 0 ? unreachedBot : delivered), [
    { epoch: "box:1", steps: ["mcp:box:1:r1"], cut: 2 },
    { epoch: "box:1", steps: ["mcp:box:1:r2"] },
  ], () => second.promise, () => second.resolve(delivered));
  expect(results).toMatchObject([{ kind: "refused", code: "in_flight" }]);
  expect(made).toEqual(["bot:failed", "owner:delivered"]);
  expect(sent).toBe(2);
});
