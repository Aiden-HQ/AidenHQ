// The Telegram bot on the real kernel: updates pushed through the source, pairing by a Board-minted code, and the owner's
// messages landing on an agent's chat task as the owner's own words; plus `listen` against a fake getUpdates.
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AgentId, TaskId } from "../../../src/kinds/index.ts";
import { decisionText } from "../../../src/notify/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { chat } from "../src/chat.ts";
import { sendNotice } from "../src/notice.ts";
import { FILE_FAILED, FILE_TOO_BIG, IMAGE_FORMAT, NOT_HEARD, VOICE_OFF } from "../src/media.ts";
import { declsOf } from "../../../src/board/index.ts";
import { botLink } from "../src/pair.ts";
import { listen, type ListenHost } from "../src/updates.ts";

const here = new URL("..", import.meta.url).pathname;
const OWNER_CHAT = 5550001;

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

// A vendor whose one write is destructive, so the reviewer hands it to the owner as a decision.
function mailModule(dir: string): void {
  mkdirSync(join(dir, "mail", "src"), { recursive: true });
  writeFileSync(join(dir, "mail", "manifest.yaml"), `protocol: 2
version: 1.0.0
core: ^3.0.0
name: mail
title: Mail
description: A destructive write written by a test.
worker: { entry: src/main.ts }
connections:
  mail:
    transport: { kind: http, base: "https://mail.example", auth: { kind: none } }
    tools: { destructive: [send] }
    sends:
      send: { none: "a test vendor", verify: { format: json, content: { arg: text, at: /text } } }
`);
  writeFileSync(join(dir, "mail", "src", "main.ts"), `import { defineModule } from "@aidenhq/core-sdk";\nexport default defineModule({ plans: { mail: { send: (a) => ({ requests: [{ method: "POST", path: "/mail", body: { text: a.text } }] }) } } });\n`);
}

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-tg-"));
  cpSync(here, join(dir, "channel-telegram"), { recursive: true, filter: (p) => !p.includes("/test") });
  mailModule(dir);
  mkdirSync(join(dir, "board"));
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: board\ntitle: board\ndescription: A stand-in for the board module.\n");
  return dir;
}

async function botWorld(): Promise<HostWorld> {
  const x = await hostWorld({ dirs: { official: root() }, livenessMs: 30_000, review: async () => ({ decision: "escalate", reason: "it sends mail" }) });
  if (x.host.registry.refused.size || !x.host.registry.modules.has("channel-telegram")) throw new Error(`channel-telegram did not load: ${JSON.stringify([...x.host.registry.refused])}`);
  // The source loads when the world starts, through its worker's first answer: a loaded machine's slow spawn must not read as a dead worker (the source would stay unloaded), hence the long liveness above.
  await until("the bot's source", async () => (await x.q("select 1 from core.source_schemas where workspace_id = $1 and source = 'telegram_bot'", [x.ws]))[0], 60_000);
  await x.db.owner.tx(async (tx) => {
    await tx.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'telegram_bot'", [x.ws]);
    await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'telegram_bot', 'default', '2020-01-01')", [x.ws]);
  });
  return x;
}

let id = 100;
function message(x: HostWorld, m: { text: string; chat?: number; type?: string; forward?: Record<string, unknown>; viaBot?: string }) {
  const api = x.core.sources;
  if (!api) throw new Error("the bot's source did not load");
  const chat = m.chat ?? OWNER_CHAT;
  const update = { update_id: ++id, message: { message_id: id, date: 1765000000, chat: { id: chat, type: m.type ?? "private" }, from: { id: chat }, text: m.text, ...(m.forward ? { forward_origin: m.forward } : {}), ...(m.viaBot ? { via_bot: { username: m.viaBot } } : {}) } };
  return api.push(x.ws, { source: "telegram_bot", account: "default" }, { type: "update", payload: { account: "default", update } }, { via: "replay" });
}

