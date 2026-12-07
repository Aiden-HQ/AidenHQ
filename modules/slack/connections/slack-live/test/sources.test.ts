import { describe, expect, it, jest, setSystemTime } from "bun:test";
import { eventWrite, gapPass, gapSync, MESSAGE, messageWrite, ready, slackTee, type Api } from "../src/sources.js";
import type { SourceStore } from "@aidenhq/sdk/source-store";

const A = { team: "T1", domain: "acme" };

// The writer side against a fake store: what lands, and with which baseline flag (the SQL itself was smoke-run on postgres:17).
// `upsertFailures` are thrown by the next upserts in order, as the SDK's warehouse gate rejects (a connect-level code) or a statement
// error would; the fake store is otherwise healthy.
function fakeStore(upsertFailures: unknown[] = []) {
  const scopes = new Map<string, { baselined: boolean; cursor: string | null; syncedAt: number }>();
  const stored = new Set<string>();
  const clock = { t: 0 }; // what a save is stamped with (the real store uses the database's now())
  const writes: { table: string; row: Record<string, any>; baseline: boolean }[] = [];
  const gaps: { source: string; scope: string; why: string }[] = [];
  // The message rows the store holds as tombstones: what `writeMessage` reads before it writes a non-deleted row.
  const tombstones = new Set<string>();
  // A one-shot pause inside an upsert, so a test can land a concurrent tombstone between a write's check and its upsert.
  const pause = { at: "" as string, entered: undefined as (() => void) | undefined, release: undefined as (() => void) | undefined };
  const runs: { source: string; scope: string; rows: number; finished: boolean }[] = [];
  const store = {
    migrate: async () => undefined,
    scope: async (s: string) => scopes.get(s) ?? { baselined: false, cursor: null },
    scopesByPrefix: async (p: string) => new Map([...scopes].filter(([k]) => k.startsWith(p))),
    saveScope: async (s: string, cursor: string | null, baselined = false) => void scopes.set(s, { baselined: baselined || !!scopes.get(s)?.baselined, cursor: cursor ?? scopes.get(s)?.cursor ?? null, syncedAt: clock.t }),
    // A row already written unchanged is "same", as in the real store (the gap sync re-reads the late-item window).
    upsert: async (t: { name: string }, row: Record<string, any>, o: { baseline: boolean }) => {
      const failure = upsertFailures.shift();
      if (failure !== undefined) throw failure;
      if (pause.at && row.ts === pause.at) {
        pause.at = "";
        pause.entered?.();
        await new Promise<void>((r) => { pause.release = r; });
      }
      const k = `${t.name}:${JSON.stringify(row)}`;
      if (stored.has(k)) return "same";
      stored.add(k);
      writes.push({ table: t.name, row, baseline: o.baseline });
      return "new";
    },
    gap: async (source: string, scope: string, why: string) => void gaps.push({ source, scope, why }),
    // As the SDK's run writes one ingest_run row: a pass that stopped short records finished false, not an error.
    run: async (source: string, scope: string, fn: (p: { total?: number; fetched?: number; finished?: boolean }) => Promise<number>) => {
      const p: { total?: number; fetched?: number; finished?: boolean } = {};
      const rows = await fn(p);
      runs.push({ source, scope, rows, finished: p.finished === true });
      return rows;
    },
    // The stored parents a reconcile's thread sweep reads (a real store answers them from src_slack.message). The query names
    // its parameters, so they are read from the SQL's own `team_id = $n` / `channel_id = $n` rather than assumed in order.
    parents: [] as { team_id: string; channel_id: string; ts: string }[],
    pool: {
      query: async (sql: string, params?: unknown[]) => {
        const s = String(sql);
        if (!s.includes("FROM src_slack.message") || !params) return { rows: [] };
        const named = (col: string) => Number(new RegExp(`${col} = \\$(\\d+)`).exec(s)?.[1] ?? 0);
        const team = params[named("team_id") - 1];
        const channel = params[named("channel_id") - 1];
        // The tombstone check `writeMessage` makes before a live or history write of a non-deleted row.
        if (s.includes(" AND deleted")) {
          const ts = params[named("ts") - 1];
          return { rows: tombstones.has(`${team}/${channel}/${ts}`) ? [{ "?column?": 1 }] : [], rowCount: tombstones.has(`${team}/${channel}/${ts}`) ? 1 : 0 };
        }
        if (!s.includes("thread_ts IS NULL")) return { rows: [] };
        return { rows: (store as any).parents.filter((r: any) => r.team_id === team && r.channel_id === channel) };
      },
    },
  };
  return { store: store as unknown as SourceStore, writes, scopes, clock, gaps, runs, tombstones, pause };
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
      if (method === "users.list") return { ok: true, members: [{ id: "U1", name: "al", tz: "Asia/Dubai", tz_offset: 14400, deleted: false, profile: { display_name: "Al", title: "Engineer" } }] };
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") return { ok: true, messages: history[p.channel!]!.filter((m) => Number(m.ts) > Number(p.oldest)) };
      return { ok: true, messages: [] };
    };
    const now = 110_000;
    await gapSync(store, api, A, now);
    expect(writes.filter((w) => w.table === MESSAGE.name)).toEqual([{ table: "message", row: expect.objectContaining({ ts: "100.0", channel_type: "public" }), baseline: true }]);
    expect(scopes.get("T1:channel:C1")).toMatchObject({ baselined: true, cursor: "100.0" });
    expect(writes.find((w) => w.table === "users")?.row).toMatchObject({ user_id: "U1", display_name: "Al", tz: "Asia/Dubai", tz_offset: 14400, title: "Engineer", deleted: false });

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

  it("gap sync: a history page that times out saves the pages read and the next pass resumes from there, not from oldest", async () => {
    const { store, scopes, gaps, runs } = fakeStore();
    const now = 1_760_000_000_000; // ms: the baseline reads the week before it
    const ts = (msAgo: number) => (now / 1000 - msAgo).toFixed(1);
    const page1 = [ts(200), ts(300)]; // newest first, as Slack lists history; page 2 holds the older rest
    const page2 = [ts(400), ts(450)];
    const asks: { oldest: string; latest?: string }[] = [];
    let c1Calls = 0;
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }, { id: "C2", name: "other", is_channel: true }] };
      if (method === "conversations.history") {
        if (p.channel !== "C1") return { ok: true, messages: [] };
        asks.push({ oldest: p.oldest!, ...(p.latest ? { latest: p.latest } : {}) });
        const under = (t: string) => !p.latest || Number(t) < Number(p.latest);
        c1Calls++;
        if (c1Calls === 1) return { ok: true, messages: page1.filter((t) => Number(t) > Number(p.oldest) && under(t)).map((t) => ({ ts: t, text: t })), response_metadata: { next_cursor: "page2" } };
        if (c1Calls === 2) throw new Error("The operation was aborted due to timeout");
        return { ok: true, messages: page2.filter((t) => Number(t) > Number(p.oldest) && under(t)).map((t) => ({ ts: t, text: t })) };
      }
      return { ok: true, members: [], messages: [] };
    };
    // Pass 1: C1's second history page times out. It must not throw, the first page's cursor is saved, the pass is recorded
    // unfinished with a gap marker on its own scope, and C2 was still read.
    const pass: { total?: number; fetched?: number; finished?: boolean } = {};
    await store.run("slack", "gap-sync", (p) => gapSync(store, api, A, now, undefined, undefined, undefined, undefined, undefined, false, undefined, undefined, p));
    expect(scopes.get("T1:channel:C1")).toMatchObject({ baselined: true, cursor: page1[0] });
    expect(runs).toEqual([{ source: "slack", scope: "gap-sync", rows: 4, finished: false }]); // C1's two messages, C1 and C2's channel rows
    expect(gaps).toEqual([{ source: "slack", scope: "T1:gap-sync", why: expect.stringContaining("C1") }]); // the pass's own scope, which the next run's row recovers
    // Pass 2 continues the interrupted read downward from where page 1 ended (not the now-newer cursor's two-hour overlap), so
    // the older page is not skipped; it then reads C1 forward from the cursor it saved.
    await gapSync(store, api, A, now + 60_000, undefined, undefined, undefined, undefined, undefined, false, undefined, undefined, pass);
    expect(asks[2]!.latest).toBe(page1[1]); // the lowest ts page 1 read (the oldest message)
    expect(asks[2]!.oldest).toBe(asks[0]!.oldest);
    expect(scopes.get("T1:channel:C1:backfill")?.cursor ?? "").toBe("");
    expect(pass.finished).toBe(true);
  });

  it("gap sync: a read that finishes whole clears an interrupted backfill's position, and the next pass reads forward", async () => {
    const { store, scopes } = fakeStore();
    const now = 1_760_000_000_000;
    const ts = (msAgo: number) => (now / 1000 - msAgo).toFixed(1);
    const asks: { oldest: string; latest?: string }[] = [];
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") {
        asks.push({ oldest: p.oldest!, ...(p.latest ? { latest: p.latest } : {}) });
        if (asks.length === 1) return { ok: true, messages: [{ ts: ts(100), text: "top", user: "U1" }], response_metadata: { next_cursor: "p2" } };
        if (asks.length === 2) throw new Error("The operation was aborted due to timeout"); // the pass stops mid-read
        return { ok: true, messages: [{ ts: ts(200), text: "older", user: "U1" }], response_metadata: { next_cursor: "" } };
      }
      return { ok: true, members: [], messages: [] };
    };
    // An interrupted read: one page read, the backfill position saved.
    await gapSync(store, api, A, now, undefined, undefined, undefined, undefined, undefined, false, undefined, undefined, undefined, undefined, undefined);
    expect(scopes.get("T1:channel:C1:backfill")?.cursor).toBe(JSON.stringify({ oldest: asks[0]!.oldest, latest: ts(100) }));
    // The resumed read finishes its second page: the backfill record is cleared, so the pass after that reads forward again.
    await gapSync(store, api, A, now + 60_000);
    expect(asks[2]!.latest).toBe(ts(100));
    expect(scopes.get("T1:channel:C1:backfill")?.cursor).toBe("");
    await gapSync(store, api, A, now + 120_000);
    expect(asks[3]!.latest).toBeUndefined();
    expect(Number(asks[3]!.oldest)).toBeCloseTo(Number(ts(100)) - 7_200, 0); // forward from the cursor, not the interrupted bound
  });

  it("gap sync: a thread that times out keeps the channel due and every unread thread pending, and does not throw", async () => {
    const { store, scopes, gaps, runs } = fakeStore();
    const now = 1_760_000_000_000;
    const ts = (msAgo: number) => (now / 1000 - msAgo).toFixed(1);
    const parent = ts(100);
    const asked: string[] = [];
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") {
        // Two thread roots; the first replies read times out, so the second is never asked and both stay pending.
        if (p.cursor) return { ok: true, messages: [] };
        return { ok: true, messages: [{ ts: parent, text: "a", reply_count: 1, latest_reply: ts(50) }, { ts: ts(90), text: "b", reply_count: 1, latest_reply: ts(40) }] };
      }
      if (method === "conversations.replies") {
        asked.push(p.ts!);
        throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
      }
      return { ok: true, members: [], messages: [] };
    };
    await store.run("slack", "gap-sync", (pass) => gapSync(store, api, A, now, undefined, undefined, undefined, undefined, undefined, false, undefined, undefined, pass));
    expect(asked).toEqual([parent]); // it stopped sweeping on the first timeout
    expect(scopes.get("T1:channel:C1:threads")?.cursor).toBe(`${parent},${ts(90)}`);
    expect(runs.at(-1)).toMatchObject({ scope: "gap-sync", finished: false });
    expect(gaps.map((g) => g.scope)).toEqual(["T1:gap-sync"]);
  });

  it("gap sync: a network failure still fails the pass; only a timeout leaves the channel to resume", async () => {
    const { store, scopes } = fakeStore();
    const api: Api = async (method) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") throw new Error("connect ECONNREFUSED 10.0.0.1:443");
      return { ok: true, members: [], messages: [] };
    };
    await expect(gapSync(store, api, A, 110_000)).rejects.toThrow("ECONNREFUSED");
    expect(scopes.get("T1:channel:C1")?.cursor ?? null).toBeNull();
  });

  it("gap sync: a pass that fails part way through keeps the conversations it already covered", async () => {
    const { store, scopes } = fakeStore();
    const now = 1_760_000_000_000;
    const channels = [
      { id: "C1", name: "a", is_channel: true },
      { id: "C2", name: "b", is_channel: true },
      { id: "C3", name: "c", is_channel: true },
    ];
    let calls = 0;
    let failC2 = true;
    const reads: string[] = [];
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels };
      if (method === "conversations.history") {
        reads.push(String(p.channel));
        if (p.channel === "C2" && failC2) throw new Error("ratelimited");
        setSystemTime(now + ++calls * 2_000); // a conversation's read spends 2 s of the 1 s budget
        return { ok: true, messages: [{ ts: String(now / 1000 - 100), text: "a", user: "U1" }] };
      }
      return { ok: true, members: [], messages: [] };
    };
    try {
      await expect(gapSync(store, api, A, now, undefined, 1_000)).rejects.toThrow("ratelimited");
      // C1 was covered before C2's read failed: the pass kept it, so no later pass rereads it.
      expect(JSON.parse(scopes.get("T1:reconcile-cycle")!.cursor!)).toEqual({ start: now, covered: ["C1"] });
      expect(scopes.get("T1:reconcile")).toBeUndefined();
      failC2 = false;
      // C2 is read on the next pass; C3 after it, and that pass closes the cycle.
      let closed: { total?: number; fetched?: number; finished?: boolean } = {};
      for (let i = 1; i <= 3; i++) {
        const pass: { total?: number; fetched?: number; finished?: boolean } = {};
        await gapSync(store, api, A, now + i * 60_000, undefined, 1_000, undefined, undefined, undefined, false, undefined, undefined, pass);
        if (scopes.get("T1:reconcile")) {
          closed = pass;
          break;
        }
      }
      expect(closed).toMatchObject({ total: 1, finished: true });
      expect(reads.filter((id) => id === "C1")).toEqual(["C1"]); // covered once, never re-read by a later pass
    } finally {
      setSystemTime();
    }
  });

  it("gap pass: a timeout's marker is filed under the workspace's pass scope, so the pass's own next row clears it", async () => {
    const { store, gaps } = fakeStore();
    const api: Api = async (method) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") throw new Error("The operation was aborted due to timeout");
      return { ok: true, members: [], messages: [] };
    };
    const ws = { primary: "T1", bot: null, workspaces: [{ team_id: "T1", name: "Acme", domain: "acme" }], removed: [] };
    const quiet = { warn: () => undefined, info: () => undefined, error: () => undefined };
    await gapPass(store, () => api, ws, quiet, {}, undefined, 1_760_000_000_000);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ source: "slack", scope: "gap-sync" });
    expect(gaps[0]!.why).toContain("C1"); // the reason says which channel resumes
  });

  it("gap sync: a restart sweep survives a history-page timeout, is read whole next pass, and keeps the channel due until it is done", async () => {
    const { store, scopes, gaps, runs } = fakeStore();
    const now = 1_760_000_000_000;
    const ts = (msAgo: number) => (now / 1000 - msAgo).toFixed(1);
    const older = ts(2 * 3_600_000);
    const top = ts(100);
    let page = 0;
    const replies: string[] = [];
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") {
        page++;
        if (page === 1) return { ok: true, messages: [{ ts: top, text: "top", user: "U1", reply_count: 1, latest_reply: ts(50) }], response_metadata: { next_cursor: "p2" } };
        if (page === 2) throw new Error("The operation was aborted due to timeout"); // the page below the top is lost this pass
        return { ok: true, messages: [] };
      }
      if (method === "conversations.replies") { replies.push(p.ts!); return { ok: true, messages: [] }; }
      return { ok: true, members: [], messages: [] };
    };
    // A live workspace last read more than 30 minutes ago: its stored parents are due a restart sweep.
    scopes.set("T1:channel:C1", { baselined: true, cursor: older, syncedAt: now - 40 * 60_000 });
    (store as any).parents.push({ team_id: "T1", channel_id: "C1", ts: older });
    await store.run("slack", "gap-sync", (pass) => gapSync(store, api, A, now, undefined, undefined, undefined, undefined, undefined, true, undefined, undefined, pass));
    // The page save stamped the channel this cycle, yet the restart decision is kept with the parents it will read.
    expect(scopes.get("T1:channel:C1:sweep-pending")?.cursor).toBe(older);
    expect(replies).toEqual([]); // the timeout ended the pass before its thread sweep
    expect(runs.at(-1)).toMatchObject({ scope: "gap-sync", finished: false });
    expect(gaps).toHaveLength(1);

    // Next pass: the channel is still due, so the restart sweep reads the kept parents and clears the decision.
    page = 10;
    await store.run("slack", "gap-sync", (pass) => gapSync(store, api, A, now + 60_000, undefined, undefined, undefined, undefined, undefined, true, undefined, undefined, pass));
    expect(replies).toContain(older);
    expect(scopes.get("T1:channel:C1:sweep-pending")?.cursor).toBe("");
    expect(runs.at(-1)).toMatchObject({ scope: "gap-sync", finished: true });
  });

  it("gap sync: a reconcile resumed after a history timeout is not counted covered until its week is compared whole", async () => {
    const { store, scopes } = fakeStore();
    const now = 1_760_000_000_000;
    const ts = (msAgo: number) => (now / 1000 - msAgo).toFixed(1);
    const gone = ts(3 * 86_400_000);
    let page = 0;
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
      if (method === "conversations.history") {
        page++;
        if (page === 1) return { ok: true, messages: [{ ts: ts(100), text: "a", user: "U1" }], response_metadata: { next_cursor: "p2" } };
        if (page === 2) throw new Error("The operation was aborted due to timeout"); // half the week this pass
        return { ok: true, messages: [{ ts: ts(200), text: "b", user: "U1" }], response_metadata: { next_cursor: "" } };
      }
      return { ok: true, messages: [] };
    };
    // A reconcile is open and a row from inside its week is gone from Slack (it must be tombstoned by a read that sees the week whole).
    scopes.set("T1:reconcile-cycle", { baselined: true, cursor: String(now - 60_000), syncedAt: 0 });
    scopes.set("T1:reconcile", { baselined: true, cursor: String(now - 8 * 86_400_000), syncedAt: 0 });
    (store as any).parents.push({ team_id: "T1", channel_id: "C1", ts: gone });
    const tombstones = { n: 0 };
    const realUpsert = (store as any).upsert;
    (store as any).upsert = async (t: { name: string }, row: Record<string, any>, o: { baseline: boolean }) => {
      if (row.deleted) tombstones.n++;
      return realUpsert(t, row, o);
    };
    await gapSync(store, api, A, now);
    expect(scopes.get("T1:reconcile")?.cursor).toBe(String(now - 8 * 86_400_000)); // still open: the channel is not covered
    // The resumed pass finishes the pages below the point, but its read started below the week's top: it may not tombstone, and
    // the cycle stays open for a read that compares the week whole.
    await gapSync(store, api, A, now + 60_000);
    expect(scopes.get("T1:reconcile")?.cursor).toBe(String(now - 8 * 86_400_000));
    expect(tombstones.n).toBe(0);
    // The next pass reads the week from the top: the comparison runs and the cycle closes.
    await gapSync(store, api, A, now + 120_000);
    expect(scopes.get("T1:reconcile")?.cursor).toBe(String(now - 60_000)); // finished whole: the cycle closed
    expect(tombstones.n).toBe(1); // the deleted message is gone from the warehouse
  });

  it("gap sync: a channel Slack won't let us read is skipped, and the reconcile still closes", async () => {
    const { store, scopes } = fakeStore();
    const now = 1_760_000_000_000;
    const ts = (msAgo: number) => (now / 1000 - msAgo).toFixed(1);
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "readable", is_channel: true }, { id: "C2", name: "gone", is_channel: true }] };
      if (method === "conversations.history") {
        if (p.channel === "C2") throw new Error("slack conversations.history: not_in_channel"); // the bot was removed: permanent
        return { ok: true, messages: [{ ts: ts(100), text: "a", user: "U1" }] };
      }
      return { ok: true, messages: [] };
    };
    scopes.set("T1:reconcile-cycle", { baselined: true, cursor: String(now - 60_000), syncedAt: 0 });
    scopes.set("T1:reconcile", { baselined: true, cursor: String(now - 8 * 86_400_000), syncedAt: 0 });
    await store.run("slack", "gap-sync", (pass) => gapSync(store, api, A, now, undefined, undefined, undefined, undefined, undefined, false, undefined, undefined, pass));
    expect(scopes.get("T1:reconcile")?.cursor).toBe(String(now - 60_000)); // both channels settled: the cycle closed
  });

  it("gap sync: a reconcile covers the whole list across budget-stopped passes, closing only on the pass that reads the last one", async () => {
    const { store, scopes } = fakeStore();
    const now = 1_760_000_000_000;
    const channels = Array.from({ length: 4 }, (_, i) => ({ id: `C${i + 1}`, name: `c${i + 1}`, is_channel: true }));
    let calls = 0;
    const pages: Record<string, number> = {};
    setSystemTime(now);
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels };
      if (method === "conversations.history") {
        setSystemTime(now + ++calls * 2_000); // a conversation's read spends 2 s of the 1 s budget
        const ts = String(now / 1000 - 100 - calls);
        // C4 spans two pages: a read that finishes its pages whole still covers the channel.
        const n = (pages[p.channel!] = (pages[p.channel!] ?? 0) + 1);
        if (p.channel === "C4" && n === 1) return { ok: true, messages: [{ ts, text: "a", user: "U1" }], response_metadata: { next_cursor: "p2" } };
        return { ok: true, messages: [{ ts, text: "a", user: "U1" }] };
      }
      return { ok: true, members: [], messages: [] };
    };
    const passes: { total?: number; fetched?: number; finished?: boolean }[] = [];
    const last: { total?: number; fetched?: number; finished?: boolean } = {};
    try {
      // One conversation per pass: the budget is spent after the first, so the rest stay due.
      for (let i = 0; i < 3; i++) {
        const pass: { total?: number; fetched?: number; finished?: boolean } = {};
        passes.push(pass);
        await store.run("slack", "gap-sync", (p) => gapSync(store, api, A, now + i * 60_000, undefined, 1_000, undefined, undefined, undefined, false, undefined, undefined, pass));
        expect(scopes.get("T1:reconcile")).toBeUndefined(); // the cycle is still open: not every conversation was covered
      }
      passes.push(last);
      await store.run("slack", "gap-sync", (p) => gapSync(store, api, A, now + 3 * 60_000, undefined, 1_000, undefined, undefined, undefined, false, undefined, undefined, last));
    } finally {
      setSystemTime();
    }
    expect(passes.slice(0, 3).map((p) => [p.total, p.finished])).toEqual([[4, false], [3, false], [2, false]]); // the whole cycle's due set, cut each time
    expect([last.total, last.finished]).toEqual([1, true]); // the last one due, and the cycle closes with it
    expect(scopes.get("T1:reconcile")?.cursor).toBe(String(now)); // closed on the pass that covered the last conversation
  });

  it("gap sync: a conversation whose read times out keeps the cycle open until it is read", async () => {
    const { store, scopes } = fakeStore();
    const now = 1_760_000_000_000;
    let failed = false;
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "a", is_channel: true }, { id: "C2", name: "b", is_channel: true }] };
      if (method === "conversations.history") {
        if (p.channel === "C2" && !failed) throw new Error("The operation was aborted due to timeout");
        return { ok: true, messages: [{ ts: String(now / 1000 - 100), text: "a", user: "U1" }] };
      }
      return { ok: true, members: [], messages: [] };
    };
    await store.run("slack", "gap-sync", (pass) => gapSync(store, api, A, now, undefined, undefined, undefined, undefined, undefined, false, undefined, undefined, pass));
    expect(scopes.get("T1:reconcile")).toBeUndefined(); // C2 timed out, so it is not covered and the cycle stays open
    failed = true;
    const pass: { total?: number; fetched?: number; finished?: boolean } = {};
    await store.run("slack", "gap-sync", (p) => gapSync(store, api, A, now + 60_000, undefined, undefined, undefined, undefined, undefined, false, undefined, undefined, pass));
    expect(pass.finished).toBe(true);
    expect(scopes.get("T1:reconcile")?.cursor).toBe(String(now)); // C1 was covered already; C2's read closed it
  });

  it("gap sync: a pass with no cycle open records no total or finished that reads as a cut cycle", async () => {
    const { store, scopes, runs } = fakeStore();
    const now = 1_760_000_000_000;
    const api: Api = async (method) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "a", is_channel: true }] };
      if (method === "conversations.history") return { ok: true, messages: [] };
      return { ok: true, members: [], messages: [] };
    };
    // Reconcile recently finished (inside the 7-day gate) and no cycle open: a dormant incremental pass.
    scopes.set("T1:reconcile", { baselined: true, cursor: String(now - 60_000), syncedAt: 0 });
    const pass: { total?: number; fetched?: number; finished?: boolean } = {};
    await store.run("slack", "gap-sync", (p) => gapSync(store, api, A, now, undefined, undefined, undefined, undefined, undefined, false, undefined, undefined, p));
    expect(pass.total).toBeUndefined();
    expect(pass.fetched).toBeUndefined();
    expect(pass.finished).toBeUndefined();
    expect(runs.at(-1)).toMatchObject({ scope: "gap-sync", finished: false });
  });

  it("gap sync: a tombstone lands only for a channel whose history and threads the closing cycle read whole", async () => {
    const { store, scopes } = fakeStore();
    const now = 1_760_000_000_000;
    const gone = String(now / 1000 - 3 * 86_400_000);
    const parent = String(now / 1000 - 100);
    let threadFails = true;
    const api: Api = async (method, p) => {
      if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "a", is_channel: true }, { id: "C2", name: "b", is_channel: true }] };
      if (method === "conversations.history") return { ok: true, messages: [{ ts: parent, text: "a", user: "U1", reply_count: 1, latest_reply: String(now / 1000 - 50) }] };
      if (method === "conversations.replies") {
        if (p.channel === "C2" && threadFails) throw new Error("The operation was aborted due to timeout");
        return { ok: true, messages: [] };
      }
      return { ok: true, members: [], messages: [] };
    };
    scopes.set("T1:reconcile-cycle", { baselined: true, cursor: String(now - 60_000), syncedAt: 0 });
    scopes.set("T1:reconcile", { baselined: true, cursor: String(now - 8 * 86_400_000), syncedAt: 0 });
    (store as any).parents.push({ team_id: "T1", channel_id: "C1", ts: gone }, { team_id: "T1", channel_id: "C2", ts: gone });
    const tombstones: string[] = [];
    const realUpsert = (store as any).upsert;
    (store as any).upsert = async (t: { name: string }, row: Record<string, any>, o: { baseline: boolean }) => {
      if (row.deleted) tombstones.push(row.channel_id);
      return realUpsert(t, row, o);
    };
    await gapSync(store, api, A, now);
    expect(tombstones).toContain("C1"); // C1 read whole: its gone row is tombstoned
    expect(tombstones).not.toContain("C2"); // C2's thread timed out: no tombstone from a partial read
    expect(scopes.get("T1:reconcile")?.cursor).toBe(String(now - 8 * 86_400_000)); // C2 is still due: the cycle stayed open
    threadFails = false;
    await gapSync(store, api, A, now + 60_000);
    expect(tombstones).toContain("C2"); // read whole the next pass: tombstoned, and the cycle closes
    expect(scopes.get("T1:reconcile")?.cursor).toBe(String(now - 60_000));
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

  it("holds a live event refused at connect level and writes it, in order, once the store recovers", async () => {
    const refused = Object.assign(new Error("warehouse unreachable (ECONNREFUSED); next probe in 60 s"), { code: "ECONNREFUSED" });
    const { store, writes } = fakeStore([refused]);
    const log = { warn: () => undefined } as never;
    const tee = slackTee(store, log, async () => A);
    await ready(store, A); // the tee's own migrate; a ready store skips the legacy home read
    // The held event waits for the gate's next probe, which the fake clock moves to without a real minute passing.
    jest.useFakeTimers();
    try {
      // A delete of a message older than the gap sync's week: dropped before, so its text would stay readable forever.
      tee({ team_id: "T1", event: { type: "message", subtype: "message_deleted", channel: "C1", deleted_ts: "1000.0" } });
      // A later event queues behind the held one: the chain keeps its order.
      tee({ team_id: "T1", event: { type: "message", channel: "C1", channel_type: "channel", ts: "2000.0", text: "after", user: "U1" } });
      const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
      await settle(); // the refusal reached the hold, not a drop
      jest.advanceTimersByTime(1_000);
      await settle();
      expect(writes).toEqual([]); // both still held: the wake is the gate's probe, not a second
      jest.advanceTimersByTime(60_000);
      await settle();
      expect(writes).toMatchObject([
        { table: "message", row: { team_id: "T1", channel_id: "C1", ts: "1000.0", deleted: true, text: null } },
        { table: "message", row: { team_id: "T1", channel_id: "C1", ts: "2000.0", text: "after" } },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("an edit that waited behind a hold does not revive a message the reconcile tombstoned meanwhile", async () => {
    const refused = Object.assign(new Error("warehouse unreachable (EAI_AGAIN); next probe in 60 s"), { code: "EAI_AGAIN" });
    const { store, writes, tombstones } = fakeStore([refused]);
    const log = { warn: () => undefined } as never;
    const tee = slackTee(store, log, async () => A);
    await ready(store, A);
    jest.useFakeTimers();
    try {
      // An edit is refused and held, and a second edit queues behind it; meanwhile the gap sync's reconcile tombstones both messages
      // (a delete it saw instead). The queued one never entered the backoff, but it waited behind the hold all the same.
      tee({ team_id: "T1", event: { type: "message", subtype: "message_changed", channel: "C1", channel_type: "channel", message: { ts: "3000.0", text: "edited", user: "U1" } } });
      tee({ team_id: "T1", event: { type: "message", subtype: "message_changed", channel: "C1", channel_type: "channel", message: { ts: "4000.0", text: "also edited", user: "U1" } } });
      const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
      await settle();
      tombstones.add("T1/C1/3000.0");
      tombstones.add("T1/C1/4000.0");
      jest.advanceTimersByTime(60_000);
      await settle();
      // Both see the tombstone and leave it: Slack never undeletes, so neither edited text is written back.
      expect(writes).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("the event arriving over the full backlog is kept when it wakes a held write, so a delete landing as the store recovers is not lost", async () => {
    const refused = Object.assign(new Error("warehouse unreachable (ECONNREFUSED); next probe in 60 s"), { code: "ECONNREFUSED" });
    const { store, writes } = fakeStore([refused]);
    const log = { warn: () => undefined } as never;
    const tee = slackTee(store, log, async () => A);
    await ready(store, A);
    jest.useFakeTimers();
    try {
      const ev = (i: number) => ({ team_id: "T1", event: { type: "message", channel: "C1", channel_type: "channel", ts: `${5000 + i}.0`, text: `m${i}`, user: "U1" } });
      const settle = async () => { for (let i = 0; i < 80_000; i++) await Promise.resolve(); };
      // 5000 events fill MAX_PENDING; the first is refused and held, the other 4999 wait on the chain behind it.
      for (let i = 0; i < 5000; i++) tee(ev(i));
      await settle();
      expect(writes).toEqual([]); // still refusing: the held write waits on the clock
      // The next two meet a full backlog. The first nudges the held write, so it is kept (one over the bound): the store answers now,
      // and a delete arriving at recovery is written rather than dropped before the backlog drains. The second finds the wake spent
      // and is dropped: only the one that woke the hold gets the extra slot.
      tee({ team_id: "T1", event: { type: "message", subtype: "message_deleted", channel: "C1", deleted_ts: "3000.0" } });
      tee(ev(5001));
      await settle();
      expect(writes).toHaveLength(5001);
      expect(writes[0]).toMatchObject({ row: { ts: "5000.0" } });
      expect(writes.at(-1)).toMatchObject({ row: { ts: "3000.0", deleted: true, text: null } });
      expect(writes.map((w) => w.row.ts)).not.toContain("10001.0");
    } finally {
      jest.useRealTimers();
    }
  });

  it("a write stalled on one message does not hold every other live or gap-sync write", async () => {
    const { store, writes, pause } = fakeStore();
    const log = { warn: () => undefined } as never;
    // Two writers over one store, as the live tee and the gap sync's reconcile are.
    const live = slackTee(store, log, async () => A);
    const reconcile = slackTee(store, log, async () => A);
    await ready(store, A);
    // A live edit's upsert stalls (an established connection that stopped answering); a delete of another message arrives meanwhile.
    let entered!: () => void;
    const atUpsert = new Promise<void>((r) => { entered = r; });
    pause.at = "7000.0";
    pause.entered = entered;
    live({ team_id: "T1", event: { type: "message", subtype: "message_changed", channel: "C1", channel_type: "channel", message: { ts: "7000.0", text: "stalled", user: "U1" } } });
    await atUpsert;
    reconcile({ team_id: "T1", event: { type: "message", subtype: "message_deleted", channel: "C1", deleted_ts: "8000.0" } });
    for (let i = 0; i < 50; i++) await Promise.resolve();
    // The other message's tombstone lands while the first write is still stalled: the serialization is per message, not one global
    // chain, so one wedged connection cannot hold every later live or gap-sync write.
    expect(writes.map((w) => ({ ts: w.row.ts, deleted: w.row.deleted }))).toEqual([{ ts: "8000.0", deleted: true }]);
    pause.release?.();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(writes.map((w) => w.row.ts)).toEqual(["8000.0", "7000.0"]);
  });

  it("a live write and a reconcile tombstone of the same message never interleave", async () => {
    const { store, writes, pause } = fakeStore();
    const log = { warn: () => undefined } as never;
    // Two writers over one store, as the live tee and the gap sync's reconcile are: separate chains, one module-level mutex.
    const live = slackTee(store, log, async () => A);
    const reconcile = slackTee(store, log, async () => A);
    await ready(store, A);
    // The live edit is in flight, paused inside its upsert (a slow warehouse); the reconcile's tombstone for the same message
    // arrives meanwhile. Without the mutex it would land inside that pause and the edit's upsert would then revive the text.
    let entered!: () => void;
    const atUpsert = new Promise<void>((r) => { entered = r; });
    pause.at = "7000.0";
    pause.entered = entered;
    live({ team_id: "T1", event: { type: "message", subtype: "message_changed", channel: "C1", channel_type: "channel", message: { ts: "7000.0", text: "edited", user: "U1" } } });
    await atUpsert;
    reconcile({ team_id: "T1", event: { type: "message", subtype: "message_deleted", channel: "C1", deleted_ts: "7000.0" } });
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(writes).toEqual([]); // the tombstone waits: the edit's write holds the message
    pause.release?.();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    // The tombstone lands after the edit, so the final row is the tombstone: the edited text is not readable.
    expect(writes.map((w) => ({ ts: w.row.ts, deleted: w.row.deleted, text: w.row.text }))).toEqual([
      { ts: "7000.0", deleted: false, text: "edited" },
      { ts: "7000.0", deleted: true, text: null },
    ]);
  });

  it("a statement error still warns and drops the event, with no retry", async () => {
    const { store, writes } = fakeStore([Object.assign(new Error("column nope does not exist"), { code: "42703" })]);
    const warnings: string[] = [];
    const log = { warn: (_o: unknown, msg: string) => void warnings.push(msg) } as never;
    const tee = slackTee(store, log, async () => A);
    await ready(store, A);
    tee({ team_id: "T1", event: { type: "message", channel: "C1", channel_type: "channel", ts: "2000.0", text: "live", user: "U1" } });
    await new Promise((r) => setTimeout(r, 120));
    expect(writes).toEqual([]);
    expect(warnings).toContain("src_slack write failed (the gap sync fills it in)");
  });
});
