// The Slack module's owner input on the real kernel: `slack.action` and `slack.command` events in the log, the consumer
// handing them to the module's subscriber, its `reply` effects applied with the checkpoint, and the kernel's
// `reply.outcome` shown on the pressed message through its response_url (a fake hooks.slack.com).
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { append } from "../../../src/events/index.ts";
import { netPolicy } from "../../../src/modhost/index.ts";
import type { TaskId } from "../../../src/kinds/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";

const here = new URL("..", import.meta.url).pathname;
const OWNER = "UOWNER";
const CHANNEL = "D0OWNER1";

let hooks: Server;
let port = 0;
const posted: { path: string; body: Record<string, unknown> }[] = [];
beforeAll(async () => {
  hooks = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      posted.push({ path: req.url ?? "", body: z.record(z.string(), z.unknown()).parse(JSON.parse(raw)) });
      res.end("ok");
    });
  });
  await new Promise<void>((ok) => hooks.listen(0, "127.0.0.1", ok));
  const a = hooks.address();
  port = typeof a === "object" && a ? a.port : 0;
});
afterAll(() => hooks.close());

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
  posted.length = 0;
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-slack-"));
  cpSync(here, join(dir, "slack"), { recursive: true, filter: (p) => !p.includes("/test") });
  // A board stand-in with only the point the Slack manifest contributes to.
  mkdirSync(join(dir, "board", "schemas"), { recursive: true });
  writeFileSync(join(dir, "board", "schemas", "reach.json"), JSON.stringify({ type: "object" }));
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nname: board\ntitle: board\ndescription: A stand-in for the board module.\npoints:\n  reach: { schema: schemas/reach.json }\n");
  return dir;
}