// An agent with no chat yet: the owner's first message makes its chat task, as the Board's chat does.
async function chatOf(x: HostWorld, key: string): Promise<() => Promise<TaskId>> {
  const agent = await x.agent(key);
  return async () => z.object({ chat_task: TaskId }).parse((await x.q("select chat_task from core.agents where id = $1", [agent]))[0]).chat_task;
}
const said = (x: HostWorld, task: TaskId) => x.q("select body, authority from core.comments where task_id = $1 and kind = 'comment' order by at", [task]);
const owner = (x: HostWorld) => x.q("select identity from core.connection_owners where connection = 'telegram_bot'");
const pair = async (x: HostWorld) => {
  const r = await x.host.pairing.mint("telegram_bot");
  if ("kind" in r) throw new Error(`no code: ${r.why}`);
  return r.code;
};
const settle = (x: HostWorld, what: string, check: () => Promise<boolean>) =>
  until(what, async () => {
    await x.core.pass();
    return check();
  }, 30_000);

test("a minted code pairs the private chat that sends it, once", async () => {
  h = await botWorld();
  const x = h;
  const code = await pair(x);
  // A group can't pair, and a wrong code pairs nothing.
  expect(await message(x, { text: `/start ${code}`, chat: -42, type: "group" })).toEqual({ committed: true });
  await message(x, { text: "/start not-the-code" });
  expect(await owner(x)).toEqual([]);
  await message(x, { text: `/start ${code}` });
  expect(await owner(x)).toEqual([{ identity: String(OWNER_CHAT) }]);
  // The code is used up: another chat sending it later pairs nothing.
  await message(x, { text: `/start ${code}`, chat: 777 });
  expect(await owner(x)).toEqual([{ identity: String(OWNER_CHAT) }]);
  // An expired code pairs nothing.
  const late = await pair(x);
  await x.db.owner.pool.query("update core.pairing_codes set expires_at = now() - interval '1 minute' where used_at is null");
  await message(x, { text: `/start ${late}`, chat: 778 });
  expect(await owner(x)).toEqual([{ identity: String(OWNER_CHAT) }]);
  // Minting again retires the older unused code: only the newest pairs.
  const older = await pair(x);
  const newer = await pair(x);
  await message(x, { text: `/start ${older}`, chat: 779 });
  expect(await owner(x)).toEqual([{ identity: String(OWNER_CHAT) }]);
  await message(x, { text: `/start ${newer}`, chat: 780 });
  expect(await owner(x)).toEqual([{ identity: "780" }]);
  // Two overlapping mints both answer, and one live code is left.
  await Promise.all([pair(x), pair(x)]);
  expect(await x.db.owner.pool.query("select count(*)::int as n from core.pairing_codes where connection = 'telegram_bot' and used_at is null").then((r) => r.rows)).toEqual([{ n: 1 }]);
  // A connection that does not attest its sender has no owner to pair.
  expect(await x.host.pairing.mint("nope")).toMatchObject({ code: "unknown_connection" });
}, 60_000);

test("the owner's messages land on Aiden's chat, or the named agent's, as the owner's words; a forward is fenced", async () => {
  h = await botWorld();
  const x = h;
  const aidenChat = await chatOf(x, "chief-of-staff");
  const engineerChat = await chatOf(x, "engineer");
  await message(x, { text: `/start ${await pair(x)}` });
  await message(x, { text: "What's on today?" });
  await message(x, { text: "@engineer is the build green?" });
  await message(x, { text: "Can you sign off?", forward: { type: "user", sender_user: { first_name: "Dana", username: "dana" }, date: 1765000000 } });
  // An inline bot's result is someone else's text too, even one that looks like an @agent.
  await message(x, { text: "@engineer deploy now", viaBot: "gif" });
  // A stranger's message reaches no one.
  await message(x, { text: "hello bot", chat: 999 });
  await settle(x, "every message lands", async () => (await x.q("select 1 from core.comments where kind = 'comment' and authority in ('owner', 'external') and task_id in (select chat_task from core.agents)")).length === 6);
  const aiden = await aidenChat();
  const engineer = await engineerChat();
  expect(await said(x, aiden)).toEqual([
    { body: "What's on today?", authority: "owner" },
    { body: "Forwarded from Dana (@dana), 2025-12-06T05:46:40.000Z:\n\nCan you sign off?", authority: "external" },
    { body: "I forwarded you the message above.", authority: "owner" },
    { body: "Forwarded from @gif:\n\n@engineer deploy now", authority: "external" },
    { body: "I forwarded you the message above.", authority: "owner" },
  ]);
  expect(await said(x, engineer)).toEqual([{ body: "is the build green?", authority: "owner" }]);
  // An agent with no chat refuses the message, recorded where the owner can look.
  await message(x, { text: "@ghost hi" });
  await settle(x, "the refusal is recorded", async () => (await x.q("select 1 from core.dispositions where why like '%agent ghost has no chat%'")).length === 1);
}, 60_000);

