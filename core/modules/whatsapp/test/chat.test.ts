import { expect, test } from "bun:test";
import { chat } from "../src/chat.ts";
import { items } from "../src/map.ts";

const owner = { kind: "connector", attestedOwner: true };
const line = (text: string, o: { quoted?: string; actor?: unknown } = {}) => ({ position: "7", kind: "owner_message", actor: o.actor ?? owner, body: { text, data: o.quoted ? { reply_to_message_id: o.quoted } : {} } });
const ctx = (answer: unknown) => ({ host: async () => answer }) as never;
const TASK = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";

test("the owner's line in the Aiden group is an event for the module, not a stored row", () => {
  const [item] = items({ seq: 1, kind: "owner_message", chat: "1203-9@g.us", message_id: "O1", at: "2025-12-06T05:46:40.000Z", text: "what is on today?", reply_to_message_id: "N1" }, { at: "2025-12-06T05:47:00.000Z" });
  expect(item).toEqual({ at: "2025-12-06T05:47:00.000Z", events: [{ resource: "1203-9@g.us", id: "1203-9@g.us:O1", kind: "owner_message", author: "owner", text: "what is on today?", from_owner: true, data: { reply_to_message_id: "N1" } }] });
  expect(item?.table).toBeUndefined();
});

test("a line goes to Aiden, or to the agent it names; /stop stops a run; a stranger's line does nothing", async () => {
  const none = ctx({ task: null });
  expect(await chat([line("What's on today?")] as never, none)).toEqual([{ kind: "reply", position: "7", agent: "chief-of-staff", body: "What's on today?" }]);
  expect(await chat([line("@engineer is the build green?")] as never, none)).toEqual([{ kind: "reply", position: "7", agent: "engineer", body: "is the build green?" }]);
  expect(await chat([line("/stop")] as never, none)).toEqual([{ kind: "stop", position: "7", agent: "chief-of-staff" }]);
  expect(await chat([line("/stop @engineer")] as never, none)).toEqual([{ kind: "stop", position: "7", agent: "engineer" }]);
  expect(await chat([line("/stop@other_bot")] as never, none)).toEqual([]);
  expect(await chat([line("hi", { actor: { kind: "connector", attestedOwner: false } })] as never, none)).toEqual([]);
});

test("a line quoting one of Aiden's messages goes to that message's task, with the question it asked", async () => {
  expect(await chat([line("Staging", { quoted: "N1" })] as never, ctx({ task: TASK, wait: "w1" }))).toEqual([{ kind: "reply", position: "7", task: TASK, wait: "w1", body: "Staging" }]);
  // A quote of a message that is no notice of ours is just a message to Aiden.
  expect(await chat([line("Staging", { quoted: "X9" })] as never, ctx({ task: null }))).toEqual([{ kind: "reply", position: "7", agent: "chief-of-staff", body: "Staging" }]);
});

test("quoting a request and writing yes or no decides that request; any other words go to its task", async () => {
  const ID = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
  const note = { task: TASK, decision: { id: ID, digest: "ab".repeat(32) } };
  expect(await chat([line("Yes", { quoted: "N1" })] as never, ctx(note))).toEqual([{ kind: "decide", position: "7", answer: "approve", decision: ID, digest: "ab".repeat(32), quoted: { at: "/message_id", id: "N1" } }]);
  expect(await chat([line("no.", { quoted: "N1" })] as never, ctx(note))).toEqual([{ kind: "decide", position: "7", answer: "reject", decision: ID, digest: "ab".repeat(32), quoted: { at: "/message_id", id: "N1" } }]);
  // Words beyond a plain yes or no are the owner's message to the task, never a decision.
  expect(await chat([line("yes but only for staging", { quoted: "N1" })] as never, ctx(note))).toEqual([{ kind: "reply", position: "7", task: TASK, body: "yes but only for staging" }]);
  // A yes to a message that carries no waiting decision is just a message.
  expect(await chat([line("yes", { quoted: "N1" })] as never, ctx({ task: TASK }))).toEqual([{ kind: "reply", position: "7", task: TASK, body: "yes" }]);
});

test("a line over the cap is never acted on in part, and the owner is told", async () => {
  const long = "word ".repeat(2_000);
  const [item] = items({ seq: 1, kind: "owner_message", chat: "g@g.us", message_id: "O2", at: "2025-12-06T05:46:40.000Z", text: long, reply_to_message_id: null }, { at: "2025-12-06T05:47:00.000Z" });
  const ev = item?.events?.[0];
  expect(ev?.data).toEqual({ too_long: true });
  expect(ev?.text?.length).toBeLessThanOrEqual(200);
  const out = await chat([line(String(ev?.text)) as never].map((l) => ({ ...(l as object), body: { text: ev?.text, data: ev?.data } })) as never, ctx({ task: null }));
  expect(out).toEqual([{ kind: "say", position: "7", text: expect.stringContaining("too long") }]);
});
