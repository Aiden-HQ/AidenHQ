// Routines' events: a kept Slack event is handed to the outbox for the kernel's event log once, after the pairing, owner-chat and
// bound-mention routing, with its bot flag; one that couldn't be stored leaves the envelope unacked (Slack redelivers).
import { expect, it, vi } from "bun:test";

const handlers: ((msg: unknown) => Promise<void>)[] = [];
vi.mock("@slack/socket-mode", () => ({ default: { SocketModeClient: class { on(ev: string, fn: (msg: unknown) => Promise<void>) { if (ev === "slack_event") handlers.push(fn); } async start() {} } } }));
const { startSocket } = await import("../src/socket.js");
const { kv, openDb } = await import("@aidenhq/sdk/sqlite");

it("a kept Slack event is forwarded once, after owner routing, with its bot flag", async () => {
  const forwarded: unknown[] = [];
  let failing = false;
  const forward = vi.fn(async (e: unknown) => { if (failing) throw new Error("the outbox is not writable"); forwarded.push(e); });
  const delivered: string[] = [];
  const log = { info() {}, warn() {}, error() {} } as never;
  await startSocket({
    appToken: "xapp-test", store: kv(openDb(":memory:")), forward, log,
    chat: { owner: () => ({ user: "UOWNER", channel: "DOWNER" }), deliver: async (t) => void delivered.push(t) },
    pair: async () => false,
    bind: { command: async () => "" },
    route: () => ({ receiver: { to: "*", entry: "slack:bot" }, bots: { UBOT: { to: "*", entry: "slack:bot" } }, bound: (c) => (c === "CBOUND" ? "aria" : undefined) }),
  });
  const handle = handlers.at(-1)!;
  const send = async (event: Record<string, string>, id: string) => { const ack = vi.fn(async () => {}); await handle({ type: "events_api", body: { event_id: id, event }, ack }); return ack; };

  // The owner's own message in their command channel is chat: not forwarded. A bound channel's @mention goes to the bound agent.
  await send({ type: "message", user: "UOWNER", channel: "DOWNER", ts: "1.1", text: "hi Aiden" }, "Ev1");
  expect(delivered).toEqual(["hi Aiden"]);
  expect(forward).not.toHaveBeenCalled();
  await send({ type: "app_mention", user: "U0COLLEAG", channel: "CBOUND", ts: "1.2", text: "<@UBOT> look" }, "Ev2");
  expect(forwarded).toMatchObject([{ id: "CBOUND:1.2", to_agent: "aria", entry: "slack:bot", from_owner: false }]);
  forwarded.length = 0;

  // A person's message and a bot's post are forwarded, the bot's flagged; a join is not an event.
  const ack = await send({ type: "message", user: "U2", channel: "C1", ts: "1.3", text: "deploy is red" }, "Ev3");
  await send({ type: "message", bot_id: "B9", channel: "C1", ts: "1.4", text: "build failed" }, "Ev4");
  await send({ type: "message", subtype: "channel_join", user: "U3", channel: "C1", ts: "1.5", text: "joined" }, "Ev5");
  expect(ack).toHaveBeenCalledOnce();
  expect(forwarded).toEqual([
    { connection: "slack", resource: "C1", id: "C1:1.3", kind: "message", author: "U2", text: "deploy is red", bot: false, url: "https://slack.com/archives/C1/p13", thread: "1.3", from_owner: false },
    { connection: "slack", resource: "C1", id: "C1:1.4", kind: "message", author: "B9", text: "build failed", bot: true, url: "https://slack.com/archives/C1/p14", thread: "1.4", from_owner: false },
  ]);

  // It couldn't be stored: not acked, so Slack redelivers.
  failing = true;
  const unacked = await send({ type: "message", user: "U2", channel: "C1", ts: "1.6", text: "again" }, "Ev6");
  expect(unacked).not.toHaveBeenCalled();

  // The owner's task emoji is an event (added or removed); anyone else's reaction or another emoji is not.
  failing = false;
  forwarded.length = 0;
  const react = (type: string, user: string, reaction: string, at: string) => send({ type, user, reaction, item: { type: "message", channel: "C1", ts: "1.7" }, event_ts: at } as never, `Ev${at}`);
  await react("reaction_added", "UOWNER", "pushpin", "2.1");
  await react("reaction_removed", "UOWNER", "pushpin", "2.2");
  await react("reaction_added", "U2", "pushpin", "2.3");
  await react("reaction_added", "UOWNER", "eyes", "2.4");
  expect(forwarded.map((e) => [(e as { kind: string }).kind, (e as { id: string }).id, (e as { url: string }).url])).toEqual([
    ["reaction_added", "C1:1.7:reaction_added:2.1", "https://slack.com/archives/C1/p17"],
    ["reaction_removed", "C1:1.7:reaction_removed:2.2", "https://slack.com/archives/C1/p17"],
  ]);
});