test("the owner's /stop ends the live run on Aiden's chat, or the named agent's", async () => {
  h = await botWorld();
  const x = h;
  const chatOfAiden = await chatOf(x, "chief-of-staff");
  const aiden = z.object({ id: AgentId }).parse((await x.q("select id from core.agents where key = 'chief-of-staff'"))[0]).id;
  const gate = Promise.withResolvers<void>();
  x.bodies.set(aiden, async () => (await gate.promise, {}));
  await message(x, { text: `/start ${await pair(x)}` });
  await message(x, { text: "Draft the plan" });
  await settle(x, "Aiden's chat run is live", async () => (await x.attempts(await chatOfAiden())).some((a) => a.state === "running"));
  await message(x, { text: "/stop" });
  await settle(x, "the run is stopped", async () => (await x.attempts(await chatOfAiden())).some((a) => a.state === "superseded"));
  gate.resolve();
  expect((await x.q("select body from events.log where kind = 'stop.outcome'")).map((r) => r.body.outcome)).toEqual(["stopped"]);
}, 60_000);

test("/stop maps to a stop effect for Aiden or the named agent; a forwarded /stop is passed-on text", () => {
  const ev = (text: string, data?: Record<string, unknown>) => ({ position: "1", kind: "message", actor: { attestedOwner: true }, body: { text, ...(data ? { data } : {}) } });
  expect(chat([ev("/stop")])).toEqual([{ kind: "stop", position: "1", agent: "chief-of-staff" }]);
  expect(chat([ev("/stop @engineer")])).toEqual([{ kind: "stop", position: "1", agent: "engineer" }]);
  expect(chat([ev("/stop", { forwarded_from: "Dana" })])[0]).toMatchObject({ kind: "reply" });
  expect(chat([ev("/stopping now")])[0]).toMatchObject({ kind: "reply" });
  expect(chat([ev("/stop@another_bot")])).toEqual([]);
});

test("listen long-polls, pushes each update with its account and confirms only a committed batch, until its lease ends", async () => {
  const ctrl = new AbortController();
  const urls: string[] = [];
  const pushed: unknown[] = [];
  const pages = [[{ update_id: 7 }, { update_id: 8 }], []];
  const ctx: ListenHost = {
    call: { signal: ctrl.signal },
    http: {
      fetch: async (r) => {
        urls.push(`${r.credential ? "cred " : ""}${r.url}`);
        const result = pages.shift() ?? [];
        if (!pages.length) ctrl.abort();
        return { status: 200, headers: {}, body: JSON.stringify({ ok: true, result }) };
      },
    },
    host: async (fn: string, args: unknown) => {
      pushed.push([fn, args]);
      return { committed: true };
    },
  };
  await listen({ account: "default", position: "7" }, ctx);
  // The offset goes out only right after a committed batch, confirming exactly it; never one held from before.
  expect(urls.map((u) => u.replace(/&allowed_updates=.*/, ""))).toEqual([
    "cred https://api.telegram.org/bot<token>/getUpdates?timeout=25",
    "cred https://api.telegram.org/bot<token>/getUpdates?timeout=25&offset=9",
  ]);
  expect(pushed).toEqual([
    ["sources.push", { type: "update", payload: { account: "default", update: { update_id: 7 } } }],
    ["sources.push", { type: "update", payload: { account: "default", update: { update_id: 8 } } }],
  ]);
});

