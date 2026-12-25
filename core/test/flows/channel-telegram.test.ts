import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskId } from "../../src/kinds/index.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import { comment } from "../../src/work/index.ts";
import { recordNotice } from "../../src/events/index.ts";
import { UNPAIRED } from "../../modules/channel-telegram/src/notice.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { fakeHttp } from "../fakes/http-vendor.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// The real channel-telegram module against a fake Bot API: its `send_notice` (the notice queue's transport) goes to the
// owner's paired chat only, with the bot token the kernel fills into the path at send time. Synthetic data only.

const SRC = new URL("../../modules/channel-telegram/", import.meta.url).pathname;
const TOKEN = "123456:test-token-not-real";
let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeHttp>> | undefined;
afterEach(async () => {
  await h?.close();
  await vendor?.close();
  h = vendor = undefined;
}, 30_000);

// The kernel's accounts sync connects the account (live from now) when the sign-in's event reaches the router, on its own
// clock. The recorded updates are dated before that, so they would be history: the account's start moves back only once
// the sync has made the row, else its later connect restarts it.
async function liveSinceLongAgo(w: HostWorld) {
  await until("the accounts sync connected the bot", async () => (await w.q("select 1 from core.source_accounts where workspace_id = $1 and source = 'telegram_bot' and account = 'default' and disconnected_at is null", [w.ws])).length === 1, 20_000);
  await w.q("update core.source_accounts set live_since = '2020-01-01' where workspace_id = $1 and source = 'telegram_bot' and account = 'default'", [w.ws]);
}

test("a notice goes to the paired chat, as plain text with its questions numbered; with no chat paired nothing is sent", async () => {
  const v = (vendor = await fakeHttp());
  const root = mkdtempSync(join(tmpdir(), "ahq-tgbot-"));
  cpSync(SRC, join(root, "channel-telegram"), { recursive: true });
  const manifest = join(root, "channel-telegram", "manifest.yaml");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace("base: https://api.telegram.org", `base: "${v.url}"`));
  const w = (h = await hostWorld({ dirs: { official: root }, livenessMs: 30_000, net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true }) }));
  await w.host.credentials.put("telegram_bot", "default", { access_token: TOKEN });
  await w.host.refresh();
  const loaded = await w.q("select state, why from core.modules where name = 'channel-telegram'");
  expect(loaded[0]).toMatchObject({ state: "loaded" });
  const agent = await w.agent("notifier");
  await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'telegram_bot', 'send_notice')", [w.ws, agent]);
  const notice = async (args: unknown): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    w.bodies.set(agent, async (a) => ((result = await a.tool("send_notice", { connection: "telegram_bot", tool: "send_notice", args })), {}));
    await w.task(agent);
    return until("send_notice to answer", async () => result, 20_000);
  };

  const first = await notice({ kind: "info", text: "Build finished" });
  expect(first).not.toMatchObject({ kind: "ok" });
  expect(v.seen.filter((r) => r.path.endsWith("/sendMessage"))).toHaveLength(0);

  // The owner pairs: a Board-minted code sent as `/start <code>` from their private chat, through the bot's own updates.
  const code = await w.host.pairing.mint("telegram_bot");
  if ("kind" in code) throw new Error(`no code: ${code.why}`);
  await liveSinceLongAgo(w);
  const update = { update_id: 1, message: { message_id: 1, date: 1765000000, chat: { id: 4242, type: "private" }, from: { id: 4242 }, text: `/start ${code.code}` } };
  expect(await w.core.sources?.push(w.ws, { source: "telegram_bot", account: "default" }, { type: "update", payload: { account: "default", update } }, { via: "replay" })).toEqual({ committed: true });
  expect(await w.q("select identity from core.connection_owners where connection = 'telegram_bot'")).toEqual([{ identity: "4242" }]);
  v.state.answer = () => ({ status: 200, body: { ok: true, result: { message_id: 7 } } });
  expect(await notice({ kind: "alert", text: "The deploy is stuck", questions: ["Retry it?", "Roll back?"] })).toMatchObject({ kind: "ok" });
  // The bot's own update polling may reach the fake too: the notice is the sendMessage.
  const sent = v.seen.find((r) => r.path.endsWith("/sendMessage"));
  expect(sent?.method).toBe("POST");
  expect(sent?.path).toBe(`/bot${TOKEN}/sendMessage`);
  expect(JSON.parse(sent?.body.toString("utf8") ?? "null")).toEqual({ chat_id: "4242", text: "🚨 Needs you now\nThe deploy is stuck\n1. Retry it?\n2. Roll back?", disable_web_page_preview: true });
  expect(await notice({ kind: "done", text: "See [the run](https://ci.example.com/1)" })).toMatchObject({ kind: "ok" });
  const linked = v.seen.filter((r) => r.path.endsWith("/sendMessage")).at(-1);
  expect(JSON.parse(linked?.body.toString("utf8") ?? "null")).toEqual({ chat_id: "4242", text: "See the run", entities: [{ type: "text_link", offset: 4, length: 7, url: "https://ci.example.com/1" }], disable_web_page_preview: true });
  // Options about a task are one-tap answers on the notice (the numbered list still carries them as words).
  const task = "11111111-2222-4333-8444-555555555555";
  expect(await notice({ kind: "decision", text: "Retry the deploy?", task, questions: ["Retry (recommended)", "Roll back"] })).toMatchObject({ kind: "ok" });
  const withButtons = v.seen.filter((r) => r.path.endsWith("/sendMessage")).map((r) => JSON.parse(r.body.toString("utf8")) as { reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }).at(-1);
  expect(withButtons?.reply_markup?.inline_keyboard).toEqual([[{ text: "Retry (recommended)", callback_data: "o:0" }], [{ text: "Roll back", callback_data: "o:1" }]]);
}, 60_000);