async function slackWorld(): Promise<HostWorld> {
  const w = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000, net: netPolicy({ allow: [`127.0.0.1:${port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true }) });
  if (w.host.registry.refused.size || !w.host.registry.modules.has("slack")) throw new Error(`slack did not load: ${JSON.stringify([...w.host.registry.refused])}`);
  return w;
}

const url = (id: string) => `http://hooks.slack.com:${port}/actions/${id}`;
let n = 0;
function press(x: HostWorld, o: { label: string; task: string; wait?: string; ts?: string; user?: string; trigger?: string }) {
  const user = o.user ?? OWNER;
  const trigger = o.trigger ?? `t${++n}`;
  const value = JSON.stringify({ l: o.label, t: o.task, ...(o.wait ? { w: o.wait } : {}) });
  return x.tx((w) =>
    append(w.tx, w.ws, {
      source: "slack",
      sourceId: `action:${trigger}`,
      kind: "slack.action",
      actor: { kind: "connector", connection: "slack", externalId: user, attestedOwner: user === OWNER },
      body: { resource: CHANNEL, author: user, data: { action: "owner_tap:0", value, channel: CHANNEL, message_ts: o.ts ?? "1765000000.000100", response_url: url(trigger), message_text: "Ship it?" } },
    }),
  );
}
function slash(x: HostWorld, text: string, o: { user?: string; channel?: string } = {}) {
  const user = o.user ?? OWNER;
  const trigger = `c${++n}`;
  return x.tx((w) =>
    append(w.tx, w.ws, {
      source: "slack",
      sourceId: `command:${trigger}`,
      kind: "slack.command",
      actor: { kind: "connector", connection: "slack", externalId: user, attestedOwner: user === OWNER },
      body: { resource: o.channel ?? "C0BOUND01", author: user, text, data: { command: "/aiden", channel: o.channel ?? "C0BOUND01", response_url: url(trigger) } },
    }),
  );
}

// A task of the asker's whose run asked the owner and waits on `wait`.
async function asking(x: HostWorld, wait = "o:reply:q"): Promise<TaskId> {
  const agent = await x.agent("asker");
  const task = await x.task(agent, { title: "asks the owner" });
  await x.settled(task);
  await x.q("update core.tasks set status = 'waiting_owner', waiting_on = $2 where id = $1", [task, JSON.stringify({ kind: "reply", run: "r-ask", wait, requester: { kind: "owner" } })]);
  return task;
}
const said = (x: HostWorld, task: TaskId) => x.q("select body, authority from core.comments where task_id = $1 and kind = 'comment' order by at", [task]);
const outcomes = (x: HostWorld) => x.q("select body from events.log where kind = 'reply.outcome' order by position");
const settle = (x: HostWorld, what: string, check: () => Promise<boolean>) =>
  until(what, async () => {
    await x.core.pass();
    return check();
  });
const Settled = z.object({ blocks: z.array(z.object({ elements: z.array(z.object({ text: z.string() })).optional() })) });
// The line each edit put under the pressed message.
const lines = () => posted.map((p) => Settled.parse(p.body).blocks.at(-1)?.elements?.[0]?.text);

test("an answer tap resumes the bound wait with the label, and the message shows the choice", async () => {
  h = await slackWorld();
  const task = await asking(h);
  await press(h, { label: "Yes", task, wait: "o:reply:q" });
  await settle(h, "the choice is shown", async () => posted.length === 1);
  expect(await said(h, task)).toEqual([{ body: "Yes", authority: "owner" }]);
  expect((await h.q("select waiting_on from core.tasks where id = $1", [task]))[0]?.waiting_on).toBeNull();
  expect(lines()).toEqual(["✓ You chose: Yes"]);
  expect(posted[0]?.body.replace_original).toBe(true);
}, 60_000);

test("two different choices on one message keep the first", async () => {
  h = await slackWorld();
  const task = await asking(h);
  await press(h, { label: "Yes", task, wait: "o:reply:q" });
  await press(h, { label: "No", task, wait: "o:reply:q" });
  const x = h;
  await settle(x, "both presses are read", async () => (await outcomes(x)).length === 1 && posted.length === 1);
  await h.core.pass();
  expect(await said(h, task)).toEqual([{ body: "Yes", authority: "owner" }]);
  expect(lines()).toEqual(["✓ You chose: Yes"]);
}, 60_000);

test("a repeated tap applies once: the same delivery twice and a second physical press", async () => {
  h = await slackWorld();
  const agent = await h.agent("doer");
  const task = await h.task(agent, { title: "an actions card" });
  await h.settled(task);
  // A Slack retry of one press is one event; a second press on the same message is another, and applies nothing.
  await press(h, { label: "Approve plan", task, trigger: "same" });
  await press(h, { label: "Approve plan", task, trigger: "same" });
  await press(h, { label: "Approve plan", task });
  await settle(h, "the press is shown", async () => posted.length === 1);
  await h.core.pass();
  expect(await said(h, task)).toEqual([{ body: "Approve plan", authority: "owner" }]);
  expect((await outcomes(h)).length).toBe(1);
}, 60_000);

test("a stale question's tap resumes nothing and the message says it was already answered", async () => {
  h = await slackWorld();
  const task = await asking(h, "o:reply:new");
  await press(h, { label: "Yes", task, wait: "o:reply:old" });
  await settle(h, "the stale press is shown", async () => posted.length === 1);
  expect(await said(h, task)).toEqual([]);
  expect((await h.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("waiting_owner");
  expect(lines()).toEqual(["Already answered, or the question changed."]);
  // A second press on that message stays settled: nothing is applied or posted again.
  await press(h, { label: "No", task, wait: "o:reply:new" });
  await settle(h, "the second press is read", async () => (await h?.db.owner.pool.query("select 1 from mod_slack.taps"))?.rowCount === 1);
  await h.core.pass();
  expect(await said(h, task)).toEqual([]);
  expect(posted.length).toBe(1);
}, 60_000);

test("a tap from anyone but the attested owner does nothing", async () => {
  h = await slackWorld();
  const task = await asking(h);
  await press(h, { label: "Yes", task, wait: "o:reply:q", user: "USOMEONE" });
  const head = BigInt((await h.q("select position from events.heads"))[0]?.position);
  await settle(h, "the press is read", async () => BigInt((await h?.q("select position from core.subscriptions where module = 'slack'"))?.[0]?.position ?? 0) >= head);
  expect(await said(h, task)).toEqual([]);
  expect(await outcomes(h)).toEqual([]);
  expect(posted).toEqual([]);
}, 60_000);

test("/aiden binds channels for the owner only", async () => {
  h = await slackWorld();
  await slash(h, "assign-channel engineer");
  await settle(h, "the binding is answered", async () => posted.length === 1);
  expect(posted[0]?.body).toMatchObject({ response_type: "ephemeral", text: expect.stringContaining("is assigned to engineer") });
  await slash(h, "assign-channel stranger", { user: "USOMEONE" });
  await settle(h, "the stranger is refused", async () => posted.length === 2);
  expect(posted[1]?.body.text).toBe("Only the owner can use /aiden.");
  await slash(h, "channels");
  await settle(h, "the list is answered", async () => posted.length === 3);
  expect(posted[2]?.body.text).toBe("<#C0BOUND01> → engineer");
  await slash(h, "unassign-channel");
  await settle(h, "the unbinding is answered", async () => posted.length === 4);
  expect(await h.db.owner.pool.query("select * from mod_slack.bindings").then((r) => r.rows)).toEqual([]);
}, 60_000);