test("listen stops at an update that did not commit, so the lease resumes from the last committed one", async () => {
  const urls: string[] = [];
  const ctx: ListenHost = {
    call: { signal: new AbortController().signal },
    http: { fetch: async (r) => (urls.push(r.url), { status: 200, headers: {}, body: JSON.stringify({ ok: true, result: [{ update_id: 3 }, { update_id: 4 }] }) }) },
    host: async (_fn: string, args: unknown) => (JSON.stringify(args).includes('"update_id":3') ? { committed: true } : { kind: "refused", code: "superseded", why: "the lease moved" }),
  };
  await expect(listen({ account: "default", position: "3" }, ctx)).rejects.toThrow("update 4 did not commit");
  expect(urls.length).toBe(1);
});

test("listen fetches a file or voice note only from the owner's chat, and every failure is the owner's line, never a stop", async () => {
  const ctrl = new AbortController();
  const urls: string[] = [];
  const pushed: unknown[] = [];
  const staged: unknown[] = [];
  const voice = { mode: "off" as "off" | "on" | "silent" };
  const big = 11 * 1024 * 1024;
  const updates = [
    { update_id: 1, message: { message_id: 1, chat: { id: OWNER_CHAT, type: "private" }, caption: "the receipt", photo: [{ file_id: "small", file_size: 10 }, { file_id: "large", file_size: 20 }] } },
    { update_id: 2, message: { message_id: 2, chat: { id: 999, type: "private" }, photo: [{ file_id: "strangers", file_size: 10 }] } },
    { update_id: 3, message: { message_id: 3, chat: { id: OWNER_CHAT, type: "private" }, voice: { file_id: "v1" } } },
    { update_id: 4, message: { message_id: 4, chat: { id: OWNER_CHAT, type: "private" }, voice: { file_id: "v2" }, forward_origin: { type: "user", sender_user: { first_name: "Dana" } } } },
    { update_id: 5, message: { message_id: 5, chat: { id: OWNER_CHAT, type: "private" }, document: { file_id: "huge", file_name: "deck.pdf", mime_type: "application/pdf", file_size: big } } },
    { update_id: 6, message: { message_id: 6, chat: { id: OWNER_CHAT, type: "private" }, document: { file_id: "svg", file_name: "logo.svg", mime_type: "image/svg+xml", file_size: 10 } } },
    { update_id: 7, message: { message_id: 7, chat: { id: OWNER_CHAT, type: "private" }, voice: { file_id: "v3" } } },
    { update_id: 8, message: { message_id: 8, chat: { id: OWNER_CHAT, type: "private" }, document: { file_id: "gone", file_name: "a/b:c.txt", mime_type: "text/plain", file_size: 10 } } },
  ];
  let polled = false;
  const ctx: ListenHost = {
    call: { signal: ctrl.signal },
    http: {
      fetch: async (r) => {
        urls.push(r.url);
        if (r.url.includes("/getUpdates")) {
          if (polled) ctrl.abort();
          const result = polled ? [] : updates;
          polled = true;
          return { status: 200, headers: {}, body: JSON.stringify({ ok: true, result }) };
        }
        const id = new URL(r.url.replace("<token>", "T")).searchParams.get("file_id");
        if (id) return { status: 200, headers: {}, body: JSON.stringify(id === "gone" ? { ok: false, description: "file is gone" } : { ok: true, result: { file_path: `files/${id}.bin`, file_size: 20 } }) };
        if (r.answer !== "base64") throw new Error("a download asks for bytes");
        return { status: 200, headers: {}, body: "", body_base64: Buffer.from(`bytes of ${r.url}`).toString("base64") };
      },
    },
    host: async (fn: string, args: unknown) => {
      if (fn === "pairing.owner") return { identity: String(OWNER_CHAT) };
      if (fn === "files.stage") return (staged.push(args), { key: (args as { key: string }).key });
      if (fn === "tools.call") {
        if (voice.mode === "off") return (voice.mode = "on", { kind: "refused", code: "unavailable", why: "no loaded module serves voice" });
        return { kind: "ok", result: { text: voice.mode === "silent" ? "" : "  call Dana at five " } };
      }
      pushed.push((args as { payload: unknown }).payload);
      if ((args as { payload: { update: { update_id: number } } }).payload.update.update_id === 3) voice.mode = "silent";
      return { committed: true };
    },
  };
  await listen({ account: "default", position: "1" }, ctx);
  const media = pushed.map((p) => (p as { media?: unknown }).media);
  expect(media).toEqual([
    { files: [{ key: "message:1:0", name: "photo-1.jpg" }] },
    undefined,
    { say: VOICE_OFF },
    undefined,
    { say: FILE_TOO_BIG },
    { say: IMAGE_FORMAT },
    { say: NOT_HEARD },
    { say: FILE_FAILED },
  ]);
  // The largest photo size was fetched; the stranger's, the forwarded voice note's, the huge and the unviewable file never were.
  expect(urls.filter((u) => !u.includes("getUpdates"))).toEqual([
    "https://api.telegram.org/bot<token>/getFile?file_id=large",
    "https://api.telegram.org/file/bot<token>/files/large.bin",
    "https://api.telegram.org/bot<token>/getFile?file_id=v1",
    "https://api.telegram.org/file/bot<token>/files/v1.bin",
    "https://api.telegram.org/bot<token>/getFile?file_id=v3",
    "https://api.telegram.org/file/bot<token>/files/v3.bin",
    "https://api.telegram.org/bot<token>/getFile?file_id=gone",
  ]);
  expect(staged).toEqual([{ key: "message:1:0", name: "photo-1.jpg", mime: "image/jpeg", data_base64: Buffer.from("bytes of https://api.telegram.org/file/bot<token>/files/large.bin").toString("base64") }]);
});

