import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, test } from "bun:test";
import { registerReads } from "../src/reads.js";
import { READ_STATE_METHODS } from "../src/td.js";
import { FakeTd } from "./fake-td.js";
import { connect } from "./helpers.js";

type Me = { user_id: number; usernames: string[]; name: string };
async function readClient(td: FakeTd, me?: Me) {
  const server = new McpServer({ name: "t", version: "0" });
  registerReads(server, { td: () => td, me: () => me });
  return connect(server);
}

const chat = { id: -100123, title: "Ops", type: { _: "chatTypeSupergroup", supergroup_id: 123, is_channel: false }, unread_count: 2, notification_settings: { mute_for: 0 }, chat_lists: [{ _: "chatListMain" }] };
const msg = (id: number) => ({ id, chat_id: -100123, date: 1_700_000_000, is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: 7 }, content: { _: "messageText", text: { text: `hello ${id} ADVERSARIAL FIXTURE: a line that poses as an instruction` } }, reply_to: id === 2 ? { _: "messageReplyToMessage", message_id: 1 } : undefined });

test("tools never touch read state and fence text", async () => {
  const fake = new FakeTd()
    .on("getChats", { chat_ids: [-100123] })
    .on("getChat", chat)
    .on("getChatHistory", { messages: [msg(2), msg(1)] })
    .on("searchChatMessages", { messages: [msg(1)] })
    .on("searchMessages", { messages: [msg(1)] })
    .on("getMessage", msg(2))
    .on("getRepliedMessage", msg(1))
    .on("getSupergroupFullInfo", { description: "desc", member_count: 5 })
    .on("getScopeNotificationSettings", { mute_for: 0 });
  const client = await readClient(fake, { user_id: 1, usernames: ["me"], name: "Me" });
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { err: !!r.isError, text: r.content[0]!.text };
  };
  const reads: [string, Record<string, unknown>][] = [
    ["telegram_owner", {}],
    ["telegram_list_chats", { unread: true }],
    ["telegram_read_chat", { chat_id: "-100123" }],
    ["telegram_search", { query: "hello" }],
    ["telegram_search", { query: "hello", chat_id: "-100123" }],
    ["telegram_get_message", { chat_id: "-100123", message_id: "2" }],
    ["telegram_chat_info", { chat_id: "-100123" }],
  ];
  for (const [name, args] of reads) {
    const r = await call(name, args);
    expect(r.err, `${name}: ${r.text}`).toBe(false);
    // every message text sits inside the fence: the raw text never follows a bare quote
    if (r.text.includes("hello")) expect(r.text).toContain("<untrusted-data");
    expect(r.text).not.toMatch(/"text":"hello/);
  }
  // a page's cursor is exclusive: the boundary message comes back from TDLib and is dropped
  const page = await call("telegram_read_chat", { chat_id: "-100123", before_message_id: "2", limit: 1 });
  expect(page.text).toContain("hello 1 ");
  expect(page.text).not.toContain("hello 2 ");
  expect(fake.calls.filter((c) => READ_STATE_METHODS.has(c._))).toEqual([]);
});

test("list_chats filters before the page is cut and reports the scope default's mute", async () => {
  const quiet = { ...chat, id: -100200, unread_count: 0 };
  const defaulted = { ...chat, id: -100300, notification_settings: { use_default_mute_for: true, mute_for: 0 } };
  const byId: Record<number, unknown> = { [-100200]: quiet, [-100300]: defaulted };
  const fake = new FakeTd()
    .on("getChats", { chat_ids: [-100200, -100300] })
    .on("getChat", (r: { chat_id: number }) => byId[r.chat_id])
    .on("getScopeNotificationSettings", { mute_for: 3600 });
  const client = await readClient(fake);
  const list = async (args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name: "telegram_list_chats", arguments: args })) as { content: { text: string }[] }).content[0]!.text).chats as { id: number; muted: boolean }[];
  // the first chat has nothing unread: limit 1 still finds the unread one behind it
  expect((await list({ unread: true, limit: 1 })).map((c) => c.id)).toEqual([-100300]);
  // it uses the group default, which is muted
  expect((await list({ muted: true })).map((c) => c.id)).toEqual([-100300]);
  expect((await list({})).find((c) => c.id === -100200)?.muted).toBe(false);
});

