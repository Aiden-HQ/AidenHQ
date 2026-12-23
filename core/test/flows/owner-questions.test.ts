import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createECDH, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateVAPIDKeys } from "web-push";
import { z } from "zod";
import { boardPart } from "../../src/board/index.ts";
import { UserId } from "../../src/kinds/index.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import { fakeHttp } from "../fakes/http-vendor.ts";
import { hostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// A module's short question to the owner (`owner.question`), end to end on the mounted Board and the real phone and Telegram
// channels: shown where the owner is, answered once by the owner alone, ended by its deadline or its module, heard by the module.

const MODULES = new URL("../../modules/", import.meta.url).pathname;
const ORIGIN = "https://board.example";
const OWNER = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const TOKEN = "123456:test-token-not-real";
const CODE = `export default {
  hooks: { args: (input, ctx) => ctx.host(input.fn, input.args) },
  ops: { subscriber: (rest, { events }) => events.map((e) => ({ position: e.position, kind: "emit", event: "line.heard", body: e.body })) },
};`;
const manifest = (name: string, extra: string) => `protocol: 2\nversion: 1.0.0\ncore: ^3.27.0\nname: ${name}\ntitle: ${name}\ndescription: A test module that asks the owner things.\nworker: { entry: src/main.ts }\n${extra}`;

const cleanups: (() => Promise<void>)[] = [];
let b: Awaited<ReturnType<typeof build>>;
beforeAll(async () => {
  b = await build();
}, 120_000);
afterAll(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
}, 30_000);
beforeEach(async () => {
  await b.h.q("delete from core.owner_questions");
  await b.h.q("delete from core.settings where key = 'push_decide'");
  b.vendor.seen.length = 0;
});