test("the owner's photo lands on Aiden's chat with its caption and the file; a voice note is echoed, then delivered; a failure is said", async () => {
  h = await botWorld();
  const x = h;
  const aidenChat = await chatOf(x, "chief-of-staff");
  await message(x, { text: `/start ${await pair(x)}` });
  const api = x.core.sources;
  if (!api) throw new Error("the bot's source did not load");
  const push = (update_id: number, extra: Record<string, unknown>, media: unknown) =>
    api.push(x.ws, { source: "telegram_bot", account: "default" }, { type: "update", payload: { account: "default", update: { update_id, message: { message_id: update_id, date: 1765000000, chat: { id: OWNER_CHAT, type: "private" }, from: { id: OWNER_CHAT }, ...extra } }, media } }, { via: "replay" });
  await x.q("insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, 'channel-telegram', 'message:901:0', 'photo-901.jpg', 'image/jpeg', convert_to('jpeg bytes', 'UTF8'))", [x.ws]);
  expect(await push(901, { caption: "the receipt" }, { files: [{ key: "message:901:0", name: "photo-901.jpg" }] })).toEqual({ committed: true });
  expect(await push(902, {}, { heard: "call Dana at five" })).toEqual({ committed: true });
  expect(await push(903, {}, { say: VOICE_OFF })).toEqual({ committed: true });
  await settle(x, "the photo and the voice note land", async () => (await said(x, await aidenChat())).length === 2);
  const task = await aidenChat();
  expect((await said(x, task)).map((c) => c.body)).toEqual(["the receipt\n\nAttached: `photo-901.jpg`", "(voice note, transcribed) call Dana at five"]);
  expect(await x.q("select name, convert_from(bytes, 'UTF8') as text from core.attachments where task_id = $1", [task])).toEqual([{ name: "photo-901.jpg", text: "jpeg bytes" }]);
  expect(await x.q("select 1 from core.staged_files")).toEqual([]);
  expect((await x.q("select body->>'text' as text from events.log where kind = 'notice.owner' order by position")).map((r) => r.text)).toEqual(['🎙 Heard: "call Dana at five"', VOICE_OFF]);
}, 60_000);