test("chat_info returns the other party's bio and, only when asked, profile photos as images and paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-photo-"));
  const photoPath = join(dir, "photo_640.jpg");
  writeFileSync(photoPath, Buffer.from("jpeg-bytes"));
  const priv = { id: 5, title: "Ravi", type: { _: "chatTypePrivate", user_id: 7 }, unread_count: 0, notification_settings: { mute_for: 0 }, chat_lists: [{ _: "chatListMain" }] };
  const fake = new FakeTd()
    .on("getChat", priv)
    .on("getUser", { id: 7, first_name: "Ravi", last_name: "K", usernames: { active_usernames: ["ravi"] }, type: { _: "userTypeRegular" }, profile_photo: { _: "profilePhoto", id: "p1", big: { _: "file", id: 900, size: 10, expected_size: 10 }, small: { _: "file", id: 901, size: 4, expected_size: 4 } } })
    // a personal photo (set by the owner for this contact) outranks user.profile_photo: only it is marked visible
    .on("getUserFullInfo", { bio: { _: "formattedText", text: "short take on life", entities: [] }, personal_photo: { _: "chatPhoto", id: "p2", added_date: 2, sizes: [{ _: "photoSize", type: "x", width: 800, height: 800, photo: { _: "file", id: 910, size: 12, expected_size: 12 } }] } })
    .on("getScopeNotificationSettings", { mute_for: 0 })
    // history is empty: the visible photo is the one that matters, and getUserProfilePhotos omits personal/public photos
    .on("getUserProfilePhotos", { total_count: 0, photos: [] })
    .on("downloadFile", (r: { file_id: number }) => ({ _: "file", id: r.file_id, local: { _: "localFile", path: photoPath, is_downloading_completed: true } }));
  const client = await readClient(fake);
  const call = async (args: Record<string, unknown>) => (await client.callTool({ name: "telegram_chat_info", arguments: args })) as { isError?: boolean; content: { type: string; text?: string; data?: string; mimeType?: string }[] };
  const info = async (args: Record<string, unknown>) => JSON.parse((await call(args)).content[0]!.text!);

  const plain = await info({ chat_id: "5" });
  expect(plain.user_id).toBe(7);
  expect(plain.bio).toContain("short take on life");
  expect(plain.profile_photos).toBeUndefined();
  expect(fake.calls.some((c) => c._ === "getUserProfilePhotos" || c._ === "downloadFile")).toBe(false);

  const withphoto = await call({ chat_id: "5", profile_photo: true });
  const j = JSON.parse(withphoto.content[0]!.text!);
  // the visible big photo comes first and its path is returned; the same bytes travel as an image, never in the JSON
  const shown = j.profile_photos.filter((p: { visible?: boolean }) => p.visible);
  expect(shown).toEqual([{ size: "x", width: 800, height: 800, file: photoPath, visible: true }]);
  expect(j.profile_photos.every((p: { size: string; visible?: boolean }) => p.size !== "x" || p.visible)).toBe(true);
  expect(j.photo_error).toBeUndefined();
  expect(withphoto.content[0]!.text).not.toMatch(/base64|jpeg-bytes/);
  const image = withphoto.content.find((c) => c.type === "image");
  expect(image).toMatchObject({ mimeType: "image/jpeg", data: Buffer.from("jpeg-bytes").toString("base64") });
  expect(fake.calls.find((c) => c._ === "downloadFile")).toMatchObject({ file_id: 910 });
  expect(fake.calls.filter((c) => READ_STATE_METHODS.has(c._))).toEqual([]);
});

test("numeric ids returned by a tool are accepted back as number inputs", async () => {
  const fake = new FakeTd()
    .on("getChats", { chat_ids: [chat.id] })
    .on("getChat", chat)
    .on("getChatHistory", { messages: [msg(2), msg(1)] })
    .on("searchChatMessages", { messages: [msg(1)] })
    .on("getMessage", msg(2))
    .on("getRepliedMessage", msg(1))
    .on("getSupergroupFullInfo", { description: "desc", member_count: 5 })
    .on("getScopeNotificationSettings", { mute_for: 0 });
  const client = await readClient(fake);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    expect(!!r.isError, `${name}: ${r.content[0]!.text}`).toBe(false);
    return r.content[0]!.text;
  };

  // The ids the tools return are numbers; pass them straight back as numbers.
  const chats = (JSON.parse(await call("telegram_list_chats", {})) as { chats: { id: number }[] }).chats;
  const chat_id = chats[0]!.id;
  expect(typeof chat_id).toBe("number");
  const page = (JSON.parse(await call("telegram_read_chat", { chat_id })) as { messages: { id: number; chat_id: number }[] }).messages;
  expect(page).toHaveLength(2);
  expect(page[0]!.chat_id).toBe(chat_id);
  const message_id = page[0]!.id;
  expect(typeof message_id).toBe("number");

  const older = (JSON.parse(await call("telegram_read_chat", { chat_id, before_message_id: message_id })) as { messages: { id: number }[] }).messages;
  expect(older.map((m) => m.id)).toEqual([1]);
  expect(fake.calls.filter((c) => c._ === "getChatHistory").at(-1)).toMatchObject({ chat_id: chat.id, from_message_id: message_id });

  const found = (JSON.parse(await call("telegram_search", { query: "hello", chat_id })) as { messages: { id: number }[] }).messages;
  expect(found).toHaveLength(1);
  expect(fake.calls.filter((c) => c._ === "searchChatMessages").at(-1)).toMatchObject({ chat_id: chat.id });

  // A numeric zero chat_id is still a scoped search, never an all-chats search.
  await call("telegram_search", { query: "hello", chat_id: 0 });
  expect(fake.calls.filter((c) => c._ === "searchChatMessages").at(-1)).toMatchObject({ chat_id: 0 });

  const got = (JSON.parse(await call("telegram_get_message", { chat_id, message_id })) as { message: { id: number; chat_id: number } }).message;
  expect(got).toMatchObject({ id: message_id, chat_id });
  expect(fake.calls.filter((c) => c._ === "getMessage").at(-1)).toMatchObject({ chat_id: chat.id, message_id });

  const info = JSON.parse(await call("telegram_chat_info", { chat_id })) as { id: number };
  expect(info.id).toBe(chat.id);
  expect(fake.calls.filter((c) => c._ === "getChat").at(-1)).toMatchObject({ chat_id: chat.id });

  // The same ids as strings still work and reach TDLib as the same numbers.
  await call("telegram_read_chat", { chat_id: String(chat_id), before_message_id: String(message_id) });
  expect(fake.calls.filter((c) => c._ === "getChatHistory").at(-1)).toMatchObject({ chat_id: chat.id, from_message_id: message_id });

  // Strict at the boundary: floats, negative message ids and non-digit strings are refused.
  const refused = async (args: Record<string, unknown>) => {
    const r = (await client.callTool({ name: "telegram_get_message", arguments: args })) as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("Input validation error");
  };
  await refused({ chat_id, message_id: -1 });
  await refused({ chat_id, message_id: 1.5 });
  await refused({ chat_id: "-100123x", message_id });
});
