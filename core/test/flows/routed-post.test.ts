import { expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import type { AgentId } from "../../src/kinds/index.ts";
import { seedKernelModule } from "../../src/modhost/index.ts";
import type { Executor, ReviewHook } from "../../src/writes/index.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { sharedWorld } from "../shared-world.ts";

// A routed send (`sends.route`): an agent holds only the logical tool; the kernel tries its first leg and sends the second only
// where the vendor proved the first could not reach the destination. Each leg is its own reviewed, signed write.
setDefaultTimeout(40_000);
const FIRST = "bot.post";
const THEN = "owner.post";
const ROUTED = { signs: "text", route: { first: FIRST, then: THEN } };
const SCHEMA = { type: "object", properties: { channel: { type: "string" }, text: { type: "string" }, account: { type: "string" } } };

// `bot`: how the vendor answers the first leg. `review`: the reviewer's verdict on a leg. `revoke`: the grant goes while the first leg sends.
type Opts = { bot?: "ok" | "unreached" | "failed" | "unknown" | "down"; review?: (tool: string) => "approve" | "reject" | "escalate"; revoke?: true };
const ctx = { o: {} as Opts, sent: [] as { connection: string; account: string | undefined; args: unknown }[], lw: undefined as LoopWorld | undefined };

async function make() {
  const executor: Executor = {
    execute: async (c) => {
      ctx.sent.push({ connection: c.connection, account: c.account, args: c.args });
      if (c.connection === "bot") {
        if (ctx.o.revoke && ctx.lw) await ctx.lw.q("delete from core.grants where connection = 'routed'");
        if (ctx.o.bot === "unreached") return { outcome: "failed", error: "not_in_channel", unreached: true };
        if (ctx.o.bot === "failed") return { outcome: "failed", error: "msg_too_long" };
        if (ctx.o.bot === "unknown") return { outcome: "unknown", why: "the vendor answered 500" };
      }
      return { outcome: "delivered", result: { ok: true, ts: "1.2" } };
    },
  };
  const review: ReviewHook = async (r) => {
    const decision = ctx.o.review?.(`${r.write.connection}.${r.write.tool}`) ?? "approve";
    return { decision, reason: decision };
  };
  const prepare = async (_ref: unknown, c: { connection: string; args: unknown; account?: string }) =>
    ctx.o.bot === "down" && c.connection === "bot" ? { kind: "refused" as const, code: "not_connected", why: "bot is not connected" } : { args: c.args, ...(c.account ? { account: c.account } : {}) };
  return loopWorld({ executor, review, prepare: prepare as never });
}
const fresh = sharedWorld(make, async (lw, o: Opts = {}) => {
  ctx.o = o;
  ctx.sent.length = 0;
  ctx.lw = lw;
  for (const [connection, tool] of [["bot", "post"], ["owner", "post"], ["routed", "post"]]) {
    await lw.q(
      `insert into core.tools (workspace_id, connection, tool, access, description, input_schema, signs, sends) values ($1, $2, $3, 'destructive', 'x', $4, 'text', $5)
       on conflict (workspace_id, connection, tool) do update set sends = excluded.sends`,
      [lw.ws, connection, tool, SCHEMA, JSON.stringify(connection === "routed" ? ROUTED : { signs: "text" })],
    );
  }
});

async function setup(o: Opts = {}) {
  const lw = await fresh(o);
  const ada = await lw.agent("ada");
  await lw.q("update core.agents set name = 'Ada' where id = $1", [ada]);
  await lw.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'routed', 'post') on conflict do nothing", [lw.ws, ada]);
  return { lw, ada };
}
const post = (lw: LoopWorld, agent: AgentId, args: Record<string, unknown>) => lw.replyAs(agent, { events: calls(fnCall("p1", "routed__post", JSON.stringify({ channel: "C0123ABCD", text: "Shipped.", ...args }))) }, { events: answer("Posted.") });
const writes = (lw: LoopWorld) => lw.q("select connection, tool, account, args->>'text' as text, state, rules->>'via' as via from core.writes where tool = 'post' order by created_at");
const signed = "Shipped.\n\nSent by Ada from [AidenHQ](https://aidenhq.ai)";

test("an agent holding only the routed tool posts through its first leg, and the second sends nothing", async () => {
  const { lw, ada } = await setup({ bot: "ok" });
  post(lw, ada, {});
  await lw.settled(await lw.task(ada));
  expect(await writes(lw)).toEqual([{ connection: "bot", tool: "post", account: null, text: signed, state: "delivered", via: "routed.post" }]);
  // The agent holds no grant of either leg.
  expect(await lw.q("select connection from core.grants where agent_id = $1", [ada])).toEqual([{ connection: "routed" }]);
});

test("where the vendor proves the first leg can't reach, the second posts the same signed words under its own key, as the account named", async () => {
  const { lw, ada } = await setup({ bot: "unreached" });
  post(lw, ada, { account: "acct-b" });
  await lw.settled(await lw.task(ada));
  expect(await writes(lw)).toEqual([
    { connection: "bot", tool: "post", account: null, text: signed, state: "failed", via: "routed.post" },
    { connection: "owner", tool: "post", account: "acct-b", text: signed, state: "delivered", via: "routed.post" },
  ]);
  // `account` binds only the second leg: neither leg's arguments carry it.
  expect(ctx.sent.map((x) => z.object({ account: z.string().optional() }).loose().parse(x.args).account)).toEqual([undefined, undefined]);
  const keys = await lw.q("select effect_key from core.writes where tool = 'post'");
  expect(new Set(keys.map((k) => k.effect_key)).size).toBe(2);
});