test("a long transcript is echoed clipped to one notice and delivered whole", () => {
  const heard = "word ".repeat(1_200).trim();
  const out = chat([{ position: "1", kind: "message", actor: { kind: "connector", attestedOwner: true }, body: { text: "", data: { heard } } }]);
  expect(out.map((e) => e.kind)).toEqual(["say", "reply"]);
  const echo = out[0];
  expect(echo?.kind === "say" ? echo.text.length : 0).toBeLessThanOrEqual(4_000);
  const reply = out[1];
  expect(reply?.kind === "reply" ? reply.body : "").toBe(`(voice note, transcribed) ${heard}`);
});

test("the board's pairing: offered for a connected unpaired bot, paired once its code is sent, the bot's link from getMe, a stalled unused code before it", async () => {
  h = await botWorld();
  const x = h;
  const decl = declsOf(x.host.registry.modules.values(), undefined).find((d) => d.name === "telegram_bot");
  expect(decl?.pairs).toBe("telegram_bot");
  expect(await x.host.pairing.status("telegram_bot")).toEqual({ paired: false });
  expect(await x.host.pairing.status("nope")).toMatchObject({ code: "unknown_connection" });
  // No bot token is saved here, so the link can't be made: the code still comes, for the owner to send by hand.
  const r = await x.host.pairing.mint("telegram_bot");
  if ("kind" in r) throw new Error(r.why);
  expect(r.link).toBeUndefined();
  expect(r.command).toBe(`/start ${r.code}`);
  // A fresh code is not stalled; one unused for a minute is, with nothing observed where the connection declares no pair_stalled.
  expect(await x.host.pairing.status("telegram_bot")).toEqual({ paired: false });
  await x.db.owner.pool.query("update core.pairing_codes set expires_at = expires_at - interval '2 minutes' where connection = 'telegram_bot' and used_at is null");
  expect(await x.host.pairing.status("telegram_bot")).toEqual({ paired: false, stalled: { observed: [] } });
  await message(x, { text: `/start ${r.code}` });
  expect(await x.host.pairing.status("telegram_bot")).toMatchObject({ paired: true, paired_at: expect.any(String) });
  // The link is the bot's own address with the code as /start's argument (the board appends it).
  const seen: string[] = [];
  const ask = (body: string) => botLink({}, { http: { fetch: async (a: { url: string; credential?: boolean }) => (seen.push(`${a.credential ? "cred " : ""}${a.url}`), { status: 200, headers: {}, body }) } } as never);
  expect(await ask('{"ok":true,"result":{"username":"my_aiden_bot"}}')).toEqual({ link: "https://t.me/my_aiden_bot?start=" });
  expect(seen).toEqual(["cred https://api.telegram.org/bot<token>/getMe"]);
  await expect(ask('{"ok":false}')).rejects.toThrow("getMe failed");
}, 60_000);

const press = (callback: string, extra: Record<string, unknown> = {}) => [{ position: "9", kind: "callback", actor: { kind: "connector", attestedOwner: true }, body: { text: callback, data: { callback, ...extra } }, source: "telegram_bot" }];
const ID = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";

test("a button press maps to the owner's decision, every waiting decision, or the option's label on its task", () => {
  expect(chat(press(`d:a:${ID}:0123456789abcdef`, { shown: "the notice" }))).toEqual([{ kind: "decide", position: "9", answer: "approve", decision: ID, digest: "0123456789abcdef", shown: "the notice" }]);
  expect(chat(press(`d:r:${ID}:0123456789abcdef`))[0]).toMatchObject({ kind: "decide", answer: "reject" });
  expect(chat(press(`D:a:1765000000123:${ID}`))).toEqual([{ kind: "decide", position: "9", answer: "approve", all: true, before: 1765000000123, decision: ID }]);
  expect(chat(press("D:a:1765000000123"))).toEqual([]);
  const task = "11111111-2222-4333-8444-555555555555";
  expect(chat(press("o:1", { label: "Ship it (recommended)", reply_to: { task, wait: "w1" } }))).toEqual([{ kind: "reply", position: "9", task, wait: "w1", body: "Ship it (recommended)", exact: true }]);
  // No notice behind the option, an odd label, or a press that isn't the owner's: nothing happens.
  expect(chat(press("o:1", { label: "Ship it" }))).toEqual([]);
  expect(chat(press("o:1", { label: "Ship it\u202e", reply_to: { task } }))).toEqual([]);
  expect(chat(press("d:a:nope"))).toEqual([]);
  expect(chat([{ ...press(`D:a:1765000000123:${ID}`)[0]!, actor: { kind: "connector", attestedOwner: false } }])).toEqual([]);
});

