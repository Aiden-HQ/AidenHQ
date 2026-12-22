import { expect, test } from "bun:test";
import { join } from "node:path";
import { decl as slack } from "../../modules/slack/src/source.ts";
import { decl as telegram } from "../../modules/telegram/src/source.ts";
import { decl as whatsapp } from "../../modules/whatsapp/src/source.ts";
import { appsPart } from "../../src/apps/index.ts";
import { appsImages, appsOfficial, appsPort, gateFor } from "../apps-world.ts";
import { memVault } from "../fixtures/source-world.ts";
import { fixtures, hostWorld } from "../modhost-world.ts";
import { sharedWorld } from "../shared-world.ts";

// `apps.waiting_replies` over the real chat sources' tables and views, read as an agent reads it.

const noCalls = { scopes: async () => [], start: async () => ({}), fetch: async () => ({}), summonCheck: async () => "ok", webhook: async () => ({}), listen: async () => ({}) };
const HOUR = 3_600_000;
// One instant for every fixture time, so a thread's replies name the root's exact id.
const NOW = Date.now();
const ago = (hours: number) => new Date(NOW - hours * HOUR);
const ts = (hours: number) => (ago(hours).getTime() / 1000).toFixed(6);

type Waiting = { source: string; name: string; kind: string; messages: number; since: string; excerpt: string[]; link?: string };
type Answer = { held_only_from?: Record<string, string>; waiting: Waiting[]; checked: string[]; note?: string };

async function makeWorld() {
  const { port } = appsPort();
  const w = await hostWorld({
    dirs: { official: appsOfficial(join(fixtures, "apps-run/official")), local: join(fixtures, "apps-data/local") },
    parts: { apps: appsPart },
    apps: { port, door: gateFor(port, () => w.vault.vault), images: appsImages(async () => ({ image: `example.test/x@sha256:${"a".repeat(64)}`, sha: "a".repeat(40) })), toolsUrl: "http://gate:3130/apps/v1" },
    sources: { loaded: [slack, telegram, whatsapp].map((decl) => ({ module: "tracker", connection: "apps", decl })), calls: noCalls, vault: memVault() },
  });
  const insert = (table: string, row: Record<string, unknown>) => {
    const cols = ["workspace_id", ...Object.keys(row)];
    return w.db.owner.pool.query(`insert into ${table} (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, [w.ws, ...Object.values(row)]);
  };
  const ask = async (args: Record<string, unknown> = {}) => {
    const r = await w.host.readAs({ module: "tracker", agent: "reader-bot" }, { connection: "apps", tool: "waiting_replies", args }, "external");
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    return r.result as Answer;
  };
  return { ...w, insert, ask };
}
const world = sharedWorld(() => makeWorld(), async () => undefined);
type World = Awaited<ReturnType<typeof makeWorld>>;

// Slack: the owner is U0 in team T1.
async function slackWorkspace(w: World) {
  await w.insert("src_slack.owner", { team_id: "T1", user_id: "U0" });
  for (const [user_id, display_name, is_bot] of [["U0", "Owner", false], ["U1", "Dana", false], ["U2", "Lee", false], ["UB", "Build bot", true]] as const) await w.insert("src_slack.users", { team_id: "T1", user_id, display_name, is_bot });
  for (const [channel_id, name, channel_type] of [["D1", "U1", "im"], ["D2", "U2", "im"], ["C1", "launch", "channel"], ["C2", "random", "channel"]] as const) await w.insert("src_slack.channel", { team_id: "T1", channel_id, name, channel_type });
}
const slackMessage = (w: World, channel: string, hours: number, user: string, text: string, o: { thread?: string; bot?: boolean; subtype?: string } = {}) => {
  const id = ts(hours);
  return w.insert("src_slack.message", {
    team_id: "T1", channel_id: channel, ts: id, channel_type: channel.startsWith("D") ? "im" : "channel", user_id: user, text, thread_ts: o.thread ?? null, bot_id: o.bot ? "B1" : null,
    subtype: o.subtype ?? null, source_ts: ago(hours), deleted: false, permalink: `https://acme.slack.com/archives/${channel}/p${id.replace(".", "")}`,
  });
};
const telegramChat = (w: World, chat_id: string, type: string, title: string, o: { muted?: boolean } = {}) => w.insert("src_telegram.chat", { chat_id, type, title, muted: o.muted ?? false, archived: false });
const telegramMessage = (w: World, chat_id: string, message_id: string, hours: number, text: string, o: { outgoing?: boolean; mentions?: boolean; topic?: string } = {}) =>
  w.insert("src_telegram.message", { chat_id, message_id, sender_id: o.outgoing ? "1" : "20", outgoing: o.outgoing ?? false, sent_at: ago(hours), text, mentions_me: o.mentions ?? false, replies_to_me: false, topic_id: o.topic ?? null, deleted: false });