test("the owner's Telegram message reaches the agent's chat, the answer goes back to that chat once, a long one cut with a pointer, and a Board chat stays on the Board", async () => {
  const v = (vendor = await fakeHttp());
  const root = mkdtempSync(join(tmpdir(), "ahq-tgbot-"));
  cpSync(SRC, join(root, "channel-telegram"), { recursive: true });
  const manifest = join(root, "channel-telegram", "manifest.yaml");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace("base: https://api.telegram.org", `base: "${v.url}"`));
  const w = (h = await hostWorld({ dirs: { official: root }, livenessMs: 30_000, net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true }) }));
  await w.host.credentials.put("telegram_bot", "default", { access_token: TOKEN });
  await w.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'telegram_bot'", [w.ws]);
  await w.host.refresh();
  await w.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'channels', $2) on conflict (workspace_id, key) do update set value = excluded.value", [w.ws, JSON.stringify(["channel-telegram"])]);
  await w.db.owner.pool.query("select pg_notify('core_settings', $1)", [w.ws]);
  const aiden = await w.agent("chief-of-staff");
  const answers = ["The build is green.", `${"x".repeat(5_000)}TAIL`, "Seen on the Board."];
  w.bodies.set(aiden, async () => ({ reply: answers.shift() ?? "" }));
  v.state.answer = () => ({ status: 200, body: { ok: true, result: { message_id: 9 } } });
  await liveSinceLongAgo(w);
  let id = 0;
  const say = (text: string) => w.core.sources?.push(w.ws, { source: "telegram_bot", account: "default" }, { type: "update", payload: { account: "default", update: { update_id: ++id, message: { message_id: id, date: 1765000000, chat: { id: 4242, type: "private" }, from: { id: 4242 }, text } } } }, { via: "replay" });
  const sent = () => v.seen.filter((r) => r.path.endsWith("/sendMessage")).map((r) => JSON.parse(r.body.toString("utf8")) as { chat_id: string; text: string; disable_web_page_preview?: boolean });
  const answered = (n: number) =>
    until(`${n} answer(s) on the chat`, async () => {
      await w.core.pass();
      return (await w.q("select 1 from core.comments c join core.agents a on a.chat_task = c.task_id where a.id = $1 and c.author->>'kind' = 'agent'", [aiden])).length === n;
    }, 20_000);
  const delivered = async () => {
    for (let i = 0; i < 3; i++) {
      await w.core.pass();
      await w.core.notices?.pass();
    }
  };
  const code = await w.host.pairing.mint("telegram_bot");
  if ("kind" in code) throw new Error(`no code: ${code.why}`);
  await say(`/start ${code.code}`);

  await say("Is the build green?");
  await answered(1);
  await until("the answer reaches Telegram", async () => (await delivered(), sent().some((m) => m.text === "The build is green.")), 20_000);
  expect(sent().filter((m) => m.text === "The build is green.")).toEqual([{ chat_id: "4242", text: "The build is green.", disable_web_page_preview: true }]);

  // An answer longer than a notice is cut, with a pointer to the rest.
  await say("Tell me everything.");
  await answered(2);
  await until("the long answer reaches Telegram", async () => (await delivered(), sent().length === 2));
  const long = sent()[1]?.text ?? "";
  expect([long.length <= 4_000, long.endsWith("… the rest is on the Board"), long.includes("TAIL")]).toEqual([true, true, false]);

  // The owner writes on the Board: that chat's answer stays on the Board.
  const chat = TaskId.parse((await w.q("select chat_task from core.agents where id = $1", [aiden]))[0]?.chat_task);
  await w.tx((x) => comment(x, chat, { body: "And now?", by: w.owner }));
  await answered(3);
  await delivered();
  // Each answer went out once, whatever the passes after it.
  expect(sent().length).toBe(2);
  expect((await w.q("select count(*)::int as n from core.notices where kind = 'reply'"))[0]?.n).toBe(2);

  // Asked on the Board, the agent asks back, and the owner answers on Telegram: the final answer goes to Telegram.
  w.bodies.set(aiden, async (a) => {
    const said = await a.ask("which", "Staging or production?");
    return { reply: said === "expired" || "kind" in said ? "No answer." : `Deploying to ${said.reply}.` };
  });
  await w.tx((x) => comment(x, chat, { body: "Deploy it.", by: w.owner }));
  await until("the agent asks", async () => (await w.core.pass(), (await w.q("select status from core.tasks where id = $1", [chat]))[0]?.status === "waiting_owner"), 20_000);
  await say("production");
  await until("the answer after the ask reaches Telegram", async () => (await delivered(), sent().some((m) => m.text === "Deploying to production.")), 20_000);
  expect(sent().length).toBe(3);
  // Each Telegram-asked run showed "typing…" in the owner's chat as it started; the Board-asked ones did not.
  const typing = v.seen.filter((r) => r.path.endsWith("/sendChatAction")).map((r) => JSON.parse(r.body.toString("utf8")) as unknown);
  expect(typing).toEqual([{ chat_id: "4242", action: "typing" }, { chat_id: "4242", action: "typing" }]);

  // The owner's /stop with nothing running is told so.
  await say("/stop");
  await until("the stop is acknowledged", async () => (await delivered(), sent().some((m) => m.text === "Nothing was running to stop.")), 20_000);
  // A stranger's private chat hears the private line once, and nothing of the owner's.
  const stranger = (text: string, date = Math.floor(Date.now() / 1000)) => w.core.sources?.push(w.ws, { source: "telegram_bot", account: "default" }, { type: "update", payload: { account: "default", update: { update_id: ++id, message: { message_id: id, date, chat: { id: 999, type: "private" }, from: { id: 999 }, text } } } }, { via: "replay" });
  await stranger("hello?");
  await stranger("hello again?");
  await until("the stranger is told", async () => (await delivered(), sent().some((m) => m.chat_id === "999")), 20_000);
  await delivered();
  expect(sent().filter((m) => m.chat_id === "999").map((m) => m.text)).toEqual([UNPAIRED]);
}, 90_000);