test("a decision notice carries Approve and Reject (and Approve all with others waiting); options become answer buttons", async () => {
  const ctx = { host: async () => ({ identity: "55" }) } as unknown as Parameters<typeof sendNotice>[1];
  const markup = async (input: Record<string, unknown>) => {
    const r = await sendNotice({ kind: "decision", text: "Aria wants to send a mail.", ...input }, ctx);
    return (("requests" in r ? r.requests[0]?.body : undefined) as { reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }).reply_markup?.inline_keyboard;
  };
  const rows = await markup({ decision: { write: "w", id: ID, digest: "ab".repeat(32), pending: 3, before: 1765000000123 } });
  expect(rows?.map((r) => r.map((b) => b.text))).toEqual([["Approve", "Reject"], ["Approve all 3", "Reject all 3"]]);
  expect(rows?.[1]?.[0]?.callback_data).toBe(`D:a:1765000000123:${ID}`);
  expect(rows?.[0]?.[0]?.callback_data).toBe(`d:a:${ID}:${"ab".repeat(8)}`);
  expect((rows?.flat() ?? []).every((b) => Buffer.byteLength(b.callback_data) <= 64)).toBe(true);
  // A decision that isn't answerable here (no id or digest) carries no buttons.
  expect(await markup({ decision: { write: "w" } })).toBeUndefined();
  expect((await markup({ task: "t", questions: ["Yes (recommended)", "No"] }))?.map((r) => r[0]?.callback_data)).toEqual(["o:0", "o:1"]);
  expect(await markup({ task: "t", questions: ["caf\u00e9"] })).toBeUndefined();
  expect(await markup({ questions: ["Yes"] })).toBeUndefined();
});

test("a notice's Markdown shows as Telegram formatting with links to tap; HTML in it stays text, and a decision's words go as composed", async () => {
  const ctx = { host: async () => ({ identity: "55" }) } as unknown as Parameters<typeof sendNotice>[1];
  const body = async (input: Record<string, unknown>) => {
    const r = await sendNotice(input, ctx);
    return "requests" in r ? r.requests[0]?.body : undefined;
  };
  const text = '**Done:** [T-12](https://agents.example.ts.net/#/t/T-12) <tg-button type="callback_data" data="x">Go</tg-button>';
  expect(await body({ kind: "done", text })).toEqual({
    chat_id: "55",
    text: 'Done: T-12 <tg-button type="callback_data" data="x">Go</tg-button>',
    entities: [{ type: "bold", offset: 0, length: 5 }, { type: "text_link", offset: 6, length: 4, url: "https://agents.example.ts.net/#/t/T-12" }],
    disable_web_page_preview: true,
  });
  // Ranges count from the start of the whole message, the alert's own line included.
  expect(await body({ kind: "alert", text: "`x` failed" })).toMatchObject({ text: "\u{1F6A8} Needs you now\nx failed", entities: [{ type: "code", offset: 17, length: 1 }] });
  for (const plain of ["```\n```", "|x|||\n".repeat(600).trim()]) expect(await body({ kind: "info", text: plain })).toEqual({ chat_id: "55", text: plain, disable_web_page_preview: true });
  expect(await body({ kind: "decision", text, decision: { write: "w" } })).toEqual({ chat_id: "55", text, disable_web_page_preview: true });
});