test("an owner with no source connected is told nothing was checked", async () => {
  const w = await world();
  expect(await w.ask()).toMatchObject({ waiting: [], checked: [], note: expect.stringContaining("never report that nothing is waiting") });
}, 120_000);

test("across two sources, only what is unanswered and addressed to the owner is returned, direct messages and mentions first", async () => {
  const w = await world();
  await slackWorkspace(w);
  // Answered in a DM; unanswered in another, two messages; one too old.
  await slackMessage(w, "D1", 30, "U1", "can you review the plan?");
  await slackMessage(w, "D1", 29, "U0", "done");
  await slackMessage(w, "D2", 20 * 24, "U2", "ancient question");
  await slackMessage(w, "D2", 10, "U2", "are you free Friday?");
  await slackMessage(w, "D2", 9, "U2", "or Monday");
  // A group: a mention (with chatter and a bot around it), a thread the owner wrote in, one they did not, and a mention they answered in its thread.
  await slackMessage(w, "C1", 50, "U1", "unrelated chatter");
  await slackMessage(w, "C1", 5, "U1", "<@U0> ship it today?");
  await slackMessage(w, "C1", 4, "UB", "<@U0> build failed", { bot: true, subtype: "bot_message" });
  await slackMessage(w, "C1", 3, "U2", "joined", { subtype: "channel_join" });
  const mine = ts(24 * 40);
  await slackMessage(w, "C2", 24 * 40, "U1", "old root");
  await slackMessage(w, "C2", 24 * 39, "U0", "I'll look", { thread: mine });
  await slackMessage(w, "C2", 2, "U1", "any news?", { thread: mine });
  const theirs = ts(30);
  await slackMessage(w, "C2", 30, "U1", "their root");
  await slackMessage(w, "C2", 1, "U2", "not for the owner", { thread: theirs });
  const answered = ts(28);
  await slackMessage(w, "C2", 28, "U1", "<@U0> ok?");
  await slackMessage(w, "C2", 27, "U0", "yes", { thread: answered });
  // A colleague's DM with the instance's bot, which the owner is not in and the bot has not answered.
  await w.insert("src_slack.channel", { team_id: "T1", channel_id: "D9", name: "U1", channel_type: "im" });
  await slackMessage(w, "D9", 6, "U1", "hey bot, status?");
  await w.insert("src_slack.bot_dm", { team_id: "T1", channel_id: "D9" });
  // Telegram: an unanswered DM, one answered by the owner's reaction, a muted group's mention and a group mention.
  await telegramChat(w, "7", "dm", "Sam");
  await telegramMessage(w, "7", "1048576", 8, "lunch?");
  await telegramChat(w, "8", "dm", "Kim");
  await telegramMessage(w, "8", "2097152", 7, "sent the file");
  await w.insert("src_telegram.reaction", { chat_id: "8", message_id: "2097152", reactions: JSON.stringify([{ reaction: "👍", count: 1, mine: true }]) });
  await telegramChat(w, "-10099", "group", "Muted crew", { muted: true });
  await telegramMessage(w, "-10099", "3145728", 6, "@owner hello", { mentions: true });
  await telegramChat(w, "-10042", "group", "Founders");
  await telegramMessage(w, "-10042", "5242880", 12, "@owner your call", { mentions: true });
  await telegramMessage(w, "-10042", "6291456", 11, "background noise");
  // A forum: what the owner writes in one topic answers nothing in another.
  await telegramChat(w, "-10077", "group", "Forum");
  await telegramMessage(w, "-10077", "7340032", 14, "@owner budget?", { mentions: true, topic: "1" });
  await telegramMessage(w, "-10077", "8388608", 13, "on the other topic", { outgoing: true, topic: "2" });
  // Unaddressed, in the topic the owner wrote in: theirs to see.
  await telegramMessage(w, "-10077", "9437184", 12.5, "any update?", { topic: "2" });

  const got = await w.ask();
  expect(got.checked).toEqual(["slack", "telegram"]);
  // Telegram's oldest message is hours old: the period asked is not all held. Slack's reaches back past it.
  expect(got.held_only_from).toEqual({ telegram: ago(14).toISOString() });
  expect(got.waiting.map((x) => [x.source, x.name, x.kind, x.messages])).toEqual([
    ["slack", "#launch", "mention", 1],
    ["telegram", "Sam", "direct", 1],
    ["slack", "Lee", "direct", 2],
    ["telegram", "Founders", "mention", 1],
    ["telegram", "Forum", "mention", 1],
    ["slack", "#random", "thread", 1],
    ["telegram", "Forum", "thread", 1],
  ]);
  const lee = got.waiting[2]!;
  expect(lee.excerpt).toEqual(["Lee: are you free Friday?", "Lee: or Monday"]);
  expect(lee.link).toStartWith("https://acme.slack.com/archives/D2/p");
  expect(got.waiting[5]!.link).toContain(`?thread_ts=${mine}&cid=C2`);
  expect(got.waiting[3]!.link).toBe("https://t.me/c/42/5");
  // A shorter window and a smaller limit.
  expect((await w.ask({ days: 1, limit: 1 })).waiting).toHaveLength(1);
}, 120_000);

