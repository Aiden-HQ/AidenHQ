// The Slack module's owner input on the real kernel: `slack.action` events in the log, the consumer
// handing them to the module's subscriber, its `reply` effects applied with the checkpoint, and the kernel's
// `reply.outcome` shown on the pressed message through its response_url (a fake hooks.slack.com).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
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
// One world for the file: each test has its own agent and task, and reads the effects and outcomes after the position it began at.
let h: HostWorld;
let from = 0n;
// A test's own message: a press settles the message it is on, so tests never share one.
let message = "";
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
  h = await slackWorld();
}, 120_000);
afterAll(async () => {
  await h?.close();
  hooks.close();
}, 30_000);
beforeEach(async () => {
  posted.length = 0;
  message = `1765000000.${String(++n).padStart(6, "0")}`;
  from = BigInt((await h.q("select coalesce(max(position), 0) as p from events.log"))[0]?.p);
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-slack-"));
  cpSync(here, join(dir, "slack"), { recursive: true, filter: (p) => !p.includes("/test") });
  // A board stand-in with only the point the Slack manifest contributes to.
  mkdirSync(join(dir, "board", "schemas"), { recursive: true });
  writeFileSync(join(dir, "board", "schemas", "reach.json"), JSON.stringify({ type: "object" }));
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: board\ntitle: board\ndescription: A stand-in for the board module.\npoints:\n  reach: { schema: schemas/reach.json }\n");
  return dir;
}

async function slackWorld(): Promise<HostWorld> {
  const w = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000, net: netPolicy({ allow: [`127.0.0.1:${port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true }) });
  if (w.host.registry.refused.size || !w.host.registry.modules.has("slack")) throw new Error(`slack did not load: ${JSON.stringify([...w.host.registry.refused])}`);
  return w;
}

const url = (id: string) => `http://hooks.slack.com:${port}/actions/${id}`;
let n = 0;
// A press as the Slack source logs it: the event, and its response_url kept in the module's own table.
async function press(x: HostWorld, o: { label: string; task: string; wait?: string; ts?: string; user?: string; trigger?: string; value?: string }) {
  const user = o.user ?? OWNER;
  const trigger = o.trigger ?? `t${++n}`;
  const value = o.value ?? JSON.stringify({ l: o.label, t: o.task, ...(o.wait ? { w: o.wait } : {}) });
  await x.db.owner.pool.query("insert into mod_slack.responses (trigger, url) values ($1, $2) on conflict do nothing", [trigger, url(trigger)]);
  return x.tx((w) =>
    append(w.tx, w.ws, {
      source: "slack",
      sourceId: `action:${trigger}`,
      kind: "slack.action",
      actor: { kind: "connector", connection: "slack", externalId: user, attestedOwner: user === OWNER },
      body: { resource: CHANNEL, author: user, data: { action: "owner_tap:0", value, channel: CHANNEL, message_ts: o.ts ?? message, trigger, message: { text: "Ship it?", blocks: [{ type: "header", text: { type: "plain_text", text: "Deploy" } }, { type: "section", text: { type: "mrkdwn", text: "Ship it?" } }, { type: "actions", elements: [] }] } } },
    }),
  );
}

// A task of the asker's whose run asked the owner and waits on `wait`.
async function asking(x: HostWorld, wait = "o:reply:q"): Promise<TaskId> {
  const agent = await x.agent(`asker-${++n}`);
  const task = await x.task(agent, { title: "asks the owner" });
  await x.settled(task);
  await x.q("update core.tasks set status = 'waiting_owner', waiting_on = $2 where id = $1", [task, JSON.stringify({ kind: "reply", run: "r-ask", wait, requester: { kind: "owner" } })]);
  return task;
}
const said = (x: HostWorld, task: TaskId) => x.q("select body, authority from core.comments where task_id = $1 and kind = 'comment' order by at", [task]);
const outcomes = (x: HostWorld) => x.q("select body from events.log where kind = 'reply.outcome' and position > $1 order by position", [from]);
const settle = (x: HostWorld, what: string, check: () => Promise<boolean>) =>
  until(what, async () => {
    await x.core.pass();
    return check();
  });
const Settled = z.object({ blocks: z.array(z.object({ elements: z.array(z.object({ text: z.string() })).optional() })) });
// The line each edit put under the pressed message.
const lines = () => posted.map((p) => Settled.parse(p.body).blocks.at(-1)?.elements?.[0]?.text);

test("an answer tap resumes the bound wait with the label, and the message shows the choice", async () => {
  const task = await asking(h);
  await press(h, { label: "Yes", task, wait: "o:reply:q" });
  await settle(h, "the choice is shown", async () => posted.length === 1);
  expect(await said(h, task)).toEqual([{ body: "Yes", authority: "owner" }]);
  expect((await h.q("select waiting_on from core.tasks where id = $1", [task]))[0]?.waiting_on).toBeNull();
  expect(lines()).toEqual(["✓ You chose: Yes"]);
  expect(posted[0]?.body.replace_original).toBe(true);
  // Everything but the buttons stays.
  expect(z.array(z.object({ type: z.string() })).parse(posted[0]?.body.blocks).map((b) => b.type)).toEqual(["header", "section", "context"]);
}, 60_000);

test("two different choices on one message keep the first", async () => {
  const task = await asking(h);
  await press(h, { label: "Yes", task, wait: "o:reply:q" });
  await press(h, { label: "No", task, wait: "o:reply:q" });
  const x = h;
  await settle(x, "both presses are read", async () => (await outcomes(x)).length === 1 && posted.length === 1);
  await h.core.pass();
  expect(await said(h, task)).toEqual([{ body: "Yes", authority: "owner" }]);
  expect(lines()).toEqual(["✓ You chose: Yes"]);
}, 60_000);

test("a repeated tap applies once: the same delivery twice, a second press and a replay", async () => {
  const x = h;
  const agent = await x.agent(`doer-${++n}`);
  const task = await x.task(agent, { title: "an actions card" });
  await x.settled(task);
  // A Slack retry of one press is one event.
  const first = await press(x, { label: "Approve plan", task, trigger: "same" });
  await press(x, { label: "Approve plan", task, trigger: "same" });
  await settle(x, "the press is shown", async () => posted.length === 1);
  // A second press on the settled message applies nothing; it only redraws the result through its own response_url.
  await press(x, { label: "Approve plan", task });
  await settle(x, "the second press redraws", async () => posted.length === 2);
  expect(posted[1]?.path).not.toBe(posted[0]?.path);
  expect(lines()).toEqual(["✓ You chose: Approve plan", "✓ You chose: Approve plan"]);
  // The owner replaying the winning press (fresh effect keys) applies nothing either.
  const sub = String((await x.q("select id from core.subscriptions where module = 'slack'"))[0]?.id);
  if (!("position" in first)) throw new Error("the press was not logged");
  expect(await x.core.subscriptions.replay(x.ws, sub, first.position, x.owner)).toBeUndefined();
  await x.core.pass();
  expect(await said(x, task)).toEqual([{ body: "Approve plan", authority: "owner" }]);
  expect((await outcomes(x)).length).toBe(1);
}, 60_000);

test("a stale question's tap resumes nothing and the message says it was already answered", async () => {
  const x = h;
  const task = await asking(x, "o:reply:new");
  await press(x, { label: "Yes", task, wait: "o:reply:old" });
  await settle(x, "the stale press is shown", async () => posted.length === 1);
  expect(await said(x, task)).toEqual([]);
  expect((await x.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("waiting_owner");
  expect(lines()).toEqual(["Already answered, or the question changed."]);
  // A second press on that message, even one naming the current wait, stays settled: it only redraws.
  await press(x, { label: "No", task, wait: "o:reply:new" });
  await settle(x, "the second press redraws", async () => posted.length === 2);
  expect(await said(x, task)).toEqual([]);
  expect(lines()).toEqual(["Already answered, or the question changed.", "Already answered, or the question changed."]);
}, 60_000);

test("a button this core did not render claims nothing", async () => {
  const x = h;
  const task = await asking(x);
  // A task that is not an id, then an empty wait: neither claims the message, so the real button still answers.
  await press(x, { label: "Yes", task, value: JSON.stringify({ l: "Yes", t: "42" }) });
  await press(x, { label: "Yes", task, value: JSON.stringify({ l: "Yes", t: task, w: "" }) });
  await press(x, { label: "No", task, wait: "o:reply:q" });
  await settle(x, "the real press is shown", async () => posted.length === 1);
  expect(await said(x, task)).toEqual([{ body: "No", authority: "owner" }]);
}, 60_000);

test("a tap from anyone but the attested owner does nothing", async () => {
  const task = await asking(h);
  await press(h, { label: "Yes", task, wait: "o:reply:q", user: "USOMEONE" });
  const head = BigInt((await h.q("select position from events.heads"))[0]?.position);
  await settle(h, "the press is read", async () => BigInt((await h.q("select position from core.subscriptions where module = 'slack'"))?.[0]?.position ?? 0) >= head);
  expect(await said(h, task)).toEqual([]);
  expect(await outcomes(h)).toEqual([]);
  expect(posted).toEqual([]);
}, 60_000);