it("slack reconcile replays a gap pass from since with the run id", async () => {
  const { reconcileSince } = await import("../src/sources.js");
  const asked: Record<string, string>[] = [];
  const messages: Record<string, { ts: string; user?: string; text: string; reply_count?: number; latest_reply?: string }[]> = {
    C1: [{ ts: "300.1", user: "U2", text: "deploy is red", reply_count: 1, latest_reply: "300.5" }, { ts: "200.1", user: "U2", text: "before the gap" }],
    D1: [{ ts: "310.1", user: "UOWNER", text: "pairing: 123456" }, { ts: "310.2", user: "UOWNER", text: "hi bot" }],
  };
  const api = async (method: string, p: Record<string, string>) => {
    asked.push({ method, ...p });
    if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", is_channel: true }, { id: "D1", is_im: true, user: "UBOT" }] };
    if (method === "conversations.history") return { ok: true, messages: (messages[p.channel!] ?? []).filter((m) => Number(m.ts) > Number(p.oldest)) };
    if (method === "conversations.replies") return { ok: true, messages: p.ts === "100.1" ? [{ ts: "100.1", user: "U2", text: "old parent" }, { ts: "305.1", user: "U4", thread_ts: "100.1", text: "late reply" }] : [{ ts: "300.1", user: "U2", text: "deploy is red" }, { ts: "300.5", user: "U3", thread_ts: "300.1", text: "looking" }] };
    return { ok: true };
  };
  const forwarded: { id: string; replay?: string }[] = [];
  const route = { receiver: { to: "*", entry: "slack:bot" }, bots: { UBOT: { to: "*", entry: "slack:bot" } }, peers: new Map<string, string>() };
  const ws = { primary: "T1", bot: "T1", removed: [], workspaces: [{ team_id: "T1", domain: "acme" }] };
  // The warehouse names a thread under an older parent that got a reply in the window.
  const active = async (_t: string, channel: string) => (channel === "C1" ? ["100.1"] : []);
  const r = await reconcileSince(() => api as never, ws, 250_000, "run-7", async (e) => void forwarded.push(e), { ownerId: "UOWNER", route, active });
  // From `since` only: the old message, the pairing code and the DM addressed to our bot are not replayed; the thread replies are,
  // the one under an older parent too.
  expect(forwarded).toEqual([
    expect.objectContaining({ id: "C1:300.1", replay: "run-7" }),
    expect.objectContaining({ id: "C1:300.5", replay: "run-7" }),
    expect.objectContaining({ id: "C1:305.1", replay: "run-7" }),
  ]);
  expect(r).toEqual({ posted: 3, complete: true });
  // Without the warehouse an older parent's replies can't be found: the replay says it is incomplete.
  expect((await reconcileSince(() => api as never, ws, 250_000, "run-9", async () => {}, { ownerId: "UOWNER", route })).complete).toBe(false);
  expect(asked.find((a) => a.method === "conversations.history" && a.channel === "C1")?.oldest).toBe("250.000000");

  // A workspace that cannot be read is a gap, not a failure of the others.
  const broken = (async () => { throw new Error("slack users.conversations: ratelimited"); }) as never;
  expect(await reconcileSince(() => broken, ws, 250_000, "run-8", async () => {}, { log: { warn() {} } })).toEqual({ posted: 0, complete: false });
});
