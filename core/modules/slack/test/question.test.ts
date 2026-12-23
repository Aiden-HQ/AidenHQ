// A module's question (`owner.question`) on the real kernel and the Slack channel, against a fake Slack API: asked with its
// buttons in the owner's DM, answered once by the owner's press there, and settled on the same message. Presses are
// `slack.action` events as the source logs them, carrying the message as Slack was sent it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { boardPart } from "../../../src/board/index.ts";
import { append } from "../../../src/events/index.ts";
import { netPolicy } from "../../../src/modhost/index.ts";
import { fakeHttp } from "../../../test/fakes/http-vendor.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";

const OWNER = "UOWNER";
const DM = "D0OWNER1";
const CODE = `export default {
  hooks: { args: (input, ctx) => ctx.host(input.fn, input.args) },
  ops: { subscriber: (rest, { events }) => events.map((e) => ({ position: e.position, kind: "emit", event: "line.heard", body: e.body })) },
};`;

const here = new URL("..", import.meta.url).pathname;
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-slack-question-"));
  cpSync(here, join(dir, "slack"), { recursive: true, filter: (p) => !p.includes("/test") });
  const file = join(dir, "slack", "manifest.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace(/\nrequires:\n(?: {2}- [a-z-]+\n)+/, "\n"));
  mkdirSync(join(dir, "board", "schemas"), { recursive: true });
  writeFileSync(join(dir, "board", "schemas", "reach.json"), JSON.stringify({ type: "object" }));
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: board\ntitle: board\ndescription: A stand-in for the board module.\npoints:\n  reach: { schema: schemas/reach.json }\n");
  mkdirSync(join(dir, "line", "src"), { recursive: true });
  writeFileSync(join(dir, "line", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.27.0\nname: line\ntitle: line\ndescription: A test module that asks the owner things.\nworker: { entry: src/main.ts }\npowers: [owner_questions]\nevents: { kinds: [line.heard] }\nsubscribes:\n  line: { handler: heard, filter: { kind: [question.outcome] } }\n");
  writeFileSync(join(dir, "line", "src", "main.ts"), CODE);
  return dir;
}

const Block = z.looseObject({ type: z.string(), elements: z.array(z.unknown()).optional() });
const Posted = z.looseObject({ channel: z.string(), ts: z.string().optional(), text: z.string(), blocks: z.array(Block) });
type Posted = z.infer<typeof Posted>;
const sent: { method: string; body: Posted }[] = [];
let h: HostWorld;
let vendor: Awaited<ReturnType<typeof fakeHttp>>;
let ts = 0;
beforeAll(async () => {
  vendor = await fakeHttp();
  vendor.state.answer = () => ({ status: 200, body: { ok: true, channel: DM, ts: `1765000000.${String(++ts).padStart(6, "0")}` } });
  h = await hostWorld({
    dirs: { official: root() },
    livenessMs: 60_000,
    parts: { board: boardPart },
    withBoard: { listen: { port: 0 }, origin: "https://board.example" },
    // slack.com is forwarded to the fake vendor, which records every message.
    net: {
      ...netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }),
      request: async (url: URL, r: { method: string; headers: Record<string, string>; body?: Buffer }) => {
        if (url.hostname !== "slack.com") throw new Error(`no fake for ${url.hostname}`);
        const method = url.pathname.slice("/api/".length);
        if (method.startsWith("chat.")) sent.push({ method, body: Posted.parse(JSON.parse(r.body?.toString() || "{}")) });
        const res = await fetch(`${vendor.url}${url.pathname}${url.search}`, { method: r.method, headers: r.headers, ...(r.body ? { body: new Uint8Array(r.body) } : {}) });
        return { status: res.status, headers: {}, body: Buffer.from(await res.text()) };
      },
    },
    credentials: { "slack_bot/default": { authorization: "Bearer xoxb-test" } },
  });
  expect([...h.host.registry.refused]).toEqual([]);
  await h.agent("aiden");
  await h.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack_bot'", [h.ws]);
  await h.db.owner.pool.query("insert into core.connection_owners (workspace_id, connection, identity) values ($1, 'slack', $2)", [h.ws, OWNER]);
  await until("the Slack module's schema is applied", async () => (await h.q("select 1 from pg_tables where schemaname = 'mod_slack' and tablename = 'owner_dm'")).length === 1);
  await h.db.owner.pool.query("insert into mod_slack.owner_dm (owner, channel) values ($1, $2)", [OWNER, DM]);
}, 120_000);
afterAll(async () => {
  await h?.close();
  await vendor?.close();
}, 30_000);