test("a first leg that is not connected hands the post to the second before any write of its own", async () => {
  const { lw, ada } = await setup({ bot: "down" });
  post(lw, ada, {});
  await lw.settled(await lw.task(ada));
  expect((await writes(lw)).map((w) => `${w.connection}:${w.state}`)).toEqual(["owner:delivered"]);
});

for (const row of [
  { title: "a refusal that is not about reach", o: { bot: "failed" as const }, first: "failed" },
  { title: "an unknown delivery", o: { bot: "unknown" as const }, first: "unknown" },
  { title: "the reviewer's reject", o: { bot: "unreached" as const, review: (t: string) => (t === "bot.post" ? ("reject" as const) : ("approve" as const)) }, first: "refused" },
  { title: "a decision held for the owner", o: { bot: "unreached" as const, review: (t: string) => (t === "bot.post" ? ("escalate" as const) : ("approve" as const)) }, first: "awaiting_decision" },
]) {
  test(`${row.title} on the first leg never sends from the second`, async () => {
    const { lw, ada } = await setup(row.o);
    post(lw, ada, {});
    await lw.settled(await lw.task(ada));
    expect((await writes(lw)).map((w) => `${w.connection}:${w.state}`)).toEqual([`bot:${row.first}`]);
  });
}

test("a grant revoked while the first leg sends stops the second", async () => {
  const { lw, ada } = await setup({ bot: "unreached", revoke: true });
  post(lw, ada, {});
  await lw.settled(await lw.task(ada));
  expect((await writes(lw)).map((w) => `${w.connection}:${w.state}`)).toEqual(["bot:failed"]);
  expect(ctx.sent.map((x) => x.connection)).toEqual(["bot"]);
});

test("the routed tool is offered while either leg's connection can post, and not when neither can", async () => {
  const { lw, ada } = await setup({ bot: "ok" });
  const status = async (bot: string, owner: string) => {
    await seedKernelModule(lw.core.store, lw.ws, "legs", ["bot", "owner"]);
    await lw.q("update core.connections set status = case name when 'bot' then $2 else $3 end where workspace_id = $1 and name in ('bot', 'owner')", [lw.ws, bot, owner]);
  };
  await status("needs_connect", "connected");
  lw.replyAs(ada, { events: answer("one") });
  await lw.settled(await lw.task(ada));
  const offered = lw.served(ada).at(-1) ?? [];
  await status("needs_connect", "needs_connect");
  lw.replyAs(ada, { events: answer("two") });
  await lw.settled(await lw.task(ada));
  const neither = lw.served(ada).at(-1) ?? [];
  // The owner's off switch on the first leg refuses it, and a refusal never reaches the second: nothing could post.
  await status("disabled", "connected");
  lw.replyAs(ada, { events: answer("three") });
  await lw.settled(await lw.task(ada));
  expect([offered, neither, lw.served(ada).at(-1) ?? []].map((names) => names.includes("routed__post"))).toEqual([true, false, false]);
  await lw.q("update core.connections set status = 'connected' where workspace_id = $1 and name in ('bot', 'owner')", [lw.ws]);
});

test("a grant of the second leg itself never sends: it goes only where the first could not", async () => {
  const { lw, ada } = await setup({ bot: "ok" });
  await lw.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'owner', 'post') on conflict do nothing", [lw.ws, ada]);
  lw.replyAs(ada, { events: calls(fnCall("o1", "owner__post", JSON.stringify({ channel: "C0123ABCD", text: "Shipped." }))) }, { events: answer("Tried.") });
  await lw.settled(await lw.task(ada));
  expect(await writes(lw)).toEqual([]);
  expect(lw.calls(ada).find((c) => c.name === "owner__post")?.text).toContain("not_granted");
  await lw.q("delete from core.grants where agent_id = $1 and connection = 'owner'", [ada]);
});

test("a first leg the owner approves, then Slack turns away for reach, goes on to the second leg", async () => {
  const { lw, ada } = await setup({ bot: "unreached", review: (t) => (t === "bot.post" ? "escalate" : "approve") });
  post(lw, ada, {});
  await lw.settled(await lw.task(ada));
  const dec = (await lw.q("select id, digest, task_id from core.decisions where workspace_id = $1 and state = 'pending'", [lw.ws]))[0];
  lw.replyAs(ada, { events: answer("NO_REPLY") });
  await lw.tx((x) => lw.core.writes.decide(x.tx, x.ws, String(dec?.id), { digest: String(dec?.digest), decision: "approve", by: { user: lw.ownerId }, via: "board" }));
  await lw.settled(z.string().parse(dec?.task_id) as never);
  expect((await writes(lw)).map((w) => `${w.connection}:${w.state}:${w.text === signed}`)).toEqual(["bot:failed:true", "owner:delivered:true"]);
});

test("a first leg the owner approves, then Slack turns away for reach, goes on as the account pinned when the call was made", async () => {
  const { lw, ada } = await setup({ bot: "unreached", review: (t) => (t === "bot.post" ? "escalate" : "approve") });
  post(lw, ada, { account: "acct-b" });
  await lw.settled(await lw.task(ada));
  const dec = (await lw.q("select id, digest, task_id from core.decisions where workspace_id = $1 and state = 'pending'", [lw.ws]))[0];
  lw.replyAs(ada, { events: answer("NO_REPLY") });
  await lw.tx((x) => lw.core.writes.decide(x.tx, x.ws, String(dec?.id), { digest: String(dec?.digest), decision: "approve", by: { user: lw.ownerId }, via: "board" }));
  await lw.settled(z.string().parse(dec?.task_id) as never);
  expect((await writes(lw)).map((w) => `${w.connection}:${w.state}:${String(w.account)}`)).toEqual(["bot:failed:null", "owner:delivered:acct-b"]);
});