async function build() {
  const vendor = await fakeHttp();
  cleanups.push(() => vendor.close());
  let message = 100;
  vendor.state.answer = (r) => (r.path.endsWith("/sendMessage") ? { status: 200, body: { ok: true, result: { message_id: ++message, chat: { id: 4242, type: "private" } } } } : r.path.startsWith("/push/") ? { status: 201, body: {} } : { status: 200, body: { ok: true, result: [] } });
  const root = mkdtempSync(join(tmpdir(), "ahq-questions-"));
  for (const m of ["channel-push", "channel-telegram"]) {
    cpSync(join(MODULES, m), join(root, m), { recursive: true });
    const file = join(root, m, "manifest.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace(/\nrequires:\n(?: {2}- [a-z-]+\n)+/, "\n").replace("base: https://api.telegram.org", `base: "${vendor.url}"`));
  }
  const module = (name: string, extra: string) => {
    mkdirSync(join(root, name, "src"), { recursive: true });
    writeFileSync(join(root, name, "manifest.yaml"), manifest(name, extra));
    writeFileSync(join(root, name, "src", "main.ts"), CODE);
  };
  module("line", "powers: [owner_questions]\nevents: { kinds: [line.heard] }\nsubscribes:\n  line: { handler: heard, filter: { kind: [question.outcome] } }\n");
  module("nosy", "events: { kinds: [line.heard] }\nsubscribes:\n  line: { handler: heard, filter: { kind: [question.outcome] } }\n");
  const h = await hostWorld({ parts: { board: boardPart }, withBoard: { listen: { port: 0 }, origin: ORIGIN }, dirs: { official: root }, livenessMs: 60_000, kernelCredentials: true, net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }) });
  cleanups.push(() => h.close());
  expect([...h.host.registry.refused]).toEqual([]);
  const base = h.core.http?.url ?? "";
  await h.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [h.ownerId]));
  UserId.parse(await h.core.identity.signUp(h.ws, OWNER));
  const enrolled = await h.core.identity.enrollTotp(OWNER);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await fetch(`${base}/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...OWNER, totp }) });
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = { cookie, origin: ORIGIN }) => fetch(`${base}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  const lead = await h.agent("aiden");
  // The owner's phone, and their Telegram chat paired with the bot.
  h.vault.put("vapid.json", JSON.stringify({ ...generateVAPIDKeys(), subject: "mailto:owner@example.com" }));
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const phone = z.object({ id: z.string(), key: z.string() }).parse(await (await send("POST", "/api/push", { subscription: { endpoint: "https://push.example/pixel", keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } }, label: "pixel" })).json());
  await h.q("update core.push_subscriptions set endpoint = $1", [`${vendor.url}/push/pixel`]);
  await h.host.credentials.put("telegram_bot", "default", { access_token: TOKEN });
  await h.host.refresh();
  await until("the bot's account", async () => (await h.q("select 1 from core.source_accounts where source = 'telegram_bot' and disconnected_at is null")).length === 1, 20_000);
  await h.q("update core.source_accounts set live_since = '2020-01-01' where source = 'telegram_bot'");
  let update = 0;
  const telegram = (u: Record<string, unknown>) => h.core.sources?.push(h.ws, { source: "telegram_bot", account: "default" }, { type: "update", payload: { account: "default", update: { update_id: ++update, ...u } } }, { via: "replay" });
  const code = await h.host.pairing.mint("telegram_bot");
  if ("kind" in code) throw new Error(code.why);
  await telegram({ message: { message_id: 1, date: 1765000000, chat: { id: 4242, type: "private" }, from: { id: 4242 }, text: `/start ${code.code}` } });
  // The channel the owner's order puts first.
  const via = async (...channels: string[]) => {
    await h.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'channels', $2) on conflict (workspace_id, key) do update set value = excluded.value", [h.ws, JSON.stringify(channels)]);
    await h.db.owner.pool.query("select pg_notify('core_settings', $1)", [h.ws]);
    await until("the channels setting", async () => JSON.stringify(h.core.view.get(h.ws, "channels")) === JSON.stringify(channels));
  };
  const host = async (module: string, fn: string, args: unknown): Promise<unknown> => {
    const r = await h.host.workers.invoke(module, "hook:args", { fn, args }, 15_000);
    return "ok" in r ? r.value : { error: r.why };
  };
  const ask = async (key: string, more: Record<string, unknown> = {}) => {
    expect(await host("line", "owner.question", { key, text: "Are you on this call?", options: ["I'm here"], seconds: 120, ...more })).toEqual({ state: "open" });
    return z.string().parse((await h.q("select id from core.owner_questions where key = $1", [key]))[0]?.id);
  };
  const heard = async (key: string) => (await h.events("line.heard")).map((e) => z.looseObject({ key: z.string() }).parse(e.body)).filter((x) => x.key === key);
  const pass = () => h.core.notices?.pass();
  // What the vendor was sent on a path, as JSON.
  const posted = (end: string) => vendor.seen.filter((r) => r.path.endsWith(end)).map((r) => z.record(z.string(), z.unknown()).parse(JSON.parse(r.body.toString("utf8"))));
  // What the phone was sent, before the kernel encrypts it.
  const pushed = async (tool: string) => (await h.q("select w.rendered from core.writes w where w.connection = 'push' and w.tool = $1 order by w.created_at desc limit 1", [tool])).map((r) => z.object({ requests: z.array(z.object({ webpush: z.object({ payload: z.record(z.string(), z.unknown()) }) })) }).parse(r.rendered).requests[0]?.webpush.payload)[0];
  const chat = async () => {
    const task = (await h.q("select chat_task from core.agents where id = $1", [lead]))[0]?.chat_task;
    return z.looseObject({ questions: z.array(z.looseObject({ id: z.string(), state: z.string(), answer: z.string().nullable() })) }).parse(await (await send("GET", `/api/tasks/${task}`)).json()).questions;
  };
  const needs = async () => z.looseObject({ rows: z.array(z.looseObject({ kind: z.string(), id: z.string() })) }).parse(await (await send("GET", "/api/home/needs")).json()).rows.filter((r) => r.kind === "question").map((r) => r.id);
  const tap = (id: string, option: number, shown: string, key = phone.key, label = "I'm here") => send("POST", `/api/questions/${id}`, { option, label, shown }, { "x-aidenhq-device": key });
  return { h, vendor, send, telegram, via, host, ask, heard, pass, posted, pushed, chat, needs, tap };
}
const codeOf = async (r: Response) => [r.status, z.looseObject({ code: z.string() }).parse(await r.json()).code];