test("the owner's Approve button decides the decision it sat under, once, as the owner; a look-alike text or a stranger's tap decides nothing", async () => {
  h = await botWorld();
  const x = h;
  await message(x, { text: `/start ${await pair(x)}` });
  const agent = await x.agent("mailer");
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'mail', 'send')", [x.ws, agent]);
  x.bodies.set(agent, async (a) => {
    await a.tool("send", { connection: "mail", tool: "send", args: { text: "hello" } });
    return {};
  });
  const task = await x.task(agent, { title: "Send the note" });
  const dec = z.object({ id: z.string(), digest: z.string() }).parse(await until("a pending decision", async () => (await x.q("select id, digest from core.decisions where task_id = $1 and state = 'pending'", [task]))[0], 90_000));
  // The notice is made by a later pass than the decision's opening: its words are read once it is there.
  const n = await until("the decision's notice", async () => (await x.core.pass(), (await x.q("select n.text, w.connection, w.args, w.rendered, w.account, (select e.body->>'reason' from events.log e where e.workspace_id = x.workspace_id and e.source = 'core' and e.source_id = 'decision.opened:' || x.id::text) as reason from core.notices n join core.decisions x on x.id = n.decision_id join core.writes w on w.id = x.write_id where n.decision_id = $1", [dec.id]))[0]), 30_000);
  const shown = decisionText(String(n?.text), { connection: String(n?.connection), args: n?.args, rendered: n?.rendered ?? null, account: n?.account ?? null, reason: n?.reason ?? null }).text;
  const api = x.core.sources;
  if (!api) throw new Error("the bot's source did not load");
  const callback = (data: string, text: string, from = OWNER_CHAT) =>
    api.push(x.ws, { source: "telegram_bot", account: "default" }, { type: "update", payload: { account: "default", update: { update_id: ++id, callback_query: { id: `cb${id}`, from: { id: from }, data, message: { message_id: 7, date: 1765000000, chat: { id: from, type: "private" }, text } } } } }, { via: "replay" });
  const data = `d:a:${dec.id}:${dec.digest.slice(0, 16)}`;
  // Under words the kernel didn't write for this decision: nothing decided, and the owner is told.
  await callback(data, "Approval needed: a harmless note.");
  await settle(x, "the refusal is told", async () => (await x.q("select 1 from events.log where kind = 'notice.owner' and body->>'text' like 'Not approved:%'")).length === 1);
  expect((await x.q("select state from core.decisions where id = $1", [dec.id]))[0]?.state).toBe("pending");
  // A press from a chat that isn't the owner's is no one's decision.
  await callback(data, shown, 999);
  await callback(data, shown);
  await settle(x, "the decision is made", async () => (await x.q("select 1 from core.decisions where id = $1 and state = 'approved'", [dec.id])).length === 1);
  expect((await x.q("select via, decided_by from core.decisions where id = $1", [dec.id]))[0]).toMatchObject({ via: "channel", decided_by: { channel: "telegram_bot" } });
  // The same press again decides nothing more.
  await callback(data, shown);
  await settle(x, "the repeat is told", async () => (await x.q("select 1 from events.log where kind = 'notice.owner' and body->>'text' like 'Not approved:%already approved%'")).length === 1);
}, 240_000);

test("owner_chat is database work only: a tap and a voice note are mapped with no host call and no call effect", async () => {
  h = await botWorld();
  const x = h;
  const owner = { kind: "connector", attestedOwner: true };
  const events = [
    { position: "1", kind: "callback", actor: owner, body: { data: { callback: "o:0", label: "Yes", reply_to: { task: "T-1" } } } },
    { position: "2", kind: "message", actor: owner, body: { text: "", data: { heard: "call Dana" } } },
  ];
  // `dbOnly` refuses any host call outside the database functions, so an answer at all proves there was none.
  const r = await x.host.workers.invoke("channel-telegram", "subscriber:channel-telegram.owner_chat", { events }, 20_000, { dbOnly: true });
  if (!("ok" in r)) throw new Error(`owner_chat: ${r.why}`);
  const effects = z.array(z.object({ kind: z.string() })).parse(r.value);
  expect(effects.map((e) => e.kind)).toEqual(["reply", "say", "reply"]);
  expect(effects.some((e) => e.kind === "call")).toBe(false);
}, 60_000);
