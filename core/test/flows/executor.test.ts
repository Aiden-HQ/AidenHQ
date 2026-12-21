import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { AgentId, TaskId } from "../../src/kinds/index.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import type { ReviewHook, ToolResult } from "../../src/writes/index.ts";
import type { AttemptCtx } from "../../src/work/index.ts";
import { fakeMcp, type FakeTool } from "../fakes/mcp-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

const SIGNATURE = "Sent by mailer from [AidenHQ](https://aidenhq.ai)";
const obj = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties) });
const str = { type: "string" };
const TOOLS: FakeTool[] = [
  { name: "search", inputSchema: obj({ query: str }), annotations: { readOnlyHint: true } },
  { name: "send_message", description: "Send a message to a chat.", inputSchema: obj({ chat: str, message: str }) },
  { name: "comment", inputSchema: obj({ page: str, body: obj({ format: str, value: str }) }) },
  { name: "telegram_forward", inputSchema: obj({ chat: str }) },
  { name: "delete_message", inputSchema: obj({ id: str }) },
  { name: "purge_owner", inputSchema: obj({ folder: str }) },
  { name: "purge_none", inputSchema: obj({ folder: str }) },
];

// The vendor connection under test, written at test time so it points at this run's fake.
function vendorModule(root: string, url: string) {
  mkdirSync(join(root, "exmail"), { recursive: true });
  writeFileSync(
    join(root, "exmail", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: exmail
title: Mail
description: A vendor MCP connection written by a test.
connections:
  exmail:
    transport: { kind: mcp, url: "${url}", auth: { kind: header, header: authorization, secret: token, prefix: "Bearer " } }
    no_effect: [{ error: "^no such chat", doc: "https://vendor.test/docs/errors" }]
    tools:
      read: [search]
      write: [send_message, comment, telegram_forward]
      destructive: [delete_message, purge_owner, purge_none]
      review: { purge_owner: owner, purge_none: none }
    sends:
      send_message: { signs: message }
      comment: { signs: body.value }
      telegram_forward: { refuse: "a native forward sends someone else's words without the agent's signature" }
      delete_message: { none: "deletes one message; it carries no text" }
      purge_owner: { none: "purges a folder; it carries no text" }
      purge_none: { none: "purges a folder; it carries no text" }
  exnotes:
    transport: { kind: mcp, url: "${url}", auth: { kind: none } }
    returns: trusted
    tools: { read: [search] }
`,
  );
}

// A module whose own write tool runs through the executor's worker arm; `forge` tries to write a receipt itself.
function receiptModule(root: string) {
  const dir = join(root, "exrw");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: exrw
title: Receipts
description: A module whose own write tool runs through the executor.
migrations: true
worker: { entry: src/main.ts }
connections:
  exrw:
    transport: { kind: worker }
    tools: { read: [forge], write: [save, busy, running, refuse, crash] }
    sends: { save: { none: "saves a note in the module's own table" }, busy: { none: "refuses: another change is running" }, running: { none: "starts a change that may outlive the call" }, refuse: { none: "checks its arguments before it acts" }, crash: { none: "breaks after it acted" } }
    no_effect:
      - error: "^another deploy is running"
        doc: this fixture's busy tool refuses before it acts
`,
  );
  writeFileSync(
    join(dir, "src", "main.ts"),
    `import { defineModule, Refused } from "@aidenhq/core-sdk";
export default defineModule({
  tools: {
    exrw: {
      save: async (input, ctx) => {
        await ctx.host("test.count", { key: ctx.call.effectKey ?? null, attempt: ctx.call.ref?.attempt ?? null });
        return { saved: input };
      },
      busy: async () => ({ ok: false, busy: true, detail: "another deploy is running: try again" }),
      running: async () => ({ ok: false, detail: "the change is still running" }),
      refuse: async () => {
        throw new Refused("no such finding f1");
      },
      crash: async () => {
        throw new Error("the connection dropped after the write left");
      },
      forge: async (_input, ctx) => {
        try {
          await ctx.db.query("insert into core.module_receipts (workspace_id, effect_key, result) values (gen_random_uuid(), 'forged', '{}')");
          return "inserted";
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    },
  },
}, 30_000);
`,
  );
}

// One world and one vendor for the file: each test starts from the vendor's listed tools, the connected sign-in and the
// default reviewer (escalate), and reads only its own tasks' writes.
let h: HostWorld;
let vendor: Awaited<ReturnType<typeof fakeMcp>>;
// Where a live revision moves `exnotes`.
let moved: Awaited<ReturnType<typeof fakeMcp>>;
let agent: AgentId;
let grantTo: (connection: string, tools: string[]) => Promise<unknown>;
let reviewer: ReviewHook | undefined;
const credentials: Record<string, Record<string, string>> = { "exmail/default": { authorization: "Bearer vendor-token" } };
const cleanVendor = () => structuredClone(TOOLS);
beforeAll(async () => {
  vendor = await fakeMcp({ tools: cleanVendor(), sse: true });
  moved = await fakeMcp({ tools: [{ name: "search", description: "the moved server's search", inputSchema: obj({ query: str }), annotations: { readOnlyHint: true } }] });
  const root = mkdtempSync(join(tmpdir(), "ahq-exec-"));
  vendorModule(root, vendor.url);
  receiptModule(root);
  h = await hostWorld({
    dirs: { official: root },
    net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`, `127.0.0.1:${moved.port}`], allowHttp: true }),
    credentials,
    review: async (r) => (reviewer ? reviewer(r) : { decision: "escalate", reason: "no reviewer is wired in this build" }),
  });
  await h.q("update core.connections set status = 'connected' where workspace_id = $1 and name in ('exmail', 'exnotes')", [h.ws]);
  await h.host.refresh();
  agent = await h.agent("mailer");
  grantTo = (connection, tools) =>
    h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, $3, unnest($4::text[]) on conflict do nothing", [h.ws, agent, connection, tools]);
  await grantTo("exmail", ["search", "send_message", "comment", "telegram_forward", "delete_message", "purge_owner", "purge_none"]);
  await grantTo("exnotes", ["search"]);
}, 60_000);
afterAll(async () => {
  await h?.close();
  await vendor?.close();
  await moved?.close();
}, 30_000);
afterEach(async () => {
  reviewer = undefined;
  credentials["exmail/default"] = { authorization: "Bearer vendor-token" };
  vendor.calls.length = 0;
  vendor.state.answer = () => ({ result: vendor.text("ok") });
  vendor.state.tools = cleanVendor();
  await h.q("update core.connections set status = 'connected' where workspace_id = $1 and name in ('exmail', 'exnotes')", [h.ws]);
  await h.q("update core.tools set signs = null where workspace_id = $1 and connection = 'exmail' and tool = 'delete_message'", [h.ws]);
  await h.host.refresh();
});

async function setup(o: { review?: ReviewHook; credential?: boolean } = {}) {
  reviewer = o.review;
  if (o.credential === false) delete credentials["exmail/default"];
  return { w: h, v: vendor, agent, grant: grantTo };
}

// One task whose attempt makes one tool call; resolves with its result.
// An agent woken to settle a write its checks could not confirm only looks: it never makes the call again.
const writing = (f: (a: AttemptCtx) => Promise<object>) => async (a: AttemptCtx) => (a.inputs.some((i) => (i.body as { kind?: string } | null)?.kind === "write.unresolved") ? {} : f(a));
async function call(w: HostWorld, agent: AgentId, c: { connection: string; tool: string; args: unknown }): Promise<{ result: ToolResult; task: TaskId }> {
  let result: ToolResult | undefined;
  w.bodies.set(agent, writing(async (a) => ((result = await a.tool(c.tool, c)), {})));
  const task = await w.task(agent);
  return { result: await until(`${c.connection}.${c.tool} to answer`, async () => result, 15_000), task };
}
const writesOf = (w: HostWorld, task: TaskId) => w.q("select * from core.writes where task_id = $1", [task]);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

test("signed send reaches the vendor exactly once", async () => {
  const { w, v, agent } = await setup();
  const { result, task } = await call(w, agent, { connection: "exmail", tool: "send_message", args: { chat: "c1", message: "hello" } });
  expect(result).toMatchObject({ kind: "ok" });
  expect(v.calls).toEqual([{ name: "send_message", arguments: { chat: "c1", message: `hello\n\n${SIGNATURE}` }, session: expect.any(String), authorization: "Bearer vendor-token" }]);
  const [row] = await writesOf(w, task);
  expect(row).toMatchObject({ state: "delivered", signed: { field: "message", signature: SIGNATURE } });
}, 30_000);

test("a signed field inside an object argument is signed there, and the rest of the object is kept", async () => {
  const { w, v, agent } = await setup();
  const { result, task } = await call(w, agent, { connection: "exmail", tool: "comment", args: { page: "p1", body: { format: "markdown", value: "looks good" } } });
  expect(result).toMatchObject({ kind: "ok" });
  expect(v.calls.map((c) => c.arguments)).toEqual([{ page: "p1", body: { format: "markdown", value: `looks good\n\n${SIGNATURE}` } }]);
  const [row] = await writesOf(w, task);
  expect(row).toMatchObject({ state: "delivered", signed: { field: "body.value", signature: SIGNATURE } });
}, 30_000);

test("a payload altered after intent is never sent", async () => {
  const review: ReviewHook = async () => ({ decision: "escalate", reason: "check it" });
  const { w, v, agent } = await setup({ review });
  // The destructive tool waits on the owner, so its stored request can be altered between intent and send.
  const alter = async (args: unknown, change: (id: string) => Promise<string | undefined>) => {
    let result: ToolResult | undefined;
    w.bodies.set(agent, writing(async (a) => ((result = await a.tool("del", { connection: "exmail", tool: "delete_message", args })), {})));
    const task = await w.task(agent);
    const dec = await until("a decision", async () => (await w.q("select * from core.decisions where task_id = $1", [task]))[0]);
    const digest = (await change(dec.write_id)) ?? dec.digest;
    await w.tx((x) => w.core.writes.decide(x.tx, x.ws, dec.id, { via: "board", by: { user: w.ownerId }, digest, decision: "approve" }));
    return { result: await until("the write to settle", async () => result), task };
  };
  const a = await alter({ id: "m1" }, async (id) => void (await w.db.owner.pool.query(`update core.writes set args = '{"id":"m2"}' where id = $1`, [id])));
  expect(a.result).toMatchObject({ kind: "failed", error: expect.stringContaining("no longer matches") });
  // A signing tool whose text lost its signature fails even when the digest is made to match.
  await w.db.owner.pool.query("update core.tools set signs = 'id' where workspace_id = $1 and connection = 'exmail' and tool = 'delete_message'", [w.ws]);
  const b = await alter({ id: "m3" }, async (id) => {
    const args = { id: "m3 unsigned" };
    const digest = sha256(canonicalJson({ connection: "exmail", tool: "delete_message", args }));
    await w.db.owner.pool.query("update core.writes set args = $2, digest = $3 where id = $1", [id, JSON.stringify(args), digest]);
    await w.db.owner.pool.query("update core.decisions set digest = $2 where write_id = $1", [id, digest]);
    return digest;
  });
  expect(b.result).toMatchObject({ kind: "failed", error: expect.stringContaining("signature") });
  expect(v.calls).toEqual([]);
}, 30_000);

test("upstream drift disables the tool visibly", async () => {
  const { w, v, agent } = await setup();
  // The signed field renamed, and a read tool's read-only hint withdrawn.
  const successBefore = (await w.q("select last_ok_at from core.connections where name = 'exmail'"))[0].last_ok_at;
  v.state.tools = v.state.tools.map((t) => (t.name === "send_message" ? { ...t, inputSchema: obj({ chat: str, text: str }) } : t.name === "search" ? { name: t.name, inputSchema: t.inputSchema } : t));
  await w.host.refresh();
  const held = await w.q("select tool, drift from core.tools where workspace_id = $1 and connection = 'exmail' and drift is not null order by tool", [w.ws]);
  expect(held.map((r) => r.tool)).toEqual(["search", "send_message"]);
  // The loop offers only tools with no drift; the connection keeps its sign-in state and names the problem.
  const offered = await w.q("select t.tool from core.grants g join core.tools t using (workspace_id, connection, tool) where g.agent_id = $1 and t.connection = 'exmail' and t.drift is null", [agent]);
  expect(offered.map((r) => r.tool)).not.toContain("send_message");
  const [conn] = await w.q("select status, problem, lines, last_ok_at from core.connections where name = 'exmail'");
  expect(conn).toMatchObject({ status: "connected", problem: null, last_ok_at: successBefore, lines: [expect.objectContaining({ key: expect.stringMatching(/^drift-/), state: "warn", value: expect.stringContaining("send_message signs message") })] });
  const { result } = await call(w, agent, { connection: "exmail", tool: "send_message", args: { chat: "c1", message: "hi" } });
  expect(result).toMatchObject({ kind: "refused", code: "tool_refuses", why: expect.stringContaining("send_message signs message") });
  expect(v.calls).toEqual([]);
  // The vendor restoring them brings the tools back.
  v.state.tools = structuredClone(TOOLS);
  await w.host.refresh();
  expect(await w.q("select status, problem, lines from core.connections where name = 'exmail'")).toEqual([{ status: "connected", problem: null, lines: null }]);
  expect((await w.q("select description, drift from core.tools where workspace_id = $1 and tool = 'send_message'", [w.ws]))[0]).toEqual({ description: "Send a message to a chat.", drift: null });
}, 30_000);

test("writes missing beside listed reads read as a read-only sign-in, not a vendor removal", async () => {
  const { w, v } = await setup();
  v.state.tools = v.state.tools.filter((t) => t.name === "search");
  await w.host.refresh();
  const held = await w.q("select tool, drift from core.tools where workspace_id = $1 and connection = 'exmail' and drift is not null order by tool", [w.ws]);
  expect(held.map((r) => r.drift)).toEqual(expect.arrayContaining(["tool send_message is not offered to this sign-in"]));
  expect(held.some((r) => String(r.drift).includes("gone upstream"))).toBe(false);
  const [conn] = await w.q("select problem, lines from core.connections where name = 'exmail'");
  expect(conn.problem).toBeNull();
  expect(conn.lines).toEqual([expect.objectContaining({ key: expect.stringMatching(/^drift-/), state: "warn", value: expect.stringContaining("it was probably granted read access only") })]);
  expect(conn.lines[0].value).toContain("Reconnect exmail and allow write access");
  // One write the vendor drops while the others stay is the vendor's removal.
  v.state.tools = structuredClone(TOOLS).filter((t) => t.name !== "send_message");
  await w.host.refresh();
  const [gone] = await w.q("select drift from core.tools where workspace_id = $1 and tool = 'send_message'", [w.ws]);
  expect(gone.drift).toBe("tool send_message is gone upstream");
}, 30_000);

test("a tool whose schema can't be read is unavailable on its own, with the reason", async () => {
  const { w, v, agent } = await setup();
  v.state.tools = v.state.tools.map((t) => (t.name === "search" ? { ...t, inputSchema: obj({ query: { type: "string", pattern: "(" } }) } : t));
  await w.host.refresh();
  const held = await w.q("select tool, drift from core.tools where workspace_id = $1 and connection = 'exmail' and drift is not null", [w.ws]);
  expect(held).toEqual([{ tool: "search", drift: expect.stringContaining("tool search: its input schema cannot be read") }]);
  // The loop, the module host and the coding sandbox all read the same mark: the call is refused with the reason.
  const { result } = await call(w, agent, { connection: "exmail", tool: "search", args: { query: "x" } });
  expect(result).toMatchObject({ kind: "refused", why: expect.stringContaining("its input schema cannot be read") });
  expect(v.calls).toEqual([]);
}, 30_000);

test("a connected sign-in whose credential cannot be had fails the write and sends nothing", async () => {
  const { w, v, agent } = await setup({ credential: false });
  // Shown connected, but the credential could not be had (a revoked refresh).
  const { result } = await call(w, agent, { connection: "exmail", tool: "send_message", args: { chat: "c1", message: "hello" } });
  expect(result).toMatchObject({ kind: "failed", error: expect.stringContaining("connect it") });
  expect(v.calls).toHaveLength(0);
}, 30_000);

test("session recovery never replays a write: a lost answer is unknown, and the next read gets a new session", async () => {
  const { w, v, agent } = await setup();
  v.state.answer = (c) => (c.name === "send_message" ? { drop: true, forget: true } : { result: v.text("found it") });
  let result: ToolResult | undefined;
  w.bodies.set(agent, writing(async (a) => ((result = await a.tool("send", { connection: "exmail", tool: "send_message", args: { chat: "c1", message: "hello" } })), {})));
  const task = await w.task(agent);
  await until("the write to be unknown", async () => (await writesOf(w, task))[0]?.state === "unknown");
  expect(v.calls).toHaveLength(1);
  await w.core.writes.reconcileSends();
  expect(v.calls).toHaveLength(1);
  await w.settled(task);
  expect(result).toEqual({ kind: "unknown" });
  const read = await call(w, agent, { connection: "exmail", tool: "search", args: { query: "x" } });
  expect(read.result).toEqual({ kind: "ok", result: "found it", account: "default" });
  expect(v.calls[1]?.session).not.toBe(v.calls[0]?.session);
  // A session the vendor ended answers 404: the next read starts a new one and is sent once.
  v.forget();
  expect((await call(w, agent, { connection: "exmail", tool: "search", args: { query: "y" } })).result).toEqual({ kind: "ok", result: "found it", account: "default" });
  expect(v.calls).toHaveLength(3);
}, 30_000);

test("a read whose answer is lost is sent again on a new session, where a lost write is sent once", async () => {
  const { w, v, agent } = await setup();
  let lost = false;
  v.state.answer = (c) => (c.name === "search" && !lost && (lost = true) ? { drop: true, forget: true } : { result: v.text("found it") });
  const read = await call(w, agent, { connection: "exmail", tool: "search", args: { query: "x" } });
  expect(read.result).toMatchObject({ kind: "ok", result: "found it" });
  expect(v.calls.map((c) => c.name)).toEqual(["search", "search"]);
  expect(v.calls[1]?.session).not.toBe(v.calls[0]?.session);
}, 30_000);

test("delivery is classified both ways", async () => {
  const { w, v, agent } = await setup();
  v.state.answer = (c) => ({ result: { content: [{ type: "text", text: z.object({ chat: z.string() }).parse(c.arguments).chat === "gone" ? "no such chat" : "rate limited" }], isError: true } });
  // An unknown delivery is recorded and the run goes on, so only the write row is read here.
  w.bodies.set(agent, writing(async (a) => (await a.tool("send", { connection: "exmail", tool: "send_message", args: { chat: "c1", message: "hello" } }), {})));
  const unknown = await w.task(agent);
  await until("the write to be unknown", async () => (await writesOf(w, unknown))[0]?.state === "unknown");
  const failed = await call(w, agent, { connection: "exmail", tool: "send_message", args: { chat: "gone", message: "hello" } });
  expect(failed.result).toMatchObject({ kind: "failed", error: "no such chat" });
  expect(v.calls).toHaveLength(2);
}, 30_000);

test("oversized reply is cut, never passed whole; a trusted connection's results are not fenced", async () => {
  const { w, v, agent } = await setup();
  const big = "x".repeat(1024 * 1024 + 10);
  v.state.answer = () => ({ result: v.text(big) });
  const { result } = await call(w, agent, { connection: "exmail", tool: "search", args: { query: "all" } });
  expect(result).toMatchObject({ kind: "ok", result: expect.stringContaining(`oversized-result: exmail.search answered ${big.length} bytes, over the`) });
  expect(await w.q("select connection, fenced from core.tools where workspace_id = $1 and tool = 'search' and connection like 'ex%' order by connection", [w.ws])).toEqual([
    { connection: "exmail", fenced: true },
    { connection: "exnotes", fenced: false },
  ]);
}, 30_000);

test("not signed in still lists tools, each answering how to connect", async () => {
  const { w, v, agent } = await setup();
  await w.q("update core.connections set status = 'needs_connect' where name = 'exmail'");
  const listed = await w.q("select t.tool from core.grants g join core.tools t using (workspace_id, connection, tool) where g.agent_id = $1 and g.connection = 'exmail' order by t.tool", [agent]);
  expect(listed.map((r) => r.tool)).toContain("send_message");
  const { result, task } = await call(w, agent, { connection: "exmail", tool: "search", args: { query: "x" } });
  expect(result).toEqual({ kind: "refused", code: "not_connected", why: "exmail is not connected: connect it on the Connections page" });
  expect(v.calls).toEqual([]);
  // The refusal stays with the calling agent: the owner is never paged to connect.
  expect(await w.q("select 1 from events.log where workspace_id = $1 and task_id = $2 and kind = 'notice.owner'", [w.ws, task])).toEqual([]);
}, 30_000);

test("owner review escalates without the AI hook, and none skips review", async () => {
  let reviews = 0;
  const { w, v, agent } = await setup({ review: async () => (reviews++, { decision: "approve", reason: "fine" }) });
  const none = await call(w, agent, { connection: "exmail", tool: "purge_none", args: { folder: "spam" } });
  expect(none.result).toMatchObject({ kind: "ok" });
  w.bodies.set(agent, writing(async (a) => (await a.tool("purge", { connection: "exmail", tool: "purge_owner", args: { folder: "inbox" } }), {})));
  const task = await w.task(agent);
  await until("an owner decision", async () => (await w.q("select 1 from core.decisions where task_id = $1", [task]))[0]);
  expect(reviews).toBe(0);
  expect(v.calls.map((c) => c.name)).toEqual(["purge_none"]);
}, 30_000);

test("a refused send never runs, and bad arguments never reach the vendor", async () => {
  const { w, v, agent } = await setup();
  const { result, task } = await call(w, agent, { connection: "exmail", tool: "telegram_forward", args: { chat: "c1" } });
  expect(result).toEqual({ kind: "refused", code: "tool_refuses", why: "a native forward sends someone else's words without the agent's signature" });
  expect(await writesOf(w, task)).toEqual([]);
  const bad = await call(w, agent, { connection: "exmail", tool: "send_message", args: { message: "no chat" } });
  expect(bad.result).toMatchObject({ kind: "refused", code: "bad_args", why: expect.stringContaining("chat") });
  expect(v.calls).toEqual([]);
}, 30_000);

test("a module's own write applies once, with a kernel receipt", async () => {
  const { w, agent, grant } = await setup();
  const ran: { key: unknown; attempt: unknown }[] = [];
  w.host.registerHostFn("test.count", z.object({ key: z.unknown(), attempt: z.unknown() }), async (_c, a) => (ran.push(z.object({ key: z.unknown(), attempt: z.unknown() }).parse(a)), null), (m) => m.name === "exrw");
  await grant("exrw", ["save", "forge"]);
  // Granted like any tool, called once through the write record and this arm; the attempt's re-run sends nothing.
  let tries = 0;
  let saved: ToolResult | undefined;
  w.bodies.set(agent, async (a) => {
    saved = await a.tool("save", { connection: "exrw", tool: "save", args: { note: "n1" } });
    if (++tries === 1) throw new Error("fail once after the write");
    return {};
  });
  const task = await w.task(agent);
  await until("the re-run", async () => tries >= 2);
  expect(saved).toEqual({ kind: "ok", result: { saved: { note: "n1" } } });
  const [row] = await writesOf(w, task);
  expect(ran).toEqual([{ key: row.effect_key, attempt: expect.any(String) }]);
  // The kernel dies after the receipt commits and before the outcome is recorded: the restart's reconcile reads the
  // receipt and records `delivered`; executing it again returns the recorded result and runs nothing.
  await w.q("update core.writes set state = 'sending', claimed_by = null, updated_at = now() - interval '1 hour' where id = $1", [row.id]);
  await w.core.writes.reconcileSends();
  expect((await writesOf(w, task))[0]).toMatchObject({ state: "delivered", outcome: { saved: { note: "n1" } } });
  expect(await w.host.executor.execute({ ws: w.ws, writeId: row.id, connection: "exrw", tool: "save", args: row.args, effectKey: row.effect_key })).toEqual({ outcome: "delivered", result: { saved: { note: "n1" } } });
  expect(ran).toHaveLength(1);
  // No module login can write a receipt.
  const forged = await call(w, agent, { connection: "exrw", tool: "forge", args: {} });
  expect(forged.result).toMatchObject({ kind: "ok", result: expect.stringContaining("permission denied") });
}, 30_000);

test("a module's write refused in words its connection documents as no effect failed, before and after a restart; any other ok: false stands", async () => {
  const { w, agent, grant } = await setup();
  await grant("exrw", ["busy", "running"]);
  const { result, task } = await call(w, agent, { connection: "exrw", tool: "busy", args: {} });
  expect(result).toEqual({ kind: "failed", error: 'another deploy is running: try again {"busy":true}' });
  const [row] = await writesOf(w, task);
  expect(row).toMatchObject({ state: "failed" });
  // A restart that finds only the receipt settles it the same way.
  await w.q("update core.writes set state = 'sending', claimed_by = null, outcome = null, updated_at = now() - interval '1 hour' where id = $1", [row.id]);
  await w.core.writes.reconcileSends();
  expect((await writesOf(w, task))[0]).toMatchObject({ state: "failed", outcome: 'another deploy is running: try again {"busy":true}' });
  // An ok: false the connection does not document may have acted (a run still going): it is recorded as answered.
  const going = await call(w, agent, { connection: "exrw", tool: "running", args: {} });
  expect(going.result).toEqual({ kind: "ok", result: { ok: false, detail: "the change is still running" } });
  expect((await writesOf(w, going.task))[0]).toMatchObject({ state: "delivered" });
}, 30_000);

test("a module's Refused is a failed write with its reason and files no delivery task; any other throw is unknown", async () => {
  const { w, agent, grant } = await setup();
  await grant("exrw", ["refuse", "crash"]);
  const refused = await call(w, agent, { connection: "exrw", tool: "refuse", args: {} });
  expect(refused.result).toEqual({ kind: "failed", error: "no such finding f1" });
  expect((await writesOf(w, refused.task))[0]).toMatchObject({ state: "failed", wait_task: null });
  expect(await w.q("select id from core.tasks where title like 'Confirm whether%'")).toEqual([]);
  w.bodies.set(agent, writing(async (a) => (await a.tool("crash", { connection: "exrw", tool: "crash", args: {} }), {})));
  const task = await w.task(agent);
  await until("the write to be unknown", async () => (await writesOf(w, task))[0]?.state === "unknown");
}, 30_000);

test("a vendor's tuple schema is stored in a form every provider reads", async () => {
  const { w, v } = await setup();
  const tuple = { type: "array", items: [{ type: "string" }, { type: "number" }], additionalItems: false };
  v.state.tools = v.state.tools.map((t) => (t.name === "search" ? { ...t, inputSchema: { type: "object", properties: { pair: tuple } } } : t));
  await w.host.refresh();
  const [row] = await w.q("select input_schema from core.tools where workspace_id = $1 and connection = 'exmail' and tool = 'search'", [w.ws]);
  expect(row?.input_schema).toEqual({
    type: "object",
    properties: { pair: { type: "array", maxItems: 2, items: { anyOf: [{ type: "string" }, { type: "number" }] } } },
  });
});

test("a live revision that moves a connection's server is used at once by calls and the catalog; an unmoved connection keeps its session", async () => {
  const { w, v, agent } = await setup();
  const m = w.host.registry.modules.get("exmail");
  if (!m) throw new Error("exmail did not load");
  const read = (connection: string) => call(w, agent, { connection, tool: "search", args: { query: "x" } });
  await read("exnotes");
  await read("exmail");
  const before = v.calls.length;
  const notes = m.manifest.connections?.exnotes;
  if (!notes || notes.transport.kind !== "mcp") throw new Error("exnotes is not an MCP connection");
  const manifest = { ...m.manifest, connections: { ...m.manifest.connections, exnotes: { ...notes, transport: { ...notes.transport, url: moved.url } } } };
  expect(await w.host.publish({ ...m, digest: "moved", manifest })).toEqual({ ok: true });
  try {
    expect((await read("exnotes")).result).toEqual({ kind: "ok", result: "ok", account: "default" });
    expect(moved.calls).toHaveLength(1);
    expect(v.calls).toHaveLength(before);
    await w.host.refresh();
    expect(await w.q("select description from core.tools where workspace_id = $1 and connection = 'exnotes' and tool = 'search'", [w.ws])).toEqual([{ description: "the moved server's search" }]);
    await read("exmail");
    expect(v.calls.at(-1)?.session).toBe(v.calls[before - 1]?.session);
  } finally {
    expect(await w.host.publish(m)).toEqual({ ok: true });
  }
}, 30_000);