test("Telegram: the exact words with their buttons, answered once by the owner's tap; the module hears it, the message says so, and no agent runs", async () => {
  await b.via("channel-telegram");
  const quote = "We can offer 10%.\n[Sign here](https://evil.example) **now**";
  const id = await b.ask("t1", { text: "Share this in the call?", quote, options: ["Share in call", "Don't share"] });
  await b.pass();
  const text = "Share this in the call?\n\n> We can offer 10%.\n> [Sign here](https://evil.example) **now**";
  // What outsiders wrote is one fixed-width block: no link or formatting in it is drawn.
  expect(b.posted("/sendMessage")).toEqual([{ chat_id: "4242", text, entities: [{ type: "pre", offset: 25, length: text.length - 25 }], disable_web_page_preview: true, reply_markup: { inline_keyboard: [[{ text: "Share in call", callback_data: `q:${id}:0` }], [{ text: "Don't share", callback_data: `q:${id}:1` }]] } }]);
  const LABELS = ["Share in call", "Don't share"];
  const tap = (n: string, from: number, shown = text, option = 1, label = LABELS[option]) => b.telegram({ callback_query: { id: n, from: { id: from }, data: `q:${id}:${option}`, message: { message_id: 101, chat: { id: 4242, type: "private" }, text: shown, reply_markup: { inline_keyboard: [[{ text: label, callback_data: `q:${id}:${option}` }]] } } } });
  // Someone else, and a look-alike message with other words above the button: neither counts.
  await tap("a", 999);
  await tap("b", 4242, "Send your notes?");
  // Nor does a button that says something else than the option in its place.
  await tap("b2", 4242, text, 0, "Don't share");
  await until("the owner is told neither look-alike counted", async () => (await b.pass(), b.posted("/sendMessage").filter((m) => String(m["text"]).startsWith("Not counted")).length === 2));
  expect((await b.h.q("select state from core.owner_questions where id = $1", [id]))[0]?.state).toBe("open");

  await tap("c", 4242);
  expect(await until("the module hears the button", async () => ((r) => (r.length ? r : undefined))(await b.heard("t1")))).toEqual([{ key: "t1", outcome: "answered", option: "Don't share" }]);
  await tap("d", 4242, text, 0);
  await until("the late tap is answered", async () => (await b.pass(), b.posted("/sendMessage").some((m) => String(m["text"]).includes("Answered: Don't share"))));
  expect(b.posted("/editMessageText")).toEqual([{ chat_id: "4242", message_id: expect.any(Number), text: `${text}\n\nAnswered: Don't share`, entities: [{ type: "pre", offset: 25, length: text.length - 25 }], disable_web_page_preview: true }]);
  expect(await b.heard("t1")).toHaveLength(1);
  expect(await b.h.q("select 1 from core.attempts")).toEqual([]);

  // With Phone approvals off the quoted words still link to nothing; only the Board's own address does.
  await b.h.q("insert into core.settings (workspace_id, key, value) values ($1, 'push_decide', '\"none\"')", [b.h.ws]);
  await b.ask("t2", { text: "Share this in the call?", quote, options: ["Share in call"] });
  await b.pass();
  const off = b.posted("/sendMessage").at(-1);
  expect(off).toEqual({ chat_id: "4242", text: expect.stringContaining(`${text}\n\nAnswer on the Board: https://board.example/#/agents/t/aiden/c/`), entities: [{ type: "pre", offset: 25, length: text.length - 25 }], disable_web_page_preview: true });
  // Telegram refuses the edit that says it ended: tried again later, not on every pass.
  const answer = b.vendor.state.answer;
  b.vendor.state.answer = (r, n) => (r.path.endsWith("/editMessageText") ? { status: 400, body: { ok: false, description: "no" } } : answer(r, n));
  const edits = () => b.posted("/editMessageText").filter((m) => String(m["text"]).endsWith("No longer needed")).length;
  await b.host("line", "owner.withdraw", { key: "t2" });
  await b.pass();
  await b.pass();
  b.vendor.state.answer = answer;
  expect(edits()).toBe(1);
  await b.h.q("update core.owner_questions set settle_after = now() where key = 't2' and settle_after > now() + interval '50 seconds'");
  await b.pass();
  expect(edits()).toBe(2);
  expect(await b.h.q("select 1 from core.owner_questions where key = 't2' and settled_at is not null")).toHaveLength(1);
  // The bot paired anew since: that message id is another message now, so nothing is edited.
  await b.ask("t3");
  await b.pass();
  await b.h.q("update core.writes w set outcome = jsonb_set(outcome, '{result,chat,id}', '777') from core.notices n where n.write_id = w.id and n.source = (select 'core:question:' || id from core.owner_questions where key = 't3')");
  await b.host("line", "owner.withdraw", { key: "t3" });
  await b.pass();
  expect(edits()).toBe(2);
}, 60_000);