test("a WhatsApp reaction by the owner answers a message", async () => {
  const w = await world();
  const chat = "15550001@s.whatsapp.net";
  await w.insert("src_whatsapp.chat", { chat_jid: chat, type: "dm", name: "Ari", muted: false, archived: false });
  const send = (id: string, hours: number) => w.insert("src_whatsapp.message", { chat_jid: chat, message_id: id, sender_jid: chat, outgoing: false, sent_at: ago(hours), text: `hello ${id}`, mentions_me: false, replies_to_me: false, deleted: false });
  await send("a", 3);
  expect((await w.ask()).waiting).toMatchObject([{ source: "whatsapp", name: "Ari", link: "https://wa.me/15550001" }]);
  // WhatsApp says which reaction is the owner's, wherever they reacted from.
  await w.insert("src_whatsapp.reaction", { chat_jid: chat, message_id: "a", reactor: "999@s.whatsapp.net", emoji: "👍", from_me: true });
  expect((await w.ask()).waiting).toEqual([]);
  // In a group, someone else's reaction answers nothing.
  const group = "crew@g.us";
  await w.insert("src_whatsapp.chat", { chat_jid: group, type: "group", name: "Crew", muted: false, archived: false });
  await w.insert("src_whatsapp.message", { chat_jid: group, message_id: "g", sender_jid: chat, outgoing: false, sent_at: ago(2), text: "@owner ok?", mentions_me: true, replies_to_me: false, deleted: false });
  await w.insert("src_whatsapp.reaction", { chat_jid: group, message_id: "g", reactor: chat, emoji: "👍", from_me: false });
  expect((await w.ask()).waiting).toMatchObject([{ name: "Crew", kind: "mention" }]);
  await w.insert("src_whatsapp.reaction", { chat_jid: group, message_id: "g", reactor: "999@s.whatsapp.net", emoji: "👍", from_me: true });
  expect((await w.ask()).waiting).toEqual([]);
}, 120_000);