const host = async (fn: string, args: unknown): Promise<unknown> => {
  const r = await h.host.workers.invoke("line", "hook:args", { fn, args }, 15_000);
  return "ok" in r ? r.value : { error: r.why };
};
// Asks, and returns the question's id with the message Slack was sent for it.
async function ask(key: string, more: Record<string, unknown>): Promise<{ id: string; message: Posted; ts: string }> {
  const before = sent.length;
  expect(await host("owner.question", { key, text: "Are you on this call?", options: ["I'm here"], seconds: 120, ...more })).toEqual({ state: "open" });
  await until("the question is posted", async () => (await h.core.notices?.pass(), sent.length > before));
  const message = sent[before]?.body;
  if (!message) throw new Error("nothing was posted");
  return { id: z.string().parse((await h.q("select id from core.owner_questions where key = $1", [key]))[0]?.id), message, ts: `1765000000.${String(ts).padStart(6, "0")}` };
}
let n = 0;
async function press(q: { id: string; ts: string }, message: { blocks: unknown[] }, o: { user?: string; channel?: string; option?: number } = {}) {
  const user = o.user ?? OWNER;
  const channel = o.channel ?? DM;
  const trigger = `t${++n}`;
  await h.tx((w) =>
    append(w.tx, w.ws, {
      source: "slack",
      sourceId: `action:${trigger}`,
      kind: "slack.action",
      actor: { kind: "connector", connection: "slack", externalId: user, attestedOwner: user === OWNER },
      body: { resource: channel, author: user, data: { action: `owner_question:${o.option ?? 0}`, value: q.id, channel, message_ts: q.ts, trigger, message: { text: "", blocks: message.blocks } } },
    }),
  );
}
const state = async (id: string) => (await h.q("select state, answer from core.owner_questions where id = $1", [id]))[0];
const settlePass = async () => {
  await h.core.pass();
  await h.core.notices?.pass();
};

test("asked with its buttons; only the owner's press in their own DM answers, once, and the message loses its buttons", async () => {
  const quote = "We can offer 10% & <!channel>.\n<https://evil.example|Sign here> **now**";
  const q = await ask("t1", { text: "Share this in the call? https://meet.example.com/abc_(defg).", quote, options: ["Share in call", "Don't share"] });
  const words = {
    type: "rich_text",
    elements: [
      { type: "rich_text_section", elements: [{ type: "text", text: "Share this in the call? " }, { type: "link", url: "https://meet.example.com/abc_(defg)" }, { type: "text", text: "." }] },
      // What outsiders wrote is literal text: no link, mention or formatting comes of it.
      { type: "rich_text_quote", elements: [{ type: "text", text: quote }] },
    ],
  };
  const button = (i: number, text: string) => ({ type: "button", action_id: `owner_question:${i}`, text: { type: "plain_text", text, emoji: false }, value: q.id });
  expect(q.message).toMatchObject({ channel: DM, blocks: [words, { type: "actions", elements: [button(0, "Share in call"), button(1, "Don't share")] }] });
  expect(q.message.blocks).toHaveLength(2);
  // Slack links addresses in the fallback words, so what is quoted is not in them.
  expect(q.message.text).toBe("Share this in the call? https://meet.example.com/abc_(defg).");

  // Someone else, another conversation and a message with other words above the button: none counts.
  await press(q, q.message, { user: "UOTHER", option: 1 });
  await press(q, q.message, { channel: "C0TEAM123", option: 1 });
  await press(q, { blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "Send your notes?" }] }] }, q.message.blocks[1]] }, { option: 1 });
  await until("the owner is told the look-alike didn't count", async () => (await settlePass(), sent.some((s) => s.body.text.startsWith("Not counted"))));
  expect(await state(q.id)).toMatchObject({ state: "open" });

  const before = sent.length;
  await press(q, q.message, { option: 1 });
  await until("the message says how it ended", async () => (await settlePass(), sent.slice(before).some((s) => s.method === "chat.update")));
  expect(await state(q.id)).toEqual({ state: "answered", answer: "Don't share" });
  expect(await until("the module hears the button", async () => ((r) => (r.length ? r : undefined))(await h.events("line.heard")))).toMatchObject([{ body: { key: "t1", outcome: "answered", option: "Don't share" } }]);
  const edit = sent.slice(before).find((s) => s.method === "chat.update")?.body;
  expect(edit).toMatchObject({ channel: DM, ts: q.ts });
  expect(edit?.blocks).toEqual([words, { type: "context", elements: [{ type: "plain_text", text: "Answered: Don't share", emoji: false }] }]);

  await press(q, q.message);
  await until("the late press is answered", async () => (await settlePass(), sent.some((s) => s.body.text.includes("Answered: Don't share") && s.body.text.startsWith("Not counted"))));
  expect(await h.q("select 1 from core.attempts")).toEqual([]);
}, 60_000);

test("with Phone approvals off there are no buttons, only where to answer; taken back, the message says so", async () => {
  await h.q("insert into core.settings (workspace_id, key, value) values ($1, 'push_decide', '\"none\"')", [h.ws]);
  const q = await ask("t2", { quote: "Can you join?" });
  expect(q.message.blocks.map((b) => b.type)).toEqual(["rich_text", "rich_text"]);
  expect(q.message.blocks[1]).toMatchObject({ elements: [{ elements: [{ type: "text", text: "Answer on the Board: " }, { type: "link", url: expect.stringMatching(/^https:\/\/board\.example\/#\/agents\/t\/aiden\/c\//) }] }] });
  expect(q.message.text).toStartWith("Are you on this call?\n\nAnswer on the Board: https://board.example/");
  expect(q.message.text).not.toContain("Can you join?");
  const before = sent.length;
  // Slack rate-limits the edit: it did not run, so it is tried again rather than left showing as open.
  const answer = vendor.state.answer;
  vendor.state.answer = () => ({ status: 429, body: "" });
  await host("owner.withdraw", { key: "t2" });
  await until("the edit is turned away", async () => (await settlePass(), sent.length > before));
  vendor.state.answer = answer;
  await h.q("update core.owner_questions set settle_after = now() where key = 't2'");
  await until("the message says it ended", async () => (await settlePass(), sent.length > before + 1));
  expect(sent.at(-1)).toMatchObject({ method: "chat.update", body: { ts: q.ts, blocks: [{ type: "rich_text" }, { type: "context", elements: [{ text: "No longer needed" }] }] } });
}, 60_000);