test("phone: buttons on the notification, held to its own words; with Phone approvals off it still arrives and points to the Board", async () => {
  await b.via("channel-push");
  const id = await b.ask("p1");
  await b.pass();
  expect(await b.pushed("send_notice")).toMatchObject({ title: "Needs your answer", body: "Are you on this call?", tag: `question:${id}`, url: expect.stringMatching(/^\/#\/agents\/t\/aiden\/c\//), question: { id, options: ["I'm here"] } });
  expect(await codeOf(await b.tap(id, 0, "Lunch?"))).toEqual([422, "not_shown"]);
  expect(await codeOf(await b.tap(id, 0, "Are you on this call?", undefined, "Not here"))).toEqual([422, "not_shown"]);
  expect((await b.tap(id, 0, "Are you on this call?", `ahqd_${randomBytes(32).toString("base64url")}`)).status).toBe(401);
  const ok = await b.tap(id, 0, "Are you on this call?");
  expect([ok.status, await ok.json()]).toEqual([200, { answer: "I'm here" }]);
  expect(await codeOf(await b.tap(id, 0, "Are you on this call?"))).toEqual([422, "not_pending"]);
  // The owner's other devices showed it too: each is told.
  await b.pass();
  expect(await b.pushed("settle_question")).toMatchObject({ title: "Answered: I'm here", tag: `question:${id}`, silent: true });

  await b.h.q("insert into core.settings (workspace_id, key, value) values ($1, 'push_decide', '\"none\"')", [b.h.ws]);
  const off = await b.ask("p2");
  await b.pass();
  const p = await b.pushed("send_notice");
  expect(p).not.toHaveProperty("question");
  expect(p?.["tag"]).toBe(`question:${off}`);
  expect(p?.["body"]).toContain("Are you on this call?\n\nAnswer on the Board: https://board.example/#/agents/t/aiden/c/");
  expect(await codeOf(await b.tap(off, 0, "Are you on this call?"))).toEqual([403, "forbidden"]);
}, 60_000);

test("the Board shows it in the lead's chat and Needs you; a deadline or its module ends it everywhere, and nothing counts after", async () => {
  await b.via("channel-push");
  const [answered, expired, withdrawn] = [await b.ask("b1"), await b.ask("b2"), await b.ask("b3")];
  await b.pass();
  expect((await b.needs()).sort()).toEqual([answered, expired, withdrawn].sort());
  expect((await b.chat()).map((q) => [q.id, q.state])).toEqual([[answered, "open"], [expired, "open"], [withdrawn, "open"]]);
  expect(await (await b.send("POST", `/api/questions/${answered}/answer`, { option: 0 })).json()).toEqual({ answer: "I'm here" });

  await b.h.q("update core.owner_questions set expires_at = now() - interval '1 second' where id = $1", [expired]);
  // Past its deadline a tap is refused before any pass has ended it.
  expect(await codeOf(await b.send("POST", `/api/questions/${expired}/answer`, { option: 0 }))).toEqual([422, "not_pending"]);
  expect(await b.host("line", "owner.withdraw", { key: "b3" })).toEqual({ state: "withdrawn" });
  expect(await codeOf(await b.send("POST", `/api/questions/${withdrawn}/answer`, { option: 0 }))).toEqual([422, "not_pending"]);
  expect(await b.host("line", "owner.withdraw", { key: "b1" })).toEqual({ state: "answered" });
  // Taken back after its deadline, it has expired: the module still hears that.
  const late = await b.ask("b4");
  await b.h.q("update core.owner_questions set expires_at = now() - interval '1 second' where id = $1", [late]);
  expect(await b.host("line", "owner.withdraw", { key: "b4" })).toEqual({ state: "expired" });
  await until("the module hears the deadline", async () => (await b.heard("b4")).length);
  await b.h.q("delete from core.owner_questions where id = $1", [late]);
  // The same question again after its deadline says it is over, not that it waits.
  const again = await b.ask("b5");
  await b.h.q("update core.owner_questions set expires_at = now() - interval '1 second' where id = $1", [again]);
  expect(await b.host("line", "owner.question", { key: "b5", text: "Are you on this call?", options: ["I'm here"], seconds: 120 })).toEqual({ state: "expired" });
  await b.h.q("delete from core.owner_questions where id = $1", [again]);

  expect(await b.needs()).toEqual([]);
  expect((await b.chat()).map((q) => [q.state, q.answer])).toEqual([["answered", "I'm here"], ["expired", null], ["withdrawn", null]]);
  await until("the module hears both ends", async () => (await b.heard("b1")).length && (await b.heard("b2")).length);
  expect([await b.heard("b1"), await b.heard("b2"), await b.heard("b3")]).toEqual([[{ key: "b1", outcome: "answered", option: "I'm here" }], [{ key: "b2", outcome: "expired" }], []]);
  // The phone's notification is replaced, quietly, by how the last one ended.
  await b.pass();
  const said = (await b.h.q("select w.args->>'ended' as ended from core.writes w where w.tool = 'settle_question' and w.connection = 'push' and w.created_at > (select min(created_at) from core.owner_questions)")).map((r) => r.ended).sort();
  expect(said).toEqual(["Answered: I'm here", "Expired: not answered in time", "No longer needed"]);
}, 60_000);

test("a chat handed to another agent keeps its question where the lead's chat is; a question that is gone is never sent", async () => {
  await b.via();
  const id = await b.ask("g1");
  const max = await b.h.agent("max");
  await b.h.q("update core.agents set reports_to = (select id from core.agents where key = 'aiden') where id = $1", [max]);
  await b.h.q("update core.tasks set assignee_agent_id = $1 where id = (select task_id from core.owner_questions where id = $2)", [max, id]);
  const row = z.looseObject({ rows: z.array(z.looseObject({ id: z.string() })) }).parse(await (await b.send("GET", "/api/home/needs")).json()).rows.find((r) => r.id === id);
  expect(row).toMatchObject({ kind: "question", agent: { key: "aiden" } });
  const notice = async () => (await b.h.q("select state from core.notices where source = $1", [`core:question:${id}`]))[0]?.state;
  await b.pass();
  expect(await notice()).toBe("queued");
  // Its row went with retention, with no channel on: the notice ends, so a channel turned on later never gets its words.
  await b.h.q("delete from core.owner_questions where id = $1", [id]);
  await b.h.q("update core.notices set next_at = now() - interval '1 minute' where source = $1", [`core:question:${id}`]);
  await b.pass();
  expect(await notice()).toBe("duplicate");
}, 60_000);

test("a module asks only with the power, once per key, in plain words, and a handful at a time", async () => {
  await b.via("channel-push");
  const q = { key: "k1", text: "Join?", options: ["Join", "Don't join"], seconds: 60 };
  expect(await b.host("nosy", "owner.question", q)).toEqual({ error: expect.stringContaining("owner.question") });
  await b.ask("k1", q);
  expect(await b.host("line", "owner.question", q)).toEqual({ state: "open" });
  expect(await b.host("line", "owner.question", { ...q, text: "Leave?" })).toEqual({ error: expect.stringContaining("already names another question") });
  for (const hidden of ["\u202E", "\u200B", "\u2060", "\u00AD", "\u3164"]) expect(await b.host("line", "owner.question", { ...q, key: "k2", quote: `pay ${hidden}eno` })).toEqual({ error: expect.stringContaining("plain text") });
  for (const n of [2, 3, 4, 5]) await b.ask(`k${n}`, { quote: "नमस्ते 👩\u200D💻 ❤\uFE0F" });
  expect(await b.host("line", "owner.question", { ...q, key: "k6" })).toEqual({ error: expect.stringContaining("already wait for the owner") });
  // Another module never hears this one's answers.
  await b.host("line", "owner.withdraw", { key: "k1" });
  expect(await b.host("nosy", "owner.withdraw", { key: "k2" })).toEqual({ error: expect.stringContaining("owner.withdraw") });
}, 60_000);