test("a reply to one of the bot's notices goes to that notice's task and answers its question; a reply to anything else is a plain message", async () => {
  const v = (vendor = await fakeHttp());
  const root = mkdtempSync(join(tmpdir(), "ahq-tgbot-"));
  cpSync(SRC, join(root, "channel-telegram"), { recursive: true });
  const manifest = join(root, "channel-telegram", "manifest.yaml");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace("base: https://api.telegram.org", `base: "${v.url}"`));
  const w = (h = await hostWorld({ dirs: { official: root }, livenessMs: 30_000, net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true }) }));
  await w.host.credentials.put("telegram_bot", "default", { access_token: TOKEN });
  await w.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'telegram_bot'", [w.ws]);
  await w.host.refresh();
  await w.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'channels', $2) on conflict (workspace_id, key) do update set value = excluded.value", [w.ws, JSON.stringify(["channel-telegram"])]);
  await w.db.owner.pool.query("select pg_notify('core_settings', $1)", [w.ws]);
  await w.agent("chief-of-staff");
  let mid = 100;
  v.state.answer = (r) => (r.path.endsWith("/sendMessage") ? { status: 200, body: { ok: true, result: { message_id: ++mid, chat: { id: 4242, type: "private" } } } } : { status: 200, body: { ok: true, result: [] } });
  await liveSinceLongAgo(w);
  let id = 0;
  const say = (text: string, replyTo?: { message_id: number; is_bot: boolean }) =>
    w.core.sources?.push(w.ws, { source: "telegram_bot", account: "default" }, { type: "update", payload: { account: "default", update: { update_id: ++id, message: { message_id: id, date: 1765000000, chat: { id: 4242, type: "private" }, from: { id: 4242 }, text, ...(replyTo ? { reply_to_message: { message_id: replyTo.message_id, from: { id: replyTo.is_bot ? 777 : 4242, is_bot: replyTo.is_bot }, chat: { id: 4242, type: "private" }, text: "anything" } } : {}) } } } }, { via: "replay" });
  const code = await w.host.pairing.mint("telegram_bot");
  if ("kind" in code) throw new Error(`no code: ${code.why}`);
  await say(`/start ${code.code}`);
  // A task that asks the owner a question, told on Telegram.
  const worker = await w.agent("worker");
  w.bodies.set(worker, async (a) => {
    const said = await a.ask("which", "Staging or production?");
    return { reply: said === "expired" || "kind" in said ? "none" : `Chose ${said.reply}` };
  });
  const task = await w.task(worker, { title: "Deploy" });
  await until("the task asks", async () => (await w.core.pass(), (await w.q("select status from core.tasks where id = $1", [task]))[0]?.status === "waiting_owner"), 20_000);
  // The owner asked the task directly, so no notice goes out by itself: record the one a delegated task's ask makes.
  const wait = String((await w.q("select waiting_on->>'wait' as wait from core.tasks where id = $1", [task]))[0]?.wait);
  await w.db.store.tx((tx) => recordNotice(tx, w.ws, { source: "core", key: `requester:${wait}`, actor: { kind: "system" }, task, notice: { kind: "decision", text: "Staging or production?" } }));
  await until("the question reaches Telegram", async () => (await w.core.notices?.pass(), (await w.q("select state from core.notices where source = $1", [`core:requester:${wait}`]))[0]?.state === "delivered"), 20_000);
  const asked = mid;
  // Replying to a message the bot never sent, or to the owner's own message: a plain message to Aiden.
  await say("not this", { message_id: 5, is_bot: true });
  await say("nor this", { message_id: asked, is_bot: false });
  // Replying to the question answers it on its task.
  await say("production", { message_id: asked, is_bot: true });
  await until("the task finishes with the answer", async () => (await w.core.pass(), (await w.q("select body from core.comments where task_id = $1 and body = 'Chose production'", [task])).length === 1), 20_000);
  const aiden = (await w.q("select chat_task from core.agents where key = 'chief-of-staff'"))[0]?.chat_task;
  expect((await w.q("select body from core.comments where task_id = $1 and authority = 'owner' order by at", [aiden])).map((r) => r.body)).toEqual(["not this", "nor this"]);
}, 90_000);
