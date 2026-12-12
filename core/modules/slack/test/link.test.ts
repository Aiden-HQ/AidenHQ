import type { HostApi } from "@aidenhq/core-sdk";
import { afterEach, expect, test } from "bun:test";
import { until } from "../../../test/until.ts";
import { forgetAll } from "../src/cache.ts";
import { connectLoop, type Link } from "../src/link.ts";

// The socket loop against a host that records what it is asked: each connection plays a script of Slack frames, and every
// `sources.gap` is kept, so what a reconnect owes is something the test reads.
const NOW = Date.now();
const iso = (agoMs: number) => new Date(NOW - agoMs).toISOString();
const STORED = [
  { channel_id: "C1", last_at: iso(60_000) },
  { channel_id: "D2", last_at: iso(3 * 86_400_000) },
  { channel_id: "C3", last_at: iso(30 * 86_400_000) },
];

type Frame = string | { closed: string };
function world(scripts: Frame[][]) {
  const gaps: unknown[] = [];
  const seen = new Set<string>();
  let opened = 0;
  const ctx = {
    http: { fetch: async () => ({ status: 200, headers: {}, body: JSON.stringify({ ok: true, team_id: "T1", user_id: "UBOT" }) }) },
    // The feed's record of where it delivered (mod_slack.feed_seen); every other query answers nothing.
    db: {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.startsWith("insert into mod_slack.feed_seen")) seen.add(String(params[0]));
        if (sql.startsWith("select scope from mod_slack.feed_seen")) return { rows: [...seen].map((scope) => ({ scope })), rowCount: seen.size };
        return { rows: [], rowCount: 0 };
      },
    },
    host: async (fn: string, args: unknown) => {
      if (fn === "sources.read") return { rows: STORED };
      if (fn === "sources.push") return { committed: true };
      if (fn === "sources.gap") {
        gaps.push(args);
        return { owed: true };
      }
      throw new Error(`unexpected host call ${fn}`);
    },
    stream: {
      async open(_req: unknown, onFrame: (f: unknown) => void) {
        const script = scripts[opened++] ?? [];
        // In order, once the socket is open.
        queueMicrotask(() => script.forEach(onFrame));
      },
      send: async () => undefined,
      close: async () => undefined,
    },
  } as unknown as HostApi; // as: the loop reaches only these parts of the host
  const delivered: unknown[] = [];
  const link: Link = { name: "instance", address: async () => "wss://slack.test/link", envelope: async (type, payload) => (delivered.push(payload), { type, payload }) };
  return { ctx, link, gaps, delivered };
}
const hello = JSON.stringify({ type: "hello", num_connections: 1 });
const disconnect = JSON.stringify({ type: "disconnect", reason: "refresh_requested" });
// An event after a hello is handled only once that hello's own step (and any gap it owes) is done.
const event = JSON.stringify({ type: "events_api", envelope_id: "e1", payload: { event: { type: "message", channel: "C1" } } });
const owed = { scopes: ["reactions:T1", "C1", "D2"] };

afterEach(() => forgetAll());

const agentDm = JSON.stringify({ type: "events_api", envelope_id: "e2", payload: { event: { type: "message", channel: "DAPP" } } });

test("a connection that begins with a gap owes the pins and the recently active conversations, never every scope", async () => {
  const w = world([[hello, agentDm, { closed: "dropped" }], [hello]]);
  const stop = new AbortController();
  const done = connectLoop(w.ctx, stop.signal, w.link);
  // The listen's first connection, then the one after a drop: each may have missed events, so each owes.
  await until("two gaps", async () => w.gaps.length === 2);
  stop.abort();
  await done;
  // The second also owes the DM the feed delivered into, which no stored message shows.
  expect(w.gaps).toEqual([owed, { scopes: [...owed.scopes, "DAPP"] }]);
});

test("a refresh Slack asked for, replaced at once, owes nothing", async () => {
  const w = world([[hello, disconnect, { closed: "refresh" }], [hello, event]]);
  const stop = new AbortController();
  const done = connectLoop(w.ctx, stop.signal, w.link);
  await until("the replacement's event", async () => w.delivered.length === 1);
  stop.abort();
  await done;
  expect(w.gaps).toEqual([owed]);
});
