import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../../src/modhost/index.ts";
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

test("a notice goes to the paired chat, as plain text with its questions numbered; with no chat paired nothing is sent", async () => {
  const v = (vendor = await fakeHttp());
  const root = mkdtempSync(join(tmpdir(), "ahq-tgbot-"));
  cpSync(SRC, join(root, "channel-telegram"), { recursive: true });
  const manifest = join(root, "channel-telegram", "manifest.yaml");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace("base: https://api.telegram.org", `base: "${v.url}"`));
  const w = (h = await hostWorld({ dirs: { official: root }, livenessMs: 10_000, net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true }) }));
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
  await w.q("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'telegram_bot', 'default', '2020-01-01') on conflict (workspace_id, source, account) do update set live_since = excluded.live_since", [w.ws]);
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
}, 60_000);

test("the owner's Telegram message reaches the agent's chat, and the agent's answer comes back to the paired chat", async () => {
  const v = (vendor = await fakeHttp());
  const root = mkdtempSync(join(tmpdir(), "ahq-tgbot-"));
  cpSync(SRC, join(root, "channel-telegram"), { recursive: true });
  const manifest = join(root, "channel-telegram", "manifest.yaml");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace("base: https://api.telegram.org", `base: "${v.url}"`));
  const w = (h = await hostWorld({ dirs: { official: root }, livenessMs: 10_000, net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true }) }));
  await w.host.credentials.put("telegram_bot", "default", { access_token: TOKEN });
  await w.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'telegram_bot'", [w.ws]);
  await w.host.refresh();
  await w.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'channels', $2) on conflict (workspace_id, key) do update set value = excluded.value", [w.ws, JSON.stringify(["channel-telegram"])]);
  await w.db.owner.pool.query("select pg_notify('core_settings', $1)", [w.ws]);
  const aiden = await w.agent("chief-of-staff");
  w.bodies.set(aiden, async () => ({ reply: "The build is green." }));
  v.state.answer = () => ({ status: 200, body: { ok: true, result: { message_id: 9 } } });
  await w.q("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'telegram_bot', 'default', '2020-01-01') on conflict (workspace_id, source, account) do update set live_since = excluded.live_since", [w.ws]);
  let id = 0;
  const say = (text: string) => w.core.sources?.push(w.ws, { source: "telegram_bot", account: "default" }, { type: "update", payload: { account: "default", update: { update_id: ++id, message: { message_id: id, date: 1765000000, chat: { id: 4242, type: "private" }, from: { id: 4242 }, text } } } }, { via: "replay" });
  const code = await w.host.pairing.mint("telegram_bot");
  if ("kind" in code) throw new Error(`no code: ${code.why}`);
  await say(`/start ${code.code}`);
  await say("Is the build green?");
  const sent = () => v.seen.filter((r) => r.path.endsWith("/sendMessage")).map((r) => JSON.parse(r.body.toString("utf8")) as { chat_id: string; text: string });
  await until("the answer reaches Telegram", async () => {
    await w.core.pass();
    await w.core.notices?.pass();
    return sent().some((m) => m.text.includes("The build is green."));
  }, 30_000);
  expect(sent().find((m) => m.text.includes("The build is green."))).toMatchObject({ chat_id: "4242" });
}, 60_000);
