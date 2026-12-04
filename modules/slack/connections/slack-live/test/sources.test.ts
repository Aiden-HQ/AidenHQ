import { describe, expect, it } from "bun:test";
import { eventWrite, gapSync, MESSAGE, messageWrite, type Api } from "../src/sources.js";
import type { SourceStore } from "@aidenhq/sdk/source-store";

const A = { team: "T1", domain: "acme" };

// The writer side against a fake store: what lands, and with which baseline flag (the SQL itself was smoke-run on postgres:17).
function fakeStore() {
  const scopes = new Map<string, { baselined: boolean; cursor: string | null; syncedAt: number }>();
  const stored = new Set<string>();
  const clock = { t: 0 }; // what a save is stamped with (the real store uses the database's now())
  const writes: { table: string; row: Record<string, any>; baseline: boolean }[] = [];
  const store = {
    migrate: async () => undefined,
    scope: async (s: string) => scopes.get(s) ?? { baselined: false, cursor: null },
    scopesByPrefix: async (p: string) => new Map([...scopes].filter(([k]) => k.startsWith(p))),
    saveScope: async (s: string, cursor: string | null, baselined = false) => void scopes.set(s, { baselined: baselined || !!scopes.get(s)?.baselined, cursor: cursor ?? scopes.get(s)?.cursor ?? null, syncedAt: clock.t }),
    // A row already written unchanged is "same", as in the real store (the gap sync re-reads the late-item window).
    upsert: async (t: { name: string }, row: Record<string, any>, o: { baseline: boolean }) => {
      const k = `${t.name}:${JSON.stringify(row)}`;
      if (stored.has(k)) return "same";
      stored.add(k);
      writes.push({ table: t.name, row, baseline: o.baseline });
      return "new";
    },
    // The stored parents a reconcile's thread sweep reads (a real store answers them from src_slack.message).
    parents: [] as { team_id: string; channel_id: string; ts: string }[],
    pool: { query: async (sql: string, params?: unknown[]) => (String(sql).includes("FROM src_slack.message") && params ? { rows: (store as any).parents.filter((r: any) => r.team_id === params[0] && r.channel_id === params[1]) } : { rows: [] }) },
  };
  return { store: store as unknown as SourceStore, writes, scopes, clock };
}

describe("src_slack", () => {
  it("tees every message event: bots and their attachments kept, edits as the new text, deletes as tombstones", () => {
    const bot = eventWrite({ event: { type: "message", subtype: "bot_message", bot_id: "B1", channel: "C1", channel_type: "channel", ts: "1.1", text: "", attachments: [{ title: "Deploy", text: "v1.2 released" }] } }, A);
    expect(bot?.row).toMatchObject({ team_id: "T1", channel_id: "C1", ts: "1.1", permalink: "https://acme.slack.com/archives/C1/p11", channel_type: "public", bot_id: "B1", text: "Deploy\nv1.2 released", deleted: false });
    const edit = eventWrite({ event: { type: "message", subtype: "message_changed", channel: "D1", channel_type: "im", message: { ts: "2.2", text: "fixed", user: "U1", edited: { ts: "3" } } } }, A);
    expect(edit?.row).toMatchObject({ channel_id: "D1", ts: "2.2", channel_type: "im", text: "fixed", user_id: "U1" });
    const del = eventWrite({ event: { type: "message", subtype: "message_deleted", channel: "D1", deleted_ts: "2.2" } }, A);
    expect(del?.row).toMatchObject({ ts: "2.2", deleted: true, text: null });
    expect(del?.row).not.toHaveProperty("channel_type"); // Slack didn't say: never guessed (the view falls back to the channel's type)
    // A deleted thread parent comes as an edit to subtype "tombstone": still a tombstone, never a text revision.
    expect(eventWrite({ event: { type: "message", subtype: "message_changed", channel: "C1", message: { ts: "5.5", subtype: "tombstone", text: "This message was deleted." } } }, A)?.row).toMatchObject({ ts: "5.5", deleted: true, text: null });
    expect(eventWrite({ event: { type: "reaction_added", channel: "C1" } }, A)).toBeNull();
    expect(eventWrite({ event: { type: "message", channel: "C1", ts: "4.4", text: "x".repeat(5000) } }, A)?.row).toMatchObject({ text_truncated: true });
    // A pairing code read by the gap sync is a live credential: its row keeps its metadata and loses its text.
    expect(eventWrite({ event: { type: "message", channel: "D1", channel_type: "im", ts: "6.6", user: "U1", text: "A".repeat(22) } }, A)?.row).toMatchObject({ text: null, user_id: "U1", ts: "6.6" });
    // In a public channel the same shape is ordinary text and is kept.
    expect(eventWrite({ event: { type: "message", channel: "C1", channel_type: "channel", ts: "7.7", user: "U1", text: "A".repeat(22) } }, A)?.row).toMatchObject({ text: "A".repeat(22) });
    // A private channel is not a DM either: its ordinary text is kept, live and in history.
    expect(eventWrite({ event: { type: "message", channel: "G1", channel_type: "group", ts: "7.8", user: "U1", text: "A".repeat(22) } }, A)?.row).toMatchObject({ text: "A".repeat(22) });
    expect(messageWrite(A, "G1", { ts: "7.9", text: "A".repeat(22) }, "private")?.row).toMatchObject({ text: "A".repeat(22) });
    // An edit carries its new text under `message`, and Slack may omit channel_type on it: blanked all the same.
    expect(eventWrite({ event: { type: "message", subtype: "message_changed", channel: "D1", message: { ts: "8.8", user: "U1", text: "B".repeat(22) } } }, A)?.row).toMatchObject({ ts: "8.8", text: null });
    expect(eventWrite({ event: { type: "message", subtype: "message_changed", channel: "D1", channel_type: "im", message: { ts: "8.9", user: "U1", text: "B".repeat(22) } } }, A)?.row).toMatchObject({ ts: "8.9", text: null });
    // An edit in a public channel keeps its ordinary text.
    expect(eventWrite({ event: { type: "message", subtype: "message_changed", channel: "C1", channel_type: "channel", message: { ts: "9.0", user: "U1", text: "B".repeat(22) } } }, A)?.row).toMatchObject({ ts: "9.0", text: "B".repeat(22) });
  });

  it("gap sync: a channel's first pass is a baseline, later passes are new rows from its cursor", async () => {
    const { store, writes, scopes } = fakeStore();
    const history: Record<string, any[]> = { C1: [{ ts: "100.0", text: "old", user: "U1" }] };
    const api: Api = async (method, p) => {
      if (method === "users.list") return { ok: true, members: [{ id: "U1", name: "al", profile: { display_name: "Al" } }] };
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") return { ok: true, messages: history[p.channel!]!.filter((m) => Number(m.ts) > Number(p.oldest)) };
      return { ok: true, messages: [] };
    };
    const now = 110_000;
    await gapSync(store, api, A, now);
    expect(writes.filter((w) => w.table === MESSAGE.name)).toEqual([{ table: "message", row: expect.objectContaining({ ts: "100.0", channel_type: "public" }), baseline: true }]);
    expect(scopes.get("T1:channel:C1")).toMatchObject({ baselined: true, cursor: "100.0" });
    expect(writes.find((w) => w.table === "users")?.row).toMatchObject({ user_id: "U1", display_name: "Al" });

    writes.length = 0;
    history.C1!.push({ ts: "150.0", text: "new", user: "U1" });
    await gapSync(store, api, A, now + 60_000);
    expect(writes.filter((w) => w.table === MESSAGE.name)).toEqual([{ table: "message", row: expect.objectContaining({ ts: "150.0", text: "new" }), baseline: false }]);
  });

  it("finds a first reply to a parent older than the window in a polled workspace", async () => {
    const { store, writes, scopes } = fakeStore();
    const now = Date.now();
    const ts = (ms: number) => (ms / 1_000).toFixed(6);
    const parent = ts(now - 30 * 86_400_000); // three weeks old: outside any window
    const reply = ts(now - 60_000); // just now, the thread's first reply, mentioning the owner
    const history: Record<string, any[]> = { C1: [{ ts: parent, text: "old", user: "U1", reply_count: 1, latest_reply: reply }] };
    const replies: any[] = [{ ts: parent, text: "old", user: "U1" }];
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") return { ok: true, messages: history.C1!.filter((m) => Number(m.ts) > Number(p.oldest)) };
      if (method === "conversations.replies") return { ok: true, messages: replies.filter((m) => !p.oldest || m.ts === parent || Number(m.ts) > Number(p.oldest)) };
      return { ok: true, members: [], messages: [] };
    };
    // The baseline pass stores the parent; the thread was quiet then, so nothing of the reply existed yet (no threads row for it:
    // the sweep must not wait for one, or a first reply to a quiet parent is never found).
    const sent: any[] = [];
    const forward = async (e: unknown) => void sent.push(e);
    await gapSync(store, api, A, now - 30 * 86_400_000, undefined, undefined, forward, "UO");
    replies.push({ ts: reply, text: "the first reply <@UO>", user: "U2", thread_ts: parent }); // the reply comes after the baseline
    expect(writes.some((w) => w.row.ts === parent)).toBe(true);
    expect(writes.some((w) => w.table === "threads")).toBe(false);
    writes.length = 0;
    scopes.set("T1:channel:C1", { baselined: true, cursor: parent, syncedAt: 0 });
    // A later polled pass (no `forward`: no live feed) reads the week again on the reconcile and lists the stored parent's thread.
    (store as any).parents.push({ team_id: "T1", channel_id: "C1", ts: parent });
    await store.saveScope("T1:reconcile", String(now - 8 * 86_400_000), true);
    await gapSync(store, api, A, now, undefined, undefined, forward, "UO");
    const found = writes.filter((w) => w.table === "message").map((w) => w.row.ts);
    expect(found).toContain(reply); // the first reply, though nothing in the week's history named its thread
    expect(found).toEqual([reply]); // only the reply is new: the parent's row is unchanged
    // A new reply read by the reconcile is forwarded (a polled workspace has no live feed to post it later); a re-read one is not.
    expect(sent.map((e) => e.id)).toEqual([`C1:${reply}`]);
    sent.length = 0;
    await gapSync(store, api, A, now + 60_000, undefined, undefined, forward, "UO");
    expect(sent).toEqual([]);
  });

  it("gap sync never posts a pairing code to the event router", async () => {
    const { store } = fakeStore();
    const history: any[] = [];
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "D1", is_im: true, user: "U1" }] };
      if (method === "conversations.history") return { ok: true, messages: history.filter((m) => Number(m.ts) > Number(p.oldest)) };
      return { ok: true, members: [], messages: [] };
    };
    const sent: any[] = [];
    const forward = async (e: unknown) => void sent.push(e);
    await gapSync(store, api, A, 110_000, undefined, undefined, forward); // the baseline
    // After the baseline: a plain DM, a code DM, then ordinary text.
    history.push({ ts: "150.0", text: "hello there", user: "U1" });
    history.push({ ts: "151.0", text: "C".repeat(22), user: "U1" });
    history.push({ ts: "152.0", text: "ordinary", user: "U1" });
    const before = sent.length;
    await gapSync(store, api, A, 260_000, undefined, undefined, forward);
    expect(sent.slice(before).map((e) => e.text)).toEqual(["hello there", "ordinary"]);
  });

  it("gap sync posts a code-shaped message that sat in a private channel: there it is ordinary text", async () => {
    const { store } = fakeStore();
    const history: any[] = [];
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "G1", name: "secret", is_private: true }] };
      if (method === "conversations.history") return { ok: true, messages: history.filter((m) => Number(m.ts) > Number(p.oldest)) };
      return { ok: true, members: [], messages: [] };
    };
    const sent: any[] = [];
    const forward = async (e: unknown) => void sent.push(e);
    await gapSync(store, api, A, 110_000, undefined, undefined, forward); // the baseline
    const before = sent.length;
    history.push({ ts: "150.0", text: "D".repeat(22), user: "U1" });
    await gapSync(store, api, A, 260_000, undefined, undefined, forward);
    expect(sent.slice(before).map((e) => e.text)).toEqual(["D".repeat(22)]);
  });

  it("gap sync: a newly inserted message is posted to the event router; the baseline is not", async () => {
    const { store } = fakeStore();
    const history: any[] = [{ ts: "100.0", text: "old", user: "U1" }];
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") return { ok: true, messages: history.filter((m) => Number(m.ts) > Number(p.oldest)) };
      return { ok: true, members: [], messages: [] };
    };
    const sent: any[] = [];
    const forward = async (e: unknown) => void sent.push(e);
    await gapSync(store, api, A, 110_000, undefined, undefined, forward);
    expect(sent).toEqual([]);
    history.push({ ts: "150.0", text: "missed while down", user: "U2" });
    history.push({ ts: "105.0", text: "from before the baseline, listed late", user: "U3" }); // history: stored, never posted
    await gapSync(store, api, A, 260_000, undefined, undefined, forward);
    expect(sent).toEqual([expect.objectContaining({ connection: "slack", resource: "C1", id: "C1:150.0", kind: "message", author: "U2", text: "missed while down", bot: false })]);
  });

  it("gap sync: a message Slack lists late, older than the newest seen but inside the late-item window, is written and posted once", async () => {
    const { store, writes } = fakeStore();
    const history: any[] = [{ ts: "100.0", text: "first", user: "U1" }];
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") return { ok: true, messages: history.filter((m) => Number(m.ts) > Number(p.oldest)) };
      return { ok: true, members: [], messages: [] };
    };
    const sent: any[] = [];
    const forward = async (e: unknown) => void sent.push(e);
    await gapSync(store, api, A, 110_000, undefined, undefined, forward);
    history.push({ ts: "150.0", text: "newest", user: "U1" });
    await gapSync(store, api, A, 260_000, undefined, undefined, forward);
    history.push({ ts: "120.0", text: "late", user: "U2" }); // indexed after 150.0 was read
    writes.length = 0;
    sent.length = 0;
    await gapSync(store, api, A, 320_000, undefined, undefined, forward);
    expect(writes.filter((w) => w.table === MESSAGE.name).map((w) => w.row.ts)).toEqual(["120.0"]);
    expect(sent.map((e) => e.id)).toEqual(["C1:120.0"]);
    await gapSync(store, api, A, 380_000, undefined, undefined, forward);
    expect(sent).toHaveLength(1);
  });
  it("gap sync posts news however late it is read: a row new to the store past the channel's history line, wherever it was found", async () => {
    const { store, scopes, clock } = fakeStore();
    const history: any[] = [{ ts: "100.0", text: "seed", user: "U1" }];
    const replies: Record<string, any[]> = {};
    const read: string[] = [];
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") return { ok: true, messages: history.filter((m) => Number(m.ts) > Number(p.oldest)) };
      if (method === "conversations.replies") return (read.push(p.ts!), { ok: true, messages: replies[p.ts!] ?? [] });
      return { ok: true, members: [], messages: [] };
    };
    const sent: any[] = [];
    const forward = async (e: unknown) => void sent.push(e);
    await gapSync(store, api, A, 110_000, undefined, undefined, forward); // the baseline: its line is the pass's start
    expect(scopes.get("T1:channel:C1:from")?.cursor).toBe("110.000000");
    // Read 27 h later: a message 8 h after the cursor is still news.
    history.push({ ts: "30000.0", text: "while away", user: "U2" });
    await gapSync(store, api, A, 100_000_000, undefined, undefined, forward);
    expect(sent.map((e) => e.text)).toEqual(["while away"]);
    // A thread's replies: one from before the line is history; one never stored, though far behind the cursor, is news.
    history.push({ ts: "40000.0", text: "parent", user: "U2", reply_count: 3, latest_reply: "40001.0" });
    replies["40000.0"] = [{ ts: "40000.0", text: "parent", user: "U2" }, { ts: "105.0", text: "before connect", user: "U3", thread_ts: "40000.0" }, { ts: "5000.0", text: "missed reply", user: "U3", thread_ts: "40000.0" }, { ts: "40001.0", text: "new reply", user: "U3", thread_ts: "40000.0" }];
    sent.length = 0;
    await gapSync(store, api, A, 100_060_000, undefined, undefined, forward);
    expect(sent.map((e) => e.text).sort()).toEqual(["missed reply", "new reply", "parent"]);
    // The live workspace, back after an outage: its first pass checks the newest stored parents once, so a first reply to an old thread posted meanwhile is found.
    (store as any).parents.push({ team_id: "T1", channel_id: "C1", ts: "100.0" });
    replies["100.0"] = [{ ts: "100.0", text: "seed", user: "U1" }, { ts: "100100.0", text: "late first reply", user: "U4", thread_ts: "100.0" }];
    sent.length = 0;
    clock.t = 0;
    await gapSync(store, api, A, 100_060_000 + 3_600_000, undefined, undefined, forward, undefined, undefined, true);
    expect(sent.map((e) => e.text)).toEqual(["late first reply"]);
    read.length = 0;
    await gapSync(store, api, A, 100_060_000 + 7_200_000, undefined, undefined, forward, undefined, undefined, true);
    expect(read).not.toContain("100.0"); // once per start
  });

  it("a channel read before history lines existed takes its last read as its line, not its weeks-old cursor", async () => {
    const { store, scopes } = fakeStore();
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "quiet", is_channel: true }] };
      if (method === "conversations.replies") return { ok: true, messages: p.ts === "100.0" ? [{ ts: "100.0", text: "parent", user: "U1" }, { ts: "50000.0", text: "never stored", user: "U2", thread_ts: "100.0" }, { ts: "2000000.0", text: "during the outage", user: "U3", thread_ts: "100.0" }] : [] };
      return { ok: true, members: [], messages: [] };
    };
    scopes.set("T1:channel:C1", { baselined: true, cursor: "100.0", syncedAt: 1_000_000_000 }); // quiet since ts 100, last read at 1,000,000 s
    (store as any).parents.push({ team_id: "T1", channel_id: "C1", ts: "100.0" });
    const sent: any[] = [];
    await gapSync(store, api, A, 2_000_000_000, undefined, undefined, async (e) => void sent.push(e), undefined, undefined, true);
    expect(sent.map((e) => e.text)).toEqual(["during the outage"]);
    expect(scopes.get("T1:channel:C1:from")?.cursor).toBe("992800.000000");
  });
});
